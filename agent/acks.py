"""'Got it' acknowledgements from the dashboard. Same rules as web/app.js (isHidden / isWorse)."""
from __future__ import annotations

import time
from datetime import datetime


class Acks:
    def __init__(self) -> None:
        self.items: dict[str, dict] = {}

    def update(self, rows: list[dict]) -> None:
        self.items = {r["key"]: r for r in rows or []}

    @staticmethod
    def worse(key: str, b: dict, cur: dict) -> bool:
        if key.startswith("disk:"):
            return cur.get("percent", 0) >= b.get("percent", 0) + 3 or cur.get("free", 0) <= b.get("free", 0) / 2
        if key == "battery_health":
            return cur.get("health", 100) <= b.get("health", 0) - 5
        if key == "updates":
            return cur.get("count", 0) > b.get("count", 0) or (bool(cur.get("reboot")) and not b.get("reboot"))
        return False

    def hidden(self, key: str, cur: dict | None = None) -> bool:
        a = self.items.get(key)
        if not a:
            return False
        mode = a.get("mode")
        if mode == "forever":
            return True
        if mode == "until":
            try:
                until = datetime.fromisoformat(str(a.get("until")).replace("Z", "+00:00")).timestamp()
            except Exception:
                return False
            return time.time() < until
        if mode == "worse":
            return not self.worse(key, a.get("baseline") or {}, cur or {})
        return False


acks = Acks()
