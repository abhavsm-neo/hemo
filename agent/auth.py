"""Checks the Supabase login token the dashboard sends, so only you can read or control the agent."""
from __future__ import annotations

import threading
import time

import httpx

from .config import config

_cache: dict[str, tuple[str, float]] = {}
_lock = threading.Lock()


def user_for_token(token: str | None) -> str | None:
    """Return the Supabase user id for an access token, or None. Cached for 5 minutes."""
    if not token:
        return None
    now = time.time()
    with _lock:
        hit = _cache.get(token)
        if hit and hit[1] > now:
            return hit[0]
    try:
        r = httpx.get(f"{config['supabase_url']}/auth/v1/user",
                      headers={"apikey": config["supabase_key"], "Authorization": f"Bearer {token}"}, timeout=8)
    except Exception:
        return None
    if r.status_code != 200:
        return None
    uid = r.json().get("id")
    with _lock:
        if len(_cache) > 200:
            _cache.clear()
        _cache[token] = (uid, now + 300)
    return uid
