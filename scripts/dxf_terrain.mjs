#!/usr/bin/env node
/**
 * dxf_terrain.mjs — zero-dependency Node.js (18+) fallback for dxf_terrain.py.
 * Same CLI interface:
 *   node scripts/dxf_terrain.mjs inspect map.dxf
 *   node scripts/dxf_terrain.mjs build   map.dxf -o map_3d.html --preview check.png --building-layers JMD
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ASSETS = path.join(path.dirname(HERE), 'assets');
const TEMP_DIRS = [];
process.on('exit', () => {
  for (const d of TEMP_DIRS) { try { fs.rmSync(d, { recursive: true, force: true }); } catch {} }
});

// ---------------- DWG auto-conversion ----------------
function whichCmd(name) {
  const cmd = process.platform === 'win32' ? 'where' : 'which';
  const r = spawnSync(cmd, [name], { encoding: 'utf8' });
  return r.status === 0 ? r.stdout.trim().split(/\r?\n/)[0] : null;
}

function maybeConvertDwg(inputPath) {
  const fd = fs.openSync(inputPath, 'r');
  const buf = Buffer.alloc(22);
  fs.readSync(fd, buf, 0, 22, 0);
  fs.closeSync(fd);
  if (buf.subarray(0, 18).toString('latin1') === 'AutoCAD Binary DXF') {
    console.error('ERROR: binary DXF is not supported. Re-save as ASCII DXF in CAD (另存为 → DXF, ASCII).');
    process.exit(1);
  }
  const isDwg = buf.subarray(0, 4).toString('latin1') === 'AC10' || inputPath.toLowerCase().endsWith('.dwg');
  if (!isDwg) return inputPath;

  const dwg2dxf = whichCmd('dwg2dxf');
  if (dwg2dxf) {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dxf_terrain_'));
    TEMP_DIRS.push(tmp);
    const out = path.join(tmp, path.basename(inputPath, path.extname(inputPath)) + '.dxf');
    console.error('检测到 DWG，使用 dwg2dxf 自动转换...');
    spawnSync(dwg2dxf, ['-y', '-o', out, inputPath]);
    if (fs.existsSync(out) && fs.statSync(out).size > 100) return out;
  }
  const odaCands = [
    whichCmd('ODAFileConverter'),
    '/Applications/ODAFileConverter.app/Contents/MacOS/ODAFileConverter',
    'C:\\Program Files\\ODA\\ODAFileConverter\\ODAFileConverter.exe',
  ].filter(Boolean);
  const oda = odaCands.find((p) => fs.existsSync(p));
  if (oda) {
    const tmpIn = fs.mkdtempSync(path.join(os.tmpdir(), 'dxf_in_'));
    const tmpOut = fs.mkdtempSync(path.join(os.tmpdir(), 'dxf_out_'));
    TEMP_DIRS.push(tmpIn, tmpOut);
    fs.copyFileSync(inputPath, path.join(tmpIn, path.basename(inputPath)));
    console.error('检测到 DWG，使用 ODAFileConverter 自动转换...');
    spawnSync(oda, [tmpIn, tmpOut, 'ACAD2018', 'DXF', '0', '0']);
    const out = path.join(tmpOut, path.basename(inputPath, path.extname(inputPath)) + '.dxf');
    if (fs.existsSync(out) && fs.statSync(out).size > 100) return out;
  }
  console.error('ERROR: 输入文件是 DWG 格式，本机未检测到 DWG 转换工具。\n请转为 ASCII DXF 后再试（CAD 另存为 DXF / ODA File Converter / brew install libredwg）。');
  process.exit(1);
}

// ---------------- Streaming DXF reader (handles 500MB+ files & GBK/UTF-8) ----------------
const CODEPAGES = { ANSI_936: 'gbk', ANSI_950: 'big5', ANSI_932: 'shift_jis', ANSI_949: 'euc-kr', ANSI_1252: 'windows-1252', UTF8: 'utf-8', 'UTF-8': 'utf-8' };

function detectEncoding(filePath) {
  const fd = fs.openSync(filePath, 'r');
  const sample = Buffer.alloc(Math.min(65536, fs.statSync(filePath).size));
  fs.readSync(fd, sample, 0, sample.length, 0);
  fs.closeSync(fd);
  const head = sample.subarray(0, 20000).toString('latin1');
  const ver = (head.match(/\$ACADVER\s*\r?\n\s*1\s*\r?\n\s*(AC\d+)/) || [])[1] || '';
  const cp = ((head.match(/\$DWGCODEPAGE\s*\r?\n\s*3\s*\r?\n\s*(\S+)/) || [])[1] || '').toUpperCase();
  if (ver >= 'AC1021') return { enc: 'utf-8', ver };
  const mapped = CODEPAGES[cp];
  if (mapped) {
    try { new TextDecoder(mapped); return { enc: mapped, ver }; } catch {}
  }
  try { new TextDecoder('utf-8', { fatal: true }).decode(sample.subarray(0, Math.max(0, sample.length - 8))); return { enc: 'utf-8', ver }; } catch {}
  return { enc: 'gbk', ver };
}

function readEntities(rawPath) {
  const filePath = maybeConvertDwg(rawPath);
  const { enc, ver } = detectEncoding(filePath);
  const header = { encoding: enc, version: ver };
  const entities = [];
  let section = null, expectSec = false, cur = null, parent = null, hdrVar = null;

  function flush() {
    if (!cur) return;
    const t = cur.type;
    if ((t === 'VERTEX' || t === 'ATTRIB') && parent) parent.sub.push(cur);
    else if (t === 'SEQEND') parent = null;
    else {
      entities.push(cur);
      parent = (t === 'POLYLINE' || (t === 'INSERT' && cur.hasAttribs)) ? cur : null;
    }
    cur = null;
  }

  function handlePair(code, val) {
    if (code === 0) {
      if (section === 'ENTITIES') flush();
      if (val === 'SECTION') { expectSec = true; return true; }
      if (val === 'ENDSEC') { section = null; return true; }
      if (val === 'EOF') return false;
      if (section === 'ENTITIES') cur = { type: val, layer: '0', codes: [], sub: [] };
      return true;
    }
    if (expectSec && code === 2) { section = val; expectSec = false; return true; }
    if (section === 'HEADER') {
      if (code === 9) hdrVar = val;
      else if (hdrVar && !(hdrVar in header)) header[hdrVar] = val;
    } else if (section === 'ENTITIES' && cur) {
      if (code === 8) cur.layer = val;
      else if (code === 66 && cur.type === 'INSERT' && val === '1') cur.hasAttribs = true;
      cur.codes.push([code, val]);
    }
    return true;
  }

  // Chunked synchronous streaming (8 MB chunks) -> low RAM even for 500 MB DXFs
  const decoder = new TextDecoder(enc);
  const fd = fs.openSync(filePath, 'r');
  const CHUNK = 8 * 1024 * 1024;
  const buf = Buffer.allocUnsafe(CHUNK);
  let carry = '', pendingCode = null, stop = false, first = true;
  while (!stop) {
    const n = fs.readSync(fd, buf, 0, CHUNK, null);
    if (n === 0) break;
    let text = decoder.decode(buf.subarray(0, n), { stream: true });
    if (first && text.charCodeAt(0) === 0xfeff) text = text.slice(1);
    first = false;
    text = carry + text;
    let pos = 0;
    while (true) {
      const nl = text.indexOf('\n', pos);
      if (nl === -1) { carry = text.slice(pos); break; }
      let line = text.slice(pos, nl);
      if (line.endsWith('\r')) line = line.slice(0, -1);
      pos = nl + 1;
      if (pendingCode === null) {
        const c = parseInt(line.trim(), 10);
        if (!Number.isNaN(c)) pendingCode = c;
      } else {
        const ok = handlePair(pendingCode, line.trim());
        pendingCode = null;
        if (!ok) { stop = true; break; }
      }
    }
  }
  fs.closeSync(fd);
  if (section === 'ENTITIES') flush();
  return { entities, header };
}

const fget = (codes, c, d = null) => { for (const [k, v] of codes) if (k === c) { const x = parseFloat(v); return Number.isNaN(x) ? d : x; } return d; };
const sget = (codes, c, d = '') => { for (const [k, v] of codes) if (k === c) return v; return d; };
const flist = (codes, c) => { const o = []; for (const [k, v] of codes) if (k === c) { const x = parseFloat(v); if (!Number.isNaN(x)) o.push(x); } return o; };
function cassCode(codes) {
  for (let i = 0; i < codes.length - 1; i++) {
    if (codes[i][0] === 1001 && codes[i][1].toLowerCase() === 'south' && codes[i + 1][0] === 1000) return codes[i + 1][1];
  }
  return '';
}

const NUM_RE = /^[+-]?\d+(?:\.\d+)?$/;
const MTEXT_FMT = /\\[A-Za-z][^;\\]*;|\\[PpNn~]|[{}]/g;
const BAD_TEXT_RE = /[±ΦØ%°]|^[XYZHR]\s*=|m²|层|F$/i;
function numericText(s, strict = false) {
  let clean = s.replace(MTEXT_FMT, '').trim();
  if (strict && BAD_TEXT_RE.test(clean)) return null;
  clean = clean.replace(/，|,/g, '.');
  return NUM_RE.test(clean) ? parseFloat(clean) : null;
}
const ocsXSign = (codes) => ((fget(codes, 230, 1) ?? 1) < 0 ? -1 : 1);

function entityGeometry(e) {
  const { type: t, codes: c } = e;
  if (t === 'LWPOLYLINE') {
    const s = ocsXSign(c), z = fget(c, 38, 0) || 0, xs = flist(c, 10), ys = flist(c, 20);
    const pts = []; for (let i = 0; i < Math.min(xs.length, ys.length); i++) pts.push([s * xs[i], ys[i], z]);
    return { kind: 'line', pts, closed: ((fget(c, 70, 0) | 0) & 1) === 1 };
  }
  if (t === 'POLYLINE') {
    const flags = fget(c, 70, 0) | 0;
    if (flags & 64) {
      const pts = e.sub.filter((v) => (fget(v.codes, 70, 0) | 0) & 64).map((v) => [fget(v.codes, 10, 0), fget(v.codes, 20, 0), fget(v.codes, 30, 0)]);
      return { kind: 'points', pts };
    }
    const s = ocsXSign(c), baseZ = fget(c, 30, 0) || 0, is3d = Boolean((flags & 8) || (flags & 16));
    const pts = [];
    for (const v of e.sub) {
      if ((fget(v.codes, 70, 0) | 0) & 16) continue;
      const x = fget(v.codes, 10, 0), y = fget(v.codes, 20, 0), z = is3d ? (fget(v.codes, 30, 0) || 0) : baseZ;
      pts.push([is3d ? x : s * x, y, z]);
    }
    return flags & 16 ? { kind: 'points', pts } : { kind: 'line', pts, closed: Boolean(flags & 1) };
  }
  if (t === 'LINE') {
    return { kind: 'line', pts: [[fget(c, 10, 0), fget(c, 20, 0), fget(c, 30, 0) || 0], [fget(c, 11, 0), fget(c, 21, 0), fget(c, 31, 0) || 0]], closed: false };
  }
  if (t === 'SPLINE') {
    let xs = flist(c, 11), ys = flist(c, 21), zs = flist(c, 31);
    if (!xs.length) { xs = flist(c, 10); ys = flist(c, 20); zs = flist(c, 30); }
    const pts = xs.map((x, i) => [x, ys[i] ?? 0, zs[i] ?? 0]);
    return { kind: 'line', pts, closed: ((fget(c, 70, 0) | 0) & 1) === 1 };
  }
  if (t === 'POINT') return { kind: 'point', pts: [[fget(c, 10, 0), fget(c, 20, 0), fget(c, 30, 0) || 0]] };
  if (t === 'INSERT') {
    const s = ocsXSign(c), p = [s * fget(c, 10, 0), fget(c, 20, 0), fget(c, 30, 0) || 0];
    const attrs = {}; for (const a of e.sub) attrs[sget(a.codes, 2)] = sget(a.codes, 1);
    return { kind: 'insert', pts: [p], block: sget(c, 2), attrs };
  }
  if (t === 'TEXT' || t === 'MTEXT') {
    const s = t === 'TEXT' ? ocsXSign(c) : 1;
    let txt = sget(c, 1);
    if (t === 'MTEXT') txt = c.filter(([k]) => k === 3).map(([, v]) => v).join('') + txt;
    let x = fget(c, 10, 0), y = fget(c, 20, 0);
    if (t === 'TEXT' && ((fget(c, 72, 0) | 0) || (fget(c, 73, 0) | 0)) && fget(c, 11) !== null) { x = fget(c, 11, x); y = fget(c, 21, y); }
    return { kind: 'text', pts: [[s * x, y, fget(c, 30, 0) || 0]], text: txt, height: fget(c, 40, 2) || 2 };
  }
  if (t === '3DFACE') {
    const pts = [];
    for (let k = 0; k < 4; k++) {
      const x = fget(c, 10 + k);
      if (x !== null) pts.push([x, fget(c, 20 + k, 0), fget(c, 30 + k, 0) || 0]);
    }
    return { kind: 'points', pts };
  }
  return null;
}

const isValidZ = (z, lo, hi) => z !== null && !Number.isNaN(z) && Math.abs(z) > 1e-9 && z >= lo && z <= hi;

// ---------------- Classification ----------------
const BUILDING_HINTS = /JMD|房|建筑|BUILD|HOUSE|居民/i;
const CONTOUR_HINTS = /DGX|等高|CONTOUR|JQX|SQX|DSX|计曲|首曲|间曲|助曲|等深/i;
const POINT_HINTS = /GCD|高程|SPOT|ELEV|GC|ZDH|KZD|控制点|测点/i;
const NON_TERRAIN_HINTS = /JMD|房|建筑|BUILD|HOUSE|居民|DLDW|DLSS|道|路|ROAD|ZBTZ|植被|绿化|TREE|GXYZ|管|PIPE|TK|图框|FRAME|ZJ|注记|SXSS|水系|布置|场平|红线|界线|矿界|DMTZ|坎|坡|ASSIST|DIM|TEXT|文字|文本/i;
const POINT_BLOCK_HINTS = /GC\d*|SPOT|ELEV|ZDH|KZD|高程|PT/i;
const ELEV_ATTR_HINTS = /HEIGHT|ELEV|GC|Z|高程|标高/i;
const CASS_CONTOUR_CODES = new Set(['201101', '201102', '201103', '201104', '201105']);
const CASS_MAJOR_CODES = new Set(['201102']);
const CASS_POINT_CODES = new Set(['202101', '202201', '202301']);
const OVERLAY_COLORS = ['#e53935', '#1e88e5', '#fb8c00', '#8e24aa', '#00acc1', '#d81b60', '#43a047', '#f9a825'];

function lineFeatures(pts, closed) {
  const n = pts.length, z0 = pts[0][2];
  let zmin = z0, zmax = z0, length = 0, rightAngles = 0;
  for (let i = 0; i < n; i++) {
    if (pts[i][2] < zmin) zmin = pts[i][2];
    if (pts[i][2] > zmax) zmax = pts[i][2];
    if (i > 0) length += Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]);
  }
  const turns = [];
  for (let i = 0; i < n - 2; i++) {
    const a = pts[i], b = pts[i + 1], c = pts[i + 2];
    const v1x = b[0] - a[0], v1y = b[1] - a[1], v2x = c[0] - b[0], v2y = c[1] - b[1];
    const n1 = Math.hypot(v1x, v1y), n2 = Math.hypot(v2x, v2y);
    if (n1 < 1e-9 || n2 < 1e-9) continue;
    const ang = Math.acos(Math.max(-1, Math.min(1, (v1x * v2x + v1y * v2y) / (n1 * n2)))) * 180 / Math.PI;
    turns.push(ang);
    if (ang >= 78 && ang <= 102) rightAngles++;
  }
  turns.sort((a, b) => a - b);
  const medTurn = turns.length ? turns[turns.length >> 1] : 180;
  const p90Turn = turns.length ? turns[Math.floor(turns.length * 0.9)] : 180;
  return { n, z: z0, constZ: (zmax - zmin) < 1e-4, length, rightAngles, smooth: n >= 5 && medTurn < 25 && p90Turn < 55, closed };
}

function estimateInterval(zVals) {
  if (zVals.length < 4) return [null, null];
  const s = [...zVals].sort((a, b) => a - b), uniq = [];
  for (const v of s) if (!uniq.length || v - uniq[uniq.length - 1] > 0.015) uniq.push(v);
  if (uniq.length < 3) return [null, null];
  const diffs = [];
  for (let i = 1; i < uniq.length; i++) { const d = uniq[i] - uniq[i - 1]; if (d >= 0.05 && d <= 50000) diffs.push(d); }
  if (!diffs.length) return [null, null];
  const buckets = new Map();
  for (const d of diffs) { const k = Math.round(d * 20) / 20; buckets.set(k, (buckets.get(k) || 0) + 1); }
  let nom = null, cnt = 0;
  for (const [k, v] of buckets) if (v > cnt) { nom = k; cnt = v; }
  if (cnt < 2 || cnt / diffs.length < 0.2) return [null, null];
  const near = diffs.filter((d) => Math.abs(d - nom) <= Math.max(0.05, nom * 0.05)).sort((a, b) => a - b);
  return [near.length ? near[near.length >> 1] : nom, nom];
}

function zOnLattice(z, dt, tol = 0.04) {
  if (!dt || dt <= 0) return false;
  const r = ((z / dt) % 1 + 1) % 1;
  return Math.min(r, 1 - r) <= tol;
}

function scoreContourLine(e, feat, exactDt, allowFlat = false) {
  if (!feat.constZ) return [-10, false];
  if (!allowFlat && Math.abs(feat.z) < 1e-9) return [-10, false];
  let score = 0, major = false;
  const cc = cassCode(e.codes).split('-')[0];
  if (cc) {
    if (CASS_CONTOUR_CODES.has(cc)) { score += 6; if (CASS_MAJOR_CODES.has(cc)) major = true; }
    else score -= 6;
  }
  if (CONTOUR_HINTS.test(e.layer)) score += 2.5;
  else if (NON_TERRAIN_HINTS.test(e.layer)) score -= 3.5;
  if (e.type === 'LINE' || feat.n <= 2) score -= 3.5;
  else if (feat.n >= 10) score += 2;
  else if (feat.n >= 5) score += 1;
  if (feat.smooth) score += 2;
  if (feat.rightAngles >= 2) score -= 4;
  if (feat.closed && feat.n <= 8 && feat.rightAngles >= 1) score -= 3;
  if (feat.length < 2 && feat.n < 5) score -= 2;
  if (exactDt && !allowFlat) score += zOnLattice(feat.z, exactDt) ? 2.5 : -2;
  return [score, major];
}

function classifyPoint(e, g, zlo, zhi, attrTag) {
  const L = e.layer, cc = cassCode(e.codes).split('-')[0];
  if (g.kind === 'points') {
    if (NON_TERRAIN_HINTS.test(L)) return [];
    return g.pts.filter((p) => isValidZ(p[2], zlo, zhi));
  }
  if (g.kind === 'point') {
    if (NON_TERRAIN_HINTS.test(L) || (cc && !CASS_POINT_CODES.has(cc))) return [];
    return g.pts.filter((p) => isValidZ(p[2], zlo, zhi));
  }
  if (g.kind === 'insert') {
    if (cc) { if (!CASS_POINT_CODES.has(cc)) return []; }
    else {
      if (NON_TERRAIN_HINTS.test(L)) return [];
      const hasAttr = Object.entries(g.attrs).some(([k, v]) => ELEV_ATTR_HINTS.test(k) && numericText(v, true) !== null);
      if (!(POINT_HINTS.test(L) || POINT_BLOCK_HINTS.test(g.block) || hasAttr)) return [];
    }
    const p = g.pts[0]; let z = p[2];
    if (!isValidZ(z, zlo, zhi)) {
      const cands = (attrTag && attrTag in g.attrs) ? [g.attrs[attrTag]] : Object.values(g.attrs);
      for (const v of cands) { const nv = numericText(v, true); if (nv !== null && isValidZ(nv, zlo, zhi)) { z = nv; break; } }
    }
    return isValidZ(z, zlo, zhi) ? [[p[0], p[1], z]] : [];
  }
  return [];
}

const splitLayers = (s) => (s ? s.split(',').map((x) => x.trim()).filter(Boolean) : null);
const layerMatch = (layer, wanted) => {
  if (!wanted) return true;
  const ul = layer.toUpperCase();
  return wanted.some((w) => ul === w.toUpperCase() || (w.endsWith('*') && ul.startsWith(w.slice(0, -1).toUpperCase())));
};

function resamplePolyline(pts, step) {
  if (pts.length <= 1) return pts.slice();
  const out = [pts[0]]; let last = pts[0]; const minD = step * 0.6;
  for (let i = 1; i < pts.length; i++) {
    const b = pts[i], d = Math.hypot(b[0] - last[0], b[1] - last[1]);
    if (d < minD) continue;
    const k = Math.floor(d / step);
    for (let j = 1; j <= k; j++) {
      const t = j / (k + 1);
      out.push([last[0] + (b[0] - last[0]) * t, last[1] + (b[1] - last[1]) * t, last[2] + (b[2] - last[2]) * t]);
    }
    out.push(b); last = b;
  }
  if (out[out.length - 1] !== pts[pts.length - 1]) out.push(pts[pts.length - 1]);
  return out;
}

const pct = (arr, p) => arr.length ? arr[Math.min(arr.length - 1, Math.max(0, Math.floor(arr.length * p)))] : 0;

function filterOutliers(contours, points) {
  const all = [];
  for (const c of contours) for (const p of c.pts) all.push(p);
  for (const p of points) all.push(p);
  if (all.length < 10) return { contours, points, bad: [], stats: { xy: 0, zg: 0, zl: 0 } };
  const xs = all.map((p) => p[0]).sort((a, b) => a - b);
  const ys = all.map((p) => p[1]).sort((a, b) => a - b);
  const zs = all.map((p) => p[2]).sort((a, b) => a - b);
  const x01 = pct(xs, 0.01), x99 = pct(xs, 0.99), y01 = pct(ys, 0.01), y99 = pct(ys, 0.99);
  const span = Math.max(x99 - x01, y99 - y01, 100);
  const xlo = x01 - 2.5 * span, xhi = x99 + 2.5 * span, ylo = y01 - 2.5 * span, yhi = y99 + 2.5 * span;
  const z01 = pct(zs, 0.01), z25 = pct(zs, 0.25), z75 = pct(zs, 0.75), z99 = pct(zs, 0.99);
  const iqr = Math.max(z75 - z25, 5), zRange = Math.max(z99 - z01, 10);
  const zgLo = z01 - 2 * iqr, zgHi = z99 + 2 * iqr;

  let xy = 0, zg = 0, zl = 0;
  const kc = [], kp = [], bad = [];
  for (const c of contours) {
    const p0 = c.pts[0];
    if (p0[0] < xlo || p0[0] > xhi || p0[1] < ylo || p0[1] > yhi) { xy++; continue; }
    if (c.z < zgLo || c.z > zgHi) { zg++; continue; }
    kc.push(c);
  }
  for (const p of points) {
    if (p[0] < xlo || p[0] > xhi || p[1] < ylo || p[1] > yhi) { xy++; bad.push(p); continue; }
    if (p[2] < zgLo || p[2] > zgHi) { zg++; bad.push(p); continue; }
    kp.push(p);
  }
  // Local grid check
  const ref = [...kp];
  for (const c of kc) { const st = Math.max(1, Math.floor(c.pts.length / 8)); for (let i = 0; i < c.pts.length; i += st) ref.push(c.pts[i]); }
  let finalP = kp;
  if (ref.length >= 20 && kp.length) {
    let rx0 = Infinity, rx1 = -Infinity, ry0 = Infinity, ry1 = -Infinity;
    for (const p of ref) { if (p[0] < rx0) rx0 = p[0]; if (p[0] > rx1) rx1 = p[0]; if (p[1] < ry0) ry0 = p[1]; if (p[1] > ry1) ry1 = p[1]; }
    const cell = Math.max((rx1 - rx0) / 30, (ry1 - ry0) / 30, 20);
    const grid = new Map();
    for (const p of ref) {
      const k = `${Math.floor(p[0] / cell)},${Math.floor(p[1] / cell)}`;
      if (!grid.has(k)) grid.set(k, []);
      grid.get(k).push(p[2]);
    }
    const statsMap = new Map();
    for (const key of grid.keys()) {
      const [gx, gy] = key.split(',').map(Number);
      const nb = [];
      for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) {
        const arr = grid.get(`${gx + dx},${gy + dy}`);
        if (arr) for (const v of arr) nb.push(v);
      }
      if (nb.length >= 6) {
        nb.sort((a, b) => a - b);
        const med = nb[nb.length >> 1];
        const mads = nb.map((v) => Math.abs(v - med)).sort((a, b) => a - b);
        statsMap.set(key, [med, mads[mads.length >> 1]]);
      }
    }
    const floorT = Math.max(25, 0.35 * zRange);
    finalP = [];
    for (const p of kp) {
      const st = statsMap.get(`${Math.floor(p[0] / cell)},${Math.floor(p[1] / cell)}`);
      if (st && Math.abs(p[2] - st[0]) > Math.max(6 * st[1], floorT)) { zl++; bad.push(p); continue; }
      finalP.push(p);
    }
  }
  return { contours: kc, points: finalP, bad, stats: { xy, zg, zl } };
}

function pointInPoly(x, y, poly) {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const xi = poly[i][0], yi = poly[i][1], xj = poly[j][0], yj = poly[j][1];
    if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / ((yj - yi) || 1e-12) + xi) inside = !inside;
  }
  return inside;
}
function polyArea(poly) {
  let a = 0;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) a += poly[j][0] * poly[i][1] - poly[i][0] * poly[j][1];
  return Math.abs(a) * 0.5;
}

// Pure-Node PNG writer for --preview
function writePreviewPng(outPath, contours, points, rejected, buildings, bad, bbox) {
  const W = 1200, H = 900, pad = 40;
  const [minx, miny, maxx, maxy] = bbox;
  const dx = Math.max(maxx - minx, 1), dy = Math.max(maxy - miny, 1);
  const scale = Math.min((W - 2 * pad) / dx, (H - 2 * pad - 36) / dy);
  const ox = (W - dx * scale) / 2, oy = 36 + (H - 36 - dy * scale) / 2;
  const toPx = (x, y) => [Math.floor(ox + (x - minx) * scale), Math.floor(H - (oy - 36) - (y - miny) * scale)];
  const buf = Buffer.alloc(W * H * 3, 255);
  const setPx = (x, y, r, g, b) => { if (x >= 0 && x < W && y >= 0 && y < H) { const i = (y * W + x) * 3; buf[i] = r; buf[i + 1] = g; buf[i + 2] = b; } };
  const drawLine = (x0, y0, x1, y1, [r, g, b], thick = 1) => {
    let ddx = Math.abs(x1 - x0), ddy = Math.abs(y1 - y0), sx = x0 < x1 ? 1 : -1, sy = y0 < y1 ? 1 : -1, err = ddx - ddy;
    for (let s = 0; s < W + H; s++) {
      setPx(x0, y0, r, g, b);
      if (thick > 1) { setPx(x0 + 1, y0, r, g, b); setPx(x0, y0 + 1, r, g, b); }
      if (x0 === x1 && y0 === y1) break;
      const e2 = 2 * err;
      if (e2 > -ddy) { err -= ddy; x0 += sx; }
      if (e2 < ddx) { err += ddx; y0 += sy; }
    }
  };
  for (const pts of rejected.slice(0, 30000)) {
    const st = Math.max(1, Math.floor(pts.length / 200));
    for (let i = 0; i + st < pts.length; i += st) { const [x0, y0] = toPx(pts[i][0], pts[i][1]), [x1, y1] = toPx(pts[i + st][0], pts[i + st][1]); drawLine(x0, y0, x1, y1, [212, 218, 224], 1); }
  }
  for (const poly of buildings) for (let i = 0; i < poly.length; i++) {
    const a = poly[i], b = poly[(i + 1) % poly.length]; const [x0, y0] = toPx(a[0], a[1]), [x1, y1] = toPx(b[0], b[1]);
    drawLine(x0, y0, x1, y1, [235, 125, 30], 2);
  }
  for (const c of contours) {
    const col = c.major ? [12, 60, 105] : [45, 130, 195];
    for (let i = 1; i < c.pts.length; i++) { const [x0, y0] = toPx(c.pts[i - 1][0], c.pts[i - 1][1]), [x1, y1] = toPx(c.pts[i][0], c.pts[i][1]); drawLine(x0, y0, x1, y1, col, c.major ? 2 : 1); }
  }
  const pst = Math.max(1, Math.floor(points.length / 15000));
  for (let i = 0; i < points.length; i += pst) {
    const [x, y] = toPx(points[i][0], points[i][1]);
    for (let dy_ = -1; dy_ <= 1; dy_++) for (let dx_ = -1; dx_ <= 1; dx_++) setPx(x + dx_, y + dy_, 38, 158, 52);
  }
  for (const p of bad.slice(0, 500)) {
    const [x, y] = toPx(p[0], p[1]);
    for (let k = -4; k <= 4; k++) { setPx(x + k, y + k, 220, 38, 38); setPx(x + k, y - k, 220, 38, 38); }
  }
  // CRC32 + PNG encode
  const crcTbl = new Uint32Array(256);
  for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1); crcTbl[n] = c >>> 0; }
  const crc32 = (b) => { let c = 0xffffffff; for (let i = 0; i < b.length; i++) c = crcTbl[(c ^ b[i]) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const chunk = (tag, data) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(tag), data]);
    const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(body));
    return Buffer.concat([len, body, crc]);
  };
  const raw = Buffer.alloc(H * (1 + W * 3));
  for (let y = 0; y < H; y++) { raw[y * (1 + W * 3)] = 0; buf.copy(raw, y * (1 + W * 3) + 1, y * W * 3, (y + 1) * W * 3); }
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(W, 0); ihdr.writeUInt32BE(H, 4); ihdr[8] = 8; ihdr[9] = 2;
  const png = Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
  fs.mkdirSync(path.dirname(path.resolve(outPath)), { recursive: true });
  fs.writeFileSync(outPath, png);
}

// ---------------- Pipeline ----------------
function classifyAll(ents, zlo, zhi, opts) {
  const { cl, pl, tl, bl, pbl, ol, exclude, attrTag } = opts;
  const auto = !(cl || pl || tl);
  const parsed = [], candZs = [];
  for (const e of ents) {
    if (exclude && layerMatch(e.layer, exclude)) continue;
    const g = entityGeometry(e);
    if (!g) continue;
    const feat = (g.kind === 'line' && g.pts.length >= 2) ? lineFeatures(g.pts, g.closed) : null;
    parsed.push([e, g, feat]);
    if (feat && feat.constZ && isValidZ(feat.z, zlo, zhi)) {
      const cc = cassCode(e.codes).split('-')[0];
      if (CASS_CONTOUR_CODES.has(cc) || (!cc && feat.smooth && feat.rightAngles === 0 && !NON_TERRAIN_HINTS.test(e.layer))) candZs.push(feat.z);
    }
  }
  const [exactDt, nomDt] = estimateInterval(candZs);
  const contours = [], points = [], texts = [], bpolys = [], btexts = [], rejected = [], allLabels = [];
  const overlayMap = new Map(), layerDec = new Map();
  const bump = (L, k, d = 1) => { if (!layerDec.has(L)) layerDec.set(L, {}); const m = layerDec.get(L); m[k] = (m[k] || 0) + d; };

  for (const [e, g, feat] of parsed) {
    const L = e.layer;
    if (ol && layerMatch(L, ol)) {
      if (g.kind === 'line' && g.pts.length >= 2) {
        const pts = g.closed ? [...g.pts, g.pts[0]] : g.pts;
        if (!overlayMap.has(L)) overlayMap.set(L, []);
        overlayMap.get(L).push(pts);
        bump(L, 'overlay');
      }
      continue;
    }
    const isP = Boolean(pbl && layerMatch(L, pbl)), isE = Boolean(bl && layerMatch(L, bl));
    if (isP || isE) {
      if (g.kind === 'line' && g.pts.length >= 3 && (g.closed || (g.pts.length > 3 && g.pts[0][0] === g.pts[g.pts.length - 1][0] && g.pts[0][1] === g.pts[g.pts.length - 1][1]))) {
        bpolys.push([g.pts, isP ? 'planned' : 'existing']); bump(L, 'building');
      } else if (g.kind === 'text') btexts.push([g.pts[0][0], g.pts[0][1], g.text.replace(MTEXT_FMT, '').trim()]);
      continue;
    }
    if (g.kind === 'line' && feat) {
      if (cl) {
        if (layerMatch(L, cl)) {
          if (g.pts.every((p) => isValidZ(p[2], zlo, zhi))) {
            const pts = g.closed ? [...g.pts, g.pts[0]] : g.pts;
            contours.push({ pts, z: pts[0][2], major: CASS_MAJOR_CODES.has(cassCode(e.codes).split('-')[0]), layer: L });
            bump(L, 'contour');
          }
        } else rejected.push(g.pts);
      } else if (auto) {
        const [sc, maj] = scoreContourLine(e, feat, exactDt, false);
        if (sc >= 3 && isValidZ(feat.z, zlo, zhi)) {
          const pts = g.closed ? [...g.pts, g.pts[0]] : g.pts;
          contours.push({ pts, z: feat.z, major: maj, layer: L });
          bump(L, 'contour');
        } else { rejected.push(g.pts); bump(L, 'rejected_line'); }
      }
    } else if (g.kind === 'point' || g.kind === 'points' || g.kind === 'insert') {
      if (pl) {
        if (layerMatch(L, pl)) {
          for (const p of g.pts) {
            let z = p[2];
            if (g.kind === 'insert' && !isValidZ(z, zlo, zhi)) {
              const cands = (attrTag && attrTag in g.attrs) ? [g.attrs[attrTag]] : Object.values(g.attrs);
              for (const v of cands) { const nv = numericText(v, true); if (nv !== null && isValidZ(nv, zlo, zhi)) { z = nv; break; } }
            }
            if (isValidZ(z, zlo, zhi)) { points.push([p[0], p[1], z]); bump(L, 'point'); }
          }
        }
      } else if (auto) {
        const pts = classifyPoint(e, g, zlo, zhi, attrTag);
        if (pts.length) { for (const p of pts) points.push(p); bump(L, 'point', pts.length); }
      }
    } else if (g.kind === 'text') {
      const v = numericText(g.text, true);
      if (v !== null && isValidZ(v, zlo, zhi)) {
        allLabels.push([g.pts[0][0], g.pts[0][1], v, L]);
        if (tl && layerMatch(L, tl)) { texts.push([g.pts[0][0], g.pts[0][1], v]); bump(L, 'text_pt'); }
      }
    }
  }
  if (auto && !contours.length && !points.length) {
    for (const [x, y, v, L] of allLabels) if (POINT_HINTS.test(L)) { texts.push([x, y, v]); bump(L, 'text_pt'); }
  }
  for (const t of texts) points.push(t);
  return { contours, points, bpolys, btexts, overlayMap, rejected, exactDt, nomDt, layerDec };
}

function cmdInspect(filePath, asJson) {
  const { entities, header } = readEntities(filePath);
  const res = classifyAll(entities, -500, 9000, {});
  const layers = new Map();
  for (const e of entities) {
    if (!layers.has(e.layer)) layers.set(e.layer, { count: 0, types: {}, closed: 0 });
    const L = layers.get(e.layer);
    L.count++; L.types[e.type] = (L.types[e.type] || 0) + 1;
    const g = entityGeometry(e);
    if (g && g.closed) L.closed++;
  }
  const sugg = { contour: [], point: [], text: [], building: [] };
  const rows = [];
  for (const [name, L] of [...layers.entries()].sort((a, b) => b[1].count - a[1].count)) {
    const d = res.layerDec.get(name) || {};
    const roles = [];
    if (d.contour) { roles.push(`contour(${d.contour})`); sugg.contour.push(name); }
    if (d.point) { roles.push(`point(${d.point})`); sugg.point.push(name); }
    if (d.text_pt) { roles.push(`text(${d.text_pt})`); sugg.text.push(name); }
    if (L.closed >= 1 && BUILDING_HINTS.test(name)) { roles.push('building'); sugg.building.push(name); }
    rows.push({ layer: name, types: L.types, auto_pick: roles, rejected_lines: d.rejected_line || 0 });
  }
  if (asJson) { console.log(JSON.stringify({ file: path.basename(filePath), header, inferred_interval: res.nomDt, layers: rows, suggested: sugg }, null, 1)); return; }
  console.log(`文件 ${path.basename(filePath)}  版本 ${header.version}  编码 ${header.encoding}  实体 ${entities.length}  推测等高距=${res.nomDt}`);
  for (const r of rows) {
    const pick = r.auto_pick.length ? r.auto_pick.join(',') : (r.rejected_lines ? `(已排除${r.rejected_lines}条非地形线)` : '-');
    console.log(`  ${r.layer.padEnd(20)} ${pick}`);
  }
  console.log(`\n自动模式将采用: 等高线 ${res.contours.length} 条  高程点 ${res.points.length} 个  已排除非地形线 ${res.rejected.length} 条`);
}

function cmdBuild(a) {
  const { entities } = readEntities(a.dxf);
  const initLo = a.unitScale == null ? Math.min(a.zmin, -500000) : a.zmin / Math.max(Math.abs(a.unitScale), 1e-9);
  const initHi = a.unitScale == null ? Math.max(a.zmax, 9000000) : a.zmax / Math.max(Math.abs(a.unitScale), 1e-9);
  const res = classifyAll(entities, initLo, initHi, {
    cl: splitLayers(a.contourLayers), pl: splitLayers(a.pointLayers), tl: splitLayers(a.textLayers),
    bl: splitLayers(a.buildingLayers), pbl: splitLayers(a.plannedBuildingLayers),
    ol: splitLayers(a.overlayLayers), exclude: splitLayers(a.excludeLayers), attrTag: a.elevAttr,
  });
  let { contours, points, bpolys, btexts, overlayMap, rejected } = res;
  if (!contours.length && points.length < 3) {
    console.error('ERROR: no elevation data found. Run `inspect` and pass --contour-layers / --point-layers / --text-layers.');
    process.exit(1);
  }
  // Auto mm -> m detection
  let unitScale = a.unitScale;
  if (unitScale == null) {
    let rx0 = Infinity, rx1 = -Infinity, ry0 = Infinity, ry1 = -Infinity, rz0 = Infinity, rz1 = -Infinity;
    for (const c of contours) for (const p of c.pts.slice(0, 2)) { rx0 = Math.min(rx0, p[0]); rx1 = Math.max(rx1, p[0]); ry0 = Math.min(ry0, p[1]); ry1 = Math.max(ry1, p[1]); rz0 = Math.min(rz0, p[2]); rz1 = Math.max(rz1, p[2]); }
    for (const p of points.slice(0, 2000)) { rx0 = Math.min(rx0, p[0]); rx1 = Math.max(rx1, p[0]); ry0 = Math.min(ry0, p[1]); ry1 = Math.max(ry1, p[1]); rz0 = Math.min(rz0, p[2]); rz1 = Math.max(rz1, p[2]); }
    if ((res.nomDt && res.nomDt >= 100) || ((rz1 - rz0) > 5000 && Math.max(rx1 - rx0, ry1 - ry0) > 200000)) {
      unitScale = 0.001;
      console.log(`    单位自动识别: 毫米图 -> 自动缩放 ×0.001 转为米`);
    } else unitScale = 1.0;
  }
  if (Math.abs(unitScale - 1) > 1e-9) {
    const s = unitScale;
    for (const c of contours) { c.pts = c.pts.map((p) => [p[0] * s, p[1] * s, p[2] * s]); c.z *= s; }
    points = points.map((p) => [p[0] * s, p[1] * s, p[2] * s]);
    bpolys = bpolys.map(([poly, k]) => [poly.map((p) => [p[0] * s, p[1] * s, p[2] * s]), k]);
    btexts = btexts.map(([x, y, t]) => [x * s, y * s, t]);
    for (const [L, lns] of overlayMap) overlayMap.set(L, lns.map((ln) => ln.map((p) => [p[0] * s, p[1] * s, p[2] * s])));
    rejected = rejected.map((ln) => ln.map((p) => [p[0] * s, p[1] * s, p[2] * s]));
  }
  contours = contours.filter((c) => c.z >= a.zmin && c.z <= a.zmax);
  points = points.filter((p) => p[2] >= a.zmin && p[2] <= a.zmax);

  let bad = [], outStats = { xy: 0, zg: 0, zl: 0 };
  if (!a.noOutlierFilter) {
    const f = filterOutliers(contours, points);
    contours = f.contours; points = f.points; bad = f.bad; outStats = f.stats;
  }

  let minx = Infinity, maxx = -Infinity, miny = Infinity, maxy = -Infinity;
  for (const c of contours) for (const p of c.pts) { if (p[0] < minx) minx = p[0]; if (p[0] > maxx) maxx = p[0]; if (p[1] < miny) miny = p[1]; if (p[1] > maxy) maxy = p[1]; }
  for (const p of points) { if (p[0] < minx) minx = p[0]; if (p[0] > maxx) maxx = p[0]; if (p[1] < miny) miny = p[1]; if (p[1] > maxy) maxy = p[1]; }
  const diag = Math.hypot(maxx - minx, maxy - miny) || 1;

  let step = a.step || diag / 500, samples = [];
  for (let it = 0; it < 8; it++) {
    samples = points.slice();
    for (const c of contours) for (const p of resamplePolyline(c.pts, step)) samples.push(p);
    if (samples.length <= a.maxPoints || a.step) break;
    step *= Math.sqrt(samples.length / a.maxPoints) * 1.15;
  }
  const cell = step / 3, seen = new Map();
  for (const p of samples) {
    const k = `${Math.round(p[0] / cell)},${Math.round(p[1] / cell)}`;
    if (!seen.has(k)) seen.set(k, p);
  }
  samples = [...seen.values()];
  if (samples.length > a.maxPoints) {
    const stride = samples.length / a.maxPoints, thin = [];
    for (let i = 0; i < a.maxPoints; i++) thin.push(samples[Math.floor(i * stride)]);
    samples = thin;
  }
  const ox = Math.round(((minx + maxx) / 2) / 10) * 10;
  const oy = Math.round(((miny + maxy) / 2) / 10) * 10;
  let zmin_ = Infinity, zmax_ = -Infinity;
  for (const p of samples) { if (p[2] < zmin_) zmin_ = p[2]; if (p[2] > zmax_) zmax_ = p[2]; }
  const [exactDt, nomDt] = estimateInterval(contours.map((c) => c.z));

  const FLOOR_RE = /(\d{1,3})\s*(?:层|F)?$/i;
  const outBuildings = [], validBpolys = [];
  for (const [rawPoly, bkind] of bpolys) {
    const poly = (rawPoly[0][0] === rawPoly[rawPoly.length - 1][0] && rawPoly[0][1] === rawPoly[rawPoly.length - 1][1]) ? rawPoly.slice(0, -1) : rawPoly;
    if (poly.length < 3 || polyArea(poly) < a.minBuildingArea) continue;
    validBpolys.push(poly);
    let h = a.buildingHeight, bname = '';
    let bx0 = Infinity, bx1 = -Infinity, by0 = Infinity, by1 = -Infinity;
    for (const p of poly) { if (p[0] < bx0) bx0 = p[0]; if (p[0] > bx1) bx1 = p[0]; if (p[1] < by0) by0 = p[1]; if (p[1] > by1) by1 = p[1]; }
    for (const [tx, ty, t] of btexts) {
      if (tx >= bx0 && tx <= bx1 && ty >= by0 && ty <= by1 && pointInPoly(tx, ty, poly)) {
        if (!bname) bname = t;
        const m = t.match(FLOOR_RE);
        if (m && +m[1] > 0 && +m[1] < 200) { h = +m[1] * a.floorHeight; break; }
      }
    }
    const flat = []; for (const p of poly) flat.push(+(p[0] - ox).toFixed(2), +(p[1] - oy).toFixed(2));
    outBuildings.push({ pts: flat, height: +h.toFixed(2), kind: bkind, name: bname });
  }

  const outOverlays = [], ovStep = Math.max(diag / 600, 2);
  let ovIdx = 0;
  for (const [L, lns] of overlayMap) {
    const outLns = [];
    for (const ln of lns) {
      const flat = []; for (const p of resamplePolyline(ln, ovStep)) flat.push(+(p[0] - ox).toFixed(2), +(p[1] - oy).toFixed(2));
      if (flat.length >= 4) outLns.push(flat);
    }
    if (outLns.length) outOverlays.push({ layer: L, color: OVERLAY_COLORS[ovIdx++ % OVERLAY_COLORS.length], lines: outLns });
  }

  if (a.preview) writePreviewPng(a.preview, contours, points, rejected, validBpolys, bad, [minx, miny, maxx, maxy]);

  const flatPts = [];
  for (const p of samples) flatPts.push(+(p[0] - ox).toFixed(3), +(p[1] - oy).toFixed(3), +p[2].toFixed(3));
  const name = a.title || path.basename(a.dxf, path.extname(a.dxf));
  const data = {
    version: 2,
    meta: {
      name, source: path.basename(a.dxf), units: 'm', unitScale,
      origin: [ox, oy, 0], bboxLocal: [+(minx - ox).toFixed(3), +(miny - oy).toFixed(3), +(maxx - ox).toFixed(3), +(maxy - oy).toFixed(3)],
      bboxWorld: [minx, miny, maxx, maxy], zmin: zmin_, zmax: zmax_, contourInterval: nomDt,
      counts: { points: samples.length, contours: contours.length, spotHeights: points.length, buildings: outBuildings.length, overlays: outOverlays.length },
    },
    options: { exaggeration: a.exaggeration, maxEdge: a.maxEdge },
    points: flatPts, contours: [], buildings: outBuildings, overlays: outOverlays,
  };

  const out = a.output || path.join(path.dirname(a.dxf), path.basename(a.dxf, path.extname(a.dxf)) + '_3d.html');
  if (a.json) fs.writeFileSync(a.json, JSON.stringify(data), 'utf8');
  const tpl = fs.readFileSync(path.join(ASSETS, 'template.html'), 'utf8');
  const bundle = fs.readFileSync(path.join(ASSETS, 'viewer.bundle.js'), 'utf8');
  const js = JSON.stringify(data).replace(/<\//g, '<\\/');
  const safeTitle = name.replace(/&/g, '&amp;').replace(/</g, '&lt;');
  const [pA, rest] = tpl.split('__TERRAIN_DATA__');
  const [pB, pC] = rest.split('__VIEWER_BUNDLE__');
  fs.mkdirSync(path.dirname(path.resolve(out)), { recursive: true });
  fs.writeFileSync(out, pA.replace('__TITLE__', safeTitle) + js + pB + bundle + pC, 'utf8');

  console.log(`OK  ${out}`);
  console.log(`    采样点 ${samples.length.toLocaleString()}  (等高线 ${contours.length.toLocaleString()} 条, 高程点 ${points.length.toLocaleString()}, 已排除非地形线 ${rejected.length.toLocaleString()}, 步长 ${step.toFixed(2)} m)`);
  console.log(`    高程 ${zmin_.toFixed(2)} ~ ${zmax_.toFixed(2)} m   范围 ${(maxx - minx).toFixed(1)} × ${(maxy - miny).toFixed(1)} m   等高距 ${nomDt}`);
  console.log(`    建筑 ${outBuildings.length}   规划贴地图层 ${outOverlays.length}   原点偏移 (${ox}, ${oy})   文件 ${(fs.statSync(out).size / 1e6).toFixed(1)} MB`);
  const dropped = outStats.xy + outStats.zg + outStats.zl;
  if (dropped) console.log(`    离群过滤: 剔除 ${dropped} 个异常 (平面 ${outStats.xy}, 全局Z ${outStats.zg}, 局部尖刺 ${outStats.zl})`);
}

// ---------------- CLI ----------------
function parseCli(argv) {
  const cmd = argv[0];
  if (cmd !== 'inspect' && cmd !== 'build') {
    console.error('Usage: node dxf_terrain.mjs <inspect|build> <file.dxf|dwg> [options]');
    process.exit(1);
  }
  const a = {
    cmd, dxf: null, output: null, preview: null, json: null, title: null,
    contourLayers: null, pointLayers: null, textLayers: null, buildingLayers: null,
    plannedBuildingLayers: null, overlayLayers: null, excludeLayers: null, elevAttr: null,
    unitScale: null, noOutlierFilter: false, zmin: -500, zmax: 9000, step: null,
    maxPoints: 250000, maxEdge: null, exaggeration: 1.0, buildingHeight: 9.0, floorHeight: 3.0, minBuildingArea: 4.0,
    asJson: false,
  };
  const map = {
    '-o': 'output', '--output': 'output', '--preview': 'preview', '--json': 'json', '--title': 'title',
    '--contour-layers': 'contourLayers', '--point-layers': 'pointLayers', '--text-layers': 'textLayers',
    '--building-layers': 'buildingLayers', '--planned-building-layers': 'plannedBuildingLayers',
    '--overlay-layers': 'overlayLayers', '--exclude-layers': 'excludeLayers', '--elev-attr': 'elevAttr',
  };
  const numMap = {
    '--unit-scale': 'unitScale', '--zmin': 'zmin', '--zmax': 'zmax', '--step': 'step',
    '--max-points': 'maxPoints', '--max-edge': 'maxEdge', '--exaggeration': 'exaggeration',
    '--building-height': 'buildingHeight', '--floor-height': 'floorHeight', '--min-building-area': 'minBuildingArea',
  };
  for (let i = 1; i < argv.length; i++) {
    const k = argv[i];
    if (k === '--json' && cmd === 'inspect') { a.asJson = true; continue; }
    if (k === '--no-outlier-filter') { a.noOutlierFilter = true; continue; }
    if (k in map) { a[map[k]] = argv[++i]; continue; }
    if (k in numMap) { a[numMap[k]] = parseFloat(argv[++i]); continue; }
    if (!k.startsWith('-') && !a.dxf) a.dxf = k;
  }
  if (!a.dxf) { console.error('Missing DXF/DWG path'); process.exit(1); }
  return a;
}

const args = parseCli(process.argv.slice(2));
if (args.cmd === 'inspect') cmdInspect(args.dxf, args.asJson);
else cmdBuild(args);
