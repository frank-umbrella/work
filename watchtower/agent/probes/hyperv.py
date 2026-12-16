"""
probes/hyperv.py -- Hyper-V host inventory and checkpoint (.avhdx) files.

Runs only on Hyper-V hosts (the vmms service is registered, see
system._is_hypervisor_host). Everywhere else it returns
{"isHost": False} without starting PowerShell.

On a host it reports, per virtual machine: state, generation,
configuration version, Hyper-V's own uptime, checkpoint settings,
automatic start and stop actions, replication mode, every attached
virtual disk (controller, path, size) and the checkpoints Hyper-V lists.
It also lists every .avhdx / .avhd differencing disk found next to the
VM disks, says which VM it belongs to and gives a plain verdict on why
it is probably there.

Why: Windows Server Backup on Hyper-V hosts often ends "completed with
warnings" because a backup checkpoint could not be created or merged.
Leftover .avhdx files are both a symptom and a risk: a VM can end up
running from a checkpoint file for months while its base .vhdx goes
stale.

READ-ONLY, HARD RULE. Watchtower never changes a virtual machine. The
PowerShell below uses only Get-* cmdlets and the Python side only lists
and stats files. Never add Set-, Remove-, Merge-, Checkpoint-, Stop-,
Start-, Restore-, Export-, Import-, Move-, Suspend-, Resume- or any
other changing cmdlet here; tests/test_hyperv.py fails the build if one
appears in PS_SNIPPET.

PowerShell must run on PowerShell 4.0 (Server 2012 R2), stay ASCII-only
and never prompt. Properties added after 2012 R2 (CheckpointType,
AutomaticCheckpointsEnabled, CheckpointFileLocation) are read only when
present on the object.
"""

import datetime as _dt
import json
import os
import re
import subprocess
import time


# ---------------------------------------------------------------------------
# Limits
# ---------------------------------------------------------------------------

AVHDX_LIST_CAP = 500          # entries kept in report["hyperv"]["avhdx"]
AVHDX_COUNT_CAP = 20000       # files counted for the totals before we stop
SCAN_MAX_DIRS = 5000          # directories visited across all roots
SCAN_MAX_DEPTH = 4            # levels below each scan root
SCAN_TIME_BUDGET_SEC = 15.0   # wall-clock budget for the file scan
PS_TIMEOUT_SEC = 35           # collector caps the whole probe at 60s

AVHDX_EXTS = (".avhdx", ".avhd")


# ---------------------------------------------------------------------------
# PowerShell: Get-* only. Emits one JSON object on stdout.
# ---------------------------------------------------------------------------

PS_SNIPPET = r"""
$ErrorActionPreference = 'Stop'
$WarningPreference = 'SilentlyContinue'
$VerbosePreference = 'SilentlyContinue'
$InformationPreference = 'SilentlyContinue'
$ProgressPreference = 'SilentlyContinue'
$ConfirmPreference = 'None'
try { [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false) } catch {}

function _Iso($d) {
    if ($d -and $d -ne [datetime]::MinValue) {
        return $d.ToUniversalTime().ToString("yyyy-MM-dd'T'HH:mm:ss'Z'")
    }
    return $null
}
function _Has($o, $n) {
    if ($o -eq $null) { return $false }
    return ($o.PSObject.Properties[$n] -ne $null)
}
function _Msg($e) {
    try { return "$($e.Exception.Message)" } catch { return 'unknown error' }
}

$result = [ordered]@{
    ok             = $false
    error          = $null
    defaultVhdPath = $null
    defaultVmPath  = $null
    vms            = @()
}

try {
    Import-Module Hyper-V -ErrorAction Stop

    try {
        $vmHost = Hyper-V\Get-VMHost -ErrorAction Stop
        $result.defaultVhdPath = "$($vmHost.VirtualHardDiskPath)"
        $result.defaultVmPath  = "$($vmHost.VirtualMachinePath)"
    } catch {
        $result.error = "Get-VMHost: " + (_Msg $_)
    }

    $vmList = @(Hyper-V\Get-VM -ErrorAction Stop)
    $vmsOut = @()
    foreach ($vm in $vmList) {
        $rec = [ordered]@{
            id = $null; name = $null; state = $null; generation = $null
            configVersion = $null; uptimeSec = 0
            hasCheckpointType = $false; checkpointType = $null
            automaticCheckpoints = $null
            autoStartAction = $null; autoStartDelaySec = $null; autoStopAction = $null
            replicationMode = $null
            path = $null; configPath = $null; snapshotPath = $null
            disks = @(); checkpoints = @(); error = $null
        }
        try {
            $rec.id    = "$($vm.VMId)"
            $rec.name  = "$($vm.Name)"
            $rec.state = "$($vm.State)"
            try { $rec.generation = [int]$vm.Generation } catch {}
            try { $rec.configVersion = "$($vm.Version)" } catch {}
            try { if ($vm.Uptime) { $rec.uptimeSec = [int64]$vm.Uptime.TotalSeconds } } catch {}
            if (_Has $vm 'CheckpointType') {
                $rec.hasCheckpointType = $true
                $rec.checkpointType = "$($vm.CheckpointType)"
            }
            if (_Has $vm 'AutomaticCheckpointsEnabled') {
                $rec.automaticCheckpoints = [bool]$vm.AutomaticCheckpointsEnabled
            }
            try { $rec.autoStartAction = "$($vm.AutomaticStartAction)" } catch {}
            try { $rec.autoStartDelaySec = [int]$vm.AutomaticStartDelay } catch {}
            try { $rec.autoStopAction = "$($vm.AutomaticStopAction)" } catch {}
            try { $rec.replicationMode = "$($vm.ReplicationMode)" } catch {}
            try { $rec.path = "$($vm.Path)" } catch {}
            try { $rec.configPath = "$($vm.ConfigurationLocation)" } catch {}
            if (_Has $vm 'CheckpointFileLocation') {
                $rec.snapshotPath = "$($vm.CheckpointFileLocation)"
            } elseif (_Has $vm 'SnapshotFileLocation') {
                $rec.snapshotPath = "$($vm.SnapshotFileLocation)"
            }

            try {
                $rec.disks = @(Hyper-V\Get-VMHardDiskDrive -VM $vm -ErrorAction Stop | ForEach-Object {
                    [PSCustomObject]@{
                        controllerType     = "$($_.ControllerType)"
                        controllerNumber   = [int]$_.ControllerNumber
                        controllerLocation = [int]$_.ControllerLocation
                        path               = "$($_.Path)"
                    }
                })
            } catch {
                $rec.error = "Get-VMHardDiskDrive: " + (_Msg $_)
            }

            try {
                $rec.checkpoints = @(Hyper-V\Get-VMSnapshot -VM $vm -ErrorAction Stop | ForEach-Object {
                    $parent = $null
                    try { if ($_.ParentSnapshotName) { $parent = "$($_.ParentSnapshotName)" } } catch {}
                    [PSCustomObject]@{
                        name       = "$($_.Name)"
                        type       = "$($_.SnapshotType)"
                        createdAt  = (_Iso $_.CreationTime)
                        parentName = $parent
                    }
                })
            } catch {
                $rec.error = "Get-VMSnapshot: " + (_Msg $_)
            }
        } catch {
            $rec.error = _Msg $_
        }
        $vmsOut += [PSCustomObject]$rec
    }
    $result.vms = $vmsOut
    $result.ok = $true
} catch {
    $result.error = _Msg $_
}

$result | ConvertTo-Json -Compress -Depth 6
"""


# ---------------------------------------------------------------------------
# Small helpers (pure)
# ---------------------------------------------------------------------------

_GUID_SUFFIX = re.compile(
    r"_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$", re.I
)
_AUTORECOVERY = re.compile(r"-?autorecovery", re.I)


def _norm(path):
    """Case-folded, backslash-normalised path for comparisons."""
    if not path:
        return ""
    p = str(path).replace("/", "\\").strip()
    while len(p) > 3 and p.endswith("\\"):
        p = p[:-1]
    return p.lower()


def _basename(path):
    return str(path).replace("/", "\\").rstrip("\\").split("\\")[-1]


def _dirname(path):
    p = str(path).replace("/", "\\").rstrip("\\")
    i = p.rfind("\\")
    if i <= 0:
        return ""
    d = p[:i]
    if len(d) == 2 and d[1] == ":":
        d += "\\"
    return d


def is_avhdx_name(name):
    return str(name or "").lower().endswith(AVHDX_EXTS)


def disk_root_name(file_name):
    """
    Base disk name a differencing disk derives from. Hyper-V names
    checkpoint disks <disk>_<GUID>.avhdx; backup checkpoints often carry
    -AutoRecovery as well. 'SQL01_C_1A2B...-AutoRecovery.avhdx' -> 'sql01_c'.
    """
    stem = _basename(file_name)
    low = stem.lower()
    for ext in (".avhdx", ".avhd", ".vhdx", ".vhd"):
        if low.endswith(ext):
            stem = stem[: -len(ext)]
            break
    stem = _AUTORECOVERY.sub("", stem)
    prev = None
    while prev != stem:
        prev = stem
        stem = _GUID_SUFFIX.sub("", stem)
    return stem.strip().lower()


def iso_utc(ts):
    """Epoch seconds -> ISO-8601 UTC string, None when unknown."""
    if ts is None:
        return None
    try:
        return _dt.datetime.fromtimestamp(float(ts), _dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    except (OverflowError, OSError, ValueError, TypeError):
        return None


def parse_iso(s):
    """ISO-8601 string -> aware datetime or None. Accepts Z, offsets and
    any number of fractional digits (PowerShell 'o' gives seven)."""
    if not s or not isinstance(s, str):
        return None
    m = re.match(
        r"^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?(Z|[+-]\d{2}:?\d{2})?$",
        s.strip(),
    )
    if not m:
        return None
    y, mo, d, h, mi, se, frac, tz = m.groups()
    micro = int((frac or "0")[:6].ljust(6, "0"))
    if tz in (None, "Z"):
        tzinfo = _dt.timezone.utc
    else:
        sign = 1 if tz[0] == "+" else -1
        hh = int(tz[1:3])
        mm = int(tz[-2:])
        tzinfo = _dt.timezone(sign * _dt.timedelta(hours=hh, minutes=mm))
    try:
        return _dt.datetime(int(y), int(mo), int(d), int(h), int(mi), int(se), micro, tzinfo)
    except ValueError:
        return None


# ---------------------------------------------------------------------------
# Verdict (pure, unit-tested)
# ---------------------------------------------------------------------------

USER_CHECKPOINT_TYPES = {"standard", "production", "planned"}
REPLICA_CHECKPOINT_TYPES = {"replica", "appconsistentreplica", "syncedreplica"}


def classify_avhdx(file_name, attached, vm):
    """
    Plain verdict for one .avhdx / .avhd file.

      file_name  the file's name (or full path)
      attached   True when it is the currently attached disk of some VM
      vm         the owning VM as a dict with 'replicationMode' and
                 'checkpoints' ([{type: ...}]), or None when no VM owns it

    Rules, first match wins:
      replica          VM is a Hyper-V Replica, or has Replica checkpoints
      backup_leftover  VM has a Recovery checkpoint, or the name has AutoRecovery
      user_checkpoint  VM has Standard / Production checkpoints listed
      orphaned         no VM owns it; or no checkpoint is listed at all
                       (an ATTACHED avhdx with no checkpoints = broken chain)
      unknown          anything else
    """
    name = _basename(file_name or "").lower()
    if vm is None:
        if "autorecovery" in name:
            return "backup_leftover"
        return "orphaned"
    cps = vm.get("checkpoints") or []
    types = {str((c or {}).get("type") or "").strip().lower() for c in cps}
    repl = str(vm.get("replicationMode") or "").strip().lower()
    if repl in ("replica", "extendedreplica") or types & REPLICA_CHECKPOINT_TYPES:
        return "replica"
    if "recovery" in types or "autorecovery" in name:
        return "backup_leftover"
    if types & USER_CHECKPOINT_TYPES:
        return "user_checkpoint"
    if not cps:
        return "orphaned"
    return "unknown"


# ---------------------------------------------------------------------------
# Normalisation of the PowerShell output (pure)
# ---------------------------------------------------------------------------

def _as_list(v):
    if v is None:
        return []
    if isinstance(v, list):
        return v
    # Windows PowerShell can serialise a wrapped array as
    # {"value": [...], "Count": n}; unwrap that shape.
    if isinstance(v, dict) and isinstance(v.get("value"), list) and "Count" in v:
        return v["value"]
    return [v]


def _str_or_none(v):
    if v is None:
        return None
    s = str(v).strip()
    return s or None


def _int_or_none(v):
    try:
        return int(v)
    except (TypeError, ValueError):
        return None


def normalize_vm(raw, stat_fn):
    """PowerShell VM record -> report VM dict (without avhdx aggregates).
    stat_fn(path) -> (exists, sizeBytes) so tests can fake the disk."""
    has_cp_type = bool(raw.get("hasCheckpointType"))
    cp_type = _str_or_none(raw.get("checkpointType")) if has_cp_type else None
    if has_cp_type and cp_type:
        cp_enabled = cp_type.lower() != "disabled"
    else:
        cp_enabled = None

    disks = []
    for d in _as_list(raw.get("disks")):
        if not isinstance(d, dict):
            continue
        path = _str_or_none(d.get("path"))
        exists, size = (False, None)
        if path:
            try:
                exists, size = stat_fn(path)
            except Exception:
                exists, size = (False, None)
        disks.append({
            "controllerType": _str_or_none(d.get("controllerType")),
            "controllerNumber": _int_or_none(d.get("controllerNumber")),
            "controllerLocation": _int_or_none(d.get("controllerLocation")),
            "path": path,
            "fileName": _basename(path) if path else None,
            "isAvhdx": is_avhdx_name(path),
            "sizeBytes": size,
            "exists": bool(exists),
        })

    checkpoints = []
    for c in _as_list(raw.get("checkpoints")):
        if not isinstance(c, dict):
            continue
        checkpoints.append({
            "name": _str_or_none(c.get("name")),
            "type": _str_or_none(c.get("type")),
            "createdAt": _str_or_none(c.get("createdAt")),
            "parentName": _str_or_none(c.get("parentName")),
        })

    uptime = _int_or_none(raw.get("uptimeSec")) or 0
    vm = {
        "id": (_str_or_none(raw.get("id")) or "").lower() or None,
        "name": _str_or_none(raw.get("name")),
        "state": _str_or_none(raw.get("state")),
        "generation": _int_or_none(raw.get("generation")),
        "configVersion": _str_or_none(raw.get("configVersion")),
        "uptimeSec": max(0, uptime),
        "checkpointsEnabled": cp_enabled,
        "checkpointType": cp_type,
        "automaticCheckpoints": raw.get("automaticCheckpoints") if isinstance(raw.get("automaticCheckpoints"), bool) else None,
        "autoStartAction": _str_or_none(raw.get("autoStartAction")),
        "autoStartDelaySec": _int_or_none(raw.get("autoStartDelaySec")),
        "autoStopAction": _str_or_none(raw.get("autoStopAction")),
        "replicationMode": _str_or_none(raw.get("replicationMode")),
        "runningOnAvhdx": any(d["isAvhdx"] for d in disks),
        "avhdxCount": 0,
        "avhdxTotalBytes": 0,
        "oldestAvhdxAt": None,
        "disks": disks,
        "checkpoints": checkpoints,
    }
    err = _str_or_none(raw.get("error"))
    if err:
        vm["_error"] = err[:300]
    return vm


def scan_roots(raw):
    """Directories to search for .avhdx files: the folder of every
    attached disk, each VM's checkpoint / configuration / VM folder, and
    the host's default VHD folder. Deduplicated, original casing kept."""
    roots = []
    seen = set()

    def add(p):
        p = _str_or_none(p)
        if not p:
            return
        p = p.replace("/", "\\")
        key = _norm(p)
        if key and key not in seen:
            seen.add(key)
            roots.append(p)

    add(raw.get("defaultVhdPath"))
    for v in _as_list(raw.get("vms")):
        if not isinstance(v, dict):
            continue
        for d in _as_list(v.get("disks")):
            if isinstance(d, dict) and d.get("path"):
                add(_dirname(d.get("path")))
        add(v.get("snapshotPath"))
        add(v.get("configPath"))
        add(v.get("path"))
    return roots


def _is_volume_root(path):
    """True for 'D:\\', 'D:' and '\\\\server\\share' (whole drives)."""
    p = str(path).replace("/", "\\").rstrip("\\")
    drive, rest = os.path.splitdrive(p)
    return rest.strip("\\") == ""


# ---------------------------------------------------------------------------
# File scan (touches the disk; read-only listing + stat)
# ---------------------------------------------------------------------------

def scan_avhdx(roots, clock=time.monotonic):
    """
    Bounded search of `roots` for *.avhdx / *.avhd. A volume root is
    searched one level only (never whole drives); other roots down to
    SCAN_MAX_DEPTH. Returns (files, scanned_dirs, truncated).
    files: [{path, sizeBytes, createdTs, modifiedTs}].
    """
    files = []
    seen_files = set()
    seen_dirs = set()
    scanned = []
    truncated = False
    dirs_visited = 0
    deadline = clock() + SCAN_TIME_BUDGET_SEC

    for root in roots:
        if truncated:
            break
        if not os.path.isdir(root):
            continue
        max_depth = 0 if _is_volume_root(root) else SCAN_MAX_DEPTH
        scanned.append(root)
        stack = [(root, 0)]
        while stack:
            if dirs_visited >= SCAN_MAX_DIRS or clock() > deadline or len(files) >= AVHDX_COUNT_CAP:
                truncated = True
                break
            cur, depth = stack.pop()
            key = _norm(cur)
            if key in seen_dirs:
                continue
            seen_dirs.add(key)
            dirs_visited += 1
            try:
                it = os.scandir(cur)
            except OSError:
                continue
            with it:
                for entry in it:
                    try:
                        if entry.is_dir(follow_symlinks=False):
                            if depth < max_depth:
                                stack.append((entry.path, depth + 1))
                            continue
                        if not is_avhdx_name(entry.name):
                            continue
                        fkey = _norm(entry.path)
                        if fkey in seen_files:
                            continue
                        seen_files.add(fkey)
                        st = entry.stat(follow_symlinks=False)
                        created = getattr(st, "st_birthtime", None)
                        if created is None:
                            created = st.st_ctime  # creation time on Windows
                        files.append({
                            "path": entry.path,
                            "sizeBytes": int(st.st_size),
                            "createdTs": created,
                            "modifiedTs": st.st_mtime,
                        })
                    except OSError:
                        continue
    return files, scanned, truncated


def stat_path(path):
    try:
        st = os.stat(path)
        return True, int(st.st_size)
    except OSError:
        return False, None


# ---------------------------------------------------------------------------
# Assembly (pure)
# ---------------------------------------------------------------------------

def _attribute(file_path, vms, attached_map, roots_by_vm):
    """Owning VM for a file: the VM it is attached to, else the VM whose
    disk root name matches (same folder preferred)."""
    key = _norm(file_path)
    if key in attached_map:
        return attached_map[key], True
    root = disk_root_name(file_path)
    if not root:
        return None, False
    candidates = [vm for vm in vms if root in roots_by_vm.get(id(vm), {})]
    if not candidates:
        return None, False
    fdir = _norm(_dirname(file_path))
    for vm in candidates:
        if fdir in roots_by_vm[id(vm)][root]:
            return vm, False
    return candidates[0], False


def assemble(raw, scan, now, stat_fn=stat_path):
    """
    raw   parsed PowerShell output
    scan  (files, scanned_dirs, truncated) from scan_avhdx (or a fake)
    now   aware datetime
    Returns the report["hyperv"] dict.
    """
    files, scanned_dirs, truncated = scan
    vms = []
    for rv in _as_list(raw.get("vms")):
        if isinstance(rv, dict):
            vms.append((rv, normalize_vm(rv, stat_fn)))

    attached_map = {}
    roots_by_vm = {}
    for _, vm in vms:
        roots = {}
        for d in vm["disks"]:
            if not d["path"]:
                continue
            if d["isAvhdx"]:
                attached_map[_norm(d["path"])] = vm
            r = disk_root_name(d["path"])
            if r:
                roots.setdefault(r, set()).add(_norm(_dirname(d["path"])))
        roots_by_vm[id(vm)] = roots

    entries = []
    for f in files:
        vm, attached = _attribute(f["path"], [v for _, v in vms], attached_map, roots_by_vm)
        created = f.get("createdTs")
        modified = f.get("modifiedTs")
        ref = created if created is not None else modified
        age_h = None
        if ref is not None:
            age_h = round(max(0.0, (now.timestamp() - float(ref)) / 3600.0), 1)
        entries.append({
            "path": f["path"],
            "fileName": _basename(f["path"]),
            "dir": _dirname(f["path"]),
            "sizeBytes": f.get("sizeBytes"),
            "createdAt": iso_utc(created),
            "modifiedAt": iso_utc(modified),
            "ageHours": age_h,
            "vmId": vm["id"] if vm else None,
            "vmName": vm["name"] if vm else None,
            "attached": bool(attached),
            "verdict": classify_avhdx(f["path"], attached, vm),
            "_ref": ref,
        })

    # Attached disks Hyper-V reports that the scan could not see (a
    # folder outside the bounded search, or the scan ran out of time).
    for _, vm in vms:
        for d in vm["disks"]:
            if d["isAvhdx"] and d["path"] and d["exists"]:
                key = _norm(d["path"])
                if not any(_norm(e["path"]) == key for e in entries):
                    entries.append({
                        "path": d["path"], "fileName": d["fileName"], "dir": _dirname(d["path"]),
                        "sizeBytes": d["sizeBytes"], "createdAt": None, "modifiedAt": None,
                        "ageHours": None, "vmId": vm["id"], "vmName": vm["name"],
                        "attached": True,
                        "verdict": classify_avhdx(d["path"], True, vm),
                        "_ref": None,
                    })

    # Per-VM aggregates over every file found (not only the capped list).
    by_vm = {}
    for e in entries:
        if e["vmId"]:
            by_vm.setdefault(e["vmId"], []).append(e)
    for _, vm in vms:
        mine = by_vm.get(vm["id"], [])
        vm["avhdxCount"] = len(mine)
        vm["avhdxTotalBytes"] = sum(int(e["sizeBytes"] or 0) for e in mine)
        refs = [e["_ref"] for e in mine if e["_ref"] is not None]
        vm["oldestAvhdxAt"] = iso_utc(min(refs)) if refs else None

    total_count = len(entries)
    total_bytes = sum(int(e["sizeBytes"] or 0) for e in entries)

    # Keep attached ones first, then the oldest.
    entries.sort(key=lambda e: (0 if e["attached"] else 1,
                                e["_ref"] if e["_ref"] is not None else float("inf"),
                                e["path"].lower()))
    if len(entries) > AVHDX_LIST_CAP:
        entries = entries[:AVHDX_LIST_CAP]
        truncated = True
    for e in entries:
        e.pop("_ref", None)

    out = {
        "isHost": True,
        "collectedAt": now.astimezone(_dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "defaultVhdPath": _str_or_none(raw.get("defaultVhdPath")),
        "defaultVmPath": _str_or_none(raw.get("defaultVmPath")),
        "vms": [vm for _, vm in vms],
        "avhdx": entries,
        "avhdxCount": total_count,
        "avhdxTotalBytes": total_bytes,
        "scannedDirs": list(scanned_dirs),
        "truncated": bool(truncated),
    }
    err = _str_or_none(raw.get("error"))
    if err:
        out["_error"] = err[:300]
    return out


# ---------------------------------------------------------------------------
# PowerShell runner
# ---------------------------------------------------------------------------

def _decode(b):
    if not b:
        return ""
    for enc in ("utf-8", "mbcs", "cp1252"):
        try:
            return b.decode(enc).lstrip("\ufeff")
        except (UnicodeDecodeError, LookupError):
            continue
    return b.decode("utf-8", errors="replace").lstrip("\ufeff")


def _run_ps():
    r = subprocess.run(
        ["powershell.exe", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass",
         "-Command", PS_SNIPPET],
        capture_output=True,
        timeout=PS_TIMEOUT_SEC,
        creationflags=0x08000000,  # CREATE_NO_WINDOW
    )
    stdout = _decode(r.stdout).strip()
    if not stdout:
        raise RuntimeError(f"no output (exit {r.returncode}): {_decode(r.stderr)[:200]}")
    # Keep only the JSON line in case anything else slipped onto stdout.
    start = stdout.find("{")
    if start > 0:
        stdout = stdout[start:]
    return json.loads(stdout)


def _is_host():
    from probes.system import _is_hypervisor_host
    return _is_hypervisor_host()


def collect():
    try:
        if not _is_host():
            return {"isHost": False}
    except Exception:
        return {"isHost": False}

    now = _dt.datetime.now(_dt.timezone.utc)
    try:
        raw = _run_ps()
    except subprocess.TimeoutExpired:
        return {"isHost": True, "collectedAt": iso_utc(now.timestamp()), "vms": [], "avhdx": [],
                "avhdxCount": 0, "avhdxTotalBytes": 0, "scannedDirs": [], "truncated": False,
                "defaultVhdPath": None, "defaultVmPath": None,
                "_error": "Hyper-V PowerShell timed out"}
    except Exception as e:
        return {"isHost": True, "collectedAt": iso_utc(now.timestamp()), "vms": [], "avhdx": [],
                "avhdxCount": 0, "avhdxTotalBytes": 0, "scannedDirs": [], "truncated": False,
                "defaultVhdPath": None, "defaultVmPath": None,
                "_error": f"hyperv probe failed: {e}"[:300]}

    try:
        roots = scan_roots(raw)
        try:
            scan = scan_avhdx(roots)
        except Exception as e:
            scan = ([], [], True)
            raw = dict(raw)
            raw["error"] = (raw.get("error") or "") + f" avhdx scan failed: {e}"
        return assemble(raw, scan, now, stat_fn=stat_path)
    except Exception as e:
        return {"isHost": True, "collectedAt": iso_utc(now.timestamp()), "vms": [], "avhdx": [],
                "avhdxCount": 0, "avhdxTotalBytes": 0, "scannedDirs": [], "truncated": False,
                "defaultVhdPath": None, "defaultVmPath": None,
                "_error": f"hyperv probe failed: {e}"[:300]}
