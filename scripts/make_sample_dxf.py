#!/usr/bin/env python3
"""Generate a synthetic CASS-style topographic DXF for testing dxf_terrain.py.

  python3 make_sample_dxf.py sample_terrain.dxf

Layers: DGX (首曲线, LWPOLYLINE + elevation 38), JQX (计曲线), GCD (GC200 blocks with Z + elevation text),
JMD (closed building outlines with "砼4"-style floor labels). Coordinates are Gauss-projection-like
(X≈500000, Y≈3400000), encoded GBK with $DWGCODEPAGE ANSI_936 — like typical Chinese survey maps.
"""
import math
import random
import sys

OX, OY = 500000.0, 3400000.0
W, H = 800.0, 600.0
random.seed(7)
HILLS = [(250, 320, 160, 48), (560, 220, 120, 35), (620, 470, 90, 22), (120, 100, 140, -12)]


def f(x, y):
    z = 120.0 + 0.02 * x
    for hx, hy, r, a in HILLS:
        z += a * math.exp(-((x - hx) ** 2 + (y - hy) ** 2) / (2 * r * r))
    return z + 1.5 * math.sin(x / 37) * math.cos(y / 53)


def contours(level, nx=160, ny=120):
    dx, dy = W / nx, H / ny
    g = [[f(i * dx, j * dy) for i in range(nx + 1)] for j in range(ny + 1)]
    segs = []

    def interp(p1, p2, v1, v2):
        t = (level - v1) / (v2 - v1)
        return (round(p1[0] + (p2[0] - p1[0]) * t, 4), round(p1[1] + (p2[1] - p1[1]) * t, 4))

    for j in range(ny):
        for i in range(nx):
            c = [(i * dx, j * dy), ((i + 1) * dx, j * dy), ((i + 1) * dx, (j + 1) * dy), (i * dx, (j + 1) * dy)]
            v = [g[j][i], g[j][i + 1], g[j + 1][i + 1], g[j + 1][i]]
            pts = []
            for k in range(4):
                a, b = k, (k + 1) % 4
                if (v[a] < level) != (v[b] < level):
                    pts.append(interp(c[a], c[b], v[a], v[b]))
            if len(pts) == 2:
                segs.append((pts[0], pts[1]))
            elif len(pts) == 4:
                segs.append((pts[0], pts[1])); segs.append((pts[2], pts[3]))
    # chain segments into polylines
    adj = {}
    for s in segs:
        for p in s:
            adj.setdefault(p, []).append(s)
    used, lines = set(), []
    for s in segs:
        if id(s) in used:
            continue
        used.add(id(s))
        line = [s[0], s[1]]
        for end in (1, 0):
            while True:
                tip = line[-1] if end else line[0]
                nxt = next((t for t in adj[tip] if id(t) not in used), None)
                if not nxt:
                    break
                used.add(id(nxt))
                q = nxt[1] if nxt[0] == tip else nxt[0]
                line.append(q) if end else line.insert(0, q)
        if len(line) >= 3:
            lines.append(line)
    return lines


def main(out):
    L = []
    a = lambda *kv: L.extend(str(x) for x in kv)
    a(0, "SECTION", 2, "HEADER", 9, "$ACADVER", 1, "AC1015", 9, "$DWGCODEPAGE", 3, "ANSI_936", 9, "$INSUNITS", 70, 6, 0, "ENDSEC")
    a(0, "SECTION", 2, "ENTITIES")
    zmin = min(f(x, y) for x in range(0, 801, 20) for y in range(0, 601, 20))
    zmax = max(f(x, y) for x in range(0, 801, 20) for y in range(0, 601, 20))
    lev = math.ceil(zmin)
    while lev < zmax:
        layer = "JQX" if lev % 5 == 0 else "DGX"
        for line in contours(lev):
            a(0, "LWPOLYLINE", 8, layer, 90, len(line), 70, 0, 38, f"{lev:.1f}")
            for x, y in line:
                a(10, f"{OX + x:.4f}", 20, f"{OY + y:.4f}")
        lev += 1
    for _ in range(150):
        x, y = random.uniform(10, W - 10), random.uniform(10, H - 10)
        z = f(x, y)
        a(0, "INSERT", 8, "GCD", 2, "GC200", 10, f"{OX + x:.3f}", 20, f"{OY + y:.3f}", 30, f"{z:.3f}")
        a(0, "TEXT", 8, "GCD", 10, f"{OX + x + 1:.3f}", 20, f"{OY + y - 1:.3f}", 30, "0.0", 40, "2.0", 1, f"{z:.2f}")
    for k in range(12):
        x, y = 300 + (k % 4) * 45, 60 + (k // 4) * 40
        w, h = random.uniform(18, 28), random.uniform(12, 20)
        pts = [(x, y), (x + w, y), (x + w, y + h), (x, y + h)]
        a(0, "LWPOLYLINE", 8, "JMD", 90, 4, 70, 1, 38, "0.0")
        for px, py in pts:
            a(10, f"{OX + px:.3f}", 20, f"{OY + py:.3f}")
        a(0, "TEXT", 8, "JMD", 10, f"{OX + x + w / 2 - 3:.3f}", 20, f"{OY + y + h / 2:.3f}", 40, "2.5", 1, f"砼{random.choice([2, 3, 4, 6, 11])}")
    a(0, "ENDSEC", 0, "EOF")
    with open(out, "w", encoding="gbk", newline="\r\n") as fh:
        fh.write("\n".join(L) + "\n")
    print("wrote", out)


if __name__ == "__main__":
    main(sys.argv[1] if len(sys.argv) > 1 else "sample_terrain.dxf")
