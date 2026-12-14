"""Phone alerts via ntfy.sh plus the rules that trigger them."""
from __future__ import annotations

import json
import logging
import threading
import time

import httpx

from .config import DATA_DIR, config

log = logging.getLogger("hemo.alerts")


STATE_PATH = DATA_DIR / "alert_state.json"


class Alerts:
    def __init__(self) -> None:
        # Cooldowns survive restarts so a reboot doesn't re-send "drive almost full"
        try:
            self._last_sent: dict[str, float] = json.loads(STATE_PATH.read_text("utf-8"))
        except Exception:
            self._last_sent = {}
        self._since: dict[str, float] = {}
        self._prev_downloads = 0
        self.cloud = None  # set by cloud.py to log alerts in Supabase

    # ------------------------------------------------------------ sending
    def send(self, kind: str, title: str, message: str, priority: int = 3, tags: list[str] | None = None,
             cooldown_s: float = 0) -> bool:
        now = time.time()
        if cooldown_s and now - self._last_sent.get(kind, 0) < cooldown_s:
            return False
        self._last_sent[kind] = now
        try:
            STATE_PATH.write_text(json.dumps(self._last_sent), "utf-8")
        except OSError:
            pass
        topic = config["ntfy_topic"]
        name = config["device_name"] or "Laptop"

        def _post():
            try:
                httpx.post("https://ntfy.sh/", json={"topic": topic, "title": f"{name}: {title}",
                                                     "message": message, "priority": priority,
                                                     "tags": tags or []}, timeout=10)
            except Exception as e:
                log.warning("ntfy send failed: %s", e)
            if self.cloud:
                self.cloud.log_alert(kind, f"{title}: {message}")
        threading.Thread(target=_post, daemon=True).start()
        return True

    # -------------------------------------------------------------- rules
    def _sustained(self, key: str, cond: bool, minutes: float) -> bool:
        now = time.time()
        if not cond:
            self._since.pop(key, None)
            return False
        start = self._since.setdefault(key, now)
        return now - start >= minutes * 60

    def evaluate(self, s: dict) -> None:
        if not s:
            return
        from .acks import acks  # issues you tapped "Got it" on stay quiet until they get worse

        cpu = s.get("cpu", {}).get("percent", 0)
        if self._sustained("cpu", cpu >= config["alert_cpu_pct"], config["alert_cpu_minutes"]) and not acks.hidden("cpu"):
            top = ", ".join(a["name"] for a in s.get("top_cpu", [])[:3])
            self.send("cpu", "CPU is maxed out",
                      f"CPU at {cpu:.0f}% for {config['alert_cpu_minutes']}+ min. Top: {top}",
                      priority=4, tags=["fire"], cooldown_s=3600)

        ram = s.get("ram", {}).get("percent", 0)
        if self._sustained("ram", ram >= config["alert_ram_pct"], config["alert_ram_minutes"]) and not acks.hidden("ram"):
            top = ", ".join(a["name"] for a in s.get("apps", [])[:3])
            self.send("ram", "RAM almost full", f"RAM at {ram:.0f}%. Biggest: {top}",
                      priority=4, tags=["warning"], cooldown_s=3600)

        for d in s.get("drives", []):
            key = "disk:" + d["mount"].rstrip("\\")
            if d["percent"] >= config["alert_disk_pct"] and not acks.hidden(key, d):
                self.send(f"disk{d['mount']}", f"Drive {d['mount']} almost full",
                          f"{d['percent']:.0f}% used, {d['free'] / 1e9:.1f} GB free",
                          priority=4, tags=["floppy_disk"], cooldown_s=12 * 3600)

        upd = s.get("updates") or {}
        if upd.get("reboot") and not acks.hidden("updates", upd):
            self.send("updates", "Restart needed for updates",
                      "Windows has updates waiting. The next shutdown or restart may take longer.",
                      tags=["arrows_counterclockwise"], cooldown_s=24 * 3600)

        bh = s.get("battery_health") or {}
        if bh.get("health") is not None and bh["health"] < 70 and not acks.hidden("battery_health", bh):
            self.send("battery_health", "Battery is worn",
                      f"It holds {bh['health']:.0f}% of its original charge.",
                      tags=["battery"], cooldown_s=30 * 86400)

        bat = s.get("battery")
        if bat and not bat["plugged"] and bat["percent"] <= config["alert_battery_pct"] and not acks.hidden("battery_low"):
            self.send("battery", "Battery low", f"{bat['percent']}% and not charging",
                      priority=4, tags=["battery"], cooldown_s=3600)
        elif bat and bat["plugged"]:
            self._last_sent.pop("battery", None)

        n = s.get("downloads", {}).get("count", 0)
        if self._prev_downloads > 0 and n == 0:
            self.send("downloads", "Downloads finished", "No more partial files in your Downloads folder.",
                      tags=["white_check_mark"], cooldown_s=120)
        self._prev_downloads = n


alerts = Alerts()
