/**
 * FROZEN copies of the wave-3 scene layout (`src/world/meadow/layout.ts`) matching the rolled meadow ground cover
 * at the wave 3 close (owner: nature, wave 4 step 0). Import-free.
 *
 * Why: every Poisson layout of the meadow shares one Bridson cascade. ANY change to ANY density input re-rolls the
 * grass and flowers of the whole meadow, and with them the approved F1-F4 drifts (handoff section 5). The density
 * masks (clearingMask, obstacleMask, driftMask, the windmill-ruin terms) and the toadstool spots read THESE copies,
 * so layout.ts can grow (the spring basin site and clearing, wave 4) without a re-roll.
 * - A CLEARINGS entry that is not listed here is a "late clearing": MeadowGroundCover hides the earlier clumps in it in
 *   the batch loop (no rng), and FoliageBuilder skips its dandelions.
 * - The trees have their own frozen list (meadowPatches COVER_TREES_W3); the lip caps too (cliffLipCapsW3.ts).
 * Do not edit these values unless you accept a full re-roll of the meadow ground cover (and re-check F1-F4).
 */

export interface FrozenClearing {
  x: number;
  z: number;
  radius: number;
  label: string;
}

/** layout.ts CLEARINGS at the wave 3 close (PORTAL_POS = (0, -24); WINDMILL_SITE = (-9.5, -33)). */
export const CLEARINGS_W3: readonly FrozenClearing[] = [
  { x: 0, z: -24 + 1.5, radius: 5.5, label: 'portal plaza' },
  { x: -9.5, z: -33, radius: 5.0, label: 'windmill base' },
  { x: -7, z: 14, radius: 3.2, label: 'camp' },
  { x: 9.5, z: 4, radius: 2.6, label: 'sword ruin' },
];

/** layout.ts SNAIL_SITES at the wave 3 close (obstacleMask keeps tall grass off them). */
export const SNAIL_SITES_W3: readonly { x: number; z: number }[] = [
  { x: 2.5, z: 16 },
  { x: -4.2, z: 2 },
  { x: 4.45, z: 23.16 },
];

/** layout.ts KEY_VIEWPOINTS at the wave 3 close (driftMask keeps wheat away from the bookmark eyes). */
export const KEY_VIEWPOINTS_W3: readonly { label: string; x: number; z: number; lookX: number; lookZ: number }[] = [
  { label: 'F1 spawn', x: 0, z: 34, lookX: 0, lookZ: -24 },
  { label: 'F2 cliff', x: -22, z: -4, lookX: -48, lookZ: -42 },
  { label: 'F3 snail grove', x: 5, z: 16, lookX: 2.5, lookZ: 2 },
  { label: 'F4 portal', x: -1.6, z: -17, lookX: 0, lookZ: -24 },
];

/** layout.ts WINDMILL_SITE, CAMP_SITE and SWORD_RUIN_SITE at the wave 3 close (ruin terms and toadstool spots). */
export const WINDMILL_SITE_W3 = { x: -9.5, z: -33 } as const;
export const CAMP_SITE_W3 = { x: -7, z: 14 } as const;
export const SWORD_RUIN_SITE_W3 = { x: 9.5, z: 4, yaw: -0.5 } as const;

const clearingKey = (c: { x: number; z: number; radius: number }) => `${c.x},${c.z},${c.radius}`;
const FROZEN_CLEARING_KEYS = new Set(CLEARINGS_W3.map(clearingKey));

/** The entries of a live CLEARINGS list that are not in the frozen copy ("late clearings", e.g. the spring basin). */
export function lateClearingsOf<T extends { x: number; z: number; radius: number }>(live: readonly T[]): T[] {
  return live.filter((c) => !FROZEN_CLEARING_KEYS.has(clearingKey(c)));
}
