import type { ShaderBit } from '@pixi/3d';
import type { ToonMaterial } from '@pixi/3d/extras';
import { inkLineKeyBit } from '../inkLineKey';
import { inkMaskBit, registerInkMaskMaterial } from '../inkMask';
import { registerLookTicker } from '../lookClock';
import { SUN_DIR, linScaled } from '../palette';
import { magicCoreBit } from './core';
import { MAGIC_HEX } from './magicPalette';
import { registerMagicKind } from './registry';

/**
 * 2A, the celestial cartouche windows of the meadow portal arch (owner: magic-6; geometry: architecture-6,
 * `tools/blender/landmarks/portal_arch.py` mesh `arch_windows`). Seam: docs/board/magic.md "2A".
 *
 * Each window is ONE opaque planar quad at the floor of a 3 cm pocket inside a real bronze frame. Behind it the bit draws
 * a virtual box cavity (all analytic, no extra pass):
 *  - a gold sigil plate floating 8 cm deep (sun with rays on the keystone; moons, stars and a ringed planet on the
 *    others; mirrored pairs mirror), its edge inset line, lit or shaded by the meadow sun through the frame opening;
 *  - a night-sky back 18 cm deep: lapis, a faint inner glow, warm stars (round, >= ~2 px; they fade to their mean
 *    when they get small, so nothing glitters);
 *  - the 4 side walls (dark warm stone) with the sun patch that enters through the frame front, the sigil's shadow;
 *  - kindling on the look clock: a wave rises from the pier windows to the keystone, the keystone sun holds, then all
 *    fade. Kindled: the sigil turns pale cream-gold under the bloom knee, the night sky lifts a step toward lighter
 *    lapis, the stars brighten, a warm band runs along the window edge, a warm spill on the cavity. Scripted waves
 *    play during both trailers' portal approach (the trailers reset the look clock); then a 14 s free-play cycle;
 *  - the ink picture (inkMaskAt > 0.5): look-dev's line key. The sigil outline, the cavity's back edges and its depth
 *    corners as lines; everything else paper. The real frame and pocket edges are the filter's own depth lines.
 * Lighting: the interior is written as ALBEDO in the material slot, so celToonBit lights it like the stone face
 * (meadow sun, bands, clouds, far haze, GI); the sun patch and the shadows are relative factors on top.
 *
 * Geometry inputs (per vertex): uv0 = cavity-local metres, (0, 0) at the opening centre, +u right / +v up as seen from
 * the front (any in-plane angle; the frame comes from the per-pixel cotangent frame of world position and uv0, so a
 * mirrored layout still works); aColor1 = (half width m, half height m, kindle order 0..1, kind: 0 pier | 0.5 voussoir
 * | 1 keystone); the normal = the stone's front normal.
 */

const CARTOUCHE_HEADER = /* wgsl */ `
// Sigil SDFs (metres, negative inside) around the sigil centre; s = sigil radius.
fn mgcSunSdf(q: vec2<f32>, s: f32) -> f32 {
  let disc = length(q) - 0.3 * s;
  let rl = mgSpire(mgFold(q, 8.0, 0.0), 0.12 * s, 0.4 * s, 1.0 * s);
  let rs = mgSpire(mgFold(q, 8.0, 0.39269908), 0.085 * s, 0.4 * s, 0.7 * s);
  return min(disc, min(rl, rs));
}
// Crescent (opens to +x; the caller mirrors).
fn mgcMoonSdf(q: vec2<f32>, s: f32) -> f32 {
  let d1 = length(q) - 0.62 * s;
  let d2 = length(q - vec2<f32>(0.34 * s, 0.12 * s)) - 0.54 * s;
  return max(d1, -d2);
}
fn mgcStar4Sdf(q: vec2<f32>, s: f32) -> f32 {
  return min(mgSpire(mgFold(q, 4.0, 0.0), 0.3 * s, -0.1 * s, 0.95 * s), length(q) - 0.16 * s);
}
fn mgcStar8Sdf(q: vec2<f32>, s: f32) -> f32 {
  return min(mgcStar4Sdf(q, s), mgcStar4Sdf(mgRot(q, 0.78539816), 0.6 * s));
}
// Ringed planet; the back half of the ring passes behind the body.
fn mgcPlanetSdf(q: vec2<f32>, s: f32) -> f32 {
  let body = length(q) - 0.38 * s;
  let r = mgRot(q, 0.42);
  let ring = abs(length(vec2<f32>(r.x, r.y * 3.2)) - 0.82 * s) - 0.07 * s;
  let ringVis = select(ring, max(ring, -(length(q) - 0.47 * s)), r.y > 0.0);
  return min(body, ringVis);
}
// The sigil of a cavity: keystone sun; pier windows moon (outer) and 4-point star (inner); voussoirs cycle planet /
// moon / 8-point star by their kindle order (architecture's orders step by 0.15: 0.1, 0.25 .. 0.85).
fn mgcSigil(q: vec2<f32>, s: f32, kind: f32, order: f32, outer: f32) -> f32 {
  let lvl = u32(floor(order / 0.15 + 0.5)) % 3u;
  let vs = select(select(mgcMoonSdf(q, s), mgcPlanetSdf(q, s), lvl == 1u), mgcStar8Sdf(q, s), lvl == 0u);
  let ps = select(mgcStar4Sdf(q, s), mgcMoonSdf(q, s), outer > 0.5);
  return select(select(vs, ps, kind < 0.25), mgcSunSdf(q, s), kind > 0.75);
}
fn mgcHash(p: vec2<i32>, seed: u32) -> f32 {
  var h = u32(p.x) * 374761393u + u32(p.y) * 668265263u + seed * 2246822519u;
  h = (h ^ (h >> 13u)) * 1274126177u;
  h = h ^ (h >> 16u);
  return f32(h & 0xffffffu) / 16777215.0;
}
`;

const COLOUR_FIELDS = ['mgcWall', 'mgcSky', 'mgcSkyDeep', 'mgcSkyGlow', 'mgcGold', 'mgcGoldDeep', 'mgcStar', 'mgcFire', 'mgcCream', 'mgcSkyLift'] as const;

const bindings: Record<string, 'vec4<f32>'> = {
  mgcAnchor: 'vec4<f32>', // (a world point on the arch's centre line, lip: pocket + frame depth in front of the quad m)
  mgcRight: 'vec4<f32>', // (the arch's right axis, world; shade level of the interior out of the sun)
  mgcSun: 'vec4<f32>', // (direction TO the sun, world; sigil shadow strength)
  mgcDepth: 'vec4<f32>', // (sigil depth m, back depth m, sigil radius / min half size, kindle spill gain)
  mgcKindle: 'vec4<f32>', // (wave front 0..1, fade 0..1, sigil emission, keystone emission)
  mgcGlow: 'vec4<f32>', // (sigil rest glow, sigil bevel width m, pier split m, -): the gold reads at rest, under the bloom knee
  mgcStars: 'vec4<f32>', // (cell m, probability, radius m, emission)
  mgcInk: 'vec4<f32>', // ink picture: (line half width px, coverage scale, depth-line weight, -)
  mgcRim: 'vec4<f32>', // kindled: (warm rim band width m, rim emission, window corner chamfer m, star lift)
};
for (const c of COLOUR_FIELDS) bindings[c] = 'vec4<f32>';

export const cartoucheBit: ShaderBit = {
  name: 'sunlitMagicCartouche',
  requires: [magicCoreBit, inkLineKeyBit],
  attributes: { aColor1: 'float32x4' },
  interStage: { mgcCart: 'vec4<f32>' },
  bindings: { material: bindings },
  gpu: {
    header: CARTOUCHE_HEADER,
    vertex: { end: /* wgsl */ `output.mgcCart = input.aColor1;` },
    fragment: {
      material: /* wgsl */ `
  let mgcC = input.mgcCart;
  let mgcUv = input.vUV;
  let mgcHw = max(mgcC.xy, vec2<f32>(0.02));
  // per-pixel cotangent frame from world position and uv metres (exact on a planar quad)
  let mgcPx = dpdx(input.vPosition);
  let mgcPy = dpdy(input.vPosition);
  let mgcUx = dpdx(mgcUv);
  let mgcUy = dpdy(mgcUv);
  let mgcDet = mgcUx.x * mgcUy.y - mgcUy.x * mgcUx.y;
  let mgcDs = select(-1.0, 1.0, mgcDet >= 0.0);
  let mgcN = normalize(input.vNormal);
  let mgcT0 = (mgcPx * mgcUy.y - mgcPy * mgcUx.y) * mgcDs;
  let mgcB0 = (mgcPy * mgcUx.x - mgcPx * mgcUy.x) * mgcDs;
  let mgcT1 = mgcT0 - mgcN * dot(mgcT0, mgcN);
  let mgcT = mgcT1 / max(length(mgcT1), 1e-9);
  let mgcB1 = mgcB0 - mgcN * dot(mgcB0, mgcN) - mgcT * dot(mgcB0, mgcT);
  let mgcB = mgcB1 / max(length(mgcB1), 1e-9);
  // cavity centre (constant per cavity) -> which side of the arch (mirrored pairs mirror their sigil)
  let mgcO = input.vPosition - mgcT * mgcUv.x - mgcB * mgcUv.y;
  // the keystone sits on the centre line: always 'right' (its sun is symmetric; float noise must not flip its stars)
  let mgcAlong = dot(mgcO - material.mgcAnchor.xyz, material.mgcRight.xyz);
  let mgcSide = select(select(-1.0, 1.0, mgcAlong >= 0.0), 1.0, mgcC.w > 0.75);
  // pier pairs: the outer window (farther from the centre line than mgcGlow.z) shows the moon, the inner one the star
  let mgcOuter = select(0.0, 1.0, abs(mgcAlong) > material.mgcGlow.z);

  // view ray in the cavity frame (x = T, y = B, z = N out of the stone); s = lateral travel per metre of depth
  let mgcI = normalize(input.vPosition - camera.uCameraPosition.xyz);
  let mgcIl = vec3<f32>(dot(mgcI, mgcT), dot(mgcI, mgcB), dot(mgcI, mgcN));
  let mgcS = mgcIl.xy / max(-mgcIl.z, 0.06);
  let mgcQ0 = clamp(mgcUv, -mgcHw, mgcHw);
  let mgcSg = select(vec2<f32>(-1.0), vec2<f32>(1.0), mgcS >= vec2<f32>(0.0));
  let mgcD = material.mgcDepth.y;
  // depth at which the ray meets the x / y walls; clamped so the straight-on column (s -> 0) stays continuous
  let mgcTxy = min((mgcHw - mgcQ0 * mgcSg) / max(abs(mgcS), vec2<f32>(1e-5)), vec2<f32>(2.0 * mgcD));
  let mgcTw = min(mgcTxy.x, mgcTxy.y);
  let mgcOnX = mgcTxy.x < mgcTxy.y;
  let mgcFwTw = fwidth(mgcTw);
  let mgcFwU = max(max(fwidth(mgcUv.x), fwidth(mgcUv.y)), 1e-6); // metres per pixel on the window plane

  // sigil plate (far: a plain disc, so the rays never shimmer)
  let mgcSs = min(mgcHw.x, mgcHw.y) * material.mgcDepth.z;
  let mgcFar = 1.0 - smoothstep(4.0, 9.0, mgcSs / mgcFwU);
  let mgcQ1 = mgcQ0 + mgcS * material.mgcDepth.x;
  let mgcG = mix(mgcSigil(vec2<f32>(mgcQ1.x * mgcSide, mgcQ1.y), mgcSs, mgcC.w, mgcC.z, mgcOuter), length(mgcQ1) - 0.45 * mgcSs, mgcFar);
  let mgcFwG = fwidth(mgcG);
  let mgcReachS = mgAA(material.mgcDepth.x - mgcTw, mgcFwTw);
  let mgcSigK = mgAA(mgcG, mgcFwG) * mgcReachS;

  // the hit behind the sigil: the back (depth D) or a side wall
  let mgcBackK = mgAA(mgcD - mgcTw, mgcFwTw);
  let mgcTb = min(mgcTw, mgcD);
  let mgcQ2 = mgcQ0 + mgcS * mgcTb;
  let mgcNw = select(vec3<f32>(0.0, -mgcSg.y, 0.0), vec3<f32>(-mgcSg.x, 0.0, 0.0), mgcOnX);
  let mgcNh = normalize(mix(mgcNw, vec3<f32>(0.0, 0.0, 1.0), mgcBackK));

  // meadow sun through the frame opening (lip = pocket + frame in front of the quad); soft, wider when deeper
  let mgcSl = vec3<f32>(dot(material.mgcSun.xyz, mgcT), dot(material.mgcSun.xyz, mgcB), dot(material.mgcSun.xyz, mgcN));
  let mgcSunIn = smoothstep(0.02, 0.12, mgcSl.z);
  let mgcL = mgcSl.xy / max(mgcSl.z, 0.08);
  let mgcLip = material.mgcAnchor.w;
  let mgcPeH = mgcQ2 + mgcL * (mgcTb + mgcLip);
  let mgcPenH = 0.004 + 0.02 * (mgcTb + mgcLip);
  let mgcOpenH = mgSoft(max(abs(mgcPeH.x) - mgcHw.x, abs(mgcPeH.y) - mgcHw.y), mgcPenH);
  let mgcPs = mgcQ2 + mgcL * max(mgcTb - material.mgcDepth.x, 0.0);
  let mgcGs = mix(mgcSigil(vec2<f32>(mgcPs.x * mgcSide, mgcPs.y), mgcSs, mgcC.w, mgcC.z, mgcOuter), length(mgcPs) - 0.45 * mgcSs, mgcFar);
  let mgcSigSh = mgSoft(mgcGs, mgcPenH) * step(material.mgcDepth.x, mgcTb) * material.mgcSun.w;
  let mgcLamH = smoothstep(0.04, 0.2, dot(mgcNh, mgcSl));
  let mgcLitH = mgcOpenH * (1.0 - mgcSigSh) * mgcLamH * mgcSunIn;
  let mgcPeS = mgcQ1 + mgcL * (material.mgcDepth.x + mgcLip);
  let mgcLitS = mgSoft(max(abs(mgcPeS.x) - mgcHw.x, abs(mgcPeS.y) - mgcHw.y), 0.004 + 0.02 * (material.mgcDepth.x + mgcLip)) * mgcSunIn;
  let mgcShade = material.mgcRight.w;

  // walls (darker toward the back), night-sky back (lapis, lighter in the middle), gold sigil with an inset line
  let mgcAo = mix(1.0, 0.68, smoothstep(0.0, mgcD, mgcTb));
  let mgcR = length(mgcQ2 / mgcHw);
  let mgcSkyCol = mix(material.mgcSky.rgb, material.mgcSkyDeep.rgb, smoothstep(0.25, 1.25, mgcR));
  let mgcHitCol = mix(material.mgcWall.rgb * mgcAo, mgcSkyCol, mgcBackK) * mix(mgcShade, 1.0, mgcLitH);
  // raised plate: a bevel band inside the sigil edge, lit where its outward normal faces the upper left of the screen
  // (2 bands); it fades out when the band is under ~2 px
  let mgcBw = material.mgcGlow.y;
  let mgcBevK = max(mgAA(mgcG, mgcFwG) - mgAA(mgcG + mgcBw, mgcFwG), 0.0) * smoothstep(1.0, 2.5, mgcBw / mgcFwU);
  let mgcGs2 = vec2<f32>(dpdx(mgcG), dpdy(mgcG));
  let mgcFace = dot(mgcGs2 / max(length(mgcGs2), 1e-9), vec2<f32>(-0.6, -0.8));
  let mgcBevLit = smoothstep(-0.25, 0.25, mgcFace);
  let mgcSigCol = mix(material.mgcGoldDeep.rgb, material.mgcGold.rgb, mgcLitS) * mix(mgcShade + 0.15, 1.0, mgcLitS)
    * mix(1.0, mix(0.62, 1.4, mgcBevLit), mgcBevK);
  // kindling: the wave front passes this cavity's order
  let mgcK = smoothstep(mgcC.z - 0.03, mgcC.z + 0.09, material.mgcKindle.x) * material.mgcKindle.y;
  albedo = albedo * mix(mgcHitCol, mgcSigCol * (1.0 - 0.6 * mgcK), mgcSigK);

  // stars on the back: one per cell at most, round, >= ~2 px; small ones fade to the mean coverage
  let mgcSeed = u32(round(mgcC.z * 64.0)) * 2u + u32(mgcSide > 0.0) + u32(round(mgcC.w * 8.0)) * 131u; // round: interpolated varyings carry float noise
  let mgcCell = material.mgcStars.x;
  let mgcSc = mgcQ2 / mgcCell;
  let mgcCi = vec2<i32>(floor(mgcSc));
  let mgcH1 = mgcHash(mgcCi, mgcSeed);
  let mgcH2 = mgcHash(mgcCi, mgcSeed + 7919u);
  let mgcH3 = mgcHash(mgcCi, mgcSeed + 104729u);
  let mgcSr = material.mgcStars.z * (0.7 + 0.9 * mgcH2 * mgcH2);
  let mgcSd = length((fract(mgcSc) - 0.5 - (vec2<f32>(mgcH2, mgcH3) - 0.5) * 0.5) * mgcCell) - mgcSr;
  let mgcFwQ = max(length(fwidth(mgcQ2)), 1e-6);
  let mgcStarOn = step(mgcH1, material.mgcStars.y);
  let mgcStarMean = material.mgcStars.y * 3.14159 * material.mgcStars.z * material.mgcStars.z * 1.4 / (mgcCell * mgcCell);
  let mgcStarCov = mix(mgAA(mgcSd, mgcFwQ) * mgcStarOn, mgcStarMean, smoothstep(0.6 * material.mgcStars.z, 1.8 * material.mgcStars.z, mgcFwQ))
    * mgcBackK * (1.0 - mgcSigK);

  // kindled: the sigil turns pale cream-gold (the keystone a step brighter), the night sky lifts a step toward lighter
  // lapis, the stars brighten, and a warm band runs along the window edge just inside the bronze frame
  let mgcE = select(material.mgcKindle.z, material.mgcKindle.w, mgcC.w > 0.75);
  let mgcSpill = material.mgcFire.rgb * (mgcK * material.mgcDepth.w) * exp(-max(length(mgcQ2) - 0.45 * mgcSs, 0.0) / 0.028);
  let mgcGlowB = material.mgcSkyGlow.rgb * (1.0 - smoothstep(0.2, 1.1, mgcR)) * mgcBackK;
  // the sky panel's glow also reaches the side walls (so the cavity reads night-blue, never a black hole)
  let mgcGlowW = material.mgcSkyGlow.rgb * 0.5 * (1.0 - mgcBackK) * mgcAo;
  let mgcLift = material.mgcSkyLift.rgb * mgcK * (mgcBackK * (1.0 - 0.5 * smoothstep(0.3, 1.2, mgcR)) + 0.5 * (1.0 - mgcBackK) * mgcAo);
  let mgcStarE = material.mgcStars.w * (1.0 + material.mgcRim.w * mgcK);
  // the window opening is an octagon (corners cut by the chamfer); the band fades out when it is under ~1.5 px
  let mgcAu = abs(mgcUv);
  let mgcOct = max(max(mgcAu.x - mgcHw.x, mgcAu.y - mgcHw.y), (mgcAu.x + mgcAu.y - (mgcHw.x + mgcHw.y - material.mgcRim.z)) * 0.70710678);
  let mgcRimK = mgAA(-(mgcOct + material.mgcRim.x), mgcFwU) * smoothstep(1.0, 2.0, material.mgcRim.x / mgcFwU) * mgcK;
  let mgcEmis = mix(material.mgcStar.rgb * mgcStarE * mgcStarCov + mgcGlowB + mgcGlowW + mgcSpill + mgcLift,
    mix(material.mgcFire.rgb * material.mgcGlow.x, material.mgcCream.rgb * mgcE, mgcK), mgcSigK) * (1.0 - mgcRimK)
    + material.mgcFire.rgb * material.mgcRim.y * mgcRimK;

  // ink picture: sigil outline (full), back edges and depth corners (lighter); fade out when the window is tiny
  let mgcHp = material.mgcInk.x;
  let mgcInkSig = mgInkLine(mgcG, mgcFwG, mgcHp) * mgcReachS;
  let mgcTd = mgcTw - mgcD;
  let mgcInkBack = mgInkLine(mgcTd, mgcFwTw, mgcHp);
  let mgcTc = mgcTxy.x - mgcTxy.y;
  let mgcInkCorner = mgInkLine(mgcTc, fwidth(mgcTc), mgcHp) * (1.0 - mgcBackK) * 0.7;
  let mgcInkNear = smoothstep(4.0, 9.0, min(mgcHw.x, mgcHw.y) / mgcFwU);
  let mgcInkCov = clamp(max(mgcInkSig, max(mgcInkBack, mgcInkCorner) * material.mgcInk.z * (1.0 - mgcSigK))
    * material.mgcInk.y * mgcInkNear, 0.0, 1.0);
`,
      lobePostLighting: /* wgsl */ `
  finalColor = finalColor + mgcEmis;
`,
      end: /* wgsl */ `
  finalColor = select(finalColor, inkLineKey(mgcInkCov), inkMaskAt(input.vPosition) > 0.5);
`,
    },
  },
};

/** The post bits for a cartouche window material, in order: the ink mask (declares its fields), then the bit (LAST). */
export const CARTOUCHE_POST_BITS: ShaderBit[] = [inkMaskBit, cartoucheBit];

export interface CartoucheOptions {
  /** A world point on the arch's centre line (decides which sigils mirror). Default the portal, world x = 0. */
  anchor?: readonly [number, number, number];
  /** The arch's right axis (world) as seen from the front. Default +X. */
  right?: readonly [number, number, number];
  /** Real pocket + frame depth in front of the window plane (m): the sun enters through the frame front. */
  lip?: number;
  /** Distance from the anchor along `right` (m) that splits each pier pair: inner star, outer moon. Default 2.19. */
  pierSplit?: number;
}

export interface CartoucheTuning {
  sigilDepth: number;
  backDepth: number;
  /** Sigil radius / the smaller half size of the window. */
  sigilScale: number;
  /** Warm spill of a kindled sigil on its own cavity. */
  spill: number;
  /** Interior out of the sun, relative to the lit stone face. */
  shade: number;
  sigilShadow: number;
  /** Kindle cycle (s): the wave rises from rise[0] to rise[1], holds to `hold`, fades out by `fade`, rests to `period`. */
  period: number;
  rise: [number, number];
  hold: number;
  fade: number;
  /** Debug: the wave front 0..1 held (all at full fade); null = the cycle. -1 = all dark. */
  kindleForce: number | null;
  /** Sigil emission at rest (under the bloom knee), so the gold reads in the shaded cavity. */
  restGlow: number;
  /** Width of the sigil's raised-plate bevel band (m). */
  bevel: number;
  sigilGlow: number;
  keystoneGlow: number;
  starCell: number;
  starProb: number;
  starR: number;
  starGlow: number;
  inkLine: number;
  inkLines: number;
  inkDepth: number;
  /** Kindled: warm band along the window edge (m), its emission, the window corner chamfer (m), star brightening. */
  rimBand: number;
  rimGlow: number;
  chamfer: number;
  starLift: number;
  /** Scripted waves on the look clock [start s, rise s, hold s, fade s]: the trailers reset the look clock to 0, so
   * these play during the portal approach (classic ~13.4-17 s, firefly ~21.6-24.5 s). After `freeFrom` the
   * free-play cycle runs every `period` s (rise / hold / fade below). */
  waves: [number, number, number, number][];
  freeFrom: number;
  colours: Record<(typeof COLOUR_FIELDS)[number], [number, number]>;
}

export const CARTOUCHE_TUNING: CartoucheTuning = {
  sigilDepth: 0.08,
  backDepth: 0.18,
  sigilScale: 0.82,
  spill: 0.12,
  shade: 0.5,
  sigilShadow: 0.85,
  period: 14,
  rise: [1.0, 4.2],
  hold: 7.0,
  fade: 8.6,
  kindleForce: null,
  restGlow: 0.3,
  bevel: 0.007,
  sigilGlow: 0.75,
  keystoneGlow: 0.95,
  starCell: 0.06,
  starProb: 0.42,
  starR: 0.007,
  starGlow: 0.7,
  inkLine: 0.6,
  inkLines: 0.9,
  inkDepth: 0.6,
  rimBand: 0.02,
  rimGlow: 0.7,
  chamfer: 0.05,
  starLift: 0.6,
  waves: [
    [13.4, 2.2, 1.6, 1.4],
    [21.6, 1.5, 1.4, 1.4],
  ],
  freeFrom: 27,
  colours: {
    mgcWall: [0x2e3460, 1.0],
    mgcSky: [MAGIC_HEX.sanctumLapis, 1.0],
    mgcSkyDeep: [0x0c1030, 1.0],
    mgcSkyGlow: [0x2a3a9a, 0.5],
    mgcGold: [MAGIC_HEX.gold, 1.0],
    mgcGoldDeep: [MAGIC_HEX.goldDeep, 0.8],
    mgcStar: [MAGIC_HEX.cream, 1.0],
    mgcFire: [MAGIC_HEX.emberGold, 1.0],
    mgcCream: [MAGIC_HEX.cream, 1.0],
    mgcSkyLift: [0x4656c8, 0.55],
  },
};

const live = new Map<ToonMaterial, CartoucheOptions>();

function write(m: ToonMaterial, o: CartoucheOptions): void {
  const t = CARTOUCHE_TUNING;
  const a = o.anchor ?? [0, 0, 0];
  const r = o.right ?? [1, 0, 0];
  m.data.mgcAnchor = [a[0], a[1], a[2], o.lip ?? 0.045];
  m.data.mgcRight = [r[0], r[1], r[2], t.shade];
  m.data.mgcSun = [SUN_DIR[0], SUN_DIR[1], SUN_DIR[2], t.sigilShadow];
  m.data.mgcDepth = [t.sigilDepth, t.backDepth, t.sigilScale, t.spill];
  m.data.mgcStars = [t.starCell, t.starProb, t.starR, t.starGlow];
  m.data.mgcInk = [t.inkLine, t.inkLines, t.inkDepth, 0];
  m.data.mgcRim = [t.rimBand, t.rimGlow, t.chamfer, t.starLift];
  m.data.mgcGlow = [t.restGlow, t.bevel, o.pierSplit ?? 2.19, 0];
  for (const c of COLOUR_FIELDS) {
    const [hex, scale] = t.colours[c];
    m.data[c] = linScaled(hex, scale);
  }
}

/** Wave front and fade at a look-clock time. */
export function cartoucheKindle(time: number): [number, number] {
  const t = CARTOUCHE_TUNING;
  if (t.kindleForce !== null) return [t.kindleForce, 1];
  const wave = (c: number, rise: number, hold: number, fade: number): [number, number] => {
    const u = Math.min(Math.max(c / Math.max(rise, 0.01), 0), 1);
    const x = Math.min(Math.max((c - rise - hold) / Math.max(fade, 0.01), 0), 1);
    return [c < 0 ? -0.2 : -0.15 + 1.3 * u, 1 - x * x * (3 - 2 * x)];
  };
  for (const w of t.waves) {
    const c = time - w[0];
    if (c >= 0 && c < w[1] + w[2] + w[3]) return wave(c, w[1], w[2], w[3]);
  }
  if (time < t.freeFrom) return [-0.2, 1];
  const c = (((time - t.freeFrom) % t.period) + t.period) % t.period;
  return wave(c - t.rise[0], t.rise[1] - t.rise[0], t.hold - t.rise[1], t.fade - t.hold);
}

let lastTime = 0;
function kindleAll(time: number): void {
  lastTime = time;
  const t = CARTOUCHE_TUNING;
  const [front, fade] = cartoucheKindle(time);
  for (const [m] of live) {
    if (!m.data) {
      live.delete(m);
      continue;
    }
    m.data.mgcKindle = [front, fade, t.sigilGlow, t.keystoneGlow];
  }
}

let ticking = false;

registerMagicKind('cartouche', {
  count: () => live.size,
  tune: (p) => {
    if (p) {
      const { colours, ...rest } = p as Partial<CartoucheTuning>;
      Object.assign(CARTOUCHE_TUNING, rest);
      if (colours) Object.assign(CARTOUCHE_TUNING.colours, colours);
      for (const [m, o] of live) {
        if (m.data) write(m, o);
        else live.delete(m);
      }
      kindleAll(lastTime);
    }
    return JSON.parse(JSON.stringify(CARTOUCHE_TUNING));
  },
});

/**
 * Writes the cartouche uniforms, sets the base white with no specular (a flat quad would flash all at once), and
 * registers the material with the ink mask, the dev hook and the kindle ticker (look clock, deterministic). Call once
 * after building the material with `postBits: CARTOUCHE_POST_BITS`. Returns the material.
 */
export function setupCartouche(m: ToonMaterial, opts: CartoucheOptions = {}): ToonMaterial {
  live.set(m, { ...opts });
  m.baseColor = 0xffffff;
  m.data.specularSize = -0.05; // look-dev convention: below 0 = no highlight at all (materials.ts)
  write(m, opts);
  registerInkMaskMaterial(m);
  if (!ticking) {
    ticking = true;
    registerLookTicker((time) => kindleAll(time));
  } else {
    kindleAll(lastTime);
  }
  return m;
}
