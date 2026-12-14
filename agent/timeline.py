"""Power timeline from the Windows System event log: boot, shutdown, crash, sleep, wake."""
from __future__ import annotations

import xml.etree.ElementTree as ET
from datetime import datetime

from .collect import run_quiet

NS = {"e": "http://schemas.microsoft.com/win/2004/08/events/event"}

# (provider, event id) -> kind
EVENTS = {
    ("Microsoft-Windows-Kernel-General", "12"): "boot",
    ("Microsoft-Windows-Kernel-General", "13"): "shutdown",
    ("Microsoft-Windows-Kernel-Power", "41"): "crash",
    ("EventLog", "6008"): "crash",
    ("Microsoft-Windows-Kernel-Power", "42"): "sleep",
    ("Microsoft-Windows-Kernel-Power", "107"): "wake",
    ("Microsoft-Windows-Power-Troubleshooter", "1"): "wake",
}

QUERY = ("*[System[(EventID=12 or EventID=13 or EventID=41 or EventID=42 or EventID=107 "
         "or EventID=1 or EventID=6008)]]")


def read_power_events(limit: int = 200) -> list[dict]:
    raw = run_quiet(["wevtutil", "qe", "System", f"/q:{QUERY}", f"/c:{limit}", "/rd:true", "/f:xml"], 20)
    if not raw.strip():
        return []
    try:
        root = ET.fromstring(f"<root>{raw}</root>")
    except ET.ParseError:
        return []
    out = []
    for ev in root.findall("e:Event", NS):
        sysn = ev.find("e:System", NS)
        if sysn is None:
            continue
        prov = sysn.find("e:Provider", NS)
        pname = prov.get("Name") if prov is not None else ""
        eid = (sysn.findtext("e:EventID", default="", namespaces=NS) or "").strip()
        kind = EVENTS.get((pname, eid))
        if not kind:
            continue
        tc = sysn.find("e:TimeCreated", NS)
        ts = tc.get("SystemTime") if tc is not None else None
        if not ts:
            continue
        detail = None
        if kind == "wake":
            for d in ev.iter("{%s}Data" % NS["e"]):
                if d.get("Name") == "WakeSourceText" and d.text:
                    detail = d.text
        if kind == "sleep":
            for d in ev.iter("{%s}Data" % NS["e"]):
                if d.get("Name") == "TargetState" and d.text:
                    detail = {"4": "sleep", "5": "hibernate", "6": "hibernate"}.get(d.text, None)
        out.append({"ts": _iso(ts), "kind": kind, "detail": detail})
    # wake events often come in pairs (Kernel-Power 107 + Troubleshooter 1); keep one per minute
    out.sort(key=lambda e: e["ts"])
    deduped = []
    for e in out:
        if deduped and deduped[-1]["kind"] == e["kind"] and e["ts"][:16] == deduped[-1]["ts"][:16]:
            if e["detail"] and not deduped[-1]["detail"]:
                deduped[-1]["detail"] = e["detail"]
            continue
        deduped.append(e)
    return deduped


def _iso(ts: str) -> str:
    # 2026-12-13T05:08:48.8856910Z -> trim to microseconds
    ts = ts.rstrip("Z")
    if "." in ts:
        a, b = ts.split(".", 1)
        ts = f"{a}.{b[:6]}"
    return datetime.fromisoformat(ts).isoformat() + "+00:00"
