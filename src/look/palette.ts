const srgbToLinear = (channel: number): number => Math.pow(channel, 2.2);
// wave 7 slice (pbr-7): `?slice=1` hooks only; flag off leaves base values unchanged
import { SLICE } from './pbr/sliceFlag';
import { SLICE_LOOK, SLICE_SUN_DIR, slicePatch } from './pbr/sliceLook';

/**
 * Sunlit Ink global palette + light calibration (owner: look-dev).
 * Every number here is documented in docs/art-bible.md. Teammates import from here instead of
 * hard-coding colours, so one edit re-grades the whole demo.
 *
 * Conventions
 * - Hex values are display sRGB (what you pick in a colour picker).
 * - `lin(hex)` gives linear RGBA for shader uniforms (`material.data.*`), gamma 2.2 like @pixi/3d.
 * - Light intensities are in ToonMaterial units: a sun of 1.0 lights a face-on surface at exactly
 *   its albedo (the toon lighting does NOT divide by PI, unlike PBR Material3D).
 */

export type Vec4 = [number, number, number, number];

/** Display-sRGB hex -> linear RGBA tuple (gamma 2.2, matching @pixi/3d's srgbToLinear). */
export function lin(hex: number, w = 1): Vec4 {
  return [
    srgbToLinear(((hex >> 16) & 0xff) / 255),
    srgbToLinear(((hex >> 8) & 0xff) / 255),
    srgbToLinear((hex & 0xff) / 255),
    w,
  ];
}

/** Linear RGB scaled, with w. */
export function linScaled(hex: number, scale: number, w = 1): Vec4 {
  const c = lin(hex);
  return [c[0] * scale, c[1] * scale, c[2] * scale, w];
}

// ---------------------------------------------------------------------------------------------
// Palette families (display sRGB). Vertex colours / baseColor should come from these.
// ---------------------------------------------------------------------------------------------
export const PALETTE = {
  // Meadow grass (dark -> light), sunlit tips
  grassDeep: 0x2f8a3a,
  grassMid: 0x4fb547,
  grassLight: 0x86d457,
  grassTip: 0xc8e86a,
  // Foliage / canopy
  leafDeep: 0x2e7d3c,
  leafMid: 0x4caf4f,
  leafLight: 0x8bd35a,
  leafWarm: 0xb7d957,
  // Bark & wood
  bark: 0x6e4a2f,
  barkLight: 0x9a6a43,
  woodWarm: 0xb9773f,
  woodPale: 0xd9a066,
  // Stone (warm sun-bleached limestone, cool shadowed granite)
  stoneLight: 0xd8d0bd,
  stoneMid: 0xb3ab9a,
  stoneCool: 0x8f96aa,
  mossStone: 0x8fae6a,
  cliffRock: 0x9a8f86,
  // Path / earth
  pathLight: 0xe8cf93,
  pathMid: 0xd2b072,
  earth: 0x9b7650,
  // Roofs & cloth
  roofRed: 0xd2553f,
  roofTerracotta: 0xc9743f,
  clothCream: 0xf3ead2,
  clothBlue: 0x3f7fc0,
  clothRed: 0xd8463a,
  // Metals
  gold: 0xf2bd3d,
  goldDeep: 0xb9831f,
  iron: 0x5a6070,
  // Bone
  bone: 0xeee2c6,
  boneShadow: 0xc8b996,
  // Magic
  /** Wave 6: RETIRED as a magic hue (docs/wave6-magic-brief.md); kept for existing users until their owners retint. */
  crystalCyan: 0x35e5ff,
  /** Wave 6: softened toward orchid (was 0xff5ce6; same linear luma within 3 %). */
  crystalMagenta: 0xe670dc,
  emberOrange: 0xff8a2a,
  emberGold: 0xffc94a,
  ruby: 0xe8284a,
  // Magic, wave 6 (lead decision, docs/wave6-magic-brief.md section 2; art bible section 2). Amethyst, gold and brass
  // lead; jade and aqua are accents only (their hues sit ~25 deg from crystalCyan, so as a main hue they read as cyan).
  /** LEAD dungeon magic hue: portal throat, vestibule, nave gems, rune afterglow. */
  magicAmethyst: 0xb86bff,
  /** Shadow facets, abyss depth. */
  magicAmethystDeep: 0x6a48d8,
  /** Nave gem tips (takes over crystalMagenta's role). */
  magicTourmaline: 0xff6fa8,
  /** ACCENT ONLY (small areas): geode hearts, the deepest abyss layer. */
  magicJade: 0x28e0a8,
  /** ACCENT ONLY: a thin dungeon-side portal edge band, the whoosh on enter. */
  magicAqua: 0x3ce8c0,
  /** Lancet light beams (cool white, not cyan). */
  moonBeam: 0xd6e2ff,
  /** Sanctum apse back. */
  sanctumLapis: 0x1a2250,
  // Dungeon
  dungeonIndigo: 0x2b3470,
  dungeonStone: 0x46508c,
  dungeonStoneLight: 0x6470b0,
  dungeonDeep: 0x141a3a,
  // Ink / paper
  inkEspresso: 0x2a2118,
  paperMeadow: 0xf6efd8,
  paperDungeon: 0x141a3a,
  inkDungeon: 0xcff6ff,
} as const;

/** Chest finale colours (creatures; wave-2 addition). Display sRGB. */
export const FINALE = {
  /** God-ray warm end, confetti end colour. */
  amber: 0xffa83a,
  /** Beam tops, confetti start, relic core cap (same hex as SKY.sun). */
  cream: 0xfff1cf,
  /** Finale point light (same hex as SKY.glow). */
  light: 0xffe7bf,
  /** Comic banner fill (the ink filter's stipple vermilion). */
  vermilion: 0xe8451f,
} as const;

/**
 * Warm trailer end card (wave-3 addition; ink filter `setEndCard`). Display sRGB. The dungeon's negative drawing,
 * warmed: umber paper, cream-gold ink, light strokes describe the glows (zone 1 hatching), so the end card keeps the
 * sanctum's depth instead of turning it into a dark etching.
 */
export const END_CARD = {
  paper: 0x38251a,
  ink: 0xffdc96,
  /** Soft light pool behind the relic (FINALE.amber), screen-blended over the upper centre. */
  glow: 0xffa83a,
  /** 1 = negative (light-ink) hatching as in the dungeon, 0 = positive (meadow) hatching. */
  zone: 1,
} as const;

/** Vista snow (wave-2 addition; the hexes the near ridge used since wave 1). Display sRGB, albedo. */
export const SNOW = {
  /** Snow on faces that look up (cool white, below the 0.95 albedo cap after lin()). */
  lit: 0xf1f4fa,
  /** Snow on steep faces, in couloirs and on the far ranges (cool blue-lavender). */
  shade: 0xd9e1f2,
  /** Bare rock on steep high faces of the vista ranges (dark slate, so snow reads through the haze). */
  rockDark: 0x6c7086,
} as const;

// ---------------------------------------------------------------------------------------------
// Sky + sun (meadow). The sky horizon colour IS the fog colour, so distant ridges melt into it.
// ---------------------------------------------------------------------------------------------
/** Unit vector pointing TOWARD the sun (west-south-west, 37 deg elevation): side-light for F1/F3/F4. */
export const SUN_DIR = SLICE.on ? SLICE_SUN_DIR : normalize3(-0.75, 0.62, 0.3);

export const SKY = slicePatch({
  zenith: 0x2f78d6,
  mid: 0x5aa6ec,
  horizon: 0xbfe3f2,
  /** Warm Rayleigh/Mie glow near the sun's azimuth on the horizon. */
  glow: 0xffe7bf,
  sun: 0xfff1cf,
  cloudLit: 0xfff7e6,
  cloudShade: 0xa9b3e3,
  cloudDeep: 0x8790cc,
} as const, SLICE_LOOK.sky);

/** Meadow fog = sky horizon. Starts far so the mid-ground stays saturated (no milky haze). */
export const MEADOW_FOG = slicePatch({ color: SKY.horizon, near: 70, far: 300 } as const, SLICE_LOOK.fog);
/**
 * Meadow fog lift for high cameras (wave 5, look-dev 5). The linear fog is a view-distance fog, so from a high, far
 * camera (`far_top`, ~146 m from the island) the whole island took 25-50 % of the pale-cyan horizon and the crowns
 * read mint. Air thins with height: above `fromY` the fog starts and ends farther (`near` / `far` from `toY` up).
 * Cameras at or below `fromY` (every bookmark, the player, the trailer opening at y 22) keep the frozen fog, bit for
 * bit. On by default (lead, G1); dev switch `__sunlitLook.fogLift(on)`.
 */
export const MEADOW_FOG_LIFT = { on: true, fromY: 25, toY: 80, near: 160, far: 420 };
/**
 * Dawn air for the trailer opening (wave 5 G4, look-dev 5). It follows the dawn grade amount
 * (inkFilter.openingGradeAmount / `peak`, so 1 at the opening's 0.85 and 0 once the grade has faded): the meadow fog
 * lifts like a high camera's (the island's far half keeps clean greens), the fog colour (and with it the vista haze
 * on the range and the castle island) turns from the pale-cyan horizon to a dawn lavender, and the vista haze thins
 * to `hazeScale`. With the grade at 0 (every other shot) nothing changes, bit for bit. Dev switch
 * `__sunlitLook.dawnAir({ on, fogColor, lift, hazeScale })`.
 */
export const DAWN_AIR = { on: true, peak: 0.85, fogColor: 0xd9cde0, lift: 1, hazeScale: 0.65 };
/**
 * Vista ridge foot seen from high cameras (wave 5, look-dev 5). Below its foot a ridge melts into the fog colour (the
 * pale-cyan horizon): right at eye level, where the foot sits on the horizon. From above, the feet lie on the lavender
 * sea of clouds and read as a turquoise ring, so high cameras (the MEADOW_FOG_LIFT height ramp) melt the foot into this
 * sea-rim lavender instead. Cameras at or below `MEADOW_FOG_LIFT.fromY` are unchanged, bit for bit.
 */
export const VISTA_FOOT_HIGH = 0xcfcde4;
/** Dungeon fog: deep indigo, short range so rooms recede into darkness. */
export const DUNGEON_FOG = { color: 0x141a3a, near: 16, far: 70 } as const;

// ---------------------------------------------------------------------------------------------
// Light levels (ToonMaterial units, see header).
// ---------------------------------------------------------------------------------------------
export const LIGHTS = {
  meadow: slicePatch({
    sunColor: 0xfff5e4,
    sunIntensity: 1.06,
    /** AmbientLight only feeds stock ToonMaterial / PBR fill; celToonBit uses its own fill uniforms. */
    ambientColor: 0xa9c4ff,
    ambientIntensity: 0.9,
    /** Hemisphere environment (PBR materials only). */
    hemiSky: 0x9ccaf5,
    hemiGround: 0x6f9a4a,
    hemiIntensity: 0.75,
  }, SLICE_LOOK.lightsMeadow),
  dungeon: {
    ambientColor: 0x4a5aa8,
    ambientIntensity: 0.8,
    hemiSky: 0x2c3a78,
    hemiGround: 0x121735,
    hemiIntensity: 0.6,
  },
} as const;

/**
 * celToonBit fill (shadow-side) colours, linear RGB, w = strength.
 * Shadow side = albedo (saturation-boosted) x mix(ground, sky, n.y).
 */
export const TOON_FILL = {
  meadow: SLICE.on
    ? { sky: lin(SLICE_LOOK.fillMeadow.sky[0], SLICE_LOOK.fillMeadow.sky[1]), ground: lin(SLICE_LOOK.fillMeadow.ground[0], SLICE_LOOK.fillMeadow.ground[1]) }
    : { sky: lin(0x8f9fe6, 0.62), ground: lin(0x9a9c7a, 1) },
  dungeon: { sky: lin(0x5a66c8, 0.55), ground: lin(0x3a3570, 1) },
} as const;

// ---------------------------------------------------------------------------------------------
// Post / bloom calibration
// ---------------------------------------------------------------------------------------------
export const POST = {
  /** Applied in InkFilterEffect before the tone curve (view exposure stays 1). */
  exposure: 1.0,
  bloomThreshold: 2.0,
  bloomIntensity: 0.6,
  bloomRadius: 0.6,
  /** ChestFinaleSequence may animate bloom.intensity only inside this range. */
  bloomIntensityMin: 0.45,
  bloomIntensityMax: 1.1,
  /** Legacy object-space hull width (wave 0); the ink outline pass now uses outlinePx. */
  outlineWidth: 0.028,
  outlineColor: 0x2a2118,
  /** Wave 3 M2 (creative round 2): outline ink in the dungeon zone (deep navy; espresso read muddy on indigo stone). */
  outlineColorDungeon: 0x101530,
  /** Ink outline width in px at 1080 p (scales with the resolution), wave 2 M3. */
  outlinePx: 2.4,
  /** Width factor far away (12 -> 60 m). */
  outlineFar: 0.55,
} as const;

/**
 * Ink lines by distance (wave 5 G5, look-dev 5): far meadow outlines take the air like the objects they bound.
 * The ink hull (inkOutlinePass.ts) mixes its ink toward the fog colour by max(the scene fog factor, `max` x a fixed
 * ramp from `near` to `far` m), so the far island, its trees and its rock read painted, not black-lined (the colour
 * follows the fog: the dawn lavender in the trailer opening). Over the same ramp the hull thins to `thin` of its far
 * width. `colorLines`: the filter's colour-picture contours (presets 2 and 4) tint toward a darker shade of the
 * picture under them over the same ramp (the ink picture keeps every line). Nearer than the fog's near and the ramp's
 * near, and in the dungeon (the end card), nothing changes, bit for bit.
 */
export const INK_AIR = { near: 60, far: 170, max: 0.35, thin: 0.85, colorLines: 0.85, colorDark: 0.55 } as const;

/**
 * Emissive calibration (linear strength multipliers on emissive colour).
 * Lit, non-emissive surfaces are soft-capped (knee 0.92, ceiling 1.12); the bloom knee starts at threshold/2 = 1.0,
 * so ONLY emissive >= GLOW_MIN blooms visibly.
 */
export const EMISSIVE = {
  /** Below this nothing blooms: use for "lit from within" tints (windows, ruby). */
  subtle: 0.9,
  /** Minimum strength that reads as a glow (soft bloom). */
  glowMin: 2.4,
  /** Typical hero glow: crystals, runes, portal rim. */
  glow: 3.2,
  /** Ceiling for anything but the sun disc and the chest burst peak. */
  ceiling: 5.0,
  /** Sun disc in the sky dome. */
  sun: 9.0,
} as const;

function normalize3(x: number, y: number, z: number): [number, number, number] {
  const l = Math.hypot(x, y, z) || 1;
  return [x / l, y / l, z / l];
}
