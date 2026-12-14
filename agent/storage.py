"""Storage breakdown: biggest folders/files per drive, plus cleanup candidates."""
from __future__ import annotations

import ctypes
import heapq
import json
import os
import shutil
import stat
import threading
import time
from ctypes import wintypes
from pathlib import Path

import psutil

from .config import DATA_DIR, config

SCAN_PATH = DATA_DIR / "storage_scan.json"
TREE_DEPTH = 4          # folder sizes are kept down to this depth
CHILDREN_KEPT = 15      # children kept per folder in the tree
REPARSE = getattr(stat, "FILE_ATTRIBUTE_REPARSE_POINT", 0x400)


class _SHQUERYRBINFO(ctypes.Structure):
    _fields_ = [("cbSize", wintypes.DWORD), ("i64Size", ctypes.c_longlong), ("i64NumItems", ctypes.c_longlong)]


def recycle_bin_size() -> dict:
    info = _SHQUERYRBINFO()
    info.cbSize = ctypes.sizeof(info)
    try:
        ctypes.windll.shell32.SHQueryRecycleBinW(None, ctypes.byref(info))
        return {"bytes": info.i64Size, "items": info.i64NumItems}
    except Exception:
        return {"bytes": 0, "items": 0}


def folder_size(path: str, older_than_s: float | None = None) -> tuple[int, int]:
    total, count = 0, 0
    cutoff = time.time() - older_than_s if older_than_s else None
    for root, dirs, files in os.walk(path, onerror=lambda e: None):
        for f in files:
            try:
                st = os.stat(os.path.join(root, f), follow_symlinks=False)
            except OSError:
                continue
            if cutoff and st.st_mtime > cutoff:
                continue
            total += st.st_size
            count += 1
    return total, count


class StorageScanner:
    def __init__(self) -> None:
        self.result: dict | None = None
        self.scanning = False
        self.progress = ""
        self.on_complete = None  # callback(result)
        if SCAN_PATH.exists():
            try:
                self.result = json.loads(SCAN_PATH.read_text("utf-8"))
            except Exception:
                self.result = None

    def start(self) -> None:
        threading.Thread(target=self._loop, name="storage-scan", daemon=True).start()

    def _loop(self) -> None:
        time.sleep(60)  # let the machine settle after boot
        while True:
            age = time.time() - (self.result or {}).get("finished", 0)
            bat = psutil.sensors_battery()
            low_battery = bat and not bat.power_plugged and bat.percent < 40
            if age >= config["scan_every_hours"] * 3600 and not low_battery:
                self.scan()
            time.sleep(300)

    def rescan_async(self) -> bool:
        if self.scanning:
            return False
        threading.Thread(target=self.scan, name="storage-rescan", daemon=True).start()
        return True

    # ----------------------------------------------------------------- scan
    def scan(self) -> dict | None:
        if self.scanning:
            return None
        self.scanning = True
        started = time.time()
        try:
            drives, trees, big_files = [], [], []
            for p in psutil.disk_partitions(all=False):
                if not p.fstype or "fixed" not in p.opts.lower():
                    continue  # only internal drives; skip USB sticks, DVD and network drives
                try:
                    u = psutil.disk_usage(p.mountpoint)
                except Exception:
                    continue
                drives.append({"mount": p.mountpoint, "total": u.total, "used": u.used, "free": u.free,
                               "percent": u.percent})
                self.progress = f"Scanning {p.mountpoint}"
                tree, files = self._scan_root(p.mountpoint)
                trees.append(tree)
                big_files.extend(files)
            big_files = heapq.nlargest(30, big_files)
            result = {
                "started": started,
                "finished": time.time(),
                "duration_s": round(time.time() - started, 1),
                "drives": drives,
                "trees": trees,
                "big_files": [{"path": p, "bytes": s} for s, p in big_files],
                "cleanup": self.cleanup_candidates(),
            }
            self.result = result
            SCAN_PATH.write_text(json.dumps(result), "utf-8")
            if self.on_complete:
                try:
                    self.on_complete(result)
                except Exception:
                    pass
            return result
        finally:
            self.scanning = False
            self.progress = ""

    def _scan_root(self, root: str) -> tuple[dict, list]:
        """Iterative walk; returns a size tree (depth-limited) and the biggest files."""
        files_heap: list[tuple[int, str]] = []
        counter = 0
        burst_start = time.perf_counter()

        def throttle() -> None:
            """Duty cycle: rest 2x (plugged in) or 4x (on battery) as long as we worked."""
            nonlocal burst_start
            worked = time.perf_counter() - burst_start
            bat = psutil.sensors_battery()
            ratio = 4 if bat and not bat.power_plugged else 2
            time.sleep(worked * ratio)
            burst_start = time.perf_counter()
            self.progress = f"Scanning {root} · {counter:,} items so far"

        def walk(path: str, depth: int) -> dict:
            nonlocal counter
            node = {"name": os.path.basename(path.rstrip("\\")) or path, "path": path, "bytes": 0, "files": 0}
            children = []
            try:
                it = os.scandir(path)
            except OSError:
                return node
            with it:
                for e in it:
                    counter += 1
                    if counter % 2000 == 0:
                        throttle()
                    try:
                        st = e.stat(follow_symlinks=False)
                    except OSError:
                        continue
                    if getattr(st, "st_file_attributes", 0) & REPARSE:
                        continue  # skip junctions/symlinks to avoid loops and double counting
                    if stat.S_ISDIR(st.st_mode):
                        child = walk(e.path, depth + 1)
                        node["bytes"] += child["bytes"]
                        node["files"] += child["files"]
                        if depth < TREE_DEPTH:
                            children.append(child)
                    else:
                        node["bytes"] += st.st_size
                        node["files"] += 1
                        if st.st_size > 50 * 1024 * 1024:
                            if len(files_heap) < 60:
                                heapq.heappush(files_heap, (st.st_size, e.path))
                            elif st.st_size > files_heap[0][0]:
                                heapq.heapreplace(files_heap, (st.st_size, e.path))
            if children:
                children.sort(key=lambda c: c["bytes"], reverse=True)
                node["children"] = children[:CHILDREN_KEPT]
            return node

        tree = walk(root, 0)
        return tree, files_heap

    # -------------------------------------------------------------- cleanup
    def cleanup_candidates(self) -> dict:
        temp = os.environ.get("TEMP", str(Path.home() / "AppData/Local/Temp"))
        temp_bytes, temp_files = folder_size(temp, older_than_s=86400)
        dl = Path(config["downloads_dir"])
        installers, inst_bytes = [], 0
        cutoff = time.time() - 30 * 86400
        try:
            for e in os.scandir(dl):
                if e.is_file() and e.name.lower().endswith((".exe", ".msi", ".iso", ".zip", ".7z", ".rar")):
                    st = e.stat()
                    if st.st_mtime < cutoff:
                        installers.append({"name": e.name, "bytes": st.st_size})
                        inst_bytes += st.st_size
        except OSError:
            pass
        installers.sort(key=lambda x: x["bytes"], reverse=True)
        return {
            "recycle_bin": recycle_bin_size(),
            "temp": {"path": temp, "bytes": temp_bytes, "files": temp_files},
            "old_downloads": {"bytes": inst_bytes, "items": installers[:20]},
        }

    @staticmethod
    def flatten(result: dict, max_depth: int = 3) -> list[dict]:
        """Folder list for cloud snapshots (growth trends)."""
        out = []

        def walk(node, depth):
            if depth > 0 and node["bytes"] >= 200 * 1024 * 1024:
                out.append({"path": node["path"], "bytes": node["bytes"]})
            if depth < max_depth:
                for c in node.get("children", []):
                    walk(c, depth + 1)
        for t in result.get("trees", []):
            walk(t, 0)
        out.sort(key=lambda x: x["bytes"], reverse=True)
        return out[:150]


def empty_recycle_bin() -> int:
    before = recycle_bin_size()["bytes"]
    # SHERB_NOCONFIRMATION | SHERB_NOPROGRESSUI | SHERB_NOSOUND
    ctypes.windll.shell32.SHEmptyRecycleBinW(None, None, 0x7)
    return before


def clear_temp() -> int:
    temp = os.environ.get("TEMP", str(Path.home() / "AppData/Local/Temp"))
    freed = 0
    cutoff = time.time() - 86400
    for root, dirs, files in os.walk(temp, topdown=False, onerror=lambda e: None):
        for f in files:
            fp = os.path.join(root, f)
            try:
                st = os.stat(fp, follow_symlinks=False)
                if st.st_mtime < cutoff:
                    os.remove(fp)
                    freed += st.st_size
            except OSError:
                pass
        for d in dirs:
            try:
                os.rmdir(os.path.join(root, d))  # only removes if empty
            except OSError:
                pass
    return freed


scanner = StorageScanner()
