"""Is a game running? Goes by where the program is installed, or an exclusive full-screen 3D app."""
from __future__ import annotations

import ctypes
import re
from ctypes import wintypes

from . import winproc

_LIBRARY = re.compile(r"\\(?:steamapps\\common|epic games|riot games|xboxgames|gog games|gog galaxy\\games|"
                      r"ubisoft game launcher\\games|ea games|rockstar games)\\([^\\]+)\\", re.I)
# things that live in game libraries but are not games
_NOT_FOLDERS = {"steamworks shared", "wallpaper_engine", "steamvr", "launcher", "riot client", "social club",
                "epic online services", "directxredist"}
_NOT_EXES = re.compile(r"launcher|crash|setup|unins|redist|anticheat|beservice|helper|updater|service|overlay|"
                       r"webview|cefprocess|report", re.I)
_MIN_MEM = 200 * 1024 * 1024
_D3D_FULL_SCREEN = 3  # QUNS_RUNNING_D3D_FULL_SCREEN

_shell32 = ctypes.WinDLL("shell32")
_user32 = ctypes.WinDLL("user32")
_user32.GetForegroundWindow.restype = wintypes.HWND
_user32.GetWindowThreadProcessId.argtypes = [wintypes.HWND, ctypes.POINTER(wintypes.DWORD)]

_paths: dict[tuple, str] = {}


def _full_screen_pid() -> int | None:
    state = ctypes.c_int()
    if _shell32.SHQueryUserNotificationState(ctypes.byref(state)) != 0 or state.value != _D3D_FULL_SCREEN:
        return None
    pid = wintypes.DWORD()
    _user32.GetWindowThreadProcessId(_user32.GetForegroundWindow(), ctypes.byref(pid))
    return pid.value or None


def detect(procs: list[dict]) -> dict | None:
    """{name, exe, since} for the biggest running game, else None."""
    found, alive = [], set()
    for p in procs:
        if p["mem"] < _MIN_MEM or _NOT_EXES.search(p["name"]):
            continue
        key = (p["pid"], p["started"])
        alive.add(key)
        if key not in _paths:
            _paths[key] = winproc.image_path(p["pid"]) or ""
        m = _LIBRARY.search(_paths[key])
        if m and m.group(1).lower() not in _NOT_FOLDERS:
            found.append((p["mem"], m.group(1), p))
    for k in list(_paths):
        if k not in alive:
            del _paths[k]
    if found:
        _, title, p = max(found, key=lambda f: f[0])
    else:
        pid = _full_screen_pid()
        p = next((x for x in procs if x["pid"] == pid), None)
        if not p:
            return None
        title = re.sub(r"\.exe$", "", p["name"], flags=re.I)
    return {"name": title, "exe": p["name"], "since": p["started"]}
