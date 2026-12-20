/**
 * sim-10 (WP-2A, Neon r1 B1): the closed-form meadow gust, channel B of the field. A leaf module (no imports), so
 * wind.ts can re-export it without an import cycle. `windGustAt` here and `mfGust` in meadowFieldWgsl.ts use the same
 * constants and the same integer hash, so CPU and GPU agree to < 1e-4.
 *
 * Layers: the hero front (synced to WIND.gustCoord: same speed, same wrap), warped into scallops; travelling mesoscale
 * gust cells (slower than the front, so the two interfere and never repeat the same way); fast puff detail; a slow
 * breath. ~half the island sits in calm troughs, so the gust pockets read from the aerial pass.
 */
export const MEADOW_WIND_CONSTS = {
  dirX: 0.82,
  dirZ: 0.57,
  /** WIND.gustSpeed and the WIND.gustCoord wrap: gc = fract((t * speed + offset) / span) * span - span / 2. */
  frontSpeed: 11.5,
  frontOffset: 10,
  frontSpan: 130,
  /** (Neon r2) 8.5 m crest (was 11), warp 19 (was 13), along-crest breakup lo 0.55 (was 0.72). */
  frontWidth: 8.5,
  frontWarp: 19,
  frontBreakLo: 0.55,
  /** (Neon r2) larger, slower cells: 0.045 / 0.024 per m (was 0.055 / 0.032), 0.36 (was 0.43). */
  cellAlong: 0.045,
  cellAcross: 0.024,
  cellSkew: 0.012,
  cellSpeed: 0.36,
  /** Tuning knob (Neon r1 risk 6): shifts the cell pattern along the wind. */
  cellPhase: 0,
  /** (Neon r2) 0.46 / 0.72 / 0.86 (was 0.42 / 0.84 / 0.78): pockets reach the crest, troughs stay calm. */
  cellLo: 0.46,
  cellHi: 0.72,
  cellGain: 0.86,
  detailAlong: 0.14,
  detailAcross: 0.11,
  detailSpeedA: 1.25,
  detailSpeedC: 0.18,
  /** (Neon r2) 0.28 (was 0.24); detail weight detailBase + (1 - detailBase) * base, detailBase 0.18 (was 0.3). */
  detailGain: 0.28,
  detailBase: 0.18,
  /** (Neon r2) windDirAt eddy gains 0.18 / 0.20 rad (was 0.14 / 0.16): at most about 16 degrees. */
  eddySin: 0.18,
  eddyNoise: 0.2,
  breathRate: 0.45,
  breathPhase: 0.6,
} as const;

const C = MEADOW_WIND_CONSTS;

/** PCG hash (u32 -> u32), bit-exact with the WGSL `mfPcg`. */
function pcg(v: number): number {
  const s = (Math.imul(v >>> 0, 747796405) + 2891336453) >>> 0;
  const w = Math.imul(((s >>> ((s >>> 28) + 4)) ^ s) >>> 0, 277803737) >>> 0;
  return ((w >>> 22) ^ w) >>> 0;
}

/** Lattice value in [0, 1) for integer cell (ix, iy), bit-exact with the WGSL `mfHash2`. */
function hash2(ix: number, iy: number): number {
  const h = pcg((Math.imul(ix | 0, 1597334677) ^ Math.imul(iy | 0, 1013904223)) >>> 0);
  return (h >>> 8) / 16777216;
}

/** Smooth value noise in [0, 1). */
export function mfNoise2(x: number, y: number): number {
  const ix = Math.floor(x);
  const iy = Math.floor(y);
  const fx = x - ix;
  const fy = y - iy;
  const ux = fx * fx * (3 - 2 * fx);
  const uy = fy * fy * (3 - 2 * fy);
  const a = hash2(ix, iy);
  const b = hash2(ix + 1, iy);
  const c = hash2(ix, iy + 1);
  const d = hash2(ix + 1, iy + 1);
  return a + (b - a) * ux + (c - a) * uy + (a - b - c + d) * ux * uy;
}

const fract = (v: number): number => v - Math.floor(v);
const smooth = (e0: number, e1: number, x: number): number => {
  const t = Math.min(1, Math.max(0, (x - e0) / (e1 - e0)));
  return t * t * (3 - 2 * t);
};

/** Gust intensity 0..1 at world (x, z), scene time t (the CPU twin of WGSL mfGust). */
export function windGustAt(x: number, z: number, t: number): number {
  const along = x * C.dirX + z * C.dirZ;
  const across = -x * C.dirZ + z * C.dirX;
  const gc = fract((t * C.frontSpeed + C.frontOffset) / C.frontSpan) * C.frontSpan - C.frontSpan * 0.5;
  const warp = (mfNoise2(across * 0.045, t * 0.12) - 0.5) * C.frontWarp;
  const gd = fract((along - gc + warp) / C.frontSpan + 0.5) * C.frontSpan - C.frontSpan * 0.5;
  const gFront = Math.exp(-(gd * gd) / (C.frontWidth * C.frontWidth)) * (C.frontBreakLo + (1 - C.frontBreakLo) * mfNoise2(across * 0.07, along * 0.02 - t * 0.15));
  const u1x = along * C.cellAlong - t * C.cellSpeed + C.cellPhase;
  const u1y = across * C.cellAcross + along * C.cellSkew;
  const w1x = mfNoise2(u1x * 0.55 + 3.1, u1y * 0.55 + 1.7) - 0.5;
  const w1y = mfNoise2(u1x * 0.55 - 2.4, u1y * 0.55 + 5.3) - 0.5;
  const gCells = smooth(C.cellLo, C.cellHi, mfNoise2(u1x + w1x * 0.85, u1y + w1y * 0.85));
  const gDetail = smooth(0.48, 0.88, mfNoise2(along * C.detailAlong - t * C.detailSpeedA, across * C.detailAcross - t * C.detailSpeedC)) * C.detailGain;
  const breath = 0.82 + 0.18 * Math.sin(t * C.breathRate + C.breathPhase);
  const base = Math.max(gFront, gCells * C.cellGain * breath);
  return Math.min(1, Math.max(0, base + gDetail * (C.detailBase + (1 - C.detailBase) * base)));
}

/**
 * (Neon r1 B2) The local wind direction: WIND.dir turned by a large slow eddy (at most about 16 degrees). Writes
 * (dirX, dirZ) into out and returns it.
 */
export function windDirAt(x: number, z: number, t: number, out: [number, number] = [0, 0]): [number, number] {
  const along = x * C.dirX + z * C.dirZ;
  const across = -x * C.dirZ + z * C.dirX;
  const ang = Math.sin(along * 0.03 - t * 0.35 + across * 0.025) * C.eddySin + (mfNoise2(x * 0.02 - C.dirX * t * 0.08, z * 0.02 - C.dirZ * t * 0.08) - 0.5) * C.eddyNoise;
  const c = Math.cos(ang);
  const s = Math.sin(ang);
  out[0] = C.dirX * c - C.dirZ * s;
  out[1] = C.dirX * s + C.dirZ * c;
  return out;
}
