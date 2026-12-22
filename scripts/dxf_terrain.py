#!/usr/bin/env python3
"""
dxf_terrain.py — turn a topographic or site-plan DXF into a self-contained 3D web page (Three.js/WebGL).

Pure Python standard library (3.8+). No pip install needed.

  python3 dxf_terrain.py inspect  map.dxf
  python3 dxf_terrain.py build    map.dxf -o map_3d.html --preview map_check.png
  python3 dxf_terrain.py build    map.dxf -o map_3d.html \
        --contour-layers DGX,JQX --point-layers GCD --building-layers JMD

Auto mode classifies entities individually (not just by layer), using:
  1. CASS XDATA feature codes when present (201101-201105 contours, 202101 spot heights)
  2. Geometry features (constant Z, vertex count, smoothness, right-angle rejection)
  3. Z-interval lattice regularity (tolerant to small projection scale factors)
  4. Spatial + statistical outlier removal (drops stray XY / Z spikes)
  5. Flat-contour elevation recovery from nearby TEXT labels when Z=0
"""
import argparse
import atexit
import json
import math
import os
import re
import shutil
import struct
import subprocess
import sys
import tempfile
import zlib
from collections import Counter, defaultdict

HERE = os.path.dirname(os.path.abspath(__file__))
ASSETS = os.path.join(os.path.dirname(HERE), "assets")
_TEMP_FILES = []


def _cleanup_temps():
    for p in _TEMP_FILES:
        try:
            if os.path.isdir(p):
                shutil.rmtree(p, ignore_errors=True)
            elif os.path.exists(p):
                os.remove(p)
        except OSError:
            pass


atexit.register(_cleanup_temps)


def maybe_convert_dwg(path):
    """If path is a DWG file, auto-convert via dwg2dxf (LibreDWG) or ODAFileConverter when installed."""
    with open(path, "rb") as fh:
        magic = fh.read(22)
    if magic.startswith(b"AutoCAD Binary DXF"):
        sys.exit("ERROR: binary DXF is not supported. Re-save as ASCII DXF in CAD (另存为 → DXF, ASCII).")
    if not (magic[:4] == b"AC10" or path.lower().endswith(".dwg")):
        return path

    # 1. Try LibreDWG `dwg2dxf`
    dwg2dxf = shutil.which("dwg2dxf")
    if dwg2dxf:
        tmp_dir = tempfile.mkdtemp(prefix="dxf_terrain_")
        _TEMP_FILES.append(tmp_dir)
        out_dxf = os.path.join(tmp_dir, os.path.splitext(os.path.basename(path))[0] + ".dxf")
        print(f"检测到 DWG，使用 dwg2dxf 自动转换...", file=sys.stderr)
        r = subprocess.run([dwg2dxf, "-y", "-o", out_dxf, path], stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        if os.path.exists(out_dxf) and os.path.getsize(out_dxf) > 100:
            return out_dxf
        sys.exit(f"ERROR: dwg2dxf 转换失败: {r.stderr.decode('utf-8', 'replace')[:300]}")

    # 2. Try ODAFileConverter
    oda_cands = [
        shutil.which("ODAFileConverter"),
        "/Applications/ODAFileConverter.app/Contents/MacOS/ODAFileConverter",
        r"C:\Program Files\ODA\ODAFileConverter\ODAFileConverter.exe",
    ]
    oda = next((p for p in oda_cands if p and os.path.exists(p)), None)
    if oda:
        tmp_in = tempfile.mkdtemp(prefix="dxf_in_")
        tmp_out = tempfile.mkdtemp(prefix="dxf_out_")
        _TEMP_FILES.extend([tmp_in, tmp_out])
        shutil.copy2(path, os.path.join(tmp_in, os.path.basename(path)))
        print(f"检测到 DWG，使用 ODAFileConverter 自动转换...", file=sys.stderr)
        subprocess.run([oda, tmp_in, tmp_out, "ACAD2018", "DXF", "0", "0"], stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        out_dxf = os.path.join(tmp_out, os.path.splitext(os.path.basename(path))[0] + ".dxf")
        if os.path.exists(out_dxf) and os.path.getsize(out_dxf) > 100:
            return out_dxf

    sys.exit(
        "ERROR: 输入文件是 DWG 格式，本机未检测到 DWG 转换工具。\n"
        "请任选一种方式转为 ASCII DXF 后再试：\n"
        "  1) CAD 中「另存为 → DXF（ASCII）」\n"
        "  2) 安装免费 ODA File Converter\n"
        "  3) macOS/Linux 安装 LibreDWG（macOS: brew install libredwg）后可直接传 .dwg"
    )

# ----------------------------------------------------------------------------------------------
# DXF streaming reader
# ----------------------------------------------------------------------------------------------
CODEPAGES = {
    "ANSI_936": "gbk", "ANSI_950": "big5", "ANSI_932": "cp932", "ANSI_949": "cp949",
    "ANSI_1250": "cp1250", "ANSI_1251": "cp1251", "ANSI_1252": "cp1252", "ANSI_1253": "cp1253",
    "ANSI_1254": "cp1254", "ANSI_1255": "cp1255", "ANSI_1256": "cp1256", "ANSI_1257": "cp1257",
    "ANSI_874": "cp874", "UTF8": "utf-8", "UTF-8": "utf-8",
}


def detect_encoding(path):
    with open(path, "rb") as fh:
        raw = fh.read(2_000_000)
    if raw.startswith(b"AutoCAD Binary DXF"):
        sys.exit("ERROR: binary DXF is not supported. Re-save as ASCII DXF in CAD (另存为 → DXF, ASCII).")
    if raw[:4] == b"AC10":
        sys.exit("ERROR: this looks like a DWG file. Convert to DXF first (CAD 另存为 DXF, ODA File Converter, or `dwg2dxf`).")
    head = raw[:20000].decode("latin-1")
    ver = re.search(r"\$ACADVER\s*\r?\n\s*1\s*\r?\n\s*(AC\d+)", head)
    ver = ver.group(1) if ver else ""
    cp = re.search(r"\$DWGCODEPAGE\s*\r?\n\s*3\s*\r?\n\s*(\S+)", head)
    cp = cp.group(1).upper() if cp else ""
    if ver >= "AC1021":
        return "utf-8", ver
    cands = ([CODEPAGES[cp]] if cp in CODEPAGES else []) + ["utf-8", "gbk"]
    for enc in cands:
        try:
            raw[:-8].decode(enc)
            return enc, ver
        except (UnicodeDecodeError, LookupError):
            continue
    return "gbk", ver


def iter_pairs(path, enc):
    """Stream (code, value) pairs without loading the entire file into RAM."""
    with open(path, encoding=enc, errors="replace", newline=None) as fh:
        if enc.startswith("utf"):
            if fh.read(1) != "\ufeff":
                fh.seek(0)
        readline = fh.readline
        while True:
            c = readline()
            if not c:
                return
            v = readline()
            try:
                code = int(c)
            except ValueError:
                continue
            yield code, v.strip()


def read_entities(path):
    """Return (entities, header). Accepts ASCII DXF (or DWG when dwg2dxf/ODA is installed)."""
    path = maybe_convert_dwg(path)
    enc, ver = detect_encoding(path)
    header = {"encoding": enc, "version": ver}
    entities = []
    section = None
    expect_section_name = False
    cur = None
    parent = None
    hdr_var = None

    def flush():
        nonlocal cur, parent
        if cur is None:
            return
        t = cur["type"]
        if t in ("VERTEX", "ATTRIB") and parent is not None:
            parent["sub"].append(cur)
        elif t == "SEQEND":
            parent = None
        else:
            entities.append(cur)
            if t == "POLYLINE" or (t == "INSERT" and cur.get("has_attribs")):
                parent = cur
            else:
                parent = None
        cur = None

    for code, val in iter_pairs(path, enc):
        if code == 0:
            if section == "ENTITIES":
                flush()
            if val == "SECTION":
                expect_section_name = True
                continue
            if val == "ENDSEC":
                section = None
                continue
            if val == "EOF":
                break
            if section == "ENTITIES":
                cur = {"type": val, "layer": "0", "codes": [], "sub": []}
            continue
        if expect_section_name and code == 2:
            section = val
            expect_section_name = False
            continue
        if section == "HEADER":
            if code == 9:
                hdr_var = val
            elif hdr_var:
                header.setdefault(hdr_var, val)
        elif section == "ENTITIES" and cur is not None:
            if code == 8:
                cur["layer"] = val
            elif code == 66 and cur["type"] == "INSERT" and val == "1":
                cur["has_attribs"] = True
            cur["codes"].append((code, val))
    if section == "ENTITIES":
        flush()
    return entities, header


def fget(codes, code, default=None):
    for c, v in codes:
        if c == code:
            try:
                return float(v)
            except ValueError:
                return default
    return default


def sget(codes, code, default=""):
    for c, v in codes:
        if c == code:
            return v
    return default


def flist(codes, code):
    out = []
    for c, v in codes:
        if c == code:
            try:
                out.append(float(v))
            except ValueError:
                pass
    return out


def cass_code(codes):
    """Extract Southern CASS XDATA feature code (1001='south' -> 1000=code), or ''."""
    for i, (c, v) in enumerate(codes):
        if c == 1001 and v.lower() == "south":
            if i + 1 < len(codes) and codes[i + 1][0] == 1000:
                return codes[i + 1][1]
    return ""


NUM_RE = re.compile(r"^[+-]?\d+(?:\.\d+)?$")
MTEXT_FMT = re.compile(r"\\[A-Za-z][^;\\]*;|\\[PpNn~]|[{}]")
BAD_TEXT_RE = re.compile(r"[±ΦØ%°]|^[XYZHR]\s*=|m²|层|F$", re.I)


def numeric_text(s, strict=False):
    clean = MTEXT_FMT.sub("", s).strip()
    if strict and BAD_TEXT_RE.search(clean):
        return None
    clean = clean.replace("，", ".").replace(",", ".")
    return float(clean) if NUM_RE.match(clean) else None


def ocs_x_sign(codes):
    ez = fget(codes, 230, 1.0)
    return -1.0 if ez is not None and ez < 0 else 1.0


def entity_geometry(e):
    """Return geometry dict or None."""
    t, c = e["type"], e["codes"]
    if t == "LWPOLYLINE":
        s = ocs_x_sign(c)
        z = fget(c, 38, 0.0) or 0.0
        xs, ys = flist(c, 10), flist(c, 20)
        pts = [(s * x, y, z) for x, y in zip(xs, ys)]
        closed = int(fget(c, 70, 0) or 0) & 1 == 1
        return {"kind": "line", "pts": pts, "closed": closed}
    if t == "POLYLINE":
        flags = int(fget(c, 70, 0) or 0)
        if flags & 64:
            pts = [(fget(v["codes"], 10, 0), fget(v["codes"], 20, 0), fget(v["codes"], 30, 0))
                   for v in e["sub"] if int(fget(v["codes"], 70, 0) or 0) & 64]
            return {"kind": "points", "pts": pts}
        s = ocs_x_sign(c)
        base_z = fget(c, 30, 0.0) or 0.0
        is3d = bool(flags & 8) or bool(flags & 16)
        pts = []
        for v in e["sub"]:
            vf = int(fget(v["codes"], 70, 0) or 0)
            if vf & 16:
                continue
            x, y = fget(v["codes"], 10, 0.0), fget(v["codes"], 20, 0.0)
            z = fget(v["codes"], 30, 0.0) if is3d else base_z
            pts.append((x if is3d else s * x, y, z or 0.0))
        if flags & 16:
            return {"kind": "points", "pts": pts}
        return {"kind": "line", "pts": pts, "closed": bool(flags & 1)}
    if t == "LINE":
        return {"kind": "line", "pts": [(fget(c, 10, 0), fget(c, 20, 0), fget(c, 30, 0) or 0.0),
                                        (fget(c, 11, 0), fget(c, 21, 0), fget(c, 31, 0) or 0.0)], "closed": False}
    if t == "SPLINE":
        xs, ys, zs = flist(c, 11), flist(c, 21), flist(c, 31)
        if not xs:
            xs, ys, zs = flist(c, 10), flist(c, 20), flist(c, 30)
        zs = zs + [0.0] * (len(xs) - len(zs))
        return {"kind": "line", "pts": list(zip(xs, ys, zs)), "closed": int(fget(c, 70, 0) or 0) & 1 == 1}
    if t == "POINT":
        return {"kind": "point", "pts": [(fget(c, 10, 0), fget(c, 20, 0), fget(c, 30, 0) or 0.0)]}
    if t == "INSERT":
        s = ocs_x_sign(c)
        p = (s * fget(c, 10, 0), fget(c, 20, 0), fget(c, 30, 0) or 0.0)
        attrs = {}
        for a in e["sub"]:
            attrs[sget(a["codes"], 2)] = sget(a["codes"], 1)
        return {"kind": "insert", "pts": [p], "block": sget(c, 2), "attrs": attrs}
    if t in ("TEXT", "MTEXT"):
        s = ocs_x_sign(c) if t == "TEXT" else 1.0
        txt = sget(c, 1)
        if t == "MTEXT":
            txt = "".join(v for code, v in c if code == 3) + txt
        x, y = fget(c, 10, 0), fget(c, 20, 0)
        if t == "TEXT" and (int(fget(c, 72, 0) or 0) or int(fget(c, 73, 0) or 0)) and fget(c, 11) is not None:
            x, y = fget(c, 11, x), fget(c, 21, y)
        return {"kind": "text", "pts": [(s * x, y, fget(c, 30, 0) or 0.0)], "text": txt, "height": fget(c, 40, 2.0) or 2.0}
    if t == "3DFACE":
        pts = []
        for k in range(4):
            p = (fget(c, 10 + k), fget(c, 20 + k), fget(c, 30 + k, 0.0))
            if p[0] is not None and p not in pts:
                pts.append(p)
        return {"kind": "points", "pts": pts}
    return None


def is_valid_z(z, zmin_ok, zmax_ok):
    return z is not None and abs(z) > 1e-9 and zmin_ok <= z <= zmax_ok


# ----------------------------------------------------------------------------------------------
# Classification rules (layer hints, CASS XDATA, geometry, Z-interval lattice)
# ----------------------------------------------------------------------------------------------
BUILDING_HINTS = re.compile(r"JMD|房|建筑|BUILD|HOUSE|居民", re.I)
CONTOUR_HINTS = re.compile(r"DGX|等高|CONTOUR|JQX|SQX|DSX|计曲|首曲|间曲|助曲|等深", re.I)
POINT_HINTS = re.compile(r"GCD|高程|SPOT|ELEV|GC|ZDH|KZD|控制点|测点", re.I)
NON_TERRAIN_HINTS = re.compile(
    r"JMD|房|建筑|BUILD|HOUSE|居民|DLDW|DLSS|道|路|ROAD|ZBTZ|植被|绿化|TREE|GXYZ|管|PIPE|"
    r"TK|图框|FRAME|ZJ|注记|SXSS|水系|布置|场平|红线|界线|矿界|DMTZ|坎|坡|ASSIST|DIM|TEXT|文字|文本", re.I
)
POINT_BLOCK_HINTS = re.compile(r"GC\d*|SPOT|ELEV|ZDH|KZD|高程|PT", re.I)
ELEV_ATTR_HINTS = re.compile(r"HEIGHT|ELEV|GC|Z|高程|标高", re.I)

CASS_CONTOUR_CODES = {"201101", "201102", "201103", "201104", "201105"}
CASS_MAJOR_CODES = {"201102"}
CASS_POINT_CODES = {"202101", "202201", "202301"}
CASS_BUILDING_PREFIXES = ("141",)


def line_features(pts, closed):
    """Compute geometric indicators for one polyline/line."""
    n = len(pts)
    z0 = pts[0][2]
    zmin = min(p[2] for p in pts)
    zmax = max(p[2] for p in pts)
    const_z = (zmax - zmin) < 1e-4
    length = 0.0
    for a, b in zip(pts, pts[1:]):
        length += math.hypot(b[0] - a[0], b[1] - a[1])
    turns = []
    right_angles = 0
    for a, b, c in zip(pts, pts[1:], pts[2:]):
        v1x, v1y = b[0] - a[0], b[1] - a[1]
        v2x, v2y = c[0] - b[0], c[1] - b[1]
        n1, n2 = math.hypot(v1x, v1y), math.hypot(v2x, v2y)
        if n1 < 1e-9 or n2 < 1e-9:
            continue
        cos = max(-1.0, min(1.0, (v1x * v2x + v1y * v2y) / (n1 * n2)))
        ang = math.degrees(math.acos(cos))
        turns.append(ang)
        if 78.0 <= ang <= 102.0:
            right_angles += 1
    turns.sort()
    med_turn = turns[len(turns) // 2] if turns else 180.0
    p90_turn = turns[int(len(turns) * 0.9)] if turns else 180.0
    smooth = n >= 5 and med_turn < 25.0 and p90_turn < 55.0
    return {
        "n": n, "z": z0, "const_z": const_z, "length": length,
        "right_angles": right_angles, "med_turn": med_turn, "smooth": smooth, "closed": closed,
    }


def estimate_contour_interval(z_values):
    """Estimate (exact_interval, nominal_interval) from a list of candidate contour elevations.
    Handles small projection scale factors like 1.00019477 where Z = k * 1.00019477."""
    if len(z_values) < 4:
        return None, None
    # Cluster Z values within 0.015 m to merge tiny float/scale jitter
    s = sorted(z_values)
    uniq = []
    for v in s:
        if not uniq or v - uniq[-1] > 0.015:
            uniq.append(v)
    if len(uniq) < 3:
        return None, None
    diffs = [b - a for a, b in zip(uniq, uniq[1:]) if 0.05 <= b - a <= 50000.0]
    if not diffs:
        return None, None
    # Mode rounded to 0.05 m
    buckets = Counter(round(d * 20) / 20 for d in diffs)
    nom, cnt = buckets.most_common(1)[0]
    if cnt < 2 or cnt / len(diffs) < 0.2:
        return None, None
    # Exact interval = median of diffs close to nom (captures projection scale factor!)
    near = sorted(d for d in diffs if abs(d - nom) <= max(0.05, nom * 0.05))
    exact = near[len(near) // 2] if near else nom
    return exact, nom


def z_on_lattice(z, exact_dt, tol=0.04):
    """True if z is within tol*exact_dt of an integer multiple of exact_dt."""
    if not exact_dt or exact_dt <= 0:
        return False
    r = (z / exact_dt) % 1.0
    return min(r, 1.0 - r) <= tol


def score_contour_line(e, feat, exact_dt, allow_flat=False):
    """Return (score, reasons, is_major_hint) for a single line entity."""
    L = e["layer"]
    cc = cass_code(e["codes"])
    score = 0.0
    reasons = []
    major_hint = False

    if not feat["const_z"]:
        return -10.0, ["sloped"], False
    if not allow_flat and abs(feat["z"]) < 1e-9:
        return -10.0, ["z=0"], False

    # 1. CASS XDATA (strongest signal when present)
    if cc:
        base_cc = cc.split("-")[0]
        if base_cc in CASS_CONTOUR_CODES:
            score += 6.0
            reasons.append(f"cass:{cc}")
            if base_cc in CASS_MAJOR_CODES:
                major_hint = True
        else:
            score -= 6.0
            reasons.append(f"non-contour-cass:{cc}")

    # 2. Layer name
    if CONTOUR_HINTS.search(L):
        score += 2.5
        reasons.append("layer+")
    elif NON_TERRAIN_HINTS.search(L):
        score -= 3.5
        reasons.append("layer-")

    # 3. Geometry
    n = feat["n"]
    if e["type"] == "LINE" or n <= 2:
        score -= 3.5
        reasons.append("2pt")
    elif n >= 10:
        score += 2.0
    elif n >= 5:
        score += 1.0

    if feat["smooth"]:
        score += 2.0
        reasons.append("smooth")
    if feat["right_angles"] >= 2:
        score -= 4.0
        reasons.append(f"rect({feat['right_angles']})")
    if feat["closed"] and n <= 8 and feat["right_angles"] >= 1:
        score -= 3.0
        reasons.append("closed-box")
    if feat["length"] < 2.0 and n < 5:
        score -= 2.0
        reasons.append("short")

    # 4. Z-interval lattice (separates smooth roads/rivers from contours)
    if exact_dt and not allow_flat:
        if z_on_lattice(feat["z"], exact_dt):
            score += 2.5
            reasons.append("lattice+")
        else:
            score -= 2.0
            reasons.append("lattice-")

    return score, reasons, major_hint


def classify_point_entity(e, g, zlo, zhi, attr_tag=None):
    """In auto mode, decide if a POINT / INSERT / 3DFACE is a terrain spot height.
    Returns (accepted: bool, pts: [(x,y,z),...], reason: str)."""
    L = e["layer"]
    k = g["kind"]
    cc = cass_code(e["codes"])
    base_cc = cc.split("-")[0] if cc else ""

    if k == "points":  # 3DFACE or polyface mesh
        if NON_TERRAIN_HINTS.search(L):
            return False, [], "layer-"
        pts = [p for p in g["pts"] if is_valid_z(p[2], zlo, zhi)]
        return bool(pts), pts, "3dface"

    if k == "point":
        if NON_TERRAIN_HINTS.search(L):
            return False, [], "layer-"
        if base_cc and base_cc not in CASS_POINT_CODES:
            return False, [], f"cass:{cc}"
        pts = [p for p in g["pts"] if is_valid_z(p[2], zlo, zhi)]
        return bool(pts), pts, "point"

    if k == "insert":
        # CASS code is definitive when present
        if base_cc:
            if base_cc not in CASS_POINT_CODES:
                return False, [], f"non-point-cass:{cc}"
        else:
            if NON_TERRAIN_HINTS.search(L):
                return False, [], "layer-"
            has_elev_attr = any(ELEV_ATTR_HINTS.search(ak) and numeric_text(av, strict=True) is not None
                                for ak, av in g["attrs"].items())
            if not (POINT_HINTS.search(L) or POINT_BLOCK_HINTS.search(g["block"]) or has_elev_attr):
                return False, [], "unknown-block"
        p = g["pts"][0]
        z = p[2]
        if not is_valid_z(z, zlo, zhi):
            cand = [g["attrs"][attr_tag]] if attr_tag and attr_tag in g["attrs"] else list(g["attrs"].values())
            for v in cand:
                nv = numeric_text(v, strict=True)
                if nv is not None and is_valid_z(nv, zlo, zhi):
                    z = nv
                    break
        if is_valid_z(z, zlo, zhi):
            return True, [(p[0], p[1], z)], "insert"
        return False, [], "z=0"

    return False, [], "other"


# ----------------------------------------------------------------------------------------------
# Spatial + statistical outlier filtering
# ----------------------------------------------------------------------------------------------
def percentile(sorted_vals, p):
    if not sorted_vals:
        return 0.0
    idx = min(len(sorted_vals) - 1, max(0, int(len(sorted_vals) * p)))
    return sorted_vals[idx]


def filter_outliers(contours, points):
    """Remove extreme XY stray entities and Z spikes.
    contours: list of dict(pts, z, major, layer)
    points: list of (x, y, z)
    Returns (clean_contours, clean_points, rejected_points, stats_dict)."""
    all_pts = [p for c in contours for p in c["pts"]] + list(points)
    if len(all_pts) < 10:
        return contours, points, [], {"xy_dropped": 0, "z_global_dropped": 0, "z_local_dropped": 0}

    xs = sorted(p[0] for p in all_pts)
    ys = sorted(p[1] for p in all_pts)
    zs = sorted(p[2] for p in all_pts)

    # 1. Global XY bounds (drops stray entities at (0,0) or far outside the map)
    x01, x99 = percentile(xs, 0.01), percentile(xs, 0.99)
    y01, y99 = percentile(ys, 0.01), percentile(ys, 0.99)
    span = max(x99 - x01, y99 - y01, 100.0)
    xlo, xhi = x01 - 2.5 * span, x99 + 2.5 * span
    ylo, yhi = y01 - 2.5 * span, y99 + 2.5 * span

    # 2. Global Z bounds (conservative IQR so real hills/valleys survive, while -29195 / 9999 die)
    z01, z25, z75, z99 = percentile(zs, 0.01), percentile(zs, 0.25), percentile(zs, 0.75), percentile(zs, 0.99)
    iqr = max(z75 - z25, 5.0)
    z_range = max(z99 - z01, 10.0)
    zg_lo, zg_hi = z01 - 2.0 * iqr, z99 + 2.0 * iqr

    xy_drop = z_glob_drop = z_loc_drop = 0
    kept_c = []
    for c in contours:
        p0 = c["pts"][0]
        if not (xlo <= p0[0] <= xhi and ylo <= p0[1] <= yhi):
            xy_drop += 1
            continue
        if not (zg_lo <= c["z"] <= zg_hi):
            z_glob_drop += 1
            continue
        kept_c.append(c)

    kept_p = []
    bad_p = []
    for p in points:
        if not (xlo <= p[0] <= xhi and ylo <= p[1] <= yhi):
            xy_drop += 1
            bad_p.append(p)
            continue
        if not (zg_lo <= p[2] <= zg_hi):
            z_glob_drop += 1
            bad_p.append(p)
            continue
        kept_p.append(p)

    # 3. Local grid Z consistency check for spot heights (catches local spikes)
    ref_pts = [p for c in kept_c for p in c["pts"][::max(1, len(c["pts"]) // 8)]] + kept_p
    if len(ref_pts) >= 20 and kept_p:
        rx = [p[0] for p in ref_pts]
        ry = [p[1] for p in ref_pts]
        cell = max((max(rx) - min(rx)) / 30.0, (max(ry) - min(ry)) / 30.0, 20.0)
        grid = defaultdict(list)
        for p in ref_pts:
            grid[(int(p[0] // cell), int(p[1] // cell))].append(p[2])
        # Precompute (med, mad) once per active cell over its 3x3 neighborhood
        cell_stats = {}
        for gx, gy in list(grid.keys()):
            nb = []
            for dx in (-1, 0, 1):
                for dy in (-1, 0, 1):
                    nb.extend(grid.get((gx + dx, gy + dy), ()))
            if len(nb) >= 6:
                nb.sort()
                med = nb[len(nb) // 2]
                mads = sorted(abs(v - med) for v in nb)
                cell_stats[(gx, gy)] = (med, mads[len(mads) // 2])
        final_p = []
        thresh_floor = max(25.0, 0.35 * z_range)
        for p in kept_p:
            st = cell_stats.get((int(p[0] // cell), int(p[1] // cell)))
            if st is not None:
                med, mad = st
                if abs(p[2] - med) > max(6.0 * mad, thresh_floor):
                    z_loc_drop += 1
                    bad_p.append(p)
                    continue
            final_p.append(p)
        kept_p = final_p

    return kept_c, kept_p, bad_p, {"xy_dropped": xy_drop, "z_global_dropped": z_glob_drop, "z_local_dropped": z_loc_drop}


# ----------------------------------------------------------------------------------------------
# Flat-contour elevation recovery (when contours have Z=0 and heights are TEXT labels)
# ----------------------------------------------------------------------------------------------
def dist_pt_seg(px, py, ax, ay, bx, by):
    dx, dy = bx - ax, by - ay
    l2 = dx * dx + dy * dy
    if l2 < 1e-12:
        return math.hypot(px - ax, py - ay)
    t = max(0.0, min(1.0, ((px - ax) * dx + (py - ay) * dy) / l2))
    return math.hypot(px - (ax + t * dx), py - (ay + t * dy))


def recover_flat_contours(flat_lines, labels, zlo, zhi):
    """Assign elevations to Z=0 contour polylines using nearby numeric TEXT labels,
    then propagate to unlabeled neighbors where possible.
    flat_lines: list of dict(pts, layer)
    labels: list of (x, y, val, text_height)
    Returns (recovered_contours, stats)."""
    if not flat_lines or not labels:
        return [], {"labeled": 0, "propagated": 0}

    all_pts = [p for ln in flat_lines for p in ln["pts"]]
    minx = min(p[0] for p in all_pts); maxx = max(p[0] for p in all_pts)
    miny = min(p[1] for p in all_pts); maxy = max(p[1] for p in all_pts)
    diag = math.hypot(maxx - minx, maxy - miny) or 1.0
    cell = max(diag / 80.0, 5.0)

    # Spatial index of segments -> line index
    seg_grid = defaultdict(list)
    for idx, ln in enumerate(flat_lines):
        pts = ln["pts"]
        for a, b in zip(pts, pts[1:]):
            gx0, gx1 = int(min(a[0], b[0]) // cell), int(max(a[0], b[0]) // cell)
            gy0, gy1 = int(min(a[1], b[1]) // cell), int(max(a[1], b[1]) // cell)
            for gx in range(gx0, gx1 + 1):
                for gy in range(gy0, gy1 + 1):
                    seg_grid[(gx, gy)].append((idx, a[0], a[1], b[0], b[1]))

    votes = defaultdict(list)
    for lx, ly, val, th in labels:
        if not is_valid_z(val, zlo, zhi):
            continue
        radius = max(th * 3.0, diag * 0.008, 4.0)
        rc = max(1, int(math.ceil(radius / cell)))
        gx0, gy0 = int(lx // cell), int(ly // cell)
        best_d, best_i = radius, None
        for gx in range(gx0 - rc, gx0 + rc + 1):
            for gy in range(gy0 - rc, gy0 + rc + 1):
                for idx, ax, ay, bx, by in seg_grid.get((gx, gy), ()):
                    d = dist_pt_seg(lx, ly, ax, ay, bx, by)
                    if d < best_d:
                        best_d, best_i = d, idx
        if best_i is not None:
            votes[best_i].append(val)

    assigned = {}
    for idx, vs in votes.items():
        vs.sort()
        med = vs[len(vs) // 2]
        if all(abs(v - med) < 1e-3 for v in vs) or len(vs) >= 3:
            assigned[idx] = med

    n_labeled = len(assigned)
    n_prop = 0
    # Simple 1-hop propagation: for an unlabeled line, sample 3 points and find nearest labeled lines on 2 sides
    if len(assigned) >= 2 and len(assigned) < len(flat_lines):
        exact_dt, _ = estimate_contour_interval(list(assigned.values()))
        # Build coarse index of labeled line points
        lab_grid = defaultdict(list)
        for idx, z in assigned.items():
            pts = flat_lines[idx]["pts"]
            stride = max(1, len(pts) // 20)
            for p in pts[::stride]:
                lab_grid[(int(p[0] // cell), int(p[1] // cell))].append((p[0], p[1], z, idx))
        for idx, ln in enumerate(flat_lines):
            if idx in assigned:
                continue
            pts = ln["pts"]
            mid = pts[len(pts) // 2]
            gx0, gy0 = int(mid[0] // cell), int(mid[1] // cell)
            near = []
            for r in (1, 2, 4):
                for gx in range(gx0 - r, gx0 + r + 1):
                    for gy in range(gy0 - r, gy0 + r + 1):
                        for px, py, pz, pidx in lab_grid.get((gx, gy), ()):
                            near.append((math.hypot(px - mid[0], py - mid[1]), pz, pidx))
                if len(near) >= 2:
                    break
            if len(near) >= 2:
                near.sort()
                # Take two closest DISTINCT labeled lines
                z1, i1 = near[0][1], near[0][2]
                d1 = max(near[0][0], 1e-6)
                second = next(((d, z) for d, z, i in near[1:] if i != i1), None)
                if second:
                    d2, z2 = max(second[0], 1e-6), second[1]
                    z_est = (z1 * d2 + z2 * d1) / (d1 + d2)
                    if exact_dt:
                        z_est = round(z_est / exact_dt) * exact_dt
                    assigned[idx] = z_est
                    n_prop += 1

    out = []
    for idx, z in assigned.items():
        ln = flat_lines[idx]
        out.append({"pts": [(p[0], p[1], z) for p in ln["pts"]], "z": z, "major": False, "layer": ln["layer"]})
    return out, {"labeled": n_labeled, "propagated": n_prop}


# ----------------------------------------------------------------------------------------------
# Pure-Python 2D PNG diagnostic preview (zero external dependencies)
# ----------------------------------------------------------------------------------------------
def write_preview_png(path, contours, points, rejected_lines, buildings, bad_points, bbox):
    """Render a 1200x900 2D diagnostic PNG:
      gray = rejected/non-terrain lines, blue = contours (dark = major),
      green = spot heights, orange = buildings, red = filtered outliers."""
    W, H = 1200, 900
    pad = 40
    minx, miny, maxx, maxy = bbox
    dx = max(maxx - minx, 1.0)
    dy = max(maxy - miny, 1.0)
    scale = min((W - 2 * pad) / dx, (H - 2 * pad - 36) / dy)
    ox = (W - dx * scale) / 2.0
    oy = 36 + (H - 36 - dy * scale) / 2.0

    def to_px(x, y):
        return int(ox + (x - minx) * scale), int(H - (oy - 36) - (y - miny) * scale)

    buf = bytearray([255] * (W * H * 3))

    def set_px(x, y, r, g, b):
        if 0 <= x < W and 0 <= y < H:
            i = (y * W + x) * 3
            buf[i] = r; buf[i + 1] = g; buf[i + 2] = b

    def draw_line(x0, y0, x1, y1, col, thick=1):
        r, g, b = col
        # Clip loosely to viewport
        if (x0 < -50 and x1 < -50) or (x0 > W + 50 and x1 > W + 50) or (y0 < -50 and y1 < -50) or (y0 > H + 50 and y1 > H + 50):
            return
        ddx, ddy = abs(x1 - x0), abs(y1 - y0)
        sx = 1 if x0 < x1 else -1
        sy = 1 if y0 < y1 else -1
        err = ddx - ddy
        steps = 0
        max_steps = W + H
        while steps < max_steps:
            set_px(x0, y0, r, g, b)
            if thick > 1:
                set_px(x0 + 1, y0, r, g, b)
                set_px(x0, y0 + 1, r, g, b)
            if x0 == x1 and y0 == y1:
                break
            e2 = 2 * err
            if e2 > -ddy:
                err -= ddy; x0 += sx
            if e2 < ddx:
                err += ddx; y0 += sy
            steps += 1

    def draw_dot(cx, cy, col, rad=1):
        r, g, b = col
        for dy_ in range(-rad, rad + 1):
            for dx_ in range(-rad, rad + 1):
                set_px(cx + dx_, cy + dy_, r, g, b)

    # 1. Rejected/non-terrain lines (light gray)
    for pts in rejected_lines[:30000]:
        stride = max(1, len(pts) // 200)
        sub = pts[::stride]
        for a, b in zip(sub, sub[1:]):
            x0, y0 = to_px(a[0], a[1]); x1, y1 = to_px(b[0], b[1])
            draw_line(x0, y0, x1, y1, (212, 218, 224), 1)

    # 2. Buildings (orange)
    for poly in buildings:
        for a, b in zip(poly, poly[1:] + [poly[0]]):
            x0, y0 = to_px(a[0], a[1]); x1, y1 = to_px(b[0], b[1])
            draw_line(x0, y0, x1, y1, (235, 125, 30), 2)

    # 3. Contours (blue; dark blue for major)
    for c in contours:
        pts = c["pts"]
        col = (12, 60, 105) if c.get("major") else (45, 130, 195)
        thick = 2 if c.get("major") else 1
        for a, b in zip(pts, pts[1:]):
            x0, y0 = to_px(a[0], a[1]); x1, y1 = to_px(b[0], b[1])
            draw_line(x0, y0, x1, y1, col, thick)

    # 4. Spot heights (green)
    stride = max(1, len(points) // 15000)
    for p in points[::stride]:
        x, y = to_px(p[0], p[1])
        draw_dot(x, y, (38, 158, 52), 1)

    # 5. Outliers (red X)
    for p in bad_points[:500]:
        x, y = to_px(p[0], p[1])
        for k in range(-4, 5):
            set_px(x + k, y + k, 220, 38, 38)
            set_px(x + k, y - k, 220, 38, 38)

    # 6. Top legend bar (colored swatches: blue=contour, green=spot, orange=building, gray=excluded, red=outlier)
    for y in range(28):
        for x in range(W):
            set_px(x, y, 246, 248, 250)
    swatches = [(12, 60, 105), (45, 130, 195), (38, 158, 52), (235, 125, 30), (200, 206, 212), (220, 38, 38)]
    for i, col in enumerate(swatches):
        sx = 20 + i * 36
        for y in range(8, 20):
            for x in range(sx, sx + 22):
                set_px(x, y, *col)

    # Encode PNG
    def chunk(tag, data):
        return struct.pack(">I", len(data)) + tag + data + struct.pack(">I", zlib.crc32(tag + data) & 0xFFFFFFFF)

    raw_rows = bytearray()
    row_bytes = W * 3
    for y in range(H):
        raw_rows.append(0)
        raw_rows.extend(buf[y * row_bytes:(y + 1) * row_bytes])
    ihdr = struct.pack(">IIBBBBB", W, H, 8, 2, 0, 0, 0)
    png = b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", ihdr) + chunk(b"IDAT", zlib.compress(bytes(raw_rows), 6)) + chunk(b"IEND", b"")
    os.makedirs(os.path.dirname(os.path.abspath(path)), exist_ok=True)
    with open(path, "wb") as f:
        f.write(png)


# ----------------------------------------------------------------------------------------------
# Classification pipeline shared by inspect & build
# ----------------------------------------------------------------------------------------------
OVERLAY_COLORS = ["#e53935", "#1e88e5", "#fb8c00", "#8e24aa", "#00acc1", "#d81b60", "#43a047", "#f9a825"]


def classify_entities(ents, zlo, zhi, cl=None, pl=None, tl=None, bl=None, pbl=None, ol=None, exclude=None, attr_tag=None, recover_flat=False):
    """Classify all DXF entities into contours, points, buildings (existing/planned), overlays, rejected_lines."""
    auto = not any([cl, pl, tl])
    exclude = exclude or set()

    # Pass 1: parse geometries & estimate contour interval from smooth constant-Z candidates
    parsed = []
    cand_zs = []
    for e in ents:
        L = e["layer"]
        if exclude and layer_match(L, exclude):
            continue
        g = entity_geometry(e)
        if not g:
            continue
        feat = line_features(g["pts"], g.get("closed", False)) if g["kind"] == "line" and len(g["pts"]) >= 2 else None
        parsed.append((e, g, feat))
        if feat and feat["const_z"] and is_valid_z(feat["z"], zlo, zhi):
            cc = cass_code(e["codes"]).split("-")[0]
            if cc in CASS_CONTOUR_CODES or (not cc and feat["smooth"] and feat["right_angles"] == 0 and not NON_TERRAIN_HINTS.search(L)):
                cand_zs.append(feat["z"])

    exact_dt, nom_dt = estimate_contour_interval(cand_zs)

    contours = []
    points = []
    texts = []
    bpolys = []        # (pts, kind)  kind in ('existing', 'planned')
    btexts = []        # (x, y, text)
    overlay_lines = defaultdict(list)  # layer -> list of [(x,y),...]
    rejected_lines = []
    flat_candidates = []
    all_labels = []
    layer_decisions = defaultdict(Counter)

    for e, g, feat in parsed:
        L = e["layer"]
        k = g["kind"]
        # Overlay layers (2D/3D lines draped onto terrain)
        if ol and layer_match(L, ol):
            if k == "line" and len(g["pts"]) >= 2:
                pts = g["pts"] + ([g["pts"][0]] if g.get("closed") else [])
                overlay_lines[L].append(pts)
                layer_decisions[L]["overlay"] += 1
            continue

        # Planned or existing buildings
        is_planned = bool(pbl and layer_match(L, pbl))
        is_existing = bool(bl and layer_match(L, bl))
        is_bldg_layer = is_planned or is_existing or (bl is None and BUILDING_HINTS.search(L))
        if is_planned or is_existing:
            bkind = "planned" if is_planned else "existing"
            if k == "line" and (g["closed"] or (len(g["pts"]) > 3 and g["pts"][0][:2] == g["pts"][-1][:2])) and len(g["pts"]) >= 3:
                bpolys.append((g["pts"], bkind))
                layer_decisions[L]["building"] += 1
            elif k == "text":
                btexts.append((g["pts"][0][0], g["pts"][0][1], MTEXT_FMT.sub("", g["text"]).strip()))
            continue

        if k == "line" and feat:
            if cl:
                if layer_match(L, cl):
                    good = [p for p in g["pts"] if is_valid_z(p[2], zlo, zhi)]
                    if len(good) == len(g["pts"]):
                        pts = g["pts"] + ([g["pts"][0]] if g["closed"] else [])
                        cc = cass_code(e["codes"]).split("-")[0]
                        contours.append({"pts": pts, "z": pts[0][2], "major": cc in CASS_MAJOR_CODES, "layer": L})
                        layer_decisions[L]["contour"] += 1
                    elif abs(feat["z"]) < 1e-9 and feat["const_z"]:
                        flat_candidates.append({"pts": g["pts"], "layer": L})
                        layer_decisions[L]["flat_line"] += 1
                else:
                    rejected_lines.append(g["pts"])
            elif auto:
                sc, _, maj = score_contour_line(e, feat, exact_dt, allow_flat=False)
                if sc >= 3.0 and is_valid_z(feat["z"], zlo, zhi):
                    pts = g["pts"] + ([g["pts"][0]] if g["closed"] else [])
                    contours.append({"pts": pts, "z": feat["z"], "major": maj, "layer": L})
                    layer_decisions[L]["contour"] += 1
                else:
                    rejected_lines.append(g["pts"])
                    layer_decisions[L]["rejected_line"] += 1
                    if abs(feat["z"]) < 1e-9 and feat["const_z"] and not is_bldg_layer:
                        sc_flat, _, _ = score_contour_line(e, feat, None, allow_flat=True)
                        if sc_flat >= 2.0:
                            flat_candidates.append({"pts": g["pts"], "layer": L})

        elif k in ("point", "points", "insert"):
            if pl:
                if layer_match(L, pl):
                    for p in g["pts"]:
                        z = p[2]
                        if k == "insert" and not is_valid_z(z, zlo, zhi):
                            cand = [g["attrs"][attr_tag]] if attr_tag and attr_tag in g["attrs"] else list(g["attrs"].values())
                            for v in cand:
                                nv = numeric_text(v, strict=True)
                                if nv is not None and is_valid_z(nv, zlo, zhi):
                                    z = nv
                                    break
                        if is_valid_z(z, zlo, zhi):
                            points.append((p[0], p[1], z))
                            layer_decisions[L]["point"] += 1
            elif auto:
                ok, pts, _ = classify_point_entity(e, g, zlo, zhi, attr_tag)
                if ok:
                    points.extend(pts)
                    layer_decisions[L]["point"] += len(pts)
                else:
                    layer_decisions[L]["rejected_pt"] += 1

        elif k == "text":
            v = numeric_text(g["text"], strict=True)
            if v is not None and is_valid_z(v, zlo, zhi):
                all_labels.append((g["pts"][0][0], g["pts"][0][1], v, g.get("height", 2.0), L))
            if tl and layer_match(L, tl) and v is not None and is_valid_z(v, zlo, zhi):
                texts.append((g["pts"][0][0], g["pts"][0][1], v))
                layer_decisions[L]["text_pt"] += 1

    # Flat-contour recovery when no Z-carrying contours found
    flat_stats = {"labeled": 0, "propagated": 0}
    if (not contours and flat_candidates) or recover_flat:
        # Prefer labels on contour layers or any numeric label
        cand_labels = [(x, y, v, h) for x, y, v, h, L in all_labels if CONTOUR_HINTS.search(L) or not NON_TERRAIN_HINTS.search(L)]
        if not cand_labels:
            cand_labels = [(x, y, v, h) for x, y, v, h, _ in all_labels]
        rec, flat_stats = recover_flat_contours(flat_candidates, cand_labels, zlo, zhi)
        if rec:
            contours.extend(rec)
            for c in rec:
                layer_decisions[c["layer"]]["contour(flat-recovered)"] += 1

    # Auto fallback to text spot heights only when geometry has neither contours nor points
    if auto and not contours and not points:
        for x, y, v, _, L in all_labels:
            if POINT_HINTS.search(L):
                texts.append((x, y, v))
                layer_decisions[L]["text_pt"] += 1

    points.extend(texts)
    return {
        "contours": contours, "points": points, "bpolys": bpolys, "btexts": btexts,
        "overlay_lines": overlay_lines,
        "rejected_lines": rejected_lines, "exact_dt": exact_dt, "nom_dt": nom_dt,
        "flat_stats": flat_stats, "layer_decisions": layer_decisions,
    }


# ----------------------------------------------------------------------------------------------
# inspect
# ----------------------------------------------------------------------------------------------
def inspect(path, as_json=False):
    ents, hdr = read_entities(path)
    layers = defaultdict(lambda: {"types": Counter(), "z": [], "numtext": 0, "closed": 0, "numattr": Counter(), "blocks": Counter(), "cass": Counter()})
    for e in ents:
        L = layers[e["layer"]]
        L["types"][e["type"]] += 1
        cc = cass_code(e["codes"])
        if cc:
            L["cass"][cc.split("-")[0]] += 1
        g = entity_geometry(e)
        if not g:
            continue
        if g["kind"] == "text":
            if numeric_text(g["text"], strict=True) is not None:
                L["numtext"] += 1
            continue
        if g["kind"] == "insert":
            L["blocks"][g["block"]] += 1
            for k, v in g["attrs"].items():
                if numeric_text(v, strict=True) is not None:
                    L["numattr"][k] += 1
        if g.get("closed"):
            L["closed"] += 1
        zs = {round(p[2], 3) for p in g["pts"] if p[2] is not None}
        L["z"].extend(zs)

    res = classify_entities(ents, -500.0, 9000.0)
    dec = res["layer_decisions"]

    report = {"file": os.path.basename(path), "version": hdr.get("version"), "encoding": hdr.get("encoding"),
              "insunits": hdr.get("$INSUNITS"), "entities": len(ents),
              "inferred_interval": res["nom_dt"], "layers": []}
    sugg = {"contour": [], "point": [], "text": [], "building": []}
    for name, L in sorted(layers.items(), key=lambda kv: -sum(kv[1]["types"].values())):
        z = [v for v in L["z"] if abs(v) > 1e-9]
        d = dec.get(name, Counter())
        roles = []
        if d.get("contour", 0) or d.get("contour(flat-recovered)", 0):
            n_c = d.get("contour", 0) + d.get("contour(flat-recovered)", 0)
            roles.append(f"contour({n_c})")
            sugg["contour"].append(name)
        if d.get("point", 0):
            roles.append(f"point({d['point']})")
            sugg["point"].append(name)
        if d.get("text_pt", 0):
            roles.append(f"text({d['text_pt']})")
            sugg["text"].append(name)
        if L["closed"] >= 1 and BUILDING_HINTS.search(name):
            roles.append("building")
            sugg["building"].append(name)
        info = {
            "layer": name, "types": dict(L["types"]), "nonzero_z": len(z),
            "z_range": [min(z), max(z)] if z else None, "distinct_z": len(set(z)),
            "numeric_texts": L["numtext"], "closed_polylines": L["closed"],
            "auto_pick": roles, "rejected_lines": d.get("rejected_line", 0),
        }
        if L["numattr"]:
            info["numeric_attribs"] = dict(L["numattr"])
        report["layers"].append(info)
    report["suggested"] = sugg
    if as_json:
        print(json.dumps(report, ensure_ascii=False, indent=1))
        return report

    print(f"文件 {report['file']}  版本 {report['version']}  编码 {report['encoding']}  实体 {report['entities']}  INSUNITS={report['insunits']}  推测等高距={report['inferred_interval']}")
    print(f"{'图层':<20}{'实体类型':<36}{'有Z':>6}{'不同Z':>6}{'Z范围':>22}{'数字注记':>7}{'闭合':>5}  自动识别")
    for i in report["layers"]:
        types = ",".join(f"{k}:{v}" for k, v in sorted(i["types"].items(), key=lambda kv: -kv[1]))[:34]
        zr = f"{i['z_range'][0]:.1f}~{i['z_range'][1]:.1f}" if i["z_range"] else "-"
        pick = ",".join(i["auto_pick"]) if i["auto_pick"] else (f"(已排除{i['rejected_lines']}条非地形线)" if i["rejected_lines"] else "-")
        print(f"{i['layer'][:19]:<20}{types:<36}{i['nonzero_z']:>6}{i['distinct_z']:>6}{zr:>22}{i['numeric_texts']:>7}{i['closed_polylines']:>5}  {pick}")
    print("\n自动模式将采用:")
    print(f"  等高线 {len(res['contours']):,} 条  高程点 {len(res['points']):,} 个  已排除非地形线 {len(res['rejected_lines']):,} 条")
    if res["flat_stats"]["labeled"]:
        print(f"  平面等高线补高程: 直接匹配 {res['flat_stats']['labeled']} 条, 邻近推算 {res['flat_stats']['propagated']} 条")
    args = []
    for k, flag in (("contour", "--contour-layers"), ("point", "--point-layers"), ("text", "--text-layers"), ("building", "--building-layers")):
        if sugg[k]:
            args.append(f"{flag} \"{','.join(sugg[k])}\"")
    print("建议参数（自动模式已等价于此，仅需微调时才手传）:")
    print("  " + (" ".join(args) if args else "(未发现可用高程数据)"))
    return report


# ----------------------------------------------------------------------------------------------
# build
# ----------------------------------------------------------------------------------------------
def split_layers(s):
    return {x.strip() for x in s.split(",") if x.strip()} if s else None


def layer_match(layer, wanted):
    if wanted is None:
        return True
    ul = layer.upper()
    return any(ul == w.upper() or (w.endswith("*") and ul.startswith(w[:-1].upper())) for w in wanted)


def resample_polyline(pts, step):
    """Both densify long segments (> step) and thin overly dense spline vertices (< step * 0.6)."""
    if len(pts) <= 1:
        return list(pts)
    out = [pts[0]]
    last = pts[0]
    min_d = step * 0.6
    for b in pts[1:]:
        d = math.hypot(b[0] - last[0], b[1] - last[1])
        if d < min_d:
            continue
        k = int(d // step)
        for j in range(1, k + 1):
            t = j / (k + 1)
            out.append((last[0] + (b[0] - last[0]) * t, last[1] + (b[1] - last[1]) * t, last[2] + (b[2] - last[2]) * t))
        out.append(b)
        last = b
    if out[-1] != pts[-1]:
        out.append(pts[-1])
    return out


def point_in_poly(x, y, poly):
    inside = False
    j = len(poly) - 1
    for i in range(len(poly)):
        xi, yi = poly[i][0], poly[i][1]
        xj, yj = poly[j][0], poly[j][1]
        if (yi > y) != (yj > y) and x < (xj - xi) * (y - yi) / ((yj - yi) or 1e-12) + xi:
            inside = not inside
        j = i
    return inside


def polygon_area(poly):
    return abs(sum(poly[i][0] * poly[i - 1][1] - poly[i - 1][0] * poly[i][1] for i in range(len(poly)))) / 2


FLOOR_RE = re.compile(r"(\d{1,3})\s*(?:层|F)?$", re.I)


def build(args):
    ents, hdr = read_entities(args.dxf)
    cl, pl, tl = split_layers(args.contour_layers), split_layers(args.point_layers), split_layers(args.text_layers)
    bl, pbl, ol = split_layers(args.building_layers), split_layers(args.planned_building_layers), split_layers(args.overlay_layers)
    exclude = split_layers(args.exclude_layers) or set()

    # Allow wide initial Z so millimeter drawings (e.g. Z=100000 mm) are parsed before auto-scaling
    init_zlo = min(args.zmin, -500000.0) if args.unit_scale is None else args.zmin / max(abs(args.unit_scale), 1e-9)
    init_zhi = max(args.zmax, 9000000.0) if args.unit_scale is None else args.zmax / max(abs(args.unit_scale), 1e-9)

    res = classify_entities(
        ents, init_zlo, init_zhi,
        cl=cl, pl=pl, tl=tl, bl=bl, pbl=pbl, ol=ol, exclude=exclude,
        attr_tag=args.elev_attr, recover_flat=args.recover_flat_contours,
    )
    contours, points = res["contours"], res["points"]
    bpolys, btexts = res["bpolys"], res["btexts"]
    overlay_lines = res["overlay_lines"]
    rejected_lines = res["rejected_lines"]

    if not contours and len(points) < 3:
        sys.exit("ERROR: no elevation data found. Run `inspect` and pass --contour-layers / --point-layers / --text-layers.\n"
                 "If contours are flat (Z=0) and heights exist only as labels, ensure labels are nearby or re-export with elevations.")

    # Auto-detect millimeter drawings vs meter drawings (never trust $INSUNITS alone)
    unit_scale = args.unit_scale
    if unit_scale is None:
        raw_pts = [p for c in contours for p in c["pts"][:2]] + points[:2000]
        r_xs = [p[0] for p in raw_pts]; r_ys = [p[1] for p in raw_pts]; r_zs = [p[2] for p in raw_pts]
        xy_span = max(max(r_xs) - min(r_xs), max(r_ys) - min(r_ys))
        z_span = max(r_zs) - min(r_zs)
        if (res["nom_dt"] and res["nom_dt"] >= 100.0) or (z_span > 5000.0 and xy_span > 200000.0):
            unit_scale = 0.001
            print(f"    单位自动识别: 毫米图 (等高距={res['nom_dt']}, Z跨度={z_span:.0f}) -> 自动缩放 ×0.001 转为米")
        else:
            unit_scale = 1.0

    if abs(unit_scale - 1.0) > 1e-9:
        s = unit_scale
        for c in contours:
            c["pts"] = [(p[0] * s, p[1] * s, p[2] * s) for p in c["pts"]]
            c["z"] *= s
        points = [(p[0] * s, p[1] * s, p[2] * s) for p in points]
        bpolys = [([(p[0] * s, p[1] * s, p[2] * s) for p in poly], kind) for poly, kind in bpolys]
        btexts = [(x * s, y * s, t) for x, y, t in btexts]
        overlay_lines = {L: [[(p[0] * s, p[1] * s, p[2] * s) for p in ln] for ln in lns] for L, lns in overlay_lines.items()}
        rejected_lines = [[(p[0] * s, p[1] * s, p[2] * s) for p in ln] for ln in rejected_lines]
        # Re-apply meter zmin/zmax bounds after scaling
        contours = [c for c in contours if args.zmin <= c["z"] <= args.zmax]
        points = [p for p in points if args.zmin <= p[2] <= args.zmax]
    else:
        contours = [c for c in contours if args.zmin <= c["z"] <= args.zmax]
        points = [p for p in points if args.zmin <= p[2] <= args.zmax]

    # Outlier filtering
    bad_points = []
    out_stats = {"xy_dropped": 0, "z_global_dropped": 0, "z_local_dropped": 0}
    if not args.no_outlier_filter:
        contours, points, bad_points, out_stats = filter_outliers(contours, points)

    allxy = [p for c in contours for p in c["pts"]] + points
    minx = min(p[0] for p in allxy); maxx = max(p[0] for p in allxy)
    miny = min(p[1] for p in allxy); maxy = max(p[1] for p in allxy)
    diag = math.hypot(maxx - minx, maxy - miny) or 1.0

    # Sampling step along contours (densifies coarse curves AND thins overly dense spline curves)
    step = args.step or diag / 500
    for _ in range(8):
        samples = list(points)
        for c in contours:
            samples.extend(resample_polyline(c["pts"], step))
        if len(samples) <= args.max_points or args.step:
            break
        step *= math.sqrt(len(samples) / args.max_points) * 1.15
    cell = step / 3
    seen = {}
    for x, y, z in samples:
        key = (round(x / cell), round(y / cell))
        if key not in seen:
            seen[key] = (x, y, z)
    samples = list(seen.values())
    if len(samples) > args.max_points:
        stride = len(samples) / args.max_points
        samples = [samples[int(i * stride)] for i in range(args.max_points)]

    ox = round((minx + maxx) / 2, -1)
    oy = round((miny + maxy) / 2, -1)
    zs = [p[2] for p in samples]
    zmin_, zmax_ = min(zs), max(zs)

    # Contour interval / major contours
    exact_dt, nom_dt = estimate_contour_interval([c["z"] for c in contours])
    major_dt = (exact_dt or 1.0) * args.major_every

    def is_major(c):
        if c.get("major"):
            return True
        if not exact_dt:
            return False
        return z_on_lattice(c["z"], major_dt, tol=0.04)

    out_contours = []
    if args.embed_contour_lines:
        disp_step = max(step * 0.8, diag / 1000.0)
        for c in contours:
            z = c["z"]
            flat = []
            for p in resample_polyline(c["pts"], disp_step):
                flat += [round(p[0] - ox, 2), round(p[1] - oy, 2)]
            maj = is_major(c)
            c["major"] = maj
            out_contours.append({"z": round(z, 3), "major": maj, "pts": flat})
    else:
        for c in contours:
            c["major"] = is_major(c)

    # Buildings (existing + planned)
    out_buildings = []
    valid_bpolys = []
    for poly, bkind in bpolys:
        if poly[0][:2] == poly[-1][:2]:
            poly = poly[:-1]
        if len(poly) < 3 or polygon_area(poly) < args.min_building_area:
            continue
        valid_bpolys.append(poly)
        h = args.building_height
        bname = ""
        bx = [p[0] for p in poly]; by = [p[1] for p in poly]
        for tx, ty, t in btexts:
            if min(bx) <= tx <= max(bx) and min(by) <= ty <= max(by) and point_in_poly(tx, ty, poly):
                if not bname:
                    bname = t
                m = FLOOR_RE.search(t)
                if m and 0 < int(m.group(1)) < 200:
                    h = int(m.group(1)) * args.floor_height
                    break
        flat = []
        for p in poly:
            flat += [round(p[0] - ox, 2), round(p[1] - oy, 2)]
        out_buildings.append({"pts": flat, "height": round(h, 2), "kind": bkind, "name": bname})

    # Draped overlay layers (boundaries, roads, site layout)
    out_overlays = []
    ov_step = max(diag / 600.0, 2.0)
    for idx_ov, (layer_name, lns) in enumerate(overlay_lines.items()):
        col = OVERLAY_COLORS[idx_ov % len(OVERLAY_COLORS)]
        out_lns = []
        for ln in lns:
            sub = resample_polyline(ln, ov_step)
            flat = []
            for p in sub:
                flat += [round(p[0] - ox, 2), round(p[1] - oy, 2)]
            if len(flat) >= 4:
                out_lns.append(flat)
        if out_lns:
            out_overlays.append({"layer": layer_name, "color": col, "lines": out_lns})

    if args.preview:
        write_preview_png(args.preview, contours, points, rejected_lines, valid_bpolys, bad_points, (minx, miny, maxx, maxy))

    flat_pts = []
    for x, y, z in samples:
        flat_pts += [round(x - ox, 3), round(y - oy, 3), round(z, 3)]

    name = args.title or os.path.splitext(os.path.basename(args.dxf))[0]
    data = {
        "version": 2,
        "meta": {
            "name": name, "source": os.path.basename(args.dxf), "units": "m", "unitScale": unit_scale,
            "origin": [ox, oy, 0], "bboxLocal": [round(minx - ox, 3), round(miny - oy, 3), round(maxx - ox, 3), round(maxy - oy, 3)],
            "bboxWorld": [minx, miny, maxx, maxy], "zmin": zmin_, "zmax": zmax_,
            "contourInterval": nom_dt, "counts": {"points": len(samples), "contours": len(contours),
                                                  "spotHeights": len(points), "buildings": len(out_buildings),
                                                  "overlays": len(out_overlays)},
        },
        "options": {"exaggeration": args.exaggeration, "maxEdge": args.max_edge},
        "points": flat_pts,
        "contours": out_contours,
        "buildings": out_buildings,
        "overlays": out_overlays,
    }

    out = args.output or os.path.splitext(args.dxf)[0] + "_3d.html"
    if args.json:
        with open(args.json, "w", encoding="utf-8") as f:
            json.dump(data, f, ensure_ascii=False, separators=(",", ":"))
    render_html(data, out, name)

    print(f"OK  {out}")
    print(f"    采样点 {len(samples):,}  (等高线 {len(contours):,} 条, 高程点 {len(points):,}, 已排除非地形线 {len(rejected_lines):,}, 步长 {step:.2f} m)")
    print(f"    高程 {zmin_:.2f} ~ {zmax_:.2f} m   范围 {maxx - minx:.1f} × {maxy - miny:.1f} m   等高距 {nom_dt}")
    print(f"    建筑 {len(out_buildings)}   规划贴地图层 {len(out_overlays)}   原点偏移 ({ox}, {oy})   文件 {os.path.getsize(out) / 1e6:.1f} MB")
    dropped = sum(out_stats.values())
    if dropped:
        print(f"    离群过滤: 剔除 {dropped} 个异常 (平面离群 {out_stats['xy_dropped']}, 全局高程异常 {out_stats['z_global_dropped']}, 局部尖刺 {out_stats['z_local_dropped']})")
    if res["flat_stats"]["labeled"]:
        print(f"    平面等高线补高程: 直接匹配 {res['flat_stats']['labeled']} 条, 邻近推算 {res['flat_stats']['propagated']} 条")
    if args.preview:
        print(f"    2D核对图: {args.preview}  (蓝=等高线, 绿=高程点, 橙=建筑, 灰=已排除, 红×=异常点)")
    if (maxx - minx) > 1e5 or (maxy - miny) > 1e5:
        print("    WARN: extent > 100 km — check units / stray entities (use --exclude-layers or --zmin/--zmax).")
    if zmax_ - zmin_ > 0 and (zmax_ - zmin_) / diag < 0.01:
        print("    TIP: terrain is very flat relative to its size; try --exaggeration 3~5.")


def render_html(data, out, title):
    tpl = open(os.path.join(ASSETS, "template.html"), encoding="utf-8").read()
    bundle = open(os.path.join(ASSETS, "viewer.bundle.js"), encoding="utf-8").read()
    js = json.dumps(data, ensure_ascii=False, separators=(",", ":")).replace("</", "<\\/")
    safe_title = title.replace("&", "&amp;").replace("<", "&lt;")
    a, rest = tpl.split("__TERRAIN_DATA__", 1)
    b, c = rest.split("__VIEWER_BUNDLE__", 1)
    html = a.replace("__TITLE__", safe_title) + js + b + bundle + c
    os.makedirs(os.path.dirname(os.path.abspath(out)), exist_ok=True)
    with open(out, "w", encoding="utf-8") as f:
        f.write(html)


def main():
    ap = argparse.ArgumentParser(description="Topographic DXF -> 3D web page (Three.js)")
    sub = ap.add_subparsers(dest="cmd", required=True)
    pi = sub.add_parser("inspect", help="list layers and auto-detect terrain features")
    pi.add_argument("dxf")
    pi.add_argument("--json", action="store_true", help="machine-readable output")
    pb = sub.add_parser("build", help="generate the HTML viewer")
    pb.add_argument("dxf")
    pb.add_argument("-o", "--output", help="output .html (default: <dxf>_3d.html)")
    pb.add_argument("--preview", help="write 2D diagnostic PNG (blue=contour, green=spot, gray=excluded, red=outlier)")
    pb.add_argument("--json", help="also write terrain data JSON here")
    pb.add_argument("--title")
    pb.add_argument("--contour-layers", help="comma list; '*' suffix = prefix match. Default: auto per-entity classifier")
    pb.add_argument("--point-layers", help="layers with elevation points (POINT/INSERT/3DFACE)")
    pb.add_argument("--text-layers", help="layers whose numeric TEXT are spot heights")
    pb.add_argument("--building-layers", help="closed polylines extruded as existing buildings")
    pb.add_argument("--planned-building-layers", help="closed polylines extruded as highlighted planned buildings")
    pb.add_argument("--overlay-layers", help="2D/3D layers draped onto the 3D terrain (redline, roads, layout)")
    pb.add_argument("--unit-scale", type=float, help="coordinate/elevation scale factor (e.g. 0.001 for mm drawings; default auto)")
    pb.add_argument("--exclude-layers", help="ignore these layers")
    pb.add_argument("--elev-attr", help="INSERT attribute tag holding elevation")
    pb.add_argument("--recover-flat-contours", action="store_true", help="assign Z to flat Z=0 contours from nearby TEXT labels")
    pb.add_argument("--no-outlier-filter", action="store_true", help="disable automatic XY/Z outlier removal")
    pb.add_argument("--zmin", type=float, default=-500.0, help="discard elevations below (default -500)")
    pb.add_argument("--zmax", type=float, default=9000.0, help="discard elevations above (default 9000)")
    pb.add_argument("--step", type=float, help="contour sampling spacing in m (default auto)")
    pb.add_argument("--max-points", type=int, default=250000)
    pb.add_argument("--max-edge", type=float, help="drop TIN triangles with longer edges (m). Default auto")
    pb.add_argument("--major-every", type=int, default=5, help="major contour every N intervals")
    pb.add_argument("--embed-contour-lines", action="store_true", help="also embed raw contour polylines in JSON (shader draws contours automatically)")
    pb.add_argument("--exaggeration", type=float, default=1.0)
    pb.add_argument("--building-height", type=float, default=9.0, help="default height if no floor text")
    pb.add_argument("--floor-height", type=float, default=3.0)
    pb.add_argument("--min-building-area", type=float, default=4.0)
    args = ap.parse_args()
    if args.cmd == "inspect":
        inspect(args.dxf, args.json)
    else:
        build(args)


if __name__ == "__main__":
    main()
