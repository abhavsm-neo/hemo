"""Slow-changing system facts: Windows Update status and battery health (with its history)."""
from __future__ import annotations

import json
import logging
import tempfile
import threading
import time
import winreg
import xml.etree.ElementTree as ET
from pathlib import Path

from .collect import run_quiet

log = logging.getLogger("hemo.sysinfo")

REBOOT_KEYS = [
    r"SOFTWARE\Microsoft\Windows\CurrentVersion\WindowsUpdate\Auto Update\RebootRequired",
    r"SOFTWARE\Microsoft\Windows\CurrentVersion\Component Based Servicing\RebootPending",
]

UPDATE_PS = (
    "$ErrorActionPreference='Stop';"
    "$s=New-Object -ComObject Microsoft.Update.Session;"
    "$r=$s.CreateUpdateSearcher().Search(\"IsInstalled=0 and IsHidden=0\");"
    "@($r.Updates | ForEach-Object { [pscustomobject]@{title=$_.Title; downloaded=$_.IsDownloaded;"
    " security=[bool]($_.Categories | Where-Object { $_.Name -match 'Security' })} }) | ConvertTo-Json -Compress"
)


def reboot_pending() -> bool:
    for path in REBOOT_KEYS:
        try:
            winreg.CloseKey(winreg.OpenKey(winreg.HKEY_LOCAL_MACHINE, path))
            return True
        except OSError:
            continue
    return False


class SysInfo:
    def __init__(self) -> None:
        self.updates: dict = {"reboot": reboot_pending(), "available": [], "checked": None, "error": None}
        self.battery: dict | None = None        # {design, full, health, cycles}
        self.battery_history: list[dict] = []   # [{day, design, full, cycles}]
        self.on_battery_history = None          # set by cloud.py
        self._lock = threading.Lock()

    def start(self) -> None:
        threading.Thread(target=self._loop, name="sysinfo", daemon=True).start()

    # -------------------------------------------------------------- loops
    def _loop(self) -> None:
        time.sleep(90)  # let startup settle
        last_updates = last_battery = 0.0
        while True:
            now = time.time()
            try:
                self.updates["reboot"] = reboot_pending()
            except Exception:
                pass
            if now - last_battery > 12 * 3600:
                last_battery = now
                self._read_battery()
            if now - last_updates > 6 * 3600:
                last_updates = now
                self._check_updates()
            time.sleep(300)

    def _check_updates(self) -> None:
        out = run_quiet(["powershell", "-NoProfile", "-NonInteractive", "-Command", UPDATE_PS], 600)
        try:
            items = json.loads(out) if out.strip() else []
            if isinstance(items, dict):
                items = [items]
            self.updates.update({"available": items[:20], "checked": time.time(), "error": None})
        except Exception as e:
            self.updates.update({"checked": time.time(), "error": "Couldn't check for updates"})
            log.warning("update check failed: %s (%r)", e, out[:200])

    def _read_battery(self) -> None:
        path = Path(tempfile.gettempdir()) / "hemo-battery.xml"
        run_quiet(["powercfg", "/batteryreport", "/xml", "/output", str(path)], 60)
        try:
            root = ET.parse(path).getroot()
        except Exception as e:
            log.info("no battery report: %s", e)
            return
        finally:
            path.unlink(missing_ok=True)
        ns = {"b": root.tag.split("}")[0].strip("{")} if root.tag.startswith("{") else {}
        q = (lambda p: "/".join(f"b:{x}" for x in p.split("/"))) if ns else (lambda p: p)
        bat = root.find(q("Batteries/Battery"), ns)
        if bat is not None:
            def num(tag):
                el = bat.find(q(tag), ns)
                try:
                    return int(el.text) if el is not None and el.text else None
                except ValueError:
                    return None
            design, full, cycles = num("DesignCapacity"), num("FullChargeCapacity"), num("CycleCount")
            if design and full:
                self.battery = {"design": design, "full": full, "cycles": cycles or None,
                                "health": round(full / design * 100, 1)}
        hist: dict[str, dict] = {}
        for h in root.findall(q("History/HistoryEntry"), ns):
            day = (h.get("LocalStartDate") or "")[:10]
            try:
                design, full = int(h.get("DesignCapacity") or 0), int(h.get("FullChargeCapacity") or 0)
            except ValueError:
                continue
            if day and design and full:
                hist[day] = {"day": day, "design": design, "full": full,
                             "cycles": int(h.get("CycleCount") or 0) or None}
        if self.battery:
            today = time.strftime("%Y-%m-%d")
            hist[today] = {"day": today, "design": self.battery["design"], "full": self.battery["full"],
                           "cycles": self.battery["cycles"]}
        self.battery_history = sorted(hist.values(), key=lambda r: r["day"])
        if self.on_battery_history and self.battery_history:
            self.on_battery_history(self.battery_history)

    def state(self) -> dict:
        u = self.updates
        return {
            "updates": {"reboot": u["reboot"], "count": len(u["available"]),
                        "titles": [a.get("title") for a in u["available"][:5]],
                        "downloaded": sum(1 for a in u["available"] if a.get("downloaded")),
                        "checked": u["checked"], "error": u["error"]},
            "battery_health": self.battery,
        }


sysinfo = SysInfo()
