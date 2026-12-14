"""Media keys, system volume and what's playing."""
from __future__ import annotations

import asyncio
import ctypes
import logging
import threading
import time

log = logging.getLogger("hemo.media")

VK = {"play_pause": 0xB3, "next": 0xB0, "prev": 0xB1, "mute": 0xAD}
KEYEVENTF_KEYUP = 0x2


def press(key: str) -> None:
    vk = VK[key]
    u = ctypes.windll.user32
    u.keybd_event(vk, 0, 0, 0)
    u.keybd_event(vk, 0, KEYEVENTF_KEYUP, 0)


def _endpoint():
    import comtypes
    from pycaw.pycaw import AudioUtilities
    comtypes.CoInitialize()
    dev = AudioUtilities.GetSpeakers()
    ep = getattr(dev, "EndpointVolume", None)
    if ep is None:  # older pycaw API
        from comtypes import CLSCTX_ALL
        from pycaw.pycaw import IAudioEndpointVolume
        ep = ctypes.cast(dev.Activate(IAudioEndpointVolume._iid_, CLSCTX_ALL, None),
                         ctypes.POINTER(IAudioEndpointVolume))
    return ep


def get_volume() -> dict | None:
    try:
        ep = _endpoint()
        return {"level": round(ep.GetMasterVolumeLevelScalar() * 100), "muted": bool(ep.GetMute())}
    except Exception as e:
        log.debug("volume read failed: %s", e)
        return None


def set_volume(level: int | None = None, muted: bool | None = None) -> dict | None:
    ep = _endpoint()
    if level is not None:
        ep.SetMasterVolumeLevelScalar(max(0, min(100, int(level))) / 100, None)
    if muted is not None:
        ep.SetMute(1 if muted else 0, None)
    return get_volume()


async def _now_playing() -> dict | None:
    from winrt.windows.media.control import GlobalSystemMediaTransportControlsSessionManager as Manager
    mgr = await Manager.request_async()
    s = mgr.get_current_session()
    if s is None:
        return None
    props = await s.try_get_media_properties_async()
    info = s.get_playback_info()
    app = (s.source_app_user_model_id or "").split("!")[-1].removesuffix(".exe")
    return {"title": props.title or "", "artist": props.artist or "", "app": app,
            "playing": int(info.playback_status) == 4}


class MediaWatcher:
    """Keeps volume and now-playing fresh in the background so /api/live stays instant."""

    def __init__(self) -> None:
        self.state: dict = {"volume": None, "now_playing": None}

    def start(self) -> None:
        threading.Thread(target=self._loop, name="media", daemon=True).start()

    def refresh(self) -> None:
        self.state["volume"] = get_volume()
        try:
            self.state["now_playing"] = asyncio.run(_now_playing())
        except Exception as e:
            log.debug("now playing failed: %s", e)
            self.state["now_playing"] = None

    def _loop(self) -> None:
        import comtypes
        comtypes.CoInitialize()
        while True:
            self.refresh()
            time.sleep(3)


media = MediaWatcher()
