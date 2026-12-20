import {
  FullscreenPass,
  PostEffect,
  type ColorHandle,
  type EffectFragment,
  type EffectIO,
  type PostEffectOptions,
  type RenderGraph,
} from '@pixi/3d';
import { UniformGroup, type WebGLRenderer, type WebGPURenderer } from 'pixi.js';
import { INK_FOLIAGE } from '../look/inkFoliage';
import { INK_LINE_KEY } from '../look/inkLineKey';
import { hexToRgba01, lerp } from '../engine/mathUtils';
import { publishInkState } from '../look/inkMask';
import { SLICE } from '../look/pbr/sliceFlag';
import { END_CARD, INK_AIR, POST } from '../look/palette';
import { type WhooshOptions, triggerPortalWhoosh, whooshDirection, whooshEnvelope, whooshProgress } from '../look/whoosh';
import { PERF14 } from '../look/perf14Flag';
import { MultiPass } from '../look/post/MultiPass';
import { TAA_STATE } from '../look/post/taaState';
import type { KeyedBloomEffect } from '../look/keyedBloom';

/**
 * (light-9, wave 9 item 2b; lead 14:09 / 16:36; `sliceInkFar`) The opening sketch's far pen: the far skyline silhouette
 * thresholds (ink picture and burst picture only; the colour-picture lines never read them) are 15 % lower at 180-320 m,
 * so the far ridges keep more pen lines in the trailer's opening drawing. Ink colour, width and the sky stay. Slice only.
 */
const INK_FAR9 = SLICE.on && SLICE.inkFar;
const INK_FAR9_WGSL = /* wgsl */ `    let skK9 = 1.0 - 0.15 * smoothstep(160.0, 200.0, dC) * (1.0 - smoothstep(320.0, 350.0, dC));
`;

export type FilterPresetId = 1 | 2 | 3 | 4;

/**
 * Finale warm-hue key (wave 4 M2, art bible section 9; asked for in docs/handoff/creatures.md section 8): the finale's
 * selective colour is a luminance key, so gold must burn bright (toward cream) to pass it. This second term lets warm,
 * saturated pixels keep their colour from a lower HDR luminance: `hue` is the (r - b) / r knee (gold ~0.7, ember ~0.8,
 * torch-lit stone ~0.45), `luma` the luminance knee (absolute HDR). It acts only while setSelectiveColor is on (the
 * finale ink beat and its release) and is scaled by it; `amount` 0 = the wave-3 luminance key alone. Dev switch:
 * `__sunlitLook.finaleWarm(amount, hueLo?, hueHi?, lumaLo?, lumaHi?)`.
 */
export const FINALE_WARM_KEY = { amount: 1, hue: [0.5, 0.72] as [number, number], luma: [0.35, 0.7] as [number, number] };
{
  const g = globalThis as unknown as { __sunlitLook?: Record<string, unknown> };
  g.__sunlitLook = {
    ...(g.__sunlitLook ?? {}),
    finaleWarm: (amount: number, hueLo?: number, hueHi?: number, lumaLo?: number, lumaHi?: number) => {
      FINALE_WARM_KEY.amount = amount;
      if (hueLo !== undefined) FINALE_WARM_KEY.hue[0] = hueLo;
      if (hueHi !== undefined) FINALE_WARM_KEY.hue[1] = hueHi;
      if (lumaLo !== undefined) FINALE_WARM_KEY.luma[0] = lumaLo;
      if (lumaHi !== undefined) FINALE_WARM_KEY.luma[1] = lumaHi;
    },
  };
}

export interface FilterPreset {
  id: FilterPresetId;
  name: string;
  /** 0 = colour picture, 1 = pen-and-ink picture. */
  inkMix: number;
  /** Depth contour strength (silhouettes + creases). */
  edgeStrength: number;
  /** How much the contours draw over the colour picture (ligne claire). */
  lineOnColor: number;
  /** Crease (inner fold) contour strength relative to silhouettes. */
  crease: number;
  /** Extra line weight: contour sample radius x (1 + lineWeight). 0 = fine pen (~1 px). */
  lineWeight: number;
  /** 0 = soft pen, 1 = crisp confident ligne-claire contours (lower thresholds, hard edges, longer reach). */
  lineCrisp: number;
  /** Angled hatching in deep shadows (ink picture only). */
  hatch: number;
  /** Hand-drawn line wobble in pixels. */
  wobble: number;
  /** Fine paper grain. */
  paperGrain: number;
  /** Paper texture multiplied into the colour picture. */
  colorPaper: number;
  saturationBoost: number;
  /** Split-tone: warm highlights, violet shadows. */
  warmth: number;
  /** Mild S-curve, 0..0.4. */
  contrast: number;
  /** Lifts shadows toward paper (clean ligne-claire shadows). */
  shadowLift: number;
  /** Soft film diffusion glow, 0..0.5. */
  diffusion: number;
  vignette: number;
  /** Letterbox bar height (fraction of screen height per bar). */
  letterbox: number;
}

const BASE: Omit<FilterPreset, 'id' | 'name'> = {
  inkMix: 0,
  edgeStrength: 0,
  lineOnColor: 0,
  crease: 0,
  lineWeight: 0,
  lineCrisp: 0,
  hatch: 0,
  wobble: 0,
  paperGrain: 0.012,
  colorPaper: 0,
  saturationBoost: 1.06,
  warmth: 0.45,
  contrast: 0.12,
  shadowLift: 0,
  diffusion: 0,
  vignette: 0.12,
  letterbox: 0,
};

export const FILTER_PRESETS: Record<FilterPresetId, FilterPreset> = {
  1: { ...BASE, id: 1, name: 'Painted Sunlit' },
  2: {
    ...BASE,
    id: 2,
    name: 'Ligne Claire',
    edgeStrength: 1,
    lineOnColor: 1,
    crease: 0.8,
    lineWeight: 0.75,
    lineCrisp: 1,
    paperGrain: 0.02,
    colorPaper: 0.55,
    saturationBoost: 1.02,
    warmth: 0.35,
    contrast: 0.04,
    shadowLift: 0.1,
    vignette: 0.06,
  },
  3: {
    ...BASE,
    id: 3,
    name: 'Ink Sketchbook',
    inkMix: 1,
    edgeStrength: 1,
    lineOnColor: 1,
    crease: 1,
    lineWeight: 0.3,
    lineCrisp: 0.7,
    hatch: 1,
    wobble: 0.8,
    paperGrain: 0.05,
    colorPaper: 0.6,
    saturationBoost: 1,
    warmth: 0.2,
    contrast: 0,
    vignette: 0.2,
  },
  4: {
    ...BASE,
    id: 4,
    name: 'Anime Cinema',
    edgeStrength: 0.45,
    lineOnColor: 0.4,
    crease: 0.3,
    lineWeight: 0.35,
    lineCrisp: 0,
    paperGrain: 0.022,
    saturationBoost: 1.14,
    warmth: 1.1,
    contrast: 0.26,
    diffusion: 0.32,
    vignette: 0.3,
    letterbox: 0.075,
  },
};

export interface InkFilterOptions extends PostEffectOptions {
  preset?: FilterPresetId;
}

/**
 * Ink burst hook (owner: ink-burst, src/fx/inkBurst; Neon's plan docs/inkburst/neon-plan.md). The burst controller
 * registers itself with `setInkBurst`; `build` then adds its mask pass before this effect's pass and reads the mask
 * as `color2`. `writeUniforms` fills uBurstA/uBurstB/uBurstOrigin every sync (zeros when idle).
 */
export interface InkBurstHook {
  readonly isActive: boolean;
  buildMaskPass(graph: RenderGraph, renderer: WebGLRenderer | WebGPURenderer): ColorHandle;
  writeUniforms(uBurstA: Float32Array, uBurstB: Float32Array, uBurstOrigin: Float32Array): void;
}

function buildInkWgsl(useMultiPass: boolean, hasBloom: boolean): string {
  const aliases = useMultiPass
    ? /* wgsl */ `
fn sampleColor(uv: vec2<f32>) -> vec4<f32> { return tap_gScene(uv); }
fn sampleColor2(uv: vec2<f32>) -> vec4<f32> { return tap_gMask(uv); }
fn sampleDepth(uv: vec2<f32>) -> f32 { return giDepthRaw(uv); }
fn linearDepth(d: f32) -> f32 { return giLinearDepth(d); }
fn viewPos(uv: vec2<f32>) -> vec3<f32> { return giViewPos(uv); }
`
    : /* wgsl */ `
alias f16_t = f32;
alias v2h = vec2<f32>;
alias v3h = vec3<f32>;
alias v4h = vec4<f32>;
`;

  const bloomFetch = hasBloom
    ? /* wgsl */ `
  let baseS = sampleColor(uvS).rgb;
  let bloomS = tap_gBloom(uvS).rgb;
  let bkB = max(baseS.b, 0.0001);
  let bloomKey = (1.0 - smoothstep(fx.uInkKey.y, fx.uInkKey.z, max(baseS.r, baseS.g) / bkB))
    * smoothstep(fx.uInkKeyB.z, fx.uInkKeyB.w, baseS.b);
  let bloomAdd = bloomS * (uBloom.uBloomCombine.x * (1.0 - bloomKey * uBloom.uBloomCombine.y));
  var hdrS = baseS + bloomAdd;
  if (fx.uH.x > 0.001) {
    let whLo = texel * 0.5;
    let whHi = vec2<f32>(1.0) - texel * 0.5;
    let whJ = hash21(floor(px) + vec2<f32>(3.1, 7.7)) * 0.33;
    hdrS = (baseS + sampleColor(clamp(uvS - whSmear * (0.33 + whJ - 0.165), whLo, whHi)).rgb
      + sampleColor(clamp(uvS - whSmear * (0.66 + whJ - 0.165), whLo, whHi)).rgb
      + sampleColor(clamp(uvS - whSmear * (0.85 + whJ * 0.45), whLo, whHi)).rgb) * 0.25 + bloomAdd;
  }
`
    : /* wgsl */ `
  var hdrS = sampleColor(uvS).rgb;
  if (fx.uH.x > 0.001) {
    let whLo = texel * 0.5;
    let whHi = vec2<f32>(1.0) - texel * 0.5;
    // taps dithered per pixel, so hard edges blur instead of printing 3 ghost copies
    let whJ = hash21(floor(px) + vec2<f32>(3.1, 7.7)) * 0.33;
    hdrS = (hdrS + sampleColor(clamp(uvS - whSmear * (0.33 + whJ - 0.165), whLo, whHi)).rgb
      + sampleColor(clamp(uvS - whSmear * (0.66 + whJ - 0.165), whLo, whHi)).rgb
      + sampleColor(clamp(uvS - whSmear * (0.85 + whJ * 0.45), whLo, whHi)).rgb) * 0.25;
  }
`;

  const diffusionBloom = hasBloom ? ' + bloomS * (uBloom.uBloomCombine.x * (1.0 - bloomKey * uBloom.uBloomCombine.y))' : '';

  return /* wgsl */ `${aliases}
fn hash21(p: vec2<f32>) -> f32 {
  var p3 = fract(vec3<f32>(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}

fn vnoise(p: vec2<f32>) -> f32 {
  let i = floor(p);
  let f = fract(p);
  let u = f * f * (3.0 - 2.0 * f);
  return mix(mix(hash21(i), hash21(i + vec2<f32>(1.0, 0.0)), u.x),
             mix(hash21(i + vec2<f32>(0.0, 1.0)), hash21(i + vec2<f32>(1.0, 1.0)), u.x), u.y);
}

fn lumaOf(c: vec3<f32>) -> f32 {
  return dot(c, vec3<f32>(0.2126, 0.7152, 0.0722));
}

fn lumaOfH(c: v3h) -> f16_t {
  return dot(c, v3h(0.2126, 0.7152, 0.0722));
}

// Hue-preserving filmic shoulder on the brightest channel (identity below the knee), then hot
// emissive cores burn toward white. Linear in, linear display-referred out.
fn tonemapHue(c: vec3<f32>) -> vec3<f32> {
  let peak = max(max(c.r, c.g), max(c.b, 0.000001));
  let knee = 0.8;
  let x = max(peak - knee, 0.0) / (1.0 - knee);
  let mapped = select(peak, knee + (1.0 - knee) * x / (1.0 + x), peak > knee);
  let o = c * (mapped / peak);
  let hot = clamp((peak - 1.3) / 5.0, 0.0, 1.0);
  return mix(o, vec3<f32>(mapped), sqrt(hot) * 0.72);
}

fn toDisplay(c: vec3<f32>) -> vec3<f32> {
  return pow(max(c, vec3<f32>(0.0)), vec3<f32>(1.0 / 2.2));
}

// ink burst helpers (ink-burst)
fn hash31(p: vec3<f32>) -> f32 {
  var p3 = fract(p * 0.1031);
  p3 += dot(p3, p3.zyx + 31.32);
  return fract((p3.x + p3.y) * p3.z);
}

// view space -> world (compilePassShader adds the camera bit to every FullscreenPass)
fn burstViewToWorld(p: vec3<f32>) -> vec3<f32> {
  let v = camera.uViewMatrix;
  let r = mat3x3<f32>(v[0].xyz, v[1].xyz, v[2].xyz);
  return transpose(r) * (p - v[3].xyz);
}

fn effect(uv: vec2<f32>) -> vec4<f32> {
  let texel = viewTexel();
  let px = uv / texel;
  let aspect = texel.y / texel.x;
  let time = fx.uA.w;
  let zone = fx.uE.x;
  let zoneH = f16_t(zone);

  // 0. Portal whoosh (wave 3, look/whoosh.ts): on a portal crossing a ripple runs through the screen edges for
  //    0.4 s, at full strength on the teleport frame so it hides the cut; the centre stays calm (comfort). Colour AND
  //    depth are read through the same displaced uv, so the ink lines stay on their colour. Uniform branch: free when idle.
  var uvS = uv;
  var whTint = 0.0;
  var whWash = 0.0;
  var whSmear = vec2<f32>(0.0);
  if (fx.uH.x > 0.001) {
    let whQ = (uv - vec2<f32>(0.5)) * 2.0; // screen-shaped ellipse: 1 on every edge, 1.41 in the corners
    let whR = length(whQ);
    let whN = whQ / max(whR, 0.0001);
    let whX = fx.uH.y;
    let whGrow = 1.0 - (1.0 - whX) * (1.0 - whX);
    // enter: the ring runs outward (the membrane slides past you); exit: inward
    // (lead, wave 3: only the outer ~15 % of the screen, light) the ring lives in the edge band whR 0.7..1.4
    let whFront = select(mix(1.6, 0.78, whGrow), mix(0.78, 1.6, whGrow), fx.uH.z > 0.0);
    let whD = whR - whFront;
    let whBand = exp(-whD * whD / 0.03);
    let whEdge = smoothstep(0.66, 0.94, whR);
    // broken into energy arcs along the ring, like the portal rim's filaments (noise on the ring direction, not on
    // the angle: atan2 would put a seam on the left edge)
    let whFil = smoothstep(0.28, 0.72, vnoise(whN * 2.6 + vec2<f32>(11.0 + whX * 1.5, 3.0))) * 0.75
      + 0.25 * vnoise(whN * 9.0 + vec2<f32>(5.0, whX * 6.0));
    let whAmp = fx.uH.x * whEdge * whBand * (0.35 + 0.65 * whFil);
    let whWave = sin(whD * 34.0);
    // about 7 px at 1080p at full strength, along the ring's normal; edge taps stay on screen
    let whPx = 7.0 / (1080.0 * texel.y);
    uvS = clamp(uv + whN * texel * (whAmp * whWave * whPx), texel * 0.5, vec2<f32>(1.0) - texel * 0.5);
    whTint = whAmp * smoothstep(0.25, 1.0, whWave) * (0.4 + 0.6 * whFil);
    whWash = fx.uH.x * smoothstep(0.85, 1.4, whR);
    // zoom smear toward the centre on the outer edges (the "whoosh"): up to ~13 px at 1080p, gone by 0.4 s
    whSmear = whN * texel * (fx.uH.x * whEdge * whEdge * 13.0 * whPx / 7.0);
  }

  // 1. Exposure + tone curve + display encode (plus fused keyed bloom when PERF14.uberPost is on)
${bloomFetch}  let hdr = max(hdrS * fx.uC.w, vec3<f32>(0.0));
  var col = v3h(toDisplay(tonemapHue(hdr)));

  // Optional film diffusion (Anime Cinema): lighten-blend a wide 4-tap blur
  if (fx.uE.y > 0.001) {
    let o = texel * 7.0;
    let s = sampleColor(uvS + vec2<f32>(o.x, o.y)).rgb + sampleColor(uvS + vec2<f32>(-o.x, o.y)).rgb
      + sampleColor(uvS + vec2<f32>(o.x, -o.y)).rgb + sampleColor(uvS - o).rgb;
    let soft = v3h(toDisplay(tonemapHue(max((s * 0.25${diffusionBloom}) * fx.uC.w, vec3<f32>(0.0)))));
    col = mix(col, max(col, soft), f16_t(fx.uE.y));
  }
  // Ink-picture crowns (wave 5 sweep, src/look/inkFoliage.ts)
  let luma0 = f32(lumaOfH(col));
  var folKey = 0.0;
  var folLuma = luma0;
  if (fx.uFol.x > 0.5 && fx.uF.z > 0.5) {
    let folG = max(hdr.g, 0.0001);
    folKey = (1.0 - smoothstep(fx.uFolKey.x, fx.uFolKey.y, hdr.r / folG))
      * (1.0 - smoothstep(0.03, 0.06, abs(hdr.b / folG - 0.5))) * step(0.000001, hdr.g);
    if (folKey > 0.0) {
      let folPaperLin = pow(fx.uPaperColor.rgb, vec3<f32>(2.2));
      let folPaperN = folPaperLin / max(lumaOf(folPaperLin), 0.001);
      folLuma = mix(luma0, lumaOf(toDisplay(tonemapHue(folPaperN * lumaOf(hdr)))), folKey);
    }
  }
  // Ink-picture line key (wave 6, src/look/inkLineKey.ts)
  var ilKey = 0.0;
  var ilCov = 0.0;
  if (fx.uInkKey.x > 0.5 && fx.uF.z > 0.5) {
    let ilB = max(hdr.b, 0.0001);
    ilKey = (1.0 - smoothstep(fx.uInkKey.y, fx.uInkKey.z, max(hdr.r, hdr.g) / ilB))
      * smoothstep(fx.uInkKeyB.z, fx.uInkKeyB.w, hdr.b);
    ilCov = clamp((hdr.b - fx.uInkKeyB.x) / max(fx.uInkKeyB.y - fx.uInkKeyB.x, 0.001), 0.0, 1.0);
  }

  // 2. Grade: saturation, split-tone warmth, gentle S-curve, optional shadow lift (f16 ALU)
  let luma0H = f16_t(luma0);
  var graded = max(mix(v3h(luma0H), col, f16_t(fx.uC.x)), v3h(0.0));
  let hiW = f16_t(smoothstep(0.3, 0.95, luma0));
  graded += f16_t(fx.uC.y) * (v3h(0.035, 0.012, -0.03) * hiW + v3h(-0.012, -0.004, 0.026) * (f16_t(1.0) - hiW));
  graded = clamp(graded, v3h(0.0), v3h(1.0));
  graded = mix(graded, graded * graded * (v3h(3.0) - f16_t(2.0) * graded), f16_t(fx.uD.x));
  graded += (v3h(1.0) - graded) * f16_t(fx.uE.z) * f16_t(1.0 - smoothstep(0.0, 0.55, luma0));

  // Paper (static, no boil): soft blotches + long fibres + fine grain
  let grain = f16_t(hash21(floor(px)) - 0.5);
  var paperTex = f16_t(1.0) + grain * f16_t(fx.uB.w);
  let basePaper = v3h(fx.uPaperColor.rgb);
  let baseInk = v3h(fx.uInkColor.rgb);
  var paper = basePaper;
  var colorPic = graded;
  if (fx.uE.w > 0.001 || fx.uF.z > 0.5) {
    let blotch = f16_t(vnoise(px * 0.011) * 0.6 + vnoise(px * 0.043 + vec2<f32>(11.0, 3.0)) * 0.4);
    let fibre = f16_t(vnoise(vec2<f32>(px.x * 0.018 + px.y * 0.006, px.y * 0.42)));
    paperTex = f16_t(1.0) + (blotch - f16_t(0.5)) * f16_t(0.075) + (fibre - f16_t(0.5)) * f16_t(0.03) + grain * f16_t(fx.uB.w);
    let paperAge = f16_t(1.0 - smoothstep(0.42, 0.9, length((uv - vec2<f32>(0.5)) * vec2<f32>(1.0, 0.8))) * 0.08);
    paper = clamp(basePaper * paperTex * mix(paperAge, f16_t(1.0), zoneH), v3h(0.0), v3h(1.0));
    colorPic = mix(graded, graded * (f16_t(0.94) + f16_t(0.06) * paperTex) * mix(v3h(1.0), basePaper * f16_t(1.04), f16_t(0.35) * (f16_t(1.0) - zoneH)), f16_t(fx.uE.w));
  }
  colorPic = clamp(colorPic + v3h(grain * f16_t(fx.uB.w) * f16_t(0.35)), v3h(0.0), v3h(1.0));
  var outCol = colorPic;

  // Wipe frontier (needed for both pictures; uniform guard skips all wipe noise when wipe is idle >= 1.2)
  var behind = 1.0;
  var fib = 0.0;
  var colorMask = 1.0;
  var wetEdge = 0.0;
  var rimBand = 0.0;
  if (fx.uA.y < 1.2) {
    var front = uv.x;
    if (fx.uA.z > 0.5) {
      let d = (uv - fx.uWipeOrigin.xy) * vec2<f32>(aspect, 1.0);
      let rl = length(d) / aspect;
      let ringDir = d / max(length(d), 0.00001);
      front = rl * 1.18
        + (vnoise(ringDir * 2.6 + vec2<f32>(4.0, 1.0)) - 0.5) * 0.09
        + (vnoise(ringDir * 9.0 + vec2<f32>(1.0, 7.0)) - 0.5) * 0.025;
      fib = vnoise(ringDir * 170.0 + vec2<f32>(rl * 2.0, 0.0)) * 0.65 + vnoise(ringDir * 380.0 + vec2<f32>(0.0, rl * 3.0)) * 0.35;
    } else {
      front = uv.x
        + (vnoise(vec2<f32>(uv.y * 2.2, 3.3)) - 0.5) * 0.08
        + (vnoise(vec2<f32>(uv.y * 8.0, 8.1)) - 0.5) * 0.022;
      fib = vnoise(vec2<f32>(uv.x * 1.6, uv.y * 210.0)) * 0.65 + vnoise(vec2<f32>(uv.x * 0.7 + 4.0, uv.y * 360.0)) * 0.35;
    }
    let p = fx.uA.y;
    behind = p - front;
    let wipeLive = smoothstep(0.02, 0.08, p) * (1.0 - smoothstep(1.12, 1.2, p));
    let reach = clamp(-behind / 0.055, 0.0, 1.0);
    let bThr = mix(0.3, 1.02, sqrt(reach));
    let bristle = smoothstep(bThr - 0.03, bThr + 0.03, fib) * step(behind, 0.0);
    let dCell = floor(px / 10.0);
    let dHash = hash21(dCell + vec2<f32>(17.0, 3.0));
    let dOff = (vec2<f32>(hash21(dCell + vec2<f32>(1.3, 0.0)), hash21(dCell + vec2<f32>(7.7, 2.0))) - 0.5) * 4.0;
    let dRad = 1.2 + 2.2 * hash21(dCell + vec2<f32>(4.1, 9.0));
    let dropK = step(0.985, dHash) * (1.0 - smoothstep(dRad - 0.8, dRad + 0.8, length(px - (dCell + 0.5) * 10.0 - dOff)))
      * (1.0 - smoothstep(0.012, 0.04, -behind)) * step(behind, 0.0) * wipeLive;
    colorMask = max(smoothstep(-0.0009, 0.0009, behind), max(bristle, dropK));
    wetEdge = (1.0 - smoothstep(0.0, 0.01, behind)) * step(0.0, behind) * wipeLive;
    rimBand = (1.0 - smoothstep(0.0, 0.0011, abs(behind))) * wipeLive;
  }
  let selWarm = fx.uJ.x * smoothstep(fx.uJ.y, fx.uJ.z, (hdr.r - hdr.b) / max(hdr.r, 0.0001))
    * smoothstep(fx.uK.x, fx.uK.y, lumaOf(hdr));
  let selK = fx.uG.y * max(smoothstep(fx.uG.z * 0.75, fx.uG.z * 1.3, lumaOf(hdr)), selWarm);
  let endWarm = smoothstep(0.35, 0.6, (hdr.r - hdr.b) / max(hdr.r, 0.0001));
  let endK = fx.uI.x * endWarm * smoothstep(0.45, 0.8, lumaOf(hdr));
  let effInk = clamp(max(fx.uA.x, 1.0 - colorMask), 0.0, 1.0) * (1.0 - max(selK, endK));
  let effInkH = f16_t(effInk);
  let lineCol = mix(v3h(0.165, 0.13, 0.094), v3h(0.035, 0.045, 0.12), zoneH);
  if (folKey > 0.0) {
    let folMat = f16_t(clamp(max(fx.uA.x, 1.0 - smoothstep(-0.004, 0.004, behind)), 0.0, 1.0));
    let folPaper = clamp(paper * (f16_t(folLuma) / max(lumaOfH(paper), f16_t(0.001))), v3h(0.0), v3h(1.0));
    colorPic = mix(colorPic, folPaper, f16_t(folKey) * folMat);
  }
  if (ilKey > 0.0) {
    colorPic = mix(colorPic, mix(paper, baseInk, f16_t(ilCov)), f16_t(ilKey));
  }

  // 3. Pen and ink (only when a preset, override or wipe needs it: uniform branch)
  if (fx.uF.z > 0.5) {
    let wob = (vec2<f32>(vnoise(px * 0.045 + vec2<f32>(floor(time * 8.0) * 7.1, 0.0)),
                         vnoise(px * 0.045 + vec2<f32>(0.0, 3.7 + floor(time * 8.0) * 5.3))) - 0.5) * fx.uD.z * 2.0;
    let uvj = uvS + texel * wob + fx.uTaaJit.xy;
    let dC = linearDepth(sampleDepth(uvj));
    let nearK = 1.0 - smoothstep(5.0, 55.0, dC);
    let farPen = smoothstep(25.0, 45.0, dC) * (1.0 - smoothstep(140.0, 200.0, dC)) * fx.uA.x;
    let r = max(mix(0.8, 1.55, nearK), 1.35 * farPen) * (1.0 + fx.uF.w);
    let o = texel * r;
    let dL = linearDepth(sampleDepth(uvj - vec2<f32>(o.x, 0.0)));
    let dR = linearDepth(sampleDepth(uvj + vec2<f32>(o.x, 0.0)));
    let dD = linearDepth(sampleDepth(uvj - vec2<f32>(0.0, o.y)));
    let dU = linearDepth(sampleDepth(uvj + vec2<f32>(0.0, o.y)));
    let inv = 1.0 / max(dC, 0.05);
    let hL = (dL - dC) * inv;
    let hR = (dR - dC) * inv;
    let hD = (dD - dC) * inv;
    let hU = (dU - dC) * inv;
    let silRaw0 = max(max(hL, hR), max(hD, hU));
    let gL = hL / (1.0 + hL);
    let gR = hR / (1.0 + hR);
    let gD = hD / (1.0 + hD);
    let gU = hU / (1.0 + hU);
    let planeH = smoothstep(0.5, 0.85, clamp(-min(gL, gR) / max(max(gL, gR), 0.0001), 0.0, 1.0));
    let planeV = smoothstep(0.5, 0.85, clamp(-min(gD, gU) / max(max(gD, gU), 0.0001), 0.0, 1.0));
    let silRaw = max(max(hL, hR) * (1.0 - planeH), max(hD, hU) * (1.0 - planeV));
    let thin = max(min(hL, hR), min(hD, hU));
    let nearThin = 1.0 - smoothstep(3.0, 14.0, dC);
    let thinK = 1.0 - smoothstep(0.02, 0.1, thin) * mix(1.0, 0.6, nearThin);
    let crisp = fx.uG.x;
    let nearCrisp = crisp * (1.0 - smoothstep(10.0, 30.0, dC));
    let sil = smoothstep(mix(0.04, 0.012, nearCrisp), mix(0.14, 0.035, nearCrisp), silRaw) * thinK;
    let strong = smoothstep(0.6, 2.0, silRaw) * thinK;
    let iC = inv;
    let iL = 1.0 / max(dL, 0.05);
    let iR = 1.0 / max(dR, 0.05);
    let iD = 1.0 / max(dD, 0.05);
    let iU = 1.0 / max(dU, 0.05);
    let lap = (abs(iL + iR - 2.0 * iC) + abs(iU + iD - 2.0 * iC)) / iC;
    let gradRel = (abs(iL - iR) + abs(iU - iD)) * 0.5 / iC;
    let crease = smoothstep(mix(0.016, 0.009, nearCrisp), mix(0.04, 0.02, nearCrisp), lap)
      * (1.0 - smoothstep(0.04, 0.1, silRaw0)) * (1.0 - smoothstep(0.01, 0.03, gradRel));
    let distFade = 1.0 - smoothstep(18.0, 75.0, dC);
    let farSil = smoothstep(0.15, 0.5, silRaw) * thinK * (1.0 - smoothstep(40.0, 160.0, dC)) * crisp;
    let notSky = 1.0 - step(300.0, dC);
    let ow = texel * 3.5;
    let wL = (linearDepth(sampleDepth(uvj - vec2<f32>(ow.x, 0.0))) - dC) * inv;
    let wR = (linearDepth(sampleDepth(uvj + vec2<f32>(ow.x, 0.0))) - dC) * inv;
    let wD = (linearDepth(sampleDepth(uvj - vec2<f32>(0.0, ow.y))) - dC) * inv;
    let wU = (linearDepth(sampleDepth(uvj + vec2<f32>(0.0, ow.y))) - dC) * inv;
    let wideThin = max(min(wL, wR), min(wD, wU));
    let bladeK = 1.0 - smoothstep(0.015, 0.06, wideThin) * (1.0 - smoothstep(30.0, 45.0, dC));
    let folK = smoothstep(0.08, 0.2, (hdr.g - max(hdr.r, hdr.b)) / max(hdr.g, 0.001));
    let creaseColK = 1.0 - 0.9 * folK;
    let silLine = sil * max(max(distFade, strong * 0.9), farSil) * notSky * bladeK;
    let skFar = smoothstep(180.0, 300.0, dC);
${INK_FAR9 ? INK_FAR9_WGSL : ''}    let skyline = smoothstep(mix(0.22, 0.09, skFar)${INK_FAR9 ? ' * skK9' : ''}, mix(0.4, 0.18, skFar)${INK_FAR9 ? ' * skK9' : ''}, silRaw) * smoothstep(60.0, 140.0, dC) * thinK;
    let skyW = mix(0.8, 0.5, smoothstep(160.0, 320.0, dC));
    let creaseLine = crease * distFade * 0.85 * notSky;
    let line0 = clamp(max(silLine, creaseLine * fx.uF.y * creaseColK), 0.0, 1.0);
    let line = mix(line0, smoothstep(0.12, 0.45, line0), crisp) * fx.uB.x;
    let farObj = smoothstep(0.2, 0.6, silRaw) * thinK * bladeK * notSky * farPen;
    let folSil = mix(1.0, smoothstep(fx.uFol.y, fx.uFol.z, silRaw * dC), folKey);
    let folCrease = 1.0 - folKey * (1.0 - fx.uFolKey.z);
    let ink0 = clamp(max(max(silLine, sil * 0.85 * farObj) * folSil, creaseLine * max(fx.uF.y, 0.8) * folCrease), 0.0, 1.0);
    let inkLine = max(mix(ink0, smoothstep(0.12, 0.45, ink0), crisp), skyline * skyW);

    // Hatching (coords in f32, stroke weights & composite in f16)
    let hp = px + vec2<f32>((vnoise(px * 0.02) - 0.5) * 4.0, 0.0);
    let sp = 5.5;
    let h1 = abs(fract((hp.x + hp.y) / sp) - 0.5) * sp;
    let h2 = abs(fract((hp.x - hp.y) / (sp * 1.15)) - 0.5) * sp * 1.15;
    let gap1 = smoothstep(0.3, 0.42, vnoise(vec2<f32>((hp.x - hp.y) * 0.04, floor((hp.x + hp.y) / sp) * 0.73)));
    let gap2 = smoothstep(0.3, 0.42, vnoise(vec2<f32>((hp.x + hp.y) * 0.04, floor((hp.x - hp.y) / (sp * 1.15)) * 0.91)));
    let l1 = f16_t((1.0 - smoothstep(0.45, 1.15, h1)) * gap1);
    let l2 = f16_t((1.0 - smoothstep(0.45, 1.15, h2)) * gap2);
    let deep1 = f16_t(mix(smoothstep(0.3, 0.13, folLuma), smoothstep(0.66, 0.9, folLuma), zone));
    let deep2 = f16_t(mix(smoothstep(0.17, 0.05, folLuma), smoothstep(0.86, 0.98, folLuma), zone));
    let hatch = max(l1 * deep1, l2 * deep2) * f16_t(max(fx.uD.y, 0.85) * notSky * (0.35 + 0.65 * distFade));
    let spot = f16_t(smoothstep(0.09, 0.035, folLuma) * (1.0 - zone) * notSky);
    let inkAmt = clamp(max(f16_t(inkLine) + (hatch * f16_t(0.6) + spot * f16_t(0.9)) * f16_t(1.0 - ilKey), f16_t(ilKey * ilCov)), f16_t(0.0), f16_t(1.0));
    let inkPic = mix(paper, baseInk, inkAmt);

    let lineAir = f16_t(smoothstep(fx.uLineAir.y, fx.uLineAir.z, dC) * fx.uLineAir.x * (1.0 - zone) * (1.0 - fx.uI.x));
    let lineColAir = mix(lineCol, colorPic * f16_t(fx.uLineAir.w), lineAir);
    colorPic = mix(colorPic, lineColAir, f16_t(line * fx.uF.x * mix(0.92, 1.0, crisp)));
    outCol = mix(colorPic, inkPic, effInkH);
    if (fx.uFol.w > 0.5) {
      outCol = mix(outCol, v3h(1.0, 0.0, 0.0), f16_t(folKey * 0.7));
    }
    if (fx.uInkKey.w > 0.5) {
      outCol = mix(outCol, v3h(1.0, 0.85, 0.0), f16_t(ilKey * (0.35 + 0.5 * ilCov)));
    }

    // Ink burst
    if (fx.uBurstA.x > 0.001) {
      let bm = sampleColor2(uvS);
      var surfM = 0.0;
      var surfWarm = 0.0;
      if (fx.uBurstB.x > 0.001 && dC < fxh.uFxClip.y * 0.999) {
        let wp = burstViewToWorld(viewPos(uvS + fx.uTaaJit.xy));
        let dO = length(wp - fx.uBurstOrigin.xyz);
        let bz = (dO - fx.uBurstA.y) / max(fx.uBurstA.z, 0.05);
        let band = exp(-bz * bz);
        if (band > 0.05) {
          let q = wp * 7.5;
          let ci = floor(q);
          let cf = fract(q) - 0.5;
          let ch = hash31(ci);
          let j = (vec3<f32>(hash31(ci + 13.1), hash31(ci + 29.7), hash31(ci + 47.3)) - 0.5) * 0.55;
          let rad = mix(0.14, 0.34, ch) * band;
          let on = step(1.0 - 0.48 * band * fx.uBurstB.x, hash31(ci + 71.9));
          let tailF = select(1.0, step(0.45, hash31(ci + vec3<f32>(floor(fx.uBurstA.w * 15.0)))), fx.uBurstA.w > 0.65);
          surfM = (1.0 - smoothstep(rad - 0.08, rad + 0.04, length(cf - j))) * on * tailF * smoothstep(0.15, 0.4, band) * fx.uBurstB.x;
          surfWarm = exp(-dO * dO / 18.0);
        }
      }
      let rawM = clamp(max(bm.r, surfM), 0.0, 1.0);
      let ecSup = 1.0 - fx.uI.x * 0.85;
      let ro = texel * clamp(1.50 / (1080.0 * texel.y), 1.0, 2.5);
      let mMin = min(
        min(sampleColor2(uvS - vec2<f32>(ro.x, 0.0)).r, sampleColor2(uvS + vec2<f32>(ro.x, 0.0)).r),
        min(sampleColor2(uvS - vec2<f32>(0.0, ro.y)).r, sampleColor2(uvS + vec2<f32>(0.0, ro.y)).r),
      );
      let inMask = smoothstep(0.28, 0.54, rawM);
      let eroMask = smoothstep(0.28, 0.54, min(rawM, mMin));
      let leakK = f16_t(inMask * fx.uBurstA.x * ecSup);
      let lateK = smoothstep(0.48, 1.08, fx.uBurstA.w);
      let rimW = mix(fx.uBurstB.y, min(1.0, fx.uBurstB.y * 1.55), lateK);
      let leakRim = f16_t(inMask * (1.0 - eroMask) * rimW * fx.uBurstA.x * ecSup);

      let bCrisp = 0.7 * (1.0 - smoothstep(10.0, 30.0, dC));
      let bSil = smoothstep(mix(0.04, 0.012, bCrisp), mix(0.14, 0.035, bCrisp), silRaw) * thinK * max(distFade, strong * 0.9) * notSky * bladeK * folSil;
      let bCre = smoothstep(mix(0.016, 0.009, bCrisp), mix(0.04, 0.02, bCrisp), lap)
        * (1.0 - smoothstep(0.04, 0.1, silRaw0)) * (1.0 - smoothstep(0.01, 0.03, gradRel)) * distFade * 0.9 * notSky * folCrease;
      let bInk0 = clamp(max(max(ink0, bSil), bCre), 0.0, 1.0);
      let bLine = f16_t(max(max(inkLine, smoothstep(0.08, 0.30, bInk0)), skyline * skyW));
      let bSigil = f16_t(smoothstep(0.25, 0.50, (min(hdr.g, hdr.b) - hdr.r) / max(max(hdr.g, hdr.b), 0.0001))
        * smoothstep(0.40, 0.85, lumaOf(hdr)) * notSky * zone);
      let bPaper = mix(paper, clamp(v3h(fx.uBurstPaper.rgb) * paperTex, v3h(0.0), v3h(1.0)), zoneH);
      let bInkCol = mix(baseInk, v3h(fx.uBurstInk.rgb), zoneH);
      let bH1 = f16_t(mix(smoothstep(0.30, 0.13, folLuma), 0.06 + 0.94 * smoothstep(0.45, 0.82, luma0), zone));
      let bH2 = f16_t(mix(smoothstep(0.17, 0.05, folLuma), smoothstep(0.72, 0.95, luma0), zone));
      let bHatch = max(l1 * bH1, l2 * bH2) * f16_t(0.80 * notSky * (0.35 + 0.65 * distFade));
      var bPic = mix(bPaper, bInkCol, clamp(max(bLine + bHatch * f16_t(0.45) + spot * f16_t(0.85 * (1.0 - zone)), bSigil), f16_t(0.0), f16_t(1.0)));
      bPic = mix(bPic, bPic * v3h(1.05, 0.97, 0.85), f16_t(0.6) * zoneH);
      let bWarmG = f16_t(clamp(max(bm.g, surfWarm * surfM), 0.0, 1.0) * zone);
      bPic = v3h(1.0) - (v3h(1.0) - bPic) * (v3h(1.0) - v3h(fx.uEndGlow.rgb) * (f16_t(0.22) * bWarmG * bWarmG + f16_t(0.08) * bWarmG));
      let bKey = f16_t(smoothstep(0.40, 0.65, (hdr.r - hdr.b) / max(hdr.r, 0.0001))
        * smoothstep(0.38, 0.58, hdr.g / max(hdr.r, 0.0001))
        * smoothstep(0.45, 0.82, lumaOf(hdr)) * 0.92 * zone);
      bPic = mix(bPic, colorPic, bKey);

      let rimCol = mix(baseInk, v3h(fx.uBurstInk.rgb), zoneH);
      outCol = mix(outCol, bPic, leakK);
      outCol = mix(outCol, rimCol, leakRim);
      if (fx.uBurstB.z > 0.5) { outCol = v3h(f16_t(rawM), leakRim, f16_t(bm.g)); }
    }
  }

  // Brush frontier: darker wet paint edge and a crisp, slightly broken pen rim
  outCol = mix(outCol, outCol * v3h(0.8, 0.77, 0.83), f16_t(wetEdge * (1.0 - effInk) * 0.85));
  outCol = mix(outCol, lineCol, f16_t(rimBand * (0.35 + 0.4 * step(0.35, fib))));

  // 4. Editorial halftone screen-tone
  if (fx.uB.y > 0.004) {
    let rp = vec2<f32>(px.x + px.y, px.x - px.y) * (0.70710678 / 7.0);
    let cell = fract(rp) - vec2<f32>(0.5);
    let tone = clamp(fx.uB.y * (0.12 + 0.88 * smoothstep(0.92, 0.18, f32(lumaOfH(outCol)))), 0.0, 1.0);
    let rad = sqrt(tone) * 0.64;
    let dotK = f16_t((1.0 - smoothstep(rad - 0.08, rad + 0.08, length(cell))) * step(0.015, tone));
    outCol = mix(outCol, mix(v3h(0.91, 0.27, 0.12), lineCol, f16_t(0.3)), dotK * f16_t(0.85));
  }

  // 5. Comic speed lines
  if (fx.uB.z > 0.004) {
    let c = (uv - vec2<f32>(0.5)) * vec2<f32>(aspect, 1.0);
    let rr = length(c) / aspect;
    let a = (atan2(c.y, c.x) / 6.2831853 + 0.5) * 110.0;
    let bin = floor(a);
    let boil = floor(time * 12.0);
    let rnd = hash21(vec2<f32>(bin, boil));
    let rnd2 = hash21(vec2<f32>(bin * 1.7 + 3.0, boil));
    let w = mix(0.08, 0.34, rnd2) * smoothstep(0.2, 0.7, rr);
    let wedge = 1.0 - smoothstep(w * 0.6, w, abs(fract(a) - 0.5));
    let start = mix(0.26, 0.46, rnd);
    let on = step(0.38, rnd);
    let taper = smoothstep(start, start + 0.12, rr);
    let streak = f16_t(wedge * taper * on);
    let speedCol = mix(lineCol, baseInk, zoneH);
    outCol = mix(outCol, speedCol, streak * f16_t(clamp(fx.uB.z, 0.0, 1.0) * 0.85));
  }

  // Portal whoosh tint
  if (fx.uH.x > 0.001) {
    let whEnter = f16_t(step(0.0, fx.uH.z));
    let whHot = f16_t(smoothstep(0.4, 0.8, whTint));
    let whCrestIn = mix(v3h(0.93, 0.86, 1.0), v3h(0.235, 0.91, 0.753), whHot);
    let whCrestOut = mix(v3h(1.0, 0.788, 0.29), v3h(1.0, 0.945, 0.812), whHot);
    let whMem = mix(v3h(0.949, 0.741, 0.239), v3h(0.722, 0.42, 1.0), whEnter);
    let whCrest = mix(whCrestOut, whCrestIn, whEnter);
    let whMemK = f16_t(clamp(whWash * 0.16, 0.0, 0.5));
    let whCrestK = f16_t(clamp(whTint * 0.4, 0.0, 0.5));
    outCol = mix(mix(outCol, whMem, whMemK), whCrest, whCrestK);
  }

  // Warm end card grade
  if (fx.uI.x > 0.001) {
    let endI = f16_t(fx.uI.x);
    outCol = mix(outCol, outCol * v3h(1.05, 0.97, 0.85), endI * f16_t(0.6));
    let ecD = length((uv - vec2<f32>(0.5, 0.42)) * vec2<f32>(aspect, 1.0)) / aspect;
    let ecG = f16_t((1.0 - smoothstep(0.0, 0.55, ecD)) * fx.uI.x);
    outCol = v3h(1.0) - (v3h(1.0) - outCol) * (v3h(1.0) - v3h(fx.uEndGlow.rgb) * (f16_t(0.3) * ecG * ecG + f16_t(0.1) * ecG));
  }

  // Dawn grade
  if (fx.uI.y > 0.001) {
    let dwK = f16_t(fx.uI.y * (1.0 - effInk));
    let dwL = f32(lumaOfH(outCol));
    var dwCol = outCol;
    let dwFar = f16_t(smoothstep(90.0, 220.0, linearDepth(sampleDepth(uv + fx.uTaaJit.xy))));
    let dwHi = f16_t(smoothstep(0.25, 0.8, dwL));
    let nearT = mix(v3h(0.9, 0.93, 1.06), v3h(1.08, 1.0, 0.86), dwHi);
    let topK = f16_t(0.7 * (1.0 - smoothstep(0.08, 0.45, uv.y)));
    let farT = mix(v3h(1.0), v3h(0.95, 0.92, 1.03), topK) * mix(v3h(0.94, 0.94, 1.04), v3h(1.0), dwHi);
    dwCol = outCol * mix(nearT * f16_t(0.97), farT, dwFar);
    let dwBand = exp(-pow((uv.y - 0.4) / 0.22, 2.0));
    let outF = vec3<f32>(outCol);
    let dwNeutral = (1.0 - smoothstep(0.1, 0.3, outF.b - outF.r)) * (1.0 - smoothstep(0.05, 0.2, outF.g - max(outF.r, outF.b)));
    let dwGlow = f16_t(clamp(f32(dwFar) * smoothstep(0.4, 0.85, dwL) * dwNeutral * (0.55 + 0.45 * dwBand), 0.0, 1.0));
    dwCol *= mix(v3h(1.0), v3h(1.04, 0.86, 0.74), dwGlow);
    outCol = mix(outCol, clamp(dwCol, v3h(0.0), v3h(1.0)), dwK);
  }

  // 6. Vignette + letterbox + opening black fade
  let distC = length((uv - vec2<f32>(0.5)) * vec2<f32>(1.0, 0.85));
  outCol *= f16_t(1.0 - smoothstep(0.38, 0.85, distC) * fx.uC.z);
  let lb = f16_t(step(uv.y, fx.uD.w) + step(1.0 - fx.uD.w, uv.y));
  outCol = mix(outCol, v3h(0.055, 0.065, 0.13), clamp(lb, f16_t(0.0), f16_t(1.0)));
  if (fx.uI.z > 0.001) {
    outCol *= f16_t(1.0 - clamp(fx.uI.z, 0.0, 1.0));
  }

  return vec4<f32>(vec3<f32>(clamp(outCol, v3h(0.0), v3h(1.0))), 1.0);
}
`;
}

/**
 * The last pass of the view (owner: look-dev). One full-screen WGSL pass that does:
 *  1. exposure + hue-preserving filmic shoulder + display encode (the view uses toneMapping 'custom',
 *     so this pass receives LINEAR HDR light and is the only tone curve);
 *  2. colour grade (saturation, split-tone warmth, S-curve, optional film diffusion);
 *  3. pen-and-ink: distance-weighted depth silhouettes + inverse-depth crease contours with
 *     thin-feature (grass) rejection, angled hatching only in deep shadows, textured parchment;
 *  4. live ink <-> colour wipe with a dry-brush frontier and pooled ink rim (horizontal or radial);
 *  5. editorial halftone stipple, boiling comic speed lines, vignette, letterbox.
 * Presets blend through uniforms only (no recompiles). Depth is only read when ink is needed.
 */
export class InkFilterEffect extends PostEffect {
  protected override readonly uniforms = new UniformGroup({
    // (inkMix, wipeProgress, wipeMode [0 horiz, 1 radial], time)
    uA: { value: new Float32Array([0, 1.25, 0, 0]), type: 'vec4<f32>' },
    // (edgeStrength, ditherAmount, speedLines, paperGrain)
    uB: { value: new Float32Array([0, 0, 0, 0.012]), type: 'vec4<f32>' },
    // (saturation, warmth, vignette, exposure)
    uC: { value: new Float32Array([1.06, 0.45, 0.12, 1]), type: 'vec4<f32>' },
    // (contrast, hatch, wobble, letterbox)
    uD: { value: new Float32Array([0.12, 0, 0, 0]), type: 'vec4<f32>' },
    // (zone 0 meadow..1 dungeon, diffusion, shadowLift, colorPaper)
    uE: { value: new Float32Array([0, 0, 0, 0]), type: 'vec4<f32>' },
    // (lineOnColor, crease, needInk flag, lineWeight)
    uF: { value: new Float32Array([0, 0, 0, 0]), type: 'vec4<f32>' },
    // (lineCrisp, selective colour amount, selective threshold (HDR luminance), unused)
    uG: { value: new Float32Array([0, 0, 0, 0]), type: 'vec4<f32>' },
    // portal whoosh (wave 3, look/whoosh.ts): (envelope 0..1.5, progress 0..1, direction +1 out / -1 in, unused)
    uH: { value: new Float32Array([0, 1, 1, 0]), type: 'vec4<f32>' },
    // warm end card (wave 3): (amount 0..1, dawn opening grade amount 0..1 (wave 5), black fade 0..1, unused)
    // uI: end card, dawn amount, black fade, unused
    uI: { value: new Float32Array([0, 0, 0, 0]), type: 'vec4<f32>' },
    // far colour-line air (wave 5 G5, INK_AIR): amount, ramp near m, ramp far m, line shade (x the picture under it)
    uLineAir: {
      value: new Float32Array([INK_AIR.colorLines, INK_AIR.near, INK_AIR.far, INK_AIR.colorDark]),
      type: 'vec4<f32>',
    },
    // finale warm-hue key (wave 4 M2, FINALE_WARM_KEY): (amount, hue knee lo, hue knee hi, 0); uK = (luma lo, luma hi, 0, 0)
    uJ: { value: new Float32Array([0, 0.5, 0.72, 0]), type: 'vec4<f32>' },
    uK: { value: new Float32Array([0.35, 0.7, 0, 0]), type: 'vec4<f32>' },
    // end-card light pool colour (display, END_CARD.glow)
    uEndGlow: { value: new Float32Array(hexToRgba01(END_CARD.glow)), type: 'vec4<f32>' },
    // (originU, originV, unused, unused)
    uWipeOrigin: { value: new Float32Array([0.5, 0.5, 0, 0]), type: 'vec4<f32>' },
    // Display-space paper colour (#F6EFD8 meadow cream -> #141A3A dungeon indigo)
    uPaperColor: { value: new Float32Array(hexToRgba01(0xf6efd8)), type: 'vec4<f32>' },
    // Display-space ink colour (#2A2118 meadow espresso -> #CFF6FF dungeon cyan-white)
    uInkColor: { value: new Float32Array(hexToRgba01(0x2a2118)), type: 'vec4<f32>' },
    // ink burst (ink-burst, docs/inkburst/neon-plan.md): (envelope 0..1, shell radius m, shell half-width m, age s)
    uBurstA: { value: new Float32Array([0, 0, 0.35, 0]), type: 'vec4<f32>' },
    // (surface-contact weight 0..1, rim weight 0..1, debug mask 0|1, 0)
    uBurstB: { value: new Float32Array([0, 0, 0, 0]), type: 'vec4<f32>' },
    // burst origin (world xyz, 0)
    uBurstOrigin: { value: new Float32Array([0, 0, 0, 0]), type: 'vec4<f32>' },
    // burst palette: the end card's warm sepia (display, END_CARD paper / ink)
    uBurstPaper: { value: new Float32Array(hexToRgba01(END_CARD.paper)), type: 'vec4<f32>' },
    uBurstInk: { value: new Float32Array(hexToRgba01(END_CARD.ink)), type: 'vec4<f32>' },
    // ink-picture crowns (wave 5 sweep, INK_FOLIAGE in src/look/inkFoliage.ts): (on, step lo m, step hi m, debug)
    uFol: { value: new Float32Array([0, 0.6, 1.6, 0]), type: 'vec4<f32>' },
    // (key: red / green from which a pixel is no key pixel, lo .. hi; crease keep 0..1; unused)
    uFolKey: { value: new Float32Array([0.004, 0.012, 0, 0]), type: 'vec4<f32>' },
    // ink-picture line key (wave 6, INK_LINE_KEY in src/look/inkLineKey.ts): (on, gate lo, gate hi, debug);
    // uInkKeyB = (paper blue, full-ink blue, floor lo, floor hi)
    uInkKey: { value: new Float32Array([0, 0.004, 0.012, 0]), type: 'vec4<f32>' },
    uInkKeyB: { value: new Float32Array([0.35, 0.85, 0.08, 0.15]), type: 'vec4<f32>' },
    // TAA jitter UV offset for depth contour alignment with unjittered color (xy = jitterUv)
    uTaaJit: { value: new Float32Array(4), type: 'vec4<f32>' },
  });

  protected override readonly fragment: EffectFragment = {
    gpu: buildInkWgsl(false, false),
    // WebGPU-only demo: GL path just encodes (toneMapping 'custom' leaves the scene linear).
    gl: /* glsl */ `
vec4 effect(vec2 uv) {
  vec4 c = sampleColor(uv);
  return vec4(pow(clamp(c.rgb, 0.0, 1.0), vec3(1.0 / 2.2)), 1.0);
}
`,
  };

  activePresetId: FilterPresetId = 1;
  private targetPreset: FilterPreset = FILTER_PRESETS[1];
  private currentPresetState: FilterPreset = { ...FILTER_PRESETS[1] };

  // Dynamic overrides (wipes, speed-lines, dither, zone palette)
  private wipeProgress = 1.25;
  private wipeTarget = 1.25;
  private wipeMode: 0 | 1 = 0;
  private speedLines = 0;
  private speedLinesTarget = 0;
  private ditherAmount = 0;
  private ditherTarget = 0;
  private inkMixOverride: number | null = null;
  private selective = 0;
  private selectiveTarget = 0;
  private selectiveThreshold = 2.0;
  /** per-call finale warm-key amount (setSelectiveColor opts.warm); null = FINALE_WARM_KEY.amount */
  private selectiveWarm: number | null = null;
  private endCard = 0;
  private endCardTarget = 0;
  // zone palette (applyZoneAtmosphere writes it every frame) and the end-card palette it blends toward
  private readonly basePaper = new Float32Array(hexToRgba01(0xf6efd8));
  private readonly baseInk = new Float32Array(hexToRgba01(0x2a2118));
  private readonly endPaper = new Float32Array(hexToRgba01(END_CARD.paper));
  private readonly endInk = new Float32Array(hexToRgba01(END_CARD.ink));
  private endZone: number = END_CARD.zone;
  private time = 0;
  private zone = 0;

  constructor(options: InkFilterOptions = {}) {
    super({ stage: 'afterToneMapping', ...options });
    this.setPreset(options.preset ?? 1, true);
  }

  /** Ink burst hook (ink-burst); null = no burst. Set before the graph is built (main.ts does it after createPostStack). */
  private inkBurst: InkBurstHook | null = null;
  private fusedBloom: KeyedBloomEffect | null = null;

  setInkBurst(hook: InkBurstHook | null): void {
    this.inkBurst = hook;
  }

  setFusedBloom(bloom: KeyedBloomEffect | null): void {
    this.fusedBloom = bloom;
  }

  private _syncTaaJit(): void {
    const tj = this.uniforms.uniforms.uTaaJit as Float32Array;
    const jx = TAA_STATE.active ? TAA_STATE.jitterUv[0] : 0;
    const jy = TAA_STATE.active ? TAA_STATE.jitterUv[1] : 0;
    if (tj[0] !== jx || tj[1] !== jy) {
      tj[0] = jx;
      tj[1] = jy;
      this.uniforms.update();
    }
  }

  /**
   * When PERF14.uberPost is on, uses MultiPass (f16 color/paper/hatching + optional fused bloom + TAA depth jitter).
   * Otherwise uses FullscreenPass (plus ink burst mask as color2).
   */
  override build(graph: RenderGraph, io: EffectIO): void {
    const fused = PERF14.uberPost && this.fusedBloom ? this.fusedBloom.getFusedFor(io.input) : null;
    if (PERF14.uberPost) {
      const sceneInput = fused ? fused.sceneInput : io.input;
      const mask = this.inkBurst ? this.inkBurst.buildMaskPass(graph, io.renderer) : sceneInput;
      const reads = [
        { name: 'gScene', handle: sceneInput },
        { name: 'gMask', handle: mask },
        ...(fused ? [{ name: 'gBloom', handle: fused.up0 }] : []),
      ];
      graph.addPass(
        new MultiPass({
          renderer: io.renderer,
          graph,
          label: 'InkFilterEffect',
          wgsl: buildInkWgsl(true, Boolean(fused)),
          reads,
          depth: graph.sceneDepth,
          uniforms: this.uniforms,
          ...(fused ? { uniformGroups: { uBloom: this.fusedBloom!.getCombineUniforms() } } : {}),
          writes: io.output,
          f16: true,
          onPrepare: () => this._syncTaaJit(),
        }),
      );
      return;
    }
    const mask = this.inkBurst ? this.inkBurst.buildMaskPass(graph, io.renderer) : io.input;
    graph.addPass(
      new FullscreenPass({
        renderer: io.renderer,
        label: 'InkFilterEffect',
        fragment: this.fragment,
        uniforms: this.uniforms,
        reads: { color: io.input, color2: mask, depth: graph.sceneDepth },
        writes: io.output,
      }),
    );
  }

  setPreset(id: FilterPresetId, instant = false): void {
    this.activePresetId = id;
    this.targetPreset = FILTER_PRESETS[id];
    if (instant) {
      this.currentPresetState = { ...this.targetPreset };
      if (this.inkMixOverride !== null) this.currentPresetState.inkMix = this.inkMixOverride;
      this.syncUniforms();
    }
  }

  /** Debug / capture convenience: same as triggerPortalWhoosh() (look/whoosh.ts), reachable as __sunlit.inkFilter.whoosh(). */
  whoosh(opts: WhooshOptions = {}): void {
    triggerPortalWhoosh(opts);
  }

  setInkMixOverride(value: number | null): void {
    this.inkMixOverride = value;
  }

  setWipe(progress: number, mode: 0 | 1 = 0, originU = 0.5, originV = 0.5, instant = false): void {
    this.wipeTarget = progress;
    this.wipeMode = mode;
    const o = this.uniforms.uniforms.uWipeOrigin as Float32Array;
    o[0] = originU;
    o[1] = originV;
    if (instant) {
      this.wipeProgress = progress;
      this.syncUniforms();
    }
  }

  pulseSpeedLines(amount: number): void {
    this.speedLines = Math.max(this.speedLines, amount);
  }

  setSpeedLinesTarget(amount: number): void {
    this.speedLinesTarget = amount;
  }

  clearSpeedLines(): void {
    this.speedLines = 0;
    this.speedLinesTarget = 0;
    this.syncUniforms();
  }

  setDitherTarget(amount: number): void {
    this.ditherTarget = amount;
  }

  /**
   * Scoped selective colour (wave 2 M4, art bible section 9): in the ink picture, pixels whose HDR luminance (before
   * the tone curve, after bloom) is above `threshold` (default 2.0) keep their colour, with a soft knee (0.75x ->
   * 1.3x). amount 0 = off (default), 1 = full; eased (k 9) unless `instant`. Only the finale ink beat and the
   * trailer end card may switch it on, and they must switch it off again: crystals, the circle, the portal rim
   * and the sun are above 2.0 too, so never leave it on globally.
   * `warm` (wave 4 M2): the warm-hue key amount for this call (0..1; FINALE_WARM_KEY.amount when left out). It lets
   * warm, saturated gold keep its colour from a lower luminance; ramp it (e.g. with the beat's crest curve) to bring
   * the gold in gradually. Every call without `warm` goes back to the default.
   */
  setSelectiveColor(amount: number, opts: { threshold?: number; instant?: boolean; warm?: number } = {}): void {
    this.selectiveTarget = Math.min(1, Math.max(0, amount));
    this.selectiveWarm = opts.warm === undefined ? null : Math.min(1, Math.max(0, opts.warm));
    if (opts.threshold !== undefined) this.selectiveThreshold = Math.max(0.05, opts.threshold);
    if (opts.instant) {
      this.selective = this.selectiveTarget;
      this.syncUniforms();
    }
  }

  /**
   * Warm trailer end card (wave 3): 0 = off, 1 = full. Warm palette and grade blended inside the filter (the zone
   * palette that applyZoneAtmosphere writes every frame is the base), plus its own warm-only selective colour so the
   * relic stays in colour. Eased (~0.8 s) unless `instant`. TrailerDirector calls setEndCard(1) at the end card and
   * setEndCard(0, { instant: true }) when the trailer stops.
   */
  setEndCard(amount: number, opts: { instant?: boolean } = {}): void {
    this.endCardTarget = Math.min(1, Math.max(0, amount));
    if (opts.instant) {
      this.endCard = this.endCardTarget;
      this.syncUniforms();
    }
  }

  /**
   * Dawn grade for the trailer opening (wave 5): 0 = off (bit-identical), 1 = full. NOT eased: the caller sets the
   * amount every frame (TrailerDirector: 1 at the start, eased to 0 before the F1 hand-off, 0 in `stop()`).
   * A filter grade only (colour script); the sun, the shadows and the probes do not move.
   */
  setOpeningGrade(amount: number): void {
    const a = Math.min(1, Math.max(0, amount));
    (this.uniforms.uniforms.uI as Float32Array)[1] = a < 0.001 ? 0 : a;
    this.uniforms.update();
  }

  /** Trailer opening fade from black: 1 = full black, 0 = normal scene (bit-identical when 0). */
  setBlackFade(amount: number): void {
    const a = Math.min(1, Math.max(0, amount));
    (this.uniforms.uniforms.uI as Float32Array)[2] = a < 0.001 ? 0 : a;
    this.uniforms.update();
  }

  /** Far colour-line air (wave 5 G5; defaults from INK_AIR): amount (0 = off), ramp near / far (m), line shade. Dev
   * A/B and tuning; the hull part is in inkOutlinePass.ts (compile-time). */
  setLineAir(amount: number, opts: { near?: number; far?: number; shade?: number } = {}): void {
    const a = this.uniforms.uniforms.uLineAir as Float32Array;
    a[0] = Math.max(0, amount);
    if (opts.near !== undefined) a[1] = opts.near;
    if (opts.far !== undefined) a[2] = opts.far;
    if (opts.shade !== undefined) a[3] = opts.shade;
    this.uniforms.update();
  }

  /** Current dawn grade amount (0..1). */
  get openingGradeAmount(): number {
    return (this.uniforms.uniforms.uI as Float32Array)[1];
  }

  /** A/B helper: the end-card paper / ink (display hex) and hatching zone (default END_CARD in look/palette.ts). */
  setEndCardPalette(paperHex: number, inkHex: number, zone: number): void {
    this.endPaper.set(hexToRgba01(paperHex));
    this.endInk.set(hexToRgba01(inkHex));
    this.endZone = Math.min(1, Math.max(0, zone));
    this.syncUniforms();
  }

  /** Current eased end-card amount (0..1). */
  get endCardAmount(): number {
    return this.endCard;
  }

  /**
   * Paper / ink colours (display hex). `zone` (0 meadow .. 1 dungeon) switches hatching to the
   * negative (light-ink) mode and the colour-line tint; optional for old callers.
   */
  setPalette(paperHex: number, inkHex: number, zone?: number): void {
    this.basePaper.set(hexToRgba01(paperHex));
    this.baseInk.set(hexToRgba01(inkHex));
    if (zone !== undefined) this.zone = Math.min(1, Math.max(0, zone));
    this.syncPalette();
    this.uniforms.update();
  }

  /** Paper, ink and zone uniforms: the zone palette, blended toward the warm end card by its eased amount. */
  private syncPalette(): void {
    const u = this.uniforms.uniforms;
    const pArr = u.uPaperColor as Float32Array;
    const iArr = u.uInkColor as Float32Array;
    const e = this.endCard;
    for (let i = 0; i < 4; i++) {
      pArr[i] = lerp(this.basePaper[i], this.endPaper[i], e);
      iArr[i] = lerp(this.baseInk[i], this.endInk[i], e);
    }
    (u.uE as Float32Array)[0] = lerp(this.zone, this.endZone, e);
    (u.uI as Float32Array)[0] = e < 0.001 ? 0 : e;
  }

  update(dt: number): void {
    this.time += dt;
    const k = 1 - Math.exp(-9 * dt);
    const t = this.targetPreset;
    const c = this.currentPresetState;

    c.inkMix = lerp(c.inkMix, this.inkMixOverride ?? t.inkMix, k);
    for (const key of [
      'edgeStrength', 'lineOnColor', 'crease', 'lineWeight', 'lineCrisp', 'hatch', 'wobble', 'paperGrain', 'colorPaper', 'saturationBoost',
      'warmth', 'contrast', 'shadowLift', 'diffusion', 'vignette', 'letterbox',
    ] as const) {
      c[key] = lerp(c[key], t[key], k);
    }

    this.wipeProgress = lerp(this.wipeProgress, this.wipeTarget, 1 - Math.exp(-5.5 * dt));
    this.speedLines = lerp(this.speedLines, this.speedLinesTarget, 1 - Math.exp(-7 * dt));
    this.ditherAmount = lerp(this.ditherAmount, this.ditherTarget, 1 - Math.exp(-8 * dt));
    this.selective = lerp(this.selective, this.selectiveTarget, k);
    this.endCard = lerp(this.endCard, this.endCardTarget, 1 - Math.exp(-5 * dt));

    this.syncUniforms();
  }

  private syncUniforms(): void {
    const u = this.uniforms.uniforms;
    const a = u.uA as Float32Array;
    const b = u.uB as Float32Array;
    const c = u.uC as Float32Array;
    const d = u.uD as Float32Array;
    const e = u.uE as Float32Array;
    const f = u.uF as Float32Array;
    const s = this.currentPresetState;

    a[0] = s.inkMix;
    a[1] = this.wipeProgress;
    a[2] = this.wipeMode;
    a[3] = this.time;

    b[0] = s.edgeStrength;
    b[1] = this.ditherAmount;
    b[2] = this.speedLines;
    b[3] = s.paperGrain;

    c[0] = s.saturationBoost;
    c[1] = s.warmth;
    c[2] = s.vignette;
    c[3] = POST.exposure;

    d[0] = s.contrast;
    d[1] = s.hatch;
    d[2] = s.wobble;
    d[3] = s.letterbox;

    e[1] = s.diffusion;
    e[2] = s.shadowLift;
    e[3] = s.colorPaper;

    f[0] = s.lineOnColor;
    f[1] = s.crease;
    f[3] = s.lineWeight;
    this.syncPalette();
    const h = u.uH as Float32Array;
    h[0] = whooshEnvelope();
    h[1] = whooshProgress();
    h[2] = whooshDirection();
    const g = u.uG as Float32Array;
    g[0] = s.lineCrisp;
    g[1] = this.selective < 0.001 ? 0 : this.selective;
    g[2] = this.selectiveThreshold;
    const wj = u.uJ as Float32Array;
    wj[0] = this.selectiveWarm ?? FINALE_WARM_KEY.amount;
    wj[1] = FINALE_WARM_KEY.hue[0];
    wj[2] = Math.max(FINALE_WARM_KEY.hue[1], FINALE_WARM_KEY.hue[0] + 0.001);
    const wk = u.uK as Float32Array;
    wk[0] = FINALE_WARM_KEY.luma[0];
    wk[1] = Math.max(FINALE_WARM_KEY.luma[1], FINALE_WARM_KEY.luma[0] + 0.001);
    // Ink-picture crowns (INK_FOLIAGE; dev __sunlitLook.inkFoliage)
    const fo = u.uFol as Float32Array;
    fo[0] = INK_FOLIAGE.on ? 1 : 0;
    fo[1] = INK_FOLIAGE.stepLo;
    fo[2] = Math.max(INK_FOLIAGE.stepHi, INK_FOLIAGE.stepLo + 0.01);
    fo[3] = INK_FOLIAGE.debug ? 1 : 0;
    const fk = u.uFolKey as Float32Array;
    fk[0] = INK_FOLIAGE.keyLo;
    fk[1] = Math.max(INK_FOLIAGE.keyHi, INK_FOLIAGE.keyLo + 0.001);
    fk[2] = INK_FOLIAGE.crease;
    // Ink-picture line key (INK_LINE_KEY; dev __sunlitLook.inkLineKey)
    const ik = u.uInkKey as Float32Array;
    ik[0] = INK_LINE_KEY.on ? 1 : 0;
    ik[1] = INK_LINE_KEY.gateLo;
    ik[2] = Math.max(INK_LINE_KEY.gateHi, INK_LINE_KEY.gateLo + 0.001);
    ik[3] = INK_LINE_KEY.debug ? 1 : 0;
    const ikb = u.uInkKeyB as Float32Array;
    ikb[0] = INK_LINE_KEY.paper;
    ikb[1] = Math.max(INK_LINE_KEY.full, INK_LINE_KEY.paper + 0.01);
    ikb[2] = INK_LINE_KEY.floorLo;
    ikb[3] = Math.max(INK_LINE_KEY.floorHi, INK_LINE_KEY.floorLo + 0.001);
    // Ink burst (ink-burst): the hook writes envelope, radius, age, weights and origin; zeros without a hook.
    const bA = u.uBurstA as Float32Array;
    const bB = u.uBurstB as Float32Array;
    if (this.inkBurst) this.inkBurst.writeUniforms(bA, bB, u.uBurstOrigin as Float32Array);
    else {
      bA[0] = 0;
      bB[0] = 0;
      bB[1] = 0;
      bB[2] = 0;
    }
    // Depth + ink work only runs when something can show it (a playing ink burst too).
    f[2] = s.inkMix > 0.002 || s.edgeStrength * s.lineOnColor > 0.002 || this.wipeProgress < 1.19 || bA[0] > 0.001 ? 1 : 0;
    const tj = u.uTaaJit as Float32Array;
    tj[0] = TAA_STATE.active ? TAA_STATE.jitterUv[0] : 0;
    tj[1] = TAA_STATE.active ? TAA_STATE.jitterUv[1] : 0;
    // Materials with inkMaskBit (grass, leaf cards) follow the same ink picture and wipe frontier.
    const wo = u.uWipeOrigin as Float32Array;
    // INK_STATE.selective: the strongest selective-colour key (finale luminance + warm keys share g[1]; end card uI.x)
    publishInkState(s.inkMix, this.wipeProgress, this.wipeMode, wo[0], wo[1], Math.max(g[1], (u.uI as Float32Array)[0]));

    this.uniforms.update();
  }
}
