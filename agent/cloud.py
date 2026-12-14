"""Supabase sync: heartbeat + state, metrics, disk snapshots, power timeline, command queue."""
from __future__ import annotations

import json
import logging
import threading
import time

import httpx

from .actions import ActionError, controller
from .alerts import alerts
from .collect import collector, run_quiet
from .config import VERSION, config
from .icons import icons
from .storage import scanner
from .timeline import read_power_events

log = logging.getLogger("hemo.cloud")


def tailscale_url() -> str | None:
    try:
        data = json.loads(run_quiet(["tailscale", "status", "--json"], 10) or "{}")
        dns = (data.get("Self") or {}).get("DNSName", "").rstrip(".")
        return f"https://{dns}" if dns else None
    except Exception:
        return None


class Cloud:
    def __init__(self) -> None:
        self.client = httpx.Client(timeout=15)
        self.agent_url = tailscale_url()
        self.last_ok: float | None = None
        self.last_error: str | None = None
        self._topic_sent = False
        self._pushes = 0
        self._acks_at = 0.0
        alerts.cloud = self
        scanner.on_complete = self.push_disk
        from .sysinfo import sysinfo
        sysinfo.on_battery_history = self.push_battery

    # --------------------------------------------------------------- rpc
    def rpc(self, fn: str, **params):
        if not config.paired:
            return None
        r = self.client.post(f"{config['supabase_url']}/rest/v1/rpc/{fn}",
                             headers={"apikey": config["supabase_key"], "Content-Type": "application/json"},
                             json={"p_token": config["device_token"], **params})
        if r.status_code >= 400:
            raise RuntimeError(f"{fn}: {r.status_code} {r.text[:200]}")
        return r.json() if r.content else None

    # ------------------------------------------------------------- loops
    def start(self) -> None:
        threading.Thread(target=self._push_loop, name="cloud-push", daemon=True).start()
        threading.Thread(target=self._command_loop, name="cloud-commands", daemon=True).start()
        threading.Thread(target=self._events_loop, name="cloud-events", daemon=True).start()
        icons.start(self)

    def build_state(self) -> dict:
        s = collector.snapshot(top=12)
        s.update({
            "control": controller.status(),
            "agent_url": self.agent_url,
            "agent_version": VERSION,
            "storage_scan": {"finished": (scanner.result or {}).get("finished"), "scanning": scanner.scanning},
            "cleanup": (scanner.result or {}).get("cleanup"),
        })
        return s

    @staticmethod
    def top_apps(s: dict) -> list[dict]:
        """Biggest 8 by memory plus the 4 busiest by CPU, for per-app history."""
        seen, out = set(), []
        for a in (s.get("apps") or [])[:8] + (s.get("top_cpu") or [])[:4]:
            if a["name"] in seen:
                continue
            seen.add(a["name"])
            out.append({"name": a["name"], "mem": int(a.get("mem") or 0), "cpu": round(a.get("cpu") or 0, 1)})
        return out

    @staticmethod
    def metrics_row(s: dict) -> dict:
        drives = s.get("drives") or []
        sysd = next((d for d in drives if d["mount"].upper().startswith("C")), drives[0] if drives else None)
        bat = s.get("battery") or {}
        return {
            "cpu": s.get("cpu", {}).get("percent"),
            "ram": s.get("ram", {}).get("percent"),
            "swap": s.get("swap", {}).get("percent"),
            "gpu": (s.get("gpu") or {}).get("util"),
            "cpu_temp": (s.get("temps") or {}).get("cpu"),
            "gpu_temp": (s.get("gpu") or {}).get("temp") or (s.get("temps") or {}).get("gpu"),
            "net_rx": s.get("net", {}).get("rx"),
            "net_tx": s.get("net", {}).get("tx"),
            "battery": bat.get("percent"),
            "plugged": bat.get("plugged"),
            "disk_used_pct": sysd["percent"] if sysd else None,
        }

    def _push_loop(self) -> None:
        time.sleep(5)
        while True:
            try:
                if config.paired and time.time() - self._acks_at > 60:
                    from .acks import acks
                    try:
                        acks.update(self.rpc("agent_get_acks") or [])
                        self._acks_at = time.time()
                    except Exception as e:
                        log.warning("acks fetch failed: %s", e)
                s = self.build_state()
                alerts.evaluate(s)
                if config.paired:
                    row = self.metrics_row(s)
                    self._pushes += 1
                    if self._pushes % 6 == 1:  # top apps once a minute is plenty for history
                        row["apps"] = self.top_apps(s)
                    self.rpc("agent_push", p_state=s, p_metrics=row)
                    if not self._topic_sent:
                        self.rpc("agent_set_topic", p_topic=config["ntfy_topic"])
                        self._topic_sent = True
                    self.last_ok, self.last_error = time.time(), None
            except Exception as e:
                self.last_error = str(e)[:300]
                log.warning("push failed: %s", e)
            time.sleep(config["push_every_s"])

    def _command_loop(self) -> None:
        while True:
            time.sleep(config["command_poll_s"])
            if not config.paired:
                continue
            try:
                cmds = self.rpc("agent_take_commands") or []
            except Exception as e:
                log.warning("command poll failed: %s", e)
                time.sleep(10)
                continue
            for c in cmds:
                args = dict(c.get("args") or {})
                pin = args.pop("pin", None)
                assertion = args.pop("assertion", None)
                try:
                    res = controller.run(c["action"], args, pin, assertion)
                    ok, msg = True, res.get("message", "ok")
                except ActionError as e:
                    ok, msg = False, str(e)
                except Exception as e:
                    ok, msg = False, f"Error: {e}"
                try:
                    self.rpc("agent_finish_command", p_id=c["id"], p_ok=ok, p_result=msg)
                except Exception as e:
                    log.warning("finish command failed: %s", e)

    def _events_loop(self) -> None:
        time.sleep(20)
        while True:
            try:
                if config.paired:
                    ev = read_power_events(200)
                    if ev:
                        self.rpc("agent_push_events", p_events=ev)
            except Exception as e:
                log.warning("events push failed: %s", e)
            time.sleep(600)

    # ------------------------------------------------------------ one-offs
    def push_disk(self, result: dict) -> None:
        try:
            self.rpc("agent_push_disk", p_drives=result.get("drives", []), p_folders=scanner.flatten(result))
        except Exception as e:
            log.warning("disk push failed: %s", e)

    def push_battery(self, rows: list[dict]) -> None:
        try:
            self.rpc("agent_push_battery", p_rows=rows)
        except Exception as e:
            log.warning("battery push failed: %s", e)

    def log_alert(self, kind: str, message: str) -> None:
        try:
            self.rpc("agent_alert", p_kind=kind, p_message=message)
        except Exception as e:
            log.warning("alert log failed: %s", e)


cloud = Cloud()
