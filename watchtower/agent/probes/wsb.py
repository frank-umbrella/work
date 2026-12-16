"""
probes/wsb.py — Windows Server Backup status.

`Get-WBSummary` from the WindowsServerBackup PowerShell module.
Returns last/next backup times, number of backup versions, and the
last backup result code. Skipped on client SKUs (Win10/11) and on
servers where the WindowsServerBackup feature isn't installed.

Last backup result is reported as an HRESULT (0 = success). We map
the common ones to a human-readable status for the dashboard.

Get-WBSummary is fast (<1s on a small WSB target, ~5s on big retention),
so the timeout here is short.
"""

import datetime as _dt
import json
import os
import re
import subprocess


# Folder where Windows Server Backup writes its per-job text logs
# (Backup-<date>.log and Backup_Error-<date>.log). Read-only access.
WSB_LOG_DIR = r"C:\Windows\Logs\WindowsServerBackup"
LAST_JOB_ISSUES_CAP = 50
_LOG_READ_CAP_BYTES = 2 * 1024 * 1024
_LOG_FILES_PER_JOB = 3
# A job's error log is written while the job runs, so its modified time
# is at or after the job's start. Allow a little clock slack.
_LOG_START_SLACK_SEC = 300


# Known VSS / Windows Server Backup result codes in plain English.
# Sources: Microsoft Learn "Writer Errors and Vetoes" and
# IVssBackupComponents::GetWriterStatus for the VSS_E_WRITERERROR_*
# meanings; the hex values are from vss.h / vswriter.h. 80780175 is a
# Windows Server Backup code whose text is taken from WSB's own log.
WSB_CODE_TEXT = {
    "80780175": "Component was skipped from the shadow copy, so it is not in this backup",
    "800423F0": "Inconsistent shadow copy: the snapshot is missing volumes the writer needs",
    "800423F1": "Writer ran out of memory or other resources",
    "800423F2": "Writer timed out between freeze and thaw",
    "800423F3": "Transient writer error; a retry may succeed",
    "800423F4": "Non-retryable writer error (for Hyper-V: could not create the backup checkpoint)",
    "80042336": "Partial writer failure: some components failed",
    "80042409": "Writer status not available (too many backup sessions)",
    "80004005": "Unspecified failure (E_FAIL)",
}


def normalize_hresult(code):
    """'0x800423f4', '800423F4', -2147212300 -> '800423F4'. None when blank."""
    if code is None:
        return None
    if isinstance(code, int):
        return format(code & 0xFFFFFFFF, "08X")
    s = str(code).strip()
    if not s:
        return None
    if s.lower().startswith("0x"):
        s = s[2:]
    if re.fullmatch(r"-?\d+", s) and not re.fullmatch(r"[0-9]{8}", s):
        try:
            return format(int(s) & 0xFFFFFFFF, "08X")
        except ValueError:
            return s.upper()
    return s.upper()


def describe_wsb_code(code):
    """Plain-English meaning of a VSS / WSB result code, None if unknown."""
    key = normalize_hresult(code)
    if not key:
        return None
    return WSB_CODE_TEXT.get(key)


# ---------------------------------------------------------------------------
# WSB error-log parser (pure; tests/test_wsb_log.py)
# ---------------------------------------------------------------------------
#
# Backup_Error-*.log holds two kinds of blocks we care about:
#
#   Application / component errors:
#       Writer Id: {66841CD4-6DED-4F4B-8F17-FD23F8DDC3DE}
#          Component: 5F3B...
#          Caption     : Online\SQL01
#          Logical Path:
#          Error           : 80780175
#          Error Message   : Component was skipped from volume shadow copy.
#
#          Detailed Error  : 800423F3
#          Detailed Error Message : The writer experienced a transient error.  If the backup process is retried,
#       the error may not reoccur.
#
#   Writer failures:
#       Writer Name: Microsoft Hyper-V VSS Writer
#          Failure Result: 80042336
#          Application Result: 80004005
#          Component: 5F3B...
#          Component Result: 800423F4
#          Component Message: Could not create backup checkpoint for virtual machine 'SQL01': ...
#
#   and per-file errors:
#       Error in backup of E:\data\x.pst during read: Error [0x80070020] The process cannot ...
#
# Indentation and the padding before ':' vary, messages can wrap onto
# the next line, and the file is usually UTF-16. The parser keys on the
# label text only.

_KNOWN_KEYS = {
    "writer id", "instance id", "writer name", "writer state",
    "failure result", "application result", "application message",
    "component", "caption", "logical path",
    "error", "error message", "detailed error", "detailed error message",
    "component result", "component message", "file spec",
}
_MESSAGE_KEYS = {"error message", "detailed error message", "component message", "application message"}
_KEY_LINE = re.compile(r"^\s*([A-Za-z][A-Za-z ]*?)\s*:\s?(.*)$")
_FILE_ERR = re.compile(
    r"^\s*Error in backup of (.+?) during ([A-Za-z ]+?)\s*:\s*Error \[(?:0x)?([0-9A-Fa-f]{8})\]\s*(.*)$"
)
_HEX = re.compile(r"(?:0x)?([0-9A-Fa-f]{8})")
_VM_IN_MSG = re.compile(r"virtual machine\s+['\"]([^'\"]+)['\"]", re.I)
_CAPTION_PREFIX = re.compile(
    r"^(online|offline|backup using saved state|backup using child partition snapshot)\\", re.I
)


def _hex_or_none(v):
    m = _HEX.search(v or "")
    if not m:
        return None
    code = m.group(1).upper()
    return None if code == "00000000" else code


def _component_label(block, writer):
    for msg in (block.get("componentMessage"), block.get("errorMessage")):
        m = _VM_IN_MSG.search(msg or "")
        if m:
            return m.group(1).strip()
    cap = (block.get("caption") or "").strip()
    if cap:
        return _CAPTION_PREFIX.sub("", cap).strip() or cap
    return (block.get("component") or "").strip() or (writer.get("name") or None)


def parse_wsb_error_log(text, log_file=None, at=None):
    """
    Text of one Backup_Error log -> list of issue dicts:
      { component, error, errorMessage, detailedError, detailedMessage,
        logFile, at, writer, applicationResult }
    Unknown or empty input returns []. Never raises.
    """
    issues = []
    if not text:
        return issues
    writer = {}
    block = {}
    last_msg_key = None
    writer_emitted = [False]

    def emit_block():
        code = _hex_or_none(block.get("error")) or _hex_or_none(block.get("componentResult"))
        if not code:
            return
        from_component_result = not _hex_or_none(block.get("error"))
        detailed = _hex_or_none(block.get("detailedError"))
        if not detailed and from_component_result:
            detailed = _hex_or_none(writer.get("failureResult"))
        msg = block.get("errorMessage") if not from_component_result else block.get("componentMessage")
        issues.append({
            "component": _component_label(block, writer),
            "error": code,
            "errorMessage": (msg or describe_wsb_code(code) or "").strip() or None,
            "detailedError": detailed,
            "detailedMessage": ((block.get("detailedMessage") or "").strip()
                                or describe_wsb_code(detailed)) if detailed else None,
            "logFile": log_file,
            "at": at,
            "writer": writer.get("name"),
            "applicationResult": _hex_or_none(writer.get("applicationResult")),
        })
        writer_emitted[0] = True

    def flush_block():
        nonlocal block
        if block:
            emit_block()
        block = {}

    def flush_writer():
        nonlocal writer
        flush_block()
        fr = _hex_or_none(writer.get("failureResult"))
        if fr and not writer_emitted[0]:
            issues.append({
                "component": writer.get("name"),
                "error": fr,
                "errorMessage": (writer.get("applicationMessage") or "").strip()
                                if (writer.get("applicationMessage") or "").strip() not in ("", "(null)")
                                else describe_wsb_code(fr),
                "detailedError": _hex_or_none(writer.get("applicationResult")),
                "detailedMessage": describe_wsb_code(writer.get("applicationResult")),
                "logFile": log_file,
                "at": at,
                "writer": writer.get("name"),
                "applicationResult": _hex_or_none(writer.get("applicationResult")),
            })
        writer = {}
        writer_emitted[0] = False

    msg_field = {
        "error message": "errorMessage",
        "detailed error message": "detailedMessage",
        "component message": "componentMessage",
    }

    for raw_line in str(text).replace("\r\n", "\n").replace("\r", "\n").split("\n"):
        line = raw_line.rstrip()
        if not line.strip():
            last_msg_key = None
            continue
        fm = _FILE_ERR.match(line)
        if fm:
            last_msg_key = None
            flush_writer()
            issues.append({
                "component": fm.group(1).strip(),
                "error": fm.group(3).upper(),
                "errorMessage": (fm.group(4).strip() or describe_wsb_code(fm.group(3))
                                 or f"Error during {fm.group(2).strip()}"),
                "detailedError": None,
                "detailedMessage": None,
                "logFile": log_file,
                "at": at,
                "writer": None,
                "applicationResult": None,
            })
            continue
        if line.strip().lower() in ("application backup", "writer failures"):
            flush_writer()
            last_msg_key = None
            continue
        km = _KEY_LINE.match(line)
        key = re.sub(r"\s+", " ", km.group(1)).strip().lower() if km else None
        if key not in _KNOWN_KEYS:
            # Wrapped continuation of the previous message line.
            if last_msg_key:
                if last_msg_key == "application message":
                    writer["applicationMessage"] = (writer.get("applicationMessage", "") + " " + line.strip()).strip()
                else:
                    f = msg_field[last_msg_key]
                    block[f] = (block.get(f, "") + " " + line.strip()).strip()
            continue
        val = km.group(2).strip()
        last_msg_key = key if key in _MESSAGE_KEYS else None

        if key == "writer id":
            flush_writer()
            writer["id"] = val
        elif key == "instance id":
            writer["instanceId"] = val
        elif key == "writer name":
            if writer.get("name") or writer_emitted[0] or block:
                flush_writer()
            writer["name"] = val
        elif key == "writer state":
            writer["state"] = val
        elif key == "failure result":
            writer["failureResult"] = val
        elif key == "application result":
            writer["applicationResult"] = val
        elif key == "application message":
            writer["applicationMessage"] = val
        elif key == "component":
            flush_block()
            block["component"] = val
        elif key == "caption":
            if block.get("caption") or block.get("error"):
                flush_block()
            block["caption"] = val
        elif key == "logical path":
            block["logicalPath"] = val
        elif key == "error":
            if block.get("error"):
                keep = {k: block[k] for k in ("component", "caption") if k in block}
                flush_block()
                block.update(keep)
            block["error"] = val
        elif key == "error message":
            block["errorMessage"] = val
        elif key == "detailed error":
            block["detailedError"] = val
        elif key == "detailed error message":
            block["detailedMessage"] = val
        elif key == "component result":
            if block.get("componentResult"):
                keep = {k: block[k] for k in ("component",) if k in block}
                flush_block()
                block.update(keep)
            block["componentResult"] = val
        elif key == "component message":
            block["componentMessage"] = val
        # file spec: ignored

    flush_writer()

    # Drop exact duplicates (the same component can be listed twice).
    seen = set()
    out = []
    for i in issues:
        k = (i["component"], i["error"], i["detailedError"], i["logFile"])
        if k in seen:
            continue
        seen.add(k)
        out.append(i)
    return out


def decode_log_bytes(b):
    """WSB logs are usually UTF-16 LE with a BOM; accept UTF-8 too."""
    if not b:
        return ""
    if b[:2] in (b"\xff\xfe", b"\xfe\xff"):
        return b.decode("utf-16", errors="replace")
    if b[:3] == b"\xef\xbb\xbf":
        return b[3:].decode("utf-8", errors="replace")
    sample = b[:400]
    if sample and sample.count(b"\x00") > len(sample) // 4:
        return b.decode("utf-16-le", errors="replace")
    try:
        return b.decode("utf-8")
    except UnicodeDecodeError:
        return b.decode("cp1252", errors="replace")


def parse_iso_time(s):
    """ISO-8601 (any fractional digits, Z or offset) -> epoch seconds or None.
    Strings without an offset are read as local time."""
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
    try:
        if tz is None:
            return _dt.datetime(int(y), int(mo), int(d), int(h), int(mi), int(se), micro).timestamp()
        if tz == "Z":
            tzinfo = _dt.timezone.utc
        else:
            sign = 1 if tz[0] == "+" else -1
            tzinfo = _dt.timezone(sign * _dt.timedelta(hours=int(tz[1:3]), minutes=int(tz[-2:])))
        return _dt.datetime(int(y), int(mo), int(d), int(h), int(mi), int(se), micro, tzinfo).timestamp()
    except (ValueError, OverflowError, OSError):
        return None


def select_last_job_logs(entries, job_start_ts):
    """
    entries: [(file_name, modified_epoch)] from the WSB log folder.
    Returns the Backup_Error logs that belong to the job that started at
    job_start_ts (modified at or after its start), newest first, max 3.
    """
    if job_start_ts is None:
        return []
    picked = [
        (name, mt) for name, mt in entries
        if name.lower().startswith("backup_error") and name.lower().endswith(".log")
        and mt is not None and mt >= job_start_ts - _LOG_START_SLACK_SEC
    ]
    picked.sort(key=lambda x: x[1], reverse=True)
    return [name for name, _ in picked[:_LOG_FILES_PER_JOB]]


_WARN_TEXT = re.compile(r"warning|inconsistent|skipped", re.I)


def compute_last_job_warnings(last_result, issues, *texts):
    """True when the last job succeeded but WSB still reported problems:
    component errors in its error log, or a summary / job description
    that mentions warnings, inconsistent or skipped components."""
    if last_result != "Success":
        return False
    if issues:
        return True
    return any(_WARN_TEXT.search(t or "") for t in texts)


def _iso_utc(ts):
    try:
        return _dt.datetime.fromtimestamp(float(ts), _dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    except (TypeError, ValueError, OverflowError, OSError):
        return None


def read_last_job_issues(job_start_iso, log_dir=WSB_LOG_DIR):
    """Read and parse the error log(s) of the last job. Read-only."""
    start_ts = parse_iso_time(job_start_iso)
    if start_ts is None or not os.path.isdir(log_dir):
        return []
    entries = []
    with os.scandir(log_dir) as it:
        for e in it:
            try:
                if e.is_file():
                    entries.append((e.name, e.stat().st_mtime))
            except OSError:
                continue
    mtimes = dict(entries)
    issues = []
    for name in select_last_job_logs(entries, start_ts):
        path = os.path.join(log_dir, name)
        try:
            with open(path, "rb") as fh:
                b = fh.read(_LOG_READ_CAP_BYTES)
        except OSError:
            continue
        issues.extend(parse_wsb_error_log(decode_log_bytes(b), log_file=path, at=_iso_utc(mtimes.get(name))))
        if len(issues) >= LAST_JOB_ISSUES_CAP:
            break
    for i in issues:
        for k in ("errorMessage", "detailedMessage", "component"):
            if isinstance(i.get(k), str) and len(i[k]) > 500:
                i[k] = i[k][:500]
    return issues[:LAST_JOB_ISSUES_CAP]


# HRESULT-ish mapping for common WSB outcomes. There's no canonical
# table; these come from MSFT docs + empirical observation across
# the field. Anything not in this list shows as "code: <int>".
WSB_RESULT_MAP = {
    0: "Success",
    -2147023436: "Cancelled by user",
    -2147024894: "Path not found (volume gone?)",
    -2147467259: "Generic failure (E_FAIL)",
}


# PowerShell snippet — runs Get-WBSummary + Get-WBJob -Previous 10,
# falls back to $null if the module isn't available, then JSON-emits a
# flat object. Get-WBJob is wrapped in its own try so a host that has
# WSB installed but hasn't run any jobs yet still gets a summary back
# without the recentJobs section.
PS_SNIPPET = r"""
$ErrorActionPreference = 'Stop'
# Suppress all non-output streams so warnings / verbose / progress
# from cmdlets in this snippet don't get captured by Python's stdout.
# v0.14.18 fix: previously a "Reading PSGetModuleVersionHashtable from
# remote MEC..." progress write would pollute stdout BEFORE ConvertTo-Json
# ran, breaking the agent's json.loads() with the famous
# "Expecting value: line 1 column 1 (char 0)" error.
$WarningPreference = 'SilentlyContinue'
$VerbosePreference = 'SilentlyContinue'
$InformationPreference = 'SilentlyContinue'
$ProgressPreference = 'SilentlyContinue'

# Helper -- always available, even if Import-Module below fails. Some
# scripts had _DateOrNull defined INSIDE the try block, so when the
# outer catch ran with an Import-Module failure, _DateOrNull was not
# in scope and the catch block itself blew up with a "function not
# found" error -- emitting a stderr line to stdout instead of the
# expected fallback JSON. Define it up front so it's always reachable.
$minDate = [datetime]::MinValue
function _DateOrNull($d) {
    if ($d -and $d -ne $minDate) { return $d.ToString('o') } else { return $null }
}

try {
    Import-Module WindowsServerBackup -ErrorAction Stop
    $s = Get-WBSummary

    # Get-WBSummary returns [datetime]::MinValue (0001-01-01T00:00:00) for
    # date fields on hosts with no backup history yet -- not $null. The
    # _DateOrNull function (defined ABOVE the try block in v0.14.18+)
    # filters those out so the dashboard's no-policy empty-state branch
    # fires correctly (it gates on the field being null/falsy).

    $jobs = @()
    try {
        $rawJobs = Get-WBJob -Previous 10 -ErrorAction Stop
        $jobs = @($rawJobs | ForEach-Object {
            [PSCustomObject]@{
                startTime = _DateOrNull $_.StartTime
                endTime   = _DateOrNull $_.EndTime
                jobType   = "$($_.JobType)"
                jobState  = "$($_.JobState)"
                hresult   = $_.HResult
                errorDescription = $_.ErrorDescription
            }
        })
    } catch {
        # No jobs ever run, or Get-WBJob throws on this host — leave $jobs empty.
        $jobs = @()
    }

    # Pull the full WBPolicy once so we can extract targets + sources +
    # schedule + VSS options without re-calling Get-WBPolicy three times.
    # Hosts with no policy yet have $null here, which we coerce to empty
    # arrays / nulls below so the JSON shape stays consistent.
    $policy = $null
    try { $policy = Get-WBPolicy -ErrorAction Stop } catch { $policy = $null }

    # Backup targets — where the backup is being written. BackupTargets is
    # an array of WBBackupTarget objects; each has Label + TargetType +
    # one of (Path / Volume / UncPath) depending on type.
    #
    # PER-TARGET FORMAT DATE (v0.14.160+): read the NTFS volume root's
    # CreationTime via Get-Item. This is the moment the disk was last
    # formatted (NTFS creates $Volume's root directory during format and
    # never modifies it after), which proxies for "when did this physical
    # disk go into rotation for backups."
    #
    # PER-TARGET CAPACITY + FREE (v0.14.161+): read each target volume's
    # Capacity and FreeSpace from Win32_Volume. Read-only CIM query.
    # Pre-fetched outside the ForEach so we hit WMI once, not once-per-
    # target. UNC paths and offline disks emit null with no error.
    #
    # STRICTLY READ-ONLY. Get-Item is the PowerShell equivalent of stat();
    # Get-CimInstance is a pure WMI read. -Force on Get-Item suppresses
    # the system-attribute prompt on volume roots, it does NOT grant
    # write permission. We never call Format-Volume, format.com,
    # Initialize-Disk, Clear-Disk, or any other write cmdlet anywhere
    # in this probe.

    # Pre-fetch every mounted volume once so per-target lookups don't
    # each spawn their own CIM query. Falls back to $null on any error
    # (very old Server SKUs missing the Volume class, WMI repository
    # corruption, etc); the per-target loop just skips the size lookup
    # in that case.
    $allVolumes = $null
    try { $allVolumes = @(Get-CimInstance -ClassName Win32_Volume -ErrorAction Stop) } catch {}

    $targets = @()
    if ($policy -and $policy.BackupTargets) {
        $targets = @($policy.BackupTargets | ForEach-Object {
            $path = $null
            try { if ($_.Path)    { $path = "$($_.Path)" } } catch {}
            try { if (-not $path -and $_.UncPath) { $path = "$($_.UncPath)" } } catch {}
            try { if (-not $path -and $_.Source)  { $path = "$($_.Source)"  } } catch {}

            # Per-target NTFS volume format date. Read-only Get-Item on
            # the volume root. Skip UNC paths (\\server\share) -- those
            # match '^\\\\[^?]' (two backslashes followed by a non-?
            # character) and aren't physical disks. Volume GUID paths
            # like '\\?\Volume{guid}\' (common when WSB takes a disk
            # exclusively and Windows drops the drive letter) DO match
            # the negated pattern and get the lookup.
            $formatDate = $null
            try {
                if ($path -and $path -notmatch '^\\\\[^?]' -and (Test-Path $path)) {
                    $rootItem = Get-Item $path -Force -ErrorAction Stop
                    $formatDate = _DateOrNull $rootItem.CreationTime
                }
            } catch {
                # Quiet -- a missing / offline / inaccessible target
                # shouldn't fail the whole probe. formatDate stays $null.
            }

            # Per-target capacity + free space via Win32_Volume lookup.
            # Win32_Volume.DeviceID exposes the canonical path -- for a
            # drive-letter mount it's "E:\", for a no-letter volume it's
            # "\\?\Volume{guid}\". Both match exactly against the path
            # WSB stored in the policy. UNC paths can't be matched so
            # they fall through to $null. JSON-safe ints (uint64
            # capacities up to ~9 PB stay within JS Number range).
            $sizeBytes = $null
            $freeBytes = $null
            try {
                if ($path -and $allVolumes -and $path -notmatch '^\\\\[^?]') {
                    $vol = $allVolumes | Where-Object {
                        $_.DeviceID -eq $path -or $_.Name -eq $path
                    } | Select-Object -First 1
                    if ($vol) {
                        if ($vol.Capacity)  { $sizeBytes = [int64]$vol.Capacity }
                        if ($vol.FreeSpace) { $freeBytes = [int64]$vol.FreeSpace }
                    }
                }
            } catch {
                # Quiet -- offline / inaccessible target. Stays $null.
            }

            [PSCustomObject]@{
                label      = "$($_.Label)"
                type       = "$($_.TargetType)"
                path       = $path
                formatDate = $formatDate
                sizeBytes  = $sizeBytes
                freeBytes  = $freeBytes
            }
        })
    }

    # Backup sources — what gets backed up. The policy carries up to four
    # source collections; admins typically pick exactly one model:
    #   VolumesToBackup       — full-volume backups (most common)
    #   FilesSpecsToBackup    — selective file/folder includes
    #   BareMetalRecovery     — bare-metal recovery (system + boot volume + system state)
    #   SystemState           — system state backup (registry, AD, etc)
    # We flatten all four into one array tagged with category so the
    # dashboard can render them grouped or flat.
    $sources = @()
    if ($policy) {
        try {
            foreach ($v in @($policy.VolumesToBackup)) {
                if ($v) {
                    $sources += [PSCustomObject]@{
                        category = "volume"
                        label    = "$($v.MountPath)"
                        detail   = "$($v.FileSystem) $([math]::Round($v.TotalSpace / 1GB, 1))GB"
                    }
                }
            }
        } catch {}
        try {
            foreach ($f in @($policy.FilesSpecsToBackup)) {
                if ($f) {
                    $sources += [PSCustomObject]@{
                        category = "files"
                        label    = "$($f.FileSpec)"
                        detail   = if ($f.IsInclusion) { "include" } else { "exclude" }
                    }
                }
            }
        } catch {}
        if ($policy.BareMetalRecovery) {
            $sources += [PSCustomObject]@{ category = "bare-metal"; label = "Bare metal recovery"; detail = "enabled" }
        }
        if ($policy.SystemState) {
            $sources += [PSCustomObject]@{ category = "system-state"; label = "System state"; detail = "enabled" }
        }
    }

    # Schedule — array of DateTime objects (one per scheduled run per day).
    # Get-WBPolicy returns them as DateTime with the date floor at 1601-01-01,
    # so only the time portion matters. Format as HH:mm strings for display.
    $schedule = @()
    if ($policy -and $policy.Schedule) {
        try {
            $schedule = @($policy.Schedule | ForEach-Object {
                if ($_) { $_.ToString("HH:mm") }
            })
        } catch { $schedule = @() }
    }

    # VSS backup mode + housekeeping flags.
    #   VssBackupOptions: VssCopyBackup (default — doesn't clear app logs)
    #                     vs VssFullBackup (clears app logs, marks files as backed up)
    #   AllowDeleteOldBackups: when target fills, can WSB prune old versions
    #   OverwriteOldFormatVhd: deal with legacy VHD formats from older OSes
    $vssMode = $null
    $allowDeleteOld = $null
    $overwriteOld = $null
    if ($policy) {
        try { $vssMode        = "$($policy.VssBackupOptions)" } catch {}
        try { $allowDeleteOld = [bool]$policy.AllowDeleteOldBackups } catch {}
        try { $overwriteOld   = [bool]$policy.OverwriteOldFormatVhd } catch {}
    }

    # Human-readable frequency description from the schedule array.
    # WSB's standard schedule is daily-at-time(s); compute a label.
    $frequency = $null
    if ($schedule.Count -gt 0) {
        $sortedTimes = @($schedule | Sort-Object)
        if ($sortedTimes.Count -eq 1) {
            $frequency = "Daily at $($sortedTimes[0])"
        } else {
            $frequency = "Daily, $($sortedTimes.Count) times ($($sortedTimes -join ', '))"
        }
    } elseif ($policy) {
        $frequency = "Policy exists, no times scheduled"
    }

    # ALL backup versions, not just LastBackup/LastSuccess. Get-WBBackupSet
    # returns one entry per completed backup with VersionId + BackupTime +
    # BackupTarget. We summarize the full set (totalBackups), then group
    # by target to show "N backups on Drive E:" / "N backups on \\server\share".
    # Each backup set also carries its own VssBackupOption so admins can
    # see if a specific run was VssCopy vs VssFull (handy when policy
    # changed mid-history).
    $totalBackups = 0
    $backupsByTarget = @()
    $perBackupVss = @()
    try {
        $sets = @(Get-WBBackupSet -ErrorAction Stop)
        $totalBackups = $sets.Count
        if ($sets.Count -gt 0) {
            # Group by BackupTarget label so the dashboard shows
            # backups-per-disk for multi-target WSB policies.
            $grouped = $sets | Group-Object -Property @{
                Expression = {
                    $t = $_.BackupTarget
                    if ($t -and $t.Label) { "$($t.Label)" }
                    elseif ($t -and $t.Path) { "$($t.Path)" }
                    elseif ($t -and $t.UncPath) { "$($t.UncPath)" }
                    else { "(unknown target)" }
                }
            }
            $backupsByTarget = @($grouped | ForEach-Object {
                $first = $_.Group | Sort-Object BackupTime | Select-Object -First 1
                $last  = $_.Group | Sort-Object BackupTime -Descending | Select-Object -First 1
                [PSCustomObject]@{
                    target          = "$($_.Name)"
                    count           = $_.Count
                    oldestBackup    = _DateOrNull $first.BackupTime
                    newestBackup    = _DateOrNull $last.BackupTime
                }
            })
            # Per-backup VSS settings -- capped at the 20 most recent
            # so the payload stays small even on hosts with 90+ days
            # of daily backups retained.
            $perBackupVss = @($sets | Sort-Object BackupTime -Descending |
                Select-Object -First 20 | ForEach-Object {
                    $tgt = $_.BackupTarget
                    $tgtLabel = $null
                    if ($tgt) {
                        if ($tgt.Label)   { $tgtLabel = "$($tgt.Label)" }
                        elseif ($tgt.Path) { $tgtLabel = "$($tgt.Path)" }
                        elseif ($tgt.UncPath) { $tgtLabel = "$($tgt.UncPath)" }
                    }
                    $vss = $null
                    try { $vss = "$($_.VssBackupOption)" } catch {}
                    [PSCustomObject]@{
                        backupTime = _DateOrNull $_.BackupTime
                        target     = $tgtLabel
                        vssOption  = $vss
                    }
                })
        }
    } catch {
        # Get-WBBackupSet can throw if no backups have ever completed.
        # That's not an error; leave counts at 0 and skip the arrays.
    }

    $out = [PSCustomObject]@{
        installed              = $true
        lastBackupTime         = _DateOrNull $s.LastBackupTime
        lastBackupResultHR     = $s.LastBackupResultHR
        lastSuccessfulBackup   = _DateOrNull $s.LastSuccessfulBackupTime
        nextBackupTime         = _DateOrNull $s.NextBackupTime
        numberOfVersions       = $s.NumberOfVersions
        currentOperationStatus = "$($s.CurrentOperationStatus)"
        detailedMessage        = $s.DetailedMessage
        recentJobs             = $jobs
        targets                = $targets
        sources                = $sources
        schedule               = $schedule
        frequency              = $frequency
        vssMode                = $vssMode
        allowDeleteOldBackups  = $allowDeleteOld
        overwriteOldFormatVhd  = $overwriteOld
        hasPolicy              = ($policy -ne $null)
        totalBackups           = $totalBackups
        backupsByTarget        = $backupsByTarget
        perBackupVss           = $perBackupVss
    }
    # Depth=4 covers our recentJobs array of objects. ConvertTo-Json defaults
    # to depth=2 which would silently truncate the array into "Length=10".
    $out | ConvertTo-Json -Compress -Depth 4
} catch {
    # Module not installed, or no backup policy set, or any other
    # outer-try failure. Emit a tiny marker the Python side routes
    # to None. Wrapped in its own try so a catch-block failure
    # (very rare, but seen when $_.Exception.Message itself throws)
    # still produces stdout that parses as JSON, instead of an
    # empty stdout that breaks json.loads with "Expecting value:
    # line 1 column 1 (char 0)".
    try {
        $errMsg = "$($_.Exception.Message)"
    } catch {
        $errMsg = 'unknown error'
    }
    Write-Output (@{ installed = $false; reason = $errMsg } | ConvertTo-Json -Compress)
}
"""


def _is_server_sku():
    """
    Skip the probe on client SKUs to save 200ms of PowerShell spin-up.
    Win32_OperatingSystem.ProductType: 1 = workstation, 2 = DC, 3 = server.
    """
    try:
        import wmi
        os_info = wmi.WMI().Win32_OperatingSystem()[0]
        return int(os_info.ProductType or 0) in (2, 3)
    except Exception:
        # If we can't tell, run the probe anyway — Get-WBSummary will
        # cheap-fail on a client SKU with "module not installed".
        return True


def collect():
    try:
        if not _is_server_sku():
            return None

        result = subprocess.run(
            [
                "powershell.exe",
                "-NoProfile",
                "-NonInteractive",
                "-ExecutionPolicy", "Bypass",
                "-Command", PS_SNIPPET,
            ],
            capture_output=True,
            text=True,
            # 45s -- Get-WBBackupSet on hosts with 90+ days of daily
            # retention can take ~15s alone, plus Get-WBSummary +
            # Get-WBJob + Get-WBPolicy. Still well under the 60s
            # per-probe wall-clock cap in collector.py.
            timeout=45,
            creationflags=0x08000000,
        )
        if result.returncode != 0:
            return {"_error": f"Get-WBSummary failed: {result.stderr[:200]}"}
        stdout = result.stdout.strip()
        if not stdout:
            return None
        data = json.loads(stdout)

        if not data.get("installed"):
            # Module missing or no policy — don't emit a section, the
            # admin can see the absence on the dashboard.
            return None

        hr = data.get("lastBackupResultHR")
        last_result = None
        if hr is not None:
            try:
                hr_int = int(hr)
                last_result = WSB_RESULT_MAP.get(hr_int, f"code: {hr_int}")
            except (TypeError, ValueError):
                last_result = str(hr)

        # Normalize each recent job's HRESULT to text the same way we
        # do for the summary. Empty array if WSB has no run history yet.
        raw_jobs = data.get("recentJobs") or []
        recent_jobs = []
        for j in raw_jobs:
            j_hr = j.get("hresult")
            j_result = None
            if j_hr is not None:
                try:
                    j_hr_int = int(j_hr)
                    j_result = WSB_RESULT_MAP.get(j_hr_int, f"code: {j_hr_int}")
                except (TypeError, ValueError):
                    j_result = str(j_hr)
            recent_jobs.append({
                "startTime": j.get("startTime"),
                "endTime": j.get("endTime"),
                "jobType": j.get("jobType"),
                "jobState": j.get("jobState"),
                "result": j_result,
                "errorDescription": j.get("errorDescription"),
            })

        # Per-component problems of the last job (agent 0.14.58+), read
        # from WSB's own Backup_Error log. Never allowed to affect the
        # fields above.
        newest_job = None
        for j in recent_jobs:
            if j.get("startTime") and (newest_job is None
                                        or (parse_iso_time(j["startTime"]) or 0)
                                        > (parse_iso_time(newest_job["startTime"]) or 0)):
                newest_job = j
        # Start of the last job: Get-WBSummary's lastBackupTime, or the
        # newest Get-WBJob start when that is earlier (same job, in case
        # lastBackupTime is the end time).
        job_start = data.get("lastBackupTime")
        lb_ts = parse_iso_time(job_start)
        nj_ts = parse_iso_time((newest_job or {}).get("startTime"))
        if lb_ts is not None and nj_ts is not None and lb_ts - 86400 < nj_ts < lb_ts:
            job_start = newest_job["startTime"]
        last_job_issues = []
        last_job_issues_error = None
        try:
            last_job_issues = read_last_job_issues(job_start)
        except Exception as e:
            last_job_issues_error = f"WSB log read failed: {e}"[:200]
        last_job_warnings = compute_last_job_warnings(
            last_result,
            last_job_issues,
            data.get("detailedMessage"),
            (newest_job or {}).get("errorDescription"),
        )

        out = {
            "installed": True,
            "lastBackupTime": data.get("lastBackupTime"),
            "lastBackupResult": last_result,
            "lastSuccessfulBackup": data.get("lastSuccessfulBackup"),
            "nextBackupTime": data.get("nextBackupTime"),
            "numberOfVersions": data.get("numberOfVersions"),
            "currentOperation": data.get("currentOperationStatus"),
            "detail": data.get("detailedMessage"),
            "recentJobs": recent_jobs,
            "targets": data.get("targets") or [],
            # Policy details (v0.12.3+). Empty / null when WSB is installed
            # but no scheduled backup policy has been configured yet.
            "sources": data.get("sources") or [],
            "schedule": data.get("schedule") or [],
            "frequency": data.get("frequency"),
            "vssMode": data.get("vssMode"),
            "allowDeleteOldBackups": data.get("allowDeleteOldBackups"),
            "overwriteOldFormatVhd": data.get("overwriteOldFormatVhd"),
            "hasPolicy": data.get("hasPolicy", False),
            # Full backup-set inventory (v0.14.10+). Get-WBBackupSet
            # returns every retained backup version with its target and
            # VssBackupOption. totalBackups is the headline count for
            # the dashboard; backupsByTarget groups counts per
            # destination disk/share; perBackupVss surfaces per-run
            # VSS mode (capped at the 20 most recent to keep payload
            # small on hosts with deep retention).
            "totalBackups": data.get("totalBackups", 0),
            "backupsByTarget": data.get("backupsByTarget") or [],
            "perBackupVss": data.get("perBackupVss") or [],
            # Last job's per-component errors (from Backup_Error-*.log)
            # and "succeeded but with skipped / inconsistent components".
            "lastJobIssues": last_job_issues,
            "lastJobWarnings": last_job_warnings,
        }
        if last_job_issues_error:
            out["lastJobIssuesError"] = last_job_issues_error
        return out

    except subprocess.TimeoutExpired:
        return {"_error": "Get-WBSummary timed out"}
    except Exception as e:
        return {"_error": f"wsb probe failed: {e}"}
