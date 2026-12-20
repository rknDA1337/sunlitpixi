import { Container3D, FlatMaterial, Geometry3D, Mesh3D } from '@pixi/3d';
import { mulberry32 } from '../../../geometry/kit/index.ts';
import { PALETTE, lin } from '../../../look/palette';
import { PORTAL_POS, sampleCliffDrop, sampleMeadowHeight } from '../../Heightfield';
import { WIND, windDirAt, windGustAt } from '../wind';
import { CAMP_SITE, SWORD_RUIN_SITE, TREE_SITES, WINDMILL_SITE } from '../layout';
import { WIND_SOCK } from '../landmarks/windSock';
import { f4CurbSites } from '../landmarks/thresholdCurbs';
import { placedBoulders } from './boulders';
import { rimRockSites } from './edgeLip';
import { springCurbSites } from './springBasin';
import { COVER_TREES_W3 } from './meadowPatches';
// (sim-10) Starts the GPU meadow field (default ON in the slice; ?gpuSimField=0 = a 1 x 1 zero texture, no GPU work).
import { FIELD_ON } from '../../../fx/gpuSim/MeadowFieldSim';

/** (sim-10, Neon r1 B2; opt-in with the field) Strokes follow the gusts: brighter and livelier in gust cells, along the eddy. */
const GUSTY = FIELD_ON;

/**
 * Wind ribbons (owner: nature, wave 3 M1; reworked wave 4 M2 item 3). A few short tapered cream strokes that ride
 * the shared WIND: each one draws itself in from a point, travels downwind along an S-curve (about two in five loop
 * once near the head), then its tail catches up with its head.
 *
 * Wave 4 M2 refinement (clean ribbon silhouette, zero rock intersections):
 * - SHORT CURLY S-ARCS: the visible stroke (1.7-3 m) always holds about one full S wave, and the S lies in the plane
 *   that faces the eye (across the wind as the eye sees it), so no stroke reads as a straight line from any side.
 * - Softer: peak alpha 0.45-0.58, pointed tips, 1.6-6 px wide. A segment seen end-on fades out (edge-on fade).
 * - NO CROSSINGS: a stroke is placed only where its whole path stays clear, on screen, of every stroke that lives at
 *   the same time; and it never enters a solid thing (trees, boulders, rim rocks, landmarks, the wind sock, the F4
 *   curbs). No stroke comes closer than ~6 m to the eye or spans more than ~17 deg of the view.
 *
 * Cost: ONE dynamic geometry (every ribbon merged, rewritten on the CPU each frame) on ONE unlit blended material:
 * one transparent draw, no shadow, no outline. A dynamic geometry is never frustum-culled. The placement tests run
 * only when a stroke starts a new cycle (about two per second).
 *
 * Determinism: every ribbon is a pure function of WIND.time, its own seed and the camera when its cycle starts. A
 * camera jump (> 5 m in one frame: bookmarks, captures) or a clock jump (backwards, or > 0.25 s) clears every stroke
 * and places them again in index order, so a frozen capture of a view always shows the same ribbons.
 *
 * Placement: 6-30 m ahead of the camera, 0.6-2.4 m over the ground, only over the meadow turf (cream on the cream
 * cloud sea does not read), and out of a narrow cone on the view axis past 3 m (the F1/F4 portal, the F3 snail).
 */

const COUNT = 16;
/** Samples along each ribbon. */
const SEG = 44;
const VERTS = COUNT * SEG * 2;
/** Camera jump (m) that re-places every ribbon. */
const JUMP = 5;
/** Samples along a whole path for the placement tests. */
const NS = 40;
/** Placement candidates per cycle, and how many of them may reach the costly tests (path, solids, crossings). */
const CANDIDATES = 120;
const ATTEMPTS = 24;
/** Smallest screen gap between two strokes that live at the same time (radians, ~12 px at 900 px high). */
const GAP = 0.016;
/** Closest a stroke may come to the eye (m), and the largest angle its visible length may span (rad). */
const EYE_MIN = 6;
const ANG_MAX = 0.34;

interface Ribbon {
  period: number;
  life: number;
  offset: number;
  seed: number;
  cycle: number;
  /** Scene time when the current cycle started (the stroke lives from start to start + life). */
  start: number;
  ok: boolean;
  // path, fixed for one cycle
  sx: number;
  sz: number;
  len: number;
  trail: number;
  h0: number;
  /** Lowest height of the ribbon (unused since wave 4; kept for the path formula). */
  floor: number;
  ampS: number;
  freqS: number;
  phS: number;
  /** Direction of the S displacement (unit, faces the eye when the cycle starts). */
  dX: number;
  dY: number;
  dZ: number;
  ampU: number;
  freqU: number;
  phU: number;
  curlAt: number;
  curlW: number;
  curlR: number;
  curlDir: number;
  width: number;
  alpha: number;
  /** (sim-10) Wind direction of this cycle (WIND.dir, or windDirAt with the field on). */
  wx: number;
  wz: number;
  /** Ground height at 9 points along the straight path (smooth terrain follow). */
  ground: Float32Array;
  /** The whole path (NS world points) for the crossing test. */
  samp: Float32Array;
  /** Path parameter of each sample (uniform, plus dense samples through the loop). */
  tau: Float32Array;
  /** The stroke drawn in the last update (SEG world points) and whether it was drawn (for checks). */
  vis: Float32Array;
  drawn: boolean;
}

const sstep = (e0: number, e1: number, x: number) => {
  const t = Math.min(1, Math.max(0, (x - e0) / (e1 - e0)));
  return t * t * (3 - 2 * t);
};

/** A solid thing a stroke must not enter: a vertical cylinder (x, z, r) between heights y0 and y1. */
interface Solid {
  x: number;
  z: number;
  r: number;
  y0: number;
  y1: number;
}
let solidCache: Solid[] | null = null;
function solids(): Solid[] {
  if (solidCache) return solidCache;
  const o: Solid[] = [];
  const g = sampleMeadowHeight;
  for (const t of TREE_SITES) {
    const y = g(t.x, t.z) + 18 * sampleCliffDrop(t.x, t.z);
    // trunk, root flare and the low boughs; then the crown (overlapping height ranges: no gap between them)
    o.push({ x: t.x, z: t.z, r: 0.9 + 0.7 * t.scale, y0: -1e9, y1: y + 2.6 * t.scale });
    o.push({ x: t.x, z: t.z, r: 3.5 * t.scale, y0: y + 2.1 * t.scale, y1: 1e9 });
  }
  for (const b of [...placedBoulders(), ...rimRockSites(), ...springCurbSites()]) {
    o.push({ x: b.x, z: b.z, r: b.r * 1.2 + 0.3, y0: -1e9, y1: g(b.x, b.z) + b.r * 1.6 + 0.35 });
  }
  const site = (x: number, z: number, r: number, h: number) => o.push({ x, z, r, y0: -1e9, y1: g(x, z) + h });
  site(PORTAL_POS.x, PORTAL_POS.z, 4.4, 9); // arch, piers and crystals
  site(WINDMILL_SITE.x, WINDMILL_SITE.z, 5.6, 26); // tower, sails and the ruin ring
  site(CAMP_SITE.x, CAMP_SITE.z, 3.0, 4.5);
  site(SWORD_RUIN_SITE.x, SWORD_RUIN_SITE.z, 2.9, 3.6); // pedestal and the fallen stones
  site(WIND_SOCK.x, WIND_SOCK.z, 0.6 + WIND_SOCK.length, WIND_SOCK.pole + 0.8);
  for (const c of f4CurbSites()) site(c.x, c.z, 1.05, 1.4);
  solidCache = o;
  return o;
}

/** Shortest distance between segments a0-a1 and b0-b1 in 2D. */
function segDist(ax: number, ay: number, bx: number, by: number, cx: number, cy: number, dx: number, dy: number): number {
  // proper crossing first
  const d1 = (dx - cx) * (ay - cy) - (dy - cy) * (ax - cx);
  const d2 = (dx - cx) * (by - cy) - (dy - cy) * (bx - cx);
  const d3 = (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
  const d4 = (bx - ax) * (dy - ay) - (by - ay) * (dx - ax);
  if (d1 * d2 < 0 && d3 * d4 < 0) return 0;
  const pt = (px: number, py: number, qx: number, qy: number, rx: number, ry: number) => {
    const ux = rx - qx, uy = ry - qy;
    const l2 = ux * ux + uy * uy;
    const t = l2 > 0 ? Math.min(1, Math.max(0, ((px - qx) * ux + (py - qy) * uy) / l2)) : 0;
    return Math.hypot(px - qx - ux * t, py - qy - uy * t);
  };
  return Math.min(pt(ax, ay, cx, cy, dx, dy), pt(bx, by, cx, cy, dx, dy), pt(cx, cy, ax, ay, bx, by), pt(dx, dy, ax, ay, bx, by));
}

/** Screen-space polyline (x = lateral / forward, y = rise / forward) of n world points; points behind the eye are NaN. */
function project(src: Float32Array, n: number, out: Float32Array, cam: readonly number[]): void {
  const [cx, cy, cz, fx, fz] = cam;
  for (let i = 0; i < n; i++) {
    const rx = src[i * 3] - cx, ry = src[i * 3 + 1] - cy, rz = src[i * 3 + 2] - cz;
    const f = rx * fx + rz * fz;
    if (f < 0.5) {
      out[i * 2] = NaN;
      out[i * 2 + 1] = NaN;
      continue;
    }
    out[i * 2] = (rz * fx - rx * fz) / f;
    out[i * 2 + 1] = ry / f;
  }
}

/** Smallest screen gap between two projected polylines (Infinity when their padded boxes do not meet). */
function polyGap(a: Float32Array, na: number, b: Float32Array, nb: number, pad: number): number {
  let ax0 = Infinity, ax1 = -Infinity, ay0 = Infinity, ay1 = -Infinity;
  let bx0 = Infinity, bx1 = -Infinity, by0 = Infinity, by1 = -Infinity;
  for (let i = 0; i < na; i++) {
    const x = a[i * 2], y = a[i * 2 + 1];
    if (x !== x) continue;
    if (x < ax0) ax0 = x;
    if (x > ax1) ax1 = x;
    if (y < ay0) ay0 = y;
    if (y > ay1) ay1 = y;
  }
  for (let i = 0; i < nb; i++) {
    const x = b[i * 2], y = b[i * 2 + 1];
    if (x !== x) continue;
    if (x < bx0) bx0 = x;
    if (x > bx1) bx1 = x;
    if (y < by0) by0 = y;
    if (y > by1) by1 = y;
  }
  if (ax0 - pad > bx1 || bx0 - pad > ax1 || ay0 - pad > by1 || by0 - pad > ay1) return Infinity;
  // the smallest gap, or the first gap found under `pad` (callers only compare against pad)
  let m = Infinity;
  for (let i = 0; i + 1 < na; i++) {
    const p0 = a[i * 2], p1 = a[i * 2 + 1], p2 = a[i * 2 + 2], p3 = a[i * 2 + 3];
    if (p0 !== p0 || p2 !== p2) continue;
    const px0 = Math.min(p0, p2) - pad, px1 = Math.max(p0, p2) + pad, py0 = Math.min(p1, p3) - pad, py1 = Math.max(p1, p3) + pad;
    for (let j = 0; j + 1 < nb; j++) {
      const q0 = b[j * 2], q1 = b[j * 2 + 1], q2 = b[j * 2 + 2], q3 = b[j * 2 + 3];
      if (q0 !== q0 || q2 !== q2) continue;
      if ((q0 < px0 && q2 < px0) || (q0 > px1 && q2 > px1) || (q1 < py0 && q3 < py0) || (q1 > py1 && q3 > py1)) continue;
      const d = segDist(p0, p1, p2, p3, q0, q1, q2, q3);
      if (d < m) m = d;
      if (m < pad) return m;
    }
  }
  return m;
}

/** True when the padded screen boxes of two projected polylines (n points each) overlap. */
function boxesMeet(a: Float32Array, b: Float32Array, n: number, pad: number): boolean {
  let ax0 = Infinity, ax1 = -Infinity, ay0 = Infinity, ay1 = -Infinity;
  let bx0 = Infinity, bx1 = -Infinity, by0 = Infinity, by1 = -Infinity;
  for (let i = 0; i < n; i++) {
    const x = a[i * 2], y = a[i * 2 + 1];
    if (x === x) {
      ax0 = Math.min(ax0, x); ax1 = Math.max(ax1, x); ay0 = Math.min(ay0, y); ay1 = Math.max(ay1, y);
    }
    const u = b[i * 2], v = b[i * 2 + 1];
    if (u === u) {
      bx0 = Math.min(bx0, u); bx1 = Math.max(bx1, u); by0 = Math.min(by0, v); by1 = Math.max(by1, v);
    }
  }
  return !(ax0 - pad > bx1 || bx0 - pad > ax1 || ay0 - pad > by1 || by0 - pad > ay1);
}

/** True when a world point is inside a solid. */
function inSolid(x: number, y: number, z: number, pad: number, list: readonly Solid[] = solids()): boolean {
  for (const s of list) {
    if (y < s.y0 - pad || y > s.y1 + pad) continue;
    const dx = x - s.x, dz = z - s.z, r = s.r + pad;
    if (dx * dx + dz * dz < r * r) return true;
  }
  return false;
}

export interface WindRibbons {
  mesh: Mesh3D;
  /** Ribbons drawn in the last update (for checks). */
  visible(): number;
  update(): void;
}

/** Check of the strokes drawn in the last update (harness: `--print "__windRibbonCheck()"`). */
export interface WindRibbonCheck {
  shown: number;
  /** Pairs of drawn strokes closer than half the placement gap on screen. */
  crossings: number;
  /** Drawn stroke points inside a solid. */
  solidHits: number;
  /** Closest drawn point to the eye (m). */
  minEye: number;
  /** Largest screen angle a drawn stroke spans (rad). */
  maxAngle: number;
  fails: Record<string, number>;
  hitInfo: unknown;
  crossInfo: unknown;
}
let checkFn: ((reset?: boolean) => WindRibbonCheck) | null = null;
/** Placement outcomes since load (attempt failures by test; `placed` / `none` per cycle). */
const fails = { turf: 0, endOn: 0, axis: 0, solidPre: 0, solid: 0, eye: 0, crown: 0, cross: 0, placed: 0, none: 0, ms: 0, maxMs: 0 };
export function windRibbonCheck(reset = false): WindRibbonCheck | null {
  return checkFn ? checkFn(reset) : null;
}

export function buildWindRibbons(root: Container3D): WindRibbons {
  const idx = new Uint16Array(COUNT * (SEG - 1) * 6);
  for (let r = 0, i = 0; r < COUNT; r++) {
    const base = r * SEG * 2;
    for (let s = 0; s < SEG - 1; s++) {
      const a = base + s * 2;
      idx[i++] = a;
      idx[i++] = a + 1;
      idx[i++] = a + 2;
      idx[i++] = a + 2;
      idx[i++] = a + 1;
      idx[i++] = a + 3;
    }
  }
  const geometry = new Geometry3D({
    positions: new Float32Array(VERTS * 3),
    colors: new Float32Array(VERTS * 4),
    indices: idx,
    dynamic: true,
  });
  // write straight into the attribute buffers (the geometry may hold copies of the arrays passed in)
  const positions = geometry.attributes.aPosition.buffer.data as Float32Array;
  const colors = geometry.attributes.aColor.buffer.data as Float32Array;
  const material = new FlatMaterial({
    baseColor: 0xffffff,
    vertexColors: true,
    alphaMode: 'blend',
    doubleSided: true,
    label: 'meadow-wind-ribbons',
  });
  const mesh = new Mesh3D({ geometry, material, castShadow: false, receiveShadow: false, label: 'meadow-wind-ribbons', parent: root });

  // warm cream, halfway from cloth cream to white (linear); unlit, below the bloom threshold
  const c0 = lin(PALETTE.clothCream);
  const col = [c0[0] * 0.5 + 0.5, c0[1] * 0.5 + 0.5, c0[2] * 0.55 + 0.4];

  const rand = mulberry32(61031);
  const ribbons: Ribbon[] = Array.from({ length: COUNT }, (_, i) => {
    const period = 6.2 + rand() * 3.2;
    return {
      period,
      life: period * (0.6 + rand() * 0.12),
      offset: rand() * period + i * 0.37,
      seed: 1000 + i * 7919,
      cycle: -1e9,
      start: -1e9,
      ok: false,
      sx: 0, sz: 0, len: 0, trail: 0, h0: 0, floor: -1e9, ampS: 0, freqS: 0, phS: 0, dX: 0, dY: 1, dZ: 0,
      ampU: 0, freqU: 0, phU: 0, curlAt: 0, curlW: 0, curlR: 0, curlDir: 1, width: 0, alpha: 0, wx: WIND.dirX, wz: WIND.dirZ,
      ground: new Float32Array(9),
      samp: new Float32Array(NS * 3),
      tau: new Float32Array(NS),
      vis: new Float32Array(SEG * 3),
      drawn: false,
    };
  });

  let camX = 0, camY = 0, camZ = 0, fwX = 0, fwZ = -1, tanH = 1;
  const camNow = () => [camX, camY, camZ, fwX, fwZ] as const;

  // (wave 3 M2) F2 weak spot: strokes gathered round the windswept cliff tree and one climbed through its crown.
  // Beside the tree a stroke stays low; a stroke over the crown as seen from the eye (a cone from the eye round the
  // crown, in front of it) is re-placed. Only the offending strokes change; every other stroke keeps its cycle.
  // the frozen wave 3 tree list (meadowPatches): an appended TREE_SITE further west never becomes the cliff tree
  const cliffTree = COVER_TREES_W3.reduce((a, t) => (t.x < a.x ? t : a), COVER_TREES_W3[0]);
  // the windswept trunk leans toward +x/+z (its bounding sphere sits ~(0.8, 1.0) m off the base): crown centre beyond it
  const crownX = cliffTree.x + 1.45 * cliffTree.scale, crownZ = cliffTree.z + 1.8 * cliffTree.scale;
  const crownY = sampleMeadowHeight(cliffTree.x, cliffTree.z) + 18 * sampleCliffDrop(cliffTree.x, cliffTree.z) + 4.4 * cliffTree.scale;
  const crownR = 4.2 * cliffTree.scale;
  const overCrown = (R: Ribbon): boolean => {
    const wx = crownX - camX, wy = crownY - camY, wz = crownZ - camZ;
    const D = Math.hypot(wx, wy, wz);
    if (D < crownR + 1) return false;
    const k = (crownR + 0.5) / D;
    for (let s = 0; s < NS; s++) {
      const vx = R.samp[s * 3] - camX, vy = R.samp[s * 3 + 1] - camY, vz = R.samp[s * 3 + 2] - camZ;
      const t = (vx * wx + vy * wy + vz * wz) / D;
      if (t <= 0.5 || t > D + crownR) continue;
      const perp2 = vx * vx + vy * vy + vz * vz - t * t;
      if (perp2 < t * t * k * k) return true;
    }
    return false;
  };
  let lastCX = Infinity, lastCY = Infinity, lastCZ = Infinity, lastT = -Infinity;
  let shown = 0;
  const scrA = new Float32Array(Math.max(NS, SEG) * 2);
  const scrB = new Float32Array(Math.max(NS, SEG) * 2);

  const winA = new Float32Array((NS + 2) * 2);
  const winB = new Float32Array((NS + 2) * 2);
  /** The part of a projected path (NS points) drawn at any age in age0..age1, into out; returns its point count. */
  const windowOf = (R: Ribbon, age0: number, age1: number, src: Float32Array, out: Float32Array): number => {
    const a = Math.min(1, Math.max(0, age0 * (1 + R.trail) - R.trail));
    const b = Math.min(1, Math.max(0, age1 * (1 + R.trail)));
    const T = R.tau;
    let n = 0;
    const put = (f: number) => {
      let i = 0;
      while (i < NS - 2 && T[i + 1] <= f) i++;
      const k = Math.min(1, Math.max(0, (f - T[i]) / Math.max(1e-6, T[i + 1] - T[i])));
      out[n * 2] = src[i * 2] + (src[i * 2 + 2] - src[i * 2]) * k;
      out[n * 2 + 1] = src[i * 2 + 1] + (src[i * 2 + 3] - src[i * 2 + 1]) * k;
      n++;
    };
    put(a);
    for (let i = 0; i < NS; i++) {
      if (T[i] > a && T[i] < b) {
        out[n * 2] = src[i * 2];
        out[n * 2 + 1] = src[i * 2 + 1];
        n++;
      }
    }
    put(b);
    return n;
  };
  /** True when R's stroke would cross (or nearly touch, on screen) another stroke drawn at the same moment. */
  /** True when the strokes of R (path projected in scrA) and O come closer than GAP on screen while both are drawn. */
  const crossesPair = (R: Ribbon, O: Ribbon, cam: readonly number[]): boolean => {
    const t0 = Math.max(R.start, O.start), t1 = Math.min(R.start + R.life, O.start + O.life);
    if (t1 <= t0) return false;
    project(O.samp, NS, scrB, cam);
    // whole paths far apart on screen: no window can meet
    if (!boxesMeet(scrA, scrB, NS, GAP)) return false;
    // time steps; each window covers all the path its stroke draws during the step (no crossing slips between)
    const steps = 8;
    for (let k = 0; k < steps; k++) {
      const ta = t0 + ((t1 - t0) * k) / steps, tb = t0 + ((t1 - t0) * (k + 1)) / steps;
      const nA = windowOf(R, (ta - R.start) / R.life, (tb - R.start) / R.life, scrA, winA);
      const nB = windowOf(O, (ta - O.start) / O.life, (tb - O.start) / O.life, scrB, winB);
      if (polyGap(winA, nA, winB, nB, GAP) < GAP) return true;
    }
    return false;
  };
  const crossesLive = (R: Ribbon): boolean => {
    const cam = camNow();
    project(R.samp, NS, scrA, cam);
    for (const O of ribbons) {
      if (O !== R && O.ok && crossesPair(R, O, cam)) return true;
    }
    return false;
  };
  const near: Solid[] = [];

  /** Places ribbon R for its current cycle, relative to the camera now. */
  const place = (R: Ribbon) => {
    const t0 = performance.now();
    placeInner(R);
    const ms = performance.now() - t0;
    fails.ms += ms;
    fails.maxMs = Math.max(fails.maxMs, ms);
  };
  const placeInner = (R: Ribbon) => {
    const rng = mulberry32(R.seed + R.cycle * 104729);
    // (sim-10, Neon r2) with the field on, each candidate runs along the eddy at its own anchor (below)
    let wx = WIND.dirX, wz = WIND.dirZ;
    R.wx = wx;
    R.wz = wz;
    R.ok = false;
    for (let cand = 0, costly = 0; cand < CANDIDATES && costly < ATTEMPTS; cand++) {
      // every candidate draws the same number of values (fixed sequence)
      const d = 6 + 24 * Math.pow(rng(), 1.35);
      const a = (rng() * 2 - 1) * Math.atan(tanH) * 0.88;
      const len = 5.5 + rng() * 2;
      const trail = 0.32 + rng() * 0.1;
      const h0 = 0.6 + rng() * 1.1;
      const waves = 0.95 + rng() * 0.35;
      const ampK = 0.13 + rng() * 0.06;
      const phS = rng() * Math.PI * 2;
      const ampU = 0.06 + rng() * 0.12;
      const freqU = 0.35 + rng() * 0.4;
      const phU = rng() * Math.PI * 2;
      const curl = rng() < 0.42;
      const curlAt = 0.5 + rng() * 0.3;
      const curlW = 0.05 + rng() * 0.025;
      const curlR = 0.15 + rng() * 0.1;
      const curlDir = rng() < 0.5 ? -1 : 1;
      const width = 0.09 + rng() * 0.04;
      const alpha = 0.45 + rng() * 0.13;

      const ca = Math.cos(a), sa = Math.sin(a);
      // camera right on xz = (-fwZ, fwX)
      const ax = camX + (fwX * ca - fwZ * sa) * d;
      const az = camZ + (fwZ * ca + fwX * sa) * d;
      // (sim-10, Neon r2) the gust at the anchor when the cycle starts: local eddy direction, livelier S and curl
      const gP = GUSTY ? windGustAt(ax, az, R.start) : 0;
      if (GUSTY) {
        windDirAt(ax, az, R.start, dirTmp);
        wx = dirTmp[0];
        wz = dirTmp[1];
        R.wx = wx;
        R.wz = wz;
      }
      const sx = ax - wx * len * 0.5;
      const sz = az - wz * len * 0.5;
      // cheap tests first. A stroke seen along the wind foreshortens to a dash: try another spot.
      const vx = ax - camX, vz = az - camZ;
      const vh = Math.hypot(vx, vz) || 1;
      if (Math.abs(vx * wx + vz * wz) / vh > 0.86) { fails.endOn++; continue; }
      // the straight path must not cross the view axis (the S is tested below)
      let ok = true;
      for (let k = 0, prevLat = 0; k < 9 && ok; k++) {
        const rx = sx + wx * len * (k / 8) - camX, rz = sz + wz * len * (k / 8) - camZ;
        const fwd = rx * fwX + rz * fwZ;
        const lat = rz * fwX - rx * fwZ;
        if (fwd > 3 && (Math.abs(lat) < fwd * 0.1 || (k > 0 && lat * prevLat < 0))) ok = false;
        prevLat = lat;
      }
      if (!ok) { fails.axis++; continue; }
      // only over the meadow turf (never from out over the sea: cream on cream, and the hull spurs stand there)
      for (let k = 0; k < 9 && ok; k++) {
        const px = sx + wx * len * (k / 8);
        const pz = sz + wz * len * (k / 8);
        if (Math.abs(px) > 54 || Math.abs(pz) > 54 || sampleCliffDrop(px, pz) > 0.2) ok = false;
        R.ground[k] = sampleMeadowHeight(px, pz);
      }
      if (!ok) { fails.turf++; continue; }
      // the solids near this stroke (the tests below read only these)
      near.length = 0;
      for (const q of solids()) {
        const r = len * 0.5 + (GUSTY ? 1.4 : 1) + q.r;
        if ((q.x - ax) * (q.x - ax) + (q.z - az) * (q.z - az) < r * r) near.push(q);
      }
      // the straight path must stay clear of solids (the exact S path is tested below)
      for (let k = 0; k < 9 && ok; k++) {
        const px = sx + wx * len * (k / 8), pz = sz + wz * len * (k / 8);
        if (inSolid(px, R.ground[k] + h0, pz, 0.2, near)) ok = false;
      }
      if (!ok) { fails.solidPre++; continue; }
      costly++;
      // the S lies in the plane that faces the eye: d = view x wind (vertical from eye level, sideways from above)
      const vy = R.ground[4] + h0 - camY;
      let dX = vy * wz, dY = vz * wx - vx * wz, dZ = -vy * wx;
      const dl = Math.hypot(dX, dY, dZ) || 1;
      dX /= dl; dY /= dl; dZ /= dl;
      R.sx = sx;
      R.sz = sz;
      R.len = len;
      R.trail = trail;
      R.freqS = waves / trail;
      R.ampS = (len / R.freqS) * ampK * (GUSTY ? 1 + 0.45 * gP : 1);
      R.phS = phS;
      R.dX = dX;
      R.dY = dY;
      R.dZ = dZ;
      R.ampU = ampU;
      R.freqU = freqU;
      R.phU = phU;
      R.curlAt = curl ? curlAt : -1;
      R.curlW = curlW;
      R.curlR = GUSTY ? curlR * (1 + 0.2 * gP) : curlR;
      R.curlDir = curlDir;
      R.width = width;
      R.alpha = alpha;
      R.floor = -1e9;
      // high enough that the S (and a downward loop) never dips into the grass
      const dip = Math.abs(dY) * (R.ampS + (curl ? 2 * R.curlR : 0)) + ampU;
      R.h0 = Math.max(h0, 0.55 + dip);
      const mx = ax - crownX, mz = az - crownZ;
      if (mx * mx + mz * mz < 64) R.h0 = Math.min(R.h0, Math.max(0.85, 0.55 + dip));
      // (wave 5 M2, creative round 4) close to the eye a low stroke over the flowers reads as a white garden hose: a
      // stroke placed nearer than ~16-24 m rides above ~2.6 m (over the eye line, in the canopy air, not across the
      // trunks). Not under the F2 cliff crown (its own rule above). The solid and crown tests below check the raised path.
      const nearK = 1 - sstep(16, 24, d);
      if (nearK > 0 && mx * mx + mz * mz >= 64) R.h0 += Math.max(0, 2.6 - R.h0) * nearK;
      // the whole path: eye distance, view-axis cone (F1/F4 portal, F3 snail), solids
      let minEye = Infinity, prevLat = 0;
      // sample parameters: uniform, or 28 uniform + 12 through the loop (the loop turns fastest in its middle)
      if (curl) {
        const CL = 12, U = NS - CL;
        let iu = 0, ic = 0;
        for (let s = 0; s < NS; s++) {
          const tu = iu < U ? iu / (U - 1) : 2;
          const tc = ic < CL ? curlAt - curlW + 2 * curlW * (0.12 + (0.76 * (ic + 0.5)) / CL) : 2;
          if (tu <= tc) { R.tau[s] = tu; iu++; } else { R.tau[s] = tc; ic++; }
        }
      } else {
        for (let s = 0; s < NS; s++) R.tau[s] = s / (NS - 1);
      }
      for (let s = 0; s < NS && ok; s++) {
        pathAt(R, R.tau[s]);
        R.samp[s * 3] = P[0];
        R.samp[s * 3 + 1] = P[1];
        R.samp[s * 3 + 2] = P[2];
        const rx = P[0] - camX, ry = P[1] - camY, rz = P[2] - camZ;
        minEye = Math.min(minEye, Math.hypot(rx, ry, rz));
        const fwd = rx * fwX + rz * fwZ;
        const lat = rz * fwX - rx * fwZ;
        if (fwd > 3 && (Math.abs(lat) < fwd * 0.12 + 0.25 || (s > 0 && lat * prevLat < 0))) { ok = false; fails.axis++; }
        prevLat = lat;
        if (ok && inSolid(P[0], P[1], P[2], 0.15, near)) { ok = false; fails.solid++; }
      }
      if (!ok) continue;
      // close to the eye a stroke would be a long plank across the frame
      if (minEye < Math.max(EYE_MIN, (trail * len * 1.15) / ANG_MAX)) { fails.eye++; continue; }
      if (overCrown(R)) { fails.crown++; continue; }
      // no stroke crosses (or nearly touches, on screen) a stroke that is drawn at the same time
      if (crossesLive(R)) { fails.cross++; continue; }
      R.ok = true;
      fails.placed++;
      return;
    }
    fails.none++;
  };

  const P = [0, 0, 0];
  const dirTmp: [number, number] = [0, 0];
  /** Point on ribbon R's path at tau 0..1 (tail start .. path end), into P. */
  const pathAt = (R: Ribbon, tau: number) => {
    const wx = R.wx, wz = R.wz;
    const along = tau * R.len;
    let s = R.ampS * Math.sin(tau * R.freqS * Math.PI * 2 + R.phS);
    const up = R.ampU * Math.sin(tau * R.freqU * Math.PI * 2 + R.phU);
    let fwd = 0;
    if (R.curlAt >= 0) {
      const u = (tau - (R.curlAt - R.curlW)) / (2 * R.curlW);
      if (u > 0 && u < 1) {
        // one loop in the S plane (the plane that faces the eye): reads as a curl, not a ring
        const th = sstep(0, 1, u) * Math.PI * 2;
        s += R.curlDir * R.curlR * (1 - Math.cos(th));
        fwd -= R.curlR * Math.sin(th);
      }
    }
    const gk = Math.min(7.999, Math.max(0, tau * 8));
    const gi = Math.floor(gk);
    const gy = R.ground[gi] + (R.ground[gi + 1] - R.ground[gi]) * (gk - gi);
    P[0] = R.sx + wx * (along + fwd) + R.dX * s;
    P[1] = Math.max(gy + R.h0, R.floor) + up + R.dY * s;
    P[2] = R.sz + wz * (along + fwd) + R.dZ * s;
  };

  const pts = new Float32Array(SEG * 3);

  checkFn = (reset = false) => {
    if (reset) for (const k of Object.keys(fails) as (keyof typeof fails)[]) fails[k] = 0;
    const cam = camNow();
    let crossings = 0, solidHits = 0, minEye = Infinity, maxAngle = 0;
    let hitInfo: unknown = null;
    let crossInfo: unknown = null;
    const drawn = ribbons.filter((R) => R.drawn);
    for (let i = 0; i < drawn.length; i++) {
      const A = drawn[i];
      project(A.vis, SEG, scrA, cam);
      let ang = 0;
      for (let s = 0; s + 1 < SEG; s++) {
        const dx = scrA[s * 2 + 2] - scrA[s * 2], dy = scrA[s * 2 + 3] - scrA[s * 2 + 1];
        if (dx === dx && dy === dy) ang += Math.hypot(dx, dy);
      }
      maxAngle = Math.max(maxAngle, ang);
      for (let s = 0; s < SEG; s++) {
        const x = A.vis[s * 3], y = A.vis[s * 3 + 1], z = A.vis[s * 3 + 2];
        minEye = Math.min(minEye, Math.hypot(x - camX, y - camY, z - camZ));
        if (inSolid(x, y, z, 0)) {
          solidHits++;
          const so = solids().find((q) => y >= q.y0 && y <= q.y1 && Math.hypot(x - q.x, z - q.z) < q.r);
          hitInfo ??= { r: ribbons.indexOf(A), s, p: [x, y, z].map((v) => +v.toFixed(2)), solid: so, curl: A.curlAt, samp: Array.from(A.samp.slice(0, 6)) };
        }
      }
      for (let j = i + 1; j < drawn.length; j++) {
        project(drawn[j].vis, SEG, scrB, cam);
        if (polyGap(scrA, SEG, scrB, SEG, GAP * 0.5) < GAP * 0.5) {
          crossings++;
          const B = drawn[j];
          crossInfo ??= (() => {
            const t = WIND.time;
            const gapVis = polyGap(scrA, SEG, scrB, SEG, 0);
            const sa = new Float32Array(NS * 2), sb = new Float32Array(NS * 2);
            project(A.samp, NS, sa, cam);
            project(B.samp, NS, sb, cam);
            const wa = new Float32Array((NS + 2) * 2), wb = new Float32Array((NS + 2) * 2);
            const na = windowOf(A, (t - A.start) / A.life, (t - A.start) / A.life, sa, wa);
            const nb = windowOf(B, (t - B.start) / B.life, (t - B.start) / B.life, sb, wb);
            const gapWin = polyGap(wa, na, wb, nb, 0);
            const va = new Float32Array(SEG * 2);
            project(A.vis, SEG, va, cam);
            return { gapVis, gapWin, na, nb, wa: Array.from(wa.slice(0, na * 2)).map((v) => +v.toFixed(4)), va: Array.from(va).filter((_, i) => i % 8 < 2).map((v) => +v.toFixed(4)), aCurl: A.curlAt, aTrail: A.trail, bCurl: B.curlAt, aStart: A.start, aLife: A.life, bStart: B.start, bLife: B.life };
          })();
        }
      }
    }
    return { shown: drawn.length, crossings, solidHits, minEye, maxAngle, fails: { ...fails }, hitInfo, crossInfo };
  };
  // harness hook (a dynamic import may load a second copy of this module after an HMR edit)
  (globalThis as { __windRibbonCheck?: (reset?: boolean) => WindRibbonCheck }).__windRibbonCheck = checkFn;

  return {
    mesh,
    visible: () => shown,
    update() {
      let cur: Container3D | null = mesh;
      while (cur) {
        if (!cur.visible) return;
        cur = cur.parent;
      }
      const view = mesh.view3d;
      const cam = view?.camera;
      if (!cam) return;
      camX = cam.position.x;
      camY = cam.position.y;
      camZ = cam.position.z;
      // camera forward = -Z rotated by the camera quaternion (xz part, normalised)
      const q = cam.quaternion;
      const fx = -2 * (q.x * q.z + q.w * q.y);
      const fz = -(1 - 2 * (q.x * q.x + q.y * q.y));
      const fl = Math.hypot(fx, fz) || 1;
      fwX = fx / fl;
      fwZ = fz / fl;
      const aspect = view.width > 0 && view.height > 0 ? view.width / view.height : 16 / 9;
      tanH = Math.tan(((cam.fov ?? 60) * Math.PI) / 360) * aspect;
      const t = WIND.time;
      const jumped = Math.hypot(camX - lastCX, camY - lastCY, camZ - lastCZ) > JUMP || t < lastT - 1e-6 || t - lastT > 0.25;
      lastCX = camX;
      lastCY = camY;
      lastCZ = camZ;
      lastT = t;
      // a jump clears every stroke first, so each one is placed against the strokes placed before it in this pass only
      if (jumped) for (const R of ribbons) { R.ok = false; R.cycle = -1e9; }

      // world size of one screen pixel per metre of distance
      const pixel = (2 * Math.tan(((cam.fov ?? 60) * Math.PI) / 360)) / Math.max(400, view.height || 900);
      shown = 0;
      for (let r = 0; r < COUNT; r++) {
        const R = ribbons[r];
        const tt = t + R.offset;
        const cycle = Math.floor(tt / R.period);
        if (cycle !== R.cycle) {
          R.cycle = cycle;
          R.start = cycle * R.period - R.offset;
          place(R);
        }
        const age = (tt - cycle * R.period) / R.life;
        const base = r * SEG * 2;
        if (!R.ok || age <= 0 || age >= 1) {
          R.drawn = false;
          for (let v = 0; v < SEG * 2; v++) colors[(base + v) * 4 + 3] = 0;
          for (let v = 0; v < SEG * 2; v++) {
            positions[(base + v) * 3] = camX;
            positions[(base + v) * 3 + 1] = -500;
            positions[(base + v) * 3 + 2] = camZ;
          }
          continue;
        }
        shown++;
        R.drawn = true;
        // the head runs 0 .. 1 + trail; the tail follows `trail` behind (draw in, travel, draw out)
        const head = age * (1 + R.trail);
        const tail = Math.max(0, head - R.trail);
        const hd = Math.min(1, head);
        const fade = sstep(0, 0.12, age) * (1 - sstep(0.8, 1, age));
        for (let s = 0; s < SEG; s++) {
          pathAt(R, tail + (hd - tail) * (s / (SEG - 1)));
          pts[s * 3] = P[0];
          pts[s * 3 + 1] = P[1];
          pts[s * 3 + 2] = P[2];
        }
        R.vis.set(pts);
        const span = (hd - tail) / Math.max(R.trail, 1e-3); // 0..1: how much of the full stroke is drawn
        // (wave 5 M2) a stroke that rides low over the grass is fainter (creative round 4: lower alpha near the ground)
        const lowK = 0.45 + 0.55 * sstep(1.0, 2.4, R.h0);
        // (sim-10, Neon r1 B2) whisper-soft in a lull, awake in a gust cell; the peak stays <= 0.62
        let gustK = 1;
        let gustW = 1;
        let gustL = 1;
        if (GUSTY) {
          // (Neon r2) about 6:1 gust-to-lull contrast (peak alpha <= 0.76), 30 % fuller and 18 % brighter in a gust
          const m = (SEG >> 1) * 3;
          const g = windGustAt(pts[m], pts[m + 2], t);
          gustK = Math.min(0.76 / R.alpha, 0.24 + 1.36 * sstep(0.12, 0.72, g));
          gustW = 1 + 0.3 * sstep(0.15, 0.8, g);
          gustL = 1 + 0.18 * sstep(0.25, 0.85, g);
        }
        for (let s = 0; s < SEG; s++) {
          const u = s / (SEG - 1); // 0 tail .. 1 head
          const i0 = Math.max(0, s - 1);
          const i1 = Math.min(SEG - 1, s + 1);
          let tx = pts[i1 * 3] - pts[i0 * 3];
          let ty = pts[i1 * 3 + 1] - pts[i0 * 3 + 1];
          let tz = pts[i1 * 3 + 2] - pts[i0 * 3 + 2];
          const tl = Math.hypot(tx, ty, tz) || 1;
          tx /= tl; ty /= tl; tz /= tl;
          const px = pts[s * 3], py = pts[s * 3 + 1], pz = pts[s * 3 + 2];
          let vx = camX - px, vy = camY - py, vz = camZ - pz;
          const dist = Math.hypot(vx, vy, vz) || 1;
          vx /= dist; vy /= dist; vz /= dist;
          // camera-facing side vector = tangent x view; |tangent x view| = sin of the view angle (edge-on: 0)
          let nx = ty * vz - tz * vy;
          let ny = tz * vx - tx * vz;
          let nz = tx * vy - ty * vx;
          let nl = Math.hypot(nx, ny, nz);
          const edge = sstep(0.15, 0.45, nl);
          if (nl < 0.25) {
            const k = nl / 0.25;
            nx = nx * k + -R.wz * (1 - k);
            ny = ny * k;
            nz = nz * k + R.wx * (1 - k);
            nl = Math.hypot(nx, ny, nz) || 1;
          }
          nx /= nl; ny /= nl; nz /= nl;
          // tapered stroke: pointed tail and head, fullest a little past the middle; 1.6-6 px wide on screen (no
          // shimmer far away, no flat plank close to the camera)
          const prof = Math.sin(Math.PI * Math.pow(u, 1.35));
          const px1 = dist * pixel;
          // (wave 5 M2) thinner near the eye (3 px under ~14 m, 5.5 px past ~28 m), so a close stroke is a line, not a hose
          const wMax = (3 + 2.5 * sstep(14, 28, dist)) * px1;
          const w = Math.min(wMax, Math.max(R.width * gustW, 1.6 * px1)) * prof * (0.55 + 0.45 * Math.min(1, span)) * 0.5;
          // (wave 5 M2) broken near the eye (dry-brush gaps, 2-3 pieces under ~14 m) and softer when it rides low
          const brk = 1 - sstep(14, 24, dist);
          const gapK = 1 - brk * 0.9 * (1 - sstep(-0.3, 0.1, Math.sin(u * 19 + R.phS * 3)));
          const a = R.alpha * fade * edge * sstep(0, 0.4, u) * (0.65 + 0.35 * sstep(0.2, 0.9, u)) * (1 - sstep(30, 40, dist))
            * sstep(5, 7, dist) * gapK * lowK * gustK;
          for (let side = 0; side < 2; side++) {
            const v = base + s * 2 + side;
            const sg = side === 0 ? -1 : 1;
            positions[v * 3] = px + nx * w * sg;
            positions[v * 3 + 1] = py + ny * w * sg;
            positions[v * 3 + 2] = pz + nz * w * sg;
            colors[v * 4] = col[0] * gustL;
            colors[v * 4 + 1] = col[1] * gustL;
            colors[v * 4 + 2] = col[2] * gustL;
            colors[v * 4 + 3] = a;
          }
        }
      }
      geometry.attributes.aPosition.buffer.update();
      geometry.attributes.aColor.buffer.update();
    },
  };
}
