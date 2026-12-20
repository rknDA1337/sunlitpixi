import { makeRng } from '../../../geometry/kit/noise.ts';
import { sampleMeadowHeight } from '../../heightfieldMath';
import { insideIsland } from './islandRim';
import { clearingMask, inLateClearing, pathDistance } from './meadowPatches';

/**
 * The walking edge of the island (owner: nature, wave 4 M1 item 2): one closed lip contour where the meadow ends,
 * for the edge crown in the ground cover (MeadowGroundCover section 7) and the rim rocks in the boulder mesh.
 * - West / north: the turf lip where the analytic cliff drop starts (x ~ -24.5, z ~ -34.5).
 * - South / east: the rolled turf rim of the hull (islandRim) and the +-60 square corners.
 * Pure functions of the terrain and their own seeds: nothing here draws from another rng, so no other layout moves.
 */

export interface LipPoint {
  x: number;
  z: number;
  /** Terrain height at the lip. */
  y: number;
  /** Outward unit normal of the contour (toward the drop). */
  nx: number;
  nz: number;
  /** Arc length from the first point (m). */
  s: number;
}

export interface RimRock {
  x: number;
  z: number;
  r: number;
  squash: number;
  moss: number;
}

// a point well inside the island: every ray from it crosses the outline once
const C = { x: 16, z: 10 };
const STEP = 0.5;

function lipAlongRay(cs: number, sn: number): number {
  const h = (r: number) => sampleMeadowHeight(C.x + cs * r, C.z + sn * r);
  for (let r = 8; r < 110; r += 0.1) {
    if (!insideIsland(C.x + cs * r, C.z + sn * r, 0.35)) return r;
    const h0 = h(r);
    if (h0 - h(r + 1) > 0.5 && h0 - h(r + 4) > 2) return r;
  }
  return 110;
}

let lipCache: LipPoint[] | null = null;

/** The lip contour, ~0.5 m spacing, counter-clockwise from the east (theta = atan2(z - 10, x - 16) = -pi). */
export function edgeLip(): readonly LipPoint[] {
  if (lipCache) return lipCache;
  const raw: [number, number][] = [];
  for (let th = -Math.PI; th < Math.PI; ) {
    const cs = Math.cos(th), sn = Math.sin(th);
    const r = lipAlongRay(cs, sn);
    raw.push([C.x + cs * r, C.z + sn * r]);
    th += STEP / Math.max(r, 4);
  }
  const n = raw.length;
  const out: LipPoint[] = [];
  let s = 0;
  for (let i = 0; i < n; i++) {
    const [x, z] = raw[i];
    const [ax, az] = raw[(i + n - 1) % n];
    const [bx, bz] = raw[(i + 1) % n];
    let tx = bx - ax, tz = bz - az;
    const tl = Math.hypot(tx, tz) || 1;
    tx /= tl;
    tz /= tl;
    // the normal that points away from the inner point C
    let nx = tz, nz = -tx;
    if (nx * (x - C.x) + nz * (z - C.z) < 0) {
      nx = -nx;
      nz = -nz;
    }
    if (i > 0) s += Math.hypot(x - raw[i - 1][0], z - raw[i - 1][1]);
    out.push({ x, z, y: sampleMeadowHeight(x, z), nx, nz, s });
  }
  lipCache = out;
  return out;
}

/**
 * Where the edge may be dressed: not in the F2 frame and the windmill corner (x < -4 and z < 4: the F2 lip has its
 * own caps and drapes), not in a clearing (frozen or late, 1 m pad) and not on the path.
 */
export function edgeDressable(x: number, z: number): boolean {
  if (x < -4 && z < 4) return false;
  if (clearingMask(x, z, 1) > 0.05 || inLateClearing(x, z, 1)) return false;
  return pathDistance(x, z) > 2.2;
}

let rockCache: RimRock[] | null = null;

/** Small mossy rocks sitting on the lip every 7-15 m, alone or as a pair (merged into the boulder mesh). */
export function rimRockSites(): readonly RimRock[] {
  if (rockCache) return rockCache;
  const rng = makeRng(8861);
  const lip = edgeLip();
  const rocks: RimRock[] = [];
  let next = 4;
  for (const p of lip) {
    if (p.s < next) continue;
    // fixed draws per cluster, then decide (a late clearing never shifts the clusters after it)
    const gap = rng.range(7, 15);
    const pair = rng() < 0.4;
    const r0 = rng.range(0.5, 1.0), r1 = rng.range(0.28, 0.5);
    const in0 = rng.range(0.25, 0.5), side = rng() < 0.5 ? -1 : 1;
    const sq0 = rng.range(0.55, 0.75), sq1 = rng.range(0.6, 0.8);
    const m0 = rng.range(0.55, 0.95), m1 = rng.range(0.4, 0.8);
    next = p.s + gap;
    const tx = -p.nz, tz = p.nx;
    const x0 = p.x - p.nx * r0 * in0, z0 = p.z - p.nz * r0 * in0;
    if (!edgeDressable(x0, z0)) continue;
    rocks.push({ x: x0, z: z0, r: r0, squash: sq0, moss: m0 });
    if (pair) {
      const d = (r0 + r1) * 0.85 * side;
      rocks.push({ x: x0 + tx * d - p.nx * 0.2, z: z0 + tz * d - p.nz * 0.2, r: r1, squash: sq1, moss: m1 });
    }
  }
  rockCache = rocks;
  return rocks;
}

const CELL = 4;
let rockGrid: Map<number, RimRock[]> | null = null;
const cellKey = (ix: number, iz: number) => (ix + 512) * 1024 + (iz + 512);

/** True if (x, z) lies under a rim rock (radius grown by `pad`). Position only: no rng. */
export function underRimRock(x: number, z: number, pad = 0): boolean {
  if (!rockGrid) {
    rockGrid = new Map();
    for (const r of rimRockSites()) {
      const k = cellKey(Math.floor(r.x / CELL), Math.floor(r.z / CELL));
      let l = rockGrid.get(k);
      if (!l) rockGrid.set(k, (l = []));
      l.push(r);
    }
  }
  const cx = Math.floor(x / CELL), cz = Math.floor(z / CELL);
  for (let i = cx - 1; i <= cx + 1; i++) {
    for (let j = cz - 1; j <= cz + 1; j++) {
      const l = rockGrid.get(cellKey(i, j));
      if (!l) continue;
      for (const r of l) if (Math.hypot(x - r.x, z - r.z) < r.r * 1.05 + pad) return true;
    }
  }
  return false;
}
