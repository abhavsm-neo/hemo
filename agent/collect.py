"""Live system metrics: CPU, RAM, GPU, temps, disks, network, battery, processes, downloads."""
from __future__ import annotations

import collections
import os
import re
import subprocess
import threading
import time
from pathlib import Path

import httpx
import psutil

from . import games, winproc
from .config import config

NO_WINDOW = 0x08000000  # CREATE_NO_WINDOW, so background commands never flash a console

PARTIAL_EXT = (".crdownload", ".part", ".partial", ".download", ".opdownload", ".!qb", ".!ut", ".aria2")
# Ending any of these can crash or break Windows, so the dashboard hides "End" for them.
PROTECTED = {"system", "system idle process", "registry", "smss.exe", "csrss.exe", "wininit.exe",
             "winlogon.exe", "services.exe", "lsass.exe", "lsaiso.exe", "memory compression", "memcompression",
             "secure system", "svchost.exe", "dwm.exe", "explorer.exe", "fontdrvhost.exe", "sihost.exe",
             "ctfmon.exe", "msmpeng.exe", "nissrv.exe", "securityhealthservice.exe", "wudfhost.exe",
             "spoolsv.exe", "taskhostw.exe", "runtimebroker.exe", "searchindexer.exe", "audiodg.exe",
             "startmenuexperiencehost.exe", "shellexperiencehost.exe", "textinputhost.exe", "conhost.exe"}
SELF_PIDS = {os.getpid(), os.getppid()}


def is_protected(name: str, pid: int) -> bool:
    return pid <= 4 or pid in SELF_PIDS or (name or "").lower() in PROTECTED


def run_quiet(args: list[str], timeout: float = 10) -> str:
    try:
        out = subprocess.run(args, capture_output=True, timeout=timeout, creationflags=NO_WINDOW)
        return out.stdout.decode("utf-8", "replace")
    except Exception:
        return ""


class Collector:
    """Samples fast metrics every 2 s and processes every 5 s; keeps ~20 min of history."""

    def __init__(self) -> None:
        self.lock = threading.Lock()
        self.extras: dict = {}  # name -> callable; a name starting with "*" merges a dict into the snapshot
        self.history: collections.deque = collections.deque(maxlen=600)
        self.latest: dict = {}
        self.processes: list[dict] = []
        self.apps: list[dict] = []
        self.gpu: dict | None = None
        self.temps: dict = {}
        self.wifi: dict = {}
        self.game: dict | None = None
        self.downloads: dict = {"active": [], "count": 0}
        self._proc_cache: dict[tuple, float] = {}
        self._last_net = psutil.net_io_counters()
        self._last_disk = psutil.disk_io_counters()
        self._last_t = time.time()
        self._dl_sizes: dict[str, tuple[float, int]] = {}
        self._has_nvidia = bool(run_quiet(["nvidia-smi", "-L"], 5).strip())
        self.cpu_name = self._cpu_name()
        psutil.cpu_percent(percpu=True)
        self.boot_time = psutil.boot_time()

    # ------------------------------------------------------------------ loop
    def start(self) -> None:
        threading.Thread(target=self._fast_loop, name="collect-fast", daemon=True).start()
        threading.Thread(target=self._slow_loop, name="collect-slow", daemon=True).start()

    def _fast_loop(self) -> None:
        while True:
            try:
                self._sample()
            except Exception:
                pass
            time.sleep(2)

    def _slow_loop(self) -> None:
        tick = 0
        while True:
            try:
                self._sample_processes()
                if self._has_nvidia:
                    self.gpu = self._sample_gpu()
                self.downloads = self._sample_downloads()
                if tick % 2 == 0:
                    self.temps = self._sample_temps()
                if tick % 12 == 0:
                    self.wifi = self._sample_wifi()
            except Exception:
                pass
            tick += 1
            time.sleep(5)

    # --------------------------------------------------------------- samples
    def _sample(self) -> None:
        now = time.time()
        dt = max(now - self._last_t, 0.5)
        net = psutil.net_io_counters()
        disk = psutil.disk_io_counters()
        per_core = psutil.cpu_percent(percpu=True)
        cpu = round(sum(per_core) / len(per_core), 1) if per_core else 0.0
        vm = psutil.virtual_memory()
        sw = psutil.swap_memory()
        freq = psutil.cpu_freq()
        bat = psutil.sensors_battery()

        rx = (net.bytes_recv - self._last_net.bytes_recv) / dt
        tx = (net.bytes_sent - self._last_net.bytes_sent) / dt
        rd = (disk.read_bytes - self._last_disk.read_bytes) / dt if disk and self._last_disk else 0
        wr = (disk.write_bytes - self._last_disk.write_bytes) / dt if disk and self._last_disk else 0
        self._last_net, self._last_disk, self._last_t = net, disk, now

        drives = []
        for p in psutil.disk_partitions(all=False):
            if "cdrom" in p.opts or not p.fstype:
                continue
            try:
                u = psutil.disk_usage(p.mountpoint)
            except Exception:
                continue
            drives.append({"mount": p.mountpoint, "fs": p.fstype, "total": u.total, "used": u.used,
                           "free": u.free, "percent": u.percent})

        sample = {
            "ts": now,
            "cpu": {"percent": cpu, "per_core": per_core, "freq_mhz": round(freq.current) if freq else None,
                    "cores": psutil.cpu_count(logical=False), "threads": psutil.cpu_count(), "name": self.cpu_name},
            "ram": {"percent": vm.percent, "used": vm.total - vm.available, "total": vm.total,
                    "available": vm.available},
            "swap": {"percent": sw.percent, "used": sw.used, "total": sw.total},
            "net": {"rx": rx, "tx": tx, "rx_total": net.bytes_recv, "tx_total": net.bytes_sent},
            "disk_io": {"read": rd, "write": wr},
            "drives": drives,
            "battery": ({"percent": round(bat.percent), "plugged": bool(bat.power_plugged),
                         "secs_left": bat.secsleft if bat.secsleft not in (psutil.POWER_TIME_UNLIMITED,
                                                                            psutil.POWER_TIME_UNKNOWN) else None}
                        if bat else None),
            "uptime_s": int(now - self.boot_time),
        }
        with self.lock:
            self.latest = sample
            self.history.append({
                "ts": now, "cpu": cpu, "ram": vm.percent, "rx": rx, "tx": tx,
                "gpu": (self.gpu or {}).get("util"),
                "gpu_temp": (self.gpu or {}).get("temp"),
                "rd": rd, "wr": wr,
                "cpu_temp": self.temps.get("cpu"),
            })

    def _sample_processes(self) -> None:
        now = time.perf_counter()
        ncpu = psutil.cpu_count() or 1
        prev, prev_t = self._proc_cache, getattr(self, "_proc_t", None)
        cache: dict = {}
        procs = []
        for p in winproc.snapshot():
            pid = p["pid"]
            if pid == 0:
                continue
            key = (pid, p["create_time"])
            cache[key] = p["cpu_time"]
            cpu = 0.0
            if prev_t and key in prev:
                cpu = max(0.0, (p["cpu_time"] - prev[key]) / (now - prev_t) / ncpu * 100)
            name = p["name"] or "?"
            procs.append({
                "pid": pid, "name": name, "cpu": round(cpu, 1),
                "mem": p["private_ws"],  # same as Task Manager's "Memory" column
                "user": "System" if p["session"] == 0 else "You",
                "started": p["create_time"], "threads": p["threads"],
                "protected": is_protected(name, pid),
            })
        self._proc_cache, self._proc_t = cache, now

        groups: dict[str, dict] = {}
        for pr in procs:
            g = groups.setdefault(pr["name"].lower(), {"name": pr["name"], "count": 0, "cpu": 0.0, "mem": 0,
                                                       "protected": False})
            g["protected"] = g["protected"] or pr["protected"]
            g["count"] += 1
            g["cpu"] += pr["cpu"]
            g["mem"] += pr["mem"]
        apps = sorted(groups.values(), key=lambda g: (g["mem"]), reverse=True)
        for a in apps:
            a["cpu"] = round(a["cpu"], 1)
        with self.lock:
            self.processes = procs
            self.apps = apps
        self.game = games.detect(procs)

    def _sample_gpu(self) -> dict | None:
        out = run_quiet(["nvidia-smi", "--query-gpu=name,utilization.gpu,memory.used,memory.total,temperature.gpu,power.draw",
                         "--format=csv,noheader,nounits"], 5).strip()
        if not out:
            return None
        parts = [x.strip() for x in out.splitlines()[0].split(",")]

        def num(x):
            try:
                return float(x)
            except ValueError:
                return None
        return {"name": parts[0], "util": num(parts[1]), "mem_used_mb": num(parts[2]),
                "mem_total_mb": num(parts[3]), "temp": num(parts[4]), "power_w": num(parts[5]) if len(parts) > 5 else None}

    def _sample_temps(self) -> dict:
        """CPU temperature from LibreHardwareMonitor's web server (optional, port 8085)."""
        temps: dict = {}
        try:
            r = httpx.get("http://127.0.0.1:8085/data.json", timeout=1.5)
            data = r.json()
        except Exception:
            return temps
        found: list[tuple[str, float]] = []

        def walk(node, path):
            text = node.get("Text", "")
            val = node.get("Value", "")
            if "°C" in str(val):
                try:
                    found.append((" / ".join(path + [text]), float(str(val).replace("°C", "").replace(",", ".").strip())))
                except ValueError:
                    pass
            for c in node.get("Children", []):
                walk(c, path + [text])
        walk(data, [])
        for label, v in found:
            l = label.lower()
            if "cpu" in l and ("package" in l or "tctl" in l or "core (tctl" in l) and "cpu" not in temps:
                temps["cpu"] = v
            if ("gpu core" in l) and "gpu" not in temps:
                temps["gpu"] = v
        if "cpu" not in temps:
            cpu_vals = [v for l, v in found if "cpu" in l.lower() or "core" in l.lower()]
            if cpu_vals:
                temps["cpu"] = max(cpu_vals)
        return temps

    def _sample_wifi(self) -> dict:
        out = run_quiet(["netsh", "wlan", "show", "interfaces"], 5)
        info = {}
        for key, field in (("ssid", r"^\s*SSID\s*:\s*(.+)$"), ("signal", r"^\s*Signal\s*:\s*(\d+)%")):
            m = re.search(field, out, re.M)
            if m:
                info[key] = m.group(1).strip()
        if "signal" in info:
            info["signal"] = int(info["signal"])
        return info

    def _sample_downloads(self) -> dict:
        d = Path(config["downloads_dir"])
        active = []
        now = time.time()
        seen = set()
        try:
            entries = list(os.scandir(d))
        except OSError:
            entries = []
        for e in entries:
            name = e.name.lower()
            if not e.is_file() or not name.endswith(PARTIAL_EXT):
                continue
            try:
                st = e.stat()
            except OSError:
                continue
            seen.add(e.path)
            prev = self._dl_sizes.get(e.path)
            rate = None
            if prev:
                rate = max((st.st_size - prev[1]) / max(now - prev[0], 1), 0)
            self._dl_sizes[e.path] = (now, st.st_size)
            active.append({"name": e.name, "size": st.st_size, "rate": rate, "modified": st.st_mtime})
        for k in list(self._dl_sizes):
            if k not in seen:
                self._dl_sizes.pop(k, None)
        return {"active": active, "count": len(active), "dir": str(d)}

    # --------------------------------------------------------------- helpers
    @staticmethod
    def _cpu_name() -> str:
        out = run_quiet(["powershell", "-NoProfile", "-Command", "(Get-CimInstance Win32_Processor).Name"], 15)
        return out.strip() or "CPU"

    def snapshot(self, full: bool = False, top: int = 15) -> dict:
        with self.lock:
            s = dict(self.latest)
            s["gpu"] = self.gpu
            s["temps"] = self.temps
            s["wifi"] = self.wifi
            s["game"] = self.game
            s["downloads"] = self.downloads
            s["apps"] = self.apps if full else self.apps[:top]
            s["top_cpu"] = sorted(self.apps, key=lambda a: a["cpu"], reverse=True)[:top]
            s["process_count"] = len(self.processes)
        for k, fn in self.extras.items():   # media, updates, battery health
            try:
                s.update(fn()) if k.startswith("*") else s.__setitem__(k, fn())
            except Exception:
                pass
        return s

    def history_since(self, seconds: int) -> list[dict]:
        cutoff = time.time() - seconds
        with self.lock:
            return [h for h in self.history if h["ts"] >= cutoff]

    def process_list(self) -> list[dict]:
        with self.lock:
            return sorted(self.processes, key=lambda p: p["mem"], reverse=True)


collector = Collector()
