import type { ShaderBit } from '@pixi/3d';
import { PERF15 } from '../perf15Flag';
import { SLICE } from './sliceFlag';
import { sliceTex, texMeanLin } from './texLoad';

/**
 * Slice ground (owner: pbr-7b, wave 7 M3): terrain tinting under dry grass. The painted lawn (MeadowTerrain
 * gold grass. The painted lawn (MeadowTerrain groundColour: root-dark green between the clumps) read as a dark green
 * carpet under the gold blades, and the ff ground luminance fell from ~125 (baseline) to ~89.
 * - sliceGroundBit (terrain material, extraBits after terrainLawnBit + inkMaskBit): green ground only (the lawn bit's
 *   own green test), the same dry field as sliceGrassColorBit (two value-noise octaves over xz, no per-clump hash):
 *   dry ground -> a dry olive-gold at the painted value x lift, green patches -> a warmer olive x their own lift.
 *   Never on the ink picture's paper lawn (inkMaskAt).
 * - sliceGroundPath (CPU, groundColour): the mortar strip under the flagstones -> warm trodden earth (umber / ochre
 *   mottle) instead of the dark olive-green moss mortar.
 * Data: sgdDry (dry bias, field amount, dry value lift, green value lift), sgdGold (dry ground rgb linear, -),
 * sgdGreen (green patch rgb linear, hue mix 0..1),
 * sgdGrit (near grit amount, fade start / end m, desaturation of all ground), sgdTex / sgdTexF / sgdTexM (CC0 ground
 * detail, see writeSliceGround); textures sgdSoilA/B (dry_ground_01), sgdDirtA/B (stony_dirt_path), tools/pbr/texPack.py packs.
 */
export const sliceGroundBit: ShaderBit = {
  name: 'sliceGround',
  textures: ['sgdSoilA', 'sgdSoilB', 'sgdDirtA', 'sgdDirtB'],
  bindings: {
    material: {
      sgdDry: 'vec4<f32>',
      sgdGold: 'vec4<f32>',
      sgdGreen: 'vec4<f32>',
      sgdGrit: 'vec4<f32>',
      sgdTex: 'vec4<f32>',
      sgdTexF: 'vec4<f32>',
      sgdTexM: 'vec4<f32>',
      sgdTexP: 'vec4<f32>',
      sgdTexB: 'vec4<f32>',
      sgdTexA: 'vec4<f32>',
    },
  },
  gpu: {
    header: /* wgsl */ `
fn sdHash(p: vec2<f32>) -> f32 {
  var p3 = fract(vec3<f32>(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}
fn sdNoise(p: vec2<f32>) -> f32 {
  let i = floor(p);
  let f = fract(p);
  let u = f * f * (3.0 - 2.0 * f);
  return mix(mix(sdHash(i), sdHash(i + vec2<f32>(1.0, 0.0)), u.x),
             mix(sdHash(i + vec2<f32>(0.0, 1.0)), sdHash(i + vec2<f32>(1.0, 1.0)), u.x), u.y);
}
`,
    fragment: {
      material: /* wgsl */ `
  var sdInk = 0.0;
  if (material.inkMask.x > 0.0 || material.inkMask.y < 1.19) {
    sdInk = inkMaskAt(input.vPosition);
  }
  let sdP = input.vPosition.xz;
  let sdDist = distance(camera.uCameraPosition.xyz, input.vPosition);
  let sdUv = vec2<f32>(sdP.x, -sdP.y);
  let sdSA = sampleSgdSoilA(sdUv * material.sgdTex.x);
  let sdDA = sampleSgdDirtA(sdUv * material.sgdTex.y);
  {
    let sdLuma = vec3<f32>(0.2126, 0.7152, 0.0722);
    let sdGreenK = smoothstep(0.02, 0.1, albedo.g - max(albedo.r, albedo.b));
    let sdN = sdNoise(sdP * 0.07) * 0.6 + sdNoise(sdP * 0.23 + vec2<f32>(7.3, 2.1)) * 0.4;
    let sdDryK = smoothstep(0.35, 0.65, material.sgdDry.x + (sdN - 0.5) * material.sgdDry.y);
    let sdL = dot(albedo, sdLuma);
    // soft cap on the lifted dry value (the bright plaza turf over-lifted into a flat peach sheet up close)
    let sdLl = sdL * material.sgdDry.z;
    let sdLc = select(sdLl, 0.15 + (sdLl - 0.15) * 0.35, sdLl > 0.15);
    let sdDryCol = material.sgdGold.rgb * (sdLc / max(dot(material.sgdGold.rgb, sdLuma), 1e-4));
    let sdWetHue = material.sgdGreen.rgb * (sdL / max(dot(material.sgdGreen.rgb, sdLuma), 1e-4));
    let sdWet = mix(albedo, sdWetHue, material.sgdGreen.w) * material.sgdDry.w;
    albedo = mix(albedo, mix(sdWet, sdDryCol, sdDryK), sdGreenK * (1.0 - sdInk));
    // CC0 ground detail (PBR terrain overlays): planar xz
    // maps, soil (forrest_ground_01: dry thatch, twigs) on the lawn, stony dirt (stony_dirt_path) on the non-green
    // ground (path strip, bare patches) with a height-led edge. Albedo x (texture luminance / its mean) ^ pow keeps the
    // painted means; a second rotated 1.85x tap (sgdTex.w) breaks the tiling; crevice AO (creative-7 r2:
    // mix(0.62, 1.12, ao x (0.72 + 0.28 h))); hueK mixes in the texture chroma; a normal tilt for the toon bands.
    // Albedo detail fades over sgdTexF.x..y m, the normal over sgdTexF.z..w m.
    let sdSlope = smoothstep(0.55, 0.8, normal.y) * (1.0 - sdInk);
    let sdTexK = (1.0 - smoothstep(material.sgdTexF.x, material.sgdTexF.y, sdDist)) * sdSlope;
    let sdNrmK = (1.0 - smoothstep(material.sgdTexF.z, material.sgdTexF.w, sdDist)) * sdSlope;
    let sdRot = mat2x2<f32>(0.6, -0.8, 0.8, 0.6);
    let sdUvS = sdUv * material.sgdTex.x;
    let sdUvD = sdUv * material.sgdTex.y;
    let sdSB = sampleSgdSoilB(sdUvS);
    let sdSA2 = sampleSgdSoilA(sdRot * sdUvS * 1.85 + vec2<f32>(0.37, 0.11));
    let sdDB = sampleSgdDirtB(sdUvD);
    let sdDA2 = sampleSgdDirtA(sdRot * sdUvD * 1.85 + vec2<f32>(0.71, 0.29));
    ${
      PERF15.foliageLod
        ? `if (sdTexK > 0.001 || sdNrmK > 0.001) {
      let sdDirtW = smoothstep(0.35, 0.65, (1.0 - sdGreenK) + (sdDA.a - 0.5) * material.sgdTexM.z);
      let sdSLin = pow(sdSA.rgb, vec3<f32>(2.2));
      let sdDLin = pow(sdDA.rgb, vec3<f32>(2.2));
      let sdSL = mix(dot(sdSLin, sdLuma), dot(pow(sdSA2.rgb, vec3<f32>(2.2)), sdLuma), material.sgdTex.w);
      let sdDL = mix(dot(sdDLin, sdLuma), dot(pow(sdDA2.rgb, vec3<f32>(2.2)), sdLuma), material.sgdTex.w);
      let sdSRat = pow(max(sdSL / max(material.sgdTexM.x, 1e-4), 0.0), material.sgdTexP.x);
      let sdDRat = pow(max(sdDL / max(material.sgdTexM.y, 1e-4), 0.0), material.sgdTexP.y);
      let sdSAo = mix(1.0, mix(0.62, 1.12, clamp(sdSB.a * material.sgdTexA.x, 0.0, 1.0) * (0.72 + 0.28 * sdSA.a)), material.sgdTexA.z);
      let sdDAo = mix(1.0, mix(0.62, 1.12, clamp(sdDB.a * material.sgdTexA.y, 0.0, 1.0) * (0.72 + 0.28 * sdDA.a)), material.sgdTexA.w);
      let sdSHue = sdSLin / max(dot(sdSLin, sdLuma), 1e-4);
      let sdDHue = sdDLin / max(dot(sdDLin, sdLuma), 1e-4);
      let sdRat = mix(sdSRat * sdSAo, sdDRat * sdDAo, sdDirtW);
      let sdHue = mix(vec3<f32>(1.0), mix(sdSHue, sdDHue, sdDirtW), material.sgdTex.z);
      albedo = mix(albedo, albedo * sdRat * sdHue, sdTexK);
      let sdTn = mix(sdSB.xy * 2.0 - 1.0 - material.sgdTexB.xy, sdDB.xy * 2.0 - 1.0 - material.sgdTexB.zw, sdDirtW);
      let sdNk = mix(material.sgdTexP.z, material.sgdTexP.w, sdDirtW) * sdNrmK;
      normal = normalize(normal + vec3<f32>(sdTn.x, 0.0, sdTn.y) * sdNk);
    }`
        : `let sdDirtW = smoothstep(0.35, 0.65, (1.0 - sdGreenK) + (sdDA.a - 0.5) * material.sgdTexM.z);
    let sdSLin = pow(sdSA.rgb, vec3<f32>(2.2));
    let sdDLin = pow(sdDA.rgb, vec3<f32>(2.2));
    let sdSL = mix(dot(sdSLin, sdLuma), dot(pow(sdSA2.rgb, vec3<f32>(2.2)), sdLuma), material.sgdTex.w);
    let sdDL = mix(dot(sdDLin, sdLuma), dot(pow(sdDA2.rgb, vec3<f32>(2.2)), sdLuma), material.sgdTex.w);
    let sdSRat = pow(max(sdSL / max(material.sgdTexM.x, 1e-4), 0.0), material.sgdTexP.x);
    let sdDRat = pow(max(sdDL / max(material.sgdTexM.y, 1e-4), 0.0), material.sgdTexP.y);
    let sdSAo = mix(1.0, mix(0.62, 1.12, clamp(sdSB.a * material.sgdTexA.x, 0.0, 1.0) * (0.72 + 0.28 * sdSA.a)), material.sgdTexA.z);
    let sdDAo = mix(1.0, mix(0.62, 1.12, clamp(sdDB.a * material.sgdTexA.y, 0.0, 1.0) * (0.72 + 0.28 * sdDA.a)), material.sgdTexA.w);
    let sdSHue = sdSLin / max(dot(sdSLin, sdLuma), 1e-4);
    let sdDHue = sdDLin / max(dot(sdDLin, sdLuma), 1e-4);
    let sdRat = mix(sdSRat * sdSAo, sdDRat * sdDAo, sdDirtW);
    let sdHue = mix(vec3<f32>(1.0), mix(sdSHue, sdDHue, sdDirtW), material.sgdTex.z);
    albedo = mix(albedo, albedo * sdRat * sdHue, sdTexK);
    let sdTn = mix(sdSB.xy * 2.0 - 1.0 - material.sgdTexB.xy, sdDB.xy * 2.0 - 1.0 - material.sgdTexB.zw, sdDirtW);
    let sdNk = mix(material.sgdTexP.z, material.sgdTexP.w, sdDirtW) * sdNrmK;
    normal = normalize(normal + vec3<f32>(sdTn.x, 0.0, sdTn.y) * sdNk);`
    }
    // smooth near grit (~0.9 m and ~25 cm value noise) over sgdGrit.y..z m; sgdGrit.w = desaturation of all ground
    let sdFar = 1.0 - smoothstep(material.sgdGrit.y, material.sgdGrit.z, sdDist);
    let sdGrit = (sdNoise(sdP * 1.1 + vec2<f32>(1.7, 9.1)) * 0.5 + sdNoise(sdP * 4.0 + vec2<f32>(4.2, 2.6)) * 0.5 - 0.5) * 2.0;
    albedo *= 1.0 + material.sgdGrit.x * sdGrit * sdFar * (1.0 - sdInk);
    albedo = mix(albedo, vec3<f32>(dot(albedo, sdLuma)), material.sgdGrit.w * (1.0 - sdInk));
  }
`,
    },
  },
};

function linHex(hex: number): [number, number, number] {
  const f = (v: number): number => (v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4));
  return [f(((hex >> 16) & 255) / 255), f(((hex >> 8) & 255) / 255), f((hex & 255) / 255)];
}

/** Dryness bias per `?sliceGrass` option (the grass bit's own values: the ground follows the blades). */
const DRY = { gold: 0.7, mix: 0.5, green: 0 } as const;

/**
 * Season (wave 7 r2; light-7 adds `SLICE.season` to sliceFlag.ts): summer = light-7 / creative-7 r4 L4 ground, then
 * light-7 w8 (the grass boxes read g/r 1.19 vs 1.49 shipped): a mossier wet hue #4E6232 (g/r 1.26) at 0.8, dryness
 * 0.12 under the summer `mix` grass, soil texture hue mix 0.15, olive-grey path earth #6A6550, grass shade mirror
 * #A8A892; autumn and no season field = the b15 values.
 */
const SUMMER = (SLICE as { season?: string }).season === 'summer';

/** Extra bits for the terrain material (after terrainLawnBit + inkMaskBit); empty when the slice is off. */
export function sliceGroundBits(): ShaderBit[] {
  return SLICE.on ? [sliceGroundBit] : [];
}

/** Writes the ground data (only when SLICE.on, after the material exists). */
export function writeSliceGround(m: { data: Record<string, unknown>; textures: Record<string, unknown> }): void {
  // (b3 pick g3: grey-olive dry ground, creative-7 r1 'dry umber'; a saturated gold read as flat orange paint up close)
  // (summer, light-7 22:5x: the tan dry ground held the grass boxes at g/r 1.18 vs 1.3 wanted: dryness 0.18)
  // (summer, light-7 w8: mossier ground under the grass: dryness 0.12)
  m.data.sgdDry = [SUMMER && SLICE.grass === 'mix' ? 0.12 : DRY[SLICE.grass], 0.9, 2.3, 1.6];
  m.data.sgdGold = [...linHex(0x948a74), 0];
  m.data.sgdGreen = [...linHex(SUMMER ? 0x4e6232 : 0x8a9450), SUMMER ? 0.8 : 0.7];
  m.data.sgdGrit = [0.3, 12, 28, 0.22];
  // CC0 ground detail (see the bit): tiles per m soil / dirt, texture hue mix, rotated-tap mix; albedo fade start /
  // end m, normal fade start / end m; soil / dirt mean linear luminance (texLoad thumbs), dirt edge (height) amount;
  // soil / dirt contrast pow, soil / dirt normal tilt; normal-map xy bias (packed means: soil 138/137, dirt 127/126.5);
  // AO gain soil / dirt (soil AO mean 0.48 -> ~0.89 as dirt), AO amount soil / dirt
  const soilA = sliceTex('soilA');
  const dirtA = sliceTex('dirtA');
  m.textures.sgdSoilA = soilA;
  m.textures.sgdSoilB = sliceTex('soilB');
  m.textures.sgdDirtA = dirtA;
  m.textures.sgdDirtB = sliceTex('dirtB');
  const nb = (v: number): number => (v / 255) * 2 - 1;
  // (summer: the brown soil texture hue 0.25 -> 0.15, so the moss green holds)
  m.data.sgdTex = [0.6, 0.7, SUMMER ? 0.15 : 0.25, 0.3];
  m.data.sgdTexF = [14, 30, 10, 22];
  m.data.sgdTexM = [texMeanLin(soilA) || 0.1, texMeanLin(dirtA) || 0.1, 0.9, 0];
  m.data.sgdTexP = [0.8, 0.85, 0.5, 0.8];
  m.data.sgdTexB = [nb(138.0), nb(137.1), nb(127.1), nb(126.5)];
  m.data.sgdTexA = [1.85, 1.0, 1.0, 1.0];
  // warm shade fill, as the grass (b5 w3; summer: light-7's grass shade #A8A892 mirrored)
  m.data.shadowTint = [...linHex(SUMMER ? 0xa8a892 : 0xb8a08a), 0.7];
}

// (lead + creative-7 b6: the path read as a saturated chocolate ribbon; greyer, ~10 % lighter, stony; lead b10: still a
// touch red next to the grey-olive flagstones -> greyer again)
// (summer, light-7 + lead 22:5x: #6E5B46 read red-brown and large next to the green: an olive-grey earth instead;
// dark / pale keep the b15 ratios)
const cDirt = linHex(SUMMER ? 0x6a6550 : 0x80786c);
const cDirtDark = linHex(SUMMER ? 0x4a4738 : 0x5a554d);
const cDirtPale = linHex(SUMMER ? 0x8e8a72 : 0xa49e90);

function hash2(x: number, z: number): number {
  const s = Math.sin(x * 127.1 + z * 311.7) * 43758.5453;
  return s - Math.floor(s);
}

function vnoise(x: number, z: number): number {
  const ix = Math.floor(x);
  const iz = Math.floor(z);
  const fx = x - ix;
  const fz = z - iz;
  const ux = fx * fx * (3 - 2 * fx);
  const uz = fz * fz * (3 - 2 * fz);
  const a = hash2(ix, iz) + (hash2(ix + 1, iz) - hash2(ix, iz)) * ux;
  const b = hash2(ix, iz + 1) + (hash2(ix + 1, iz + 1) - hash2(ix, iz + 1)) * ux;
  return a + (b - a) * uz;
}

/**
 * The mortar strip under the flagstones as warm trodden earth (CPU, linear rgb in place). `mortar` = the terrain's own
 * mortar weight (0..1). ~1.4 m patches of dark umber / ochre, a paler dust in between; slice only.
 */
export function sliceGroundPath(out: number[], x: number, z: number, mortar: number): void {
  if (!SLICE.on || mortar <= 0) return;
  const n = vnoise(x * 0.7, z * 0.7) * 0.65 + vnoise(x * 2.3 + 5.1, z * 2.3 + 1.7) * 0.35;
  const v = 0.82 + 0.3 * vnoise(x * 5.3 + 9.2, z * 5.3 + 3.3);
  const k = Math.min(1, mortar * 0.7);
  for (let i = 0; i < 3; i++) {
    const dark = cDirtDark[i] + (cDirt[i] - cDirtDark[i]) * Math.min(1, n * 1.6);
    const c = dark + (cDirtPale[i] - dark) * Math.max(0, n - 0.6) * 1.5;
    out[i] = out[i] * (1 - k) + c * v * k;
  }
}
