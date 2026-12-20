import type { Geometry3D, Material3D, ShaderBit } from '@pixi/3d';
import { SLICE } from './sliceFlag';
import { sliceTex, texMeanLin } from './texLoad';
import { makePbrTriplanar, writePbrTriplanar, type PbrTriplanarOptions } from './triplanar';
import { vcLumaPct } from './vcRef';
import { NAT_RIM_ON, natRimBit, natRimRegister, natRimTexture } from './natRim';
import { POM12, POM12_LOOK } from './pom12Flag';
import { SLICE_SUN_DIR } from './sliceLook';

/**
 * natCliff (owner: nature-8, wave 8, Neon j2 cliff rim): the island rim rock on PBR stone. The cliff lip (west / north-west
 * strata + the turf cap under the windsock, foliage/cliffLip.ts), the rock hull under the south and east rim (behind the
 * waterfall, foliage/islandHull.ts) and the island rocks (crags, tors, shards) swap their toon 'cliff' material for
 * makePbrTriplanar on the CC0 stone set in 'tone' mode: the authored strata colours (COLOR_0: sandstone bands, soil band,
 * the cool foot) stay, the rock texture adds the grain, the normal map the relief. No POM.
 * The turf cap and the grassy ledges (COLOR_0 green on up faces) get the meadow floor's own CC0 soil texture instead of
 * the rock (natCliffCap bit, after the triplanar bit): value = the vertex colour's level x the soil luminance, hue = a
 * share of the season's turf hue, so the windsock's ground reads as the same turf as the meadow beside it.
 * Only the materials change: the meshes, the draws (+0), the shard drift (vertex bit, kept) and the outlines stay.
 * Default ON inside the slice (`?natCliff=0` disables for A/B). Dev handle `__natCliff({...})`. Value gain and
 * authored band contrast (`nkBand`) preserve readable sandstone strata.
 */
export const NAT_CLIFF_ON =
  SLICE.on && !(typeof location !== 'undefined' && new URLSearchParams(location.search).get('natCliff') === '0');

type Season = 'summer' | 'autumn';

/** `?natStrata=0`: disables side-plane strata stretch for A/B (default ON). */
const STRATA_OFF = typeof location !== 'undefined' && new URLSearchParams(location.search).get('natStrata') === '0';

export interface NatCliffLook {
  /** rock: texture repeats per m, normal strength, tone detail pow, texture chroma mix, weathering amount */
  scale: number;
  normal: number;
  toneDet: number;
  hueK: number;
  weather: number;
  /** turf cap: up-facing start / end (geometric N.y), amount, soil repeats per m */
  capUp0: number;
  capUp1: number;
  capAmt: number;
  capUv: number;
  /** turf cap: season hue (display hex), its share vs the vertex hue, soil detail pow, soil chroma mix, value gain */
  capHue: number;
  capShare: number;
  capDet: number;
  capTexHue: number;
  capVal: number;
  /** non-green up faces (the pale ledge under the windsock, the tan ledge tops): soil amount, turf hue share there */
  capDry: number;
  capDryShare: number;
  /** rock (not cap): linear tint, saturation (r1: the sky IBL turned the shaded sandstone cool blue-grey) */
  rockTint: [number, number, number];
  rockSat: number;
  /** rock: side-plane strata stretch (triplanar `strata`, pbr-8 opt-in 996bd1d1: world y at scale x strata on the X / Z
   *  planes, so the grain reads as long flat layers; 1 = off) */
  strata: number;
  /** rock value gain, band contrast: x (vertex luma / the mesh's median vertex luma) ^ bandK (the strata read) */
  rockGain: number;
  bandK: number;
}

// Sandstone strata gain 1.15, band contrast power 0.7, tone detail 0.55 so strata bands stay readable.
// summer turf hue: the slice ground's summer wet hue (#4E6232, sliceGround.ts); autumn: toward the dry gold ground
// (#948A74) with a little olive left, so the cap does not stay green above the tan meadow
export const NAT_CLIFF: Record<Season, NatCliffLook> = {
  summer: { scale: 0.5, normal: 1.2, toneDet: 0.55, hueK: 0.1, weather: 0.12, capUp0: 0.55, capUp1: 0.8, capAmt: 1, capUv: 0.6, capHue: 0x4e6232, capShare: 0.6, capDet: 0.9, capTexHue: 0.3, capVal: 1.0, capDry: 1, capDryShare: 0.35, rockTint: [1.12, 1.0, 0.84], rockSat: 1.15, strata: 1.6, rockGain: 1.15, bandK: 0.7 },
  autumn: { scale: 0.5, normal: 1.2, toneDet: 0.55, hueK: 0.1, weather: 0.12, capUp0: 0.55, capUp1: 0.8, capAmt: 1, capUv: 0.6, capHue: 0x8c8660, capShare: 0.7, capDet: 0.9, capTexHue: 0.3, capVal: 1.0, capDry: 1, capDryShare: 0.35, rockTint: [1.12, 1.0, 0.84], rockSat: 1.15, strata: 1.6, rockGain: 1.15, bandK: 0.7 },
};

const natCliffCapBit: ShaderBit = {
  name: 'natCliffCap',
  textures: ['nkSoil'],
  bindings: {
    material: {
      nkCap: 'vec4<f32>', // (up start, up end, amount, soil repeats per m)
      nkHue: 'vec4<f32>', // (season turf hue rgb linear at luma 1, share)
      nkTone: 'vec4<f32>', // (soil detail pow, soil chroma mix, value gain, 1 / soil mean luminance)
      nkGreen: 'vec4<f32>', // (green mask lo, hi (COLOR_0 g - max(r, b)), turf roughness, normal flatten)
      nkDry: 'vec4<f32>', // (non-green up-face soil amount, turf hue share there, -, -)
      nkRock: 'vec4<f32>', // (rock tint rgb linear, rock saturation)
      nkBand: 'vec4<f32>', // (rock value gain, band contrast pow, median vertex luma, -)
    },
  },
  gpu: {
    fragment: {
      material: /* wgsl */ `
  {
    let nkW = vec3<f32>(0.2126, 0.7152, 0.0722);
    let nkN = normalize(input.vNormal);
    let nkVc = input.vColor.rgb;
    let nkGr = smoothstep(material.nkGreen.x, material.nkGreen.y, nkVc.g - max(nkVc.r, nkVc.b));
    let nkK = smoothstep(material.nkCap.x, material.nkCap.y, nkN.y) * mix(material.nkDry.x, 1.0, nkGr) * material.nkCap.z;
    let nkS = sampleNkSoil(vec2<f32>(input.vPosition.x, -input.vPosition.z) * material.nkCap.w);
    let nkSl = pow(max(nkS.rgb, vec3<f32>(0.0)), vec3<f32>(2.2));
    let nkTl = dot(nkSl, nkW);
    let nkDet = pow(max(nkTl * material.nkTone.w, 0.0), material.nkTone.x);
    let nkVl = dot(nkVc, nkW);
    let nkHue = mix(nkVc / max(nkVl, 1e-4), material.nkHue.rgb, mix(material.nkDry.y, material.nkHue.w, nkGr));
    let nkTh = nkSl / max(nkTl, 1e-4);
    var nkCol = nkHue * mix(vec3<f32>(1.0), nkTh, material.nkTone.y) * (nkVl * material.nkTone.z * nkDet);
    nkCol *= min(1.0, 0.85 / max(max(nkCol.r, max(nkCol.g, nkCol.b)), 1e-4));
    // the rock: warm tint + saturation (sandstone, not blue-grey under the sky light), same albedo ceiling as the kit
    let nkRl = dot(albedo, nkW);
    var nkRock = max(mix(vec3<f32>(nkRl), albedo, material.nkRock.w), vec3<f32>(0.0)) * material.nkRock.rgb;
    nkRock *= material.nkBand.x * pow(max(nkVl / max(material.nkBand.z, 1e-3), 0.05), material.nkBand.y);
    nkRock *= min(1.0, 0.85 / max(max(nkRock.r, max(nkRock.g, nkRock.b)), 1e-4));
    albedo = mix(nkRock, nkCol, nkK);
    roughness = mix(roughness, material.nkGreen.z, nkK);
    normal = normalize(mix(normal, nkN, nkK * material.nkGreen.w));
  }
`,
    },
  },
};

function lin(hex: number): [number, number, number] {
  const f = (v: number): number => (v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4));
  return [f(((hex >> 16) & 255) / 255), f(((hex >> 8) & 255) / 255), f((hex & 255) / 255)];
}

interface Entry {
  m: Material3D;
  o: PbrTriplanarOptions;
  /** the mesh's median COLOR_0 luminance (band contrast pivot) */
  mid: number;
}
const entries: Entry[] = [];
const look: NatCliffLook = { ...NAT_CLIFF[(SLICE.season as Season) ?? 'summer'] ?? NAT_CLIFF.summer };

function rockOptions(base: PbrTriplanarOptions, L: NatCliffLook): PbrTriplanarOptions {
  return {
    ...base,
    scale: L.scale,
    normalStrength: L.normal,
    vc: { ...base.vc!, detail: L.toneDet, hueK: L.hueK },
    strata: STRATA_OFF ? 1 : L.strata,
    wear: { ...base.wear, weather: L.weather },
  };
}

function writeCap(m: Material3D, L: NatCliffLook, mid: number): void {
  const c = lin(L.capHue);
  const l = 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
  const mean = texMeanLin(sliceTex('soilA')) || 0.1;
  m.data.nkCap = [L.capUp0, L.capUp1, L.capAmt, L.capUv];
  m.data.nkHue = [c[0] / l, c[1] / l, c[2] / l, L.capShare];
  m.data.nkTone = [L.capDet, L.capTexHue, L.capVal, 1 / mean];
  m.data.nkGreen = [0.015, 0.05, 0.95, 0.8];
  m.data.nkDry = [L.capDry, L.capDryShare, 0, 0];
  m.data.nkRock = [...L.rockTint, L.rockSat];
  m.data.nkBand = [L.rockGain, L.bandK, mid, 0];
}

function write(e: Entry): void {
  e.o = rockOptions(e.o, look);
  writePbrTriplanar(e.m, e.o);
  writeCap(e.m, look, e.mid);
  e.m.update?.();
}

/** The PBR stone material for one rim mesh (cliff lip, hull, island rocks); extraBits run after the triplanar bit
 *  (vertex bits such as the shard drift are order free). */
export function makeNatCliffMaterial(
  geo: Geometry3D,
  o: { label: string; outline: boolean; extraBits?: ShaderBit[]; register?: boolean },
): Material3D {
  // natRim (Neon j3): the weathered band on the cap rims, cliff lip only
  const rim = NAT_RIM_ON && o.label === 'meadow-cliff-lip';
  const opts: PbrTriplanarOptions = rockOptions(
    {
      label: o.label,
      texA: sliceTex('stoneA'),
      texB: sliceTex('stoneB'),
      scale: look.scale,
      sharpness: 6,
      normalStrength: look.normal,
      aoStrength: 0.9,
      grade: { sat: 0.5, value: 1.0, contrast: 0.9 },
      detail: { freq: 4.7, strength: 0.3, fadeNear: 3, fadeFar: 12 },
      vc: { mode: 'tone', ref: vcLumaPct(geo, 0.9, 0.3), detail: look.toneDet, hueK: look.hueK },
      wear: { weather: look.weather, weatherFreq: 0.12, edge: 0.15, edgeCurv: [10, 40], crevMoss: 0, groove: 0.4 },
      // pom-12 (`pom12=1`): short-range adaptive POM (fades out by cliffFar m: the far cliff walls run no march)
      ...(POM12.on
        ? { pom: { depth: POM12_LOOK.cliffDepth, fadeNear: POM12_LOOK.cliffNear, fadeFar: POM12_LOOK.cliffFar, sun: SLICE_SUN_DIR, cavity: POM12_LOOK.cliffCav } }
        : {}),
      vertexColors: true,
      family: 'stone',
      outline: o.outline,
      bakeColor: 0xffffff,
      extraBits: [...(o.extraBits ?? []), natCliffCapBit, ...(rim ? [natRimBit] : [])],
      extraTextures: { nkSoil: sliceTex('soilA'), ...(rim ? { nrTex: natRimTexture() } : {}) },
    },
    look,
  );
  const m = makePbrTriplanar(opts);
  const mid = vcLumaPct(geo, 0.5, 0.2);
  writeCap(m, look, mid);
  if (o.register !== false) {
    if (rim) natRimRegister(m);
    entries.push({ m, o: opts, mid });
    const g = globalThis as unknown as Record<string, unknown>;
    g.__natCliffMats = entries.map((e) => e.m);
    g.__natCliff = (p: Partial<NatCliffLook> = {}) => {
      Object.assign(look, p);
      entries.forEach(write);
      return { ...look };
    };
  }
  return m;
}
