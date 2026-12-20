import { clamp, smoothstep } from '../engine/mathUtils';

export const MEADOW_SIZE = 120;
export const MEADOW_HALF = MEADOW_SIZE / 2;
export const PORTAL_POS = { x: 0, z: -24 };

/** Winding path centerline X(z) from spawn (0, 34) to the portal plateau (0, -24). */
export function pathCenterX(z: number): number {
  const t = clamp((34 - z) / 58, 0, 1);
  return Math.sin(t * Math.PI * 2.1) * 4.2 * (1 - t * 0.45);
}

/** Returns 0..1 where 1 means right on the winding dirt/flagstone path. */
export function samplePathFactor(x: number, z: number): number {
  if (z < -26 || z > 38) return 0;
  const cx = pathCenterX(z);
  const dist = Math.abs(x - cx);
  return 1 - smoothstep(1.3, 3.1, dist);
}

/** Returns 0..1 where 1 is the dramatic cliff drop-off on the W/NW overlook. */
export function sampleCliffDrop(x: number, z: number): number {
  const westDrop = smoothstep(-24, -36, x);
  const northDrop = smoothstep(-34, -46, z);
  return Math.max(westDrop, northDrop);
}

/** Deterministic meadow terrain height in metres. */
export function sampleMeadowHeight(x: number, z: number): number {
  // Gentle rolling hills
  const roll =
    Math.sin(x * 0.065) * Math.cos(z * 0.055) * 2.2 +
    Math.sin(x * 0.14 + z * 0.11) * 0.65;

  // Rise smoothly toward the Windmill/Portal plateau at (0, -24)
  const dx = x - PORTAL_POS.x;
  const dz = z - PORTAL_POS.z;
  const distToPlateau = Math.sqrt(dx * dx + dz * dz);
  const plateauLift = (1 - smoothstep(6, 26, distToPlateau)) * 4.2;

  // Flatten slightly on the path and right at the portal plaza
  const pathMask = samplePathFactor(x, z);
  const plazaFlat = 1 - smoothstep(3.5, 9.0, distToPlateau);
  const base = roll * (1 - pathMask * 0.45) * (1 - plazaFlat * 0.8) + plateauLift;

  // Dramatic cliff drop-off into the sea of clouds
  const cliff = sampleCliffDrop(x, z);
  return base - cliff * 18.0;
}
