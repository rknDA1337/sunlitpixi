import { MEADOW_CRYSTALS, MEADOW_GEODE } from '../landmarks/meadowCrystalsSpec';
import { FINALE, PALETTE } from '../../../look/palette';
import { hexToLinear } from '../../../geometry/kit/color.ts';
import { smoothstep } from '../../../engine/mathUtils';
import { GREEN } from './meadowPatches';

/**
 * Crystal bounce light on the ground and the grass round architecture's meadow crystals (wave 3).
 * One shared field: the terrain vertex colour (groundColour) and the grass instance tint (mgTint) both call it,
 * so the turf and the blades agree. Two looks, picked per call by architecture's meadow geode switch
 * (MEADOW_GEODE.on, read at build time: a runtime `__sunlitMeadow.geode()` toggle leaves the ground as built):
 * - old cyan crystals: a mint wash (the green channel stays above blue).
 * - wave 6 sunstone geode (brief s2: meadow = gold / amber + opal): emberGold at the edge of the field -> FINALE
 *   cream near the cluster, at the luminance of the colour under it (only the hue changes, so the painted values,
 *   AO and the F4 plaza fan stay), plus a cream lift of up to 35 % at the core. Red / green only rises, so the ink
 *   crown key (TEAM.md s8) never sees it (nature 6, shots/nature/w11-key-S2: 0 key px up to gate 0.15).
 */
const cyan = hexToLinear(PALETTE.crystalCyan);
const TEAL = [0, 1, 2].map((i) => (GREEN.mid[i] * 0.55 + cyan[i] * 0.45) * 0.85);
const GOLD = hexToLinear(PALETTE.emberGold);
const CREAM = hexToLinear(FINALE.cream);
const SUN_LIFT = 0.35;
const lum = (r: number, g: number, b: number): number => 0.2126 * r + 0.7152 * g + 0.0722 * b;

/** 0..1: full near a cluster centre (0.45 r), 0 at r (r from MEADOW_CRYSTALS). */
export function crystalGlow(x: number, z: number): number {
  let k = 0;
  for (const c of MEADOW_CRYSTALS) {
    const dx = x - c.x, dz = z - c.z;
    if (dx * dx + dz * dz >= c.r * c.r) continue;
    k = Math.max(k, 1 - smoothstep(c.r * 0.45, c.r, Math.hypot(dx, dz)));
  }
  return k;
}

/** Blend `out` (linear rgb) toward the crystal bounce (mint, or sunstone with the geode switch) by glow * strength. */
export function applyCrystalGlow(out: number[], x: number, z: number, strength: number): void {
  const k = crystalGlow(x, z);
  const t = k * strength;
  if (t <= 0) return;
  if (MEADOW_GEODE.on) {
    const m = smoothstep(0.55, 1, k);
    const tt = Math.min(1, t);
    const c0 = GOLD[0] + (CREAM[0] - GOLD[0]) * m;
    const c1 = GOLD[1] + (CREAM[1] - GOLD[1]) * m;
    const c2 = GOLD[2] + (CREAM[2] - GOLD[2]) * m;
    const s = (Math.max(lum(out[0], out[1], out[2]), 1e-4) / Math.max(lum(c0, c1, c2), 1e-4)) * (1 + SUN_LIFT * m);
    out[0] = out[0] * (1 - tt) + c0 * s * tt;
    out[1] = out[1] * (1 - tt) + c1 * s * tt;
    out[2] = out[2] * (1 - tt) + c2 * s * tt;
    return;
  }
  out[0] = out[0] * (1 - t) + TEAL[0] * t;
  out[1] = out[1] * (1 - t) + TEAL[1] * t;
  out[2] = out[2] * (1 - t) + TEAL[2] * t;
}
