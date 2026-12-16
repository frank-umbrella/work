"""
probes/omsa.py — Dell OpenManage Server Administrator (OMSA).

Pulls storage health from `omreport` (the OMSA CLI). Three layers:

  1. Controllers — RAID/HBA controllers. `omreport storage controller`.
  2. Physical disks — per-controller. `omreport storage pdisk
     controller=<N>`. The failure mode we care most about — a single
     disk going non-Healthy is the headline indicator a server admin
     needs to see.
  3. Virtual disks — RAID arrays. `omreport storage vdisk
     controller=<N>`. Tells us if an array is degraded.

Uses `-fmt ssv` (semicolon-separated values) which is OMSA's least
human-friendly but most stable parse target. Falls back to `omreport
about` for version detection if OMSA's installed but storage queries
fail (e.g. on a host with no RAID controller).

Returns None if OMSA isn't installed. Returns a populated dict with
{"installed": True} otherwise — even if all the storage subcommands
fail, the dashboard still shows OMSA is present.

The probe times out generously (45s total) because `omreport storage
pdisk` on a big array can take 10+ seconds per controller.

Agent 0.14.59 adds `hardware`: the chassis health OMSA reports beside
storage (memory, power supplies, fans, temperatures, voltages,
processors, batteries, intrusion), read with `omreport chassis` and
`omreport chassis <memory|pwrsupplies|fans|temps|volts|processors|
batteries|intrusion> -fmt ssv`. Storage components come from the
controller / disk data already collected above (no extra calls).

    hardware = {
      "collectedAt": ISO, "source": "omsa", "_error": optional,
      "overall": "ok|warning|critical|unknown",
      "categories": {category: status},   # only what the server reports
      "components": [{category, name, status, state, detail}],
      "truncated": true                    # only when the caps cut rows
    }

Read-only: this module only ever runs `omreport`. Never `omconfig`,
never anything that clears a log (tests/test_omsa_hardware.py fails if
those words show up in this file's code).

Whole-probe time budget: PROBE_BUDGET_SEC, under the collector's 60 s
per-probe cap. Each omreport call gets min(its own timeout, what is
left); when the budget runs out the remaining subcommands are skipped
and hardware._error says which.
"""

import csv
import datetime
import io
import os
import subprocess
import time


OMREPORT_CANDIDATES = [
    r"C:\Program Files\Dell\SysMgt\oma\bin\omreport.exe",
    r"C:\Program Files (x86)\Dell\SysMgt\oma\bin\omreport.exe",
    r"C:\Program Files\Dell\SysMgt\bin\omreport.exe",  # older OMSA layout
]


def _find_omreport():
    for p in OMREPORT_CANDIDATES:
        if os.path.exists(p):
            return p
    return None


PROBE_BUDGET_SEC = 50
MIN_CALL_SEC = 3          # not worth starting an omreport call with less left


class _Budget:
    """Wall-clock budget shared by every omreport call in one collect()."""

    def __init__(self, total_sec=PROBE_BUDGET_SEC, clock=time.monotonic):
        self.clock = clock
        self.deadline = clock() + total_sec
        self.exhausted = False

    def remaining(self):
        return self.deadline - self.clock()

    def timeout_for(self, wanted):
        """Seconds this call may take, or None when the budget is spent."""
        left = self.remaining()
        if left < MIN_CALL_SEC:
            self.exhausted = True
            return None
        return max(1, min(wanted, int(left)))


_BUDGET = None   # set by collect(); _run() reads it


def _run(omreport, args, timeout=20):
    """Run `omreport <args> -fmt ssv`. Returns stdout on success, None on
    failure or when the probe's time budget is spent."""
    if _BUDGET is not None:
        timeout = _BUDGET.timeout_for(timeout)
        if timeout is None:
            return None
    try:
        r = subprocess.run(
            [omreport] + args + ["-fmt", "ssv"],
            capture_output=True,
            text=True,
            timeout=timeout,
            creationflags=0x08000000,
        )
        # omreport returns 0 even when there's nothing to report (e.g. no
        # controllers), so we don't gate on returncode — just on whether
        # stdout has any data rows.
        return r.stdout
    except (subprocess.TimeoutExpired, OSError):
        return None


def _parse_csv_table(stdout):
    """
    omreport `storage controller`, `storage pdisk`, `storage vdisk` (and
    other resource-listing subcommands) emit -fmt ssv as CSV-style: one
    header row + one data row per record, all semicolon-separated.

    Returns a list of dicts (one per data row), keyed by the header
    column names. Empty rows and section-header lines (no semicolons)
    are skipped automatically.
    """
    if not stdout or not stdout.strip():
        return []
    # Strip blank lines + any leading non-CSV section headers. A real CSV
    # header line will have multiple semicolons (≥ 3 to be safe vs a
    # stray punctuation match).
    lines = [ln for ln in stdout.splitlines() if ln.strip()]
    start = next((i for i, ln in enumerate(lines) if ln.count(";") >= 3), -1)
    if start < 0:
        return []
    csv_text = "\n".join(lines[start:])
    reader = csv.DictReader(io.StringIO(csv_text), delimiter=";")
    out = []
    for row in reader:
        # Drop rows that are entirely empty (csv.DictReader emits one for
        # trailing newlines).
        if not any((v or "").strip() for v in row.values()):
            continue
        # Strip whitespace + None-out empties for consistency.
        out.append({k.strip(): (v.strip() if v else None) for k, v in row.items() if k})
    return out


def _parse_kv_table(stdout):
    """
    omreport `about` and a handful of metadata subcommands emit -fmt ssv
    as key;value pairs — one field per line. Different format from the
    storage CSV-style tables above.

    Returns a list of dicts, where blank-line-separated blocks become
    separate records (rare — `about` is usually one block).
    """
    records = []
    current = {}
    for raw in (stdout or "").splitlines():
        line = raw.strip()
        if not line:
            if current:
                records.append(current)
                current = {}
            continue
        if ";" not in line:
            if current:
                records.append(current)
                current = {}
            continue
        key, _, val = line.partition(";")
        current[key.strip()] = val.strip()
    if current:
        records.append(current)
    return records


def _pick(record, *keys):
    """Return the first non-empty value from `record` matching any of `keys`.
    Used to absorb OMSA's field-name drift across versions (e.g. older
    OMSA 8.x uses 'Controller Status' where 10.x uses 'Status')."""
    for k in keys:
        v = record.get(k)
        if v not in (None, ""):
            return v
    return None


def _version(omreport):
    """OMSA version via `omreport about` (key;value format)."""
    out = _run(omreport, ["about"], timeout=10)
    if not out:
        return None
    for record in _parse_kv_table(out):
        v = _pick(record, "Version", "Build")
        if v:
            return v
    return None


def _controllers(omreport):
    out = _run(omreport, ["storage", "controller"], timeout=20)
    if not out:
        return []
    controllers = []
    for record in _parse_csv_table(out):
        # OMSA field-name variations: 8.x uses "Slot ID" + "Controller Status";
        # 10.x uses "ID" + "Status". We accept both.
        cid = _pick(record, "ID", "Slot ID", "Controller Slot ID")
        if not cid:
            continue
        controllers.append({
            "id": cid,
            "name": _pick(record, "Name"),
            "status": _pick(record, "Status", "Controller Status"),
            "firmware": _pick(record, "Firmware Version"),
            "driver": _pick(record, "Driver Version"),
        })
    return controllers


def _pdisks(omreport, controller_id):
    out = _run(omreport, ["storage", "pdisk", f"controller={controller_id}"], timeout=30)
    if not out:
        return []
    disks = []
    for record in _parse_csv_table(out):
        did = _pick(record, "ID")
        if not did:
            continue
        disks.append({
            "id": did,
            "status": _pick(record, "Status"),
            "state": _pick(record, "State"),
            "name": _pick(record, "Name"),
            "vendor": _pick(record, "Vendor ID", "Vendor"),
            "product": _pick(record, "Product ID", "Product"),
            "serial": _pick(record, "Serial No.", "Serial Number", "Serial"),
            "capacity": _pick(record, "Capacity"),
            "mediaType": _pick(record, "Media", "Media Type"),
            "predictiveFailure": _pick(record, "Failure Predicted", "Predictive Failure"),
        })
    return disks


def _vdisks(omreport, controller_id):
    out = _run(omreport, ["storage", "vdisk", f"controller={controller_id}"], timeout=20)
    if not out:
        return []
    arrays = []
    for record in _parse_csv_table(out):
        vid = _pick(record, "ID")
        if not vid:
            continue
        arrays.append({
            "id": vid,
            "status": _pick(record, "Status"),
            "state": _pick(record, "State"),
            "name": _pick(record, "Name"),
            "layout": _pick(record, "Layout"),  # RAID level
            "size": _pick(record, "Size"),
        })
    return arrays


def _rollup_status(controllers, pdisks_by_ctl, vdisks_by_ctl):
    """
    Combine all status fields into a single worst-case rollup so the
    dashboard can show a one-glance OMSA badge.

    OMSA status values: "Ok", "Non-Critical", "Critical", "Unknown".
    We map to "ok" / "warn" / "bad" / "unknown".
    """
    def bucket(s):
        if not s:
            return "unknown"
        s_low = s.lower()
        if s_low == "ok":
            return "ok"
        if s_low in ("non-critical", "warning"):
            return "warn"
        if s_low in ("critical", "non-recoverable"):
            return "bad"
        return "unknown"

    severity = {"ok": 0, "unknown": 1, "warn": 2, "bad": 3}
    worst = "ok"
    sources = [c.get("status") for c in controllers]
    for disks in pdisks_by_ctl.values():
        sources.extend(d.get("status") for d in disks)
    for arrays in vdisks_by_ctl.values():
        sources.extend(a.get("status") for a in arrays)
    for s in sources:
        b = bucket(s)
        if severity[b] > severity[worst]:
            worst = b
    return worst


# ---------------------------------------------------------------------------
# Chassis hardware health (agent 0.14.59)
# ---------------------------------------------------------------------------

HW_CATEGORIES = ("memory", "power", "fan", "temperature", "voltage",
                 "processor", "battery", "intrusion", "storage")
HW_PER_CATEGORY_CAP = 64
HW_TOTAL_CAP = 300
HW_STR_CAP = 120
HW_CALL_TIMEOUT = 15

# `omreport chassis <sub>` per category, in the order they are read.
HW_SUBCOMMANDS = (
    ("memory", "memory"),
    ("power", "pwrsupplies"),
    ("fan", "fans"),
    ("temperature", "temps"),
    ("voltage", "volts"),
    ("processor", "processors"),
    ("battery", "batteries"),
    ("intrusion", "intrusion"),
)

# `omreport chassis` rollup COMPONENT text -> category. Rows not listed
# (Hardware Log, Power Management, ...) are not tracked.
_ROLLUP_NAMES = {
    "fans": "fan",
    "intrusion": "intrusion",
    "memory": "memory",
    "power supplies": "power",
    "temperatures": "temperature",
    "voltages": "voltage",
    "processors": "processor",
    "batteries": "battery",
}

_RANK = {"ok": 0, "unknown": 1, "warning": 2, "critical": 3}


def map_severity(s):
    """Dell status text -> ok | warning | critical | unknown."""
    t = (s or "").strip().lower()
    if t in ("ok", "good", "normal"):
        return "ok"
    if t in ("non-critical", "noncritical", "warning", "degraded"):
        return "warning"
    if t in ("critical", "non-recoverable", "nonrecoverable", "failed", "failure"):
        return "critical"
    return "unknown"


def _hw_str(v, n=HW_STR_CAP):
    if v is None:
        return None
    s = " ".join(str(v).split())
    if not s or s in ("[N/A]", "N/A"):
        return None
    return s[:n]


def ssv_segments(stdout):
    """Split omreport -fmt ssv output into runs of consecutive lines that
    contain ';'. Each run is a list of field lists. Blank lines and plain
    title lines ("Fan Probes Information") end a run."""
    segs = []
    cur = []
    for raw in (stdout or "").splitlines():
        line = raw.strip()
        if ";" in line:
            cur.append([f.strip() for f in line.split(";")])
            continue
        if cur:
            segs.append(cur)
            cur = []
    if cur:
        segs.append(cur)
    return segs


def _is_header(fields):
    low = [f.lower() for f in fields]
    return "status" in low and ("index" in low or len(fields) >= 3)


def parse_ssv_sections(stdout):
    """omreport ssv output -> (tables, kv).
    tables: list of row-dict lists, one per run whose first line is a
            header with a Status column (Index;Status;Probe Name;...).
    kv:     {key: value} from every other two-field line, e.g.
            "Redundancy Status;Full", "Health;Ok", "Size;16384 MB".
    The memory report's "Attributes;Memory Array 1" blocks land in kv
    (later arrays overwrite earlier ones; only the DIMM table matters)."""
    tables = []
    kv = {}
    for seg in ssv_segments(stdout):
        head = seg[0]
        if len(head) >= 3 and _is_header(head):
            rows = []
            for fields in seg[1:]:
                if len(fields) < 2 or not any(fields):
                    continue
                row = {}
                for i, col in enumerate(head):
                    if col:
                        row[col] = fields[i] if i < len(fields) else ""
                rows.append(row)
            tables.append(rows)
            continue
        for fields in seg:
            if len(fields) >= 2 and fields[0]:
                kv[fields[0]] = ";".join(fields[1:]).strip()
    return tables, kv


def parse_chassis_rollup(stdout):
    """`omreport chassis -fmt ssv` -> {category: status}. The report is
    a SEVERITY;COMPONENT table; older builds print COMPONENT;SEVERITY or
    a key;value list, so both column orders are accepted."""
    out = {}
    for seg in ssv_segments(stdout):
        for fields in seg:
            if len(fields) < 2:
                continue
            a, b = fields[0], fields[1]
            if a.upper() == "SEVERITY" or b.upper() == "SEVERITY":
                continue
            for name, sev in ((b, a), (a, b)):
                cat = _ROLLUP_NAMES.get(name.strip().lower())
                if cat:
                    out[cat] = map_severity(sev)
                    break
    return out


def _col(row, *names):
    for n in names:
        v = row.get(n)
        if v not in (None, "", "[N/A]"):
            return v
    return None


def _redundancy_status(text):
    t = (text or "").strip().lower()
    if not t or t in ("[n/a]", "n/a", "not applicable", "disabled"):
        return None
    if "lost" in t:
        return "critical"
    if "degraded" in t or "offline" in t:
        return "warning"
    if "full" in t or "redundant" in t or "regained" in t:
        return "ok"
    return "unknown"


def _comp(category, name, status_text, state, detail, status=None):
    return {
        "category": category,
        "name": _hw_str(name) or category,
        "status": status or map_severity(status_text),
        "state": _hw_str(state),
        "detail": _hw_str(detail),
    }


def _threshold_detail(row):
    parts = []
    lo = _col(row, "Minimum Warning Threshold")
    hi = _col(row, "Maximum Warning Threshold")
    lof = _col(row, "Minimum Failure Threshold")
    hif = _col(row, "Maximum Failure Threshold")
    if lo or hi:
        parts.append("warn %s to %s" % (lo or "-", hi or "-"))
    if lof or hif:
        parts.append("fail %s to %s" % (lof or "-", hif or "-"))
    return ", ".join(parts) or None


def parse_memory(stdout):
    tables, _kv = parse_ssv_sections(stdout)
    out = []
    for rows in tables:
        for r in rows:
            name = _col(r, "Connector Name", "Name", "Location")
            if not name:
                continue
            typ = _col(r, "Type")
            size = _col(r, "Size", "Capacity")
            status = map_severity(_col(r, "Status"))
            if (typ or "").lower().strip("[]") in ("not occupied", "empty") or (not size and status == "unknown"):
                continue  # empty slot
            failures = _col(r, "Failures", "Failure", "State")
            if failures and failures.lower() in ("none", "no failures"):
                failures = None
            state = failures
            if not state:
                state = {"ok": "Ok", "warning": "Pre-failure", "critical": "Failed"}.get(status, "Unknown")
            detail = ", ".join(x for x in (size, typ) if x) or None
            out.append(_comp("memory", name, _col(r, "Status"), state, detail, status=status))
    return out


def parse_power(stdout):
    tables, kv = parse_ssv_sections(stdout)
    out = []
    red_text = _col(kv, "Redundancy Status", "Redundancy", "Power Supply Redundancy")
    red = _redundancy_status(red_text)
    for rows in tables:
        for r in rows:
            name = _col(r, "Location", "Name", "Probe Name")
            if not name:
                continue
            if name.lower().endswith(" status"):
                name = name[:-7]
            online = _col(r, "Online Status", "State")
            detail_bits = [x for x in (_col(r, "Type"), _col(r, "Maximum Output Wattage", "Rated Input Wattage")) if x]
            if red_text:
                detail_bits.append("redundancy " + red_text)
            out.append(_comp("power", name, _col(r, "Status"), online, ", ".join(detail_bits) or None))
    if red is not None:
        out.append(_comp("power", "PSU redundancy", None, red_text, None, status=red))
    return out


def _probe_rows(stdout, category, with_thresholds):
    tables, kv = parse_ssv_sections(stdout)
    out = []
    for rows in tables:
        for r in rows:
            name = _col(r, "Probe Name", "Name", "Location", "Type")
            if not name:
                continue
            detail = _threshold_detail(r) if with_thresholds else None
            out.append(_comp(category, name, _col(r, "Status"), _col(r, "Reading", "State"), detail))
    return out, kv


def parse_fans(stdout):
    out, kv = _probe_rows(stdout, "fan", True)
    red_text = _col(kv, "Redundancy Status", "Fan Redundancy", "Redundancy")
    red = _redundancy_status(red_text)
    if red is not None:
        out.append(_comp("fan", "Fan redundancy", None, red_text, None, status=red))
    return out


def parse_temps(stdout):
    return _probe_rows(stdout, "temperature", True)[0]


def parse_volts(stdout):
    return _probe_rows(stdout, "voltage", True)[0]


def parse_batteries(stdout):
    return _probe_rows(stdout, "battery", False)[0]


def parse_processors(stdout):
    tables, _kv = parse_ssv_sections(stdout)
    out = []
    for rows in tables:
        for r in rows:
            name = _col(r, "Connector Name", "Name", "Location")
            if not name:
                continue
            state = _col(r, "State")
            if state and state.lower() in ("absent", "not present") and map_severity(_col(r, "Status")) == "unknown":
                continue
            out.append(_comp("processor", name, _col(r, "Status"), state,
                             _col(r, "Processor Brand", "Brand", "Processor Version")))
    return out


def parse_intrusion(stdout):
    tables, _kv = parse_ssv_sections(stdout)
    out = []
    for rows in tables:
        for r in rows:
            name = _col(r, "Type", "Probe Name", "Name") or "Chassis Intrusion"
            out.append(_comp("intrusion", name, _col(r, "Status"), _col(r, "State", "Reading"), None))
    return out


HW_PARSERS = {
    "memory": parse_memory,
    "power": parse_power,
    "fan": parse_fans,
    "temperature": parse_temps,
    "voltage": parse_volts,
    "processor": parse_processors,
    "battery": parse_batteries,
    "intrusion": parse_intrusion,
}


def storage_components(controllers, pdisks, vdisks):
    """Storage rows already collected -> hardware components."""
    out = []
    for c in controllers or []:
        out.append(_comp("storage", c.get("name") or "Controller %s" % c.get("id"),
                         c.get("status"), None, "controller %s" % c.get("id")))
    for d in pdisks or []:
        state = d.get("state")
        pf = (d.get("predictiveFailure") or "").strip().lower()
        if pf == "yes":
            state = (state + ", " if state else "") + "failure predicted"
        name = d.get("name") or "Physical Disk %s" % d.get("id")
        detail = ", ".join(x for x in (d.get("capacity"), d.get("mediaType")) if x) or None
        out.append(_comp("storage", name, d.get("status"), state, detail))
    for v in vdisks or []:
        name = v.get("name") or "Virtual Disk %s" % v.get("id")
        detail = ", ".join(x for x in (v.get("layout"), v.get("size")) if x) or None
        out.append(_comp("storage", name, v.get("status"), v.get("state"), detail))
    return out


def worst(statuses):
    """ok | warning | critical | unknown. Unknown only when nothing is known."""
    known = [s for s in statuses if s in ("ok", "warning", "critical")]
    if not known:
        return "unknown"
    return max(known, key=lambda s: _RANK[s])


def cap_components(components, per_category=HW_PER_CATEGORY_CAP, total=HW_TOTAL_CAP):
    """Every non-ok component first, then healthy ones, at most
    per_category per category and total overall. Returns (list, cut)."""
    def key(c):
        return (-_RANK.get(c.get("status"), 1), HW_CATEGORIES.index(c["category"])
                if c.get("category") in HW_CATEGORIES else 99)
    ordered = sorted(enumerate(components), key=lambda ic: (key(ic[1]), ic[0]))
    per = {}
    kept = []
    for _i, c in ordered:
        cat = c.get("category")
        if per.get(cat, 0) >= per_category or len(kept) >= total:
            continue
        per[cat] = per.get(cat, 0) + 1
        kept.append(c)
    # Back to category order, then the original order inside a category,
    # so the dashboard lists DIMMs and PSUs the way OMSA does.
    pos = {id(c): i for i, c in enumerate(components)}
    kept.sort(key=lambda c: (HW_CATEGORIES.index(c["category"]) if c.get("category") in HW_CATEGORIES else 99,
                             pos[id(c)]))
    return kept, len(kept) < len(components)


def build_hardware(rollup, sub_outputs, storage, collected_at, skipped=None, error=None):
    """Pure: assemble report.omsa.hardware.
    rollup       {category: status} from `omreport chassis` (may be {})
    sub_outputs  {category: stdout or None} for the subcommands that ran
    storage      list of storage components (may be [])
    skipped      categories not read because the time budget ran out"""
    components = []
    for cat, _sub in HW_SUBCOMMANDS:
        text = (sub_outputs or {}).get(cat)
        if not text:
            continue
        try:
            components.extend(HW_PARSERS[cat](text))
        except Exception:
            pass
    components.extend(storage or [])
    categories = {}
    for cat in HW_CATEGORIES:
        mine = [c["status"] for c in components if c["category"] == cat]
        if cat in (rollup or {}):
            st = rollup[cat]
            # A non-ok component the rollup missed still counts.
            w = worst(mine) if mine else "unknown"
            if _RANK.get(w, 0) > _RANK.get(st, 0) and w != "unknown":
                st = w
            categories[cat] = st
        elif mine:
            categories[cat] = worst(mine)
    kept, cut = cap_components(components)
    out = {
        "collectedAt": collected_at,
        "source": "omsa",
        "overall": worst(list(categories.values())),
        "categories": categories,
        "components": kept,
    }
    if cut:
        out["truncated"] = True
    errs = []
    if error:
        errs.append(error)
    if skipped:
        errs.append("time budget ran out; skipped: %s" % ", ".join(skipped))
    if errs:
        out["_error"] = "; ".join(errs)[:300]
    return out


def _now_iso():
    return datetime.datetime.utcnow().strftime("%Y-%m-%dT%H:%M:%SZ")


def _hardware(omreport, controllers, physical, virtual):
    rollup_text = _run(omreport, ["chassis"], timeout=HW_CALL_TIMEOUT)
    rollup = parse_chassis_rollup(rollup_text) if rollup_text else {}
    sub_outputs = {}
    skipped = []
    for cat, sub in HW_SUBCOMMANDS:
        # When the rollup worked, only ask about what the server has.
        if rollup and cat not in rollup:
            continue
        if _BUDGET is not None and _BUDGET.remaining() < MIN_CALL_SEC:
            skipped.append(cat)
            continue
        sub_outputs[cat] = _run(omreport, ["chassis", sub], timeout=HW_CALL_TIMEOUT)
    storage = storage_components(controllers, physical, virtual)
    error = None
    if not rollup_text and not any(sub_outputs.values()):
        error = "omreport chassis returned nothing"
    return build_hardware(rollup, sub_outputs, storage, _now_iso(), skipped=skipped, error=error)


def collect():
    global _BUDGET
    _BUDGET = _Budget()
    try:
        omreport = _find_omreport()
        if not omreport:
            return None

        out = {
            "installed": True,
            "version": _version(omreport),
        }

        controllers = _controllers(omreport)
        out["controllers"] = controllers

        pdisks_by_ctl = {}
        vdisks_by_ctl = {}
        for ctl in controllers:
            cid = ctl["id"]
            pdisks_by_ctl[cid] = _pdisks(omreport, cid)
            vdisks_by_ctl[cid] = _vdisks(omreport, cid)

        # Flatten for the dashboard — easier to render than nested.
        out["physicalDisks"] = []
        for cid, disks in pdisks_by_ctl.items():
            for d in disks:
                d["controllerId"] = cid
                out["physicalDisks"].append(d)

        out["virtualDisks"] = []
        for cid, arrays in vdisks_by_ctl.items():
            for a in arrays:
                a["controllerId"] = cid
                out["virtualDisks"].append(a)

        out["healthRollup"] = _rollup_status(controllers, pdisks_by_ctl, vdisks_by_ctl)

        # Chassis hardware health (agent 0.14.59). Its own try so a
        # parse problem never costs the storage data above.
        try:
            out["hardware"] = _hardware(omreport, controllers, out["physicalDisks"], out["virtualDisks"])
        except Exception as e:
            out["hardware"] = {
                "collectedAt": _now_iso(), "source": "omsa", "overall": "unknown",
                "categories": {}, "components": [], "_error": f"hardware read failed: {e}"[:300],
            }

        return out

    except Exception as e:
        return {"_error": f"omsa probe failed: {e}"}
    finally:
        _BUDGET = None
