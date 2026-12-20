import { OVERLOOK_WALLS, STREAM_COURSE } from '../layout';
import { ISLAND_CRAGS } from './islandCragData';

/**
 * Wave 5 seams (owner: nature; read by nature, stream and overlook). Pure geometry on shared layout data
 * (`STREAM_COURSE`) and the generated crag footprints (`islandCragData.ts`): no rng, no state, so any reader gets the
 * same answer and nothing that reads them re-rolls.
 *
 * Stream (agreed with `stream`, 2026-12-04): the water surface is sampleMeadowHeight(centre) + 0.05 m, flat across the
 * width w. Exclusion corridor = w / 2 + STREAM_MARGIN either side. The bank tint starts at w / 2 - 0.1 m (under the
 * water edge) and runs STREAM_BANK m outward.
 */
export const STREAM_MARGIN = 0.6;
export const STREAM_BANK = 0.5;

const N = STREAM_COURSE.length;
const SX = new Float64Array(N);
const SZ = new Float64Array(N);
const SW = new Float64Array(N);
/** Arc length (m) from the outflow notch to point i. */
const SS = new Float64Array(N);
let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity, maxHw = 0;
for (let i = 0; i < N; i++) {
  const p = STREAM_COURSE[i];
  SX[i] = p.x;
  SZ[i] = p.z;
  SW[i] = p.w;
  SS[i] = i > 0 ? SS[i - 1] + Math.hypot(p.x - SX[i - 1], p.z - SZ[i - 1]) : 0;
  minX = Math.min(minX, p.x);
  maxX = Math.max(maxX, p.x);
  minZ = Math.min(minZ, p.z);
  maxZ = Math.max(maxZ, p.z);
  maxHw = Math.max(maxHw, p.w * 0.5);
}
/** Total course length (m), outflow notch to the rim lip. */
export const STREAM_LENGTH = N > 0 ? SS[N - 1] : 0;
/** Beyond this distance from the centre line nothing of the stream seam applies (fast reject). */
const REACH = maxHw + STREAM_MARGIN + STREAM_BANK + 0.5;

export interface StreamHit {
  /** Distance (m) from the centre line. */
  d: number;
  /** Half the water width there (m). */
  hw: number;
  /** Arc length (m) from the outflow notch to the nearest centre-line point. */
  s: number;
  /** Nearest centre-line point. */
  x: number;
  z: number;
}

const hit: StreamHit = { d: 0, hw: 0, s: 0, x: 0, z: 0 };

/**
 * Nearest point of the stream centre line to (x, z), or null when (x, z) is far from the stream (further than the
 * corridor plus the bank). The result object is shared: copy what you keep.
 */
export function streamNearest(x: number, z: number): StreamHit | null {
  if (N < 2 || x < minX - REACH || x > maxX + REACH || z < minZ - REACH || z > maxZ + REACH) return null;
  let best = Infinity;
  for (let i = 0; i < N - 1; i++) {
    const ax = SX[i], az = SZ[i];
    const dx = SX[i + 1] - ax, dz = SZ[i + 1] - az;
    const l2 = dx * dx + dz * dz || 1e-9;
    let t = ((x - ax) * dx + (z - az) * dz) / l2;
    t = t < 0 ? 0 : t > 1 ? 1 : t;
    const px = ax + dx * t, pz = az + dz * t;
    const d2 = (x - px) * (x - px) + (z - pz) * (z - pz);
    if (d2 < best) {
      best = d2;
      hit.d = Math.sqrt(d2);
      hit.hw = (SW[i] + (SW[i + 1] - SW[i]) * t) * 0.5;
      hit.s = SS[i] + (SS[i + 1] - SS[i]) * t;
      hit.x = px;
      hit.z = pz;
    }
  }
  return hit.d < REACH ? hit : null;
}

/** Distance (m) from (x, z) to the water edge: negative inside the water, large (99) far from the stream. */
export function streamEdgeDist(x: number, z: number): number {
  const h = streamNearest(x, z);
  return h ? h.d - h.hw : 99;
}

/** True inside the stream exclusion corridor (water + `margin` m either side). */
export function inStream(x: number, z: number, margin = STREAM_MARGIN): boolean {
  return streamEdgeDist(x, z) < margin;
}

/**
 * Distance (m) from (x, z) to the nearest crag footprint circle (rim crags and spur tors): negative inside one.
 * `out`, when given, receives [that crag's top y, its radius].
 */
export function cragDist(x: number, z: number, out?: number[]): number {
  let best = 99;
  for (const c of ISLAND_CRAGS) {
    const dx = x - c[0], dz = z - c[1];
    if (Math.abs(dx) > c[2] + 3 || Math.abs(dz) > c[2] + 3) continue;
    const d = Math.hypot(dx, dz) - c[2];
    if (d < best) {
      best = d;
      if (out) {
        out[0] = c[3];
        out[1] = c[2];
      }
    }
  }
  return best;
}

/** True inside a crag footprint grown by `pad` m (ground cover must not poke through the rock). */
export function inCrag(x: number, z: number, pad = 0.15): boolean {
  return cragDist(x, z) < pad;
}

/**
 * (wave 5) Windswept rim trees on the S/E rim (`TREE_SITES`): exposed flag trees, so no
 * woodland floor (ferns, bluebells, toadstools, bluebell haze) but a ring of root tufts, and a small lean outward over
 * the drop. Keyed by position like forest.ts SITE_KINDS.
 */
export const RIM_TREE_KEYS: ReadonlySet<string> = new Set([
  '61,-9', '-17,62', '-24,58', '57.5,13.5',
  // (wave 5 M2) the E-lawn apron copse (no woodland floor: open, wind-pruned) and the W spur terrace tree
  '40,15', '43,18', '37.5,18.5', '-30.2,48.2',
]);
export function isRimTree(t: { x: number; z: number }): boolean {
  return RIM_TREE_KEYS.has(`${t.x},${t.z}`);
}

/**
 * (wave 5, overlook seam) Dry-stone field walls (`OVERLOOK_WALLS`, built by `overlook`, 0.6 m thick):
 * distance (m) from (x, z) to the nearest wall centre line, 99 far from every wall.
 */
const WALL_SEGS: number[] = [];
for (const side of [OVERLOOK_WALLS.north, OVERLOOK_WALLS.south]) {
  for (const line of side) {
    for (let i = 0; i < line.length - 1; i++) WALL_SEGS.push(line[i][0], line[i][1], line[i + 1][0], line[i + 1][1]);
  }
}
export const WALL_HALF = 0.3;
export function wallDist(x: number, z: number): number {
  let best = 99 * 99;
  for (let i = 0; i < WALL_SEGS.length; i += 4) {
    const ax = WALL_SEGS[i], az = WALL_SEGS[i + 1], bx = WALL_SEGS[i + 2], bz = WALL_SEGS[i + 3];
    if (x < Math.min(ax, bx) - 2 || x > Math.max(ax, bx) + 2 || z < Math.min(az, bz) - 2 || z > Math.max(az, bz) + 2) continue;
    const dx = bx - ax, dz = bz - az;
    const l2 = dx * dx + dz * dz || 1e-9;
    let t = ((x - ax) * dx + (z - az) * dz) / l2;
    t = t < 0 ? 0 : t > 1 ? 1 : t;
    const px = ax + dx * t - x, pz = az + dz * t - z;
    best = Math.min(best, px * px + pz * pz);
  }
  return Math.sqrt(best);
}
/** True on a wall footprint grown by `pad` m (no clump through the stones). */
export function onWall(x: number, z: number, pad = 0.12): boolean {
  return wallDist(x, z) < WALL_HALF + pad;
}

/**
 * (wave 5, overlook seam) The A2 pier's base on land (overlook's numbers, 2026-12-04: world x/z, 0.5 m margin
 * included, clockwise) and the footpath to it (overlook's line; nature paints it as a trodden earth path, no slabs).
 */
const OVERLOOK_BASE: readonly (readonly [number, number])[] = [
  [7.7, 58.8], [11.1, 53.9], [17.4, 58.9], [20.8, 61.3], [17.9, 65.4], [14.6, 63.0],
];
const OVERLOOK_PATH: readonly (readonly [number, number])[] = [
  [0, 34], [0.4, 39], [1.2, 44], [2.4, 48.5], [3.9, 52.7], [6.5, 55.0], [7.4, 55.0], [11.5, 57.9], [15.6, 60.7],
];
/** True inside the pier base polygon. */
export function inOverlookBase(x: number, z: number): boolean {
  if (x < 7 || x > 21.5 || z < 53 || z > 66) return false;
  let inside = false;
  const P = OVERLOOK_BASE;
  for (let i = 0, j = P.length - 1; i < P.length; j = i++) {
    const [xi, zi] = P[i];
    const [xj, zj] = P[j];
    if (zi > z !== zj > z && x < ((xj - xi) * (z - zi)) / (zj - zi) + xi) inside = !inside;
  }
  return inside;
}
/** Distance (m) from (x, z) to the overlook footpath centre line, and the path parameter s (m from the F1 end). */
export function overlookPathDist(x: number, z: number, out?: number[]): number {
  if (x < -3 || x > 18 || z < 32 || z > 63) return 99;
  let best = 99 * 99, bs = 0, acc = 0;
  for (let i = 0; i < OVERLOOK_PATH.length - 1; i++) {
    const [ax, az] = OVERLOOK_PATH[i];
    const [bx, bz] = OVERLOOK_PATH[i + 1];
    const dx = bx - ax, dz = bz - az;
    const l = Math.hypot(dx, dz) || 1e-9;
    let t = ((x - ax) * dx + (z - az) * dz) / (l * l);
    t = t < 0 ? 0 : t > 1 ? 1 : t;
    const px = ax + dx * t - x, pz = az + dz * t - z;
    const d2 = px * px + pz * pz;
    if (d2 < best) {
      best = d2;
      bs = acc + t * l;
    }
    acc += l;
  }
  if (out) out[0] = bs;
  return Math.sqrt(best);
}
