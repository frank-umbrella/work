"""
probes/software.py — installed software inventory.

Walks the four Uninstall keys (32/64-bit × HKLM/HKCU). This is the same
source that Add/Remove Programs and `Get-Package -ProviderName Programs`
both use. Matches what Belarc Advisor shows in its "Software Versions"
section closely enough for our purposes.

Filters out the noisy stuff (Windows component updates, language packs,
Visual C++ runtimes — none of which we care about for fleet inventory)
to keep the report payload small.

Agent 0.14.59 adds, read only:
  - installed[].modifiedAt: the last-write time of the product's
    Uninstall key (ISO-8601 UTC). Installers rewrite that key when they
    upgrade a product, so it is the best "last updated" signal Windows
    keeps. installed[].installLocation when the key has one.
  - dental: dental programs found three ways. (a) the Uninstall list
    matched against DENTAL_CATALOG; (b) a fixed list of program files
    (file version and modified time, no folder walks, no drive scans);
    (c) a fixed list of Windows service names (registry only). The whole
    dental pass has a time budget of DENTAL_BUDGET_SEC.

DENTAL_CATALOG is mirrored in watchtower/index.html (the block between
DENTAL_CATALOG_JSON_START and DENTAL_CATALOG_JSON_END). The two must stay
identical: tests/test_dental.py fails when they drift. Patterns are
JavaScript-compatible regular expressions, matched case-insensitively
against the program's display name.
"""

import datetime
import os
import re
import time
import winreg

try:  # pywin32 is in requirements.txt; the probe still works without it
    import win32api  # type: ignore
except Exception:  # pragma: no cover - only on a broken install
    win32api = None


UNINSTALL_KEYS = [
    (winreg.HKEY_LOCAL_MACHINE, r"SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall", "64"),
    (winreg.HKEY_LOCAL_MACHINE, r"SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall", "32"),
    (winreg.HKEY_CURRENT_USER, r"SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall", "user-64"),
]


# Display-name prefixes we suppress because they're noise for fleet inventory.
NOISE_PREFIXES = (
    "Update for",
    "Security Update for",
    "Hotfix for",
    "Microsoft Visual C++ ",         # tons of side-by-side runtime entries
    "Microsoft .NET ",                # similar
    "Windows Software Development Kit",
    "Microsoft Windows Desktop Runtime",
)

# Seconds between 1601-01-01 (FILETIME epoch) and 1970-01-01.
_FILETIME_EPOCH_DIFF = 11644473600

DENTAL_BUDGET_SEC = 3.0


# ---------------------------------------------------------------------------
# Dental catalog
# ---------------------------------------------------------------------------
# One entry per product. Keys:
#   id          stable short id (the dashboard filters and reports on it)
#   product     display name
#   vendor      who makes it today
#   category    Practice management | Imaging | 3D / CBCT | Ortho |
#               Oral surgery | CAD/CAM and scanners |
#               Patient communication and claims | Other
#   platform    "windows" or "mac" (mac = the Windows agent cannot see it)
#   names       display-name regexes; any one matching is a hit
#   publishers  if not empty, the Uninstall entry's Publisher must match
#               one of these too (for names that are common words)
#   exclude     display-name regexes that cancel a hit
#   companionOf only report this product when one of these ids is also
#               found on the same machine (generic engines like SQL Anywhere)
#   files       fixed program-file paths: {pf} Program Files, {pf86}
#               Program Files (x86), {sys} the system drive root
#   services    Windows service key names (HKLM\SYSTEM\...\Services\<name>)
# The first entry that matches wins, so specific products come before the
# general ones from the same vendor (Dentrix Enterprise before Dentrix,
# CS 3D Imaging before CS Imaging).
CATEGORIES = (
    "Practice management", "Imaging", "3D / CBCT", "Ortho", "Oral surgery",
    "CAD/CAM and scanners", "Patient communication and claims", "Other",
)


def _e(id, product, vendor, category, names, publishers=None, exclude=None,
       companionOf=None, files=None, services=None, platform="windows"):
    return {
        "id": id, "product": product, "vendor": vendor, "category": category,
        "platform": platform, "names": list(names), "publishers": list(publishers or []),
        "exclude": list(exclude or []), "companionOf": list(companionOf or []),
        "files": list(files or []), "services": list(services or []),
    }


PM, IMG, D3, ORTHO, OS_, CAD, COMM, OTHER = CATEGORIES

DENTAL_CATALOG = [
    # ---- Henry Schein One ----
    _e("dentrix-enterprise", "Dentrix Enterprise", "Henry Schein One", PM,
       [r"^Dentrix Enterprise\b"]),
    _e("dentrix-ascend", "Dentrix Ascend local components", "Henry Schein One", IMG,
       [r"^Dentrix Ascend\b"]),
    _e("dentrix-image", "Dentrix Imaging", "Henry Schein One", IMG,
       [r"^Dentrix Imag(?:e|ing)\b", r"^Dentrix Image Center\b"]),
    _e("dentrix-eservices", "Dentrix eServices (eSync, eCentral)", "Henry Schein One", COMM,
       [r"^(?:Dentrix\s+)?eSync\b", r"^(?:Dentrix\s+)?eCentral\b", r"^Dentrix eServices\b", r"^Dentrix Communication Manager\b"],
       publishers=[r"Henry Schein", r"Dentrix"]),
    _e("dentrix", "Dentrix", "Henry Schein One", PM,
       [r"^Dentrix\b"],
       files=[r"{pf86}\Dentrix\Dentrix.exe", r"{pf86}\Dentrix\Office Manager.exe", r"{pf}\Dentrix\Dentrix.exe"]),
    _e("easy-dental", "Easy Dental", "Henry Schein One", PM,
       [r"^Easy Dental\b"],
       files=[r"{pf86}\Easy Dental\EasyDental.exe"]),
    _e("ctree-dentrix", "FairCom c-tree database server", "FairCom", OTHER,
       [r"^FairCom\b", r"^c-tree\b"], companionOf=["dentrix", "easy-dental"]),

    # ---- Patterson ----
    _e("patterson-imaging", "Patterson Imaging", "Patterson Dental", IMG,
       [r"^Patterson Imaging\b", r"^Eaglesoft (?:Advanced )?Imaging\b"],
       files=[r"{pf86}\Patterson\Patterson Imaging\PattersonImaging.exe"]),
    _e("eaglesoft", "Eaglesoft", "Patterson Dental", PM,
       [r"^(?:Patterson\s+)?Eagle ?soft\b"],
       files=[r"{sys}EagleSoft\Shared Files\Eaglesoft.exe", r"{sys}EagleSoft\Eaglesoft.exe"]),
    _e("omsvision", "OMSVision", "Patterson Dental", OS_,
       [r"^OMS ?Vision\b"]),
    _e("sql-anywhere", "SAP SQL Anywhere database engine", "SAP (Sybase)", OTHER,
       [r"^(?:SAP\s+|Sybase\s+)?SQL Anywhere\b", r"^Adaptive Server Anywhere\b"],
       companionOf=["eaglesoft", "cs-practiceworks", "cs-softdent"]),

    # ---- Carestream Dental (CS) and legacy Kodak ----
    _e("cs-3d-imaging", "CS 3D Imaging", "Carestream Dental", D3,
       [r"^CS 3D Imaging\b", r"^Carestream (?:Dental )?3D Imaging\b", r"^Kodak (?:Dental )?3D Imaging\b"]),
    _e("cs-oms-imaging", "CS OMS Imaging", "Carestream Dental", OS_,
       [r"^CS OMS Imaging\b", r"^(?:CS\s+)?WinOMS Imaging\b"]),
    _e("cs-scanflow", "CS ScanFlow", "Carestream Dental", CAD,
       [r"^CS ScanFlow\b"]),
    _e("cs-rvg-driver", "Carestream RVG sensor driver", "Carestream Dental", IMG,
       [r"^(?:CS|Carestream|Kodak)\s+RVG\b", r"^RVG (?:\d|Driver|Sensor|Acquisition)", r"^CS (?:Sensor|Acquisition)\b", r"^Carestream (?:Dental )?(?:Sensor|Acquisition|TWAIN)\b"]),
    _e("cs-imaging", "CS Imaging", "Carestream Dental", IMG,
       [r"^CS Imaging\b", r"^Carestream (?:Dental )?Imaging\b"],
       files=[r"{pf86}\Carestream\CS Imaging\CSImaging.exe"]),
    _e("kodak-dental-imaging", "Kodak Dental Imaging (legacy)", "Carestream Dental", IMG,
       [r"^Kodak Dental (?:Imaging|Software)\b", r"^Kodak Dental Systems\b"]),
    _e("cs-orthotrac", "CS OrthoTrac", "Carestream Dental", ORTHO,
       [r"^(?:CS\s+|Carestream\s+)?Ortho ?Trac\b"]),
    _e("cs-softdent", "CS SoftDent", "Carestream Dental", PM,
       [r"^(?:CS\s+|Carestream\s+)?Soft ?Dent\b"]),
    _e("cs-practiceworks", "CS PracticeWorks", "Carestream Dental", PM,
       [r"^(?:CS\s+|Carestream\s+)?Practice ?Works\b"]),
    _e("cs-winoms", "CS WinOMS", "Carestream Dental", OS_,
       [r"^(?:CS\s+|Carestream\s+)?WinOMS\b"]),
    _e("cs-r4", "CS R4", "Carestream Dental", PM,
       [r"^(?:CS|Carestream)\s+R4\b", r"^R4 (?:Practice Management|Clinical)\b"]),

    # ---- Envista: DEXIS, Nobel Biocare DTX Studio, Gendex, KaVo, i-CAT ----
    _e("dtx-studio-clinic", "DTX Studio Clinic", "Envista (DEXIS)", IMG,
       [r"^DTX Studio\s*(?:\(TM\)|\u2122)?\s*Clinic\b"]),
    _e("dtx-studio-implant", "DTX Studio Implant", "Envista (Nobel Biocare)", D3,
       [r"^DTX Studio\s*(?:\(TM\)|\u2122)?\s*Implant\b", r"^NobelClinician\b"]),
    _e("dtx-studio-core", "DTX Studio Core", "Envista (DEXIS)", IMG,
       [r"^DTX Studio\s*(?:\(TM\)|\u2122)?\s*Core\b"]),
    _e("dtx-studio", "DTX Studio (other module)", "Envista (DEXIS)", IMG,
       [r"^DTX Studio\b"]),
    _e("dexis-scanflow", "DEXIS IS ScanFlow", "Envista (DEXIS)", CAD,
       [r"^(?:DEXIS\s+)?IS ScanFlow\b"]),
    _e("dexis-sensor-driver", "DEXIS sensor driver", "Envista (DEXIS)", IMG,
       [r"^DEXIS\b.*\b(?:Driver|Titanium|Platinum|Ti2|IXS|Sensor)\b"]),
    _e("dexis-imaging-suite", "DEXIS Imaging Suite", "Envista (DEXIS)", IMG,
       [r"^DEXIS Imaging Suite\b", r"^DEXIS IS\b"]),
    _e("dexis", "DEXIS 9 / DEXIS 10", "Envista (DEXIS)", IMG,
       [r"^DEXIS\b"],
       files=[r"{sys}DEXIS\Dexis.exe"]),
    _e("gendex-vixwin", "Gendex VixWin", "Envista (Gendex)", IMG,
       [r"^(?:Gendex\s+)?VixWin\b"],
       files=[r"{sys}VixWin\VixWin.exe", r"{sys}VixWinPro\VixWin.exe"]),
    _e("gendex-sensor-driver", "Gendex sensor driver", "Envista (Gendex)", IMG,
       [r"^Gendex\b.*\b(?:GXS|Driver|Sensor)\b"]),
    _e("kavo-3d", "KaVo 3D imaging (OP 3D, 3D eXam)", "Envista (KaVo)", D3,
       [r"^KaVo\b.*\b(?:OP 3D|3D eXam|eXam)\b"]),
    _e("kavo-imaging", "KaVo imaging software", "Envista (KaVo)", IMG,
       [r"^KaVo (?:Integrated Desktop|Imaging|Dental Imaging|Scan eXam|ProXam)\b"]),
    _e("icat-vision", "i-CAT Vision", "Envista (i-CAT)", D3,
       [r"^i-?CAT\s*Vision\b", r"^i-CAT\b"]),

    # ---- Dentsply Sirona ----
    _e("sidexis", "Sidexis", "Dentsply Sirona", IMG,
       [r"^SIDEXIS\b"],
       files=[r"{pf}\Dentsply Sirona\SIDEXIS 4\Sidexis4.exe", r"{pf}\Sirona Dental Systems\SIDEXIS 4\Sidexis4.exe"]),
    _e("schick-sensor-driver", "Schick sensor driver", "Dentsply Sirona", IMG,
       [r"^Schick\b.*\b(?:USB|Driver|Sensor|Interface|Elite)\b", r"^CDR (?:USB|Elite|Intraoral|Remote|Interface)\b"]),
    _e("schick-cdr", "Schick CDR / Schick 33 / Schick AE", "Dentsply Sirona", IMG,
       [r"^Schick (?:33|AE|CDR|Imaging)\b", r"^CDR DICOM\b", r"^CDR Dicom for Windows\b"],
       files=[r"{pf86}\Schick Technologies\CDR DICOM\CDRDicom.exe"]),
    _e("galaxis", "Sirona GALAXIS / GALILEOS", "Dentsply Sirona", D3,
       [r"^GALAXIS\b", r"^GALILEOS\b"]),
    _e("cerec", "CEREC / Primescan Connect", "Dentsply Sirona", CAD,
       [r"^CEREC\b", r"^Primescan Connect\b", r"^Dentsply Sirona Connect\b", r"^Sirona Connect\b", r"^inLab\b"]),

    # ---- Other imaging ----
    _e("planmeca-romexis", "Planmeca Romexis", "Planmeca", IMG,
       [r"^(?:Planmeca\s+)?Romexis\b"]),
    _e("planmeca-didapi", "Planmeca sensor driver (Didapi)", "Planmeca", IMG,
       [r"^Planmeca Didapi\b", r"^Didapi\b"]),
    _e("planmeca-plancad", "Planmeca PlanCAD", "Planmeca", CAD,
       [r"^(?:Planmeca\s+)?PlanCAD\b"]),
    _e("apteryx-xrayvision", "Apteryx XrayVision / XVWeb", "Planet DDS (Apteryx)", IMG,
       [r"^(?:Apteryx\s+)?XrayVision\b", r"^Apteryx\b", r"^XV ?Web\b", r"^XVLite\b"],
       files=[r"{sys}Apteryx\XrayVision\XrayVision.exe"]),
    _e("xdr", "XDR Imaging", "XDR Radiology", IMG,
       [r"^XDR(?: Imaging| Radiology| Dental| Server| Client| Software)?$", r"^XDR (?:Imaging|Radiology|Dental)\b"],
       exclude=[r"Cortex", r"\bAgent\b"]),
    _e("tigerview", "TigerView", "Cyber Medical Imaging", IMG,
       [r"^Tiger ?View\b"]),
    _e("vatech-ez3d", "Vatech Ez3D-i", "Vatech", D3,
       [r"^Ez3D(?:-?i| Plus)\b"]),
    _e("vatech-ezdent", "Vatech EzDent-i", "Vatech", IMG,
       [r"^EzDent(?:-?i)?\b"]),
    _e("vatech-ezsensor", "Vatech EzSensor driver", "Vatech", IMG,
       [r"^EzSensor\b", r"^VATECH\b.*\b(?:Sensor|Driver)\b"]),
    _e("anatomage-invivo", "Anatomage Invivo", "Anatomage", D3,
       [r"^In[Vv]ivo(?:Dental| ?\d)?\b", r"^Anatomage\b"]),
    _e("ondemand3d", "OnDemand3D", "Cybermed", D3,
       [r"^OnDemand3D\b"]),
    _e("acteon-sopro", "Acteon / Sopro Imaging", "Acteon", IMG,
       [r"^Sopro (?:Imaging|Imaging Suite)\b", r"^SOPRO\b", r"^Acteon (?:Imaging|AIS)\b"]),
    _e("air-techniques-scanx", "Air Techniques ScanX", "Air Techniques", IMG,
       [r"^ScanX\b", r"^Air Techniques\b"]),
    _e("durr-vistasoft", "Durr Dental VistaSoft / DBSWIN", "Durr Dental", IMG,
       [r"^VistaSoft\b", r"^DBSWIN\b"]),
    _e("soredex-digora", "Soredex DIGORA / CLINIVIEW", "KaVo Kerr (Soredex)", IMG,
       [r"^DIGORA\b", r"^CLINIVIEW\b"]),
    _e("mipacs", "MiPACS Dental Enterprise Viewer", "Medicor Imaging", IMG,
       [r"^MiPACS\b"]),
    _e("owandy-quickvision", "Owandy QuickVision", "Owandy Radiology", IMG,
       [r"^QuickVision\b", r"^Owandy\b"]),

    # ---- Ortho ----
    _e("dolphin-management", "Dolphin Management", "Patterson (Dolphin)", ORTHO,
       [r"^Dolphin (?:Management|Practice Management)\b"]),
    _e("dolphin-imaging", "Dolphin Imaging", "Patterson (Dolphin)", ORTHO,
       [r"^Dolphin (?:Imaging|3D|Aquarium)\b"],
       files=[r"{sys}Dolphin\Dolphin.exe"]),
    _e("ortho2-edge", "Ortho2 Edge", "Ortho2", ORTHO,
       [r"^Ortho2\b", r"\bOrtho2 Edge\b"]),
    _e("ortho2-viewpoint", "Ortho2 ViewPoint", "Ortho2", ORTHO,
       [r"^View ?Point\b"], publishers=[r"Ortho2"]),

    # ---- Other practice management ----
    _e("open-dental", "Open Dental", "Open Dental Software", PM,
       [r"^Open ?Dental\b"],
       files=[r"{pf86}\Open Dental\OpenDental.exe", r"{pf}\Open Dental\OpenDental.exe"],
       services=["OpenDentalService"]),
    _e("practice-web", "Practice-Web", "Practice-Web", PM,
       [r"^Practice-? ?Web\b"]),
    _e("dentimax", "DentiMax", "DentiMax", PM,
       [r"^DentiMax\b"]),
    _e("abeldent", "ABELDent", "ABELSoft", PM,
       [r"^ABEL ?Dent\b"]),
    _e("cleardent", "ClearDent", "ClearDent", PM,
       [r"^ClearDent\b"]),
    _e("maxident", "Maxident", "Maxident", PM,
       [r"^Maxident\b"]),
    _e("tracker", "Tracker Dental", "Tracker Dental", PM,
       [r"^Tracker (?:Dental|Practice Management)\b", r"^Tracker Dental Management\b"],
       exclude=[r"PDF"]),
    _e("mogo", "MOGO", "MOGO", PM,
       [r"^MOGO\b"]),

    # ---- CAD/CAM and intraoral scanners ----
    _e("3shape", "3Shape (TRIOS, Unite)", "3Shape", CAD,
       [r"^3Shape\b", r"^TRIOS\b"]),
    _e("itero", "iTero", "Align Technology", CAD,
       [r"^iTero\b"]),
    _e("medit-link", "Medit Link", "Medit", CAD,
       [r"^Medit\b"]),
    _e("exocad", "exocad DentalCAD", "exocad (Align)", CAD,
       [r"^exocad\b", r"^DentalCAD\b"]),
    _e("straumann", "Straumann CARES / Virtuo Vivo", "Straumann", CAD,
       [r"^Straumann (?:CARES|Virtuo)\b", r"^Virtuo Vivo\b"]),

    # ---- Patient communication and claims ----
    _e("weave", "Weave", "Weave Communications", COMM,
       [r"^Weave\b"], publishers=[r"Weave"]),
    _e("lighthouse-360", "Lighthouse 360", "Lighthouse 360", COMM,
       [r"^Lighthouse ?360\b", r"^LH ?360\b"]),
    _e("revenuewell", "RevenueWell", "RevenueWell", COMM,
       [r"^RevenueWell\b"]),
    _e("solutionreach", "Solutionreach", "Solutionreach", COMM,
       [r"^Solution ?reach\b", r"^Smile ?Reminder\b"]),
    _e("yapi", "YAPI", "YAPI", COMM,
       [r"^YAPI\b"]),
    _e("dental-intelligence", "Dental Intelligence", "Dental Intelligence", COMM,
       [r"^Dental Intel(?:ligence)?\b"]),
    _e("vyne-tesia", "Vyne Dental / Tesia", "Vyne", COMM,
       [r"^Vyne\b", r"^Tesia\b"]),
    _e("dentalxchange", "DentalXChange", "DentalXChange", COMM,
       [r"^DentalXChange\b"]),
    _e("nexhealth", "NexHealth Sync", "NexHealth", COMM,
       [r"^NexHealth\b"]),
    _e("sesame", "Sesame Communications", "Sesame Communications", COMM,
       [r"^Sesame (?:Communications|Sync|24-7)\b"]),
    _e("demandforce", "Demandforce", "Demandforce", COMM,
       [r"^Demandforce\b"]),
    _e("jarvis-analytics", "Jarvis Analytics", "Jarvis Analytics", COMM,
       [r"^Jarvis Analytics\b"]),
    _e("modento", "Modento", "Modento", COMM,
       [r"^Modento\b"]),

    # ---- macOS only: the Windows agent cannot see these ----
    _e("macpractice", "MacPractice", "MacPractice", PM,
       [r"^MacPractice\b"], platform="mac"),
]


_compiled = None


def _compile(catalog):
    out = []
    for e in catalog:
        out.append((
            e,
            [re.compile(p, re.I) for p in e.get("names", [])],
            [re.compile(p, re.I) for p in e.get("publishers", [])],
            [re.compile(p, re.I) for p in e.get("exclude", [])],
        ))
    return out


def _catalog_compiled(catalog=None):
    global _compiled
    if catalog is not None:
        return _compile(catalog)
    if _compiled is None:
        _compiled = _compile(DENTAL_CATALOG)
    return _compiled


def match_name(name, publisher=None, catalog=None):
    """Return (entry, pattern_index) for the first catalog entry whose
    names match `name` (and whose publisher rule passes), else (None, None)."""
    if not name or not isinstance(name, str):
        return None, None
    name = name.strip()
    for e, names, pubs, excl in _catalog_compiled(catalog):
        idx = next((i for i, rx in enumerate(names) if rx.search(name)), None)
        if idx is None:
            continue
        if any(rx.search(name) for rx in excl):
            continue
        if pubs and not (isinstance(publisher, str) and any(rx.search(publisher) for rx in pubs)):
            continue
        return e, idx
    return None, None


# ---------------------------------------------------------------------------
# Small never-raise helpers
# ---------------------------------------------------------------------------
def filetime_to_iso(ft):
    """100-ns intervals since 1601-01-01 UTC -> 'YYYY-MM-DDTHH:MM:SSZ' or None."""
    try:
        if ft is None or isinstance(ft, bool):
            return None
        ft = int(ft)
        if ft <= 0:
            return None
        secs = ft / 10_000_000 - _FILETIME_EPOCH_DIFF
        d = datetime.datetime.fromtimestamp(secs, tz=datetime.timezone.utc)
        return d.strftime("%Y-%m-%dT%H:%M:%SZ")
    except Exception:
        return None


def epoch_to_iso(secs):
    try:
        if secs is None:
            return None
        d = datetime.datetime.fromtimestamp(float(secs), tz=datetime.timezone.utc)
        return d.strftime("%Y-%m-%dT%H:%M:%SZ")
    except Exception:
        return None


def _read_str(key, name):
    try:
        v, _ = winreg.QueryValueEx(key, name)
        return v if isinstance(v, str) else None
    except OSError:
        return None


def _key_modified(key):
    try:
        return filetime_to_iso(winreg.QueryInfoKey(key)[2])
    except Exception:
        return None


def _file_version(path):
    """File version 'a.b.c.d' from the EXE's version resource, or None."""
    if win32api is None:
        return None
    try:
        info = win32api.GetFileVersionInfo(path, "\\")
        ms, ls = info["FileVersionMS"], info["FileVersionLS"]
        return f"{ms >> 16}.{ms & 0xFFFF}.{ls >> 16}.{ls & 0xFFFF}"
    except Exception:
        return None


def _walk(hive, subkey, scope):
    items = []
    try:
        with winreg.OpenKey(hive, subkey, 0, winreg.KEY_READ | winreg.KEY_WOW64_64KEY) as parent:
            i = 0
            while True:
                try:
                    sub_name = winreg.EnumKey(parent, i)
                except OSError:
                    break
                i += 1
                try:
                    with winreg.OpenKey(parent, sub_name) as k:
                        display = _read_str(k, "DisplayName")
                        if not display:
                            continue
                        if any(display.startswith(p) for p in NOISE_PREFIXES):
                            continue
                        # SystemComponent=1 means it's hidden from Add/Remove —
                        # almost always a noisy MS update or shim.
                        try:
                            sys_comp, _ = winreg.QueryValueEx(k, "SystemComponent")
                            if sys_comp == 1:
                                continue
                        except OSError:
                            pass
                        items.append({
                            "name": display,
                            "version": _read_str(k, "DisplayVersion"),
                            "publisher": _read_str(k, "Publisher"),
                            "installDate": _read_str(k, "InstallDate"),  # YYYYMMDD
                            "modifiedAt": _key_modified(k),              # ISO-8601 UTC
                            "installLocation": _read_str(k, "InstallLocation") or None,
                            "scope": scope,
                        })
                except OSError:
                    continue
    except OSError:
        pass
    return items


# ---------------------------------------------------------------------------
# Dental detection
# ---------------------------------------------------------------------------
def _expand(path, env):
    pf = env.get("ProgramFiles") or r"C:\Program Files"
    pf86 = env.get("ProgramFiles(x86)") or r"C:\Program Files (x86)"
    sysd = (env.get("SystemDrive") or "C:").rstrip("\\") + "\\"
    return path.replace("{pf86}", pf86).replace("{pf}", pf).replace("{sys}", sysd)


def _row(e, source, name, version=None, install_date=None, modified_at=None, path=None):
    return {
        "id": e["id"], "product": e["product"], "vendor": e["vendor"], "category": e["category"],
        "source": source, "name": name, "version": version or None,
        "installDate": install_date or None, "modifiedAt": modified_at or None, "path": path or None,
    }


def dental_from_installed(installed, catalog=None):
    """Match the Uninstall list. One row per product: the entry matched by
    the product's first (main) pattern wins, then one with a version."""
    best = {}
    for item in installed or []:
        try:
            e, idx = match_name(item.get("name"), item.get("publisher"), catalog)
        except Exception:
            continue
        if not e:
            continue
        score = (idx, 0 if item.get("version") else 1)
        cur = best.get(e["id"])
        if cur is None or score < cur[0]:
            best[e["id"]] = (score, _row(e, "registry", item.get("name"), item.get("version"),
                                         item.get("installDate"), item.get("modifiedAt"),
                                         item.get("installLocation")))
    return [r for _, r in best.values()]


def dental_from_files(catalog=None, env=None, isfile=os.path.isfile, stat=os.stat,
                      version_of=_file_version, clock=time.monotonic, deadline=None):
    """Check each catalog entry's fixed file paths. No walks, no globbing."""
    env = os.environ if env is None else env
    rows = []
    for e in (catalog if catalog is not None else DENTAL_CATALOG):
        if e.get("platform") == "mac":
            continue
        for raw in e.get("files") or []:
            if deadline is not None and clock() > deadline:
                return rows
            try:
                p = _expand(raw, env)
                if not isfile(p):
                    continue
                try:
                    mod = epoch_to_iso(stat(p).st_mtime)
                except Exception:
                    mod = None
                rows.append(_row(e, "file", p, version_of(p), None, mod, p))
                break  # one file per product is enough
            except Exception:
                continue
    return rows


def _service_image_path(name):
    """ImagePath of a Windows service from the registry, or None. Read only."""
    try:
        with winreg.OpenKey(winreg.HKEY_LOCAL_MACHINE, "SYSTEM\\CurrentControlSet\\Services\\" + name) as k:
            v = _read_str(k, "ImagePath")
            return v if v else ""
    except OSError:
        return None


def _exe_from_image_path(image, env):
    if not image:
        return None
    s = image.strip()
    if s.startswith('"'):
        end = s.find('"', 1)
        s = s[1:end] if end > 0 else s[1:]
    else:
        m = re.match(r"(.+?\.exe)\b", s, re.I)
        s = m.group(1) if m else s.split(" ")[0]
    s = re.sub(r"%([^%]+)%", lambda m: env.get(m.group(1), m.group(0)), s)
    return s


def dental_from_services(catalog=None, env=None, image_path=_service_image_path, isfile=os.path.isfile,
                         stat=os.stat, version_of=_file_version, clock=time.monotonic, deadline=None):
    env = os.environ if env is None else env
    rows = []
    for e in (catalog if catalog is not None else DENTAL_CATALOG):
        if e.get("platform") == "mac":
            continue
        for svc in e.get("services") or []:
            if deadline is not None and clock() > deadline:
                return rows
            try:
                image = image_path(svc)
                if image is None:
                    continue
                exe = _exe_from_image_path(image, env)
                version = mod = None
                if exe and isfile(exe):
                    version = version_of(exe)
                    try:
                        mod = epoch_to_iso(stat(exe).st_mtime)
                    except Exception:
                        mod = None
                rows.append(_row(e, "service", svc, version, None, mod, exe))
                break
            except Exception:
                continue
    return rows


def detect_dental(installed, catalog=None, env=None, budget=DENTAL_BUDGET_SEC, clock=time.monotonic,
                  files_fn=None, services_fn=None):
    """Merge the three sources: one row per product, Uninstall entry first,
    then a program file, then a service. Missing version / path / modified
    time on the kept row are filled from the others. Never raises."""
    cat = catalog if catalog is not None else DENTAL_CATALOG
    deadline = clock() + budget
    rows = []
    try:
        rows += dental_from_installed(installed, cat)
    except Exception:
        pass
    try:
        rows += (files_fn or dental_from_files)(catalog=cat, env=env, clock=clock, deadline=deadline)
    except Exception:
        pass
    try:
        rows += (services_fn or dental_from_services)(catalog=cat, env=env, clock=clock, deadline=deadline)
    except Exception:
        pass
    order = {"registry": 0, "file": 1, "service": 2}
    merged = {}
    for r in sorted(rows, key=lambda r: order.get(r.get("source"), 9)):
        cur = merged.get(r["id"])
        if cur is None:
            merged[r["id"]] = dict(r)
            continue
        for k in ("version", "path", "modifiedAt"):
            if not cur.get(k) and r.get(k):
                cur[k] = r[k]
    found = set(merged)
    by_id = {e["id"]: e for e in cat}
    out = []
    for pid, r in merged.items():
        comp = (by_id.get(pid) or {}).get("companionOf") or []
        if comp and not any(c in found for c in comp):
            continue
        out.append(r)
    out.sort(key=lambda r: (r["category"], r["product"].lower()))
    return out


def collect():
    try:
        all_items = []
        seen = set()
        for hive, subkey, scope in UNINSTALL_KEYS:
            for item in _walk(hive, subkey, scope):
                # Dedup on (name, version) across hives/scopes — 64-bit and
                # WOW6432Node often both list the same MSI.
                key = (item["name"], item.get("version"))
                if key in seen:
                    continue
                seen.add(key)
                all_items.append(item)

        # Sort alphabetically for stable diffs check-in over check-in.
        all_items.sort(key=lambda x: (x["name"] or "").lower())
        out = {"count": len(all_items), "installed": all_items}
        try:
            out["dental"] = detect_dental(all_items)
        except Exception as e:  # pragma: no cover - detect_dental never raises
            out["dental"] = []
            out["dentalError"] = f"dental check failed: {e}"
        return out

    except Exception as e:
        return {"_error": f"software probe failed: {e}"}
