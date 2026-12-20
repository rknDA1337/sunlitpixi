import { Container3D, Geometry3D, Mesh3D } from '@pixi/3d';
import { sampleMeadowHeight } from '../../world/Heightfield';
import { SLICE_SUN_DIR } from './sliceLook';
import { sliceTex } from './texLoad';
import { makePbrTriplanar, type PbrTriplanarOptions } from './triplanar';
import { SLICE } from './sliceFlag';
import { buildOutcropFlora } from './natOutcropFlora';
import { natOutcropOptions, natOutcropRegister } from './natOutcrop';

/**
 * Hero outcrop (owner: pbr-8, wave 8): three weathered, half-buried granite boulders (0.55 / 0.38 / 0.24 m above ground) and four mossy cobbles in a loose crescent behind and beside the
 * hero amber cluster, open toward the ff camera, so the prisms rise out of bedrock instead of bare grass.
 * No runes, no straight slab edges. One geometry (cube-sphere per stone: ellipsoid, low-frequency bulge, two or three
 * soft fracture planes, welded seams, smooth normals), one triplanar granite material (graniteA / B, olive moss
 * #7A8C3C on the up-faces, POM 0.025), one draw.
 * Each stone: its vertical radius = 1.2 x the visible height, the centre 0.2 x the height under the lowest ground
 * sample of its footprint (about 42 % of the stone shows; on the slope the uphill side sits deeper).
 */
interface StoneSpec {
  /** offset from the cluster centre (m, world xz) */
  dx: number;
  dz: number;
  /** visible height above the ground (m) */
  h: number;
  /** horizontal radii (m) along the stone's yawed x / z */
  rx: number;
  rz: number;
  yaw: number;
  seed: number;
  /** grid cells per cube face edge */
  n: number;
}

// ff view direction at the cluster (camera -> cluster, xz): f = (-0.52, -0.854); right = (0.854, -0.52)
export const STONES: StoneSpec[] = [
  // A: big, behind-left (back 0.58, left 0.35)
  { dx: -0.6, dz: -0.31, h: 0.55, rx: 0.52, rz: 0.4, yaw: 0.5, seed: 3, n: 14 },
  // B: medium, behind-right (back 0.5, right 0.5)
  { dx: 0.17, dz: -0.69, h: 0.38, rx: 0.4, rz: 0.3, yaw: -0.4, seed: 7, n: 12 },
  // C: small, left flank toward the camera (left 0.62, front 0.22)
  { dx: -0.41, dz: 0.51, h: 0.24, rx: 0.27, rz: 0.22, yaw: 1.1, seed: 11, n: 10 },
  // cobbles
  { dx: 0.56, dz: -0.08, h: 0.1, rx: 0.13, rz: 0.1, yaw: 0.3, seed: 13, n: 6 },
  { dx: 0.32, dz: 0.43, h: 0.07, rx: 0.09, rz: 0.08, yaw: 2.0, seed: 17, n: 6 },
  { dx: -0.95, dz: -0.62, h: 0.12, rx: 0.15, rz: 0.12, yaw: -0.9, seed: 19, n: 6 },
  { dx: 0.72, dz: -0.62, h: 0.09, rx: 0.12, rz: 0.1, yaw: 1.4, seed: 23, n: 6 },
];

type V3 = [number, number, number];

function rnd(seed: number, k: number): number {
  const s = Math.sin(seed * 127.1 + k * 311.7) * 43758.5453;
  return s - Math.floor(s);
}

/** soft max(x, 0) with rounding k (m) */
function softRelu(x: number, k: number): number {
  return 0.5 * (x + Math.sqrt(x * x + k * k)) - 0.5 * k;
}

interface Arrays {
  pos: number[];
  nrm: number[];
  uv: number[];
  idx: number[];
}

function stoneArrays(s: StoneSpec, cx: number, cz: number, out: Arrays): void {
  const wx = cx + s.dx;
  const wz = cz + s.dz;
  const ry = s.h * 1.2;
  // lowest ground under the footprint (centre + 4 points at 0.8 x the radii)
  let g = sampleMeadowHeight(wx, wz);
  for (const [ax, az] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
    g = Math.min(g, sampleMeadowHeight(wx + ax * s.rx * 0.8, wz + az * s.rz * 0.8));
  }
  const cy = g + s.h - ry;
  // fracture planes (local, before yaw): mostly sideways and up-tilted, offset 0.72..0.88 of the radius along them
  const cuts: { n: V3; d: number }[] = [];
  const nCuts = s.h > 0.2 ? 3 : 2;
  for (let k = 0; k < nCuts; k++) {
    const a = rnd(s.seed, k * 3 + 1) * Math.PI * 2;
    const up = k === 0 ? 0.75 + 0.2 * rnd(s.seed, 9) : 0.1 + 0.35 * rnd(s.seed, k * 3 + 2);
    const len = Math.hypot(Math.cos(a), up, Math.sin(a));
    const n: V3 = [Math.cos(a) / len, up / len, Math.sin(a) / len];
    const r = Math.hypot(n[0] * s.rx, n[1] * ry, n[2] * s.rz);
    cuts.push({ n, d: r * (0.72 + 0.16 * rnd(s.seed, k * 3 + 3)) });
  }
  const cyaw = Math.cos(s.yaw);
  const syaw = Math.sin(s.yaw);
  const p0 = [rnd(s.seed, 21) * 10, rnd(s.seed, 22) * 10, rnd(s.seed, 23) * 10];
  const shape = (u: V3): V3 => {
    // low-frequency bulge (+-9 %) and a finer knobble (+-3 %)
    const b =
      1 +
      0.09 * Math.sin(u[0] * 2.3 + p0[0]) * Math.sin(u[1] * 2.1 + p0[1]) * Math.cos(u[2] * 1.9 + p0[2]) +
      0.03 * Math.sin(u[0] * 5.7 + u[2] * 4.1 + p0[1]) * Math.sin(u[1] * 6.3 + p0[2]);
    let e: V3 = [u[0] * s.rx * b, u[1] * ry * b, u[2] * s.rz * b];
    for (const c of cuts) {
      const over = e[0] * c.n[0] + e[1] * c.n[1] + e[2] * c.n[2] - c.d;
      const k = softRelu(over, 0.035 + 0.05 * s.h);
      e = [e[0] - c.n[0] * k, e[1] - c.n[1] * k, e[2] - c.n[2] * k];
    }
    return [wx - cx + e[0] * cyaw + e[2] * syaw, cy + e[1], wz - cz - e[0] * syaw + e[2] * cyaw];
  };
  // cube-sphere grid, welded on the cube edges by the rounded unit position
  const base = out.pos.length / 3;
  const weld = new Map<string, number>();
  const local: number[] = [];
  const add = (u: V3): number => {
    const key = `${u[0].toFixed(5)},${u[1].toFixed(5)},${u[2].toFixed(5)}`;
    const hit = weld.get(key);
    if (hit !== undefined) return hit;
    const p = shape(u);
    const id = local.length / 3;
    local.push(p[0], p[1], p[2]);
    out.uv.push(0.5 + Math.atan2(u[2], u[0]) / (2 * Math.PI), 0.5 + Math.asin(Math.max(-1, Math.min(1, u[1]))) / Math.PI);
    weld.set(key, id);
    return id;
  };
  const tris: number[] = [];
  const faces: [V3, V3, V3][] = [
    [[1, 0, 0], [0, 1, 0], [0, 0, 1]],
    [[-1, 0, 0], [0, 1, 0], [0, 0, -1]],
    [[0, 1, 0], [0, 0, 1], [1, 0, 0]],
    [[0, -1, 0], [0, 0, -1], [1, 0, 0]],
    [[0, 0, 1], [1, 0, 0], [0, 1, 0]],
    [[0, 0, -1], [-1, 0, 0], [0, 1, 0]],
  ];
  const n = s.n;
  for (const [f, a, b] of faces) {
    const grid: number[] = [];
    for (let j = 0; j <= n; j++) {
      for (let i = 0; i <= n; i++) {
        const su = (i / n) * 2 - 1;
        const sv = (j / n) * 2 - 1;
        const c: V3 = [f[0] + a[0] * su + b[0] * sv, f[1] + a[1] * su + b[1] * sv, f[2] + a[2] * su + b[2] * sv];
        const l = Math.hypot(c[0], c[1], c[2]);
        grid.push(add([c[0] / l, c[1] / l, c[2] / l]));
      }
    }
    for (let j = 0; j < n; j++) {
      for (let i = 0; i < n; i++) {
        const a0 = grid[j * (n + 1) + i];
        const a1 = grid[j * (n + 1) + i + 1];
        const b0 = grid[(j + 1) * (n + 1) + i];
        const b1 = grid[(j + 1) * (n + 1) + i + 1];
        tris.push(a0, a1, b1, a0, b1, b0);
      }
    }
  }
  // winding: outward (against the stone centre), then smooth normals from the welded faces
  const vc = local.length / 3;
  const nrm = new Float64Array(vc * 3);
  const ccx = wx - cx;
  const ccz = wz - cz;
  for (let t = 0; t < tris.length; t += 3) {
    let [i0, i1, i2] = [tris[t], tris[t + 1], tris[t + 2]];
    const P = (i: number): V3 => [local[i * 3], local[i * 3 + 1], local[i * 3 + 2]];
    const p0v = P(i0);
    const e1 = P(i1).map((v, k) => v - p0v[k]);
    const e2 = P(i2).map((v, k) => v - p0v[k]);
    let c = [e1[1] * e2[2] - e1[2] * e2[1], e1[2] * e2[0] - e1[0] * e2[2], e1[0] * e2[1] - e1[1] * e2[0]];
    const out0 = [p0v[0] - ccx, p0v[1] - cy, p0v[2] - ccz];
    if (c[0] * out0[0] + c[1] * out0[1] + c[2] * out0[2] < 0) {
      [i1, i2] = [i2, i1];
      tris[t + 1] = i1;
      tris[t + 2] = i2;
      c = [-c[0], -c[1], -c[2]];
    }
    for (const i of [i0, i1, i2]) {
      nrm[i * 3] += c[0];
      nrm[i * 3 + 1] += c[1];
      nrm[i * 3 + 2] += c[2];
    }
  }
  for (let i = 0; i < vc; i++) {
    const l = Math.hypot(nrm[i * 3], nrm[i * 3 + 1], nrm[i * 3 + 2]) || 1;
    out.pos.push(local[i * 3], local[i * 3 + 1], local[i * 3 + 2]);
    out.nrm.push(nrm[i * 3] / l, nrm[i * 3 + 1] / l, nrm[i * 3 + 2] / l);
  }
  for (const i of tris) out.idx.push(base + i);
}

/** The outcrop around the cluster at world (x, z): one mesh under `parent`, at (x, 0, z) (vertex y = world y). */
export function buildHeroOutcrop(parent: Container3D, x: number, z: number): Mesh3D {
  const out: Arrays = { pos: [], nrm: [], uv: [], idx: [] };
  for (const s of STONES) stoneArrays(s, x, z, out);
  const vc = out.pos.length / 3;
  const geometry = new Geometry3D({
    positions: new Float32Array(out.pos),
    normals: new Float32Array(out.nrm),
    uvs: new Float32Array(out.uv),
    indices: vc > 65535 ? new Uint32Array(out.idx) : new Uint16Array(out.idx),
  });
  // (wave 8, nature-8: natOutcrop.ts lifts the grade + adds camera-side shoulder moss; `natOutcrop=0` = these options)
  const opts: PbrTriplanarOptions = {
    label: 'slice-hero-outcrop',
    texA: sliceTex('graniteA'),
    texB: sliceTex('graniteB'),
    // (as the old rune slab granite: creative-7 r2 grain and grade)
    scale: 3.4,
    sharpness: 6,
    normalStrength: 1.0,
    aoStrength: 0.85,
    // Dark cool charcoal granite ~#4A4D48 (adjusted value 0.95, sat 0.40 in summer ff for figure-ground contrast
    // against grass; lit fracture edges + crevice moss match arch stone).
    grade: { sat: 0.4, value: 0.95, contrast: 0.5, tint: [0.97, 1.0, 0.98], lichen: 0.2, lichenDark: 0.7 },
    wear: { weather: 0.2, weatherFreq: 0.8, edge: 0.3, edgeCurv: [10, 40], crevMoss: 0.5 },
    // (Neon: olive moss #7A8C3C at 0.75 on the up-faces)
    // (j2: 0.80 and further down the shoulders so it reads from ff; upStart / upEnd are the N.y ramp, lower = further
    // down the sides: 0.25..0.75 -> 0.1..0.55, heightBias 1.2 -> 1.6)
    moss: { amount: 0.8, color: 0x7a8c3c, upStart: 0.1, upEnd: 0.55, heightBias: 1.6, noiseScale: 2.2, roughness: 0.95 },
    detail: { freq: 4.7, strength: 0.35, fadeNear: 2, fadeFar: 7 },
    pom: { depth: 0.026, fadeNear: 7, fadeFar: 12, sun: SLICE_SUN_DIR },
    family: 'stone',
    outline: SLICE.inkSlab,
    bakeColor: 0x8c8780,
  };
  const material = makePbrTriplanar(natOutcropOptions(opts));
  natOutcropRegister(material, opts);
  buildOutcropFlora(parent, x, z, STONES);
  return new Mesh3D({ geometry, material, castShadow: true, receiveShadow: true, label: 'slice-hero-outcrop', position: { x, y: 0, z }, parent });
}
