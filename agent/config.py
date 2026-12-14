"""Persistent settings for the HeMo agent (stored in data/config.json, never committed)."""
from __future__ import annotations

import hashlib
import hmac
import json
import os
import secrets
import threading
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DATA_DIR = ROOT / "data"
DATA_DIR.mkdir(exist_ok=True)
CONFIG_PATH = DATA_DIR / "config.json"
WEB_DIR = ROOT / "web"

VERSION = "1.0.0"

DEFAULTS: dict = {
    "port": 8765,
    # Supabase project URL and publishable key; the device token is the secret
    "supabase_url": "",  # set these two in data/config.json
    "supabase_key": "",
    "device_token": None,
    "device_id": None,
    "device_name": None,
    "owner_id": None,
    # Security
    "pin_hash": None,
    "pin_salt": None,
    "allowed_origins": [],
    # Alerts (ntfy.sh topic is generated on first run; subscribe to it in the ntfy app)
    "ntfy_topic": None,
    "alert_cpu_pct": 90,
    "alert_cpu_minutes": 10,
    "alert_ram_pct": 92,
    "alert_ram_minutes": 5,
    "alert_disk_pct": 90,
    "alert_battery_pct": 15,
    # Downloads + auto shutdown
    "downloads_dir": str(Path.home() / "Downloads"),
    "idle_net_kbps": 100,
    "idle_minutes": 5,
    # Storage scan
    "scan_every_hours": 6,
    # Sync cadence
    "push_every_s": 10,
    "command_poll_s": 4,
    # Fingerprint unlock (WebAuthn passkeys): [{id, public_key, sign_count, rp_id, name, created}]
    "passkeys": [],
}


class Config:
    def __init__(self) -> None:
        self._lock = threading.Lock()
        self.data: dict = dict(DEFAULTS)
        if CONFIG_PATH.exists():
            try:
                self.data.update(json.loads(CONFIG_PATH.read_text("utf-8")))
            except Exception:
                pass
        if not self.data.get("ntfy_topic"):
            self.data["ntfy_topic"] = "hemo-" + secrets.token_hex(8)
        self.save()

    def __getitem__(self, key: str):
        return self.data.get(key, DEFAULTS.get(key))

    def get(self, key: str, default=None):
        return self.data.get(key, default)

    def update(self, **kwargs) -> None:
        with self._lock:
            self.data.update(kwargs)
            self.save()

    def save(self) -> None:
        tmp = CONFIG_PATH.with_suffix(".tmp")
        tmp.write_text(json.dumps(self.data, indent=2), "utf-8")
        os.replace(tmp, CONFIG_PATH)

    # --- PIN -------------------------------------------------------------
    @property
    def pin_set(self) -> bool:
        return bool(self.data.get("pin_hash"))

    def set_pin(self, pin: str) -> None:
        salt = secrets.token_hex(16)
        self.update(pin_salt=salt, pin_hash=_hash_pin(pin, salt))

    def check_pin(self, pin: str | None) -> bool:
        if not self.pin_set or not pin:
            return False
        return hmac.compare_digest(_hash_pin(str(pin), self.data["pin_salt"]), self.data["pin_hash"])

    @property
    def paired(self) -> bool:
        return bool(self.data.get("device_token"))


def _hash_pin(pin: str, salt: str) -> str:
    return hashlib.pbkdf2_hmac("sha256", pin.encode(), bytes.fromhex(salt), 200_000).hex()


config = Config()
