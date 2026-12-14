"""Fast process snapshot: one NtQuerySystemInformation call returns every process at once.

psutil opens each process separately and, for the many it isn't allowed to open without admin,
falls back to a full system snapshot per process, which costs seconds of CPU every sample.
This reads the same data Task Manager uses in a single call (a few milliseconds).
"""
from __future__ import annotations

import ctypes
import struct
from ctypes import wintypes

_ntdll = ctypes.WinDLL("ntdll")
_ntdll.NtQuerySystemInformation.argtypes = [ctypes.c_ulong, ctypes.c_void_p, ctypes.c_ulong,
                                            ctypes.POINTER(ctypes.c_ulong)]
_ntdll.NtQuerySystemInformation.restype = ctypes.c_long

SystemProcessInformation = 5
STATUS_INFO_LENGTH_MISMATCH = ctypes.c_long(0xC0000004).value
EPOCH_DIFF = 11644473600  # seconds between 1601-01-01 and 1970-01-01

# Offsets in SYSTEM_PROCESS_INFORMATION (64-bit Windows)
O_NEXT, O_THREADS, O_PRIVATE_WS = 0, 4, 8
O_CREATE, O_USER, O_KERNEL = 32, 40, 48
O_NAME_LEN, O_NAME_BUF = 56, 64
O_PID, O_PPID, O_HANDLES, O_SESSION = 80, 88, 96, 100
O_WORKING_SET = 144

_bufsize = 1 << 20


def snapshot() -> list[dict]:
    """[{pid, ppid, name, threads, handles, session, create_time, cpu_time, private_ws, working_set}]"""
    global _bufsize
    ret = ctypes.c_ulong(0)
    while True:
        buf = ctypes.create_string_buffer(_bufsize)
        status = _ntdll.NtQuerySystemInformation(SystemProcessInformation, buf, _bufsize, ctypes.byref(ret))
        if status == STATUS_INFO_LENGTH_MISMATCH:
            _bufsize = max(_bufsize * 2, ret.value + 65536)
            continue
        if status != 0:
            raise OSError(f"NtQuerySystemInformation failed: {status:#x}")
        break
    raw = buf.raw
    base = ctypes.addressof(buf)
    out = []
    off = 0
    while True:
        nxt, threads = struct.unpack_from("<II", raw, off)
        private_ws, = struct.unpack_from("<q", raw, off + O_PRIVATE_WS)
        create, user, kernel = struct.unpack_from("<qqq", raw, off + O_CREATE)
        name_len, = struct.unpack_from("<H", raw, off + O_NAME_LEN)
        name_ptr, = struct.unpack_from("<Q", raw, off + O_NAME_BUF)
        pid, ppid = struct.unpack_from("<QQ", raw, off + O_PID)
        handles, session = struct.unpack_from("<II", raw, off + O_HANDLES)
        working_set, = struct.unpack_from("<Q", raw, off + O_WORKING_SET)
        if name_ptr and name_len:
            name = raw[name_ptr - base: name_ptr - base + name_len].decode("utf-16-le", "replace")
        else:
            name = "System Idle Process" if pid == 0 else ""
        out.append({
            "pid": pid, "ppid": ppid, "name": name, "threads": threads, "handles": handles,
            "session": session,
            "create_time": create / 1e7 - EPOCH_DIFF if create else None,
            "cpu_time": (user + kernel) / 1e7,
            "private_ws": private_ws, "working_set": working_set,
        })
        if not nxt:
            break
        off += nxt
    return out


_kernel32 = ctypes.WinDLL("kernel32")
_kernel32.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
_kernel32.OpenProcess.restype = wintypes.HANDLE
_kernel32.QueryFullProcessImageNameW.argtypes = [wintypes.HANDLE, wintypes.DWORD, wintypes.LPWSTR,
                                                 ctypes.POINTER(wintypes.DWORD)]
_kernel32.CloseHandle.argtypes = [wintypes.HANDLE]


def image_path(pid: int) -> str | None:
    """Full path of a process's exe, or None if Windows won't say."""
    h = _kernel32.OpenProcess(0x1000, False, pid)  # PROCESS_QUERY_LIMITED_INFORMATION
    if not h:
        return None
    try:
        buf = ctypes.create_unicode_buffer(1024)
        size = wintypes.DWORD(len(buf))
        return buf.value if _kernel32.QueryFullProcessImageNameW(h, 0, buf, ctypes.byref(size)) else None
    finally:
        _kernel32.CloseHandle(h)
