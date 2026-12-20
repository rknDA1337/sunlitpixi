import { PostEffect, floatRgbFormat, type ColorHandle, type Container3D, type EffectIO, type RenderGraph } from '@pixi/3d';
import { normalOutput } from '@pixi/3d/extras';
import { UniformGroup } from 'pixi.js';
import { MultiPass } from '../post/MultiPass';
import { findSun, sunShadowSlot } from '../gi/giSun';
import { INK_STATE } from '../inkMask';
import { getLookTime } from '../lookClock';
import { CLOUD_DRIFT } from '../materials';
import { DAWN_AIR, LIGHTS, SUN_DIR, lin } from '../palette';
import { WIND } from '../../world/meadow/wind';
import { LIGHT10 } from './light10Flag';
import { PERF15 } from '../perf15Flag';
import { SLICE } from './sliceFlag';

/**
 * Wave 10 (light-10): the meadow's volumetric sun air. Light the viewer can see: shafts through the canopy and leaf
 * gaps, rays around silhouettes against the sun, cloud-shadow columns, from the REAL sun shadow map.
 *
 * Passes (all fullscreen GiPass draws):
 *  1. march (half res, rgba16f): per pixel, a jittered march along the view ray to the scene depth (capped), sampling
 *     the sun's camera cascades (the same data as the GI's giSunVis) and the drifting cloud shadow (projected along
 *     the sun, so cloud columns tilt with it), a height-falloff density with slow 3D noise, Beer-Lambert
 *     transmittance and a two-lobe Henyey-Greenstein phase. rgb = in-scattered light, a = view transmittance.
 *  2. blur x, blur y (half res): depth-aware separable blur (the jitter's noise -> smooth air).
 *  3. composite (full res): depth-aware 2x2 upsample; out = C x T' + L, soft-capped to AIR_LOOK.peak; nothing on the
 *     ink picture (the per-pixel ink mask, as the GI composite).
 * Active with the slice (`light10Shafts=0` disables); enabled only while the meadow shows; off in
 * preset 3 (Ink Sketchbook). Dev: `__sunlitSlice.air` = AIR_LOOK (a change shows next frame), `.airFx` = the effect.
 */
const AUT = SLICE.season === 'autumn';
/** step 2A (Neon r5): the living air (canopy dapple, WIND mist, cloud columns); opt-in `?light10Live=1` */
const LIVE = LIGHT10.live;
/** step 2B (Neon r6): the dawn air tint + the portal threshold glow; opt-in `?light10Accents=1` */
const ACC = LIGHT10.accents;
const HALF = PERF15.airOpt || LIGHT10.half;
const AIR_OPT = PERF15.airOpt;
const AIR_STEP_LUT_WGSL = `const AIR_STEP_LUT = array<f32, 24>(${Array.from({ length: 24 }, (_, i) => Math.pow((i + 1) / 24, 1.65).toFixed(7)).join(', ')});\n`;
/** Portal light spill (`?light10Portal=0` = off): WGSL emitted only in that build. */
const SPILL = LIGHT10.portal;
/** step 2A half rate (`?light10Half=1`, Neon's fallback): WGSL only in that build, so the default text is unchanged */
const BASE_DENS_FNS = /* wgsl */ `
fn maDenBase(p: vec3<f32>, pkMask: u32) -> f32 {
  // the island envelope: no base air (and no pockets 1-4) over the void past the cliffs
  let ia = fx.uIsA;
  let ib = fx.uIsB;
  let isl = smoothstep(ia.x, ia.y, p.x) * smoothstep(ia.z, ia.w, p.z)
    * (1.0 - smoothstep(ib.x, ib.y, p.x)) * (1.0 - smoothstep(ib.z, ib.w, p.z));
  var d = 0.0;
  var free = 0.0;
  if (isl > 1e-5) {
    d = fx.uDen.x * exp(-max(p.y - fx.uDen.y, 0.0) / max(fx.uDen.z, 0.01));
    var m = pkMask;
    while (m != 0u) {
      let i = i32(firstTrailingBit(m));
      m &= (m - 1u);
      let pk = maPocket(p, i);
      if (fx.uPkR[i].w > 0.5) { free += pk; } else { d += pk; }
    }
    d = d * mix(fx.uTp.z, 1.0, smoothstep(fx.uTp.x, fx.uTp.y, p.y)) * isl + free;
  } else {
    var m = pkMask;
    while (m != 0u) {
      let i = i32(firstTrailingBit(m));
      m &= (m - 1u);
      if (fx.uPkR[i].w > 0.5) { free += maPocket(p, i); }
    }
    d = free;
  }
  return d;
}
fn maMistF(p: vec3<f32>, tm: f32) -> f16_t {
  if (fx.uNz.x <= 0.001) { return f16_t(1.0); }
  let gw = maGust(p);
  let pm = p - vec3<f32>(fx.uGd.x, 0.0, fx.uGd.y) * (fx.uGd.z * gw);
  let n = maNoise3(pm * fx.uNz.y - vec3<f32>(fx.uNz.z, fx.uDp.w, fx.uNz.w) * (tm * fx.uNz.y));
  return mix(f16_t(1.0 - fx.uNz.x), f16_t(1.0 + fx.uNz.x), n) * f16_t(1.0 + fx.uGw.w * gw);
}
`;
const HALF_VARS = /* wgsl */ `
  var mf = f16_t(1.0);
  var cf = f16_t(1.0);
  var hasMf = false;
  var hasCf = false;`;
const HALF_DENS = /* wgsl */ `    let even = fract(s * 0.5) < 0.25;
    let dBase = maDenBase(p, pkMask);
    if (dBase <= 1e-6) {
      if (fx.uAP.w >= 0.5 && nC > 0) { vs += f16_t(1.0); }
      continue;
    }
    if (even || !hasMf) { mf = maMistF(p, tm); hasMf = true; }
    let d = f16_t(dBase) * mf * f16_t(smoothstep(fx.uNr.x, fx.uNr.y, t));`;
const DEF_DENS = /* wgsl */ `    let dBase = maDenBase(p, pkMask);
    if (dBase <= 1e-6) {
      if (fx.uAP.w >= 0.5 && nC > 0) { vs += f16_t(1.0); }
      continue;
    }
    let d = f16_t(dBase) * maMistF(p, tm) * f16_t(smoothstep(fx.uNr.x, fx.uNr.y, t));`;
const HALF_CLOUD = '      if (fx.uCl.w > 0.001 && v > f16_t(0.01)) { if (even || !hasCf) { cf = maCloud(p); hasCf = true; } v *= cf; }';
const DEF_CLOUD = '      if (fx.uCl.w > 0.001 && v > f16_t(0.01)) { v *= maCloud(p); }';
/**
 * Look values: Neon round 2 (docs/neon/light-10-r2-prompt.md, answer shots/light10/neon/r2/answer.md), step 1 rebuilt:
 * whisper-thin open air bounded to the island + 5 density pockets where the beams live, with safety caps
 * (<= 24 steps, grazing shafts <= 1.30, and season-matched sun tint).
 * Summer | autumn per value. A change shows next frame (`__sunlitSlice.air`).
 */
export const AIR_LOOK = {
  /** master strength (0 = no light added, no extinction; the effect still runs) */
  k: 1,
  /** march steps, max ray length (m, the 2 cascades reach 110 m), step distribution power (denser near the camera) */
  steps: 24,
  maxDist: 85,
  stepPow: 1.65,
  /** no air right at the lens: density x smoothstep(nearA, nearB, t) (m) */
  nearA: 0.5,
  nearB: 2.5,
  /** jitter: 0 static per pixel, 1 golden-ratio offset per frame (temporal shimmer) */
  temporal: 0,
  /** density per metre at the base height, the base height (m, world y), the scale height (m), extinction per density */
  dens: AUT ? 0.00085 : 0.001,
  baseY: 1.5,
  scaleH: AUT ? 10 : 8,
  ext: 0.35,
  /** below the rim: the density tapers to taperMin between taperHi and taperLo (world y), so the cloud sea stays airy */
  taperLo: -12,
  taperHi: -1.5,
  taperMin: 0.15,
  /** phase: forward lobe g1 soft-capped at phMax (ph1 = hg1 / (1 + hg1 / phMax)), side lobe g2 with weight w2 */
  g1: AUT ? 0.76 : 0.74,
  phMax: AUT ? 3.5 : 3.0,
  g2: AUT ? -0.1 : -0.12,
  w2: AUT ? 0.22 : 0.24,
  /** gain on the scene's own sun (the season's tint, linear colour x intensity) */
  sunGain: 1,
  /** ambient (sky) in-scatter colour + gain (low: the meadow fog does the far haze) */
  ambColor: AUT ? 0xc8b0cc : 0x9ec8f8,
  ambGain: AUT ? 0.08 : 0.06,
  /** 3D mist noise (step 2A, Neon r5 design, r6 values = light-10 candidate B2): contrast (0 = off), world frequency (1/m), drift along WIND (m/s), rise (m/s).
   *  Mean-neutral; the WIND gust front adds a brief density surge (mistGust) and pushes the billows downwind. */
  noise: LIVE ? (AUT ? 0.58 : 0.65) : 0,
  noiseFreq: AUT ? 0.18 : 0.2,
  mistDrift: AUT ? 1.35 : 1.6,
  mistRise: AUT ? 0.1 : 0.14,
  mistGust: 0.16,
  mistPush: 0.45,
  /** cloud-shadow strength in the air (step 2A; the ground's cloud shadow carried up the sun ray). 0 = off */
  cloud: LIVE ? (AUT ? 0.52 : 0.58) : 0,
  /** sun-aligned canopy dapple (step 2A): leaf-gap fingers in the canopy pocket (pockets[0]) and at dappleCliff x the
   *  cliff-oak pocket (pockets[3]); constant along the sun ray, so they read as shafts. Mean-neutral:
   *  v x ((1 - g) + 2 g x gap). gain 0 = off; freq (1/m) in the plane across the sun (octave 2 at 1.95x, 0.70 / 0.30);
   *  sway (m): how far the WIND breeze + the gust front shift the leaf gaps */
  dapple: LIVE ? (AUT ? 0.75 : 0.85) : 0,
  dappleFreq: AUT ? 0.62 : 0.7,
  dappleSway: AUT ? 0.85 : 1.0,
  dappleCliff: 0.5,
  /** step 2B dawn air (0 = off): with the opening's dawn grade (inkFilter.openingGradeAmount / DAWN_AIR.peak) the air's
   *  sun light turns toward dawnSun and its ambient toward dawnAmb (the dawn fog lavender). Neon r7: DROPPED (the dawn
   *  air is thin and the ink filter's dawn grade already tints it); kept here at 0 for `?light10Tune=dawnAir:1` */
  dawnAir: 0,
  dawnSun: 0xffd4a8,
  dawnAmb: 0xd9cde0,
  /** step 2B portal threshold glow (0 = off): an analytic gaussian of glowing air on the portal plane (centre, sigma m);
   *  k = the in-scatter through its centre (linear), breathing x (1 + breathe sin(rate t)) on the look clock (Neon r7) */
  portalK: ACC ? 0.24 : 0,
  portalBreathe: 0.08,
  portalBreathRate: 1.8,
  /** on the portal plane (Neon r7): rays hitting the front stones end before the core, rays around the arch cross it */
  portalC: [0, 6.0, -24.1],
  /** sigma x, y, z (m): a halo off the arch silhouette (half width 1.58, opening ~4.4 m) */
  portalSigma: [1.85, 2.0, 1.1],
  /** the opening mask (keeps the dungeon view clear): portal plane z, half width, bottom y, top y */
  portalOpen: [-23.95, 1.58, 4.17, 8.57],
  /** glow kept on rays through the opening: portalView at its centre (r <= 0.55) -> portalViewRim at its edge (r = 1) */
  portalView: 0.04,
  portalViewRim: 0.22,
  /** colour by the distance from the axis (sigma units): inner (<= 0.75) mix(gold, amethyst, portalInnerMix) ->
   *  amethyst at 1.6 */
  portalGold: 0xffc94a,
  portalAmethyst: 0xb86bff,
  portalInnerMix: 0.45,
  /** portal light (default ON, `?light10Portal=0` = off): the arch opening lights the scene in front of it. Light on a desaturated scene
   *  colour (the surface's own hue no longer wins: the sill is olive-gold, the dirt warm brown), not fog, with normals
   *  from depth: the front arch faces look away from the opening and keep their contrast. Two terms (round 2, lead):
   *  - rim: warm white on the sill, jambs and soffit, falling off over spillRimLen from the opening, soft-capped at
   *    spillRimCap (the jambs no longer run hot at the crossing). spillK (breathes by spillBreathe), r0 = soft
   *    radius (m), lobe = the light kept at grazing angles off the plane, reach (m); inset / liftY / back place the
   *    glow point the rim light comes from
   *  - pool: the arch shape cast on the ground from a source spillSrcBack behind the plane and spillSrcRise above
   *    the arch top (the crown lands about back x (top - ground) / rise in front), side penumbra growing by
   *    spillPen per m, slow streaks (constant along the lines from the source), blue-violet, on the ground only
   *    (N.y gate: the jambs and their ivy keep their colour)
   *  Neon r11 values. Air beams were tried in r11 and dropped: from the frontal cameras they veiled the pillars. */
  spillK: SPILL ? 6.2 : 0,
  spillR0: 3.2,
  spillLobe: 0.5,
  spillReach: 13.5,
  spillInset: 0.5,
  spillLiftY: 0.56,
  spillBack: 0.45,
  spillBreathe: 0.08,
  spillBreathRate: 1.6,
  spillRim: 0xfff1dc,
  spillRimLen: 0.42,
  spillRimCap: 2.2,
  spillRimDesat: 0.65,
  spillPoolK: SPILL ? 4.6 : 0,
  spillPoolIn0: 0.45,
  spillPoolIn1: 1.15,
  spillPool: 0x8472ff,
  spillPoolDesat: 0.9,
  spillSrcBack: 16.0,
  spillSrcRise: 20.5,
  spillPen: 0.035,
  spillStreak: 0.35,
  /** extinction on the scene behind: geometry / sky; none on emissive pixels (max channel emA -> emB) */
  extGeoK: 0.45,
  extSkyK: 0.08,
  emA: 1.3,
  emB: 2.2,
  /** split terms (lead guard: no flat white over a bright sky): the air's sun light = lit air - (1 - uniK) x all air.
   *  1 = plain in-scatter; lower keeps the shafts (lit minus shadowed) at full gain and shrinks the uniform veil;
   *  below 1 a shadowed ray takes light away (the shadow side of a shaft), floored at darkMax of the scene */
  uniK: 1,
  darkMax: 0,
  /** the air light on sky pixels x skyGain (the sun-disc area never bleaches) */
  skyGain: AUT ? 0.45 : 0.48,
  /** "sky" ramp over the depth (fractions of maxDist): the sky dome, cloud sea and vista ridges write depth */
  skyA: 0.72,
  skyB: 0.98,
  /** island envelope (world m): the base air and pockets 1-4 fade out past the cliffs (no air over the void).
   *  [west fade from x, to x, north fade from z, to z] and [east fade from x, to x, south fade from z, to z] */
  islWN: [-31, -21, -40, -28],
  islES: [58, 74, 54, 68],
  /** `?light10FallClear=1` (Neon r9): pockets[4] (the waterfall pocket) at density 0. Its air veiled water-10's fall
   *  sheet (no depth write; sheet face x0.90 contrast at ff 2.8 / 3.2) and lit a ball over the cloud sea. The cliff-air
   *  accent that moved it onto the cliff face was dropped (it did not read; any placement that reads veils the sheet) */
  fallClear: LIGHT10.fallClear ? 1 : 0,
  /** density pockets (max 5): centre (x, y, z), radii, added density at the core, free = 1 skips the island envelope
   *  and the below-rim taper (the waterfall). Falloff (1 - smoothstep(0.35, 1, |(p - c) / r|))^2, no height falloff. */
  pockets: [
    // Neon r3: canopy trimmed north (clears the cl 10.5 lens), ruin moved east off the into-sun sightline, hilltop wider
    // and softer (no dome), cliff oak nudged toward its tree, waterfall raised over the cliff lip
    { c: [1.0, 2.8, 21.5], r: [25.0, 5.5, 16.5], add: AUT ? 0.029 : 0.035, free: 0 }, // canopy / stream / camp (s3b h3)
    { c: [14.0, 3.0, 2.5], r: [8.5, 5.0, 9.0], add: AUT ? 0.008 : 0.01, free: 0 }, // sword ruin / east oaks
    { c: [-4.0, 5.5, -24.5], r: [19.0, 7.5, 14.0], add: AUT ? 0.0065 : 0.0075, free: 0 }, // hilltop birch / mill / portal
    { c: [-21.5, 3.8, -12.5], r: [7.5, 4.5, 11.5], add: AUT ? 0.01 : 0.012, free: 0 }, // cliff-oak rim
    { c: [68.5, -2.5, 24.0], r: [12.0, 8.5, 12.0], add: AUT ? 0.024 : 0.028, free: 1 }, // waterfall mist
  ] as { c: number[]; r: number[]; add: number; free: number }[],
  /** peak (linear): the air never lifts a pixel past it (soft knee from 70 % of the room); lead guard: grazing <= 1.30 */
  peak: 1.3,
  /** air high-pass (Neon r3; light only, the transmittance untouched): L' = max(L - hpC x wide(L), hpKmin x L), wide =
   *  a 1/8-res gaussian (~70 full-res px). It removes the flat into-sun glow and keeps the beams; never below 0.
   *  hpC 0 = no high-pass. */
  hpC: 0.55,
  hpKmin: 0.3,
  /** the wide mean's 9-tap gaussian at 1/8 res: tap stride and sigma in 1/8-res texels (1 texel = 8 full-res px);
   *  sigma 10 (~80 px, reach ~250 px) keeps the 100-300 px beams (light-10 s3b: sigma 3.5 erased them) */
  hpStride: 4,
  hpSigma: 10,
  /** blur: half-res texel stride (offsets rounded to whole texels), depth tolerance (fraction of the depth) */
  blurStride: 1.2,
  blurTol: 0.05,
  /** dev view (LIGHT10.dbg at boot): 0 off, 1 sun visibility, 2 headroom bands, 3 air light x4, 4 transmittance */
  dbg: LIGHT10.dbg,
};
// dev: `?light10Tune=k:v,k:v` overrides numeric look values at load (captures of look candidates)
for (const kv of LIGHT10.tune.split(',')) {
  const [k, v] = kv.split(':');
  const rec = AIR_LOOK as unknown as Record<string, unknown>;
  if (k && v !== undefined && typeof rec[k] === 'number' && Number.isFinite(Number(v))) rec[k] = Number(v);
}

/** Preset scale like the GI: 1 Sunlit Ink, 2 Crisp, 3 Ink Sketchbook (off), 4 Anime. */
const PRESET_SCALE: Record<number, number> = { 1: 1, 2: 0.85, 3: 0, 4: 1.1 };

const AIR_COMMON = /* wgsl */ `
fn maCamPos() -> vec3<f32> {
  let v = camera.uViewMatrix;
  let r = mat3x3<f32>(v[0].xyz, v[1].xyz, v[2].xyz);
  return -(transpose(r) * v[3].xyz);
}
fn maDirToWorld(d: vec3<f32>) -> vec3<f32> {
  let v = camera.uViewMatrix;
  let r = mat3x3<f32>(v[0].xyz, v[1].xyz, v[2].xyz);
  return transpose(r) * d;
}
fn maIgn(p: vec2<f32>) -> f32 {
  return fract(52.9829189 * fract(dot(p, vec2<f32>(0.06711056, 0.00583715))));
}
// same 2D hash / value noise as celToonBit and the GI (the air's cloud columns line up with the ground's shadows)
fn maHash2(p: vec2<f32>) -> f32 {
  var p3 = fract(vec3<f32>(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}
fn maNoise2(p: vec2<f32>) -> f16_t {
  let i = floor(p);
  let f = v2h(fract(p));
  let u = f * f * (v2h(3.0) - f16_t(2.0) * f);
  return mix(mix(f16_t(maHash2(i)), f16_t(maHash2(i + vec2<f32>(1.0, 0.0))), u.x),
             mix(f16_t(maHash2(i + vec2<f32>(0.0, 1.0))), f16_t(maHash2(i + vec2<f32>(1.0, 1.0))), u.x), u.y);
}
fn maHash3(p: vec3<f32>) -> f32 {
  let q = fract(p * 0.1031);
  let r = q + dot(q, q.yzx + 33.33);
  return fract((r.x + r.y) * r.z);
}
fn maNoise3(p: vec3<f32>) -> f16_t {
  let i = floor(p);
  let f = v3h(fract(p));
  let u = f * f * (v3h(3.0) - f16_t(2.0) * f);
  let a = mix(mix(f16_t(maHash3(i)), f16_t(maHash3(i + vec3<f32>(1.0, 0.0, 0.0))), u.x),
              mix(f16_t(maHash3(i + vec3<f32>(0.0, 1.0, 0.0))), f16_t(maHash3(i + vec3<f32>(1.0, 1.0, 0.0))), u.x), u.y);
  let b = mix(mix(f16_t(maHash3(i + vec3<f32>(0.0, 0.0, 1.0))), f16_t(maHash3(i + vec3<f32>(1.0, 0.0, 1.0))), u.x),
              mix(f16_t(maHash3(i + vec3<f32>(0.0, 1.0, 1.0))), f16_t(maHash3(i + vec3<f32>(1.0, 1.0, 1.0))), u.x), u.y);
  return mix(a, b, u.z);
}
// integer depth lock (Neon r1 #7): half-res texel hp maps to full-res depth texel using content ratio D / cs
fn maDepthTexel(hp: vec2<i32>, cs: vec2<f32>) -> vec2<i32> {
  let D = giDepthContent();
  return clamp(vec2<i32>(floor(vec2<f32>(hp) * (D / cs))), vec2<i32>(0), vec2<i32>(D) - 1);
}
fn maZHalf(hp: vec2<i32>, cs: vec2<f32>) -> f32 {
  return giLinearDepth(textureLoad(gDepth, maDepthTexel(hp, cs), 0));
}
fn maUvHalf(hp: vec2<i32>, cs: vec2<f32>) -> vec2<f32> {
  return (vec2<f32>(maDepthTexel(hp, cs)) + 0.5) / giDepthContent();
}
`;

const AIR_MARCH = /* wgsl */ `
fn maInside(q: vec3<f32>) -> bool {
  let s = q.xy * vec2<f32>(0.5, -0.5) + vec2<f32>(0.5);
  return all(s >= vec2<f32>(0.0)) && all(s <= vec2<f32>(1.0)) && q.z >= 0.0 && q.z <= 1.0;
}
// the ground's cloud shadow (giCloud: straight down on xz) carried up the sun ray (signed height above the base)
fn maCloud(p: vec3<f32>) -> f16_t {
  let cp = fx.uCl;
  let g = p.xz - fx.uSun.xz * ((p.y - fx.uDen.y) / max(fx.uSun.y, 0.05));
  let q = (g + cp.xy) * cp.z;
  let n = maNoise2(q) * f16_t(0.62) + maNoise2(q * 2.13 + vec2<f32>(5.2, 1.3)) * f16_t(0.38);
  return f16_t(1.0) - f16_t(cp.w) * smoothstep(f16_t(0.5), f16_t(0.68), n);
}
// a density pocket: (1 - smoothstep(0.35, 1, |(p - c) / r|))^2 x its core density (no visible shell)
fn maPocket(p: vec3<f32>, i: i32) -> f32 {
  let add = fx.uPkC[i].w;
  if (add <= 0.0) { return 0.0; }
  let q = (p - fx.uPkC[i].xyz) / max(fx.uPkR[i].xyz, vec3<f32>(0.01));
  let d2 = dot(q, q);
  if (d2 >= 1.0) { return 0.0; }
  let w = 1.0 - smoothstep(0.35, 1.0, sqrt(d2));
  return add * w * w;
}
// the WIND gust front at p (1 on the front, ~10 m wide; it crosses the meadow every ~11 s)
fn maGust(p: vec3<f32>) -> f32 {
  let x = (dot(p.xz, fx.uGd.xy) - fx.uGw.x) / 10.0;
  return exp(-x * x);
}
${AIR_OPT ? AIR_STEP_LUT_WGSL : ''}${BASE_DENS_FNS}// Henyey-Greenstein x 4 pi (isotropic = 1)
fn maHG(c: f16_t, g: f16_t) -> f16_t {
  let g2 = g * g;
  return (f16_t(1.0) - g2) / pow(max(f16_t(1.0) + g2 - f16_t(2.0) * g * c, f16_t(1e-4)), f16_t(1.5));
}
fn effect(uv: vec2<f32>) -> vec4<f32> {
  if (fx.uAP.z <= 0.0001 && fx.uAP.w < 0.5) { return vec4<f32>(0.0, 0.0, 0.0, 1.0); }
  let cs = round(1.0 / texel());
  let hp = vec2<i32>(floor(uv * cs));
  let lz = maZHalf(hp, cs);
  let sky = lz >= fxh.uFxClip.y * 0.999;
  let vp = giViewFromZ(maUvHalf(hp, cs), lz);
  let rd = normalize(maDirToWorld(vp));
  let ro = maCamPos();
  let dist = select(min(length(vp), fx.uAS.y), fx.uAS.y, sky);
  // the sun's camera cascades (as the GI's giSunVis, layer idx + c, data slot (idx + c) x 6). The sun is orthographic,
  // so a cascade's light-space position is affine along the ray: origin + t x direction, no matrix per step.
  // No slot (the sun hidden or not casting): no sun in the air (never fully lit fog).
  let idx = i32(fx.uSun.w);
  let nC = select(0, max(i32(fx.uSunC.w + 0.5), 1), idx >= 0);
  var o0 = vec3<f32>(0.0);
  var d0 = vec3<f32>(0.0);
  var o1 = vec3<f32>(0.0);
  var d1 = vec3<f32>(0.0);
  var bias0 = 0.0;
  var bias1 = 0.0;
  if (nC > 0) {
    let sl = idx * 6;
    let m = mat4x4<f32>(global.uShadowData[sl], global.uShadowData[sl + 1], global.uShadowData[sl + 2], global.uShadowData[sl + 3]);
    o0 = (m * vec4<f32>(ro, 1.0)).xyz;
    d0 = (m * vec4<f32>(rd, 0.0)).xyz;
    bias0 = global.uShadowData[sl + 4].x;
  }
  if (nC > 1) {
    let sl = (idx + 1) * 6;
    let m = mat4x4<f32>(global.uShadowData[sl], global.uShadowData[sl + 1], global.uShadowData[sl + 2], global.uShadowData[sl + 3]);
    o1 = (m * vec4<f32>(ro, 1.0)).xyz;
    d1 = (m * vec4<f32>(rd, 0.0)).xyz;
    bias1 = global.uShadowData[sl + 4].x;
  }
  let N = max(fx.uAS.x, 1.0);
  let jit = fract(maIgn(vec2<f32>(hp)) + fx.uAS.w * 0.618034);
  let tm = fx.uAP.y;
  let cth = f16_t(dot(rd, fx.uSun.xyz));
  let hg1 = maHG(cth, f16_t(fx.uPh.x));
  let ph = mix(hg1 / (f16_t(1.0) + hg1 / f16_t(max(fx.uPh.w, 0.01))), maHG(cth, f16_t(fx.uPh.y)), f16_t(fx.uPh.z));
  // step 2A canopy dapple: the plane across the sun (a pattern constant along the sun ray = shafts), the wind in it
  let dpOn = fx.uDp.x > 0.001;
  let de1 = normalize(cross(fx.uSun.xyz, vec3<f32>(0.0, 1.0, 0.0)) + vec3<f32>(1e-4, 0.0, 0.0));
  let de2 = cross(de1, fx.uSun.xyz);
  let wd3 = vec3<f32>(fx.uGd.x, 0.0, fx.uGd.y);
  let dsw = vec2<f32>(dot(wd3, de1), dot(wd3, de2)) * (fx.uGw.z * fx.uDp.y);
  let pk0 = max(fx.uPkC[0].w, 1e-6);
  let pk3 = max(fx.uPkC[3].w, 1e-6);
  var T = f16_t(1.0);${HALF ? HALF_VARS : ''}
  var ls = f16_t(0.0);
  var la = f16_t(0.0);
  var vs = f16_t(0.0);
  var tPrev = 0.0;
  var pkMask = ${AIR_OPT ? '0u' : '31u'};
  var rayMinT = 0.0;
  var rayMaxT = dist;
  ${
    AIR_OPT
      ? `var minX = fx.uIsA.x;
  var maxX = fx.uIsB.y;
  var minZ = fx.uIsA.z;
  var maxZ = fx.uIsB.w;
  for (var pi = 0; pi < 5; pi++) {
    let add = fx.uPkC[pi].w;
    if (add > 0.0) {
      if (fx.uPkR[pi].w > 0.5) {
        minX = min(minX, fx.uPkC[pi].x - fx.uPkR[pi].x);
        maxX = max(maxX, fx.uPkC[pi].x + fx.uPkR[pi].x);
        minZ = min(minZ, fx.uPkC[pi].z - fx.uPkR[pi].z);
        maxZ = max(maxZ, fx.uPkC[pi].z + fx.uPkR[pi].z);
      }
      let invR = 1.0 / max(fx.uPkR[pi].xyz, vec3<f32>(0.01));
      let oc = (ro - fx.uPkC[pi].xyz) * invR;
      let dr = rd * invR;
      let a = dot(dr, dr);
      let b = dot(oc, dr);
      let c = dot(oc, oc) - 1.0;
      let disc = b * b - a * c;
      if (disc > 0.0) {
        let sq = sqrt(disc);
        let tHit0 = (-b - sq) / max(a, 1e-8);
        let tHit1 = (-b + sq) / max(a, 1e-8);
        if (tHit1 > fx.uNr.x && tHit0 < dist) {
          pkMask |= (1u << u32(pi));
        }
      }
    }
  }
  {
    let invRx = select(0.0, 1.0 / rd.x, abs(rd.x) > 1e-6);
    let invRz = select(0.0, 1.0 / rd.z, abs(rd.z) > 1e-6);
    if (abs(rd.x) > 1e-6) {
      let tx0 = (minX - ro.x) * invRx;
      let tx1 = (maxX - ro.x) * invRx;
      rayMinT = max(rayMinT, min(tx0, tx1));
      rayMaxT = min(rayMaxT, max(tx0, tx1));
    } else if (ro.x < minX || ro.x > maxX) {
      rayMaxT = -1.0;
    }
    if (abs(rd.z) > 1e-6) {
      let tz0 = (minZ - ro.z) * invRz;
      let tz1 = (maxZ - ro.z) * invRz;
      rayMinT = max(rayMinT, min(tz0, tz1));
      rayMaxT = min(rayMaxT, max(tz0, tz1));
    } else if (ro.z < minZ || ro.z > maxZ) {
      rayMaxT = -1.0;
    }
  }
  let useLut = i32(N + 0.5) == 24 && abs(fx.uAS.z - 1.65) < 0.001;
  if (rayMaxT <= rayMinT) {
    if (fx.uAP.w > 0.5 && fx.uAP.w < 1.5) { return vec4<f32>(0.0, 0.0, 0.0, 1.0); }
    return vec4<f32>(0.0, 0.0, 0.0, 1.0);
  }`
      : ''
  }
  for (var si = 0; si < i32(N + 0.5); si += 1) {
    let s = f32(si);
    let t0 = tPrev;
    ${
      AIR_OPT
        ? `let t1 = select(dist * pow((s + 1.0) / N, fx.uAS.z), dist * AIR_STEP_LUT[si], useLut);`
        : `let t1 = dist * pow((s + 1.0) / N, fx.uAS.z);`
    }
    tPrev = t1;
    let dt = t1 - t0;
    let t = mix(t0, t1, jit);
    if (t <= fx.uNr.x${AIR_OPT ? ' || t < rayMinT' : ''}) {
      if (fx.uAP.w >= 0.5 && nC > 0) { vs += f16_t(1.0); }
      continue;
    }
    ${AIR_OPT ? `if (t > rayMaxT) { break; }` : ''}
    let p = ro + rd * t;
${HALF ? HALF_DENS : DEF_DENS}
    var v = f16_t(select(0.0, 1.0, nC > 0));
    // no air here (the void, the sky): skip the shadow taps (Neon r2 #4.3)
    if (nC > 0 && d > f16_t(1e-4)) {
      let q0 = o0 + d0 * t;
      if (maInside(q0)) {
        v = f16_t(textureSampleCompareLevel(uShadowMap, uShadowSampler, q0.xy * vec2<f32>(0.5, -0.5) + vec2<f32>(0.5), idx, q0.z - bias0));
      } else if (nC > 1) {
        let q1 = o1 + d1 * t;
        if (maInside(q1)) {
          v = f16_t(textureSampleCompareLevel(uShadowMap, uShadowSampler, q1.xy * vec2<f32>(0.5, -0.5) + vec2<f32>(0.5), idx + 1, q1.z - bias1));
        }
      }
      // step 2A (Neon r5 gates): only where there is air and sun
${HALF ? HALF_CLOUD : DEF_CLOUD}
      if (dpOn && v > f16_t(0.01)) {
        let wdap = f16_t(clamp(maPocket(p, 0) / pk0 + fx.uDp.z * maPocket(p, 3) / pk3, 0.0, 1.0));
        if (wdap > f16_t(0.01)) {
          let q = vec2<f32>(dot(p, de1), dot(p, de2)) * fx.uDp.y + dsw * (fx.uGw.y + maGust(p));
          let n = maNoise2(q) * f16_t(0.7) + maNoise2(q * 1.95 + vec2<f32>(3.1, 7.7)) * f16_t(0.3);
          let gap = smoothstep(f16_t(0.38), f16_t(0.64), n);
          v *= mix(f16_t(1.0), f16_t(1.0 - fx.uDp.x) + f16_t(2.0 * fx.uDp.x) * gap, wdap);
        }
      }
    }
    vs += v;
    let dtH = f16_t(dt);
    ls += T * d * v * dtH;
    la += T * d * dtH;
    T *= exp(-d * f16_t(fx.uDen.w) * dtH);
    ${AIR_OPT ? `if (T < f16_t(0.015)) { break; }` : ''}
  }
  if (fx.uAP.w > 0.5 && fx.uAP.w < 1.5) { return vec4<f32>(vec3<f32>(f32(vs) / N), 1.0); }
  let L = v3h(fx.uSunC.rgb) * (ph * (ls - f16_t(1.0 - fx.uEm.z) * la)) + v3h(fx.uAmb.rgb) * la;
  return vec4<f32>(vec3<f32>(L) * fx.uAP.z, f32(T));
}
`;

/** Depth-aware separable blur (7 taps, offsets rounded to whole texels, integer depth lock); direction per pass. */
function airBlur(dx: number, dy: number): string {
  return /* wgsl */ `
fn effect(uv: vec2<f32>) -> vec4<f32> {
  let ts = texel_gIn();
  let csF = cs_gIn();
  let cs = vec2<i32>(csF);
  let hp = vec2<i32>(floor(uv / ts));
  let z = maZHalf(hp, csF);
  let tol = fx.uBl.y * z + 0.05;
  var acc = pt_gIn((vec2<f32>(hp) + 0.5) * ts);
  var ws = 1.0;
  for (var i = 1; i <= 3; i++) {
    let off = round(f32(i) * fx.uBl.x);
    let g = exp(-off * off / 8.0);
    for (var sg = -1; sg <= 1; sg += 2) {
      let q = clamp(hp + vec2<i32>(${dx}, ${dy}) * (i32(off) * sg), vec2<i32>(0), cs - 1);
      let zq = maZHalf(q, csF);
      let w = g * max(0.0, 1.0 - abs(zq - z) / tol) + 1e-5;
      acc += pt_gIn((vec2<f32>(q) + 0.5) * ts) * w;
      ws += w;
    }
  }
  return acc / ws;
}
`;
}

const PORTAL_GLOW_FN = /* wgsl */ `
fn maErf(x: f32) -> f32 {
  let x2 = x * x;
  return sign(x) * sqrt(1.0 - exp(-x2 * (1.2732395 + 0.147 * x2) / (1.0 + 0.147 * x2)));
}
// step 2B: the portal threshold glow, the analytic line integral of a gaussian of glowing air (no march steps, full res)
fn maPortalGlow(uv: vec2<f32>, z: f32, ink: f32) -> vec3<f32> {
  let pk = fx.uPk;
  if (pk.x <= 0.0001) { return vec3<f32>(0.0); }
  // an ellipsoid gaussian (sigma x, y, z) fitted to the arch mouth: integrate in its normalized space
  let sv = max(pk.yzw, vec3<f32>(0.05));
  let vp = giViewFromZ(uv, z);
  let rd = normalize(maDirToWorld(vp));
  let t1 = select(length(vp), 400.0, z >= fxh.uFxClip.y * 0.999);
  let o = (maCamPos() - fx.uPg.xyz) / sv;
  let d = rd / sv;
  let dd = dot(d, d);
  let od = dot(o, d);
  let tc = -od / dd;
  let b2 = max(dot(o, o) - od * od / dd, 0.0);
  let sd = sqrt(dd);
  let r = 0.70710678 * sd;
  // normalized so a view straight through the centre (along z, the whole sheet) gets k
  let g = exp(-0.5 * b2) * 0.5 * (maErf(r * (t1 - tc)) - maErf(-r * tc)) / (sd * sv.z);
  let pc = o + d * tc;
  let col = mix(fx.uPcC.rgb, fx.uPcR.rgb, smoothstep(0.75, 1.6, length(pc.xy)));
  // keep the dungeon view through the opening clear: a ray that reaches the portal plane inside the arch (not blocked
  // before it) gets only uPq.w of the glow (soft 0.25 m edges), so the glow rings the threshold instead of hazing it.
  // The plane crossing, not the ray's end: the portal feed's own depth is not the plane's.
  let pq = fx.uPq;
  let ro = maCamPos();
  let rz = select(rd.z, -1e-4, abs(rd.z) < 1e-4);
  let tp = (pq.x - ro.z) / rz;
  let hp = ro + rd * tp;
  let reach = step(0.0, tp) * (1.0 - smoothstep(t1 + 0.2, t1 + 0.6, tp));
  let inX = 1.0 - smoothstep(pq.y - 0.25, pq.y, abs(hp.x - fx.uPg.x));
  let inY = smoothstep(fx.uPg.w, fx.uPg.w + 0.25, hp.y) * (1.0 - smoothstep(fx.uPr.x - 0.25, fx.uPr.x, hp.y));
  // radial in the opening (r = 1 on its edge: straight jambs below the spring line, a round top above it):
  // uPq.w at the centre (r <= 0.55) -> uPr.y at the edge, so a little glowing air bleeds off the inner lip
  let hw = max(pq.y, 0.01);
  let spring = fx.uPr.x - hw;
  let ox = abs(hp.x - fx.uPg.x);
  let rLow = max(ox / hw, (spring - hp.y) / max(spring - fx.uPg.w, 0.01));
  let rTop = length(vec2<f32>(ox, hp.y - spring)) / hw;
  let rOpen = select(rLow, rTop, hp.y > spring);
  let pv = mix(pq.w, fx.uPr.y, smoothstep(0.55, 1.0, rOpen));
  let view = mix(1.0, pv, inX * inY * reach);
  return col * (pk.x * g * ink * view);
}
`;
const PORTAL_GLOW_ADD = ' + maPortalGlow(uv, z, k)';

// portal light (default ON; light10Portal=0 = off): the opening (plane z, centre x, half width, bottom y .. top y) lights the meadow in
// front of it. Per pixel: world position from depth, normal from neighbour depths. A warm-white rim (closest point Q
// of the opening for the 1 / (1 + d^2 / r0^2) falloff, N.L toward an inset glow point, a soft emission lobe, falling
// off from the opening, soft-capped) and a blue-violet pool (the arch shape cast on the ground from a source behind
// and above the opening); both on a desaturated scene colour. Pixels seen through the opening (the dungeon view),
// line-key pixels and emissive pixels get none.
const PORTAL_SPILL_FN = /* wgsl */ `
fn maSpillP(uv: vec2<f32>, ro: vec3<f32>) -> vec3<f32> {
  return ro + maDirToWorld(giViewFromZ(uv, giLinZ(uv)));
}
// signed distance to the arch opening in its plane (straight jambs below the spring line, a round top above it; the
// bottom stays open)
fn maArchSd(H: vec2<f32>, cx: f32, hw: f32, spring: f32) -> f32 {
  let dx = abs(H.x - cx);
  if (H.y < spring) { return dx - hw; }
  return length(vec2<f32>(dx, H.y - spring)) - hw;
}
fn maPortalSpill(uv: vec2<f32>, z: f32, C: vec3<f32>, ink: f32) -> vec3<f32> {
  let sp = fx.uSpA;
  if (sp.x + fx.uSpD.x <= 0.0001 || z >= fxh.uFxClip.y * 0.999) { return vec3<f32>(0.0); }
  let op = fx.uSpO;
  let top = fx.uSpB.x;
  let ro = maCamPos();
  let vp = giViewFromZ(uv, z);
  let P = ro + maDirToWorld(vp);
  let front = P.z - op.x;
  if (front <= -0.05) { return vec3<f32>(0.0); }
  let Q = vec3<f32>(clamp(P.x, op.y - op.z, op.y + op.z), clamp(P.y, op.w, top), op.x);
  let Lv = Q - P;
  let d2 = dot(Lv, Lv);
  if (d2 > sp.w * sp.w) { return vec3<f32>(0.0); }
  let d = sqrt(d2);
  // direction: to an inset point of the glow (uSpB.y of the half width, uSpB.z up the opening, uSpB.w behind the
  // plane), so the path below the sill and the jambs' inner faces see the light; faces toward the meadow get none
  let sb = fx.uSpB;
  let ih = op.z * sb.y;
  let A0 = vec3<f32>(clamp(P.x, op.y - ih, op.y + ih), max(P.y, mix(op.w, top, sb.z)), op.x - sb.w);
  let Ld = normalize(vec3<f32>(A0.x, min(A0.y, top), A0.z) - P);
  var N = vec3<f32>(0.0, 1.0, 0.0);
MA_SPILL_NORMAL
  if (dot(N, ro - P) < 0.0) { N = -N; }
  let nl = max(dot(N, Ld), 0.0);
  let lobe = mix(sp.z, 1.0, clamp(front / max(d, 1e-4), 0.0, 1.0));
  let fall = (1.0 / (1.0 + d2 / max(sp.y * sp.y, 0.01))) * (1.0 - smoothstep(sp.w * 0.6, sp.w, d));
  // the dungeon view: a ray that crosses the opening plane inside the arch before its end gets none
  let rd = normalize(P - ro);
  let rz = select(rd.z, -1e-4, abs(rd.z) < 1e-4);
  let tp = (op.x - ro.z) / rz;
  let hp = ro + rd * tp;
  let reach = step(0.0, tp) * (1.0 - smoothstep(length(vp) + 0.2, length(vp) + 0.6, tp));
  let inX = 1.0 - smoothstep(op.z - 0.25, op.z, abs(hp.x - op.y));
  let inY = smoothstep(op.w, op.w + 0.25, hp.y) * (1.0 - smoothstep(top - 0.25, top, hp.y));
  let clear = 1.0 - inX * inY * reach;
  // the albedo: the scene colour pulled toward its luminance (the light's hue wins over the olive sill and the brown
  // dirt), compressed on bright pale surfaces; line-key pixels (r = g = 0, b > 0) get none
  let lumC = dot(C, vec3<f32>(0.2126, 0.7152, 0.0722));
  let mc = max(C.r, max(C.g, C.b));
  let comp = 1.0 / (1.0 + mc * 1.6);
  let keyed = select(1.0, 0.0, max(C.r, C.g) <= 1e-6 && C.b > 1e-5);
  let pe = fx.uSpE;
  // rim: warm white on the sill, jambs and soffit, brightest at the opening, falling off over uSpE.x, soft-capped
  let rimF = exp(-d / max(pe.x, 0.05));
  let mR = sp.x * nl * lobe * fall * rimF;
  let mRc = mR / (1.0 + mR / max(pe.y, 0.01));
  let rim = mix(C, vec3<f32>(lumC), pe.z) * comp * fx.uSpCn.rgb * mRc;
  // pool: the arch shape cast on the ground from the source S (behind the plane, above the arch top); the bottom
  // edge stays open (no dark gap at the sill), the side penumbra grows with the distance; slow streaks are constant
  // along the lines from S (they read as rays on the ground)
  let pd = fx.uSpD;
  let tm = fx.uAP.y;
  var pool = vec3<f32>(0.0);
  if (pd.x > 0.0001) {
    let S = vec3<f32>(op.y, top + pd.z, op.x - pd.y);
    let fr = max(front, 0.0);
    let H = S + (P - S) * (pd.y / (pd.y + fr));
    let sdp = maArchSd(H.xy, op.y, op.z, top - op.z);
    let pw = 0.03 + pd.w * fr;
    let mask = 1.0 - smoothstep(-pw, pw, sdp);
    let nlp = max(dot(N, normalize(S - P)), 0.0);
    let pfall = (1.0 / (1.0 + fr * fr / max(sp.y * sp.y, 0.01))) * (1.0 - smoothstep(sp.w * 0.6, sp.w, fr));
    let st = f32(maNoise2(H.xy * 2.4 + vec2<f32>(tm * 0.05, -tm * 0.11)));
    let streak = 1.0 + fx.uSpG.z * (st * 2.0 - 1.0);
    // fades in past the sill (uSpG.xy), so the sill is the rim's warm white and the pool begins beyond it
    let pin = smoothstep(fx.uSpG.x, fx.uSpG.y, fr);
    // ground only: the jambs and their ivy keep their colour
    let gnd = smoothstep(0.35, 0.75, N.y);
    pool = mix(C, vec3<f32>(lumC), pe.w) * comp * fx.uSpCf.rgb * (pd.x * nlp * mask * pfall * streak * pin * gnd);
  }
  return (rim + pool) * (clear * ink * keyed);
}
`;
const PORTAL_SPILL_ADD = ' + maPortalSpill(uv, z, C.rgb, k) * em';

const AIR_COMPOSITE = /* wgsl */ `
// the GI composite's giInkMask (src/look/inkMask.ts on the screen uv): 0 = colour picture, 1 = ink picture
fn maInkMask(uv: vec2<f32>) -> f32 {
  let im = fx.uInk;
  if (im.x >= 1.0) { return 1.0; }
  if (im.y >= 1.2) { return clamp(im.x, 0.0, 1.0); }
  let aspect = abs(fxh.uFxClip.w) / max(fxh.uFxClip.z, 0.0001);
  var front = uv.x;
  if (im.z > 0.5) {
    let d = (uv - fx.uInkO.xy) * vec2<f32>(aspect, 1.0);
    let rl = length(d) / aspect;
    let ringDir = d / max(length(d), 0.00001);
    front = rl * 1.18
      + (f32(maNoise2(ringDir * 2.6 + vec2<f32>(4.0, 1.0))) - 0.5) * 0.09
      + (f32(maNoise2(ringDir * 9.0 + vec2<f32>(1.0, 7.0))) - 0.5) * 0.025;
  } else {
    front = uv.x
      + (f32(maNoise2(vec2<f32>(uv.y * 2.2, 3.3))) - 0.5) * 0.08
      + (f32(maNoise2(vec2<f32>(uv.y * 8.0, 8.1))) - 0.5) * 0.022;
  }
  let colorMask = smoothstep(-0.004, 0.004, im.y - front);
  return clamp(max(im.x, 1.0 - colorMask), 0.0, 1.0);
}
fn maBand(m: f32) -> vec3<f32> {
  if (m < 0.5) { return vec3<f32>(0.02, 0.02, 0.12); }
  if (m < 0.8) { return vec3<f32>(0.05, 0.12, 0.45); }
  if (m < 1.0) { return vec3<f32>(0.05, 0.4, 0.08); }
  if (m < 1.3) { return vec3<f32>(0.5, 0.45, 0.02); }
  if (m < 1.55) { return vec3<f32>(0.6, 0.2, 0.0); }
  if (m < 2.0) { return vec3<f32>(0.6, 0.0, 0.0); }
  return vec3<f32>(0.5, 0.0, 0.5);
}
${ACC ? PORTAL_GLOW_FN : ''}${SPILL ? PORTAL_SPILL_FN : ''}fn effect(uv: vec2<f32>) -> vec4<f32> {
  // nearest: an exact copy (a bilinear tap softens the frame and moves the ink picture's edges)
  let C = pt_gScene(uv);
  let dbg = fx.uAP.w;
  if (dbg > 1.5 && dbg < 2.5) { return vec4<f32>(maBand(max(C.r, max(C.g, C.b))), C.a); }
  if (fx.uAP.z <= 0.0001 && dbg < 0.5) { return C; }
  // bilateral 2x2 upsample: bilinear weights x depth likeness (each half-res texel's depth by the integer lock)
  let z = giLinZ(uv);
  // 'sky' ramp over the depth: the sky dome, the cloud sea and the vista ridges all write depth, so the far plane alone
  // never catches them (light-10 s1c probe); toward maxDist they take the sky gain and sky extinction (Neon r2 #4.2)
  let skyK = select(smoothstep(fx.uAS.y * fx.uNr.z, fx.uAS.y * fx.uNr.w, z), 1.0, z >= fxh.uFxClip.y * 0.999);
  let ts = texel_gAir();
  let csF = cs_gAir();
  let cs = vec2<i32>(csF);
  let fp = uv / ts - 0.5;
  let base = floor(fp);
  let f = fp - base;
  let tol = fx.uBl.y * z + 0.05;
  var acc = vec4<f32>(0.0);
  var wsum = 0.0;
  var best = 1e9;
  var bestS = vec4<f32>(0.0, 0.0, 0.0, 1.0);
  var bestZ = z;
  var lkMax = 0.0;
  for (var j = 0; j < 2; j++) {
    for (var i = 0; i < 2; i++) {
      let o = vec2<f32>(f32(i), f32(j));
      let hp = clamp(vec2<i32>(base + o), vec2<i32>(0), cs - 1);
      let s = pt_gAir((vec2<f32>(hp) + 0.5) * ts);
      let zs = maZHalf(hp, csF);
      let dz = abs(zs - z);
      let lk = max(0.0, 1.0 - dz / tol);
      let bw = mix(1.0 - f.x, f.x, o.x) * mix(1.0 - f.y, f.y, o.y);
      let w = bw * lk + 1e-6;
      acc += s * w;
      wsum += w;
      lkMax = max(lkMax, lk);
      if (dz < best) { best = dz; bestS = s; bestZ = zs; }
    }
  }
  var A = acc / wsum;
  // foreground fallback (Neon r1 #7): no tap at this depth (a thin blade or leaf against far air) -> the nearest-depth
  // tap, its light scaled by the depth ratio, so a near silhouette never inherits the sky's in-scatter
  if (lkMax < 0.15) {
    let r = clamp(z / max(bestZ, 0.1), 0.0, 1.0);
    A = vec4<f32>(bestS.rgb * r, mix(1.0, bestS.a, r));
  }
  if (dbg > 0.5 && dbg < 1.5) { return vec4<f32>(A.rgb * 0.6, C.a); }
  // high-pass of the light (Neon r3): minus hpC x the wide (1/8-res) mean, floored at hpKmin of itself
  if (fx.uBl.z > 0.0001) {
    let wb = tap_gWide(uv).rgb;
    A = vec4<f32>(max(A.rgb - fx.uBl.z * wb, A.rgb * fx.uBl.w), A.a);
  }
  let k = 1.0 - maInkMask(uv);
  if (dbg > 2.5 && dbg < 3.5) { return vec4<f32>(A.rgb * 4.0 * k, C.a); }
  if (dbg > 3.5) { return vec4<f32>(vec3<f32>(A.a * 0.8), C.a); }
  // extinction: geometry / sky, none on emissive pixels (the sun disc, crystals, the portal keep their light)
  let mc = max(C.r, max(C.g, C.b));
  let em = 1.0 - smoothstep(fx.uEm.x, fx.uEm.y, mc);
  let T = mix(1.0, A.a, k * mix(fx.uCap.y, fx.uCap.z, skyK) * em);
  let B = C.rgb * T;
  let S = A.rgb * (k * mix(1.0, fx.uCap.w, skyK))${ACC ? PORTAL_GLOW_ADD : ''}${SPILL ? PORTAL_SPILL_ADD : ''};
  // peak: the air never lifts a pixel past uCap.x (linear); a soft knee from 70 % of the room keeps the hue
  let room = max(fx.uCap.x - max(B.r, max(B.g, B.b)), 0.0);
  let sm = max(S.r, max(S.g, S.b));
  let kn = room * 0.7;
  var sc = 1.0;
  if (sm > kn && sm > 1e-5) { sc = (kn + (room - kn) * (1.0 - exp(-(sm - kn) / max(room - kn, 1e-4)))) / sm; }
  return vec4<f32>(max(B + S * sc, B * (1.0 - fx.uEm.w)), C.a);
}
`;

/** 1/8 res from the half-res blurred air: a 4x4 box (four bilinear taps), light only. */
const AIR_DOWN8 = /* wgsl */ `
fn effect(uv: vec2<f32>) -> vec4<f32> {
  let ts = texel_gIn();
  let a = tap_gIn(uv + vec2<f32>(-ts.x, -ts.y)) + tap_gIn(uv + vec2<f32>(ts.x, -ts.y))
    + tap_gIn(uv + vec2<f32>(-ts.x, ts.y)) + tap_gIn(uv + vec2<f32>(ts.x, ts.y));
  return vec4<f32>(a.rgb * 0.25, 1.0);
}
`;

/** The high-pass's wide mean: a 9-tap separable gaussian at 1/8 res (stride and sigma from AIR_LOOK, uHp). */
function airWide(dx: number, dy: number): string {
  return /* wgsl */ `
fn effect(uv: vec2<f32>) -> vec4<f32> {
  let ts = texel_gIn();
  let dir = vec2<f32>(${dx.toFixed(1)}, ${dy.toFixed(1)}) * ts;
  let k2 = 2.0 * max(fx.uHp.y * fx.uHp.y, 0.01);
  var acc = vec3<f32>(0.0);
  var ws = 0.0;
  for (var i = -4; i <= 4; i++) {
    let off = f32(i) * fx.uHp.x;
    let w = exp(-off * off / k2);
    acc += tap_gIn(uv + dir * off).rgb * w;
    ws += w;
  }
  return vec4<f32>(acc / ws, 1.0);
}
`;
}

export interface AirInkSource {
  activePresetId: number;
  /** the opening's dawn grade (0..1; the ink filter's getter) */
  readonly openingGradeAmount?: number;
}

export interface AirProducerHandles {
  air: ColorHandle;
  wide: ColorHandle;
  uniforms: UniformGroup;
  isMarchActive: () => boolean;
  isWideActive: () => boolean;
  onFrame: () => void;
}

export function airCommonWgsl(): string {
  return AIR_COMMON;
}

export function airPortalGlowWgsl(u = 'fx'): string {
  return ACC ? PORTAL_GLOW_FN.replace(/\bfx\./g, `${u}.`) : '';
}

export function airPortalSpillWgsl(u = 'fx'): string {
  return SPILL ? PORTAL_SPILL_FN.replace(/\bfx\./g, `${u}.`) : '';
}

export class MeadowAirEffect extends PostEffect {
  readonly uniforms_ = new UniformGroup({
    // (on, look time, strength x preset x ink fade, dev view)
    uAP: { value: new Float32Array(4), type: 'vec4<f32>' },
    // (steps, max distance m, step power, jitter frame offset)
    uAS: { value: new Float32Array(4), type: 'vec4<f32>' },
    // (toward the sun xyz, shadow slot)
    uSun: { value: new Float32Array(4), type: 'vec4<f32>' },
    // (sun colour linear x intensity x gain, cascade count)
    uSunC: { value: new Float32Array(4), type: 'vec4<f32>' },
    // (ambient colour linear x gain, 0)
    uAmb: { value: new Float32Array(4), type: 'vec4<f32>' },
    // (density / m, base y, scale height, extinction scale)
    uDen: { value: new Float32Array(4), type: 'vec4<f32>' },
    // (g1, g2, lobe 2 weight, lobe 1 peak cap)
    uPh: { value: new Float32Array(4), type: 'vec4<f32>' },
    // (noise contrast, frequency, wind x, wind z)
    uNz: { value: new Float32Array(4), type: 'vec4<f32>' },
    // (cloud offset x, z, scale, strength)
    uCl: { value: new Float32Array(4), type: 'vec4<f32>' },
    // (peak, extinction on geometry, extinction on sky, sky light gain)
    uCap: { value: new Float32Array(4), type: 'vec4<f32>' },
    // (below-rim taper low y, high y, min, 0)
    uTp: { value: new Float32Array(4), type: 'vec4<f32>' },
    // (near fade start m, end m, sky ramp start, end (fractions of maxDist))
    uNr: { value: new Float32Array(4), type: 'vec4<f32>' },
    // island envelope: (west from x, to x, north from z, to z), (east from x, to x, south from z, to z)
    uIsA: { value: new Float32Array(4), type: 'vec4<f32>' },
    uIsB: { value: new Float32Array(4), type: 'vec4<f32>' },
    // pockets: (centre xyz, core density), (radii xyz, free)
    uPkC: { value: new Float32Array(20), type: 'vec4<f32>', size: 5 },
    uPkR: { value: new Float32Array(20), type: 'vec4<f32>', size: 5 },
    // (emissive guard start, end (max channel), uniform share of the sun air, darkening floor)
    uEm: { value: new Float32Array(4), type: 'vec4<f32>' },
    // (blur stride, depth tolerance, high-pass strength, high-pass floor)
    uBl: { value: new Float32Array(4), type: 'vec4<f32>' },
    // (high-pass wide-mean tap stride, sigma (1/8-res texels), 0, 0)
    uHp: { value: new Float32Array(4), type: 'vec4<f32>' },
    // (dapple gain, frequency, cliff-oak weight, mist rise m/s)
    uDp: { value: new Float32Array(4), type: 'vec4<f32>' },
    // WIND: (gust front coordinate m, breeze sway factor, dapple sway m, mist gust surge), (wind dir x, z, mist push m, 0)
    uGw: { value: new Float32Array(4), type: 'vec4<f32>' },
    uGd: { value: new Float32Array(4), type: 'vec4<f32>' },
    uInk: { value: new Float32Array(4), type: 'vec4<f32>' },
    uInkO: { value: new Float32Array([0.5, 0.5, 0, 0]), type: 'vec4<f32>' },
    // step 2B portal glow, only with ?light10Accents=1: (centre xyz, opening bottom y), (k, sigma x, y, z), core and rim colour
    ...(ACC
      ? {
          uPg: { value: new Float32Array(4), type: 'vec4<f32>' },
          uPk: { value: new Float32Array(4), type: 'vec4<f32>' },
          uPcC: { value: new Float32Array(4), type: 'vec4<f32>' },
          uPcR: { value: new Float32Array(4), type: 'vec4<f32>' },
          // the opening mask: (portal plane z, half width, 0, glow kept on the view); uPg.w = opening bottom y;
          // uPr = (opening top y, glow kept at the opening edge, 0, 0)
          uPq: { value: new Float32Array(4), type: 'vec4<f32>' },
          uPr: { value: new Float32Array(4), type: 'vec4<f32>' },
        }
      : {}),
    // portal light, only while it is on (default; ?light10Portal=0 = off): (rim k, r0, lobe, reach), the opening (plane z, centre x, half width,
    // bottom y), (top y, inset, liftY, back), rim and pool colour, (pool k, source back, source rise, penumbra),
    // (rim length, rim cap, rim desat, pool desat), (pool fade-in from, to, streak, 0)
    ...(SPILL
      ? {
          uSpA: { value: new Float32Array(4), type: 'vec4<f32>' },
          uSpO: { value: new Float32Array(4), type: 'vec4<f32>' },
          uSpB: { value: new Float32Array(4), type: 'vec4<f32>' },
          uSpCn: { value: new Float32Array(4), type: 'vec4<f32>' },
          uSpCf: { value: new Float32Array(4), type: 'vec4<f32>' },
          uSpD: { value: new Float32Array(4), type: 'vec4<f32>' },
          uSpE: { value: new Float32Array(4), type: 'vec4<f32>' },
          uSpG: { value: new Float32Array(4), type: 'vec4<f32>' },
        }
      : {}),
  });

  private _frame = 0;
  private _sun: ReturnType<typeof findSun> = null;
  private _zoneGate: (() => boolean) | null = null;

  constructor(
    private readonly sunRoot: Container3D,
    private readonly ink: AirInkSource | null,
  ) {
    super();
  }

  /** Sets a per-frame zone gate checked directly in pass condition() callbacks (fixes frozen bookmark jumps). */
  setZoneGate(fn: (() => boolean) | null): void {
    this._zoneGate = fn;
  }

  private _isMarchActive(): boolean {
    if (this._zoneGate && !this._zoneGate()) return false;
    const preset = PRESET_SCALE[this.ink?.activePresetId ?? 1] ?? 1;
    const inkFade = INK_STATE.mix >= 1 ? 0 : 1;
    return (AIR_LOOK.k * preset * inkFade > 0.0001 || AIR_LOOK.dbg >= 0.5) && AIR_LOOK.dbg !== 2;
  }

  private _isWideActive(): boolean {
    return this._isMarchActive() && AIR_LOOK.hpC > 0.0001 && AIR_LOOK.dbg === 0;
  }

  private _sync(): void {
    const L = AIR_LOOK;
    const u = this.uniforms_.uniforms as Record<string, Float32Array>;
    const preset = PRESET_SCALE[this.ink?.activePresetId ?? 1] ?? 1;
    // a fully inked frame adds nothing (the per-pixel mask handles a wipe in the composite)
    const inkFade = INK_STATE.mix >= 1 ? 0 : 1;
    const zoneOn = this._zoneGate ? (this._zoneGate() ? 1 : 0) : 1;
    const t = getLookTime();
    this._frame = (this._frame + 1) % 1024;
    const uAP = u.uAP;
    uAP[0] = 1;
    uAP[1] = t;
    uAP[2] = L.k * preset * inkFade * zoneOn;
    uAP[3] = L.dbg;
    const uAS = u.uAS;
    uAS[0] = Math.max(1, Math.round(L.steps));
    uAS[1] = L.maxDist;
    uAS[2] = L.stepPow;
    uAS[3] = L.temporal ? this._frame : 0;
    const slot = sunShadowSlot(this._sun);
    const uSun = u.uSun;
    uSun[0] = SUN_DIR[0];
    uSun[1] = SUN_DIR[1];
    uSun[2] = SUN_DIR[2];
    uSun[3] = slot;
    // step 2B dawn air: the opening's dawn grade turns the air's sun light and ambient toward the dawn colours
    const dawn =
      L.dawnAir > 0 && DAWN_AIR.on
        ? Math.min(1, Math.max(0, (this.ink?.openingGradeAmount ?? 0) / DAWN_AIR.peak)) * Math.min(1, L.dawnAir)
        : 0;
    const sc0 = lin(LIGHTS.meadow.sunColor);
    const ds = lin(L.dawnSun);
    const si = LIGHTS.meadow.sunIntensity * L.sunGain;
    const cascades = this._sun && this._sun.visible ? (SLICE.shadow ? 2 : 1) : 0;
    const uSunC = u.uSunC;
    uSunC[0] = (sc0[0] + (ds[0] - sc0[0]) * dawn) * si;
    uSunC[1] = (sc0[1] + (ds[1] - sc0[1]) * dawn) * si;
    uSunC[2] = (sc0[2] + (ds[2] - sc0[2]) * dawn) * si;
    uSunC[3] = cascades;
    const ac0 = lin(L.ambColor);
    const da = lin(L.dawnAmb);
    if (u.uPg) {
      const uPg = u.uPg;
      uPg[0] = L.portalC[0]; uPg[1] = L.portalC[1]; uPg[2] = L.portalC[2]; uPg[3] = L.portalOpen[2];
      const uPq = u.uPq;
      uPq[0] = L.portalOpen[0]; uPq[1] = L.portalOpen[1]; uPq[2] = 0; uPq[3] = L.portalView;
      const uPr = u.uPr;
      uPr[0] = L.portalOpen[3]; uPr[1] = L.portalViewRim; uPr[2] = 0; uPr[3] = 0;
      const pkB = L.portalK * (1 + L.portalBreathe * Math.sin(t * L.portalBreathRate));
      const uPk = u.uPk;
      uPk[0] = pkB; uPk[1] = L.portalSigma[0]; uPk[2] = L.portalSigma[1]; uPk[3] = L.portalSigma[2];
      const pg = lin(L.portalGold);
      const pa = lin(L.portalAmethyst);
      const m = L.portalInnerMix;
      const uPcC = u.uPcC;
      uPcC[0] = pg[0] + (pa[0] - pg[0]) * m;
      uPcC[1] = pg[1] + (pa[1] - pg[1]) * m;
      uPcC[2] = pg[2] + (pa[2] - pg[2]) * m;
      uPcC[3] = 0;
      const uPcR = u.uPcR;
      uPcR[0] = pa[0]; uPcR[1] = pa[1]; uPcR[2] = pa[2]; uPcR[3] = 0;
    }
    if (u.uSpA) {
      const br = 1 + L.spillBreathe * Math.sin(t * L.spillBreathRate);
      const uSpA = u.uSpA;
      uSpA[0] = L.spillK * br; uSpA[1] = L.spillR0; uSpA[2] = L.spillLobe; uSpA[3] = L.spillReach;
      const uSpD = u.uSpD;
      uSpD[0] = L.spillPoolK * br; uSpD[1] = L.spillSrcBack; uSpD[2] = L.spillSrcRise; uSpD[3] = L.spillPen;
      const uSpE = u.uSpE;
      uSpE[0] = L.spillRimLen; uSpE[1] = L.spillRimCap; uSpE[2] = L.spillRimDesat; uSpE[3] = L.spillPoolDesat;
      const uSpG = u.uSpG;
      uSpG[0] = L.spillPoolIn0; uSpG[1] = L.spillPoolIn1; uSpG[2] = L.spillStreak; uSpG[3] = 0;
      const uSpO = u.uSpO;
      uSpO[0] = L.portalOpen[0]; uSpO[1] = L.portalC[0]; uSpO[2] = L.portalOpen[1]; uSpO[3] = L.portalOpen[2];
      const uSpB = u.uSpB;
      uSpB[0] = L.portalOpen[3]; uSpB[1] = L.spillInset; uSpB[2] = L.spillLiftY; uSpB[3] = L.spillBack;
      const sn = lin(L.spillRim);
      const sf = lin(L.spillPool);
      const uSpCn = u.uSpCn;
      uSpCn[0] = sn[0]; uSpCn[1] = sn[1]; uSpCn[2] = sn[2]; uSpCn[3] = 0;
      const uSpCf = u.uSpCf;
      uSpCf[0] = sf[0]; uSpCf[1] = sf[1]; uSpCf[2] = sf[2]; uSpCf[3] = 0;
    }
    const uAmb = u.uAmb;
    uAmb[0] = (ac0[0] + (da[0] - ac0[0]) * dawn) * L.ambGain;
    uAmb[1] = (ac0[1] + (da[1] - ac0[1]) * dawn) * L.ambGain;
    uAmb[2] = (ac0[2] + (da[2] - ac0[2]) * dawn) * L.ambGain;
    uAmb[3] = 0;
    const uDen = u.uDen;
    uDen[0] = L.dens; uDen[1] = L.baseY; uDen[2] = L.scaleH; uDen[3] = L.ext;
    const uPh = u.uPh;
    uPh[0] = L.g1; uPh[1] = L.g2; uPh[2] = L.w2; uPh[3] = L.phMax;
    // the 3D mist drifts with the shared meadow wind (WIND.dirX/Z)
    const uNz = u.uNz;
    uNz[0] = L.noise; uNz[1] = L.noiseFreq; uNz[2] = WIND.dirX * L.mistDrift; uNz[3] = WIND.dirZ * L.mistDrift;
    const uCl = u.uCl;
    uCl[0] = t * CLOUD_DRIFT.x; uCl[1] = t * CLOUD_DRIFT.z; uCl[2] = CLOUD_DRIFT.scale; uCl[3] = L.cloud;
    const uCap = u.uCap;
    uCap[0] = L.peak; uCap[1] = L.extGeoK; uCap[2] = L.extSkyK; uCap[3] = L.skyGain;
    const uTp = u.uTp;
    uTp[0] = L.taperLo; uTp[1] = L.taperHi; uTp[2] = L.taperMin; uTp[3] = 0;
    const uNr = u.uNr;
    uNr[0] = L.nearA; uNr[1] = L.nearB; uNr[2] = L.skyA; uNr[3] = L.skyB;
    const uIsA = u.uIsA;
    uIsA[0] = L.islWN[0]; uIsA[1] = L.islWN[1]; uIsA[2] = L.islWN[2]; uIsA[3] = L.islWN[3];
    const uIsB = u.uIsB;
    uIsB[0] = L.islES[0]; uIsB[1] = L.islES[1]; uIsB[2] = L.islES[2]; uIsB[3] = L.islES[3];
    const pc = u.uPkC;
    const pr = u.uPkR;
    pc.fill(0);
    pr.fill(0);
    const nPk = Math.min(5, L.pockets.length);
    for (let i = 0; i < nPk; i++) {
      const pk = L.pockets[i];
      const off = i * 4;
      pc[off] = pk.c[0]; pc[off + 1] = pk.c[1]; pc[off + 2] = pk.c[2]; pc[off + 3] = pk.add;
      pr[off] = pk.r[0]; pr[off + 1] = pk.r[1]; pr[off + 2] = pk.r[2]; pr[off + 3] = pk.free;
    }
    // light10FallClear: no waterfall pocket (CPU only, the shader is unchanged)
    if (L.fallClear > 0) pc[4 * 4 + 3] = 0;
    const uEm = u.uEm;
    uEm[0] = L.emA; uEm[1] = L.emB; uEm[2] = L.uniK; uEm[3] = L.darkMax;
    const uBl = u.uBl;
    uBl[0] = L.blurStride; uBl[1] = L.blurTol; uBl[2] = L.hpC; uBl[3] = L.hpKmin;
    const uHp = u.uHp;
    uHp[0] = L.hpStride; uHp[1] = L.hpSigma; uHp[2] = 0; uHp[3] = 0;
    // step 2A: the shared WIND (gust front + a slow breeze) sways the leaf gaps and pushes the mist
    const uDp = u.uDp;
    uDp[0] = L.dapple; uDp[1] = L.dappleFreq; uDp[2] = L.dappleCliff; uDp[3] = L.mistRise;
    const uGw = u.uGw;
    uGw[0] = WIND.gustCoord;
    uGw[1] = 0.25 * Math.sin(t * 0.83) + 0.15 * Math.sin(t * 1.91 + 1.3);
    uGw[2] = L.dappleSway;
    uGw[3] = L.mistGust;
    const uGd = u.uGd;
    uGd[0] = WIND.dirX; uGd[1] = WIND.dirZ; uGd[2] = L.mistPush; uGd[3] = 0;
    const uInk = u.uInk;
    uInk[0] = INK_STATE.mix; uInk[1] = INK_STATE.wipe; uInk[2] = INK_STATE.mode; uInk[3] = INK_STATE.selective;
    const uInkO = u.uInkO;
    uInkO[0] = INK_STATE.originU; uInkO[1] = INK_STATE.originV; uInkO[2] = 0; uInkO[3] = 0;
    this.uniforms_.update();
  }

  /** Builds half-res & 1/8-res producer passes for UberLightingEffect (with f16 air:march). */
  buildProducerPasses(graph: RenderGraph, io: EffectIO, zoneGate?: () => boolean): AirProducerHandles {
    if (zoneGate) this._zoneGate = zoneGate;
    this._sun = findSun(this.sunRoot);
    const res = io.renderer.resolution;
    const half = { resolution: 0.5 * res, format: 'rgba16float' as const };
    const march = graph.createColor({ ...half, label: 'airMarch' });
    const bx = graph.createColor({ ...half, label: 'airBlurX' });
    const by = graph.createColor({ ...half, label: 'airBlurY' });
    const common = { renderer: io.renderer, graph, uniforms: this.uniforms_, depth: graph.sceneDepth };
    const marchActive = (): boolean => this._isMarchActive();
    const wideActive = (): boolean => this._isWideActive();
    graph.addPass(new MultiPass({
      ...common, label: 'air:march', wgsl: AIR_COMMON + AIR_MARCH,
      reads: [],
      writes: march,
      condition: marchActive,
      f16: true,
    }));
    graph.addPass(new MultiPass({
      ...common, label: 'air:blurX', wgsl: AIR_COMMON + airBlur(1, 0),
      reads: [{ name: 'gIn', handle: march }],
      writes: bx,
      condition: marchActive,
    }));
    graph.addPass(new MultiPass({
      ...common, label: 'air:blurY', wgsl: AIR_COMMON + airBlur(0, 1),
      reads: [{ name: 'gIn', handle: bx }],
      writes: by,
      condition: marchActive,
    }));
    const eighthFmt = AIR_LOOK.uniK >= 1 ? floatRgbFormat(io.renderer) : ('rgba16float' as const);
    const eighth = { resolution: 0.125 * res, format: eighthFmt };
    const e8 = graph.createColor({ ...eighth, label: 'airWide8' });
    const e8x = graph.createColor({ ...eighth, label: 'airWide8X' });
    const e8y = graph.createColor({ ...eighth, label: 'airWide8Y' });
    graph.addPass(new MultiPass({
      ...common, label: 'air:down8', wgsl: AIR_COMMON + AIR_DOWN8,
      reads: [{ name: 'gIn', handle: by }],
      writes: e8,
      condition: wideActive,
    }));
    graph.addPass(new MultiPass({
      ...common, label: 'air:wideX', wgsl: AIR_COMMON + airWide(1, 0),
      reads: [{ name: 'gIn', handle: e8 }],
      writes: e8x,
      condition: wideActive,
    }));
    graph.addPass(new MultiPass({
      ...common, label: 'air:wideY', wgsl: AIR_COMMON + airWide(0, 1),
      reads: [{ name: 'gIn', handle: e8x }],
      writes: e8y,
      condition: wideActive,
    }));
    return {
      air: by,
      wide: e8y,
      uniforms: this.uniforms_,
      isMarchActive: marchActive,
      isWideActive: wideActive,
      onFrame: () => this._sync(),
    };
  }

  override build(graph: RenderGraph, io: EffectIO): void {
    this._sun = findSun(this.sunRoot);
    const res = io.renderer.resolution;
    const half = { resolution: 0.5 * res, format: 'rgba16float' as const };
    const march = graph.createColor({ ...half, label: 'airMarch' });
    const bx = graph.createColor({ ...half, label: 'airBlurX' });
    const by = graph.createColor({ ...half, label: 'airBlurY' });
    const common = { renderer: io.renderer, graph, uniforms: this.uniforms_, depth: graph.sceneDepth };
    const marchActive = (): boolean => this._isMarchActive();
    const wideActive = (): boolean => this._isWideActive();
    graph.addPass(new MultiPass({
      ...common, label: 'air:march', wgsl: AIR_COMMON + AIR_MARCH,
      reads: [],
      writes: march,
      condition: marchActive,
      f16: true,
    }));
    graph.addPass(new MultiPass({
      ...common, label: 'air:blurX', wgsl: AIR_COMMON + airBlur(1, 0),
      reads: [{ name: 'gIn', handle: march }],
      writes: bx,
      condition: marchActive,
    }));
    graph.addPass(new MultiPass({
      ...common, label: 'air:blurY', wgsl: AIR_COMMON + airBlur(0, 1),
      reads: [{ name: 'gIn', handle: bx }],
      writes: by,
      condition: marchActive,
    }));
    // the high-pass's wide mean (1/8 res)
    const eighthFmt = AIR_LOOK.uniK >= 1 ? floatRgbFormat(io.renderer) : ('rgba16float' as const);
    const eighth = { resolution: 0.125 * res, format: eighthFmt };
    const e8 = graph.createColor({ ...eighth, label: 'airWide8' });
    const e8x = graph.createColor({ ...eighth, label: 'airWide8X' });
    const e8y = graph.createColor({ ...eighth, label: 'airWide8Y' });
    graph.addPass(new MultiPass({
      ...common, label: 'air:down8', wgsl: AIR_COMMON + AIR_DOWN8,
      reads: [{ name: 'gIn', handle: by }],
      writes: e8,
      condition: wideActive,
    }));
    graph.addPass(new MultiPass({
      ...common, label: 'air:wideX', wgsl: AIR_COMMON + airWide(1, 0),
      reads: [{ name: 'gIn', handle: e8 }],
      writes: e8x,
      condition: wideActive,
    }));
    graph.addPass(new MultiPass({
      ...common, label: 'air:wideY', wgsl: AIR_COMMON + airWide(0, 1),
      reads: [{ name: 'gIn', handle: e8x }],
      writes: e8y,
      condition: wideActive,
    }));
    const hasNormal = graph.hasSceneOutput(normalOutput);
    const spillNormalWgsl = hasNormal
      ? /* wgsl */ `  let sn = pt_gNormal(uv);
  if (sn.w > 0.01) {
    N = normalize(maDirToWorld(normalize(sn.xyz / sn.w * 2.0 - 1.0)));
  } else {
    let ts = texel_gScene();
    let Pxp = maSpillP(uv + vec2<f32>(ts.x, 0.0), ro) - P;
    let Pxm = P - maSpillP(uv - vec2<f32>(ts.x, 0.0), ro);
    let Pyp = maSpillP(uv + vec2<f32>(0.0, ts.y), ro) - P;
    let Pym = P - maSpillP(uv - vec2<f32>(0.0, ts.y), ro);
    let ex = select(Pxm, Pxp, dot(Pxp, Pxp) < dot(Pxm, Pxm));
    let ey = select(Pym, Pyp, dot(Pyp, Pyp) < dot(Pym, Pym));
    N = normalize(cross(ex, ey));
  }`
      : /* wgsl */ `  let ts = texel_gScene();
  let Pxp = maSpillP(uv + vec2<f32>(ts.x, 0.0), ro) - P;
  let Pxm = P - maSpillP(uv - vec2<f32>(ts.x, 0.0), ro);
  let Pyp = maSpillP(uv + vec2<f32>(0.0, ts.y), ro) - P;
  let Pym = P - maSpillP(uv - vec2<f32>(0.0, ts.y), ro);
  let ex = select(Pxm, Pxp, dot(Pxp, Pxp) < dot(Pxm, Pxm));
  let ey = select(Pym, Pyp, dot(Pyp, Pyp) < dot(Pym, Pym));
  N = normalize(cross(ex, ey));`;
    const compReads = [
      { name: 'gScene', handle: io.input },
      { name: 'gAir', handle: by },
      { name: 'gWide', handle: e8y },
      ...(hasNormal ? [{ name: 'gNormal', handle: graph.getSceneOutput(normalOutput) }] : []),
    ];
    graph.addPass(new MultiPass({
      ...common, label: 'air:composite',
      wgsl: AIR_COMMON + AIR_COMPOSITE.replace('MA_SPILL_NORMAL', spillNormalWgsl),
      reads: compReads,
      writes: io.output,
      onPrepare: () => this._sync(),
    }));
  }
}
