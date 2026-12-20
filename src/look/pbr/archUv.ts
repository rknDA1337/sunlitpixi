import { Material3D } from '@pixi/3d';
import type { ShaderBit } from '@pixi/3d';
import type { Texture } from 'pixi.js';
import { Color } from 'pixi.js';
import { probeMaterial } from '../gi/probes/probeLook';
import { SLICE } from './sliceFlag';
import { applyPbrLight, pbrLightGiBit, type PbrLightOptions } from './pbrLight';
import { texMeanLin } from './texLoad';

/**
 * makeArchUv (owner: arch-8, wave 8): a UV-mapped slice PBR Material3D for the landmark parts that move or that need
 * the grain to follow the piece (sail lattice + cloth turn with the hub, beams, planks, roof tiles). The GLB carries
 * TEXCOORD_0 in metres (tools/blender/landmarks/windmill.py --uv: v = the element's grain axis, a random offset per
 * element). Same packed sets and conventions as pbr-8's triplanar kit (texLoad.ts: A = albedo + height, B = GL normal
 * xy + rough + AO) and the same 'tone' vertex rule: albedo = COLOR_0 (toon hue, level, baked AO) x (texture luminance
 * / its graded mean) ^ detail, hueK mixes the texture chroma, sat = saturation of the result.
 * - normal: cotangent frame from screen derivatives (no tangent attribute needed), GL green = image up = -v.
 * - wear: low-frequency weathering (value), worn edges by curvature, grooves (texture AO into the albedo).
 * - plaster: vertex colours with a high minimum channel (the cream infill panels in the timber mesh) drop the grain
 *   for a flat stucco value noise and a matt roughness.
 * - trans (cloth): back-lit transmission after the light bit, sun colour x albedo x (sun behind the face) x a forward
 *   scatter lobe toward the sun.
 * The main data field is named `ptA` on purpose: probeVoxels.ts bakes a non-toon slice material into the GI grid only
 * when `data.ptA` is set (pbr-7's hook), so these parts keep occluding and bouncing.
 * Light: pbrLightGiBit (toon light units, lift, lit ambient cut, GI probes, soft cap), as every slice PBR surface.
 */
export interface ArchUvOptions {
  label: string;
  texA: Texture;
  texB: Texture;
  /** texture repeats per metre of UV */
  scale: number;
  normalStrength?: number;
  aoStrength?: number;
  roughMul?: number;
  roughAdd?: number;
  grade?: { sat?: number; value?: number; contrast?: number };
  /** 'tone' rule: detail = luminance power, hueK = texture chroma mix, sat = saturation of the result (1 = the toon's) */
  tone?: { detail?: number; hueK?: number; sat?: number };
  wear?: { weather?: number; weatherFreq?: number; edge?: number; edgeCurv?: [number, number]; groove?: number };
  /** plaster mask: min vertex channel (linear) lo..hi -> stucco (value noise amount, roughness, linear tint) */
  plaster?: { lo: number; hi: number; noise?: number; rough?: number; tint?: [number, number, number] };
  /** linear multiplier on the result (not plaster): moves the toon COLOR_0 onto a target hue (Neon w8 r1 hexes) */
  tint?: [number, number, number];
  /** moss in the texture's low areas on up-facing parts (roof crevices) */
  moss?: { amount: number; color: number; upStart?: number; upEnd?: number; heightBias?: number; rough?: number };
  /** cloth transmission: linear rgb (sun colour x intensity) + strength, toward-sun unit vector */
  trans?: { color: [number, number, number]; strength: number; sun: readonly [number, number, number] };
  light?: PbrLightOptions;
  /** texture coordinates (metres) from aColor1.xy instead of TEXCOORD_0 (pennants / wind sock: their uv drives the flutter) */
  restUv?: boolean;
  doubleSided?: boolean;
  family?: string;
  outline?: boolean;
  extraBits?: ShaderBit[];
  postBits?: ShaderBit[];
}

const HEADER = /* wgsl */ `
fn auHash3(p: vec3<f32>) -> f32 {
  var q = fract(p * 0.1031);
  q += dot(q, q.yzx + 33.33);
  return fract((q.x + q.y) * q.z);
}
fn auNoise3(p: vec3<f32>) -> f32 {
  let i = floor(p);
  let f = fract(p);
  let u = f * f * (3.0 - 2.0 * f);
  let a = mix(mix(auHash3(i), auHash3(i + vec3<f32>(1.0, 0.0, 0.0)), u.x),
              mix(auHash3(i + vec3<f32>(0.0, 1.0, 0.0)), auHash3(i + vec3<f32>(1.0, 1.0, 0.0)), u.x), u.y);
  let b = mix(mix(auHash3(i + vec3<f32>(0.0, 0.0, 1.0)), auHash3(i + vec3<f32>(1.0, 0.0, 1.0)), u.x),
              mix(auHash3(i + vec3<f32>(0.0, 1.0, 1.0)), auHash3(i + vec3<f32>(1.0, 1.0, 1.0)), u.x), u.y);
  return mix(a, b, u.z);
}
`;

const MATERIAL = /* wgsl */ `
  {
    let auW3 = vec3<f32>(0.2126, 0.7152, 0.0722);
    let auVc = albedo;
    let auP = input.vPosition;
    let auUv = input.vUV * material.ptA.x;
    let auN0 = normalize(normal);
    let auTa = sampleAuA(auUv);
    let auTb = sampleAuB(auUv);
    // grade (display space), then linear
    let auS = auTa.rgb;
    let auSL = dot(auS, auW3);
    var auG = mix(vec3<f32>(auSL), auS, material.auGrade.x);
    auG = max(mix(vec3<f32>(0.45), auG, material.auGrade.z), vec3<f32>(0.0)) * material.auGrade.y;
    let auLin = pow(max(auG, vec3<f32>(0.0)), vec3<f32>(2.2));
    // tone rule (auMisc.x = 1 / the graded texture mean luminance)
    let auTL = dot(auLin, auW3);
    let auDet = pow(max(auTL * material.auMisc.x, 0.0), material.auVc.y);
    let auHue = auLin / max(auTL, 1e-4);
    var auAlb = auVc * auDet * mix(vec3<f32>(1.0), auHue, material.auVc.z);
    auAlb = max(mix(vec3<f32>(dot(auAlb, auW3)), auAlb, material.auVc.w), vec3<f32>(0.0));
    // plaster: high minimum vertex channel -> stucco value noise, no grain
    let auMinC = min(auVc.r, min(auVc.g, auVc.b));
    let auPl = smoothstep(material.auPl.x, material.auPl.y, auMinC);
    let auStu = 1.0 + material.auPl.z * ((auNoise3(auP * 7.0) - 0.5) * 1.4 + (auNoise3(auP * 23.0 + vec3<f32>(4.1, 2.7, 9.3)) - 0.5) * 0.8);
    auAlb = mix(auAlb * material.auTint.rgb, auVc * auStu * material.auPlTint.rgb, auPl);
    // wear: weathering patches, worn edges (curvature = 1 / radius), grooves (texture AO)
    let auWx = auNoise3(auP * material.auWear.y) * 0.65 + auNoise3(auP * material.auWear.y * 2.7 + vec3<f32>(3.1, 7.3, 1.9)) * 0.35;
    auAlb *= 1.0 + material.auWear.x * (auWx - 0.5) * 2.0;
    let auCurv = length(fwidth(auN0)) / max(length(fwidth(auP)), 1e-5);
    auAlb *= 1.0 + material.auMisc.z * smoothstep(material.auWear.z, material.auWear.w, auCurv) * (1.0 - auPl);
    auAlb *= mix(1.0, auTb.w, material.auMisc.w * (1.0 - auPl));
    // moss: up-facing, value noise + the texture's low areas (crevices), never on plaster
    let auMn = auNoise3(auP * 1.6);
    let auMn2 = auNoise3(auP * 6.1 + vec3<f32>(5.2, 1.3, 7.7));
    let auUpM = smoothstep(material.auMoss.y, material.auMoss.z, auN0.y);
    let auMossK = auUpM * smoothstep(0.45, 0.62, auMn * 0.7 + auMn2 * 0.3 + (0.5 - auTa.a) * material.auMoss.w) * material.auMoss.x * (1.0 - auPl);
    auAlb = mix(auAlb, material.auMossCol.rgb * (0.75 + 0.5 * auMn2), auMossK);
    // normal: cotangent frame from screen derivatives; GL green = image up = -v
    let auDp1 = dpdx(auP);
    let auDp2 = dpdy(auP);
    let auDuv1 = dpdx(auUv);
    let auDuv2 = dpdy(auUv);
    let auDp2p = cross(auDp2, auN0);
    let auDp1p = cross(auN0, auDp1);
    let auT = auDp2p * auDuv1.x + auDp1p * auDuv2.x;
    let auB = auDp2p * auDuv1.y + auDp1p * auDuv2.y;
    let auInv = inverseSqrt(max(max(dot(auT, auT), dot(auB, auB)), 1e-20));
    let auK = material.ptA.y * (1.0 - 0.75 * auPl);
    let auXy = (auTb.xy * 2.0 - 1.0) * auK;
    let auTn = vec3<f32>(auXy, sqrt(max(1.0 - dot(auXy, auXy), 0.05)));
    var auNm = normalize(auT * auInv * auTn.x - auB * auInv * auTn.y + auN0 * auTn.z);
    let auEye = normalize(camera.uCameraPosition.xyz - auP);
    auNm = normalize(auNm + auEye * max(0.05 - dot(auNm, auEye), 0.0));
    // physical albedo ceiling (hue preserving), as the triplanar kit
    let auAMax = max(auAlb.r, max(auAlb.g, auAlb.b));
    auAlb *= min(1.0, 0.85 / max(auAMax, 1e-4));
    albedo = auAlb;
    roughness = clamp(mix(mix(auTb.z * material.ptA.w + material.auGrade.w, material.auMossCol.w, auMossK), material.auPl.w, auPl), 0.045, 1.0);
    occlusion *= mix(1.0, auTb.w, material.ptA.z * (1.0 - auPl));
    normal = auNm;
    specularNormal = normal;
  }
`;

const TRANS_POST = /* wgsl */ `
  if (material.auTrans.w > 0.001) {
    let atL = normalize(material.auSun.xyz);
    let atV = normalize(camera.uCameraPosition.xyz - input.vPosition);
    let atBack = clamp(-dot(normal, atL), 0.0, 1.0);
    let atFwd = pow(clamp(dot(-atV, atL), 0.0, 1.0), 3.0);
    finalColor += albedo * material.auTrans.rgb * (material.auTrans.w * atBack * (0.35 + 0.65 * atFwd));
  }
`;

export const archUvBit: ShaderBit = {
  name: 'archUvPbr',
  textures: ['auA', 'auB'],
  bindings: {
    material: {
      ptA: 'vec4<f32>',
      auGrade: 'vec4<f32>',
      auVc: 'vec4<f32>',
      auMisc: 'vec4<f32>',
      auWear: 'vec4<f32>',
      auPl: 'vec4<f32>',
      auTint: 'vec4<f32>',
      auPlTint: 'vec4<f32>',
      auMoss: 'vec4<f32>',
      auMossCol: 'vec4<f32>',
      auTrans: 'vec4<f32>',
      auSun: 'vec4<f32>',
    },
  },
  gpu: { header: HEADER, fragment: { material: MATERIAL, lobePostLighting: TRANS_POST } },
};

/**
 * archUvBit reading its texture coordinates (metres, rest pose) from aColor1.xy (r5: the flutter cloth keeps TEXCOORD_0
 * for pennantFlutterBit; archCloth.ts restUvGeometry writes aColor1).
 */
export const archUvRestBit: ShaderBit = {
  ...archUvBit,
  name: 'archUvPbrRest',
  attributes: { aColor1: 'float32x4' },
  interStage: { auRest: 'vec2<f32>' },
  gpu: {
    header: HEADER,
    vertex: { end: /* wgsl */ `output.auRest = input.aColor1.xy;` },
    fragment: {
      material: MATERIAL.replace('input.vUV * material.ptA.x', 'input.auRest * material.ptA.x'),
      lobePostLighting: TRANS_POST,
    },
  },
};

/** Cloth transmission (after pbrLightGiBit): kept for backwards compatibility; inlined directly into archUvBit. */
export const archTransBit: ShaderBit = {
  name: 'archClothTrans',
  bindings: { material: { auTrans: 'vec4<f32>', auSun: 'vec4<f32>' } },
  gpu: {
    fragment: {
      lobePostLighting: /* wgsl */ `
  {
    let atL = normalize(material.auSun.xyz);
    let atV = normalize(camera.uCameraPosition.xyz - input.vPosition);
    let atBack = clamp(-dot(normal, atL), 0.0, 1.0);
    let atFwd = pow(clamp(dot(-atV, atL), 0.0, 1.0), 3.0);
    finalColor += albedo * material.auTrans.rgb * (material.auTrans.w * atBack * (0.35 + 0.65 * atFwd));
  }
`,
    },
  },
};

/** Writes the per-material data (call again after changing options live). */
export function writeArchUv(m: Material3D, o: ArchUvOptions): void {
  const g = o.grade ?? {};
  const t = o.tone ?? {};
  const w = o.wear ?? {};
  const pl = o.plaster;
  const mean = texMeanLin(o.texA, g);
  m.data.ptA = [o.scale, o.normalStrength ?? 1, o.aoStrength ?? 1, o.roughMul ?? 1];
  m.data.auGrade = [g.sat ?? 1, g.value ?? 1, g.contrast ?? 1, o.roughAdd ?? 0];
  m.data.auVc = [0, t.detail ?? 0.7, t.hueK ?? 0, t.sat ?? 1];
  m.data.auMisc = [mean > 0 ? 1 / mean : 1, 0, w.edge ?? 0, w.groove ?? 0];
  m.data.auWear = [w.weather ?? 0, w.weatherFreq ?? 0.6, w.edgeCurv?.[0] ?? 8, w.edgeCurv?.[1] ?? 30];
  // (no plaster: lo > 1 never matches)
  m.data.auPl = pl ? [pl.lo, pl.hi, pl.noise ?? 0.06, pl.rough ?? 0.9] : [2, 3, 0, 0.9];
  const ti = o.tint ?? [1, 1, 1];
  const pt = pl?.tint ?? [1, 1, 1];
  m.data.auTint = [ti[0], ti[1], ti[2], 0];
  m.data.auPlTint = [pt[0], pt[1], pt[2], 0];
  const ms = o.moss;
  const mc = ms ? linK(ms.color) : [0, 0, 0];
  m.data.auMoss = [ms?.amount ?? 0, ms?.upStart ?? 0.3, ms?.upEnd ?? 0.75, ms?.heightBias ?? 1.0];
  m.data.auMossCol = [mc[0], mc[1], mc[2], ms?.rough ?? 0.92];
  if (o.trans) {
    m.data.auTrans = [...o.trans.color, o.trans.strength];
    m.data.auSun = [o.trans.sun[0], o.trans.sun[1], o.trans.sun[2], 0];
  } else {
    m.data.auTrans = [0, 0, 0, 0];
    m.data.auSun = [0, 1, 0, 0];
  }
}

export function makeArchUv(o: ArchUvOptions): Material3D {
  const m = new Material3D({
    label: o.label,
    baseColor: 0xffffff,
    roughness: 1,
    metallic: 0,
    vertexColors: true,
    doubleSided: o.doubleSided,
    extraBits: [o.restUv ? archUvRestBit : archUvBit, ...(o.extraBits ?? []), pbrLightGiBit, ...(o.postBits ?? [])],
    textures: { auA: o.texA, auB: o.texB },
    ...(o.outline && SLICE.ink ? { passes: { outline: true } } : {}),
  });
  writeArchUv(m, o);
  applyPbrLight(m, o.light);
  probeMaterial(m as never, 'meadow', o.family ?? 'stone');
  return m;
}

/** Display hex -> linear rgb x k. */
export function linK(hex: number, k = 1): [number, number, number] {
  const c = new Color(hex).toArray();
  const f = (v: number): number => (v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4));
  return [f(c[0]) * k, f(c[1]) * k, f(c[2]) * k];
}
