"""
events.py -- reads power, network and LogMeIn service events from the
Windows event log and turns them into small, normalized records for the
endpoint's event log in Watchtower (agent 0.14.57+).

Uses the modern EvtQuery API (win32evtlog.EvtQuery / EvtNext / EvtRender)
so Operational channels such as Microsoft-Windows-NetworkProfile/Operational
can be read; the legacy ReadEventLog API only sees the classic logs.
EvtQuery exists on Windows Vista / Server 2008 and later, so this covers
Server 2012 R2 through Windows 11.

Nothing in here ever raises into the caller. A missing channel, an access
error or a missing pywin32 module is logged once per process and the
channel is skipped.

Event shape (what the worker stores):
    { id, at, kind, cause, detail }
  id     stable and unique per endpoint: short channel tag + EventRecordID
         + the event's own UTC timestamp (so a cleared log that restarts
         record numbering never collides with an old id)
  at     ISO-8601 UTC from the event's own TimeCreated
  kind   one of KINDS below
  cause  short plain-English phrase
  detail small dict of capped strings

Sources (provider names and event IDs are fixed constants):
  System / User32 1074                          shutdown | restart (planned)
  System / EventLog 6008, Kernel-Power 41       unexpected_shutdown
  System / BugCheck (WER-SystemErrorReporting) 1001   crash
  System / EventLog 6005, Kernel-General 12     boot
  System / Kernel-Power 42                      sleep
  System / Power-Troubleshooter 1               wake
  NetworkProfile/Operational 10000 / 10001      net_up / net_down
  System / Service Control Manager 7036         lmi_up / lmi_down (LogMeIn only)
  System / Service Control Manager 7031 / 7034  lmi_down (LogMeIn only)
  System / Service Control Manager 7040         lmi_start_type (LogMeIn only)

Dell hardware log (agent 0.14.59), kind "hardware", read from the System
log under its own bookmark key "System/hardware":
  Provider "Server Administrator" (Dell OMSA), event IDs 1050-1799 and
  2000-2999 (Storage Management)
  Providers the iDRAC Service Module may use for Lifecycle log
  replication (ISM_PROVIDERS, not verified on a real server)
  detail = { category, severity, source, eventId, component, message,
             cleared }   see normalize_hardware()
Skipped entirely, without opening the log, when neither omreport.exe nor
the iDRAC Service Module registry key exists. The first read keeps only
the newest HW_FIRST_RUN_MAX events from the 7-day lookback.

Observed on a Windows 10 22H2 machine while building this: Service
Control Manager no longer writes 7036 ("entered the running/stopped
state") there at all, while 7040 / 7031 / 7034 are still written. The
service-state watcher in event_sync.py covers that gap by noticing the
change itself and adding an lmi_up / lmi_down when the log has none.
"""

import datetime
import re
import xml.etree.ElementTree as ET

try:
    import win32evtlog  # pywin32
except Exception:  # pragma: no cover - non-Windows test hosts
    win32evtlog = None

try:
    import logger as _logger
except Exception:  # pragma: no cover
    _logger = None


KINDS = (
    "shutdown", "restart", "unexpected_shutdown", "crash", "boot",
    "sleep", "wake", "net_up", "net_down",
    "lmi_up", "lmi_down", "lmi_start_type",
    "conn_lost", "conn_back",
    "hardware",
)

CHANNEL_SYSTEM = "System"
CHANNEL_NETPROFILE = "Microsoft-Windows-NetworkProfile/Operational"
CHANNEL_TAGS = {CHANNEL_SYSTEM: "sys", CHANNEL_NETPROFILE: "net"}
# Bookmark / sources key for the Dell hardware read. It queries the
# System channel with its own filter, so it needs its own bookmark.
KEY_HARDWARE = "System/hardware"

# The LogMeIn host service. Key name is what SCM binary data and 7040's
# param4 carry; the display name is a fallback for events with no binary.
LMI_SERVICE_KEY = "logmein"
LMI_DISPLAY_NAMES = ("logmein",)

FIRST_RUN_LOOKBACK_DAYS = 7
MAX_BATCH = 200            # normalized events per read
MAX_RAW_PER_CHANNEL = 5000  # raw records scanned per channel per read
STR_CAP = 200
DETAIL_KEYS_CAP = 12

# Same outage seen by two providers within this window -> one event.
UNEXPECTED_PAIR_WINDOW_SEC = 10 * 60
BOOT_PAIR_WINDOW_SEC = 5 * 60

_SYSTEM_FILTER = (
    "(Provider[@Name='User32' or @Name='USER32'] and EventID=1074) or "
    "(Provider[@Name='EventLog'] and (EventID=6005 or EventID=6008)) or "
    "(Provider[@Name='Microsoft-Windows-Kernel-General'] and EventID=12) or "
    "(Provider[@Name='Microsoft-Windows-Kernel-Power'] and (EventID=41 or EventID=42)) or "
    "(Provider[@Name='Microsoft-Windows-Power-Troubleshooter'] and EventID=1) or "
    "(Provider[@Name='Microsoft-Windows-WER-SystemErrorReporting' or @Name='BugCheck'] and EventID=1001) or "
    "(Provider[@Name='Service Control Manager'] and "
    "(EventID=7031 or EventID=7034 or EventID=7036 or EventID=7040))"
)
_NETPROFILE_FILTER = "(EventID=10000 or EventID=10001)"

# Dell hardware. OMSA writes to the System log as source "Server
# Administrator" (Dell's Messages Reference Guide). The iDRAC Service
# Module's Lifecycle log replication provider name could not be confirmed
# from Dell documentation; these are the names it is known or likely to
# use. A name that never appears simply matches nothing.
OMSA_PROVIDER = "Server Administrator"
ISM_PROVIDERS = (
    "Lifecycle Controller Log", "Lifecycle Controller", "iDRAC Service Module",
    "Dell iDRAC Service Module", "iSM", "dcism",
)
_HW_FILTER = (
    "(Provider[@Name='%s'] and ((EventID>=1050 and EventID<=1799) or "
    "(EventID>=2000 and EventID<=2999))) or "
    "(Provider[%s])" % (
        OMSA_PROVIDER,
        " or ".join("@Name='%s'" % p for p in ISM_PROVIDERS),
    )
)

# (bookmark key, channel queried, XPath body)
CHANNEL_FILTERS = (
    (CHANNEL_SYSTEM, CHANNEL_SYSTEM, _SYSTEM_FILTER),
    (CHANNEL_NETPROFILE, CHANNEL_NETPROFILE, _NETPROFILE_FILTER),
    (KEY_HARDWARE, CHANNEL_SYSTEM, _HW_FILTER),
)

HW_FIRST_RUN_MAX = 100
HW_MESSAGE_CAP = 300
HW_CATEGORIES = ("memory", "power", "fan", "temperature", "voltage",
                 "processor", "battery", "intrusion", "storage", "other")

_NS = "{http://schemas.microsoft.com/win/2004/08/events/event}"

# 1074 param5 is the localized shutdown type. English is "restart" /
# "power off" / "shutdown"; a few common translations of "restart" are
# listed so non-English endpoints still tell a restart from a power-off.
_RESTART_WORDS = (
    "restart", "reboot", "neustart", "neu starten", "redemarr", "redémarr",
    "reinici", "riavvi", "opnieuw opstarten", "uruchom ponownie",
    "omstart", "genstart", "käynnistä uudelleen",
)

# SCM state codes found in 7036's binary data ("KeyName/4").
_SCM_RUNNING = 4
_SCM_STOPPED = 1

_warned = set()


def _log_once(key, msg):
    if key in _warned:
        return
    _warned.add(key)
    if _logger is not None:
        try:
            _logger.log(msg)
        except Exception:
            pass


def _cap(v, n=STR_CAP):
    if v is None:
        return None
    s = re.sub(r"\s+", " ", str(v)).strip()
    s = s.replace("\u200e", "").replace("\u200f", "")
    if not s:
        return None
    return s[:n]


def _clean_detail(d):
    out = {}
    for k, v in (d or {}).items():
        if len(out) >= DETAIL_KEYS_CAP:
            break
        if isinstance(v, bool):
            out[str(k)[:40]] = v
            continue
        if isinstance(v, int):
            out[str(k)[:40]] = v
            continue
        c = _cap(v)
        if c is not None:
            out[str(k)[:40]] = c
    return out


# ---------------------------------------------------------------------------
# Time helpers
# ---------------------------------------------------------------------------

_TS_RE = re.compile(r"^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2}:\d{2})(?:\.(\d+))?Z?$")


def normalize_ts(raw):
    """'2026-12-11T14:17:33.8876265Z' -> '2026-12-11T14:17:33.887Z'.
    Returns None when it does not look like an event-log timestamp."""
    if not raw:
        return None
    m = _TS_RE.match(str(raw).strip())
    if not m:
        return None
    frac = (m.group(3) or "0")[:3].ljust(3, "0")
    return "%sT%s.%sZ" % (m.group(1), m.group(2), frac)


def parse_iso(s):
    """ISO-8601 UTC string -> naive UTC datetime, or None."""
    if not s:
        return None
    try:
        t = datetime.datetime.fromisoformat(str(s).replace("Z", "+00:00"))
    except ValueError:
        return None
    if t.tzinfo is not None:
        t = t.astimezone(datetime.timezone.utc).replace(tzinfo=None)
    return t


def iso_utc(dt):
    return dt.strftime("%Y-%m-%dT%H:%M:%S.") + "%03dZ" % (dt.microsecond // 1000)


def _compact(at):
    return re.sub(r"[^0-9]", "", at or "")[:17]


# ---------------------------------------------------------------------------
# XML parsing
# ---------------------------------------------------------------------------

def parse_event_xml(xml_text, channel_hint=None):
    """Event XML (EvtRenderEventXml) -> raw dict:
        { channel, provider, eventId, recordId, time, data, dataList, binary }
    data is {Name: value} for named <Data>, dataList keeps every <Data> in
    order (6008 and some 7036 have unnamed data). Returns None on junk."""
    try:
        root = ET.fromstring(xml_text)
    except ET.ParseError:
        return None
    sys_el = root.find(_NS + "System")
    if sys_el is None:
        return None
    prov = sys_el.find(_NS + "Provider")
    provider = ""
    if prov is not None:
        provider = prov.get("Name") or prov.get("EventSourceName") or ""
    eid_el = sys_el.find(_NS + "EventID")
    rid_el = sys_el.find(_NS + "EventRecordID")
    tc_el = sys_el.find(_NS + "TimeCreated")
    ch_el = sys_el.find(_NS + "Channel")
    lv_el = sys_el.find(_NS + "Level")
    try:
        event_id = int((eid_el.text or "").strip()) if eid_el is not None else None
        record_id = int((rid_el.text or "").strip()) if rid_el is not None else None
    except ValueError:
        return None
    try:
        level = int((lv_el.text or "").strip()) if lv_el is not None else None
    except ValueError:
        level = None
    if event_id is None or record_id is None:
        return None
    data = {}
    data_list = []
    binary = None
    ed = root.find(_NS + "EventData")
    if ed is not None:
        for d in ed.findall(_NS + "Data"):
            val = d.text or ""
            data_list.append(val)
            name = d.get("Name")
            if name:
                data[name] = val
        b = ed.find(_NS + "Binary")
        if b is not None and b.text:
            binary = b.text.strip()
    ud = root.find(_NS + "UserData")
    if ud is not None and not data:
        # Some providers put their fields under UserData/<Something>/<Field>.
        for child in ud.iter():
            if child is ud or len(child):
                continue
            tag = child.tag.split("}")[-1]
            data[tag] = child.text or ""
            data_list.append(child.text or "")
    return {
        "channel": (ch_el.text if ch_el is not None and ch_el.text else channel_hint) or "",
        "provider": provider,
        "eventId": event_id,
        "recordId": record_id,
        "time": tc_el.get("SystemTime") if tc_el is not None else None,
        "level": level,
        "data": data,
        "dataList": data_list,
        "binary": binary,
    }


def decode_utf16_binary(hexstr):
    """Hex <Binary> holding a UTF-16LE string (SCM puts the service key
    name there) -> str without NULs, or None."""
    if not hexstr:
        return None
    try:
        raw = bytes.fromhex(hexstr)
    except ValueError:
        return None
    if len(raw) % 2:
        raw = raw[:-1]
    try:
        s = raw.decode("utf-16-le", errors="strict")
    except UnicodeDecodeError:
        return None
    s = s.replace("\x00", "").strip()
    if not s or any(ord(c) < 32 for c in s):
        return None
    return s


def decode_scm_binary(hexstr):
    """7036 binary -> (keyName, stateCode|None). Documented format is the
    UTF-16LE string "KeyName/StateCode" (e.g. "LogMeIn/4"); 7031 / 7034
    carry just "KeyName". Returns (None, None) when it does not decode."""
    s = decode_utf16_binary(hexstr)
    if not s:
        return None, None
    if "/" in s:
        key, _, code = s.rpartition("/")
        if code.strip().isdigit():
            return key.strip(), int(code.strip())
    return s, None


def decode_6008_down_time(hexstr):
    """6008's binary holds two SYSTEMTIME structs: the last-alive time in
    local time, then the same moment in UTC. Returns the UTC one as ISO,
    or None. (Observed on Windows 10 22H2; the 16-byte SYSTEMTIME layout
    is fixed by the Win32 API.)"""
    if not hexstr:
        return None
    try:
        raw = bytes.fromhex(hexstr)
    except ValueError:
        return None
    if len(raw) < 32:
        return None
    seg = raw[16:32]
    vals = [int.from_bytes(seg[i:i + 2], "little") for i in range(0, 16, 2)]
    year, month, _dow, day, hour, minute, second, ms = vals
    try:
        dt = datetime.datetime(year, month, day, hour, minute, second, ms * 1000)
    except ValueError:
        return None
    if year < 2000 or year > 2100:
        return None
    return iso_utc(dt)


# ---------------------------------------------------------------------------
# Normalization
# ---------------------------------------------------------------------------

def _is_lmi(key_name, display_name):
    if key_name and key_name.strip().lower() == LMI_SERVICE_KEY:
        return True
    if key_name:
        # A key name was decoded and it is some other service.
        return False
    return bool(display_name) and display_name.strip().lower() in LMI_DISPLAY_NAMES


def _process_name(p):
    """'C:\\Windows\\system32\\winlogon.exe (HOST)' -> 'winlogon.exe'."""
    if not p:
        return None
    p = re.sub(r"\s*\([^)]*\)\s*$", "", p.strip())
    base = re.split(r"[\\/]", p)[-1]
    return base or None


def _event_id(raw, at):
    tag = CHANNEL_TAGS.get(raw.get("channel"), "evt")
    return "%s-%s-%s" % (tag, raw.get("recordId"), _compact(at))


# ---------------------------------------------------------------------------
# Dell hardware log (agent 0.14.59)
# ---------------------------------------------------------------------------
#
# OMSA event IDs, from Dell's Server Administrator Messages Reference
# Guide: sensor groups of 50 IDs, where (ID - group start) means
#   0 sensor failed, 1 value unknown   -> Information (not sent)
#   2 returned to normal               -> cleared
#   3 warning                          -> warning
#   4 failure, 5 non-recoverable       -> critical
# Redundancy (1300-1306) differs: 1304 regained, 1305 degraded, 1306
# lost (Dell: warning or error by unit count, so the Windows level decides).
# Groups 1600 processor and 1700 battery follow the same pattern (seen in
# real logs, e.g. 1604 "Processor sensor detected a failure value").
# Anything else (2000-2999 Storage Management, other IDs, the iDRAC
# Service Module) takes its severity from the Windows event level and its
# category from the iDRAC message ID prefix or keywords in the message.
_OMSA_GROUPS = {
    1050: "temperature", 1100: "fan", 1150: "voltage", 1200: "power",
    1250: "intrusion", 1300: "redundancy", 1350: "power", 1400: "memory",
    1450: "fan", 1500: "power", 1550: "other", 1600: "processor",
    1650: "other", 1700: "battery", 1750: "other",
}

# iDRAC / Lifecycle Controller message ID prefixes (e.g. MEM0001, PSU0003).
_IDRAC_PREFIX = {
    "MEM": "memory", "PSU": "power", "PWR": "power", "PSUR": "power", "RDU": "power",
    "FAN": "fan", "TMP": "temperature", "TMPS": "temperature", "VLT": "voltage",
    "CPU": "processor", "BAT": "battery", "PDR": "storage", "VDR": "storage",
    "CTL": "storage", "ENC": "storage", "STOR": "storage", "NVM": "storage",
}

_KEYWORDS = (
    ("memory", ("memory", "dimm")),
    ("power", ("power supply", "psu", "ac power", "power cord", "redundancy unit: ps", "ps redundancy")),
    ("fan", ("fan",)),
    ("temperature", ("temperature", "thermal")),
    ("voltage", ("voltage",)),
    ("processor", ("processor", "cpu")),
    ("battery", ("battery",)),
    ("intrusion", ("intrusion", "chassis is open", "chassis cover")),
    ("storage", ("physical disk", "virtual disk", "controller", "raid", "enclosure", "backplane", "drive")),
)

_CLEARED_WORDS = ("returned to normal", "regained", "restored", "is now normal", "has been cleared")

_LABEL_RE = re.compile(
    r"(?:Memory device location|Sensor location|Redundancy unit|Probe location)\s*:\s*(.+?)"
    r"(?=\s+(?:Chassis location|Previous state|Possible memory|Memory device|Power Supply type|"
    r"Power supply input|Configuration error|Processor sensor|Battery sensor|Sensor|Status)\b|[\r\n]|$)",
    re.IGNORECASE)
_STORAGE_RE = re.compile(
    r"\b((?:Physical|Virtual) Disk\s+[\w:.]+|Controller\s+\d+|Battery\s+\d+|Enclosure\s+[\w:.]+)",
    re.IGNORECASE)
_PART_RE = re.compile(r"\b(DIMM[\s_.]?[A-Z]?\d+|PS\s?\d+|Fan\s?\d+[A-Z]?|CPU\s?\d+)\b", re.IGNORECASE)
_MSGID_RE = re.compile(r"\b([A-Z]{3,4})(\d{4})\b")


def _level_severity(level):
    if level in (1, 2):
        return "critical"
    if level == 3:
        return "warning"
    return "info"


def _keyword_category(text):
    t = (text or "").lower()
    for cat, words in _KEYWORDS:
        if any(w in t for w in words):
            return cat
    return "other"


def hardware_component(message, category=None):
    """Best-effort part name from a hardware log message, or None."""
    if not message:
        return None
    m = _LABEL_RE.search(message)
    if m:
        name = m.group(1).strip().rstrip(".,;")
        name = re.sub(r"\s+Status$", "", name, flags=re.IGNORECASE)
        return _cap(name, 120)
    if category in (None, "storage", "other"):
        m = _STORAGE_RE.search(message)
        if m:
            return _cap(m.group(1), 120)
    m = _PART_RE.search(message)
    if m:
        return _cap(m.group(1), 120)
    return None


def classify_hardware(provider, event_id, level, message):
    """-> (source, category, severity, cleared). severity is
    info | warning | critical; cleared=True means "back to normal"."""
    prov = (provider or "").strip().lower()
    text = message or ""
    low = text.lower()
    if prov == OMSA_PROVIDER.lower():
        source = "omsa"
        if isinstance(event_id, int) and 1050 <= event_id <= 1799:
            base = event_id - (event_id % 50)
            group = _OMSA_GROUPS.get(base)
            off = event_id - base
            if group == "redundancy":
                cat = _keyword_category(text)
                if cat not in ("power", "fan"):
                    cat = "power" if " ps" in " " + low else "other"
                if off == 4:
                    return source, cat, "info", True
                if off == 5:
                    return source, cat, "warning", False
                if off == 6:
                    sev = _level_severity(level)
                    return source, cat, ("critical" if sev == "info" else sev), False
                return source, cat, "info", False
            if group:
                if off == 2:
                    return source, group, "info", True
                if off == 3:
                    return source, group, "warning", False
                if off in (4, 5):
                    return source, group, "critical", False
                if off in (0, 1):
                    return source, group, "info", False
                return source, group, _level_severity(level), False
        if isinstance(event_id, int) and 2000 <= event_id <= 2999:
            cleared = any(w in low for w in _CLEARED_WORDS)
            return source, "storage", ("info" if cleared else _level_severity(level)), cleared
        cat = _keyword_category(text)
    else:
        source = "idrac"
        cat = None
        m = _MSGID_RE.search(text)
        if m:
            cat = _IDRAC_PREFIX.get(m.group(1))
            if m.group(1) == "SEC" and ("intrusion" in low or "chassis" in low):
                cat = "intrusion"
        if not cat:
            cat = _keyword_category(text)
    cleared = any(w in low for w in _CLEARED_WORDS)
    sev = _level_severity(level)
    if cleared:
        sev = "info"
    return source, cat, sev, cleared


def normalize_hardware(raw):
    """Hardware log record -> event, or None when it is neither warning,
    critical nor an identifiable "back to normal"."""
    at = normalize_ts(raw.get("time"))
    if not at:
        return None
    message = raw.get("message")
    if not message:
        message = " ".join(x.strip() for x in (raw.get("dataList") or []) if x and x.strip())
    eid = raw.get("eventId")
    source, cat, sev, cleared = classify_hardware(raw.get("provider"), eid, raw.get("level"), message)
    if sev == "info" and not cleared:
        return None
    if cat not in HW_CATEGORIES:
        cat = "other"
    component = hardware_component(message, cat)
    label = cat.capitalize()
    if cleared:
        cause = "%s back to normal" % label
    else:
        cause = "%s %s" % (label, sev)
    if component:
        cause += ": %s" % component
    return {
        "id": "hw-%s-%s" % (raw.get("recordId"), _compact(at)),
        "at": at,
        "kind": "hardware",
        "cause": _cap(cause, STR_CAP),
        "detail": {
            "category": cat,
            "severity": sev,
            "source": source,
            "eventId": eid if isinstance(eid, int) else None,
            "component": component,
            "message": _cap(message, HW_MESSAGE_CAP),
            "cleared": bool(cleared),
        },
    }


def _is_hw_provider(prov):
    p = (prov or "").strip().lower()
    return p == OMSA_PROVIDER.lower() or p in tuple(x.lower() for x in ISM_PROVIDERS)


def normalize(raw):
    """raw dict from parse_event_xml -> event dict, or None if the record
    is not one we report (another service, unknown id, bad time)."""
    if not raw:
        return None
    if _is_hw_provider(raw.get("provider")):
        ev = normalize_hardware(raw)
        if ev is not None:
            # _clean_detail caps strings at 200; the message may be 300.
            d = ev["detail"]
            msg = d.get("message")
            ev["detail"] = {k: v for k, v in _clean_detail(d).items()}
            if msg:
                ev["detail"]["message"] = msg
            if d.get("eventId") is None:
                ev["detail"].pop("eventId", None)
        return ev
    at = normalize_ts(raw.get("time"))
    if not at:
        return None
    eid = raw.get("eventId")
    prov = (raw.get("provider") or "").lower()
    data = raw.get("data") or {}
    dl = raw.get("dataList") or []
    channel = raw.get("channel") or ""
    kind = cause = None
    detail = {}

    if channel == CHANNEL_NETPROFILE or prov == "microsoft-windows-networkprofile":
        if eid not in (10000, 10001):
            return None
        kind = "net_up" if eid == 10000 else "net_down"
        cause = "Connected to a network" if eid == 10000 else "Disconnected from a network"
        cat = (data.get("Category") or "").strip()
        detail = {"category": {"0": "public", "1": "private", "2": "domain"}.get(cat)}

    elif prov == "user32" and eid == 1074:
        ptype = _cap(data.get("param5") or (dl[4] if len(dl) > 4 else ""), 40) or ""
        restart = any(w in ptype.lower() for w in _RESTART_WORDS)
        kind = "restart" if restart else "shutdown"
        user = _cap(data.get("param7") or (dl[6] if len(dl) > 6 else ""), 120)
        proc = _process_name(data.get("param1") or (dl[0] if dl else ""))
        reason = _cap(data.get("param3") or (dl[2] if len(dl) > 2 else ""), 120)
        what = "Restart" if restart else "Shutdown"
        cause = "%s started by %s" % (what, user or "an unknown account")
        if proc:
            cause += " (%s)" % proc
        detail = {
            "user": user,
            "process": proc,
            "reason": reason,
            "reasonCode": _cap(data.get("param4") or (dl[3] if len(dl) > 3 else ""), 20),
            "type": ptype or None,
            "comment": _cap(data.get("param6") or (dl[5] if len(dl) > 5 else ""), 200),
        }

    elif prov == "eventlog" and eid == 6008:
        kind = "unexpected_shutdown"
        cause = "Windows was not shut down cleanly (power loss, forced power-off or a hang)"
        detail = {"source": "EventLog 6008", "downAt": decode_6008_down_time(raw.get("binary"))}

    elif prov == "microsoft-windows-kernel-power" and eid == 41:
        kind = "unexpected_shutdown"
        bug = (data.get("BugcheckCode") or "0").strip()
        btn = (data.get("PowerButtonTimestamp") or "0").strip()
        long_press = (data.get("LongPowerButtonPressDetected") or "").strip().lower() == "true"
        if btn not in ("", "0") or long_press:
            cause = "Forced off with the power button"
        else:
            cause = "Windows restarted without shutting down cleanly (power loss, forced power-off or a hang)"
        detail = {"source": "Kernel-Power 41"}
        if bug not in ("", "0"):
            try:
                detail["bugcheckCode"] = "0x%08x" % int(bug, 0)
            except ValueError:
                detail["bugcheckCode"] = _cap(bug, 20)
        if btn not in ("", "0") or long_press:
            detail["powerButton"] = True

    elif (prov in ("microsoft-windows-wer-systemerrorreporting", "bugcheck")) and eid == 1001:
        kind = "crash"
        p1 = data.get("param1") or (dl[0] if dl else "")
        m = re.match(r"\s*(0x[0-9a-fA-F]+)", p1 or "")
        stop = m.group(1).lower() if m else None
        cause = "Blue screen (stop code %s)" % stop if stop else "Blue screen"
        detail = {"stopCode": stop, "bugcheck": _cap(p1, 200)}

    elif (prov == "eventlog" and eid == 6005) or (prov == "microsoft-windows-kernel-general" and eid == 12):
        kind = "boot"
        cause = "Windows started"
        detail = {"source": "EventLog 6005" if eid == 6005 else "Kernel-General 12"}

    elif prov == "microsoft-windows-kernel-power" and eid == 42:
        kind = "sleep"
        cause = "Went to sleep"
        detail = {"targetState": _cap(data.get("TargetState"), 20), "reason": _cap(data.get("Reason"), 20)}

    elif prov == "microsoft-windows-power-troubleshooter" and eid == 1:
        kind = "wake"
        src = _cap(data.get("WakeSourceText"), 120)
        cause = "Woke from sleep" + (" (%s)" % src if src else "")
        detail = {"wakeSource": src, "sleptAt": normalize_ts(data.get("SleepTime"))}

    elif prov == "service control manager" and eid in (7036, 7031, 7034, 7040):
        display = (data.get("param1") or (dl[0] if dl else "")).strip()
        if eid == 7040:
            key = (data.get("param4") or (dl[3] if len(dl) > 3 else "")).strip() or None
            if not _is_lmi(key, display):
                return None
            old = _cap(data.get("param2") or (dl[1] if len(dl) > 1 else ""), 40)
            new = _cap(data.get("param3") or (dl[2] if len(dl) > 2 else ""), 40)
            kind = "lmi_start_type"
            cause = "LogMeIn start type changed: %s -> %s" % (old or "?", new or "?")
            detail = {"from": old, "to": new, "source": "SCM 7040"}
        else:
            key, code = decode_scm_binary(raw.get("binary"))
            if not _is_lmi(key, display):
                return None
            if eid in (7031, 7034):
                kind = "lmi_down"
                cause = "LogMeIn stopped unexpectedly"
                detail = {"source": "SCM %d" % eid}
            else:
                if code == _SCM_RUNNING:
                    up = True
                elif code == _SCM_STOPPED:
                    up = False
                elif code is None:
                    # No state code in the binary: last resort, the
                    # English state word. Anything else is skipped.
                    word = (data.get("param2") or (dl[1] if len(dl) > 1 else "")).strip().lower()
                    if word == "running":
                        up = True
                    elif word == "stopped":
                        up = False
                    else:
                        return None
                else:
                    return None  # paused / pending states
                kind = "lmi_up" if up else "lmi_down"
                cause = "LogMeIn service started" if up else "LogMeIn service stopped"
                detail = {"source": "SCM 7036"}
    else:
        return None

    return {
        "id": _event_id(raw, at),
        "at": at,
        "kind": kind,
        "cause": _cap(cause, STR_CAP),
        "detail": _clean_detail(detail),
    }


def dedupe(events):
    """Collapse obvious pairs in a chronological list:
      - Kernel-Power 41 + EventLog 6008 for one outage -> one
        unexpected_shutdown (details merged, power-button cause wins)
      - an unexpected_shutdown next to a crash (blue screen) -> dropped,
        the crash already says what happened
      - Kernel-General 12 + EventLog 6005 for one boot -> one boot
    Returns a new list; input is not modified."""
    evs = sorted((dict(e) for e in events), key=lambda e: (e.get("at") or "", e.get("id") or ""))
    times = [parse_iso(e.get("at")) for e in evs]
    drop = set()
    crash_times = [t for e, t in zip(evs, times) if e.get("kind") == "crash" and t]

    def near(t, others, window):
        return any(o and abs((t - o).total_seconds()) <= window for o in others)

    for i, e in enumerate(evs):
        if i in drop or not times[i]:
            continue
        k = e.get("kind")
        if k == "unexpected_shutdown":
            if near(times[i], crash_times, UNEXPECTED_PAIR_WINDOW_SEC):
                drop.add(i)
                continue
            for j in range(i + 1, len(evs)):
                if j in drop or not times[j]:
                    continue
                if (times[j] - times[i]).total_seconds() > UNEXPECTED_PAIR_WINDOW_SEC:
                    break
                if evs[j].get("kind") == "unexpected_shutdown":
                    merged = dict(evs[j].get("detail") or {})
                    merged.update(e.get("detail") or {})
                    srcs = [s for s in ((e.get("detail") or {}).get("source"),
                                        (evs[j].get("detail") or {}).get("source")) if s]
                    if srcs:
                        merged["source"] = " + ".join(srcs)
                    e["detail"] = _clean_detail(merged)
                    if (evs[j].get("detail") or {}).get("powerButton"):
                        e["cause"] = evs[j].get("cause")
                    drop.add(j)
        elif k == "boot":
            for j in range(i + 1, len(evs)):
                if j in drop or not times[j]:
                    continue
                if (times[j] - times[i]).total_seconds() > BOOT_PAIR_WINDOW_SEC:
                    break
                if evs[j].get("kind") == "boot":
                    drop.add(j)
    return [e for i, e in enumerate(evs) if i not in drop]


# ---------------------------------------------------------------------------
# Reading the log
# ---------------------------------------------------------------------------

def _xpath(body, bookmark, since_iso):
    cond = "(%s)" % body
    if bookmark and bookmark.get("rid") is not None:
        cond += " and EventRecordID > %d" % int(bookmark["rid"])
    if since_iso:
        cond += " and TimeCreated[@SystemTime>='%s']" % since_iso
    return "*[System[%s]]" % cond


def _newest_record_id(channel):
    h = win32evtlog.EvtQuery(
        channel,
        win32evtlog.EvtQueryChannelPath | win32evtlog.EvtQueryReverseDirection,
        "*",
    )
    batch = win32evtlog.EvtNext(h, 1, 2000)
    if not batch:
        return None
    raw = parse_event_xml(win32evtlog.EvtRender(batch[0], win32evtlog.EvtRenderEventXml), channel)
    return raw.get("recordId") if raw else None


def _iter_channel(channel, xpath, with_message=False):
    """Yields event XML strings, oldest first. with_message=True yields
    (xml, formatted message or None) instead, for the hardware read:
    classic sources such as OMSA keep the readable text in their message
    file, not in the XML."""
    h = win32evtlog.EvtQuery(
        channel,
        win32evtlog.EvtQueryChannelPath | win32evtlog.EvtQueryForwardDirection,
        xpath,
    )
    while True:
        batch = win32evtlog.EvtNext(h, 50, 5000)
        if not batch:
            return
        for ev in batch:
            xml_text = win32evtlog.EvtRender(ev, win32evtlog.EvtRenderEventXml)
            if with_message:
                yield xml_text, _format_message(ev, xml_text)
            else:
                yield xml_text


_publisher_meta = {}


def _format_message(ev, xml_text):
    """Rendered message text of one event, or None. Never raises."""
    try:
        raw = parse_event_xml(xml_text)
        prov = (raw or {}).get("provider")
        if not prov:
            return None
        meta = _publisher_meta.get(prov)
        if meta is None:
            try:
                meta = win32evtlog.EvtOpenPublisherMetadata(prov)
            except Exception:
                meta = False   # no message file: remember, use the data strings
            _publisher_meta[prov] = meta
        if meta is False:
            return None
        return win32evtlog.EvtFormatMessage(meta, ev, win32evtlog.EvtFormatMessageEvent)
    except Exception:
        return None


def hardware_present():
    """True when Dell OMSA (omreport.exe) or the iDRAC Service Module is
    installed. Cheap: file and registry checks only. Never raises."""
    try:
        from probes import omsa as _omsa
        if _omsa._find_omreport():
            return True
    except Exception:
        pass
    try:
        from probes import idrac as _idrac
        return bool(_idrac._detect_install())
    except Exception:
        return False


def read_channel(channel, body, bookmark, now=None, source=None,
                 max_events=MAX_BATCH, max_raw=MAX_RAW_PER_CHANNEL, key=None):
    """Read one channel past its bookmark.
    Returns (events, scanned_rid, exhausted) where each event carries
    private _ch / _rid keys for bookmark bookkeeping (_ch is the bookmark
    key, normally the channel name). `source` is an optional iterable of
    XML strings or (xml, message) pairs (tests); otherwise the live log.
    The hardware key's first read keeps only the newest HW_FIRST_RUN_MAX
    events. Raises on API errors (the caller catches)."""
    now = now or datetime.datetime.utcnow()
    key = key or channel
    hw = key == KEY_HARDWARE
    since = None
    bm = dict(bookmark) if bookmark else None
    first_hw = hw and (bm is None or bm.get("rid") is None)
    if bm is None or bm.get("rid") is None:
        # First read (7-day lookback), or a channel that had nothing last
        # time and only remembers when it looked.
        since = (bm or {}).get("at") or iso_utc(now - datetime.timedelta(days=FIRST_RUN_LOOKBACK_DAYS))
        bm = None
    elif source is None:
        # Log cleared or rolled back: record numbers restarted below our
        # bookmark. Fall back to "everything since the bookmark's time".
        newest = _newest_record_id(channel)
        if newest is not None and newest < int(bm["rid"]):
            since = bm.get("at") or iso_utc(now - datetime.timedelta(days=FIRST_RUN_LOOKBACK_DAYS))
            bm = None
    xml_iter = source if source is not None else _iter_channel(
        channel, _xpath(body, bm, since), with_message=hw)
    events = []
    scanned_rid = bookmark.get("rid") if (bookmark and bm is not None) else None
    raw_count = 0
    exhausted = True
    for item in xml_iter:
        message = None
        if isinstance(item, tuple):
            item, message = item[0], (item[1] if len(item) > 1 else None)
        raw = parse_event_xml(item, channel)
        if raw is None:
            continue
        if not raw.get("channel"):
            raw["channel"] = channel
        if message:
            raw["message"] = message
        if bm is not None and raw["recordId"] <= int(bm["rid"]):
            continue  # test sources are not pre-filtered
        if hw and not _is_hw_provider(raw.get("provider")):
            continue  # test sources are not pre-filtered
        if not hw and _is_hw_provider(raw.get("provider")):
            continue  # the hardware key owns these
        raw_count += 1
        scanned_rid = raw["recordId"]
        ev = normalize(raw)
        if ev is not None:
            ev["_ch"] = key
            ev["_rid"] = raw["recordId"]
            events.append(ev)
            if first_hw and len(events) > HW_FIRST_RUN_MAX:
                events.pop(0)   # backfill: keep only the newest
        if raw_count >= max_raw or (not first_hw and len(events) >= max_events):
            exhausted = False
            break
    return events, scanned_rid, exhausted


def read_new_events(bookmarks, now=None, sources=None, max_batch=MAX_BATCH):
    """Read every channel past its bookmark.
    bookmarks: {key: {"rid": int, "at": iso}} (may be empty); key is the
    channel name, or KEY_HARDWARE for the Dell hardware read.
    sources (tests): {key: iterable}; a key left out is not read.
    Returns (events, new_bookmarks, more) where events are de-duplicated,
    oldest first, at most max_batch, and more=True means a later call
    will find more. Never raises."""
    now = now or datetime.datetime.utcnow()
    bookmarks = dict(bookmarks or {})
    if win32evtlog is None and sources is None:
        _log_once("no-evtlog", "events: win32evtlog not available; event log reading is off")
        return [], bookmarks, False
    per_channel = {}
    for key, channel, body in CHANNEL_FILTERS:
        src = sources.get(key) if sources is not None else None
        if sources is not None and src is None:
            continue
        if key == KEY_HARDWARE and sources is None and not hardware_present():
            continue   # no OMSA and no iDRAC Service Module: nothing to read
        try:
            evs, scanned, exhausted = read_channel(
                channel, body, bookmarks.get(key), now=now, source=src,
                max_events=max_batch, key=key)
        except Exception as e:
            code = getattr(e, "winerror", None)
            if code is None and getattr(e, "args", None):
                code = e.args[0]
            _log_once("chan-%s-%s" % (key, code),
                      "events: cannot read %s (%s); skipping it" % (key, e))
            continue
        per_channel[key] = (evs, scanned, exhausted)

    merged = []
    for evs, _s, _x in per_channel.values():
        merged.extend(evs)
    merged.sort(key=lambda e: (e["at"], e["id"]))
    included = merged[:max_batch]
    more = len(merged) > max_batch or any(not x for _e, _s, x in per_channel.values())

    new_bm = dict(bookmarks)
    for channel, (evs, scanned, _exhausted) in per_channel.items():
        mine = [e for e in included if e["_ch"] == channel]
        if evs and not mine:
            continue  # all of this channel's events wait for the next batch
        if len(mine) == len(evs):
            rid = scanned
        else:
            rid = max(e["_rid"] for e in mine)
        if rid is None:
            # Nothing found on a first read: remember "now" so the next
            # read does not redo the 7-day lookback forever.
            new_bm[channel] = {"rid": None, "at": iso_utc(now)}
            continue
        last_at = max((e["at"] for e in mine), default=(bookmarks.get(channel) or {}).get("at"))
        new_bm[channel] = {"rid": int(rid), "at": last_at or iso_utc(now)}

    out = []
    for e in dedupe(included):
        e.pop("_ch", None)
        e.pop("_rid", None)
        out.append(e)
    return out, new_bm, more
