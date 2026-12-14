"""Remote controls: power actions, kill, keep-awake, 'when downloads finish' and timers, cleanup."""
from __future__ import annotations

import ctypes
import logging
import threading
import time

import psutil

from .alerts import alerts
from .collect import collector, is_protected, run_quiet
from .config import config
from .storage import clear_temp, empty_recycle_bin, scanner

log = logging.getLogger("hemo.actions")

ES_CONTINUOUS = 0x80000000
ES_SYSTEM_REQUIRED = 0x00000001

# Actions that need the PIN. Everything else (cancel, lock, keep-awake) is harmless.
PIN_REQUIRED = {"shutdown", "restart", "sleep", "hibernate", "kill", "kill_app", "plan", "cleanup", "startup",
                "passkey_add", "passkey_remove"}
PIN_ONLY = {"passkey_add"}  # adding a fingerprint always needs the real PIN
POWER_ACTIONS = {"shutdown", "restart", "sleep", "hibernate"}


class ActionError(Exception):
    pass


class KeepAwake:
    """SetThreadExecutionState must be held by a long-lived thread."""

    def __init__(self) -> None:
        self.manual = False
        self.reasons: set[str] = set()
        self._wake = threading.Event()
        threading.Thread(target=self._loop, name="keep-awake", daemon=True).start()

    @property
    def active(self) -> bool:
        return self.manual or bool(self.reasons)

    def set_manual(self, on: bool) -> None:
        self.manual = on
        self._wake.set()

    def hold(self, reason: str, on: bool) -> None:
        (self.reasons.add if on else self.reasons.discard)(reason)
        self._wake.set()

    def _loop(self) -> None:
        k32 = ctypes.windll.kernel32
        while True:
            if self.active:
                k32.SetThreadExecutionState(ES_CONTINUOUS | ES_SYSTEM_REQUIRED)
            else:
                k32.SetThreadExecutionState(ES_CONTINUOUS)
            self._wake.wait(30)
            self._wake.clear()


class Controller:
    def __init__(self) -> None:
        self.keep_awake = KeepAwake()
        self.plan: dict | None = None        # armed auto action
        self.pending: dict | None = None     # power action counting down
        self._fails: list[float] = []
        self._lock = threading.Lock()
        threading.Thread(target=self._plan_loop, name="power-plan", daemon=True).start()

    # ------------------------------------------------------------- public
    def status(self) -> dict:
        return {
            "keep_awake": self.keep_awake.active,
            "keep_awake_manual": self.keep_awake.manual,
            "plan": self.plan,
            "pending": self.pending,
            "passkeys": [{"id": p["id"], "name": p.get("name"), "rp_id": p["rp_id"]} for p in config["passkeys"] or []],
        }

    def run(self, action: str, args: dict | None = None, pin: str | None = None,
            assertion: dict | None = None) -> dict:
        args = args or {}
        if action in PIN_REQUIRED:
            if assertion and action not in PIN_ONLY:
                self._check_passkey(action, assertion)
            else:
                self._check_pin(pin)
        fn = getattr(self, f"_do_{action}", None)
        if fn is None:
            raise ActionError(f"Unknown action: {action}")
        log.info("action %s %s", action, {k: v for k, v in args.items() if k not in ("pin", "credential", "assertion")})
        return fn(**args) or {"ok": True}

    def _check_pin(self, pin: str | None) -> None:
        now = time.time()
        self._fails = [t for t in self._fails if now - t < 300]
        if len(self._fails) >= 5:
            raise ActionError("Too many wrong PINs. Try again in 5 minutes.")
        if not config.pin_set:
            raise ActionError("Set a PIN first (Settings tab).")
        if not config.check_pin(pin):
            self._fails.append(now)
            raise ActionError("Wrong PIN")
        self._fails.clear()

    def _check_passkey(self, action: str, assertion: dict) -> None:
        from . import passkeys
        now = time.time()
        self._fails = [t for t in self._fails if now - t < 300]
        if len(self._fails) >= 5:
            raise ActionError("Too many failed attempts. Try again in 5 minutes.")
        try:
            passkeys.verify(action, assertion)
        except passkeys.PasskeyError as e:
            self._fails.append(now)
            raise ActionError(str(e))

    # ------------------------------------------------------------ passkeys
    def _do_passkey_add(self, credential: dict, name: str = "Phone") -> dict:
        from . import passkeys
        try:
            passkeys.register(credential, name)
        except passkeys.PasskeyError as e:
            raise ActionError(str(e))
        return {"ok": True, "message": "Fingerprint unlock is on for this phone"}

    def _do_passkey_remove(self, id: str) -> dict:
        keys = [p for p in config["passkeys"] or [] if p["id"] != id]
        config.update(passkeys=keys)
        return {"ok": True, "message": "Fingerprint unlock removed"}

    # ------------------------------------------------------------ media
    def _do_media(self, key: str) -> dict:
        from .media import VK, media, press
        if key not in VK:
            raise ActionError("Unknown media key")
        press(key)
        threading.Timer(0.6, media.refresh).start()
        return {"ok": True, "message": {"play_pause": "Play/pause", "next": "Next track", "prev": "Previous track",
                                        "mute": "Mute toggled"}[key]}

    def _do_volume(self, level: int | None = None, muted: bool | None = None) -> dict:
        from .media import media, set_volume
        v = set_volume(level, muted)
        media.state["volume"] = v
        return {"ok": True, "message": f"Volume {v['level']}%" + (" (muted)" if v and v["muted"] else ""), "volume": v}

    # ------------------------------------------------------------ power
    def _do_shutdown(self, delay: int = 30) -> dict:
        return self._power("shutdown", int(delay))

    def _do_restart(self, delay: int = 30) -> dict:
        return self._power("restart", int(delay))

    def _do_sleep(self) -> dict:
        return self._power("sleep", 3)

    def _do_hibernate(self) -> dict:
        return self._power("hibernate", 3)

    def _power(self, action: str, delay: int) -> dict:
        delay = max(0, min(delay, 3600))
        with self._lock:
            self.pending = {"action": action, "at": time.time() + delay}
        if action in ("shutdown", "restart"):
            flag = "/s" if action == "shutdown" else "/r"
            run_quiet(["shutdown", flag, "/t", str(delay), "/c", f"HeMo: {action} requested from your phone"])
            threading.Timer(delay + 5, self._clear_pending, args=(action,)).start()
        else:
            threading.Timer(delay, self._suspend, args=(action,)).start()
        return {"ok": True, "message": f"{action.title()} in {delay}s"}

    def _clear_pending(self, action: str) -> None:
        if self.pending and self.pending["action"] == action:
            self.pending = None

    def _suspend(self, action: str) -> None:
        with self._lock:
            if not self.pending or self.pending["action"] != action:
                return  # cancelled
            self.pending = None
        if action == "hibernate":
            ctypes.windll.powrprof.SetSuspendState(True, False, False)
        else:
            # This laptop uses Modern Standby (S0): there is no S3 sleep to call. Switching the
            # display off is what puts an S0 machine into standby, same as tapping the power button.
            self.keep_awake.set_manual(False)
            self.keep_awake.hold("plan", False)
            HWND_BROADCAST, WM_SYSCOMMAND, SC_MONITORPOWER = 0xFFFF, 0x0112, 0xF170
            ctypes.windll.user32.PostMessageW(HWND_BROADCAST, WM_SYSCOMMAND, SC_MONITORPOWER, 2)

    def _do_cancel(self) -> dict:
        with self._lock:
            had = self.pending or self.plan
            self.pending = None
            self.plan = None
        self.keep_awake.hold("plan", False)
        run_quiet(["shutdown", "/a"])
        return {"ok": True, "message": "Cancelled" if had else "Nothing to cancel"}

    def _do_lock(self) -> dict:
        ctypes.windll.user32.LockWorkStation()
        return {"ok": True, "message": "Locked"}

    # ------------------------------------------------------------ processes
    def _do_kill(self, pid: int) -> dict:
        pid = int(pid)
        p = psutil.Process(pid)
        name = p.name()
        if is_protected(name, pid):
            raise ActionError(f"{name} is a core Windows or HeMo process; refusing to end it.")
        p.terminate()
        try:
            p.wait(3)
        except psutil.TimeoutExpired:
            p.kill()
        return {"ok": True, "message": f"Ended {name} ({pid})"}

    def _do_kill_app(self, name: str) -> dict:
        procs = [p for p in psutil.process_iter(["name"]) if (p.info["name"] or "").lower() == name.lower()]
        if not procs:
            raise ActionError(f"No running process called {name}")
        if any(is_protected(name, p.pid) for p in procs):
            raise ActionError(f"{name} is a core Windows or HeMo process; refusing to end it.")
        for p in procs:
            try:
                p.terminate()
            except psutil.Error:
                pass
        gone, alive = psutil.wait_procs(procs, timeout=3)
        for p in alive:
            try:
                p.kill()
            except psutil.Error:
                pass
        return {"ok": True, "message": f"Ended {len(procs)} {name} process(es)"}

    # ------------------------------------------------------------ keep awake
    def _do_keep_awake(self, on: bool = True) -> dict:
        self.keep_awake.set_manual(bool(on))
        return {"ok": True, "message": "Keep-awake on" if on else "Keep-awake off"}

    # ------------------------------------------------------------ plans
    def _do_plan(self, mode: str, then: str = "shutdown", minutes: float | None = None,
                 at: float | None = None) -> dict:
        """mode: 'downloads' (when downloads finish) or 'timer' (in N minutes / at epoch)."""
        if then not in POWER_ACTIONS:
            raise ActionError("then must be shutdown, restart, sleep or hibernate")
        if mode == "timer":
            fire = at if at else time.time() + float(minutes or 0) * 60
            if fire <= time.time():
                raise ActionError("Pick a time in the future")
            plan = {"mode": "timer", "then": then, "at": fire}
            msg = f"{then.title()} at {time.strftime('%H:%M', time.localtime(fire))}"
        elif mode == "downloads":
            plan = {"mode": "downloads", "then": then, "idle_since": None, "armed": time.time(),
                    "idle_kbps": config["idle_net_kbps"], "idle_minutes": config["idle_minutes"]}
            msg = (f"Will {then} once downloads finish (no partial files and under "
                   f"{config['idle_net_kbps']} KB/s for {config['idle_minutes']} min)")
        else:
            raise ActionError("Unknown plan mode")
        with self._lock:
            self.plan = plan
        self.keep_awake.hold("plan", True)
        return {"ok": True, "message": msg}

    def _plan_loop(self) -> None:
        while True:
            time.sleep(5)
            plan = self.plan
            if not plan:
                continue
            try:
                if plan["mode"] == "timer" and time.time() >= plan["at"]:
                    self._fire(plan, "Timer reached")
                elif plan["mode"] == "downloads":
                    s = collector.snapshot()
                    rx_kbps = s.get("net", {}).get("rx", 0) / 1024
                    busy = s.get("downloads", {}).get("count", 0) > 0 or rx_kbps >= plan["idle_kbps"]
                    if busy:
                        plan["idle_since"] = None
                    else:
                        plan["idle_since"] = plan["idle_since"] or time.time()
                        if time.time() - plan["idle_since"] >= plan["idle_minutes"] * 60:
                            self._fire(plan, "Downloads finished")
            except Exception as e:
                log.exception("plan loop: %s", e)

    def _fire(self, plan: dict, reason: str) -> None:
        with self._lock:
            if self.plan is not plan:
                return
            self.plan = None
        self.keep_awake.hold("plan", False)
        alerts.send("plan", f"{reason}: {plan['then']} in 60s",
                    "Open HeMo and tap Cancel to stop it.", priority=4, tags=["zzz"])
        self._power(plan["then"], 60)

    # ------------------------------------------------------------ cleanup
    def _do_cleanup(self, what: str) -> dict:
        if what == "recycle_bin":
            freed = empty_recycle_bin()
        elif what == "temp":
            freed = clear_temp()
        else:
            raise ActionError("Unknown cleanup target")
        if scanner.result:
            scanner.result["cleanup"] = scanner.cleanup_candidates()
        return {"ok": True, "message": f"Freed {freed / 1e9:.2f} GB", "freed": freed}

    # ------------------------------------------------------------ startup apps
    def _do_startup(self, kind: str, name: str, enabled: bool) -> dict:
        """Same switch Task Manager flips: StartupApproved under your user (HKCU). Nothing is deleted."""
        import struct
        import winreg
        sub = {"run": "Run", "folder": "StartupFolder"}.get(kind)
        if not sub or not name:
            raise ActionError("Only your own startup apps can be switched here (others need admin).")
        path = rf"Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\{sub}"
        if enabled:
            data = bytes([2]) + bytes(11)
        else:
            filetime = int((time.time() + 11644473600) * 1e7)
            data = bytes([3, 0, 0, 0]) + struct.pack("<Q", filetime)
        with winreg.CreateKeyEx(winreg.HKEY_CURRENT_USER, path, 0, winreg.KEY_SET_VALUE) as k:
            winreg.SetValueEx(k, name, 0, winreg.REG_BINARY, data)
        return {"ok": True, "message": f"{name} will {'start' if enabled else 'no longer start'} with Windows"}

    def _do_rescan(self) -> dict:
        started = scanner.rescan_async()
        return {"ok": True, "message": "Storage scan started" if started else "A scan is already running"}

    def _do_test_alert(self) -> dict:
        alerts.send("test", "Test alert", "HeMo alerts are working.", tags=["tada"])
        return {"ok": True, "message": f"Sent to ntfy topic {config['ntfy_topic']}"}


controller = Controller()
