import type { ShaderBit } from '@pixi/3d';
import type { ToonMaterial } from '@pixi/3d/extras';
import { getLookTime, registerLookTicker } from '../lookClock';
import { inkLineKeyBit } from '../inkLineKey';
import { inkMaskBit, registerInkMaskMaterial } from '../inkMask';
import { lin, linScaled, type Vec4 } from '../palette';
import { magicCoreBit } from './core';
import { MAGIC_HEX } from './magicPalette';
import { registerMagicKind } from './registry';

/**
 * 5A, the sunken celestial abyss (owner: magic-6; geometry: architecture-6, `src/world/dungeon/nave/abyss.ts`).
 *
 * One flat opaque glass disc under a real stone-and-gold lattice. Through each glass cell the bit draws a round shaft
 * 4.2 m deep, all virtual and analytic (no pass, no depth write):
 *  - the view ray refracts into the glass (eta 0.85: it stays steep, so grazing views stay calm);
 *  - the lattice bars continue down as dark stone to `barDepth` (the window reveal);
 *  - the pit wall: masonry courses in 3 light bands, a gold trim ring under the curb, gold ledge rings at each layer;
 *  - 3 turning layers (look clock): a gold astrolabe (-0.6 m, embossed bevels, emissive ticks), an amethyst compass
 *    rose (-1.6 m, two-tone facets, open centre), a small jade spire ring (-2.8 m, emissive tips); a dark star core
 *    (-4.2 m). A fixed virtual light casts soft shadows of the lattice and of each layer onto the ones below, so the
 *    light pattern slides over the turning rings;
 *  - a 2-band Fresnel sheen that reuses the rig-lit glass colour (brazier pools on the glass at grazing views);
 *  - the rune pulse, redrawn here (this bit overwrites finalColor): world distance from `runeOrigin` to the VISIBLE
 *    virtual hit, so it cascades down layer by layer (gold crest, amethyst afterglow);
 *  - the ink picture (preset 3, the ink side of a wipe; inkMaskAt > 0.5): look-dev's line key (src/look/inkLineKey.ts),
 *    written last in the `end` slot. Dungeon ink = pale lines on navy paper: navy everywhere, ~1.5 px pale outlines of
 *    every visible form, pale fills only where the colour picture glows (star, gold ticks, jade tips); inner
 *    detail lines fade out early when small on screen (calm far views).
 *
 * Use (architecture, docs/board/magic.md 5A): `makeVestibuleToon(..., { postBits: ABYSS_POST_BITS, collect })`,
 * `rig.add(m)`, `setupAbyss(m, { centre, glassRadius, shaftRadius, depth, lattice })`. The bit must run LAST.
 * Frame: origin = `centre` (world, the glass top plane), axes = world axes, metres.
 */

const ABYSS_HEADER = /* wgsl */ `
// Gold astrolabe (metres at shaft radius 4.40; s scales the whole pattern).
fn mgaGold(q0: vec2<f32>, s: f32) -> f32 {
  let q = q0 / s;
  let r = length(q);
  // limb: one wide band (it carries the far-view emission) + 8 long major ticks
  var d = mgRing(r, 3.77, 0.15);
  d = min(d, mgSpoke(mgFold(q, 8.0, 0.3926991), 0.03, 3.4, 3.98));
  // rete: a mid ring, the hub ring and 8 spokes
  d = min(d, mgRing(r, 2.35, 0.045));
  d = min(d, mgRing(r, 0.62, 0.045));
  d = min(d, mgSpoke(mgFold(q, 8.0, 0.3926991), 0.035, 0.62, 3.62));
  // four round armillary bosses on the mid ring
  let fb = mgFold(q, 4.0, 0.7853982);
  d = min(d, length(fb - vec2<f32>(2.35, 0.0)) - 0.14);
  return d * s;
}
// The limb band alone (far-view emission).
fn mgaLimb(q0: vec2<f32>, s: f32) -> f32 {
  return mgRing(length(q0 / s), 3.77, 0.15) * s;
}
// 24 engraved notches across the limb band (drawn darker, faded out when small on screen).
fn mgaNotch(q0: vec2<f32>, s: f32) -> f32 {
  let q = q0 / s;
  return mgSpoke(mgFold(q, 24.0, 0.0), 0.016, 3.66, 3.88) * s;
}
// The 8 major ticks (emissive).
fn mgaTicks(q0: vec2<f32>, s: f32) -> f32 {
  let q = q0 / s;
  return mgSpoke(mgFold(q, 8.0, 0.3926991), 0.03, 3.4, 3.98) * s;
}
// Amethyst compass rose: 8 long petals between the major axes, 8 short ones on them, a thin ring. (d, facet side).
fn mgaRose(q0: vec2<f32>, s: f32) -> vec2<f32> {
  let q = q0 / s;
  let r = length(q);
  let fb = mgFold(q, 8.0, 0.3926991);
  let dBig = mgRhombus(fb - vec2<f32>(2.3, 0.0), vec2<f32>(1.05, 0.3));
  let fs = mgFold(q, 8.0, 0.0);
  let dSmall = mgRhombus(fs - vec2<f32>(2.85, 0.0), vec2<f32>(0.45, 0.13));
  let dRing = mgRing(r, 3.52, 0.035);
  let dP = min(dBig, dSmall);
  let facet = select(select(fs.y, fb.y, dBig < dSmall), 1.0, dRing < dP);
  return vec2<f32>(min(dP, dRing) * s, facet);
}
// Jade spire ring (deepest, smallest): (d, facet side, tip 0..1).
fn mgaSpires(q0: vec2<f32>, s: f32) -> vec3<f32> {
  let q = q0 / s;
  let r = length(q);
  let f = mgFold(q, 12.0, 0.0);
  let dSp = mgSpire(f, 0.09, 0.98, 1.6);
  let dRing = mgRing(r, 1.0, 0.045);
  let isSp = dSp < dRing;
  return vec3<f32>(min(dSp, dRing) * s, select(1.0, f.y, isSp), select(0.0, smoothstep(1.28, 1.5, f.x), isSp));
}
// Star core: (star d, carved line d).
fn mgaCore(q0: vec2<f32>, s: f32) -> vec2<f32> {
  let q = q0 / s;
  let r = length(q);
  let dStar = min(mgSpire(mgFold(q, 4.0, 0.0), 0.15, 0.0, 0.62), mgSpire(mgFold(q, 4.0, 0.7853982), 0.09, 0.0, 0.36));
  let dLines = min(mgRing(r, 2.2, 0.02), mgRing(r, 3.4, 0.02));
  return vec2<f32>(dStar * s, dLines * s);
}
// The real lattice footprint (architecture's layout): bars < 0 inside.
fn mgaLattice(p: vec2<f32>, l0: vec4<f32>, l1: vec4<f32>, l2: vec4<f32>, l3: vec4<f32>) -> f32 {
  let r = length(p);
  var d = mgRing(r, (l0.x + l0.y) * 0.5, (l0.y - l0.x) * 0.5);
  d = min(d, mgRing(r, (l0.z + l0.w) * 0.5, (l0.w - l0.z) * 0.5));
  d = min(d, r - l1.x);
  d = min(d, l1.y - r);
  d = min(d, mgSpoke(mgFold(p, l2.x, l2.y), l1.z, l2.z, l2.w));
  d = min(d, mgSpoke(mgFold(p, l3.x, l3.y), l1.w, l3.z, l3.w));
  return d;
}
// Architecture's gold inlays (real, flush meshes) from the layout: SDF < 0 inside. g0 (curb ring r0, r1, ring line
// half width, spoke line half width), g1 (ring line centres 1, 2, spoke line r0, r1), g2 (tick count, major tick count,
// minor r0, r1), g3 (minor half width, major r0, r1, major half width), g4 (star r, star inner r, -, phase rad).
// Returns (rings + spoke lines + boss, curb ticks).
fn mgaInlay(p: vec2<f32>, g0: vec4<f32>, g1: vec4<f32>, g2: vec4<f32>, g3: vec4<f32>, g4: vec4<f32>) -> vec2<f32> {
  let r = length(p);
  var d = mgRing(r, (g0.x + g0.y) * 0.5, (g0.y - g0.x) * 0.5);
  d = min(d, min(mgRing(r, g1.x, g0.z), mgRing(r, g1.y, g0.z)));
  let q8 = mgFold(p, 8.0, g4.w);
  d = min(d, mgSpoke(q8, g0.w, g1.z, g1.w));
  let dt = min(mgSpoke(mgFold(p, g2.x, g4.w), g3.x, g2.z, g2.w), mgSpoke(mgFold(p, g2.y, g4.w), g3.w, g3.y, g3.z));
  // the boss: an 8-point star (edge from the tip (r, 0) to the inner vertex at pi / 8), half-plane distance
  let sa = vec2<f32>(g4.x, 0.0);
  let sb = g4.y * vec2<f32>(0.9238795, 0.3826834);
  let se = sb - sa;
  let sn = normalize(vec2<f32>(se.y, -se.x));
  d = min(d, dot(vec2<f32>(q8.x, abs(q8.y)) - sa, sn));
  return vec2<f32>(d, dt);
}
// First spoke axis at or below angle ap in a set of n spokes from phase.
fn mgaSectorLo(ap: f32, n: f32, phase: f32) -> f32 {
  let w = MG_TAU / max(n, 1.0);
  return phase + floor((ap - phase) / w) * w;
}
// Ray (p + d t) reaching the face of the spoke at angle ang (half width hw) that bounds the cell:
// side +1 = the spoke lies below the cell in angle (face dot(X, n) = +hw), side -1 = above (face = -hw).
fn mgaSlabT(p: vec2<f32>, d: vec2<f32>, ang: f32, hw: f32, side: f32) -> f32 {
  let n = vec2<f32>(-sin(ang), cos(ang));
  let dn = dot(d, n);
  let ok = side * dn < -0.000001;
  let t = (side * hw - dot(p, n)) / select(1.0, dn, ok);
  return select(1000000.0, max(t, 0.0), ok);
}
`;

const COLOUR_FIELDS = [
  'mgaGold',
  'mgaGoldDeep',
  'mgaGoldHi',
  'mgaTick',
  'mgaAmethyst',
  'mgaAmethystDeep',
  'mgaJade',
  'mgaStoneTop',
  'mgaStoneDeep',
  'mgaCore',
  'mgaSheenCol',
  'mgaTailCol',
] as const;

const bindings: Record<string, 'vec4<f32>'> = {
  mgaFrame: 'vec4<f32>', // (centre x, y, z, glass radius)
  mgaShape: 'vec4<f32>', // (shaft radius, depth, eta, bar depth)
  mgaDepth: 'vec4<f32>', // (gold, amethyst, jade layer depths, masonry course height)
  mgaSpin: 'vec4<f32>', // (gold, amethyst, jade, core angles, rad; look clock)
  mgaLight: 'vec4<f32>', // (virtual light dir xyz, shadow strength)
  mgaLook: 'vec4<f32>', // (light gain, sheen, glass reflection gain, pattern scale)
  mgaEmis: 'vec4<f32>', // (gold ticks, jade tips, amethyst glow, core star)
  mgaPulse: 'vec4<f32>', // (tail length m, tail gain, crest gain, crest width share)
  mgaFar: 'vec4<f32>', // far view: (camera distance near, far, pool gain, limb emission)
  mgaPool: 'vec4<f32>', // grazing pool: (band 1 graze, band 2 graze, band 1 level, -)
  mgaInk: 'vec4<f32>', // ink picture: (line half width px, no lines below depth m, glow fills 0|1, facet lines 0|1)
  mgaInkB: 'vec4<f32>', // ink picture: (interior line weight, far dimming, glass-side lattice edge 0|1, -)
  mgaLat0: 'vec4<f32>', // ring bars (in, out, in, out)
  mgaLat1: 'vec4<f32>', // (hub r, curb inner r, major spoke half width, minor spoke half width)
  mgaLat2: 'vec4<f32>', // major spokes (count, phase rad, r0, r1)
  mgaLat3: 'vec4<f32>', // minor spokes (count, phase rad, r0, r1)
};
for (const c of COLOUR_FIELDS) bindings[c] = 'vec4<f32>';

/** Header only: the abyss shape functions (shared by the glass bit and the rim bit). */
const abyssShapesBit: ShaderBit = {
  name: 'sunlitMagicAbyssShapes',
  requires: [magicCoreBit],
  gpu: { header: ABYSS_HEADER },
};

export const abyssBit: ShaderBit = {
  name: 'sunlitMagicAbyss',
  requires: [magicCoreBit, abyssShapesBit, inkLineKeyBit],
  bindings: { material: bindings },
  gpu: {
    fragment: {
      // material slot: uniform control flow (every fwidth lives here). No braces: the lobePostLighting code below
      // reads these values.
      material: /* wgsl */ `
  let mgaS = material.mgaLook.w;
  let mgaC = material.mgaFrame.xyz;
  let mgaP = input.vPosition - mgaC;
  let mgaI = normalize(mgaP - (camera.uCameraPosition.xyz - mgaC));
  let mgaD = mgIntoVolume(mgaI, material.mgaShape.z);
  // xz travel per metre of depth (every "t" below is a depth in metres)
  let mgaDxz = mgaD.xz / -mgaD.y;
  let mgaRs = material.mgaShape.x;
  let mgaDc = material.mgaShape.y;
  let mgaBd = material.mgaShape.w;
  let mgaD1 = material.mgaDepth.x;
  let mgaD2 = material.mgaDepth.y;
  let mgaD3 = material.mgaDepth.z;
  let mgaLv = normalize(material.mgaLight.xyz);
  let mgaLxz = mgaLv.xz / max(mgaLv.y, 0.2);
  let mgaLdir = normalize(mgaLxz + vec2<f32>(0.00001, 0.0));
  let mgaSh = material.mgaLight.w;
  let mgaL0 = material.mgaLat0;
  let mgaL1 = material.mgaLat1;
  let mgaL2 = material.mgaLat2;
  let mgaL3 = material.mgaLat3;
  let mgaGain = material.mgaLook.x;
  let mgaCoreC = material.mgaCore.rgb;
  let mgaGraze = 1.0 - clamp(-mgaI.y, 0.0, 1.0);
  let mgaFwG = fwidth(mgaGraze);

  // --- hits: the three layers, the core floor, the wall ---
  let mgaH1 = mgaP.xz + mgaDxz * mgaD1;
  let mgaH2 = mgaP.xz + mgaDxz * mgaD2;
  let mgaH3 = mgaP.xz + mgaDxz * mgaD3;
  let mgaHc = mgaP.xz + mgaDxz * mgaDc;
  let mgaZw = mgDiscExit(mgaP.xz, mgaDxz, mgaRs);
  let mgaHw = mgaP.xz + mgaDxz * mgaZw;
  let mgaWallK = mgAA(mgaZw - mgaDc, fwidth(mgaZw));

  // --- lattice shadows (the bars as a slab from the glass down to barDepth) ---
  let mgaLatO = mgaBd * 0.5;
  let mgaLs1 = mgaLattice(mgaH1 + mgaLxz * max(mgaD1 - mgaLatO, 0.0), mgaL0, mgaL1, mgaL2, mgaL3);
  let mgaLs2 = mgaLattice(mgaH2 + mgaLxz * max(mgaD2 - mgaLatO, 0.0), mgaL0, mgaL1, mgaL2, mgaL3);
  let mgaLs3 = mgaLattice(mgaH3 + mgaLxz * max(mgaD3 - mgaLatO, 0.0), mgaL0, mgaL1, mgaL2, mgaL3);
  let mgaLsc = mgaLattice(mgaHc + mgaLxz * max(mgaDc - mgaLatO, 0.0), mgaL0, mgaL1, mgaL2, mgaL3);
  let mgaLsw = mgaLattice(mgaHw + mgaLxz * max(mgaZw - mgaLatO, 0.0), mgaL0, mgaL1, mgaL2, mgaL3);
  let mgaPen = 0.025 + 0.05 * length(mgaLxz);
  let mgaShL1 = 1.0 - mgaSh * mgSoft(mgaLs1, mgaPen + 0.03 * mgaD1);
  let mgaShL2 = 1.0 - mgaSh * mgSoft(mgaLs2, mgaPen + 0.03 * mgaD2);
  let mgaShL3 = 1.0 - mgaSh * mgSoft(mgaLs3, mgaPen + 0.03 * mgaD3);
  let mgaShLc = 1.0 - mgaSh * mgSoft(mgaLsc, mgaPen + 0.03 * mgaDc);
  let mgaShLw = 1.0 - mgaSh * mgSoft(mgaLsw, mgaPen + 0.03 * mgaZw);

  // --- layer 1: gold astrolabe (embossed: offset samples toward / away from the light find the lit and dark bevels) ---
  let mgaQ1 = mgRot(mgaH1, material.mgaSpin.x);
  let mgaLd1 = mgRot(mgaLdir, material.mgaSpin.x);
  let mgaG = mgaGold(mgaQ1, mgaS);
  let mgaGcov = mgAA(mgaG, fwidth(mgaG));
  let mgaGhi = mgaGold(mgaQ1 + mgaLd1 * 0.03 * mgaS, mgaS);
  let mgaGlo = mgaGold(mgaQ1 - mgaLd1 * 0.03 * mgaS, mgaS);
  let mgaHiK = 1.0 - mgAA(mgaGhi, fwidth(mgaGhi));
  let mgaLoK = 1.0 - mgAA(mgaGlo, fwidth(mgaGlo));
  let mgaTk = mgaTicks(mgaQ1, mgaS);
  let mgaFwQ1 = fwidth(mgaQ1.x) + fwidth(mgaQ1.y);
  let mgaTkK = mgAA(mgaTk, fwidth(mgaTk)) * (1.0 - smoothstep(0.03, 0.08, mgaFwQ1));
  let mgaNt = mgaNotch(mgaQ1, mgaS);
  let mgaNtK = mgAA(mgaNt, fwidth(mgaNt)) * (1.0 - smoothstep(0.03, 0.08, mgaFwQ1));
  let mgaLb = mgaLimb(mgaQ1, mgaS);
  let mgaLbK = mgAA(mgaLb, fwidth(mgaLb)) * (1.0 - mgaNtK);
  // far view (camera distance to the circle centre, so the whole disc changes together; close views unchanged)
  let mgaFarK = smoothstep(material.mgaFar.x, material.mgaFar.y, length(camera.uCameraPosition.xyz - mgaC));
  var mgaC1 = mix(material.mgaGoldDeep.rgb, material.mgaGold.rgb, 0.55);
  mgaC1 = mix(mgaC1, material.mgaGoldHi.rgb, mgaHiK);
  mgaC1 = mix(mgaC1, material.mgaGoldDeep.rgb * 0.45, max(mgaLoK, mgaNtK));
  let mgaFog1 = clamp(mgaD1 / mgaDc, 0.0, 1.0) * 0.55;
  mgaC1 = mix(mgaC1 * mgaGain * mix(1.0, 0.55, mgaD1 / mgaDc) * mgaShL1, mgaCoreC, mgaFog1);
  let mgaE1 = material.mgaTick.rgb * (material.mgaEmis.x * mgaTkK + material.mgaFar.w * mgaLbK * mgaFarK) * (1.0 - mgaFog1 * 0.5);

  // --- layer 2: amethyst compass rose (two-tone facets); shadows of the lattice and the gold layer ---
  let mgaQ2 = mgRot(mgaH2, material.mgaSpin.y);
  let mgaR2 = mgaRose(mgaQ2, mgaS);
  let mgaRcov = mgAA(mgaR2.x, fwidth(mgaR2.x));
  let mgaFk2 = mgAA(mgaR2.y, fwidth(mgaR2.y));
  let mgaGs2 = mgaGold(mgRot(mgaH2 + mgaLxz * (mgaD2 - mgaD1), material.mgaSpin.x), mgaS);
  let mgaSh2 = mgaShL2 * (1.0 - mgaSh * mgSoft(mgaGs2, 0.04 + 0.03 * (mgaD2 - mgaD1)));
  let mgaFog2 = clamp(mgaD2 / mgaDc, 0.0, 1.0) * 0.55;
  var mgaC2 = mix(material.mgaAmethyst.rgb, material.mgaAmethystDeep.rgb, mgaFk2);
  mgaC2 = mix(mgaC2 * mgaGain * mix(1.0, 0.55, mgaD2 / mgaDc) * mgaSh2, mgaCoreC, mgaFog2);
  let mgaE2 = material.mgaAmethyst.rgb * material.mgaEmis.z * (1.0 - 0.5 * mgaFk2) * (1.0 - mgaFog2 * 0.5);

  // --- layer 3: jade spire ring (accent) ---
  let mgaQ3 = mgRot(mgaH3, material.mgaSpin.z);
  let mgaJ = mgaSpires(mgaQ3, mgaS);
  let mgaJcov = mgAA(mgaJ.x, fwidth(mgaJ.x));
  let mgaFk3 = mgAA(mgaJ.y, fwidth(mgaJ.y));
  let mgaGs3 = mgaGold(mgRot(mgaH3 + mgaLxz * (mgaD3 - mgaD1), material.mgaSpin.x), mgaS);
  let mgaRs3 = mgaRose(mgRot(mgaH3 + mgaLxz * (mgaD3 - mgaD2), material.mgaSpin.y), mgaS).x;
  let mgaSh3 = mgaShL3 * (1.0 - mgaSh * mgSoft(min(mgaGs3, mgaRs3), 0.05 + 0.03 * (mgaD3 - mgaD1)));
  let mgaFog3 = clamp(mgaD3 / mgaDc, 0.0, 1.0) * 0.55;
  var mgaC3 = mix(material.mgaJade.rgb, material.mgaJade.rgb * 0.45, mgaFk3);
  mgaC3 = mix(mgaC3 * mgaGain * mix(1.0, 0.55, mgaD3 / mgaDc) * mgaSh3, mgaCoreC, mgaFog3);
  let mgaE3 = material.mgaJade.rgb * material.mgaEmis.y * mgaJ.z * (1.0 - smoothstep(0.03, 0.08, fwidth(mgaQ3.x) + fwidth(mgaQ3.y)));

  // --- core floor: dark, a soft amethyst glow, carved rings, a small 4-point star ---
  let mgaQc = mgRot(mgaHc, material.mgaSpin.w);
  let mgaK = mgaCore(mgaQc, mgaS);
  let mgaStarK = mgAA(mgaK.x, fwidth(mgaK.x));
  let mgaLineK = mgAA(mgaK.y, fwidth(mgaK.y));
  let mgaRc = length(mgaHc) / mgaS;
  let mgaGlowB = mgAA(mgaRc - 1.6, fwidth(mgaRc)) * 0.45 + mgAA(mgaRc - 0.9, fwidth(mgaRc)) * 0.35;
  let mgaGsc = mgaGold(mgRot(mgaHc + mgaLxz * (mgaDc - mgaD1), material.mgaSpin.x), mgaS);
  let mgaRsc = mgaRose(mgRot(mgaHc + mgaLxz * (mgaDc - mgaD2), material.mgaSpin.y), mgaS).x;
  let mgaShc = mgaShLc * (1.0 - mgaSh * mgSoft(min(mgaGsc, mgaRsc), 0.07));
  var mgaCc = mix(mgaCoreC, material.mgaAmethystDeep.rgb * 0.75, mgaGlowB) * mgaShc;
  mgaCc = mix(mgaCc, mgaCoreC * 0.45, mgaLineK);
  let mgaEc = mix(material.mgaAmethyst.rgb, material.mgaGoldHi.rgb, 0.45) * material.mgaEmis.w * mgaStarK;

  // --- pit wall: masonry courses (3 light bands), joints, a lit lip per course, gold trim + ledge rings ---
  let mgaArc = atan2(mgaHw.y, mgaHw.x) * mgaRs;
  let mgaArc2 = atan2(-mgaHw.y, -mgaHw.x) * mgaRs;
  let mgaFwArc = min(fwidth(mgaArc), fwidth(mgaArc2));
  let mgaFwZ = fwidth(mgaZw);
  let mgaCh = material.mgaDepth.w;
  let mgaCi = floor(mgaZw / mgaCh);
  let mgaFz = mgaZw - mgaCi * mgaCh;
  let mgaNB = max(round(MG_TAU * mgaRs / 1.1), 8.0);
  let mgaBL = MG_TAU * mgaRs / mgaNB;
  let mgaFu = fract(mgaArc / mgaBL + 0.5 * mgaCi) * mgaBL;
  let mgaJoint = max(mgAA(min(mgaFz, mgaCh - mgaFz) - 0.018, mgaFwZ), mgAA(min(mgaFu, mgaBL - mgaFu) - 0.018, mgaFwArc));
  let mgaLip = mgAA(abs(mgaFz - 0.04) - 0.018, mgaFwZ);
  let mgaBand = select(select(0.45, 0.7, mgaCi < 2.5), 1.0, mgaCi < 0.5);
  var mgaCw = mix(material.mgaStoneTop.rgb, material.mgaStoneDeep.rgb, clamp(mgaZw / mgaDc, 0.0, 1.0)) * mgaBand;
  mgaCw = mgaCw * (1.0 + 0.8 * mgaLip * step(mgaCi, 1.5)) * (1.0 - 0.75 * mgaJoint);
  let mgaTrim = mgAA(abs(mgaZw - 0.1) - 0.035, mgaFwZ);
  let mgaLedge = max(max(mgAA(abs(mgaZw - mgaD1) - 0.03, mgaFwZ), mgAA(abs(mgaZw - mgaD2) - 0.03, mgaFwZ)), mgAA(abs(mgaZw - mgaD3) - 0.03, mgaFwZ));
  mgaCw = mix(mgaCw, material.mgaGold.rgb * 0.85, mgaTrim);
  mgaCw = mix(mgaCw, material.mgaGoldDeep.rgb * 0.55 * mix(1.0, 0.45, mgaZw / mgaDc), mgaLedge * (1.0 - mgaTrim));
  let mgaGsw = mgaGold(mgRot(mgaHw + mgaLxz * max(mgaZw - mgaD1, 0.0), material.mgaSpin.x), mgaS);
  let mgaShw = mgaShLw * (1.0 - mgaSh * 0.7 * mgSoft(mgaGsw, 0.06) * smoothstep(mgaD1, mgaD1 + 0.2, mgaZw));
  mgaCw = mix(mgaCw * mgaGain * mgaShw, mgaCoreC, clamp(mgaZw / mgaDc, 0.0, 1.0) * 0.4);

  // --- composite, back to front (opaque layers) ---
  var mgaCol = mgaCc;
  var mgaE = mgaEc;
  var mgaHit = vec3<f32>(mgaHc.x, -mgaDc, mgaHc.y);
  var mgaRec = mix(0.06, 1.0, mgaStarK);
  mgaCol = mix(mgaCol, mgaCw, mgaWallK);
  mgaE = mgaE * (1.0 - mgaWallK);
  mgaHit = mix(mgaHit, vec3<f32>(mgaHw.x, -mgaZw, mgaHw.y), mgaWallK);
  mgaRec = mix(mgaRec, mix(0.08, 1.0, max(mgaTrim, mgaLedge)), mgaWallK);
  mgaCol = mix(mgaCol, mgaC3, mgaJcov);
  mgaE = mix(mgaE, mgaE3, mgaJcov);
  mgaHit = mix(mgaHit, vec3<f32>(mgaH3.x, -mgaD3, mgaH3.y), mgaJcov);
  mgaRec = mix(mgaRec, 0.9, mgaJcov);
  mgaCol = mix(mgaCol, mgaC2, mgaRcov);
  mgaE = mix(mgaE, mgaE2, mgaRcov);
  mgaHit = mix(mgaHit, vec3<f32>(mgaH2.x, -mgaD2, mgaH2.y), mgaRcov);
  mgaRec = mix(mgaRec, 0.55, mgaRcov);
  // far grazing glow: a 2-band amethyst pool under the gold layer (the flatter and farther the view, the more)
  let mgaPoolB = material.mgaPool.z * smoothstep(material.mgaPool.x - mgaFwG, material.mgaPool.x + mgaFwG, mgaGraze)
    + (1.0 - material.mgaPool.z) * smoothstep(material.mgaPool.y - mgaFwG, material.mgaPool.y + mgaFwG, mgaGraze);
  let mgaPoolK = mgaPoolB * mgaFarK;
  let mgaPoolC = mix(material.mgaAmethystDeep.rgb, material.mgaAmethyst.rgb, mgaPoolB) * material.mgaFar.z;
  mgaCol = mix(mgaCol, mgaC1, mgaGcov);
  mgaE = mix(mgaE, mgaE1, mgaGcov);
  mgaHit = mix(mgaHit, vec3<f32>(mgaH1.x, -mgaD1, mgaH1.y), mgaGcov);
  mgaRec = mix(mgaRec, 1.0, mgaGcov);

  // --- window reveal: the bars go on below the glass as dark stone down to barDepth ---
  let mgaR0 = length(mgaP.xz);
  let mgaIsMid = mgaR0 > mgaL0.y;
  let mgaIsOut = mgaR0 > mgaL0.w;
  let mgaBin = select(select(mgaL1.x, mgaL0.y, mgaIsMid), mgaL0.w, mgaIsOut);
  let mgaBout = select(select(mgaL0.x, mgaL0.z, mgaIsMid), mgaL1.y, mgaIsOut);
  let mgaTo = mgDiscExit(mgaP.xz, mgaDxz, mgaBout);
  let mgaTi = mgDiscEnter(mgaP.xz, mgaDxz, mgaBin);
  let mgaAp = atan2(mgaP.z, mgaP.x);
  let mgaLoA = mgaSectorLo(mgaAp, mgaL2.x, mgaL2.y);
  let mgaHiA = mgaLoA + MG_TAU / max(mgaL2.x, 1.0);
  let mgaLoB = mgaSectorLo(mgaAp, mgaL3.x, mgaL3.y);
  let mgaHiB = mgaLoB + MG_TAU / max(mgaL3.x, 1.0);
  let mgaUseB = mgaIsOut && mgaL3.x > 0.5;
  let mgaBLo = mgaUseB && mgaLoB > mgaLoA;
  let mgaBHi = mgaUseB && mgaHiB < mgaHiA;
  let mgaALo = select(mgaLoA, mgaLoB, mgaBLo);
  let mgaAHi = select(mgaHiA, mgaHiB, mgaBHi);
  let mgaSpOn = mgaL2.x > 0.5;
  let mgaTlo = select(1000000.0, mgaSlabT(mgaP.xz, mgaDxz, mgaALo, select(mgaL1.z, mgaL1.w, mgaBLo), 1.0), mgaSpOn);
  let mgaThi = select(1000000.0, mgaSlabT(mgaP.xz, mgaDxz, mgaAHi, select(mgaL1.z, mgaL1.w, mgaBHi), -1.0), mgaSpOn);
  let mgaTr = min(mgaTo, mgaTi);
  let mgaTs = min(mgaTlo, mgaThi);
  let mgaTx = min(mgaTr, mgaTs);
  let mgaSideK = mgAA(mgaTx - mgaBd, fwidth(mgaTx)) * step(0.001, mgaBd);
  let mgaXs = mgaP.xz + mgaDxz * mgaTx;
  let mgaNo = -mgaXs / max(length(mgaXs), 0.0001);
  var mgaNs = select(mgaNo, -mgaNo, mgaTi < mgaTo);
  mgaNs = select(mgaNs, vec2<f32>(-sin(mgaALo), cos(mgaALo)), mgaTs < mgaTr && mgaTlo <= mgaThi);
  mgaNs = select(mgaNs, vec2<f32>(sin(mgaAHi), -cos(mgaAHi)), mgaTs < mgaTr && mgaThi < mgaTlo);
  let mgaSideLit = smoothstep(-0.15, 0.15, dot(mgaNs, mgaLdir));
  let mgaSideDepth = clamp(mgaTx / max(mgaBd, 0.001), 0.0, 1.0);
  var mgaCs = material.mgaStoneTop.rgb * mix(0.4, 0.95, mgaSideLit) * (1.0 - 0.35 * mgaSideDepth) * mgaGain;
  mgaCs = mgaCs + material.mgaStoneTop.rgb * 0.6 * (1.0 - smoothstep(0.0, 0.03, mgaTx));
  mgaCol = mix(mgaCol, mgaCs, mgaSideK);
  mgaE = mgaE * (1.0 - mgaSideK);
  mgaHit = mix(mgaHit, vec3<f32>(mgaXs.x, -mgaTx, mgaXs.y), mgaSideK);
  mgaRec = mix(mgaRec, 0.08, mgaSideK);
  // the pool lies on the glazing: over everything below the glass; the visible gold shows through
  let mgaGoldVis = mgaGcov * (1.0 - mgaSideK);
  let mgaPoolOn = mgaPoolK * (1.0 - 0.75 * mgaGoldVis);
  mgaCol = mix(mgaCol, mgaPoolC, mgaPoolOn);
  mgaE = mgaE * (1.0 - mgaPoolK * (1.0 - mgaGoldVis));

  // --- ink picture (look-dev's line key): 0 = paper, 1 = ink. In the dungeon the ink picture is pale ink on navy paper,
  // so: navy paper everywhere, pale outlines of every visible form, pale fills only where the colour picture glows (the
  // star, the gold ticks, the jade tips). Same back-to-front order and coverages as above: fills
  // first (mix by coverage), then each form's outline on top (max), so upper layers hide the lines below. ---
  let mgaIw = material.mgaInk.x;
  let mgaGlowOn = material.mgaInk.z;
  let mgaFacetOn = material.mgaInk.w;
  // interior lines are lighter than the real lattice / rim / inlays (rim bit, full weight), deeper layers lighter
  // still, and all of them dim in far views: the real geometry leads, the pit recedes
  let mgaWi = material.mgaInkB.x * (1.0 - material.mgaInkB.y * mgaFarK);
  // core: the star and the carved rings
  let mgaFwQc = fwidth(mgaQc.x) + fwidth(mgaQc.y);
  var mgaInkV = max(mgaStarK * mgaGlowOn * 0.9, mgaLineK * (1.0 - smoothstep(0.02, 0.05, mgaFwQc)) * 0.6 * mgaWi);
  // wall: trim + ledge rings and the course joints (faded when small on screen); no lines below the deep line
  let mgaJd = min(mgaFz, mgaCh - mgaFz);
  let mgaJu = min(mgaFu, mgaBL - mgaFu);
  var mgaInkW = mgInkLine(mgaZw - 0.1, mgaFwZ, mgaIw);
  mgaInkW = max(mgaInkW, max(mgInkLine(mgaZw - mgaD1, mgaFwZ, mgaIw), mgInkLine(mgaZw - mgaD2, mgaFwZ, mgaIw)));
  mgaInkW = max(mgaInkW, mgAA(mgaJd - mgaIw * mgaFwZ, mgaFwZ) * (1.0 - smoothstep(0.015, 0.03, mgaFwZ)));
  mgaInkW = max(mgaInkW, mgAA(mgaJu - mgaIw * mgaFwArc, mgaFwArc) * (1.0 - smoothstep(0.05, 0.1, mgaFwArc)));
  mgaInkW = mgaInkW * (1.0 - mgAA(material.mgaInk.y - mgaZw, mgaFwZ)) * 0.65 * mgaWi;
  mgaInkV = mix(mgaInkV, mgaInkW, mgaWallK);
  // jade spires: the glowing tips, the facet axis close up, an outline
  let mgaFwQ3 = fwidth(mgaQ3.x) + fwidth(mgaQ3.y);
  let mgaFade3 = 1.0 - smoothstep(0.01, 0.025, mgaFwQ3);
  let mgaInkJf = max(step(0.5, mgaJ.z) * mgaGlowOn * 0.8, mgInkLine(mgaJ.y, fwidth(mgaJ.y), mgaIw * 0.7) * mgaFacetOn * 0.7 * mgaWi) * mgaFade3;
  mgaInkV = mix(mgaInkV, mgaInkJf, mgaJcov);
  mgaInkV = max(mgaInkV, mgInkLine(mgaJ.x, fwidth(mgaJ.x), mgaIw) * (1.0 - smoothstep(0.03, 0.06, mgaFwQ3)) * 0.7 * mgaWi);
  // amethyst rose: the facet axis close up, an outline
  let mgaFwQ2 = fwidth(mgaQ2.x) + fwidth(mgaQ2.y);
  let mgaInkRf = mgInkLine(mgaR2.y, fwidth(mgaR2.y), mgaIw * 0.7) * mgaFacetOn * (1.0 - smoothstep(0.015, 0.035, mgaFwQ2)) * 0.8 * mgaWi;
  mgaInkV = mix(mgaInkV, mgaInkRf, mgaRcov);
  mgaInkV = max(mgaInkV, mgInkLine(mgaR2.x, fwidth(mgaR2.x), mgaIw) * (1.0 - 0.6 * smoothstep(0.04, 0.08, mgaFwQ2)) * 0.8 * mgaWi);
  // gold astrolabe: the major ticks (they fade out small on screen); an outline
  mgaInkV = mix(mgaInkV, mgaTkK * mgaGlowOn * 0.8 * mgaWi, mgaGcov);
  mgaInkV = max(mgaInkV, mgInkLine(mgaG, fwidth(mgaG), mgaIw) * mgaWi);
  // window reveal: navy, a line along the bottom edge
  mgaInkV = mix(mgaInkV, 0.0, mgaSideK);
  mgaInkV = max(mgaInkV, mgInkLine(mgaTx - mgaBd, fwidth(mgaTx), mgaIw) * step(0.001, mgaBd) * 0.7 * mgaWi);
  // the real lattice edges (bars, hub, curb inner edge) on the glass side, ~1.5 px: only for a lattice WITHOUT the rim
  // bit (the rim bit draws them on the stone; both together double the line)
  let mgaDl0 = mgaLattice(mgaP.xz, mgaL0, mgaL1, mgaL2, mgaL3);
  let mgaFwL0 = fwidth(mgaDl0);
  mgaInkV = max(mgaInkV, mgAA(mgaDl0 - 2.0 * mgaIw * mgaFwL0, mgaFwL0) * material.mgaInkB.z);
  let mgaInkCov = clamp(mgaInkV, 0.0, 1.0);
`,
      lobePostLighting: /* wgsl */ `
  {
    // glass: a 2-band Fresnel sheen that reuses the rig-lit glass colour (finalColor from the light bit before this one)
    let mgaLitGlass = finalColor;
    let mgaSheen = (smoothstep(0.8 - mgaFwG, 0.8 + mgaFwG, mgaGraze) * 0.16
      + smoothstep(0.93 - mgaFwG, 0.93 + mgaFwG, mgaGraze) * 0.2) * material.mgaLook.y * (1.0 - 0.6 * mgaPoolK);
    let mgaSheenCol = mgaLitGlass * material.mgaLook.z + material.mgaSheenCol.rgb;
    var mgaOut = mix(mgCap(mgaCol), mgaSheenCol, mgaSheen) + mgaE * (1.0 - mgaSheen);
    // rune pulse (this bit overwrites the light bit's): world distance to the visible virtual hit -> it cascades down
    if (material.runePulse.w > 0.5) {
      let mgaPu = mgPulse(distance(mgaHit, material.runeOrigin.xyz - mgaC), material.runePulse * vec4<f32>(1.0, material.mgaPulse.w, 1.0, 1.0), material.mgaPulse.x);
      // look-dev's pulse colours: gold crest, amethyst tail, thin aqua lead; mode 1 (chest finale) = the crest only
      let mgaCrest = vec3<f32>(2.0, 1.35, 0.3);
      let mgaLeadC = vec3<f32>(0.04, 0.81, 0.53) * 0.9;
      let mgaM0 = select(1.0, 0.0, material.runeOrigin.w > 0.5);
      mgaOut += (mgaCrest * mgaPu.x * material.mgaPulse.z + (material.mgaTailCol.rgb * mgaPu.y * material.mgaPulse.y + mgaLeadC * mgaPu.z) * mgaM0)
        * material.runePulse.z * mgaRec;
    }
    finalColor = mgaOut;
  }
`,
      // the ink picture: look-dev's line key, LAST (nothing may add light after it); a hard select, never a mix
      end: /* wgsl */ `
  finalColor = select(finalColor, inkLineKey(mgaInkCov), inkMaskAt(input.vPosition) > 0.5);
`,
    },
  },
};

/** The post bits for an abyss material, in order: the ink mask (declares its fields), then the abyss bit (LAST). */
export const ABYSS_POST_BITS: ShaderBit[] = [inkMaskBit, abyssBit];

const rimBindings: Record<string, 'vec4<f32>'> = {
  mgrFrame: 'vec4<f32>', // (centre x, y, z, kind: 0 stone, 1 gold)
  mgrCurb: 'vec4<f32>', // (curb outer r, line half width px, star centre disc r, -)
  mgrLat0: 'vec4<f32>',
  mgrLat1: 'vec4<f32>',
  mgrLat2: 'vec4<f32>',
  mgrLat3: 'vec4<f32>',
  mgrG0: 'vec4<f32>',
  mgrG1: 'vec4<f32>',
  mgrG2: 'vec4<f32>',
  mgrG3: 'vec4<f32>',
  mgrG4: 'vec4<f32>',
};

/**
 * Ink-picture lines for architecture's REAL abyss meshes (the flush stone lattice + curb, the gold inlays). They are
 * flush (no depth step), so the ink filter draws nothing on them. This bit writes look-dev's line key there, LAST:
 * navy paper inside, a pale line ~1.5 px wide along each piece's edge (thin pieces read as one pale line). Colour
 * presets are untouched (it writes only where inkMaskAt > 0.5).
 */
export const abyssRimBit: ShaderBit = {
  name: 'sunlitMagicAbyssRim',
  requires: [magicCoreBit, abyssShapesBit, inkLineKeyBit],
  bindings: { material: rimBindings },
  gpu: {
    fragment: {
      material: /* wgsl */ `
  let mgrP = (input.vPosition - material.mgrFrame.xyz).xz;
  let mgrR = length(mgrP);
  let mgrIw = material.mgrCurb.y;
  // stone: the lattice bars, the hub and the curb ring (inside < 0); gold: the inlays
  let mgrDs = max(mgaLattice(mgrP, material.mgrLat0, material.mgrLat1, material.mgrLat2, material.mgrLat3), mgrR - material.mgrCurb.x);
  let mgrDg = mgaInlay(mgrP, material.mgrG0, material.mgrG1, material.mgrG2, material.mgrG3, material.mgrG4);
  let mgrGold = material.mgrFrame.w > 0.5;
  let mgrD = select(mgrDs, mgrDg.x, mgrGold);
  let mgrFw = fwidth(mgrD);
  let mgrFwR = fwidth(mgrR);
  // the bars' outlines go lighter when narrow on screen (far views: the gold line inside marks the bar); the curb (its
  // inner edge, the outer rim) and the gold stay at full weight
  let mgrOnCurb = smoothstep(material.mgrLat1.y - 0.06, material.mgrLat1.y - 0.02, mgrR);
  let mgrW = select(mix(1.0 - (1.0 - material.mgrCurb.w) * smoothstep(0.015, 0.04, mgrFw), 1.0, mgrOnCurb), 1.0, mgrGold);
  // a band ~1.5 px inside each piece's edge; pixels well outside the layout SDF (mesh vs layout mismatch) stay paper
  var mgrInkCov = mgAA(-mgrD - 2.0 * mgrIw * mgrFw, mgrFw) * mgAA(mgrD - mgrFw, mgrFw) * mgrW;
  // the curb ticks (gold): fade out when small on screen
  let mgrFwT = fwidth(mgrDg.y);
  mgrInkCov = max(mgrInkCov, mgAA(-mgrDg.y - 2.0 * mgrIw * mgrFwT, mgrFwT) * mgAA(mgrDg.y - mgrFwT, mgrFwT) * (1.0 - smoothstep(0.008, 0.02, mgrFwT)) * select(0.0, 1.0, mgrGold));
  // the boss's raised centre disc (gold)
  mgrInkCov = max(mgrInkCov, mgInkLine(mgrR - material.mgrCurb.z, mgrFwR, mgrIw) * select(0.0, 1.0, mgrGold));
`,
      end: /* wgsl */ `
  finalColor = select(finalColor, inkLineKey(mgrInkCov), inkMaskAt(input.vPosition) > 0.5);
`,
    },
  },
};

/** The post bits for architecture's abyss stone or gold material: the ink mask, then the rim bit (LAST). */
export const ABYSS_RIM_POST_BITS: ShaderBit[] = [inkMaskBit, abyssRimBit];

/** Architecture's lattice layout (docs/board/magic.md 5A): metres, spoke phase in RADIANS. */
export interface AbyssLattice {
  rings: ReadonlyArray<readonly [number, number]>;
  hub: number;
  curbIn: number;
  spokes: ReadonlyArray<{ count: number; phase: number; halfWidth: number; r0: number; r1: number }>;
  barDepth: number;
}

export interface AbyssOptions {
  /** World position of the glass top at the circle centre. */
  centre: readonly [number, number, number];
  glassRadius?: number;
  shaftRadius?: number;
  depth?: number;
  /** The real lattice (shadows + the window reveal). null = no lattice terms. */
  lattice?: AbyssLattice | null;
}

/** Tuning (defaults below; `__sunlitMagic.tune('abyss', {...})`). Colours are display hex. */
export interface AbyssTuning {
  eta: number;
  layers: [number, number, number];
  /** rad/s: gold, amethyst, jade, core. */
  speeds: [number, number, number, number];
  courseH: number;
  light: [number, number, number];
  shadow: number;
  lightGain: number;
  sheen: number;
  reflect: number;
  emisGold: number;
  emisJade: number;
  glowAmethyst: number;
  glowCore: number;
  pulseTail: number;
  pulseTailGain: number;
  pulseCrest: number;
  /** Crest width as a share of the floor pulse width (narrower = a crisper cascade). */
  pulseWidth: number;
  /** Far view: camera distance to the centre where the pool + limb emission start / are full (m). */
  far: [number, number];
  poolGain: number;
  /** Grazing (1 - |view.y|) of the pool's two bands, and band 1's level. */
  poolGraze: [number, number];
  poolLow: number;
  emisLimb: number;
  /** Ink picture: line half width (px), no lines below this depth (m), pale glow fills, facet lines. */
  inkLine: number;
  inkDeep: number;
  inkGlow: boolean;
  inkFacets: boolean;
  /** Interior line weight (the rim bit's real lines are 1), far dimming (x farK), glass-side lattice edge. */
  inkInterior: number;
  inkFarDim: number;
  inkLatticeEdge: boolean;
  /** Rim bit: stone outline weight when the bar is narrow on screen. */
  inkStoneNarrow: number;
  colours: Record<(typeof COLOUR_FIELDS)[number], [number, number]>;
}

/** Colour = [display hex, linear scale]. */
export const ABYSS_TUNING: AbyssTuning = {
  eta: 0.85,
  layers: [0.6, 1.6, 2.8],
  speeds: [0.11, -0.06, 0.24, 0.02],
  courseH: 0.42,
  light: [0.5, 1.0, -0.3],
  shadow: 0.6,
  lightGain: 1.0,
  sheen: 1.0,
  reflect: 1.6,
  emisGold: 2.4,
  emisJade: 2.6,
  glowAmethyst: 0.22,
  glowCore: 1.6,
  pulseTail: 3.0,
  pulseTailGain: 0.45,
  pulseCrest: 0.85,
  pulseWidth: 0.55,
  far: [8.0, 14.0],
  poolGain: 1.15,
  poolGraze: [0.62, 0.8],
  poolLow: 0.6,
  emisLimb: 2.4,
  inkLine: 0.75,
  inkDeep: 2.8,
  inkGlow: true,
  inkFacets: true,
  inkInterior: 0.8,
  inkFarDim: 0.4,
  inkLatticeEdge: false,
  inkStoneNarrow: 0.45,
  colours: {
    mgaGold: [MAGIC_HEX.gold, 0.85],
    mgaGoldDeep: [MAGIC_HEX.goldDeep, 0.8],
    mgaGoldHi: [MAGIC_HEX.emberGold, 1.0],
    mgaTick: [0xffb040, 1.0],
    mgaAmethyst: [MAGIC_HEX.amethyst, 0.8],
    mgaAmethystDeep: [MAGIC_HEX.amethystDeep, 0.7],
    mgaJade: [MAGIC_HEX.jade, 0.85],
    mgaStoneTop: [0x4652a8, 1.0],
    mgaStoneDeep: [MAGIC_HEX.abyssStone, 0.8],
    mgaCore: [MAGIC_HEX.abyssDeep, 1.0],
    mgaSheenCol: [0x9aa0d8, 0.06],
    mgaTailCol: [MAGIC_HEX.amethyst, 1.3],
  },
};

const live = new Map<ToonMaterial, AbyssOptions>();

function latticeUniforms(l: AbyssLattice | null | undefined, shaftR: number): Record<string, Vec4> {
  if (!l) {
    // no lattice: rings / hub / spokes never hit; the curb (outside the shaft) still shades the wall top
    return { mgaLat0: [-3, -2.9, -3, -2.9], mgaLat1: [-1, shaftR, -1, -1], mgaLat2: [0, 0, 0, 0], mgaLat3: [0, 0, 0, 0] };
  }
  const r0 = l.rings[0] ?? [-3, -2.9];
  const r1 = l.rings[1] ?? [-3, -2.9];
  const a = l.spokes[0];
  const b = l.spokes[1];
  return {
    mgaLat0: [r0[0], r0[1], r1[0], r1[1]],
    mgaLat1: [l.hub, l.curbIn, a ? a.halfWidth : -1, b ? b.halfWidth : -1],
    mgaLat2: a ? [a.count, a.phase, a.r0, a.r1] : [0, 0, 0, 0],
    mgaLat3: b ? [b.count, b.phase, b.r0, b.r1] : [0, 0, 0, 0],
  };
}

function write(m: ToonMaterial, o: AbyssOptions): void {
  const t = ABYSS_TUNING;
  const glassR = o.glassRadius ?? 4.46;
  const shaftR = o.shaftRadius ?? 4.4;
  const depth = o.depth ?? 4.2;
  m.data.mgaFrame = [o.centre[0], o.centre[1], o.centre[2], glassR];
  m.data.mgaShape = [shaftR, depth, t.eta, o.lattice ? o.lattice.barDepth : 0];
  m.data.mgaDepth = [t.layers[0], t.layers[1], t.layers[2], t.courseH];
  m.data.mgaLight = [t.light[0], t.light[1], t.light[2], t.shadow];
  m.data.mgaLook = [t.lightGain, t.sheen, t.reflect, shaftR / 4.4];
  m.data.mgaEmis = [t.emisGold, t.emisJade, t.glowAmethyst, t.glowCore];
  m.data.mgaPulse = [t.pulseTail, t.pulseTailGain, t.pulseCrest, t.pulseWidth];
  m.data.mgaFar = [t.far[0], t.far[1], t.poolGain, t.emisLimb];
  m.data.mgaPool = [t.poolGraze[0], t.poolGraze[1], t.poolLow, 0];
  m.data.mgaInk = [t.inkLine, t.inkDeep, t.inkGlow ? 1 : 0, t.inkFacets ? 1 : 0];
  m.data.mgaInkB = [t.inkInterior, t.inkFarDim, t.inkLatticeEdge ? 1 : 0, 0];
  for (const [k, v] of Object.entries(latticeUniforms(o.lattice, shaftR))) m.data[k] = v;
  for (const c of COLOUR_FIELDS) {
    const [hex, scale] = t.colours[c];
    m.data[c] = linScaled(hex, scale);
  }
}

function spin(m: ToonMaterial, time: number): void {
  const s = ABYSS_TUNING.speeds;
  m.data.mgaSpin = [time * s[0], time * s[1], time * s[2], time * s[3]];
}

registerLookTicker((time) => {
  for (const m of live.keys()) {
    if (!m.data) {
      live.delete(m);
      continue;
    }
    spin(m, time);
  }
});

registerMagicKind('abyss', {
  count: () => live.size,
  tune: (p) => {
    if (p) {
      const { colours, ...rest } = p as Partial<AbyssTuning>;
      Object.assign(ABYSS_TUNING, rest);
      if (colours) Object.assign(ABYSS_TUNING.colours, colours);
      for (const [m, o] of live) write(m, o);
      for (const [m, o] of liveRim) writeRim(m, o);
    }
    return JSON.parse(JSON.stringify(ABYSS_TUNING));
  },
});

/**
 * Writes the abyss uniforms, registers the material with the ink mask and the look clock (the layers turn), and with
 * the dev hook. Call once after building the material with `postBits: ABYSS_POST_BITS`. Returns the material.
 */
export function setupAbyss(m: ToonMaterial, opts: AbyssOptions): ToonMaterial {
  live.set(m, { ...opts });
  write(m, opts);
  spin(m, getLookTime());
  registerInkMaskMaterial(m);
  return m;
}

/** Architecture's gold inlay layout (metres, phase in radians); defaults = `ABYSS` in nave/abyss.ts on 2026-12-04. */
export interface AbyssInlays {
  curbRing: readonly [number, number];
  ringLineCentres: readonly [number, number];
  ringLineHalf: number;
  spokeLine: { halfWidth: number; r0: number; r1: number };
  ticks: { count: number; majorCount: number; minor: readonly [number, number, number]; major: readonly [number, number, number] };
  star: { r: number; rIn: number; disc: number };
  phase: number;
}

export const ABYSS_INLAYS_DEFAULT: AbyssInlays = {
  curbRing: [4.6, 4.7],
  ringLineCentres: [1.22, 3.0],
  ringLineHalf: 0.022,
  spokeLine: { halfWidth: 0.026, r0: 0.58, r1: 4.4 },
  ticks: { count: 32, majorCount: 8, minor: [4.74, 4.86, 0.012], major: [4.71, 4.92, 0.024] },
  star: { r: 0.62, rIn: 0.24, disc: 0.1 },
  phase: 0,
};

export interface AbyssRimOptions {
  /** World position of the circle centre (the same `centre` as setupAbyss; only x and z are used). */
  centre: readonly [number, number, number];
  kind: 'stone' | 'gold';
  /** Stone: the lattice footprint (`abyssLatticeLayout()`) and the curb's outer radius. */
  lattice: AbyssLattice;
  curbOuter: number;
  /** Gold: the inlay layout (default: ABYSS_INLAYS_DEFAULT). */
  inlays?: AbyssInlays;
}

const liveRim = new Map<ToonMaterial, AbyssRimOptions>();

function writeRim(m: ToonMaterial, o: AbyssRimOptions): void {
  const g = o.inlays ?? ABYSS_INLAYS_DEFAULT;
  m.data.mgrFrame = [o.centre[0], o.centre[1], o.centre[2], o.kind === 'gold' ? 1 : 0];
  m.data.mgrCurb = [o.curbOuter, ABYSS_TUNING.inkLine, g.star.disc, ABYSS_TUNING.inkStoneNarrow];
  const lat = latticeUniforms(o.lattice, 4.4);
  m.data.mgrLat0 = lat.mgaLat0;
  m.data.mgrLat1 = lat.mgaLat1;
  m.data.mgrLat2 = lat.mgaLat2;
  m.data.mgrLat3 = lat.mgaLat3;
  m.data.mgrG0 = [g.curbRing[0], g.curbRing[1], g.ringLineHalf, g.spokeLine.halfWidth];
  m.data.mgrG1 = [g.ringLineCentres[0], g.ringLineCentres[1], g.spokeLine.r0, g.spokeLine.r1];
  m.data.mgrG2 = [g.ticks.count, g.ticks.majorCount, g.ticks.minor[0], g.ticks.minor[1]];
  m.data.mgrG3 = [g.ticks.minor[2], g.ticks.major[0], g.ticks.major[1], g.ticks.major[2]];
  m.data.mgrG4 = [g.star.r, g.star.rIn, 0, g.phase];
}

/**
 * Ink-picture lines on architecture's real abyss stone or gold mesh. Build that material with
 * `postBits: ABYSS_RIM_POST_BITS` (LAST), then call this once. Colour presets are unchanged.
 */
export function setupAbyssRim(m: ToonMaterial, opts: AbyssRimOptions): ToonMaterial {
  liveRim.set(m, { ...opts });
  writeRim(m, opts);
  registerInkMaskMaterial(m);
  return m;
}

/** Linear colour of a tuning entry (dev / docs). */
export function abyssColour(c: (typeof COLOUR_FIELDS)[number]): Vec4 {
  const [hex, s] = ABYSS_TUNING.colours[c];
  const v = lin(hex);
  return [v[0] * s, v[1] * s, v[2] * s, 1];
}
