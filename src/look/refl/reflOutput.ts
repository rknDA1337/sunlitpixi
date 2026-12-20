import type { SceneOutput, ShaderBit } from '@pixi/3d';

/**
 * refl-10 scene output 'refl' (rgb10a2unorm, one more MSAA colour attachment; it exists only while the reflection effect
 * is in the pass list, i.e. `refl10=1`):
 *   r = perceptual roughness of the reflective surface (0 mirror .. 1 matte)
 *   g = reflection weight in 4 bands (Neon r1, r2): 0 = none; stone 0.02..0.24 (floors: gloss floor + wet darken),
 *       glass 0.27..0.46 (crystals: pure Fresnel), iron 0.52..0.74, gold 0.80..1.00
 *       (weight 0..1 maps linearly across its band; decode in REFL_BAND_WGSL)
 *   b = the surface's own linear view depth, log-encoded (REFL_Z_NEAR .. REFL_Z_FAR, ~1 % steps): the post pass rejects
 *       a pixel where the scene depth is nearer than this (an ink hull or a custom-template surface drew over it)
 *   a = 1 where an engine-template opaque / glass surface drew (2 bits)
 * Every opaque and transmission material on the engine template writes b and a (reflDefaultBit, the 'end' slot) and
 * leaves r = g = 0; opted-in material bits write only `.r` and `.g` (any slot), so the order of the bits does not matter.
 */
// (Neon r2) 0.1..200 m: ~0.75 % per 10-bit step (was 0.05..2000: 1.04 %); the hull tolerance stays 1.5 / 3 %
export const REFL_Z_NEAR = 0.1;
export const REFL_Z_FAR = 200;

/** WGSL: linear view depth (m, positive) -> the 0..1 log code, and back (shared by the bits and the post pass). */
export const REFL_Z_WGSL = /* wgsl */ `
const RF_LZ0: f32 = ${Math.log2(REFL_Z_NEAR).toFixed(6)};
const RF_LZR: f32 = ${(Math.log2(REFL_Z_FAR) - Math.log2(REFL_Z_NEAR)).toFixed(6)};
fn rfEncodeZ(z: f32) -> f32 {
  return clamp((log2(max(z, 1e-4)) - RF_LZ0) / RF_LZR, 0.0, 1.0);
}
fn rfDecodeZ(c: f32) -> f32 {
  return exp2(c * RF_LZR + RF_LZ0);
}
`;

export const reflDefaultBit: ShaderBit = {
  name: 'refl10Default',
  outputs: { refl: 'vec4<f32>' },
  gpu: {
    header: REFL_Z_WGSL,
    fragment: {
      end: /* wgsl */ `
  {
    // linear view depth from the fragment's own depth (the same projection the post pass inverts)
    let rfP = camera.uProjectionMatrix;
    let rfZ = rfP[3].z / min(input.position.z + rfP[2].z, -1e-6);
    outputs.refl.b = rfEncodeZ(rfZ);
    outputs.refl.a = 1.0;
  }`,
    },
  },
};

export const reflOutput: SceneOutput = {
  name: 'refl',
  format: 'rgb10a2unorm',
  bits: { opaque: reflDefaultBit, transmission: reflDefaultBit },
};

/** The bands of g: a material bit tags its surface with a kind, a roughness and a weight (WGSL exprs). 'dielectric' =
 *  stone floors (the composite adds the gloss floor and the wet darken); 'glass' = crystals (pure Fresnel, F0 0.06). */
export type ReflKind = 'dielectric' | 'glass' | 'iron' | 'gold';
const BAND: Record<ReflKind, [number, number]> = { dielectric: [0.02, 0.22], glass: [0.27, 0.19], iron: [0.52, 0.22], gold: [0.8, 0.2] };
export const reflTag = (kind: ReflKind, r: string, w: string): string => {
  const [b0, bw] = BAND[kind];
  return `outputs.refl.r = clamp(${r}, 0.0, 1.0); outputs.refl.g = select(0.0, ${b0.toFixed(2)} + clamp(${w}, 0.0, 1.0) * ${bw.toFixed(2)}, (${w}) > 0.001);`;
};

/** A metal tag whose band is chosen at run time (gold > 0.5: gold, else iron): for a bit shared by both metals. */
export const reflTagMetal = (r: string, w: string, gold: string): string =>
  `outputs.refl.r = clamp(${r}, 0.0, 1.0); outputs.refl.g = select(0.0, select(0.52 + clamp(${w}, 0.0, 1.0) * 0.22, 0.80 + clamp(${w}, 0.0, 1.0) * 0.20, (${gold}) > 0.5), (${w}) > 0.001);`;

/** WGSL decode of g: x = weight 0..1, y = band (0 none, 1 stone, 2 iron, 3 gold, 4 glass). */
export const REFL_BAND_WGSL = /* wgsl */ `
fn rfBand(g: f32) -> vec2<f32> {
  if (g < 0.015) { return vec2<f32>(0.0, 0.0); }
  if (g < 0.255) { return vec2<f32>(clamp((g - 0.02) / 0.22, 0.0, 1.0), 1.0); }
  if (g < 0.49) { return vec2<f32>(clamp((g - 0.27) / 0.19, 0.0, 1.0), 4.0); }
  if (g < 0.77) { return vec2<f32>(clamp((g - 0.52) / 0.22, 0.0, 1.0), 2.0); }
  return vec2<f32>(clamp((g - 0.8) / 0.2, 0.0, 1.0), 3.0);
}
`;
