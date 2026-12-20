/**
 * Meadow crystals by the portal arch (owner: architecture, wave 3). IMPORT-FREE on purpose: nature's terrain reads
 * MEADOW_CRYSTALS for its cyan ground tint, and an import here could make a cycle.
 *
 * World x/z of each cluster centre and r = the ground-tint radius (nature: full tint near the centre, 0 at r).
 * Keep in sync with CLUSTERS in tools/blender/landmarks/meadow_crystals.py (arch-local x/z there; the portal anchor is
 * PORTAL_POS = (0, -24)) and rebuild the GLB after a change.
 */
export const MEADOW_CRYSTALS: readonly { readonly x: number; readonly z: number; readonly r: number }[] = [
  { x: -3.2, z: -23.1, r: 2.2 },
  { x: 2.85, z: -22.25, r: 1.9 },
];

/** GLB key and mesh names (tools/blender/landmarks/meadow_crystals.py). */
export const MEADOW_CRYSTALS_MODEL = {
  model: 'landmarks/meadow_crystals',
  meshes: { bed: 'crystal_bed', shards: 'crystal_shards' },
} as const;

/**
 * Wave 6 1A part 2 geode switch (owner: architecture; GLB tools/blender/landmarks/meadow_crystals.py --geode). Here so
 * nature's crystalGlow can read `on` at build time without importing meadowCrystals.ts; setMeadowGeode
 * (meadowCrystals.ts, dev `__sunlitMeadow.geode`) writes it. Default ON.
 */
export const MEADOW_GEODE = { model: 'landmarks/meadow_crystals_geode', mesh: 'crystal_shards', on: true };
