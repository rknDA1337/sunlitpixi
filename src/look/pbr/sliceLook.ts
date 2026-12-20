import { SLICE } from './sliceFlag';

/**
 * Wave 7 slice light + sky values (owner: light-7 since round 2; was pbr-7 / pbr-7b). Pure data: imports only the
 * flag, so palette.ts can import it without a cycle. Display-sRGB hex, the same conventions as palette.ts. Only read
 * when `SLICE.on`.
 *
 * Two seasons:
 *  - autumn = baseline golden-hour slice palette (sun at 18 deg, lavender-pink sky, dry gold grass, late-summer olive canopy).
 *  - summer (default) = greener pastures: higher, whiter sun, blue sky, grass `mix`, greener canopy, brighter palette
 *    with PBR detail, HDR IBL, and SSAO preserved.
 *
 * Azimuths (toward the sun; the ff camera looks down -Z, ~6 deg right):
 *  a: side-raking from the west (light crosses the frame from the left)
 *  b: 3/4 back-light, ~51 deg left of -Z, toward the camera (sun disc sits just outside the ff frame so glow bleeds in)
 *  c: default azimuth (west-south-west)
 * The HDR env (sliceEnv.ts) is rolled to the azimuth, so a season changes the elevation, not the azimuth.
 */
export type SliceSeason = 'summer' | 'autumn';

/** Sun elevation per season, degrees (b15 = 18; the shipped sun is ~37.5). */
const SEASON_EL: Record<SliceSeason, number> = { autumn: 18, summer: 26 };

function towardSun(azX: number, azZ: number, elDeg: number): [number, number, number] {
  const el = (elDeg * Math.PI) / 180;
  const l = Math.hypot(azX, azZ) || 1;
  return [(azX / l) * Math.cos(el), Math.sin(el), (azZ / l) * Math.cos(el)];
}

const AZ = { a: [-1, 0], b: [-0.78, -0.63], c: [-0.75, 0.3] } as const;
const EL = SEASON_EL[SLICE.season];

export const SLICE_SUN = {
  a: towardSun(AZ.a[0], AZ.a[1], EL),
  b: towardSun(AZ.b[0], AZ.b[1], EL),
  c: towardSun(AZ.c[0], AZ.c[1], EL),
} as const;

/** The slice sun (unit vector toward the sun). */
export const SLICE_SUN_DIR: [number, number, number] = [...SLICE_SUN[SLICE.sun]];

/** palette.ts overrides per season (same keys; only the listed keys change). */
const SEASON_LOOK = {
  /** b15 (pbr-7 / pbr-7b, slice gate 21:36): keep exactly. */
  autumn: {
    sky: {
      // M1b (lead): lower zenith chroma toward the reference samples #8e92a3..#ab9aa7; lavender-pink horizon away from
      // the sun, an apricot-peach glow band toward it (strength + band height: SLICE_SKY, skyDome.ts)
      // M3 (lead): zenith b - r ~20 (was 45 at ff), the sun-azimuth band apricot (~240,190,150), not pink
      zenith: 0x888ba8,
      mid: 0xaa9fb8,
      horizon: 0xdcbcc6,
      glow: 0xffad68,
      sun: 0xffc690,
      cloudLit: 0xffd2b0,
      cloudShade: 0xa69cbe,
      cloudDeep: 0x787294,
    },
    // (pbr-7b: slightly deeper far haze)
    fog: { color: 0xdcbcc6, near: 48, far: 230 },
    lightsMeadow: {
      // M1b: sun more orange-gold, shade less saturated
      // pbr-7b: slightly brighter and less orange (grass luma tuned up from ~100 toward 110)
      sunColor: 0xffc488,
      sunIntensity: 1.4,
      ambientColor: 0xb2a9d4,
      ambientIntensity: 0.9,
    },
    /** celToonBit fill, display hex + strength (palette.ts turns them linear). */
    fillMeadow: { sky: [0xa29ccb, 0.62], ground: [0xc8a46e, 1.08] },
  },
  /** round 2 (light-7): start values = creative-7 round 4 (docs/creative/w7r4-look-notes.md L3), near shipped on purpose. */
  summer: {
    sky: {
      zenith: 0x3478d4,
      mid: 0x5ea8ee,
      horizon: 0xbde0f2, // s3: bluer than creative-7's 0xc8e2ec (the pale horizon + glow bleached the top-left)
      glow: 0xffd890, // s3: warmer, not lighter (creative-7: blue + pale yellow bleaches to grey-white)
      sun: 0xfff0c4,
      cloudLit: 0xfff4dc,
      cloudShade: 0x9eb0e4,
      cloudDeep: 0x7a88c4,
    },
    fog: { color: 0xbde0f2, near: 62, far: 265 },
    lightsMeadow: {
      // I x sin(el) = 1.45 x sin 26 = 0.64 = shipped 1.06 x sin 37 (creative-7): same flat-ground sun term
      sunColor: 0xffe8be,
      sunIntensity: 1.45,
      ambientColor: 0x9ebdfc,
      ambientIntensity: 0.88,
      hemiSky: 0x94c6f8,
      hemiGround: 0x648c42,
      hemiIntensity: 0.78,
    },
    fillMeadow: { sky: [0x849ce8, 0.64], ground: [0x9aa46e, 1.04] },
  },
} as const;

/** Overrides for palette.ts constants (same keys; only the listed keys change). */
export const SLICE_LOOK = SEASON_LOOK[SLICE.season];

/**
 * Sky dome glow (skyDome.ts reads it with the flag on): glow strength (stock 0.85) and band falloff (stock 7).
 * The strength also scales the sun haze (skyDome.ts step 5: sun colour x EMISSIVE.sun x (0.16 mu^5 + 0.35 mu^40)).
 * The summer sun (azimuth b, 26 deg) sits just past the ff frame's top-left, so its haze washed that sky (sat 37 %
 * at 0.8). Summer 0.4: top-left sat 46 %, ff sat 51.6 % (run-time sweep 0.55 / 0.4 / 0.25, shots/light7/r2/s3k).
 */
export const SLICE_SKY = ({ autumn: { glowStrength: 1.3, band: 3.6 }, summer: { glowStrength: 0.4, band: 7.0 } } as const)[SLICE.season];

/**
 * Season values for the slice bits (sliceFoliage, sliceGrass, sliceToonRim read them; autumn = b15, value for value).
 *  canopy / canopyRamp: zFolS.w, the foliage ramp amount on the meadow toon foliage, and its 4 stops (deep, mid, lit, tip)
 *  fernRamp: the stops for ferns / wheat bases (sliceFolRamp); ferns: its amount (sgFol.w)
 *  rimGain: the warm back-light rim gain on the toon materials
 *  grassDry: sgDry (dryness bias of the `mix` option, field amount, value lift, tip pale); gold 0.7 and green 0 stay
 *  grassGlow: sgGlow (strength, power, tip power, body sat)
 *  grassShade: the grass shadow tint, display hex + weight
 *  straw / ochre / amber / grassHue: the dry grass hues and their split (sgHue: ochre lo / hi, amber lo)
 */
export const SLICE_SEASON = ({
  autumn: {
    canopy: 0.5,
    canopyRamp: [0x2e3826, 0x5c6830, 0x86983c, 0xb4a648],
    fernRamp: [0x2e3826, 0x5c6830, 0x86983c, 0xb4a648],
    ferns: 0.6,
    rimGain: 1.8,
    grassDry: [0.5, 0.9, 1.6, 0.9],
    grassGlow: [1.3, 1.8, 1.3, 1.0],
    grassShade: [0xb8a08a, 0.75],
    straw: 0xeacb8c,
    ochre: 0xdcb06c,
    amber: 0xcc9258,
    grassHue: [0.55, 0.95, 0.92],
  },
  summer: {
    canopy: 0.5,
    canopyRamp: [0x264c34, 0x428238, 0x7fb242, 0xb4ce4e],
    fernRamp: [0x2a4e24, 0x4a7c2e, 0x88a83a, 0x88a83a],
    ferns: 0.5,
    rimGain: 1.4,
    grassDry: [0.32, 0.9, 1.0, 0.9],
    grassGlow: [1.1, 1.8, 1.3, 1.0],
    grassShade: [0xa8a892, 0.75],
    straw: 0xa89e44,
    ochre: 0xc8b060,
    amber: 0xa89e44,
    grassHue: [0.85, 1.0, 0.99],
  },
} as const)[SLICE.season];

/** Returns `base` unchanged when the slice is off; else a copy with `patch` merged over it (same type). */
export function slicePatch<T extends object>(base: T, patch: Partial<Record<keyof T, unknown>>): T {
  return SLICE.on ? ({ ...base, ...patch } as T) : base;
}
