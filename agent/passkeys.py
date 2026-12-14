"""Fingerprint unlock with WebAuthn passkeys.

Challenges are stateless so they work through the cloud too: the phone puts
{"p": purpose, "a": action, "t": ms, "n": nonce} in the challenge, the authenticator
signs it, and we check the purpose/action, that it's under 2 minutes old and that the
nonce hasn't been used. The private key never leaves the phone.
"""
from __future__ import annotations

import base64
import json
import threading
import time
from urllib.parse import urlparse

from webauthn import verify_authentication_response, verify_registration_response
from webauthn.helpers import base64url_to_bytes, bytes_to_base64url

from .config import config

MAX_AGE_MS = 120_000
_used: dict[str, float] = {}
_lock = threading.Lock()


class PasskeyError(Exception):
    pass


def _origins() -> list[str]:
    out = list(config["allowed_origins"] or [])
    out += [f"http://127.0.0.1:{config['port']}", f"http://localhost:{config['port']}"]
    try:
        from .cloud import cloud
        if cloud.agent_url:
            out.append(cloud.agent_url)
    except Exception:
        pass
    return out


def _client_data(cred: dict) -> tuple[dict, bytes]:
    try:
        raw = base64url_to_bytes(cred["response"]["clientDataJSON"])
        cd = json.loads(raw)
        challenge = base64url_to_bytes(cd["challenge"])
        return cd, challenge
    except Exception:
        raise PasskeyError("Fingerprint data was malformed")


def _check_challenge(challenge: bytes, purpose: str, action: str | None) -> None:
    try:
        c = json.loads(challenge)
    except Exception:
        raise PasskeyError("Fingerprint challenge was malformed")
    if c.get("p") != purpose or (action is not None and c.get("a") != action):
        raise PasskeyError("That fingerprint check was for a different action")
    now_ms = time.time() * 1000
    if not isinstance(c.get("t"), (int, float)) or abs(now_ms - c["t"]) > MAX_AGE_MS:
        raise PasskeyError("Fingerprint check expired. Try again.")
    nonce = str(c.get("n") or "")
    if len(nonce) < 16:
        raise PasskeyError("Fingerprint challenge was malformed")
    with _lock:
        for k in [k for k, t in _used.items() if now_ms - t > 2 * MAX_AGE_MS]:
            _used.pop(k, None)
        if nonce in _used:
            raise PasskeyError("That fingerprint check was already used")
        _used[nonce] = now_ms


def _origin_ok(cd: dict) -> tuple[str, str]:
    origin = cd.get("origin", "")
    if origin not in _origins():
        raise PasskeyError("Fingerprint unlock isn't allowed from this address")
    return origin, urlparse(origin).hostname or ""


def register(cred: dict, name: str) -> None:
    cd, challenge = _client_data(cred)
    _check_challenge(challenge, "hemo-reg", None)
    origin, rp_id = _origin_ok(cd)
    try:
        v = verify_registration_response(credential=cred, expected_challenge=challenge, expected_origin=origin,
                                          expected_rp_id=rp_id, require_user_verification=True)
    except Exception as e:
        raise PasskeyError(f"Couldn't verify the fingerprint setup: {e}")
    cid = bytes_to_base64url(v.credential_id)
    keys = [p for p in config["passkeys"] or [] if p["id"] != cid]
    keys.append({"id": cid, "public_key": base64.b64encode(v.credential_public_key).decode(),
                 "sign_count": v.sign_count, "rp_id": rp_id, "name": str(name)[:40], "created": time.time()})
    config.update(passkeys=keys[-10:])


def verify(action: str, cred: dict) -> None:
    cd, challenge = _client_data(cred)
    origin, rp_id = _origin_ok(cd)
    key = next((p for p in config["passkeys"] or [] if p["id"] == cred.get("id") and p["rp_id"] == rp_id), None)
    if key is None:
        raise PasskeyError("This fingerprint isn't set up on the laptop. Use your PIN.")
    _check_challenge(challenge, "hemo-act", action)
    try:
        v = verify_authentication_response(
            credential=cred, expected_challenge=challenge, expected_rp_id=rp_id, expected_origin=origin,
            credential_public_key=base64.b64decode(key["public_key"]),
            credential_current_sign_count=key.get("sign_count") or 0, require_user_verification=True)
    except Exception as e:
        raise PasskeyError(f"Fingerprint didn't verify: {e}")
    if v.new_sign_count:
        keys = config["passkeys"]
        for p in keys:
            if p["id"] == key["id"]:
                p["sign_count"] = v.new_sign_count
        config.update(passkeys=keys)
