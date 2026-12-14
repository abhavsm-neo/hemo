"""Local HTTP API + dashboard. Listens on 127.0.0.1 only; Tailscale Serve publishes it to your tailnet."""
from __future__ import annotations

import logging
import threading
import time
import winreg
from pathlib import Path

import psutil
from fastapi import FastAPI, HTTPException, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, JSONResponse
from fastapi.staticfiles import StaticFiles

from .actions import ActionError, controller
from .auth import user_for_token
from .cloud import cloud
from .collect import collector
from .config import VERSION, WEB_DIR, config
from .icons import icons
from .storage import scanner
from .timeline import read_power_events

log = logging.getLogger("hemo.server")
app = FastAPI(title="HeMo agent", version=VERSION, docs_url=None, redoc_url=None)

app.add_middleware(
    CORSMiddleware,
    allow_origins=list(config["allowed_origins"] or []),
    allow_methods=["GET", "POST"],
    allow_headers=["Authorization", "Content-Type"],
)

OPEN_PATHS = {"/api/health", "/api/setup"}
UNPAIRED_PATHS = {"/api/pair", "/api/setup/pin"}


@app.middleware("http")
async def require_login(request: Request, call_next):
    path = request.url.path
    if request.method == "OPTIONS" or not path.startswith("/api/") or path in OPEN_PATHS:
        return await call_next(request)
    auth = request.headers.get("authorization", "")
    token = auth[7:] if auth.lower().startswith("bearer ") else None
    uid = await _run(user_for_token, token)
    if not uid:
        return JSONResponse({"detail": "Sign in required"}, status_code=401)
    owner = config["owner_id"]
    if owner and uid != owner:
        return JSONResponse({"detail": "This laptop belongs to a different account"}, status_code=403)
    if not owner and path not in UNPAIRED_PATHS:
        return JSONResponse({"detail": "Laptop not linked yet"}, status_code=409)
    request.state.uid = uid
    return await call_next(request)


async def _run(fn, *args):
    import anyio
    return await anyio.to_thread.run_sync(fn, *args)


# ---------------------------------------------------------------- setup
@app.get("/api/health")
def health():
    return {"ok": True, "version": VERSION}


@app.get("/api/setup")
def setup_info():
    return {
        "version": VERSION,
        "paired": config.paired,
        "pin_set": config.pin_set,
        "device_name": config["device_name"],
        "device_id": config["device_id"],
        "agent_url": cloud.agent_url,
    }


@app.post("/api/setup/pin")
async def set_pin(request: Request):
    body = await request.json()
    pin = str(body.get("pin", ""))
    if not pin.isdigit() or not 4 <= len(pin) <= 8:
        raise HTTPException(400, "PIN must be 4–8 digits")
    if config.pin_set and not config.check_pin(body.get("old_pin")):
        raise HTTPException(403, "Current PIN is wrong")
    config.set_pin(pin)
    return {"ok": True}


@app.post("/api/pair")
async def pair(request: Request):
    body = await request.json()
    if config.paired and config["owner_id"] and config["owner_id"] != request.state.uid:
        raise HTTPException(403, "Already linked to another account")
    if not body.get("token") or not body.get("device_id"):
        raise HTTPException(400, "token and device_id required")
    config.update(device_token=body["token"], device_id=body["device_id"],
                  device_name=body.get("name") or "Laptop", owner_id=request.state.uid)
    cloud._topic_sent = False
    return {"ok": True, "ntfy_topic": config["ntfy_topic"]}


# ----------------------------------------------------------------- live
@app.get("/api/live")
def live():
    s = collector.snapshot(top=15)
    s["control"] = controller.status()
    s["agent"] = {"version": VERSION, "cloud_ok": cloud.last_ok, "cloud_error": cloud.last_error,
                  "ntfy_topic": config["ntfy_topic"], "device_name": config["device_name"]}
    s["storage_scan"] = {"finished": (scanner.result or {}).get("finished"), "scanning": scanner.scanning,
                         "progress": scanner.progress}
    return s


@app.get("/api/history")
def history(minutes: int = 20):
    return collector.history_since(min(minutes, 20) * 60)


@app.get("/api/icons")
def app_icons():
    return icons.all()


@app.get("/api/processes")
def processes():
    return {"processes": collector.process_list(), "apps": collector.snapshot(full=True)["apps"]}


@app.get("/api/storage")
def storage():
    r = scanner.result or {}
    return {**r, "scanning": scanner.scanning, "progress": scanner.progress}


@app.get("/api/timeline")
def timeline():
    return read_power_events(200)


_services_cache: dict = {"t": 0, "data": []}


@app.get("/api/services")
def services():
    if time.time() - _services_cache["t"] > 120:
        out = []
        for s in psutil.win_service_iter():
            try:
                d = s.as_dict()
            except Exception:
                continue
            out.append({k: d.get(k) for k in ("name", "display_name", "status", "start_type", "pid", "username")})
        out.sort(key=lambda x: (x["status"] != "running", (x["display_name"] or "").lower()))
        _services_cache.update(t=time.time(), data=out)
    return _services_cache["data"]


@app.get("/api/startup")
def startup_apps():
    items = []
    keys = [
        (winreg.HKEY_CURRENT_USER, r"Software\Microsoft\Windows\CurrentVersion\Run", "You",
         r"Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run", "run"),
        (winreg.HKEY_LOCAL_MACHINE, r"Software\Microsoft\Windows\CurrentVersion\Run", "All users",
         r"Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run", None),
        (winreg.HKEY_LOCAL_MACHINE, r"Software\WOW6432Node\Microsoft\Windows\CurrentVersion\Run", "All users",
         r"Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run32", None),
    ]
    for hive, path, scope, approved, kind in keys:
        disabled = _disabled_startup(hive, approved)
        try:
            with winreg.OpenKey(hive, path) as k:
                i = 0
                while True:
                    try:
                        name, val, _ = winreg.EnumValue(k, i)
                    except OSError:
                        break
                    items.append({"name": name, "command": str(val), "scope": scope,
                                  "enabled": name not in disabled, "kind": kind, "key": name})
                    i += 1
        except OSError:
            pass
    folder = Path.home() / r"AppData\Roaming\Microsoft\Windows\Start Menu\Programs\Startup"
    disabled = _disabled_startup(winreg.HKEY_CURRENT_USER,
                                 r"Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\StartupFolder")
    if folder.exists():
        for f in folder.iterdir():
            if f.name.lower() != "desktop.ini":
                items.append({"name": f.stem, "command": str(f), "scope": "Startup folder",
                              "enabled": f.name not in disabled, "kind": "folder", "key": f.name})
    return items


def _disabled_startup(hive, path) -> set[str]:
    out = set()
    try:
        with winreg.OpenKey(hive, path) as k:
            i = 0
            while True:
                try:
                    name, val, _ = winreg.EnumValue(k, i)
                except OSError:
                    break
                if isinstance(val, bytes) and val and val[0] % 2 == 1:  # odd first byte = disabled
                    out.add(name)
                i += 1
    except OSError:
        pass
    return out


# -------------------------------------------------------------- actions
@app.post("/api/action")
async def action(request: Request):
    body = await request.json()
    try:
        return await _run(lambda: controller.run(body.get("action", ""), body.get("args") or {}, body.get("pin"),
                                                 body.get("assertion")))
    except ActionError as e:
        raise HTTPException(400, str(e))
    except psutil.NoSuchProcess:
        raise HTTPException(404, "That process already exited")
    except psutil.AccessDenied:
        raise HTTPException(403, "Windows denied access (process runs as admin/system)")


# ------------------------------------------------------------ dashboard
@app.get("/")
def index():
    return FileResponse(WEB_DIR / "index.html", headers={"Cache-Control": "no-cache"})


app.mount("/", StaticFiles(directory=WEB_DIR), name="web")
