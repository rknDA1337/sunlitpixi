import type { Geometry3D, Material3D, ShaderBit } from '@pixi/3d';
import { INK_EDGE_BITS, setupInkEdge } from '../inkEdge';
import { SLICE } from './sliceFlag';
import { SLICE_LOOK, SLICE_SUN_DIR } from './sliceLook';
import { sliceTex } from './texLoad';
import { makePbrTriplanar } from './triplanar';
import { vcLumaPct } from './vcRef';
import { archTex } from './archTex';
import { linK, makeArchUv } from './archUv';

/**
 * Slice windmill materials (owner: arch-8, wave 8; `?slice=1` only, called from windmill.ts behind SLICE.on).
 * - stone (tower ashlar, plinth, ruin ring, rubble, corbels): the PBR portal arch's stone (AmbientCG Rock043L,
 *   pbr-8's makePbrTriplanar, 'tone' rule on the toon COLOR_0), so the mill and the arch read as one masonry family.
 *   archStoneVcBit (before the kit bit) warms the cool toon grey toward buff limestone and turns the dark joint core
 *   into a warm mortar (Neon w8 r1: no black grid, no green joints); archGroundBit (after it) roots the base.
 * - timber (gallery, railing, frame, door, hood) + sail lattice: rough_wood, UV grain along each piece (archUv.ts).
 *   The cream plaster panels in the timber mesh take the stucco branch (warm lime, never cold white).
 * - roof (clay tiles, eave, finial): clay_floor_001 on each modelled tile (UV per tile), terracotta, crevice moss.
 * - sail cloth: hessian_380 canvas, warm linen, back-lit transmission in the sun colour.
 * Ink edges (look-dev's inkEdgeBit, COLOR_0 alpha) ride on the stone, timber and roof as on the toon mill (ink
 * picture only: their colour-picture strength is 0).
 */
export interface ArchMillMaterials {
  stone: Material3D;
  timber: Material3D;
  roof: Material3D;
  frame: Material3D;
  cloth: Material3D;
}

/**
 * Terrain under a landmark (least squares fit, the caller samples it): y = y0 + bx dx + bz dz + qa dx^2 + qc dz^2 +
 * qe dx dz, dx = x - x0, dz = z - z0. The quadratic terms (r2) follow a mound or a hollow; the shader clamps their
 * offsets to the fit radius r, so they never run away outside the sampled disc.
 */
export interface GroundPlane {
  x0: number;
  z0: number;
  y0: number;
  bx: number;
  bz: number;
  qa?: number;
  qc?: number;
  qe?: number;
  r?: number;
}

const MOSS = 0x7a8c3c;
const MILL_INK_EDGE_PX = 4;

/** Before the kit bit: COLOR_0 tint (warm buff) + the dark joint core -> warm mortar. */
export const archStoneVcBit: ShaderBit = {
  name: 'archStoneVc',
  bindings: { material: { asTint: 'vec4<f32>', asMortar: 'vec4<f32>' } },
  gpu: {
    fragment: {
      material: /* wgsl */ `
  {
    let asL = dot(albedo, vec3<f32>(0.2126, 0.7152, 0.0722));
    let asCore = 1.0 - smoothstep(material.asMortar.w, material.asMortar.w + 0.04, asL);
    albedo = mix(albedo * material.asTint.rgb, material.asMortar.rgb, asCore * material.asTint.w);
  }
`,
    },
  },
};

/**
 * After the kit bit: a damp, mossy foot. Height above the fitted terrain h: albedo x mix(dark, 1) over 0..ramp m, moss
 * up to `moss` at the foot (value noise breaks the line), not on down-facing faces. agPlane2.w = 1: vertices with
 * COLOR_0 alpha < ~0.75 (the camp's metal key) stay clean (no damp moss on the copper pot). agShape.x = hold: the
 * full damp holds over the lowest `hold` of the ramp, then fades (r3: a soft 0..ramp ease did not read as a band).
 */
export const archGroundBit: ShaderBit = {
  name: 'archGround',
  bindings: { material: { agPlane: 'vec4<f32>', agPlane2: 'vec4<f32>', agMoss: 'vec4<f32>', agQuad: 'vec4<f32>', agShape: 'vec4<f32>' } },
  gpu: {
    fragment: {
      material: /* wgsl */ `
  {
    let agP = input.vPosition;
    let agD = vec2<f32>(agP.x - material.agPlane.x, agP.z - material.agPlane.y);
    let agQ = clamp(agD, vec2<f32>(-material.agQuad.w), vec2<f32>(material.agQuad.w));
    let agY = material.agPlane.z + material.agPlane.w * agD.x + material.agPlane2.x * agD.y
      + material.agQuad.x * agQ.x * agQ.x + material.agQuad.y * agQ.y * agQ.y + material.agQuad.z * agQ.x * agQ.y;
    // smooth noise (sum of skewed sines, 0..1) breaks the foot line without cells
    let agN = 0.5 + 0.25 * sin(agP.x * 2.3 + agP.z * 1.7 + agP.y * 0.9) + 0.25 * sin(agP.z * 3.1 - agP.x * 1.3 + agP.y * 2.2);
    let agH = agP.y - agY + (agN - 0.5) * 0.18;
    let agK = (1.0 - smoothstep(material.agPlane2.y * material.agShape.x, material.agPlane2.y, agH)) * mix(1.0, smoothstep(0.6, 0.9, input.vColor.a), material.agPlane2.w);
    albedo *= mix(1.0, material.agPlane2.z, agK);
    let agM = agK * material.agMoss.w * smoothstep(-0.3, 0.2, normal.y) * smoothstep(0.25, 0.6, agN * 0.6 + 0.4 * agK);
    albedo = mix(albedo, material.agMoss.rgb * (0.8 + 0.4 * agN), agM);
  }
`,
    },
  },
};

/** Writes the ground-bit data: terrain fit, ramp height (m), foot darkening, moss colour + amount, metal-key guard. */
export function writeArchGround(
  m: Material3D,
  g: GroundPlane,
  o: { ramp?: number; dark?: number; moss?: number; color?: number; keepMetal?: boolean; hold?: number } = {},
): void {
  const mc = linK(o.color ?? MOSS);
  m.data.agPlane = [g.x0, g.z0, g.y0, g.bx];
  m.data.agPlane2 = [g.bz, o.ramp ?? 0.65, o.dark ?? 0.72, o.keepMetal ? 1 : 0];
  m.data.agMoss = [mc[0], mc[1], mc[2], o.moss ?? 0.85];
  m.data.agQuad = [g.qa ?? 0, g.qc ?? 0, g.qe ?? 0, g.r ?? 0];
  m.data.agShape = [o.hold ?? 0, 0, 0, 0];
}

export function makeArchMillMaterials(stoneGeo: Geometry3D, ground: GroundPlane): ArchMillMaterials {
  const stone = makePbrTriplanar({
    label: 'mill-stone',
    texA: sliceTex('stoneA'),
    texB: sliceTex('stoneB'),
    scale: 0.85,
    sharpness: 6,
    // lead w8 r2: weathered buff limestone, not a speckled granite scan: less AO, contrast and texture detail; the
    // course shapes, the warm mortar and the groove carry the read
    aoStrength: 0.75,
    grade: { sat: 0.45, value: 1.0, contrast: 0.7 },
    // (moss on the ledges and the copes only: at 0.55 every rubble top went green)
    moss: { amount: 0.4, color: MOSS, upStart: 0.55, upEnd: 0.9, heightBias: 1.2, noiseScale: 1.5 },
    detail: { freq: 4.7, strength: 0.14, fadeNear: 3, fadeFar: 9 },
    vc: { mode: 'tone', ref: vcLumaPct(stoneGeo, 0.9, 0.55), detail: 0.5, hueK: 0.1 },
    wear: { weather: 0.15, weatherFreq: 0.6, edge: 0.2, edgeCurv: [10, 40], crevMoss: 0.12, groove: 0.5 },
    pom: { depth: 0.018, fadeNear: 12, fadeFar: 24, sun: SLICE_SUN_DIR },
    vertexColors: true,
    family: 'stone',
    outline: true,
    preBits: [archStoneVcBit],
    extraBits: [archGroundBit],
    postBits: INK_EDGE_BITS,
  });
  // warm buff limestone: lead w8 r2 target = lit tower luma within ~5 % of the lit arch, b/r at or below the arch's
  // (a2 summer: 0.89, b/r 0.98 vs 0.92; c0 with [1.28, 1.1, 0.92]: 0.935, b/r 1.07 vs 1.00 under the new summer tint:
  // the grass bounce greens the tower). Tint luma +17 % linear, G/R 0.81, b/r 0.63.
  // Mortar #625B50, core = COLOR_0 luminance under 0.1 (the hazed dark core ~0.06-0.09)
  const mo = linK(0x625b50);
  // autumn (lead w8, c1: b/r 0.637 vs the arch's 0.767 = warmer than the arch under the golden hour): R x0.85,
  // B x1.25 (luma kept, b/r x1.47 linear ~ x1.19 display) so tower and arch read as one stone in both seasons
  stone.data.asTint = SLICE.season === 'autumn' ? [1.2, 1.144, 1.104, 1] : [1.41, 1.144, 0.883, 1];
  stone.data.asMortar = [mo[0], mo[1], mo[2], 0.1];
  // the foot ramp (Neon w8 r1: 0.65 m, x0.72, moss 0.85) covered whole rubble blocks: same ramp, x0.8, moss 0.5 in
  // patches, so the ruin ring and the steps read as the tower's stone
  writeArchGround(stone, ground, { ramp: 0.65, dark: 0.8, moss: 0.5 });
  const timber = makeArchUv({
    label: 'mill-timber',
    texA: archTex('woodA'),
    texB: archTex('woodB'),
    scale: 0.9,
    normalStrength: 1.3,
    aoStrength: 0.9,
    roughAdd: 0.25,
    grade: { sat: 0.5, contrast: 1.1 },
    tone: { detail: 0.85, hueK: 0.15, sat: 1.1 },
    // oak #6B4C32 (from the toon 0x7A4E2D): the grey weathered texture already pulls it there; a2 read too grey
    tint: [1.0, 0.97, 0.9],
    wear: { weather: 0.15, weatherFreq: 0.8, edge: 0.22, edgeCurv: [14, 50], groove: 0.5 },
    // warm weathered lime #D8CEBC (from the toon cream 0xF3EAD2), never cold white
    plaster: { lo: 0.2, hi: 0.32, noise: 0.09, rough: 0.86, tint: [0.77, 0.75, 0.78] },
    family: 'bark',
    outline: true,
    postBits: INK_EDGE_BITS,
  });
  const roof = makeArchUv({
    label: 'mill-roof',
    texA: archTex('clayA'),
    texB: archTex('clayB'),
    scale: 1.6,
    normalStrength: 1.1,
    aoStrength: 0.65,
    roughMul: 0.9,
    grade: { sat: 0.6, contrast: 1.05 },
    tone: { detail: 0.6, hueK: 0.1, sat: 1.15 },
    // terracotta #9C3D32 in both seasons (lead w8 r2: a2 read dark maroon): value and saturation up from round 2
    tint: [0.95, 0.82, 0.8],
    wear: { weather: 0.18, weatherFreq: 1.1, edge: 0.3, edgeCurv: [20, 70], groove: 0.45 },
    moss: { amount: 0.45, color: 0x6e7e38, upStart: 0.3, upEnd: 0.75, heightBias: 1.4, rough: 0.9 },
    family: 'stone',
    outline: true,
    postBits: INK_EDGE_BITS,
  });
  for (const m of [stone, timber, roof]) setupInkEdge(m as never, { widthPx: MILL_INK_EDGE_PX });
  const frame = makeArchUv({
    label: 'mill-sail-frame',
    texA: archTex('woodA'),
    texB: archTex('woodB'),
    scale: 1.1,
    normalStrength: 1.2,
    aoStrength: 0.8,
    roughAdd: 0.25,
    grade: { sat: 0.5, contrast: 1.1 },
    tone: { detail: 0.8, hueK: 0.15, sat: 1.1 },
    tint: [1.0, 0.97, 0.9],
    wear: { weather: 0.12, weatherFreq: 1.0, edge: 0.15, edgeCurv: [20, 70], groove: 0.4 },
    family: 'bark',
    outline: false,
  });
  const sun = SLICE_LOOK.lightsMeadow;
  const cloth = makeArchUv({
    label: 'mill-sail-cloth',
    texA: archTex('clothA'),
    texB: archTex('clothB'),
    scale: 1.5,
    normalStrength: 0.9,
    aoStrength: 0.6,
    roughAdd: 0.31,
    grade: { sat: 0.4, contrast: 1.0 },
    tone: { detail: 0.55, hueK: 0.06, sat: 1.0 },
    // warm linen #DFD0B2 (from the toon cream 0xF3EAD2; a2 read a shade dark)
    tint: [0.9, 0.85, 0.76],
    wear: { weather: 0.14, weatherFreq: 0.9, groove: 0.25 },
    trans: { color: linK(sun.sunColor, sun.sunIntensity), strength: 0.25, sun: SLICE_SUN_DIR },
    family: 'stone',
    outline: false,
  });
  return { stone, timber, roof, frame, cloth };
}
