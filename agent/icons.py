"""App icons, read from each running program's exe and kept as small PNG data URLs.

Served at /api/icons, and copied once per app to Supabase so they also show in cloud mode
(needs tools/app_icons.sql; without it the copy is skipped).
"""
from __future__ import annotations

import base64
import ctypes
import logging
import struct
import threading
import time
import zlib
from ctypes import wintypes

from . import winproc
from .collect import collector
from .config import config

log = logging.getLogger("hemo.icons")
SIZE = 48

_user32 = ctypes.WinDLL("user32")
_gdi32 = ctypes.WinDLL("gdi32")


class _ICONINFO(ctypes.Structure):
    _fields_ = [("fIcon", wintypes.BOOL), ("x", wintypes.DWORD), ("y", wintypes.DWORD),
                ("mask", wintypes.HBITMAP), ("color", wintypes.HBITMAP)]


class _BITMAP(ctypes.Structure):
    _fields_ = [("type", wintypes.LONG), ("width", wintypes.LONG), ("height", wintypes.LONG),
                ("width_bytes", wintypes.LONG), ("planes", wintypes.WORD), ("bpp", wintypes.WORD),
                ("bits", ctypes.c_void_p)]


class _BITMAPINFO(ctypes.Structure):
    _fields_ = [("size", wintypes.DWORD), ("width", wintypes.LONG), ("height", wintypes.LONG),
                ("planes", wintypes.WORD), ("bpp", wintypes.WORD), ("compression", wintypes.DWORD),
                ("image_size", wintypes.DWORD), ("xppm", wintypes.LONG), ("yppm", wintypes.LONG),
                ("used", wintypes.DWORD), ("important", wintypes.DWORD), ("colors", wintypes.DWORD * 3)]


_user32.PrivateExtractIconsW.argtypes = [wintypes.LPCWSTR, ctypes.c_int, ctypes.c_int, ctypes.c_int,
                                         ctypes.POINTER(wintypes.HICON), ctypes.POINTER(wintypes.UINT),
                                         wintypes.UINT, wintypes.UINT]
_user32.PrivateExtractIconsW.restype = wintypes.UINT
_user32.GetIconInfo.argtypes = [wintypes.HICON, ctypes.POINTER(_ICONINFO)]
_user32.DestroyIcon.argtypes = [wintypes.HICON]
_user32.GetDC.argtypes = [wintypes.HWND]
_user32.GetDC.restype = wintypes.HDC
_user32.ReleaseDC.argtypes = [wintypes.HWND, wintypes.HDC]
_gdi32.GetObjectW.argtypes = [wintypes.HANDLE, ctypes.c_int, ctypes.c_void_p]
_gdi32.DeleteObject.argtypes = [wintypes.HANDLE]
_gdi32.GetDIBits.argtypes = [wintypes.HDC, wintypes.HBITMAP, wintypes.UINT, wintypes.UINT, ctypes.c_void_p,
                             ctypes.POINTER(_BITMAPINFO), wintypes.UINT]


def _pixels(dc, bitmap, w: int, h: int) -> bytearray | None:
    """Top-down BGRA."""
    info = _BITMAPINFO(size=40, width=w, height=-h, planes=1, bpp=32)
    buf = ctypes.create_string_buffer(w * h * 4)
    if not _gdi32.GetDIBits(dc, bitmap, 0, h, buf, ctypes.byref(info), 0):
        return None
    return bytearray(buf.raw)


def _png(w: int, h: int, rgba: bytes) -> bytes:
    def chunk(kind: bytes, data: bytes) -> bytes:
        return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data))
    rows = b"".join(b"\0" + rgba[y * w * 4:(y + 1) * w * 4] for y in range(h))
    return (b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", w, h, 8, 6, 0, 0, 0))
            + chunk(b"IDAT", zlib.compress(rows, 9)) + chunk(b"IEND", b""))


def extract(path: str) -> str | None:
    """The exe's own icon as a data URL, or None if it has none."""
    icon, icon_id = wintypes.HICON(), wintypes.UINT()
    n = _user32.PrivateExtractIconsW(path, 0, SIZE, SIZE, ctypes.byref(icon), ctypes.byref(icon_id), 1, 0)
    if n in (0, 0xFFFFFFFF) or not icon:
        return None
    info = _ICONINFO()
    try:
        if not _user32.GetIconInfo(icon, ctypes.byref(info)):
            return None
        dc = _user32.GetDC(None)
        try:
            bm = _BITMAP()
            if not info.color or not _gdi32.GetObjectW(info.color, ctypes.sizeof(bm), ctypes.byref(bm)):
                return None
            w, h = bm.width, bm.height
            if not 0 < w <= 128 or not 0 < h <= 128:
                return None
            px = _pixels(dc, info.color, w, h)
            if px is None:
                return None
            if not any(px[3::4]):  # old-style icon without alpha: take transparency from the mask
                mask = _pixels(dc, info.mask, w, h)
                px[3::4] = bytes(0 if mask and mask[i] else 255 for i in range(0, w * h * 4, 4))
            px[0::4], px[2::4] = px[2::4], px[0::4]  # BGRA -> RGBA
            url = "data:image/png;base64," + base64.b64encode(_png(w, h, bytes(px))).decode()
            return url if len(url) <= 40000 else None
        finally:
            _user32.ReleaseDC(None, dc)
            for b in (info.color, info.mask):
                if b:
                    _gdi32.DeleteObject(b)
    finally:
        _user32.DestroyIcon(icon)


class Icons:
    def __init__(self) -> None:
        self.cache: dict[str, str | None] = {}  # exe name (lower case) -> data URL, None = has no icon
        self._pushed: set[str] = set()
        self._cloud = None
        self._cloud_off = False

    def all(self) -> dict[str, str]:
        return {k: v for k, v in list(self.cache.items()) if v}

    def refresh(self) -> None:
        for p in collector.process_list():
            name = p["name"].lower()
            if name in self.cache:
                continue
            path = winproc.image_path(p["pid"])
            if not path:
                continue  # not readable through this process; another with the same name may be
            try:
                self.cache[name] = extract(path)
            except OSError:
                self.cache[name] = None

    def push(self) -> None:
        if self._cloud_off or not self._cloud or not config.paired:
            return
        new = [(k, v) for k, v in self.all().items() if k not in self._pushed]
        for i in range(0, len(new), 40):
            batch = new[i:i + 40]
            try:
                self._cloud.rpc("agent_push_icons", p_rows=[{"name": k[:128], "icon": v} for k, v in batch])
            except Exception as e:
                if " 404 " in str(e):  # tools/app_icons.sql has not been run
                    self._cloud_off = True
                    log.info("cloud app icons are off: the database has no agent_push_icons yet")
                else:
                    log.warning("icon push failed: %s", e)
                return
            self._pushed.update(k for k, _ in batch)

    def _loop(self) -> None:
        time.sleep(8)
        while True:
            try:
                self.refresh()
                self.push()
            except Exception as e:
                log.warning("icon refresh failed: %s", e)
            time.sleep(30)

    def start(self, cloud) -> None:
        self._cloud = cloud
        threading.Thread(target=self._loop, name="icons", daemon=True).start()


icons = Icons()
