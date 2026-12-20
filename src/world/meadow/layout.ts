import { PORTAL_POS } from '../heightfieldMath';
import { SLICE } from '../../look/pbr/sliceFlag';

/**
 * Meadow scene layout (canonical coordinates). The single source of truth for WHERE things stand, so modules can
 * place ground cover around trees, keep grass out of clearings, and frame shots consistently without duplicate constants.
 * Builders read these; they never hard-code duplicates.
 * Coordinates are world meters (x, z); y comes from sampleMeadowHeight.
 * Player spawn / F1 is at (0, 34) looking toward -Z (the portal on the hill at z = -24, the windmill behind it).
 */

export interface TreeSite {
  x: number;
  z: number;
  /** Uniform scale relative to a standard tree. */
  scale: number;
}

/** Current tree sites (from the original build). The trees owner may propose more/different sites. */
// (-13, -18) moved 4 m left from (-9, -18) so its crown clears the windmill tower in F1. nature's SITE_KINDS key follows it (birch).
export const TREE_SITES: TreeSite[] = [
  { x: -11, z: 26, scale: 1.05 }, { x: 10, z: 28, scale: 1.15 }, { x: -16, z: 16, scale: 1.2 }, { x: 13, z: 18, scale: 0.95 },
  { x: -14, z: 4, scale: 1.1 }, { x: 15, z: -2, scale: 1.25 }, { x: -18, z: -10, scale: 1.0 }, { x: 16, z: -15, scale: 1.15 },
  { x: -13, z: -18, scale: 0.95 }, { x: 11, z: -22, scale: 1.1 }, { x: -22, z: 24, scale: 1.3 }, { x: 22, z: 20, scale: 1.2 },
  { x: -21, z: -2, scale: 1.15 }, { x: 24, z: 6, scale: 1.1 }, { x: 21, z: -18, scale: 1.25 }, { x: -5, z: 36, scale: 0.9 },
  { x: 8, z: 36, scale: 1.05 }, { x: -20, z: -28, scale: 1.1 }, { x: 18, z: -32, scale: 1.0 }, { x: 28, z: -8, scale: 1.3 },
  // Windswept cliff-edge tree in the right third of the F2 frame (nature, wave 2).
  { x: -25.6, z: -17.3, scale: 1.1 },
  // Foreground shadow trees near F4 were evaluated and omitted so F1's windmill base remains unobstructed.
  // Sites appended after wave 3 are treated as late sites by meadowPatches COVER_TREES_W3 (no re-roll).
  // Windswept rim tree D on the E headland: right skyline in far_se_low / trailer 0.6 / far_south, outside F1-F4. Rim trees A (-17, 62)
  // and B (-24, 58) wait for the stream route and the overlook site.
  { x: 61, z: -9, scale: 1.3 },
  // (wave 5) Rim trees A and B on the S headland (nature 5), clear of stream route C and overlook A2.
  { x: -17, z: 62, scale: 1.0 },
  { x: -24, z: 58, scale: 0.85 },
  // (wave 5, creative round 4) Leaning E-headland tree north of the fall: th 13.2, 11 m from the stream edge,
  // crown outside the th 16-24 fall arc (nature 5).
  { x: 57.5, z: 13.5, scale: 1.1 },
  // Apron copse, wind-pruned with stone stubs at their feet: the E lawn trio (SE lobe pair 37,52 / 40,55 omitted to avoid foreground clutter).
  { x: 40, z: 15, scale: 0.85 },
  { x: 43, z: 18, scale: 0.7 },
  { x: 37.5, z: 18.5, scale: 0.75 },
  // (wave 5, nature 5 M2) N/W spur tree, site A: the upper W terrace edge, leaning out over the step. y override,
  // windswept kind and rim-tree key in forest.ts (SITE_BASE_Y, SITE_KINDS, RIM_TREE_KEYS). Proof
  // shots/nature/w5m2-34/_spur_sheet.png (none / A / B); 0 draws, opaque +14k, shadow +12k tris.
  { x: -30.2, z: 48.2, scale: 0.9 },
];

/** Hilltop portal archway (entry quad center x/z). */
export const PORTAL_SITE = { x: PORTAL_POS.x, z: PORTAL_POS.z };
/**
 * Windmill-on-ruins (architecture wave 2 M4, agreed 2026-12-03): 9 m behind and 9.5 m left of the portal, near the
 * start of the north cliff drop. From F1 it reads ~8 deg left of the portal; from F4 ~32 deg left of the axis, with
 * clear sky between the tower and the left pier. (The first site { x: -8, z: -32 } touched the pier in F4.)
 */
export const WINDMILL_SITE = { x: -9.5, z: -33 };
export const CAMP_SITE = { x: -7, z: 14 };
export const SWORD_RUIN_SITE = { x: 9.5, z: 4, yaw: -0.5 };
/**
 * Spring basin (shifted -1.5 m x to clear the F3 frame): left of the path, mid-ground in F1 (about 14 m from the F1
 * eye, 10 deg left), behind the F3 camera. r = the basin's inner water radius in metres. nature owns the basin stones,
 * the water and their ground cover; its clearing below (r 2.4) holds the curb and the mown apron.
 */
export const SPRING_SITE = { x: -4.0, z: 20.5, r: 1.4 };

/** Meadow snail spawn points (entities, created in main.ts). Keep them visible: no tall grass right on them. */
export const SNAIL_SITES = [
  { x: 2.5, z: 16 },
  { x: -4.2, z: 2 },
  // Cottage snail (creatures wave 3, candidate D): a second snail deeper on the path in F3 and beside the flower snail
  // in F1; it was at (3.5, -9), far from both frames.
  { x: 4.45, z: 23.16 },
];

/** Circles where tall grass / flowers / scatter must stay out (landmark footprints, plazas). */
/**
 * Wave 7 slice rune slab placement data (`?slice=1` only): POM showcase slab coordinates beside the path in ff
 * foreground. Centre on the ground, yaw / tilt in radians (tilted toward +Z, the ff camera), size in metres.
 * Checked at M1: clear of the path and the arch at ff, out of frame at F1 and classic 15.0, >= 2.4 m from both trailer
 * camera paths (shots/pbr/m1-bench-sheet.png).
 */
// Legacy meadow rune slab layout reference (disabled in meadow when hero crystal cluster moved here).
export const SLICE_BENCH_SITE = { x: -4.6, z: -18.4, yaw: (24 * Math.PI) / 180, tilt: (9 * Math.PI) / 180, len: 2.7, dep: 1.1, hgt: 0.35 } as const;
/**
 * Hero amber cluster at SLICE_HERO_AMBER (slice only; keeps a small late clearing so blades clear the shards while
 * grass fills the former slab clearing).
 */
export const SLICE_HERO_AMBER = { x: -5.41, z: -17.67 } as const;
// (wave 8, Neon A.5: one organic clearing r 1.05 around the boulder outcrop, centred on its stones' centroid)
const SLICE_HERO_CLEAR = { x: SLICE_HERO_AMBER.x - 0.28, z: SLICE_HERO_AMBER.z - 0.16, radius: 1.05, label: 'slice hero amber' };

export const CLEARINGS: { x: number; z: number; radius: number; label: string }[] = [
  { x: PORTAL_POS.x, z: PORTAL_POS.z + 1.5, radius: 5.5, label: 'portal plaza' },
  { x: WINDMILL_SITE.x, z: WINDMILL_SITE.z, radius: 5.0, label: 'windmill base' },
  { x: -7, z: 14, radius: 3.2, label: 'camp' },
  { x: 9.5, z: 4, radius: 2.6, label: 'sword ruin' },
  // Appended after nature's wave-4 freeze (foliage/layoutW3.ts): a late clearing, so the lawn does not re-roll.
  { x: SPRING_SITE.x, z: SPRING_SITE.z, radius: 2.4, label: 'spring basin' },
  // wave 7 slice (pbr-7): a late clearing under the rune slab, flag on only
  ...(SLICE.on ? [SLICE_HERO_CLEAR] : []),
];

/** Bookmark cameras that must stay unobstructed (F1-F4 eye positions). */
export const KEY_VIEWPOINTS = [
  { label: 'F1 spawn', x: 0, z: 34, lookX: 0, lookZ: -24 },
  { label: 'F2 cliff', x: -22, z: -4, lookX: -48, lookZ: -42 },
  { label: 'F3 snail grove', x: 5, z: 16, lookX: 2.5, lookZ: 2 },
  { label: 'F4 portal', x: -1.6, z: -17, lookX: 0, lookZ: -24 },
];

/**
 * F4 threshold curbs (architecture 3, wave 4 M2; lead 2026-12-03): two low coursed-masonry blocks (~0.6 m) that frame
 * the portal in F4 (left and right edges at crystal level) and read as small stones flanking the threshold in F1,
 * clear of both crystals and the opening (numeric site search; shots/architecture/w4-24-curbs). Inside the 'portal
 * plaza' clearing, so CLEARINGS does not change. The GLB is baked for these sites: moving them needs a rebuild.
 */
export const F4_CURBS: ReadonlyArray<{ x: number; z: number; yaw: number }> = [
  { x: -4.25, z: -21.25, yaw: 1.57 },
  { x: 4.25, z: -21.25, yaw: 1.57 },
];

/**
 * Stream and south overlook geometry anchor data: stream route C (from the spring basin east across the path at
 * (2.5, 21.2), through the wheat band, over the E rim at ~20 deg) + overlook A2 (cantilevered pier at the S rim).
 * STREAM_COURSE: centre line, world metres, w = full water width; first point = basin outflow notch, last point = rim lip.
 */
export const STREAM_COURSE: ReadonlyArray<{ x: number; z: number; w: number }> = [
  { x: -2.31, z: 20.65, w: 0.8 }, { x: -0.14, z: 21.02, w: 0.9 }, { x: 1.99, z: 21.1, w: 1.02 }, { x: 3.97, z: 20.51, w: 1.15 },
  { x: 5.98, z: 20.45, w: 1.28 }, { x: 7.96, z: 21.02, w: 1.42 }, { x: 9.99, z: 21.76, w: 1.56 }, { x: 11.49, z: 22.27, w: 1.65 },
  { x: 13.51, z: 22.86, w: 1.76 }, { x: 15.51, z: 23.59, w: 1.87 }, { x: 17.4, z: 24.48, w: 1.97 }, { x: 19.24, z: 25.53, w: 2.06 },
  { x: 20.6, z: 26.39, w: 2.13 }, { x: 22.29, z: 27.6, w: 2.21 }, { x: 23.81, z: 28.95, w: 2.29 }, { x: 25.34, z: 30.33, w: 2.37 },
  { x: 27.0, z: 31.5, w: 2.45 }, { x: 28.89, z: 32.44, w: 2.53 }, { x: 30.4, z: 33.04, w: 2.59 }, { x: 32.46, z: 33.67, w: 2.67 },
  { x: 34.49, z: 34.08, w: 2.74 }, { x: 36.49, z: 34.22, w: 2.81 }, { x: 38.49, z: 34.17, w: 2.88 }, { x: 40.5, z: 34.04, w: 2.95 },
  { x: 42.51, z: 33.89, w: 3.01 }, { x: 44.52, z: 33.7, w: 3.07 }, { x: 46.52, z: 33.38, w: 3.13 }, { x: 48.48, z: 32.84, w: 3.19 },
  { x: 50.39, z: 32.03, w: 3.26 }, { x: 51.8, z: 31.29, w: 3.31 }, { x: 53.65, z: 30.25, w: 3.38 }, { x: 55.48, z: 29.23, w: 3.45 },
  { x: 57.33, z: 28.08, w: 3.5 }, { x: 58.69, z: 27.22, w: 3.54 }, { x: 60.53, z: 26.21, w: 3.59 }, { x: 62.5, z: 25.48, w: 3.6 },
  { x: 64.54, z: 24.99, w: 3.6 }, { x: 66.59, z: 24.55, w: 3.6 }, { x: 67.1, z: 24.42, w: 3.6 },
];

/** Overlook A2: origin on the rim, yaw (radians), outward unit vector, pier tip. Owner `overlook`; nature reads it. */
export const OVERLOOK_SITE = { x: 15.6, z: 60.7, yaw: 0.96, outward: { x: 0.819, z: 0.574 }, tip: { x: 28.3, z: 69.6 } };

/**
 * Overlook dry-stone field walls along the wheat band (M0 placeholders from `shots/overlook/w5-m0/wall_lines.json`;
 * gaps: the path crossing, two field gates, the band end where STREAM_COURSE leaves). Polylines of [x, z], metres.
 * Owner `overlook`; nature reads them for the grass exclusion.
 */
// FINAL walls (overlook 1 M1 + creative round 4, 2026-12-04): 3 low broken arcs on the north wheat contour, no south wall.
export const OVERLOOK_WALLS: { north: ReadonlyArray<ReadonlyArray<readonly [number, number]>>; south: ReadonlyArray<ReadonlyArray<readonly [number, number]>> } = {
  north: [
    [[-18.5, 44.9], [-17.5, 44.8], [-16.5, 44.7], [-15.5, 44.6], [-14.5, 44.4], [-13.5, 44.2], [-12.5, 44.1], [-11.5, 43.9]],
    [[-9.4, 43.4], [-8.5, 43.1], [-7.5, 42.8], [-6.6, 42.5], [-5.6, 42.1], [-4.7, 41.8], [-3.7, 41.6], [-2.7, 41.4]],
    [[7.0, 40.6], [7.9, 40.3], [8.9, 39.9], [9.8, 39.6], [10.7, 39.2], [11.7, 38.8], [12.5, 38.3]],
    [[14.5, 37.2], [15.4, 36.7], [16.3, 36.2], [17.1, 35.7], [18.0, 35.2], [18.8, 34.7], [19.6, 34.1], [20.0, 33.8]],
    [[29.6, 29.8], [30.6, 29.7], [31.6, 29.6], [32.6, 29.5], [33.6, 29.3], [34.5, 29.1], [35.5, 28.9]],
    [[37.2, 28.5], [38.2, 28.3], [39.2, 28.2], [40.2, 28.0], [41.2, 27.9], [42.2, 27.8], [42.9, 27.7]],
  ],
  south: [
  ],
};
