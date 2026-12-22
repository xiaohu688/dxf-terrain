// DXF Terrain 3D viewer — bundled into assets/viewer.bundle.js (IIFE).
// Coordinate mapping: DXF X(east) -> three.x, DXF Y(north) -> -three.z, DXF Z(up) -> three.y.
import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import Delaunator from 'delaunator';

const D = window.TERRAIN_DATA;
if (!D) throw new Error('TERRAIN_DATA missing');

const origin = D.meta.origin || [0, 0, 0];
const MODE_ID = { forest: 0, elev: 1, gray: 2 };
const state = {
  exaggeration: (D.options && D.options.exaggeration) || 1,
  colorMode: 'forest',
  showContours: false, // off in forest mode for clean realistic look; auto-enabled on elevation modes
  showSkirt: false,    // organic floating terrain by default; toggleable sandbox base
  opacity: 1.0,
  mode: 'pick', // 'pick' | 'measure'
};

// ---------- procedural canopy texture (seamless 512x512, zero external files) ----------
function makeCanopyTexture() {
  const S = 512;
  let seed = 4242;
  const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  const c = document.createElement('canvas');
  c.width = c.height = S;
  const g = c.getContext('2d');
  g.fillStyle = '#747474';
  g.fillRect(0, 0, S, S);
  for (let i = 0; i < 2800; i++) {
    const x = rnd() * S, y = rnd() * S, r = 4.5 + rnd() * 9.5, l = 95 + rnd() * 110;
    for (const dx of [-S, 0, S]) for (const dy of [-S, 0, S]) {
      const px = x + dx, py = y + dy;
      if (px + r < 0 || px - r > S || py + r < 0 || py - r > S) continue;
      const grd = g.createRadialGradient(px - r * 0.35, py - r * 0.35, 0, px, py, r);
      grd.addColorStop(0, `rgb(${l},${l},${l})`);
      grd.addColorStop(0.68, `rgb(${l * 0.65},${l * 0.65},${l * 0.65})`);
      grd.addColorStop(1, 'rgba(22,22,22,0.92)');
      g.fillStyle = grd;
      g.beginPath(); g.arc(px, py, r, 0, Math.PI * 2); g.fill();
    }
  }
  const t = new THREE.CanvasTexture(c);
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  t.colorSpace = THREE.NoColorSpace;
  t.anisotropy = 8;
  return t;
}

// ---------- sky dome ----------
function makeSkyDome(sunDir, radius) {
  const mat = new THREE.ShaderMaterial({
    side: THREE.BackSide, depthWrite: false, fog: false,
    uniforms: { uSun: { value: sunDir.clone().normalize() } },
    vertexShader: 'varying vec3 vDir; void main(){ vDir = normalize(position); gl_Position = projectionMatrix * modelViewMatrix * vec4(position,1.0); }',
    fragmentShader: `
      uniform vec3 uSun; varying vec3 vDir;
      void main(){
        float h = clamp(vDir.y, -0.1, 1.0);
        vec3 horizon = vec3(0.82, 0.86, 0.89), zenith = vec3(0.32, 0.54, 0.80), ground = vec3(0.78, 0.82, 0.82);
        vec3 c = h > 0.0 ? mix(horizon, zenith, pow(h, 0.55)) : ground;
        float s = max(dot(normalize(vDir), uSun), 0.0);
        c += vec3(1.0, 0.92, 0.75) * (pow(s, 600.0) * 1.8 + pow(s, 8.0) * 0.14);
        gl_FragColor = vec4(c, 1.0);
        #include <colorspace_fragment>
      }`,
  });
  const m = new THREE.Mesh(new THREE.SphereGeometry(radius, 32, 16), mat);
  m.renderOrder = -10;
  m.frustumCulled = false;
  return m;
}

// ---------- renderer / scene ----------
const container = document.getElementById('app');
const renderer = new THREE.WebGLRenderer({ antialias: true, preserveDrawingBuffer: true });
renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
renderer.setSize(container.clientWidth, container.clientHeight);
renderer.toneMapping = THREE.ACESFilmicToneMapping;
renderer.toneMappingExposure = 1.08;
container.appendChild(renderer.domElement);

const bb = D.meta.bboxLocal;
const cx = (bb[0] + bb[2]) / 2, cy = (bb[1] + bb[3]) / 2;
const size = Math.max(bb[2] - bb[0], bb[3] - bb[1], 1);
const zmin = D.meta.zmin, zmax = D.meta.zmax, zr = Math.max(zmax - zmin, 1e-6);

const scene = new THREE.Scene();
scene.background = new THREE.Color(0xd5dee4);
scene.fog = new THREE.Fog(0xd5dee4, size * 3.0, size * 13.0);

const camera = new THREE.PerspectiveCamera(45, container.clientWidth / container.clientHeight, 0.1, 1e7);
const controls = new OrbitControls(camera, renderer.domElement);
controls.enableDamping = true;
controls.maxPolarAngle = Math.PI * 0.495;

const SUN_DIR = new THREE.Vector3(0.35, 0.78, 0.52).normalize();
const sky = makeSkyDome(SUN_DIR, size * 18);
scene.add(sky);

scene.add(new THREE.HemisphereLight(0xeef6ff, 0x5c6658, 1.05));
const sun = new THREE.DirectionalLight(0xfff8eb, 1.7);
scene.add(sun); scene.add(sun.target);
const fill = new THREE.DirectionalLight(0xcfe0f5, 0.4);
scene.add(fill); scene.add(fill.target);

const terrainRoot = new THREE.Group();
scene.add(terrainRoot);
const buildingRoot = new THREE.Group();
scene.add(buildingRoot);
const measureRoot = new THREE.Group();
terrainRoot.add(measureRoot);

// ---------- terrain mesh (outer-boundary concave hull peeling: zero interior holes) ----------
const P = D.points;
const n = P.length / 3;
const xy = new Float64Array(n * 2);
for (let i = 0; i < n; i++) { xy[2 * i] = P[3 * i]; xy[2 * i + 1] = P[3 * i + 1]; }
const del = new Delaunator(xy);
const tri = del.triangles;

function edgeLen(a, b) { const dx = xy[2 * a] - xy[2 * b], dy = xy[2 * a + 1] - xy[2 * b + 1]; return Math.hypot(dx, dy); }
let maxEdge = D.options && D.options.maxEdge;
if (!maxEdge) {
  const sample = [];
  const step = Math.max(1, Math.floor(tri.length / 3 / 20000));
  for (let t = 0; t < tri.length; t += 3 * step) sample.push(edgeLen(tri[t], tri[t + 1]));
  sample.sort((a, b) => a - b);
  const median = sample[Math.floor(sample.length / 2)] || 1;
  const p95 = sample[Math.floor(sample.length * 0.95)] || median;
  maxEdge = Math.max(median * 12, p95 * 3.5);
}
const nTri = tri.length / 3;
const half = del.halfedges;
const removed = new Uint8Array(nTri);
const inQueue = new Uint8Array(nTri);
const queue = [];
for (let t = 0; t < nTri; t++) {
  if (half[3 * t] === -1 || half[3 * t + 1] === -1 || half[3 * t + 2] === -1) { queue.push(t); inQueue[t] = 1; }
}
for (let qi = 0; qi < queue.length; qi++) {
  const t = queue[qi]; inQueue[t] = 0;
  if (removed[t]) continue;
  let peel = false;
  for (let k = 0; k < 3; k++) {
    const e = 3 * t + k, opp = half[e];
    if (opp === -1 || removed[(opp / 3) | 0]) {
      const a = tri[e], b = tri[k === 2 ? 3 * t : e + 1];
      if (edgeLen(a, b) > maxEdge) { peel = true; break; }
    }
  }
  if (!peel) continue;
  removed[t] = 1;
  for (let k = 0; k < 3; k++) {
    const opp = half[3 * t + k];
    if (opp !== -1) { const nt = (opp / 3) | 0; if (!removed[nt] && !inQueue[nt]) { queue.push(nt); inQueue[nt] = 1; } }
  }
}
const index = [];
for (let t = 0; t < nTri; t++) {
  if (!removed[t]) index.push(tri[3 * t], tri[3 * t + 2], tri[3 * t + 1]);
}

const pos = new Float32Array(n * 3);
for (let i = 0; i < n; i++) { pos[3 * i] = P[3 * i]; pos[3 * i + 1] = P[3 * i + 2]; pos[3 * i + 2] = -P[3 * i + 1]; }
const geo = new THREE.BufferGeometry();
geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
geo.setIndex(n > 65535 ? new THREE.Uint32BufferAttribute(index, 1) : new THREE.Uint16BufferAttribute(index, 1));
geo.computeVertexNormals();

// Per-vertex curvature (ridge > 0, valley < 0) via 4-pass Laplacian smoothing of Z
const smoothZ = new Float32Array(n);
for (let i = 0; i < n; i++) smoothZ[i] = P[3 * i + 2];
const accZ = new Float32Array(n);
const accC = new Uint16Array(n);
for (let pass = 0; pass < 4; pass++) {
  accZ.fill(0); accC.fill(0);
  for (let t = 0; t < index.length; t += 3) {
    const a = index[t], b = index[t + 1], c = index[t + 2];
    const za = smoothZ[a], zb = smoothZ[b], zc = smoothZ[c];
    accZ[a] += zb + zc; accC[a] += 2;
    accZ[b] += za + zc; accC[b] += 2;
    accZ[c] += za + zb; accC[c] += 2;
  }
  for (let i = 0; i < n; i++) if (accC[i]) smoothZ[i] = 0.5 * smoothZ[i] + 0.5 * (accZ[i] / accC[i]);
}
const curvAttr = new Float32Array(n);
for (let i = 0; i < n; i++) curvAttr[i] = P[3 * i + 2] - smoothZ[i];
geo.setAttribute('aCurv', new THREE.BufferAttribute(curvAttr, 1));
geo.setAttribute('aEarth', new THREE.BufferAttribute(new Float32Array(n), 1));
geo.setAttribute('aPad', new THREE.BufferAttribute(new Float32Array(n), 1));

function pickContourStep() {
  const dt = D.meta.contourInterval;
  if (dt && zr / dt <= 90) return dt;
  const target = zr / 35;
  for (const s of [0.5, 1, 2, 5, 10, 20, 50, 100]) if (s >= target) return s;
  return 100;
}
const cStep = pickContourStep();
const canopyTex = makeCanopyTexture();

// ---------- Terrain ShaderMaterial (shared by base terrain and high-res local grading patch) ----------
const terrainMat = new THREE.ShaderMaterial({
  side: THREE.DoubleSide, fog: true,
  polygonOffset: true, polygonOffsetFactor: 1, polygonOffsetUnits: 1,
  uniforms: THREE.UniformsUtils.merge([THREE.UniformsLib.fog, {
    uCanopy: { value: canopyTex },
    uMode: { value: 0 },
    uOpacity: { value: 1.0 },
    uSun: { value: SUN_DIR.clone() },
    uExag: { value: state.exaggeration },
    uMin: { value: zmin },
    uMax: { value: zmax },
    uContours: { value: 0.0 },
    uStep: { value: cStep },
    uSize: { value: size },
    uFadeDist: { value: Math.max(size * 2.2, 2400.0) },
    uClipBox: { value: new THREE.Vector4(0, 0, 0, 0) },
    uClipOn: { value: 0.0 },
    uIsGrading: { value: 0.0 },
  }]),
  vertexShader: `
    uniform float uExag;
    attribute float aCurv; attribute float aEarth; attribute float aPad;
    varying vec3 vN; varying float vH; varying vec3 vW; varying float vCurv; varying float vEarth; varying float vPad;
    #include <common>
    #include <fog_pars_vertex>
    void main() {
      vH = position.y;
      vCurv = aCurv; vEarth = aEarth; vPad = aPad;
      vN = normalize(vec3(normal.x, normal.y / max(uExag, 0.01), normal.z));
      vec4 wp = modelMatrix * vec4(position, 1.0);
      vW = wp.xyz;
      vec4 mvPosition = viewMatrix * wp;
      gl_Position = projectionMatrix * mvPosition;
      #include <fog_vertex>
    }`,
  fragmentShader: `
    uniform sampler2D uCanopy;
    uniform int uMode; uniform float uOpacity; uniform vec3 uSun;
    uniform float uMin; uniform float uMax; uniform float uContours; uniform float uStep; uniform float uSize; uniform float uFadeDist;
    uniform vec4 uClipBox; uniform float uClipOn; uniform float uIsGrading;
    varying vec3 vN; varying float vH; varying vec3 vW; varying float vCurv; varying float vEarth; varying float vPad;
    #include <fog_pars_fragment>

    float hash21(vec2 p) {
      p = fract(p * vec2(123.34, 456.21));
      p += dot(p, p + 45.32);
      return fract(p.x * p.y);
    }
    float vnoise(vec2 p) {
      vec2 i = floor(p), f = fract(p);
      f = f * f * (3.0 - 2.0 * f);
      float a = hash21(i), b = hash21(i + vec2(1.0, 0.0));
      float c = hash21(i + vec2(0.0, 1.0)), d = hash21(i + vec2(1.0, 1.0));
      return mix(mix(a, b, f.x), mix(c, d, f.x), f.y) * 2.0 - 1.0;
    }
    // 3-octave FBM normalized roughly to [-1, 1] with strong organic patch contrast
    float fbm(vec2 p) {
      return vnoise(p) * 0.55 + vnoise(p * 2.13 + 17.3) * 0.30 + vnoise(p * 4.71 + 5.7) * 0.15;
    }
    vec3 srgbToLinear(vec3 c) { return pow(max(c, vec3(0.0)), vec3(2.2)); }

    vec3 elevRamp(float t) {
      vec3 c0 = vec3(0.70, 0.86, 0.55), c1 = vec3(0.42, 0.70, 0.30), c2 = vec3(0.93, 0.83, 0.30);
      vec3 c3 = vec3(0.95, 0.52, 0.18), c4 = vec3(0.84, 0.20, 0.12), c5 = vec3(0.55, 0.05, 0.10);
      if (t < 0.2) return mix(c0, c1, t / 0.2);
      if (t < 0.4) return mix(c1, c2, (t - 0.2) / 0.2);
      if (t < 0.6) return mix(c2, c3, (t - 0.4) / 0.2);
      if (t < 0.8) return mix(c3, c4, (t - 0.6) / 0.2);
      return mix(c4, c5, (t - 0.8) / 0.2);
    }
    float contourLine(float stepV, float w) {
      float q = vH / stepV;
      float fw = max(fwidth(q), 1e-5);
      float d = abs(fract(q - 0.5) - 0.5) / fw;
      return 1.0 - clamp(d - w, 0.0, 1.0);
    }
    void main() {
      if (uClipOn > 0.5 && vW.x > uClipBox.x && vW.x < uClipBox.z && -vW.z > uClipBox.y && -vW.z < uClipBox.w) discard;
      vec3 n = normalize(vN);
      if (n.y < 0.0) n = -n;
      float t = clamp((vH - uMin) / max(uMax - uMin, 1e-5), 0.0, 1.0);
      vec3 albedo;
      vec3 shadeN = n;
      if (uMode == 0) {
        // Realistic aerial satellite subtropical forest (natural olive-pine tones + bump-shaded canopy + valley clearings)
        vec2 wp = vW.xz;
        float standScale = max(uSize * 0.09, 60.0);
        float stand = fbm(wp / standScale) * 1.45;
        float slopeDeg = degrees(acos(clamp(n.y, 0.0, 1.0)));
        float aspectS = clamp(n.z / max(length(n.xz), 1e-4), -1.0, 1.0);
        float curvN = clamp(vCurv / max((uMax - uMin) * 0.04, 1.5), -1.5, 1.5);

        // Desaturated earthy satellite forest palette (sRGB)
        vec3 deepPine   = vec3(34.0, 56.0, 32.0) / 255.0;   // #223820 shaded pine
        vec3 midForest  = vec3(62.0, 90.0, 44.0) / 255.0;   // #3e5a2c subtropical olive forest
        vec3 warmCanopy = vec3(112.0, 128.0, 64.0) / 255.0; // #708040 sunlit warm ridge olive
        float ft = clamp(0.46 + 0.34 * stand + 0.16 * curvN + 0.10 * aspectS, 0.0, 1.0);
        vec3 rgb = ft < 0.5 ? mix(deepPine, midForest, ft * 2.0) : mix(midForest, warmCanopy, (ft - 0.5) * 2.0);

        // Multi-scale canopy crown texture (visible both at overview and close-up)
        float tileFar = max(uSize * 0.045, 36.0);
        float tileNear = max(uSize * 0.014, 11.0);
        float cFar = texture2D(uCanopy, wp / tileFar).r;
        float cNear = texture2D(uCanopy, wp / tileNear + 0.37).r;
        float dist = length(cameraPosition - vW);
        float nearK = clamp(1.0 - dist / uFadeDist, 0.0, 1.0);
        float canopy = mix(cFar, mix(cFar, cNear, 0.55), nearK);
        // Subtle foliage bump-shading via screen-space derivatives of canopy texture
        vec3 bump = vec3(dFdx(canopy), 0.0, dFdy(canopy)) * (1.8 + 1.4 * nearK);
        shadeN = normalize(n + bump);
        rgb *= (0.72 + 0.56 * canopy);

        // Low flat valley floor -> warm muted yellow-green fields/grassland
        float flatMask = clamp((0.18 - t) / 0.18, 0.0, 1.0) * clamp((11.0 - slopeDeg) / 7.0, 0.0, 1.0);
        vec3 field = (vec3(154.0, 162.0, 104.0) / 255.0) * (0.92 + 0.16 * fbm(wp / 35.0));
        rgb = mix(rgb, field, flatMask * 0.80);

        // Warm earthy rock exposure on steep cliffs (>42 deg)
        float rockMask = clamp((slopeDeg - 42.0) / 20.0, 0.0, 0.55);
        vec3 rock = (vec3(132.0, 124.0, 108.0) / 255.0) * (0.85 + 0.30 * cNear);
        rgb = mix(rgb, rock, rockMask);

        // Valley ambient occlusion
        rgb *= clamp(1.0 + 0.14 * curvN, 0.74, 1.12);

        albedo = srgbToLinear(rgb);
        if (uContours > 0.5) {
          albedo *= 1.0 - 0.12 * contourLine(uStep, 0.15) - 0.24 * contourLine(uStep * 5.0, 0.45);
        }
      } else {
        albedo = (uMode == 1) ? elevRamp(t) : mix(vec3(0.26), vec3(0.86), t);
        if (uContours > 0.5) {
          albedo *= 1.0 - 0.18 * contourLine(uStep, 0.2) - 0.32 * contourLine(uStep * 5.0, 0.55);
        }
      }
      // Site grading cut / fill / pad surface coloring (seamless transition to untouched terrain)
      if (uIsGrading > 0.5) {
        float grain = texture2D(uCanopy, vW.xz / 9.0).r;
        float strata = 0.94 + 0.06 * sin(vH * 1.6 + sin(vW.x * 0.08) + sin(vW.z * 0.08));
        float cutM = smoothstep(0.12, 0.32, -vEarth);
        float fillM = smoothstep(0.12, 0.32, vEarth);
        float padM = smoothstep(0.35, 0.75, vPad);
        vec3 cutCol = srgbToLinear(vec3(204.0, 162.0, 102.0) / 255.0) * (0.88 + 0.24 * grain) * strata;
        vec3 fillCol = srgbToLinear(vec3(146.0, 136.0, 122.0) / 255.0) * (0.90 + 0.20 * grain);
        vec3 padCol = srgbToLinear(vec3(198.0, 195.0, 186.0) / 255.0) * (0.94 + 0.12 * grain);
        if (cutM > 0.01) { albedo = mix(albedo, cutCol, cutM); shadeN = n; }
        if (fillM > 0.01) { albedo = mix(albedo, fillCol, fillM); shadeN = n; }
        if (padM > 0.01) { albedo = mix(albedo, padCol, padM); shadeN = n; }
      }
      float ndl = max(dot(shadeN, normalize(uSun)), 0.0);
      vec3 skyL = vec3(0.58, 0.64, 0.72), gndL = vec3(0.32, 0.31, 0.26);
      vec3 light = mix(gndL, skyL, shadeN.y * 0.5 + 0.5) * 0.85 + vec3(1.0, 0.95, 0.86) * ndl * 1.28;
      gl_FragColor = vec4(albedo * light, uOpacity);
      #include <tonemapping_fragment>
      #include <colorspace_fragment>
      #include <fog_fragment>
    }`,
});
terrainMat.extensions = { derivatives: true };

const terrain = new THREE.Mesh(geo, terrainMat);
terrainRoot.add(terrain);

const wire = new THREE.Mesh(geo, new THREE.MeshBasicMaterial({ color: 0x000000, wireframe: true, transparent: true, opacity: 0.14 }));
wire.visible = false;
terrainRoot.add(wire);

// ---------- Colorbar legend ----------
const RAMPS_CSS = {
  elev: [[0, '#b2db8c'], [0.2, '#6bb24c'], [0.4, '#edd34c'], [0.6, '#f2852e'], [0.8, '#d6331f'], [1, '#8c0d1a']],
  gray: [[0, '#4a4a4a'], [1, '#f2f2f2']],
};
function updateColorbar() {
  const el = document.getElementById('colorbar');
  const stops = RAMPS_CSS[state.colorMode];
  if (!stops) { el.style.display = 'none'; return; }
  el.style.display = 'flex';
  const css = stops.map(([t, c]) => `${c} ${(t * 100).toFixed(0)}%`).join(', ');
  document.getElementById('cbGrad').style.background = `linear-gradient(to top, ${css})`;
  document.getElementById('cbTicks').innerHTML = [1, 0.75, 0.5, 0.25, 0].map((t) => `<span>${(zmin + zr * t).toFixed(1)}m</span>`).join('');
}
updateColorbar();

// ---------- optional sandbox skirt ----------
const skirtBaseZ = zmin - Math.max(zr * 0.14, size * 0.015);
const skirtMat = new THREE.MeshLambertMaterial({ color: 0x3f4752, side: THREE.DoubleSide });
function buildSkirt() {
  const sPos = [];
  for (let t = 0; t < nTri; t++) {
    if (removed[t]) continue;
    for (let k = 0; k < 3; k++) {
      const e = 3 * t + k, opp = half[e];
      if (opp === -1 || removed[(opp / 3) | 0]) {
        const a = tri[e], b = tri[k === 2 ? 3 * t : e + 1];
        const ax = P[3 * a], ay = -P[3 * a + 1], az = P[3 * a + 2];
        const bx = P[3 * b], by = -P[3 * b + 1], bz = P[3 * b + 2];
        sPos.push(ax, az, ay, bx, bz, by, bx, skirtBaseZ, by);
        sPos.push(ax, az, ay, bx, skirtBaseZ, by, ax, skirtBaseZ, ay);
      }
    }
  }
  const sg = new THREE.BufferGeometry();
  sg.setAttribute('position', new THREE.Float32BufferAttribute(sPos, 3));
  sg.computeVertexNormals();
  return new THREE.Mesh(sg, skirtMat);
}
const skirt = buildSkirt();
skirt.visible = state.showSkirt;
terrainRoot.add(skirt);

// ---------- fast 2D grid height sampling ----------
const raycaster = new THREE.Raycaster();
const G_N = 64;
const gMinX = bb[0], gMinY = bb[1];
const gCellX = Math.max((bb[2] - bb[0]) / G_N, 1e-3);
const gCellY = Math.max((bb[3] - bb[1]) / G_N, 1e-3);
const triGrid = Array.from({ length: G_N * G_N }, () => []);
for (let t = 0; t < index.length; t += 3) {
  const a = index[t], b = index[t + 1], c = index[t + 2];
  const ax = P[3 * a], ay = P[3 * a + 1], bx = P[3 * b], by = P[3 * b + 1], cx_ = P[3 * c], cy_ = P[3 * c + 1];
  const x0 = Math.max(0, Math.min(G_N - 1, Math.floor((Math.min(ax, bx, cx_) - gMinX) / gCellX)));
  const x1 = Math.max(0, Math.min(G_N - 1, Math.floor((Math.max(ax, bx, cx_) - gMinX) / gCellX)));
  const y0 = Math.max(0, Math.min(G_N - 1, Math.floor((Math.min(ay, by, cy_) - gMinY) / gCellY)));
  const y1 = Math.max(0, Math.min(G_N - 1, Math.floor((Math.max(ay, by, cy_) - gMinY) / gCellY)));
  for (let gx = x0; gx <= x1; gx++) {
    for (let gy = y0; gy <= y1; gy++) triGrid[gy * G_N + gx].push(t);
  }
}
function heightAtLocal(x, y) {
  const gx = Math.floor((x - gMinX) / gCellX), gy = Math.floor((y - gMinY) / gCellY);
  if (gx < 0 || gx >= G_N || gy < 0 || gy >= G_N) return null;
  const cell = triGrid[gy * G_N + gx];
  for (let k = 0; k < cell.length; k++) {
    const t = cell[k], a = index[t], b = index[t + 1], c = index[t + 2];
    const ax = P[3 * a], ay = P[3 * a + 1], bx = P[3 * b], by = P[3 * b + 1], cx_ = P[3 * c], cy_ = P[3 * c + 1];
    const v0x = cx_ - ax, v0y = cy_ - ay, v1x = bx - ax, v1y = by - ay, v2x = x - ax, v2y = y - ay;
    const d00 = v0x * v0x + v0y * v0y, d01 = v0x * v1x + v0y * v1y, d11 = v1x * v1x + v1y * v1y;
    const d20 = v2x * v0x + v2y * v0y, d21 = v2x * v1x + v2y * v1y;
    const denom = d00 * d11 - d01 * d01;
    if (Math.abs(denom) < 1e-12) continue;
    const u = (d11 * d20 - d01 * d21) / denom, v = (d00 * d21 - d01 * d20) / denom;
    if (u >= -1e-6 && v >= -1e-6 && u + v <= 1 + 1e-6) {
      return (1 - u - v) * P[3 * a + 2] + v * P[3 * b + 2] + u * P[3 * c + 2];
    }
  }
  return null;
}
function heightAt(X, Y) { return heightAtLocal(X - origin[0], Y - origin[1]); }

// ---------- draped overlay layers ----------
const overlayGroups = [];
const lift = Math.max(zr * 0.005, 0.25);
const EYE_ON = '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M1 12s4-7 11-7 11 7 11 7-4 7-11 7-11-7-11-7z"/><circle cx="12" cy="12" r="3"/></svg>';
const EYE_OFF = '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M17.9 17.9A10.9 10.9 0 0 1 12 19c-7 0-11-7-11-7a21.8 21.8 0 0 1 5.1-5.9M9.9 4.2A10.7 10.7 0 0 1 12 5c7 0 11 7 11 7a21.8 21.8 0 0 1-3.2 4.3M1 1l22 22"/></svg>';

function buildOverlays() {
  const listEl = document.getElementById('overlayList');
  if (!(D.overlays || []).length) return;
  listEl.innerHTML = '';
  for (const ov of D.overlays) {
    const grp = new THREE.Group();
    const segs = [];
    for (const ln of ov.lines) {
      for (let i = 0; i + 3 < ln.length; i += 2) {
        const x1 = ln[i], y1 = ln[i + 1], x2 = ln[i + 2], y2 = ln[i + 3];
        const z1 = heightAtLocal(x1, y1), z2 = heightAtLocal(x2, y2);
        if (z1 == null || z2 == null) continue;
        segs.push(x1, z1 + lift, -y1, x2, z2 + lift, -y2);
      }
    }
    if (segs.length) {
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.Float32BufferAttribute(segs, 3));
      grp.add(new THREE.LineSegments(g, new THREE.LineBasicMaterial({ color: ov.color, fog: false })));
      terrainRoot.add(grp);
      overlayGroups.push({ layer: ov.layer, group: grp });
      const row = document.createElement('div');
      row.className = 'layer-row';
      row.innerHTML = `<span class="dot" style="background:${ov.color}"></span><span class="nm">${ov.layer}</span><button class="eye" title="显示/隐藏">${EYE_ON}</button>`;
      const btn = row.querySelector('.eye');
      btn.addEventListener('click', () => {
        grp.visible = !grp.visible;
        row.classList.toggle('off', !grp.visible);
        btn.innerHTML = grp.visible ? EYE_ON : EYE_OFF;
      });
      listEl.appendChild(row);
    }
  }
}
buildOverlays();

// ---------- buildings ----------
const buildings = [];
const existingMat = new THREE.MeshLambertMaterial({ color: 0xe6e2d8, transparent: true, opacity: 0.88 });
const plannedMat = new THREE.MeshLambertMaterial({ color: 0x0a84ff });
const buildingEdgeMat = new THREE.LineBasicMaterial({ color: 0x475569, transparent: true, opacity: 0.6 });

function addBuilding(pts, opts = {}) {
  const off = opts.world ? origin : [0, 0];
  const lp = [];
  for (let i = 0; i < pts.length; i += 2) lp.push(pts[i] - off[0], pts[i + 1] - off[1]);
  const shape = new THREE.Shape();
  for (let i = 0; i < lp.length; i += 2) (i ? shape.lineTo(lp[i], lp[i + 1]) : shape.moveTo(lp[i], lp[i + 1]));
  const h = opts.height || 10;
  const g = new THREE.ExtrudeGeometry(shape, { depth: h, bevelEnabled: false });
  g.rotateX(-Math.PI / 2);
  let baseZ = opts.baseZ;
  if (baseZ == null) {
    let m = Infinity;
    for (let i = 0; i < lp.length; i += 2) { const z = heightAtLocal(lp[i], lp[i + 1]); if (z != null) m = Math.min(m, z); }
    baseZ = isFinite(m) ? m : zmin;
  }
  const kind = opts.kind || (opts.color ? 'planned' : 'existing');
  const mat = opts.color ? new THREE.MeshLambertMaterial({ color: opts.color }) : (kind === 'planned' ? plannedMat : existingMat);
  const mesh = new THREE.Mesh(g, mat);
  mesh.add(new THREE.LineSegments(new THREE.EdgesGeometry(g, 30), buildingEdgeMat));
  mesh.userData = { name: opts.name || (kind === 'planned' ? '规划建筑' : '现状建筑'), height: h, baseZ, kind };
  buildingRoot.add(mesh);
  const b = { mesh, baseZ };
  buildings.push(b); placeBuilding(b);
  return mesh;
}
function placeBuilding(b) { b.mesh.position.y = b.baseZ * state.exaggeration; }

function addModel(url, X, Y, opts = {}) {
  return new Promise((resolve, reject) => {
    new GLTFLoader().load(url, (gltf) => {
      const obj = gltf.scene;
      obj.scale.setScalar(opts.scale || 1);
      obj.rotation.y = THREE.MathUtils.degToRad(opts.rotation || 0);
      obj.position.x = X - origin[0];
      obj.position.z = -(Y - origin[1]);
      const baseZ = opts.baseZ != null ? opts.baseZ : (heightAt(X, Y) ?? zmin);
      obj.userData = { name: opts.name || 'GLB 模型', height: 0, baseZ, kind: 'planned' };
      buildingRoot.add(obj);
      const b = { mesh: obj, baseZ };
      buildings.push(b); placeBuilding(b);
      resolve(obj);
    }, undefined, reject);
  });
}
for (const b of D.buildings || []) addBuilding(b.pts, { height: b.height, name: b.name, kind: b.kind || 'existing' });

// ---------- camera animations ----------
let camAnim = null;
function startCamAnim(toPos, toTarget, ms = 600) {
  camAnim = { t0: performance.now(), ms, p0: camera.position.clone(), p1: toPos.clone(), g0: controls.target.clone(), g1: toTarget.clone() };
}
controls.addEventListener('start', () => { camAnim = null; });

function fitView() {
  const cz = (zmin + zmax) / 2 * state.exaggeration;
  controls.target.set(cx, cz, -cy);
  camera.position.set(cx + size * 0.35, cz + size * 0.68, -cy + size * 0.86);
  camera.near = size / 2000; camera.far = size * 40; camera.updateProjectionMatrix();
  sun.position.copy(SUN_DIR).multiplyScalar(size * 2).add(controls.target);
  sun.target.position.copy(controls.target);
  fill.position.set(cx + size * 0.8, cz + size * 0.5, -cy - size * 0.6);
  fill.target.position.copy(controls.target);
  controls.update();
}
function setExaggeration(v) {
  const oldTargetY = controls.target.y / state.exaggeration;
  state.exaggeration = v;
  terrainRoot.scale.y = v;
  terrainMat.uniforms.uExag.value = v;
  if (gradingMat) gradingMat.uniforms.uExag.value = v;
  terrainRoot.updateMatrixWorld(true);
  buildings.forEach(placeBuilding);
  controls.target.y = oldTargetY * v;
  controls.update();
}
function setOpacity(v) {
  state.opacity = v;
  for (const m of [terrainMat, gradingMat]) {
    if (!m) continue;
    m.uniforms.uOpacity.value = v;
    m.transparent = v < 1; m.depthWrite = v >= 1;
    m.side = v < 1 ? THREE.FrontSide : THREE.DoubleSide;
    m.needsUpdate = true;
  }
  skirtMat.transparent = v < 1; skirtMat.opacity = v; skirtMat.depthWrite = v >= 1; skirtMat.needsUpdate = true;
  document.getElementById('tbOpacity').classList.toggle('on', v < 1);
}
function setContours(on) {
  state.showContours = on;
  terrainMat.uniforms.uContours.value = on ? 1.0 : 0.0;
  if (gradingMat) gradingMat.uniforms.uContours.value = on ? 1.0 : 0.0;
  document.getElementById('swContours').classList.toggle('on', on);
}
terrainRoot.scale.y = state.exaggeration;
fitView();

// ---------- Site Grading & Cut/Fill Earthwork Engine ----------
let gradingMat = null;
let gradingMesh = null;
let gradeData = null; // { poly, cols, rows, cell, x0, y0, origZ, dist, inPoly, curv, padArea, minZ, maxZ }
let gradeDraft = [];  // [{x,y,z}, ...] while drawing
const gradePins = [];
const gradeDrawRoot = new THREE.Group();
terrainRoot.add(gradeDrawRoot);

function ptInPoly2D(x, y, poly) {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const xi = poly[i].x, yi = poly[i].y, xj = poly[j].x, yj = poly[j].y;
    if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / ((yj - yi) || 1e-12) + xi) inside = !inside;
  }
  return inside;
}
function distToPolyEdges(x, y, poly) {
  let best = Infinity;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const ax = poly[j].x, ay = poly[j].y, bx = poly[i].x, by = poly[i].y;
    const dx = bx - ax, dy = by - ay, l2 = dx * dx + dy * dy;
    const t = l2 < 1e-12 ? 0 : Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / l2));
    const d = Math.hypot(x - (ax + t * dx), y - (ay + t * dy));
    if (d < best) best = d;
  }
  return best;
}
function polyArea2D(poly) {
  let a = 0;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) a += poly[j].x * poly[i].y - poly[i].x * poly[j].y;
  return Math.abs(a) * 0.5;
}
function fmtVol(v) {
  return Math.abs(v) >= 10000 ? (v / 10000).toFixed(2) + ' 万m³' : Math.round(v).toLocaleString() + ' m³';
}
function clearGradeDraft() {
  gradeDraft = [];
  while (gradeDrawRoot.children.length) gradeDrawRoot.remove(gradeDrawRoot.children[0]);
  while (gradePins.length) scene.remove(gradePins.pop());
}
function clearGrading() {
  clearGradeDraft();
  if (gradingMesh) { terrainRoot.remove(gradingMesh); gradingMesh.geometry.dispose(); gradingMesh = null; }
  gradeData = null;
  terrainMat.uniforms.uClipOn.value = 0.0;
  document.getElementById('gradeBox').style.display = 'none';
}
function redrawGradeDraft() {
  while (gradeDrawRoot.children.length) gradeDrawRoot.remove(gradeDrawRoot.children[0]);
  if (gradeDraft.length < 2) return;
  const pts = [];
  for (let i = 0; i < gradeDraft.length - 1; i++) {
    const a = gradeDraft[i], b = gradeDraft[i + 1];
    const segs = Math.max(4, Math.ceil(Math.hypot(b.x - a.x, b.y - a.y) / 4));
    for (let k = 0; k < segs; k++) {
      const t0 = k / segs, t1 = (k + 1) / segs;
      const x0 = a.x + (b.x - a.x) * t0, y0 = a.y + (b.y - a.y) * t0;
      const x1 = a.x + (b.x - a.x) * t1, y1 = a.y + (b.y - a.y) * t1;
      const z0 = heightAtLocal(x0, y0) ?? a.z, z1 = heightAtLocal(x1, y1) ?? b.z;
      pts.push(x0, z0 + lift * 2.5, -y0, x1, z1 + lift * 2.5, -y1);
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pts, 3));
  gradeDrawRoot.add(new THREE.LineSegments(g, new THREE.LineBasicMaterial({ color: 0xf59e0b, fog: false })));
}
function addGradeDraftPt(x, y, z) {
  gradeDraft.push({ x, y, z });
  const m = new THREE.Mesh(new THREE.SphereGeometry(1, 14, 10), new THREE.MeshBasicMaterial({ color: gradeDraft.length === 1 ? 0x0a84ff : 0xf59e0b, depthTest: false }));
  m.renderOrder = 10; m.userData.screenPin = { x, y, z }; m.position.set(x, z * state.exaggeration, -y);
  scene.add(m); gradePins.push(m);
  redrawGradeDraft();
}

function initGradingFromPoly(poly, opts = {}) {
  clearGrading();
  if (poly.length < 3) return null;
  let pMinX = Infinity, pMaxX = -Infinity, pMinY = Infinity, pMaxY = -Infinity;
  let minZ = Infinity, maxZ = -Infinity, sumZ = 0, cntZ = 0;
  for (const p of poly) {
    pMinX = Math.min(pMinX, p.x); pMaxX = Math.max(pMaxX, p.x);
    pMinY = Math.min(pMinY, p.y); pMaxY = Math.max(pMaxY, p.y);
    const z = heightAtLocal(p.x, p.y);
    if (z != null) { minZ = Math.min(minZ, z); maxZ = Math.max(maxZ, z); sumZ += z; cntZ++; }
  }
  const pSpan = Math.max(pMaxX - pMinX, pMaxY - pMinY, 10);
  const margin = Math.min(Math.max(pSpan * 0.65, zr * 1.2, 35), size * 0.45);
  const x0 = Math.max(bb[0] + 0.5, pMinX - margin), x1 = Math.min(bb[2] - 0.5, pMaxX + margin);
  const y0 = Math.max(bb[1] + 0.5, pMinY - margin), y1 = Math.min(bb[3] - 0.5, pMaxY + margin);
  const spanX = x1 - x0, spanY = y1 - y0;
  const cell = Math.max(Math.max(spanX, spanY) / 150, 0.8);
  const cols = Math.max(8, Math.floor(spanX / cell) + 1);
  const rows = Math.max(8, Math.floor(spanY / cell) + 1);
  const N = cols * rows;

  const origZ = new Float32Array(N);
  const dist = new Float32Array(N);
  const inPoly = new Uint8Array(N);
  const valid = new Uint8Array(N);
  for (let r = 0; r < rows; r++) {
    const y = y0 + r * cell;
    for (let c = 0; c < cols; c++) {
      const x = x0 + c * cell, i = r * cols + c;
      const z = heightAtLocal(x, y);
      if (z != null) {
        origZ[i] = z; valid[i] = 1;
        if (ptInPoly2D(x, y, poly)) {
          inPoly[i] = 1; dist[i] = 0;
          minZ = Math.min(minZ, z); maxZ = Math.max(maxZ, z); sumZ += z; cntZ++;
        } else {
          dist[i] = distToPolyEdges(x, y, poly);
        }
      } else {
        origZ[i] = NaN;
      }
    }
  }
  if (!cntZ) return null;
  // Simple curvature for seamless forest shading on untouched border cells
  const curv = new Float32Array(N);
  for (let r = 1; r < rows - 1; r++) {
    for (let c = 1; c < cols - 1; c++) {
      const i = r * cols + c;
      if (!valid[i] || !valid[i - 1] || !valid[i + 1] || !valid[i - cols] || !valid[i + cols]) continue;
      curv[i] = origZ[i] - 0.25 * (origZ[i - 1] + origZ[i + 1] + origZ[i - cols] + origZ[i + cols]);
    }
  }

  // Build local grid BufferGeometry
  const gPos = new Float32Array(N * 3);
  for (let r = 0; r < rows; r++) {
    const y = y0 + r * cell;
    for (let c = 0; c < cols; c++) {
      const i = r * cols + c;
      gPos[3 * i] = x0 + c * cell;
      gPos[3 * i + 1] = valid[i] ? origZ[i] : zmin;
      gPos[3 * i + 2] = -y;
    }
  }
  const gIdx = [];
  for (let r = 0; r < rows - 1; r++) {
    for (let c = 0; c < cols - 1; c++) {
      const a = r * cols + c, b = a + 1, d = a + cols, e = d + 1;
      if (!valid[a] || !valid[b] || !valid[d] || !valid[e]) continue;
      gIdx.push(a, b, d, b, e, d);
    }
  }
  const gg = new THREE.BufferGeometry();
  gg.setAttribute('position', new THREE.BufferAttribute(gPos, 3));
  gg.setAttribute('aCurv', new THREE.BufferAttribute(curv, 1));
  gg.setAttribute('aEarth', new THREE.BufferAttribute(new Float32Array(N), 1));
  gg.setAttribute('aPad', new THREE.BufferAttribute(new Float32Array(N), 1));
  gg.setIndex(gIdx);

  if (!gradingMat) {
    gradingMat = terrainMat.clone();
    gradingMat.uniforms = THREE.UniformsUtils.clone(terrainMat.uniforms);
    gradingMat.uniforms.uCanopy.value = canopyTex;
    gradingMat.uniforms.uIsGrading.value = 1.0;
    gradingMat.uniforms.uClipOn.value = 0.0;
    gradingMat.extensions = { derivatives: true };
  }
  gradingMat.uniforms.uMode.value = terrainMat.uniforms.uMode.value;
  gradingMat.uniforms.uExag.value = state.exaggeration;
  gradingMat.uniforms.uContours.value = terrainMat.uniforms.uContours.value;
  gradingMat.uniforms.uOpacity.value = state.opacity;

  gradingMesh = new THREE.Mesh(gg, gradingMat);
  terrainRoot.add(gradingMesh);

  // Set base terrain clip box slightly inset by half a cell so edges stitch cleanly
  const eps = cell * 0.4;
  terrainMat.uniforms.uClipBox.value.set(x0 + eps, y0 + eps, x0 + (cols - 1) * cell - eps, y0 + (rows - 1) * cell - eps);
  terrainMat.uniforms.uClipOn.value = 1.0;

  gradeData = { poly, cols, rows, cell, x0, y0, origZ, dist, inPoly, valid, padArea: polyArea2D(poly), minZ, maxZ };

  // Populate UI controls
  const avgZ = +(opts.elev != null ? opts.elev : (sumZ / cntZ)).toFixed(1);
  const rLo = Math.floor(minZ - 15), rHi = Math.ceil(maxZ + 15);
  $('gElev').value = avgZ;
  $('gElevRange').min = rLo; $('gElevRange').max = rHi; $('gElevRange').value = avgZ;
  if (opts.cutSlope) $('gCutSlope').value = opts.cutSlope;
  if (opts.fillSlope) $('gFillSlope').value = opts.fillSlope;
  $('swGradeApply').classList.add('on');
  $('gradeBox').style.display = 'block';

  // Draw pad outline on top of graded surface
  return applyGrading(avgZ, parseFloat($('gCutSlope').value) || 1.0, parseFloat($('gFillSlope').value) || 1.5);
}

function evalEarthwork(H, cutRatio, fillRatio, writeMesh = true) {
  if (!gradeData) return null;
  const { cols, rows, cell, origZ, dist, inPoly, valid, padArea } = gradeData;
  const cellArea = cell * cell;
  let cutVol = 0, fillVol = 0, cutArea = 0, fillArea = 0, maxCut = 0, maxFill = 0;
  const gg = writeMesh && gradingMesh ? gradingMesh.geometry : null;
  const posArr = gg ? gg.attributes.position.array : null;
  const earthArr = gg ? gg.attributes.aEarth.array : null;
  const padArr = gg ? gg.attributes.aPad.array : null;

  for (let i = 0; i < origZ.length; i++) {
    if (!valid[i]) continue;
    const oz = origZ[i];
    let nz = oz, isPad = 0;
    if (inPoly[i]) {
      nz = H; isPad = 1;
    } else {
      const d = dist[i];
      const zCut = H + d / cutRatio;
      const zFill = H - d / fillRatio;
      if (zCut < oz) nz = zCut;
      else if (zFill > oz) nz = zFill;
    }
    const dz = nz - oz;
    if (dz < -0.01) {
      cutVol += -dz * cellArea; cutArea += cellArea; if (-dz > maxCut) maxCut = -dz;
    } else if (dz > 0.01) {
      fillVol += dz * cellArea; fillArea += cellArea; if (dz > maxFill) maxFill = dz;
    }
    if (gg) {
      posArr[3 * i + 1] = nz;
      earthArr[i] = dz;
      padArr[i] = isPad;
    }
  }
  if (gg) {
    gg.attributes.position.needsUpdate = true;
    gg.attributes.aEarth.needsUpdate = true;
    gg.attributes.aPad.needsUpdate = true;
    gg.computeVertexNormals();
  }
  return { H, cutVol, fillVol, net: cutVol - fillVol, padArea, cutArea, fillArea, maxCut, maxFill };
}

function applyGrading(H, cutRatio, fillRatio) {
  const s = evalEarthwork(H, Math.max(cutRatio, 0.05), Math.max(fillRatio, 0.05), true);
  if (!s) return null;
  const netLabel = s.net >= 0 ? `净挖 ${fmtVol(s.net)}` : `净填 ${fmtVol(-s.net)}`;
  $('gradeFacts').innerHTML =
    `<tr><td><span class="sw-dot" style="background:#cca266"></span>挖方量</td><td>${fmtVol(s.cutVol)}</td></tr>` +
    `<tr><td><span class="sw-dot" style="background:#92887a"></span>填方量</td><td>${fmtVol(s.fillVol)}</td></tr>` +
    `<tr><td>挖填净差</td><td>${netLabel}</td></tr>` +
    `<tr><td><span class="sw-dot" style="background:#c6c3ba"></span>平台面积</td><td>${Math.round(s.padArea).toLocaleString()} m²</td></tr>` +
    `<tr><td>挖 / 填面积</td><td>${Math.round(s.cutArea).toLocaleString()} / ${Math.round(s.fillArea).toLocaleString()} m²</td></tr>` +
    `<tr><td>最大挖深 / 填高</td><td>${s.maxCut.toFixed(1)} / ${s.maxFill.toFixed(1)} m</td></tr>`;
  return s;
}

function autoBalanceGrading() {
  if (!gradeData) return;
  const cR = Math.max(parseFloat($('gCutSlope').value) || 1.0, 0.05);
  const fR = Math.max(parseFloat($('gFillSlope').value) || 1.5, 0.05);
  let lo = gradeData.minZ - 5, hi = gradeData.maxZ + 5;
  for (let it = 0; it < 18; it++) {
    const mid = 0.5 * (lo + hi);
    const s = evalEarthwork(mid, cR, fR, false);
    if (s.cutVol > s.fillVol) lo = mid; else hi = mid;
  }
  const best = +((lo + hi) * 0.5).toFixed(2);
  $('gElev').value = best;
  $('gElevRange').value = best;
  return applyGrading(best, cR, fR);
}

// ---------- First-Person Person Walk Mode (小人第一视角漫游) ----------
const person = {
  active: false,       // currently in first-person camera
  placed: false,       // person stands on terrain (stays visible when toggled to overview via M)
  x: 0, y: 0, z: 0,    // local DXF x, y, foot z (unexaggerated)
  vy: 0,               // vertical jump velocity
  yaw: 0, pitch: 0,    // look angles (rad)
  speed: 3.0,          // human jogging speed ~3 m/s (Shift ~6 m/s, wheel adjusts 1..30)
  savedCam: null,      // { pos, target } to restore on exit
  lookDrag: null,
  keys: new Set(),
  avatar: null,        // 3D orange pegman shown in overview when M toggled
};

function makePersonAvatar() {
  const g = new THREE.Group();
  const mat = new THREE.MeshLambertMaterial({ color: 0xffb300 });
  const body = new THREE.Mesh(new THREE.CylinderGeometry(0.45, 0.35, 1.15, 12), mat);
  body.position.y = 0.65;
  const head = new THREE.Mesh(new THREE.SphereGeometry(0.36, 14, 10), mat);
  head.position.y = 1.52;
  g.add(body, head);
  g.visible = false;
  scene.add(g);
  return g;
}
person.avatar = makePersonAvatar();

function groundZAtLocal(lx, ly) {
  // Prefer graded surface if active and inside grading box
  if (gradingMesh && gradingMesh.visible && gradeData) {
    const { x0, y0, cell, cols, rows, valid } = gradeData;
    const fc = (lx - x0) / cell, fr = (ly - y0) / cell;
    if (fc >= 0 && fr >= 0 && fc < cols - 1 && fr < rows - 1) {
      const c0 = Math.floor(fc), r0 = Math.floor(fr);
      const i = r0 * cols + c0;
      if (valid[i] && valid[i + 1] && valid[i + cols] && valid[i + cols + 1]) {
        const py = gradingMesh.geometry.attributes.position.array;
        const dx = fc - c0, dy = fr - r0;
        const z00 = py[3 * i + 1], z10 = py[3 * (i + 1) + 1], z01 = py[3 * (i + cols) + 1], z11 = py[3 * (i + cols + 1) + 1];
        return (1 - dx) * (1 - dy) * z00 + dx * (1 - dy) * z10 + (1 - dx) * dy * z01 + dx * dy * z11;
      }
    }
  }
  return heightAtLocal(lx, ly);
}

function updatePersonHud() {
  if (!person.active) return;
  pill.innerHTML =
    `<span>第一视角 · 高程 <b>${person.z.toFixed(1)} m</b> · W/A/S/D 移动 · 拖动看四周 · Shift 跑 · 空格跳 · M 切全局</span>` +
    `<button id="exitPersonBtn" class="pill-btn" style="padding:2px 8px">退出</button>`;
  pill.classList.remove('muted', 'hide');
  pill.classList.add('interactive');
  const btn = document.getElementById('exitPersonBtn');
  if (btn) btn.addEventListener('click', exitPersonMode);
}

function enterPersonAt(lx, ly, gz) {
  const z = gz != null ? gz : (groundZAtLocal(lx, ly) ?? zmin);
  if (!person.placed) {
    person.savedCam = { pos: camera.position.clone(), target: controls.target.clone() };
  }
  person.x = lx; person.y = ly; person.z = z; person.vy = 0;
  person.yaw = controls.getAzimuthalAngle();
  person.pitch = 0;
  person.placed = true;
  person.active = true;
  person.avatar.visible = false;
  controls.enabled = false;
  camAnim = null;
  camera.near = 0.25; camera.updateProjectionMatrix();
  state.mode = 'person';
  $('tbPerson').classList.add('on');
  $('tbMeasure').classList.remove('on');
  renderer.domElement.style.cursor = 'grab';
  document.body.classList.add('folded');
  syncPersonCamera();
  updatePersonHud();
}

function syncPersonCamera() {
  const eyeY = person.z * state.exaggeration + 1.8;
  camera.position.set(person.x, eyeY, -person.y);
  const e = new THREE.Euler(person.pitch, person.yaw, 0, 'YXZ');
  camera.quaternion.setFromEuler(e);
}

function togglePersonOverview() {
  if (!person.placed) return;
  if (person.active) {
    // Switch to overview while leaving orange avatar on the ground
    person.active = false;
    controls.enabled = true;
    state.mode = 'pick';
    camera.near = size / 2000; camera.updateProjectionMatrix();
    person.avatar.position.set(person.x, person.z * state.exaggeration, -person.y);
    person.avatar.visible = true;
    const p = person.avatar.position;
    startCamAnim(p.clone().add(new THREE.Vector3(size * 0.14, size * 0.18, size * 0.2)), p, 500);
    pill.classList.remove('interactive');
    showPill('已切回全局视图（橙色小人留在原地，按 M 回到第一视角，Esc 退出）', true);
  } else {
    person.active = true;
    person.avatar.visible = false;
    controls.enabled = false;
    camAnim = null;
    camera.near = 0.25; camera.updateProjectionMatrix();
    state.mode = 'person';
    renderer.domElement.style.cursor = 'grab';
    syncPersonCamera();
    updatePersonHud();
  }
}

function exitPersonMode() {
  if (!person.placed && state.mode !== 'personPlace') return;
  person.active = false;
  person.placed = false;
  person.lookDrag = null;
  person.keys.clear();
  person.avatar.visible = false;
  controls.enabled = true;
  camera.near = size / 2000; camera.updateProjectionMatrix();
  $('tbPerson').classList.remove('on');
  pill.classList.remove('interactive');
  document.body.classList.remove('folded');
  if (person.savedCam) {
    startCamAnim(person.savedCam.pos, person.savedCam.target, 550);
    person.savedCam = null;
  }
  setMode('pick');
}

function stepPerson(dt) {
  if (!person.active) return;
  const k = person.keys;
  let f = 0, s = 0;
  if (k.has('KeyW') || k.has('ArrowUp')) f += 1;
  if (k.has('KeyS') || k.has('ArrowDown')) f -= 1;
  if (k.has('KeyD') || k.has('ArrowRight')) s += 1;
  if (k.has('KeyA') || k.has('ArrowLeft')) s -= 1;

  if (f || s) {
    const len = Math.hypot(f, s);
    f /= len; s /= len;
    const spd = person.speed * (k.has('ShiftLeft') || k.has('ShiftRight') ? 2.0 : 1.0);
    // Forward in three.js XZ for yaw: (-sin(yaw), -cos(yaw)); since local y = -three.z, forward in local (x,y) is (-sin(yaw), cos(yaw))
    const sinY = Math.sin(person.yaw), cosY = Math.cos(person.yaw);
    const nx = person.x + (-sinY * f + cosY * s) * spd * dt;
    const ny = person.y + (cosY * f + sinY * s) * spd * dt;
    const gz = groundZAtLocal(nx, ny);
    if (gz != null) {
      person.x = nx; person.y = ny;
      if (person.vy === 0 && person.z <= gz + 0.05) person.z = gz;
    }
  }
  // Gravity & jump
  const gz = groundZAtLocal(person.x, person.y) ?? person.z;
  if (person.vy !== 0 || person.z > gz + 0.01) {
    person.vy -= 15.0 * dt;
    person.z += person.vy * dt;
    if (person.z <= gz) { person.z = gz; person.vy = 0; }
  } else {
    person.z = gz;
  }
  syncPersonCamera();
  if (f || s || person.vy !== 0) {
    const el = pill.querySelector('b');
    if (el) el.textContent = person.z.toFixed(1) + ' m';
  }
}

// ---------- Measure & Elevation Profile ----------
let measurePts = [];
const measurePins = [];
function clearMeasure() {
  measurePts = [];
  while (measureRoot.children.length) measureRoot.remove(measureRoot.children[0]);
  while (measurePins.length) scene.remove(measurePins.pop());
  document.getElementById('profileBox').style.display = 'none';
}
function addMeasurePin(x, y, z) {
  const m = new THREE.Mesh(new THREE.SphereGeometry(1, 16, 12), new THREE.MeshBasicMaterial({ color: 0xef4444, depthTest: false }));
  m.renderOrder = 10;
  m.userData.screenPin = { x, y, z };
  m.position.set(x, z * state.exaggeration, -y);
  scene.add(m);
  measurePins.push(m);
}
function runProfile(p1, p2) {
  const N = 120, dist = Math.hypot(p2.x - p1.x, p2.y - p1.y);
  const samples = [], linePos = [];
  for (let i = 0; i <= N; i++) {
    const t = i / N, x = p1.x + (p2.x - p1.x) * t, y = p1.y + (p2.y - p1.y) * t, z = heightAtLocal(x, y);
    if (z != null) { samples.push({ d: dist * t, z }); linePos.push(x, z + lift * 2.5, -y); }
  }
  if (samples.length < 2) return;
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(linePos, 3));
  measureRoot.add(new THREE.Line(g, new THREE.LineBasicMaterial({ color: 0xef4444, fog: false })));

  const dz = samples[samples.length - 1].z - samples[0].z;
  const avgSlope = dist > 1e-6 ? (dz / dist) * 100 : 0;
  let maxSlope = 0, sMin = Infinity, sMax = -Infinity;
  for (let i = 0; i < samples.length; i++) {
    sMin = Math.min(sMin, samples[i].z); sMax = Math.max(sMax, samples[i].z);
    if (i > 0) { const dd = samples[i].d - samples[i - 1].d; if (dd > 1e-3) maxSlope = Math.max(maxSlope, Math.abs((samples[i].z - samples[i - 1].z) / dd) * 100); }
  }
  document.getElementById('profileInfo').innerHTML =
    `<b>平距</b> ${dist.toFixed(1)} m · <b>高差</b> ${dz >= 0 ? '+' : ''}${dz.toFixed(2)} m · ` +
    `<b>均坡</b> ${avgSlope.toFixed(1)}% (${Math.atan(avgSlope / 100) * 180 / Math.PI | 0}°) · <b>最大坡</b> ${maxSlope.toFixed(1)}%`;

  const W = 540, H = 132, pl = 44, pr = 12, pt = 12, pb = 22;
  const zPad = Math.max((sMax - sMin) * 0.12, 1.0);
  const lo = sMin - zPad, hi = sMax + zPad, span = Math.max(hi - lo, 1);
  const sx = (d) => pl + (d / Math.max(dist, 1e-6)) * (W - pl - pr);
  const sy = (z) => H - pb - ((z - lo) / span) * (H - pt - pb);
  const poly = samples.map((s) => `${sx(s.d).toFixed(1)},${sy(s.z).toFixed(1)}`).join(' ');
  const area = `${sx(samples[0].d).toFixed(1)},${H - pb} ${poly} ${sx(samples[samples.length - 1].d).toFixed(1)},${H - pb}`;
  const grid = [0, 0.5, 1].map((t) => {
    const z = lo + span * t, y = sy(z).toFixed(1);
    return `<line x1="${pl}" y1="${y}" x2="${W - pr}" y2="${y}" stroke="#cbd5e1" stroke-dasharray="3,3"/>` +
           `<text x="${pl - 4}" y="${(+y + 3).toFixed(1)}" text-anchor="end" font-size="10" fill="#6e6e73">${z.toFixed(1)}</text>`;
  }).join('');
  document.getElementById('profileSvg').innerHTML =
    grid + `<polygon points="${area}" fill="rgba(10,132,255,0.18)"/>` +
    `<polyline points="${poly}" fill="none" stroke="#0a84ff" stroke-width="2"/>` +
    `<line x1="${sx(samples[0].d)}" y1="${sy(samples[0].z)}" x2="${sx(samples[samples.length - 1].d)}" y2="${sy(samples[samples.length - 1].z)}" stroke="#ef4444" stroke-dasharray="4,4" stroke-width="1.2"/>` +
    `<text x="${pl}" y="${H - 5}" font-size="10" fill="#6e6e73">0 m</text>` +
    `<text x="${W - pr}" y="${H - 5}" text-anchor="end" font-size="10" fill="#6e6e73">${dist.toFixed(1)} m</text>`;
  document.getElementById('profileBox').style.display = 'block';
}

// ---------- UI wiring ----------
const $ = (id) => document.getElementById(id);
$('title').textContent = D.meta.name || '地形三维';
$('factsTable').innerHTML =
  `<tr><td>高程范围</td><td>${zmin.toFixed(1)} ~ ${zmax.toFixed(1)} m</td></tr>` +
  `<tr><td>最大高差</td><td>${(zmax - zmin).toFixed(1)} m</td></tr>` +
  `<tr><td>平面范围</td><td>${(bb[2] - bb[0]).toFixed(0)} × ${(bb[3] - bb[1]).toFixed(0)} m</td></tr>` +
  `<tr><td>网格规模</td><td>${n.toLocaleString()} 点 / ${(index.length / 3).toLocaleString()} 面</td></tr>` +
  (buildings.length ? `<tr><td>建筑数量</td><td>${buildings.length} 栋</td></tr>` : '');

// Sidebar fold/unfold
$('foldBtn').addEventListener('click', () => document.body.classList.add('folded'));
$('unfold').addEventListener('click', () => document.body.classList.remove('folded'));

// Tabs
$('tabSeg').addEventListener('click', (e) => {
  const btn = e.target.closest('button[data-tab]'); if (!btn) return;
  $('tabSeg').querySelectorAll('button').forEach((b) => b.classList.toggle('on', b === btn));
  document.querySelectorAll('.pane').forEach((p) => p.classList.toggle('on', p.id === 'pane-' + btn.dataset.tab));
});

// Style segmented control
$('styleSeg').addEventListener('click', (e) => {
  const btn = e.target.closest('button[data-mode]'); if (!btn) return;
  $('styleSeg').querySelectorAll('button').forEach((b) => b.classList.toggle('on', b === btn));
  state.colorMode = btn.dataset.mode;
  terrainMat.uniforms.uMode.value = MODE_ID[state.colorMode] ?? 0;
  if (gradingMat) gradingMat.uniforms.uMode.value = MODE_ID[state.colorMode] ?? 0;
  setContours(state.colorMode !== 'forest');
  updateColorbar();
});

// Sliders & iOS switches
$('exag').value = state.exaggeration; $('exagVal').textContent = state.exaggeration.toFixed(1) + '×';
$('exag').addEventListener('input', (e) => { const v = parseFloat(e.target.value); $('exagVal').textContent = v.toFixed(1) + '×'; setExaggeration(v); });
$('opacity').addEventListener('input', (e) => { const v = parseFloat(e.target.value); $('opacVal').textContent = Math.round(v * 100) + '%'; setOpacity(v); });
$('swContours').addEventListener('click', () => setContours(!state.showContours));
$('swSkirt').addEventListener('click', (e) => { state.showSkirt = !state.showSkirt; skirt.visible = state.showSkirt; e.currentTarget.classList.toggle('on', state.showSkirt); });
$('swBuildings').addEventListener('click', (e) => { buildingRoot.visible = !buildingRoot.visible; e.currentTarget.classList.toggle('on', buildingRoot.visible); });
$('swWire').addEventListener('click', (e) => { wire.visible = !wire.visible; e.currentTarget.classList.toggle('on', wire.visible); });

// Bottom center pill (fades out initial hint after 5s; shows live coordinates when clicked or measure prompt)
const pill = $('bottomPill');
let hintTimer = setTimeout(() => { if (pill.classList.contains('muted') && state.mode === 'pick') pill.classList.add('hide'); }, 5000);
function showPill(text, muted = false) {
  clearTimeout(hintTimer);
  pill.textContent = text;
  pill.classList.toggle('muted', muted);
  pill.classList.remove('hide');
}
function hidePill() { clearTimeout(hintTimer); pill.classList.add('hide'); }

// Top-right pill toolbar + compass
function setMode(m) {
  state.mode = m;
  $('tbMeasure').classList.toggle('on', m === 'measure');
  $('tbGrade').classList.toggle('on', m === 'gradeDraw' || (m === 'pick' && !!gradeData));
  $('tbPerson').classList.toggle('on', m === 'personPlace' || person.placed);
  renderer.domElement.style.cursor = m === 'pick' ? 'default' : (m === 'person' ? 'grab' : 'crosshair');
  pill.classList.remove('interactive');
  if (m === 'measure') {
    marker.visible = false; pickedLocal = null;
    showPill('测距/剖面：请在地形上依次点击起点与终点（Esc 退出）', true);
  } else if (m === 'gradeDraw') {
    marker.visible = false; pickedLocal = null;
    clearMeasure();
    showPill('场平土方：在地形上点击绘制场地边界，双击或点起点闭合（Esc 取消）', true);
  } else if (m === 'personPlace') {
    marker.visible = false; pickedLocal = null;
    clearMeasure();
    showPill('小人漫游：点击地形任意位置站进去，以第一视角看地形（Esc 取消）', true);
  } else if (!person.active) {
    hidePill();
  }
}
$('tbMeasure').addEventListener('click', () => { if (person.placed) exitPersonMode(); clearMeasure(); setMode(state.mode === 'measure' ? 'pick' : 'measure'); });
$('tbGrade').addEventListener('click', () => {
  if (person.placed) exitPersonMode();
  if (state.mode === 'gradeDraw') { clearGradeDraft(); setMode('pick'); return; }
  if (gradeData && $('gradeBox').style.display !== 'none') { clearGrading(); setMode('pick'); return; }
  clearGrading(); setMode('gradeDraw');
});
// Orange Person button: supports BOTH click-to-place AND drag-and-drop onto terrain
let pegDragging = false, pegDown = null;
const pegGhost = $('pegGhost');
$('tbPerson').addEventListener('pointerdown', (e) => {
  if (person.placed) return;
  pegDown = [e.clientX, e.clientY];
  pegDragging = false;
});
window.addEventListener('pointermove', (e) => {
  if (pegDown && !pegDragging && Math.hypot(e.clientX - pegDown[0], e.clientY - pegDown[1]) > 6) {
    pegDragging = true;
    pegGhost.style.display = 'block';
  }
  if (pegDragging) {
    pegGhost.style.left = e.clientX + 'px';
    pegGhost.style.top = e.clientY + 'px';
  }
  if (person.active && person.lookDrag) {
    const dx = e.clientX - person.lookDrag[0], dy = e.clientY - person.lookDrag[1];
    person.lookDrag = [e.clientX, e.clientY];
    person.yaw -= dx * 0.004;
    person.pitch = THREE.MathUtils.clamp(person.pitch - dy * 0.004, -1.35, 1.35);
    syncPersonCamera();
  }
});
window.addEventListener('pointerup', (e) => {
  if (person.lookDrag) { person.lookDrag = null; if (person.active) renderer.domElement.style.cursor = 'grab'; }
  if (pegDragging) {
    pegDragging = false; pegDown = null; pegGhost.style.display = 'none';
    const r = renderer.domElement.getBoundingClientRect();
    const ndc = new THREE.Vector2(((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1);
    raycaster.setFromCamera(ndc, camera);
    const targets = gradingMesh && gradingMesh.visible ? [gradingMesh, terrain] : [terrain];
    const hit = raycaster.intersectObjects(targets, false)[0];
    if (hit) enterPersonAt(hit.point.x, -hit.point.z, hit.point.y / state.exaggeration);
    return;
  }
  pegDown = null;
});
$('tbPerson').addEventListener('click', () => {
  if (person.placed) { exitPersonMode(); return; }
  setMode(state.mode === 'personPlace' ? 'pick' : 'personPlace');
});
window.addEventListener('keydown', (e) => {
  if (e.target && (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA')) return;
  if (person.active) {
    person.keys.add(e.code);
    if (e.code === 'Space') {
      e.preventDefault();
      const gz = groundZAtLocal(person.x, person.y) ?? person.z;
      if (person.z <= gz + 0.1) person.vy = 5.8;
    }
  }
  if (e.code === 'KeyM' && person.placed) togglePersonOverview();
  if (e.key === 'Escape') {
    if (person.placed || state.mode === 'personPlace') exitPersonMode();
    else if (state.mode === 'measure') { clearMeasure(); setMode('pick'); }
    else if (state.mode === 'gradeDraw') { clearGradeDraft(); setMode('pick'); }
  }
});
window.addEventListener('keyup', (e) => { person.keys.delete(e.code); });
renderer.domElement.addEventListener('wheel', (e) => {
  if (person.active) {
    person.speed = THREE.MathUtils.clamp(person.speed * (e.deltaY > 0 ? 0.85 : 1.18), 1, 30);
  }
}, { passive: true });
$('clearMeasure').addEventListener('click', () => { clearMeasure(); setMode('pick'); });
$('closeGrade').addEventListener('click', () => { clearGrading(); setMode('pick'); });
$('gRedraw').addEventListener('click', () => { clearGrading(); setMode('gradeDraw'); });
function onGradeParamChange() {
  if (!gradeData) return;
  const h = parseFloat($('gElev').value);
  if (!isFinite(h)) return;
  $('gElevRange').value = h;
  applyGrading(h, parseFloat($('gCutSlope').value) || 1.0, parseFloat($('gFillSlope').value) || 1.5);
}
$('gElev').addEventListener('input', onGradeParamChange);
$('gElevRange').addEventListener('input', (e) => { $('gElev').value = (+e.target.value).toFixed(1); onGradeParamChange(); });
$('gCutSlope').addEventListener('input', onGradeParamChange);
$('gFillSlope').addEventListener('input', onGradeParamChange);
$('gBalance').addEventListener('click', autoBalanceGrading);
$('swGradeApply').addEventListener('click', (e) => {
  if (!gradingMesh) return;
  const on = !gradingMesh.visible;
  gradingMesh.visible = on;
  terrainMat.uniforms.uClipOn.value = on ? 1.0 : 0.0;
  e.currentTarget.classList.toggle('on', on);
});
$('tbOpacity').addEventListener('click', () => {
  const nv = state.opacity < 0.99 ? 1.0 : 0.55;
  $('opacity').value = nv; $('opacVal').textContent = Math.round(nv * 100) + '%'; setOpacity(nv);
});
$('tbReset').addEventListener('click', fitView);
$('tbShot').addEventListener('click', () => {
  renderer.render(scene, camera);
  const a = document.createElement('a'); a.href = renderer.domElement.toDataURL('image/png');
  a.download = (D.meta.name || 'terrain') + '.png'; a.click();
});
$('compass').addEventListener('click', () => {
  const off = camera.position.clone().sub(controls.target);
  const r = off.length(), polar = Math.acos(THREE.MathUtils.clamp(off.y / Math.max(r, 1e-6), -1, 1));
  startCamAnim(controls.target.clone().add(new THREE.Vector3(0, r * Math.cos(polar), r * Math.sin(polar))), controls.target, 450);
});

// Pointer & double-click fly-to (unit-sphere marker scaled per-frame to constant ~5px screen size)
const marker = new THREE.Mesh(new THREE.SphereGeometry(1, 16, 12), new THREE.MeshBasicMaterial({ color: 0xff3b30, depthTest: false }));
marker.renderOrder = 10;
marker.visible = false; scene.add(marker);
let pickedLocal = null;
let downAt = null;
renderer.domElement.addEventListener('pointerdown', (e) => {
  if (person.active) { person.lookDrag = [e.clientX, e.clientY]; renderer.domElement.style.cursor = 'grabbing'; return; }
  downAt = [e.clientX, e.clientY];
});
renderer.domElement.addEventListener('dblclick', (e) => {
  if (person.active) return;
  if (state.mode === 'gradeDraw') {
    if (gradeDraft.length >= 3) {
      const poly = gradeDraft.slice();
      clearGradeDraft();
      setMode('pick');
      initGradingFromPoly(poly);
      $('tbGrade').classList.add('on');
    }
    return;
  }
  const r = renderer.domElement.getBoundingClientRect();
  const ndc = new THREE.Vector2(((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1);
  raycaster.setFromCamera(ndc, camera);
  const targets = gradingMesh && gradingMesh.visible ? [gradingMesh, terrain] : [terrain];
  const hit = raycaster.intersectObjects(targets, false)[0];
  if (!hit) return;
  const dir = camera.position.clone().sub(controls.target).normalize();
  const dist = Math.min(camera.position.distanceTo(controls.target) * 0.55, size * 0.45);
  startCamAnim(hit.point.clone().addScaledVector(dir, Math.max(dist, size * 0.08)), hit.point, 650);
});
renderer.domElement.addEventListener('pointermove', (e) => {
  if (downAt || !buildingRoot.visible || !buildings.length) return;
  const r = renderer.domElement.getBoundingClientRect();
  const ndc = new THREE.Vector2(((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1);
  raycaster.setFromCamera(ndc, camera);
  const hits = raycaster.intersectObjects(buildingRoot.children, true);
  const tip = $('tip');
  if (hits.length) {
    let obj = hits[0].object;
    while (obj && !obj.userData.kind && obj.parent) obj = obj.parent;
    const u = obj && obj.userData;
    if (u && u.kind) {
      tip.innerHTML = `${u.name || '建筑'}<br>高 ${u.height ? u.height.toFixed(1) + 'm · ' : ''}基底 ${u.baseZ.toFixed(2)}m`;
      tip.style.left = (e.clientX + 12) + 'px'; tip.style.top = (e.clientY + 12) + 'px';
      tip.style.display = 'block';
      return;
    }
  }
  tip.style.display = 'none';
});
window.addEventListener('pointerup', () => { downAt = null; });
renderer.domElement.addEventListener('pointerup', (e) => {
  if (person.active) return;
  if (!downAt || Math.hypot(e.clientX - downAt[0], e.clientY - downAt[1]) > 4) return;
  const r = renderer.domElement.getBoundingClientRect();
  const ndc = new THREE.Vector2(((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1);
  raycaster.setFromCamera(ndc, camera);
  const targets = gradingMesh && gradingMesh.visible ? [gradingMesh, terrain] : [terrain];
  const hit = raycaster.intersectObjects(targets, false)[0];
  if (!hit) { if (state.mode === 'pick') { marker.visible = false; pickedLocal = null; hidePill(); } return; }
  const lx = hit.point.x, ly = -hit.point.z, z = hit.point.y / state.exaggeration;
  const X = lx + origin[0], Y = ly + origin[1];

  if (state.mode === 'pick') {
    pickedLocal = { x: lx, y: ly, z };
    marker.position.set(lx, z * state.exaggeration, -ly); marker.visible = true;
    showPill(`X ${X.toFixed(2)}   Y ${Y.toFixed(2)}   高程 ${z.toFixed(2)} m`, false);
  } else if (state.mode === 'measure') {
    if (measurePts.length >= 2) clearMeasure();
    measurePts.push({ x: lx, y: ly, z }); addMeasurePin(lx, ly, z);
    if (measurePts.length === 2) { runProfile(measurePts[0], measurePts[1]); hidePill(); }
  } else if (state.mode === 'personPlace') {
    enterPersonAt(lx, ly, z);
  } else if (state.mode === 'gradeDraw') {
    // Clicking near the first vertex closes the polygon
    if (gradeDraft.length >= 3) {
      const p0 = gradeDraft[0];
      const d0 = Math.hypot(lx - p0.x, ly - p0.y);
      const snapR = camera.position.distanceTo(hit.point) * 0.025;
      if (d0 < snapR) {
        const poly = gradeDraft.slice();
        clearGradeDraft();
        setMode('pick');
        initGradingFromPoly(poly);
        $('tbGrade').classList.add('on');
        return;
      }
    }
    // Avoid adding duplicate vertex on double-click second click
    if (gradeDraft.length && Math.hypot(lx - gradeDraft[gradeDraft.length - 1].x, ly - gradeDraft[gradeDraft.length - 1].y) < 0.5) return;
    addGradeDraftPt(lx, ly, z);
  }
});

const compassDial = $('compassDial');
let prevNow = performance.now();
function animate(now) {
  requestAnimationFrame(animate);
  const dt = Math.min(0.05, Math.max(0.001, (now - prevNow) / 1000));
  prevNow = now;
  if (person.active) {
    stepPerson(dt);
  } else {
    if (camAnim) {
      const u = Math.min(1, (now - camAnim.t0) / camAnim.ms);
      const k = 1 - Math.pow(1 - u, 3);
      camera.position.lerpVectors(camAnim.p0, camAnim.p1, k);
      controls.target.lerpVectors(camAnim.g0, camAnim.g1, k);
      if (u >= 1) camAnim = null;
    }
    controls.update();
  }
  sky.position.copy(camera.position);
  if (person.avatar.visible) {
    person.avatar.position.set(person.x, person.z * state.exaggeration, -person.y);
    const sc = Math.max(1, camera.position.distanceTo(person.avatar.position) * 0.008);
    person.avatar.scale.setScalar(sc);
  }
  // Keep pick marker & measure pins crisp constant screen size (~5px) regardless of zoom or exaggeration
  if (marker.visible && pickedLocal) {
    marker.position.set(pickedLocal.x, pickedLocal.z * state.exaggeration, -pickedLocal.y);
    marker.scale.setScalar(camera.position.distanceTo(marker.position) * 0.0045);
  }
  for (const pin of [...measurePins, ...gradePins]) {
    const p = pin.userData.screenPin;
    pin.position.set(p.x, p.z * state.exaggeration, -p.y);
    pin.scale.setScalar(camera.position.distanceTo(pin.position) * 0.005);
  }
  const az = person.active ? person.yaw : controls.getAzimuthalAngle();
  compassDial.style.transform = `rotate(${THREE.MathUtils.radToDeg(az)}deg)`;
  renderer.render(scene, camera);
}
animate(performance.now());
window.addEventListener('resize', () => {
  camera.aspect = container.clientWidth / container.clientHeight; camera.updateProjectionMatrix();
  renderer.setSize(container.clientWidth, container.clientHeight);
});

window.terrainApp = {
  THREE, scene, camera, renderer, controls, terrain, terrainRoot, buildingRoot, skirt, overlayGroups, data: D, origin,
  toScene(X, Y, Z) { return new THREE.Vector3(X - origin[0], (Z ?? heightAt(X, Y) ?? zmin) * state.exaggeration, -(Y - origin[1])); },
  heightAt, addBuilding, addModel, setExaggeration, setOpacity, setContours, fitView, runProfile, clearMeasure,
  gradePolygon(worldPts, opts = {}) {
    const poly = [];
    for (let i = 0; i < worldPts.length; i += 2) poly.push({ x: worldPts[i] - origin[0], y: worldPts[i + 1] - origin[1] });
    $('tbGrade').classList.add('on');
    return initGradingFromPoly(poly, opts);
  },
  autoBalanceGrading, clearGrading, enterPersonAt, exitPersonMode,
};
