import { SLICE } from '../../../look/pbr/sliceFlag';

/**
 * fire-13 (wave 13): GPU dungeon particle switches (embers, arcane dust, portal sparks).
 * - Default ON (`?fire13=0` turns it off). Gated on SLICE.on and `?gpuSim`.
 * - `?fire13Tier=8|12|16` (k particles, 12 default): the dust share scales with it.
 * - `?fire13Dbg=1`: flat class colours, fixed size (proves the read path).
 * - `?fire13Only=k`: draw class k only (0 embers, 1 sparks, 2 dust, 3 exit sparks, 4 arch sparks), for reviews.
 * This module has no imports of the GPU sim (it is read on the default path by beamMotes.ts).
 */
const q = typeof location !== 'undefined' ? new URLSearchParams(location.search) : null;
const num = (k: string, d: number): number => {
  const v = q?.get(k);
  const n = v === null || v === undefined ? Number.NaN : Number(v);
  return Number.isFinite(n) ? n : d;
};
const tierK = num('fire13Tier', 12);

export const FIRE13 = {
  on: SLICE.on && q?.get('fire13') !== '0',
  /** Total particle budget (ids); the dust takes what the fixed classes leave. */
  count: Math.max(8, Math.min(16, tierK)) * 1024,
  dbg: num('fire13Dbg', 0) > 0 ? 1 : 0,
  only: num('fire13Only', -1),
} as const;
