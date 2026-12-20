import type { ShaderBit } from '@pixi/3d';
import type { Texture } from 'pixi.js';
import { lin } from '../palette';
import { SLICE } from './sliceFlag';
import { POM12, POM12_LOOK } from './pom12Flag';
import { SLICE_SUN_DIR } from './sliceLook';

/**
 * natGround (owner: nature-8, wave 8 item 2): height-blended damp soil and moss on the slice terrain, after
 * sliceGroundBit (pbr-8's soil / stony dirt detail, which it reuses). A zone mask (src/world/meadow/foliage/
 * natMossMask.ts: r moss, g damp soil) says where; the slice ground's own height maps say how the edge runs:
 *  - damp soil fills the low points of the soil first (water collects), dark umber x the soil texture's grain
 *  - moss cushions (two value-noise octaves, ~30 cm and ~11 cm lumps) sit on top wherever the cushion height + the
 *    zone amount clears the ground height: crisp organic edges round the pebbles, a darker damp rim on the ground
 *    side, a cushion normal for the toon bands
 * The painted green (vertex colour) only picks the soil or the dirt height map; the mask keeps out the far fields and
 * the stream banks. Fades out
 * by ngFade.y m (the lawn lift of terrainLawnBit takes over), flat ground only, never on the ink picture's paper.
 * Data:
 *  ngMaskT (x scale, z scale, x offset, z offset) world xz -> mask uv
 *  ngAmt   (moss amount, damp amount, edge softness, damp rim darkening)
 *  ngMoss  (moss hue rgb linear at luma 1, cushion value low)   ngMoss2 (tip hue at luma 1, cushion value high): the
 *          moss takes its value from the ground it covers (x low..high by cushion height), so it sits in the painted
 *          light and shade instead of pasting a flat sheet over it
 *  ngDamp  (damp soil hue rgb linear at luma 1, value x ground)   ngDamp2 (edge half-width, hue share, -, -)
 *  ngFade  (albedo fade start m, end m, normal fade start m, end m)
 *  ngNrm   (moss cushion normal tilt per unit cushion slope, soil grain pow, damp cover, moss hue share)
 * Reads sliceGroundBit's samplers (sampleSgdSoilA / sampleSgdDirtA) and data (sgdTex, sgdTexM): it must come after
 * sliceGroundBits() in extraBits.
 */
/** Default ON with `?slice=1` (lead 2026-12-06 04:5x, after the FPS run: ~1-2 %); `natGround=0` turns it off (A/B). */
export const NAT_GROUND_ON =
  SLICE.on && !(typeof location !== 'undefined' && new URLSearchParams(location.search).get('natGround') === '0');
/** natMacro (Neon j3 nature-8 #3, default ON with natGround): mid-range value mottling; `natMacro=0` turns it off. */
export const NAT_MACRO_ON =
  NAT_GROUND_ON && !(typeof location !== 'undefined' && new URLSearchParams(location.search).get('natMacro') === '0');

type Season = 'summer' | 'autumn';

export interface NatGroundLook {
  moss: number;
  damp: number;
  edge: number;
  rim: number;
  mossCol: number;
  mossTip: number;
  mossLo: number;
  mossHi: number;
  mossHue: number;
  dampCol: number;
  dampVal: number;
  dampEdge: number;
  dampHue: number;
  dampCover: number;
  grain: number;
  fade: readonly [number, number, number, number];
  mossNrm: number;
  /** natMacro: luma amount (+-), base frequency (per m), fade-in start / end (m from the camera) */
  macro: number;
  macroFreq: number;
  macroNear: number;
  macroFar: number;
}

// moss hue: the team MOSS 0x7a8c3c (outcrop, arch, path stones); autumn a drier olive (lead b15: no dark green carpet
// under the gold blades); damp earth #4B3E2E (Neon j2 bank note). g4 (03:5x): a deep green under a fine pile, a little
// darker than the turf (a lighter moss read as pale grass patches, an absolute colour as acid paint)
// (05:4x, r1 camp sweep e1) the 04:40 hue share 0.6 read olive and faint: damp amount 1.5, hue share 0.9, edge 0.25
export const NAT_GROUND: Record<Season, NatGroundLook> = {
  summer: { moss: 1.0, damp: 1.5, edge: 0.08, rim: 0.25, mossCol: 0x3f6224, mossTip: 0x6f8a32, mossLo: 0.45, mossHi: 1.05, mossHue: 0.8, dampCol: 0x4a4436, dampVal: 0.55, dampEdge: 0.25, dampHue: 0.9, dampCover: 0.85, grain: 0.9, fade: [12, 24, 8, 16], mossNrm: 0.035, macro: 0.4, macroFreq: 0.18, macroNear: 8, macroFar: 20 },
  autumn: { moss: 0.6, damp: 1.5, edge: 0.08, rim: 0.25, mossCol: 0x5a6428, mossTip: 0x828440, mossLo: 0.45, mossHi: 1.05, mossHue: 0.7, dampCol: 0x4a4436, dampVal: 0.55, dampEdge: 0.25, dampHue: 0.9, dampCover: 0.85, grain: 0.9, fade: [12, 24, 8, 16], mossNrm: 0.035, macro: 0.4, macroFreq: 0.18, macroNear: 8, macroFar: 20 },
};

/**
 * natMacro (Neon j3: the bare turf between the clumps at 25-60 m read smooth): a low-frequency value mottling of the
 * terrain albedo (two value-noise octaves, ~5.5 m and ~2.4 m, world anchored), luma only (the hue, so the autumn b15
 * colour, stays), mean 1, fading in from macroNear to macroFar m. Not on the far fields and the stream banks (mask b),
 * not on the ink paper. After natGroundBit (it reuses its mask, transform and noise).
 */
const natMacroBit: ShaderBit = {
  name: 'natMacro',
  bindings: { material: { nmMac: 'vec4<f32>' } },
  gpu: {
    fragment: {
      material: /* wgsl */ `
  {
    let nmK = smoothstep(material.nmMac.z, material.nmMac.w, sdDist) * ngM.b * (1.0 - sdInk);
    if (nmK > 0.0) {
      let nmV = ngNoise(sdP * material.nmMac.y + vec2<f32>(11.3, 2.9)) * 0.6
              + ngNoise(sdP * material.nmMac.y * 2.3 + vec2<f32>(4.6, 9.1)) * 0.4;
      albedo *= max(1.0 + material.nmMac.x * (nmV - 0.5) * 2.0 * nmK, 0.0);
    }
  }
`,
    },
  },
};

const natGroundBit: ShaderBit = {
  name: 'natGround',
  textures: ['ngMask'],
  bindings: {
    material: {
      ngMaskT: 'vec4<f32>',
      ngAmt: 'vec4<f32>',
      ngMoss: 'vec4<f32>',
      ngMoss2: 'vec4<f32>',
      ngDamp: 'vec4<f32>',
      ngDamp2: 'vec4<f32>',
      ngFade: 'vec4<f32>',
      ngNrm: 'vec4<f32>',
    },
  },
  gpu: {
    header: /* wgsl */ `
fn ngHash(p: vec2<f32>) -> f32 {
  var p3 = fract(vec3<f32>(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}
fn ngNoise(p: vec2<f32>) -> f32 {
  let i = floor(p);
  let f = fract(p);
  let u = f * f * (3.0 - 2.0 * f);
  return mix(mix(ngHash(i), ngHash(i + vec2<f32>(1.0, 0.0)), u.x),
             mix(ngHash(i + vec2<f32>(0.0, 1.0)), ngHash(i + vec2<f32>(1.0, 1.0)), u.x), u.y);
}
fn ngCushion(p: vec2<f32>) -> f32 {
  return ngNoise(p * 3.3 + vec2<f32>(5.1, 1.7)) * 0.62 + ngNoise(p * 9.1 + vec2<f32>(2.3, 8.9)) * 0.38;
}
`,
    fragment: {
      material: /* wgsl */ `
  let ngM = sampleNgMask(sdP * material.ngMaskT.xy + material.ngMaskT.zw);
  {
    let ngLuma = vec3<f32>(0.2126, 0.7152, 0.0722);
    let ngGeoN = normalize(input.vNormal);
    let ngFlat = smoothstep(0.55, 0.8, ngGeoN.y) * (1.0 - sdInk);
    let ngK = (1.0 - smoothstep(material.ngFade.x, material.ngFade.y, sdDist)) * ngFlat;
    let ngNk = (1.0 - smoothstep(material.ngFade.z, material.ngFade.w, sdDist)) * ngFlat;
    // ground height: the slice ground's soil (painted green) / stony dirt (path, bare) maps, same uv as its bit
    let ngVc = input.vColor.rgb;
    let ngGreen = smoothstep(0.02, 0.1, ngVc.g - max(ngVc.r, ngVc.b));
    // past the fade, off the flat ground and on the ink paper nothing below runs (the samples above stay outside:
    // WGSL wants them in uniform control flow)
    if (ngK > 0.0) {
      // the soil / dirt split as sliceGroundBit draws it (pbr-8: green + a height-led edge)
      let ngDirtW = smoothstep(0.35, 0.65, (1.0 - ngGreen) + (sdDA.a - 0.5) * material.sgdTexM.z);
      let ngHg = mix(sdSA.a, sdDA.a, ngDirtW);
      // zone amounts, broken into ~2 m and ~1 m patches
      let ngMossA = clamp(ngM.r * material.ngAmt.x * (0.4 + 1.2 * ngNoise(sdP * 0.55 + vec2<f32>(3.1, 7.7))), 0.0, 1.0);
      let ngDampA = clamp(ngM.g * material.ngAmt.y * (0.55 + 0.9 * ngNoise(sdP * 0.9 + vec2<f32>(1.3, 4.4))), 0.0, 1.0);
      let ngE = max(material.ngAmt.z, 0.005);
      let ngL = dot(albedo, ngLuma);
      let ngGHue = albedo / max(ngL, 1e-4);
      // damp soil: the low points first
      // (lead 04:2x: the fine soil-height edge read as stains) a ~1.5 m noise leads the edge, the soil height only
      // frays it, and the edge is wide (ngDamp2.x)
      let ngDh = mix(ngHg, ngNoise(sdP * 0.65 + vec2<f32>(8.2, 3.9)), 0.7);
      let ngDt = ngDampA * 1.6 - ngDh - 0.3;
      let ngDw = smoothstep(-material.ngDamp2.x, material.ngDamp2.x, ngDt) * ngK;
      let ngSLin = pow(sdSA.rgb, vec3<f32>(2.2));
      let ngGrain = pow(max(dot(ngSLin, ngLuma) / max(material.sgdTexM.x, 1e-4), 0.0), material.ngNrm.y);
      let ngDampHue = mix(ngGHue, material.ngDamp.rgb, material.ngDamp2.y);
      let ngDampCol = ngDampHue * (ngL * material.ngDamp.w) * ngGrain * mix(0.8, 1.05, ngHg);
      albedo = mix(albedo, ngDampCol, ngDw * material.ngNrm.z);
      // moss cushions on top
      let ngHm = ngCushion(sdP);
      let ngMt = ngHm + ngMossA * 2.0 - 1.0 - ngHg;
      let ngMw0 = smoothstep(-ngE, ngE, ngMt);
      let ngMw = ngMw0 * ngK;
      let ngRim = smoothstep(-0.28, 0.0, ngMt) * (1.0 - ngMw0) * ngK;
      albedo *= 1.0 - material.ngAmt.w * ngRim;
      // value: the cushion lumps plus a fine pile (~7 cm and ~2.5 cm), so a moss patch reads as velvet, not paint;
      // hue: part of the ground's own hue under it (ngNrm.w = moss hue share), so it never turns acid
      let ngPile = ngNoise(sdP * 14.0 + vec2<f32>(4.7, 2.2)) * 0.55 + ngNoise(sdP * 38.0 + vec2<f32>(1.9, 6.1)) * 0.45;
      let ngCv = clamp(ngPile * 1.2 - 0.15 + (smoothstep(0.2, 0.8, ngHm) - 0.5) * 0.5, 0.0, 1.0);
      let ngMHue = mix(ngGHue, mix(material.ngMoss.rgb, material.ngMoss2.rgb, ngCv), material.ngNrm.w);
      let ngMossCol = ngMHue * (ngL * mix(material.ngMoss.w, material.ngMoss2.w, ngCv));
      albedo = mix(albedo, ngMossCol, ngMw);
      // cushion normal (forward differences, ~4 cm) on the moss; the damp soil keeps the slice soil normal
      let ngHx = ngCushion(sdP + vec2<f32>(0.04, 0.0)) - ngHm;
      let ngHz = ngCushion(sdP + vec2<f32>(0.0, 0.04)) - ngHm;
      let ngMossN = normalize(ngGeoN + vec3<f32>(-ngHx, 0.0, -ngHz) * (material.ngNrm.x / 0.04));
      normal = normalize(mix(normal, ngMossN, ngMw0 * ngNk));
    }
  }
`,
    },
  },
};

/**
 * pom-12 ground micro-relief (`pom12=1`, Goal A WP-1C item 4; after natGroundBit / natMacroBit): a second detail-normal
 * octave of the slice ground's own soil / stony dirt normal maps (rotated, x gndFreq the base scale, the same normal
 * convention and bias as sliceGroundBit), full on the bare dirt (path, bare patches), half on the lawn soil, fading out
 * over gndNear..gndFar m; then a raking-sun relief shading in the albedo (the toon bands hide small normal tilts): the
 * sun lambert of the relief normal (both octaves) minus that of the geometric normal, x gndGain, clamped 0.7..1.25.
 * Flat ground only, never on the ink paper. Data: nmMic (frequency, normal tilt, relief gain, -), nmMic2 (fade start m,
 * end m, -, -).
 */
const SUN_WGSL = SLICE_SUN_DIR.map((v) => v.toFixed(4)).join(', ');
const natMicroBit: ShaderBit = {
  name: 'natMicro12',
  bindings: { material: { nmMic: 'vec4<f32>', nmMic2: 'vec4<f32>' } },
  gpu: {
    fragment: {
      material: /* wgsl */ `
  {
    let nuRot = mat2x2<f32>(0.8, 0.6, -0.6, 0.8);
    // (samples first: WGSL wants them in uniform control flow)
    let nuSB = sampleSgdSoilB(nuRot * sdUv * (material.sgdTex.x * material.nmMic.x) + vec2<f32>(0.53, 0.29));
    let nuDB = sampleSgdDirtB(nuRot * sdUv * (material.sgdTex.y * material.nmMic.x) + vec2<f32>(0.17, 0.61));
    let nuGeoN = normalize(input.vNormal);
    let nuK = (1.0 - smoothstep(material.nmMic2.x, material.nmMic2.y, sdDist)) * smoothstep(0.55, 0.8, nuGeoN.y) * (1.0 - sdInk);
    if (nuK > 0.0) {
      let nuVc = input.vColor.rgb;
      let nuGreen = smoothstep(0.02, 0.1, nuVc.g - max(nuVc.r, nuVc.b));
      let nuDirtW = smoothstep(0.35, 0.65, (1.0 - nuGreen) + (sdDA.a - 0.5) * material.sgdTexM.z);
      let nuTn = mix(nuSB.xy * 2.0 - 1.0 - material.sgdTexB.xy, nuDB.xy * 2.0 - 1.0 - material.sgdTexB.zw, nuDirtW);
      let nuW = nuK * mix(0.5, 1.0, nuDirtW);
      let nuN = normalize(normalize(normal) + vec3<f32>(nuTn.x, 0.0, nuTn.y) * material.nmMic.y * nuW);
      let nuSun = vec3<f32>(${SUN_WGSL});
      let nuRel = (max(dot(nuN, nuSun), 0.0) - max(dot(nuGeoN, nuSun), 0.0)) * material.nmMic.z * nuK;
      albedo *= clamp(1.0 + nuRel, 0.7, 1.25);
      normal = nuN;
    }
  }
`,
    },
  },
};

/** Extra bits for the terrain material, after terrainLawnBit, inkMaskBit and sliceGroundBits(). Empty when off. */
export function natGroundBits(): ShaderBit[] {
  return NAT_GROUND_ON ? [natGroundBit, ...(NAT_MACRO_ON ? [natMacroBit] : []), ...(POM12.on ? [natMicroBit] : [])] : [];
}

interface GroundMat {
  data: Record<string, unknown>;
  textures: Record<string, unknown>;
  update?(): void;
}

function write(m: GroundMat, L: NatGroundLook, size: number): void {
  const c3 = (hex: number) => {
    const c = lin(hex);
    const l = 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
    return [c[0] / l, c[1] / l, c[2] / l];
  };
  m.data.ngMaskT = [1 / size, 1 / size, 0.5, 0.5];
  m.data.ngAmt = [L.moss, L.damp, L.edge, L.rim];
  m.data.ngMoss = [...c3(L.mossCol), L.mossLo];
  m.data.ngMoss2 = [...c3(L.mossTip), L.mossHi];
  m.data.ngDamp = [...c3(L.dampCol), L.dampVal];
  m.data.ngDamp2 = [L.dampEdge, L.dampHue, 0, 0];
  m.data.ngFade = [...L.fade];
  m.data.ngNrm = [L.mossNrm, L.grain, L.dampCover, L.mossHue];
  m.data.nmMac = [NAT_MACRO_ON ? L.macro : 0, L.macroFreq, L.macroNear, L.macroFar];
  if (POM12.on) {
    m.data.nmMic = [POM12_LOOK.gndFreq, POM12_LOOK.gndTilt, POM12_LOOK.gndGain, 0];
    m.data.nmMic2 = [POM12_LOOK.gndNear, POM12_LOOK.gndFar, 0, 0];
  }
  m.update?.();
}

/** MeadowTerrain, after writeSliceGround (slice + natGround only): binds the zone mask, writes the data, dev handle. */
export function natGroundSetup(m: GroundMat, mask: Texture, size: number): void {
  if (!NAT_GROUND_ON) return;
  m.textures.ngMask = mask;
  const L = { ...NAT_GROUND[SLICE.season as Season] };
  write(m, L, size);
  const g = globalThis as unknown as Record<string, unknown>;
  g.__natGroundMat = m;
  g.__natGround = (o: Partial<NatGroundLook> = {}) => {
    Object.assign(L, o);
    write(m, L, size);
    return { ...L };
  };
}
