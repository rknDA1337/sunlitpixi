import type { ShaderBit } from '@pixi/3d';
import { SLICE } from './sliceFlag';
import { SLICE_SEASON, SLICE_SUN_DIR } from './sliceLook';
import { SLICE_FOL_FN } from './sliceFoliage';
import { natGrassBits, writeNatGrass } from './natGrass';

/**
 * Slice grass (owner: light-7 since round 2; built by pbr-7, wave 7 M3): the reference's dry golden tussock grass, back-lit. Two bits on the meadow
 * ground-cover material (MeadowGroundCover.ts adds them behind `if (SLICE.on)`; meadowGrassBit itself is untouched):
 *
 * - sliceGrassColorBit (extraBits, after meadowGrassBit + inkMaskBit): warm / dry variation. A low-frequency dry field
 *   (two value-noise octaves over xz) plus a per-clump hash picks how dry each clump is; dry clumps take a straw /
 *   ochre / amber hue (per-clump hash) with the blade's own value ramp kept (dark roots, bright tips) and lifted
 *   (dry grass is lighter than green), tips a paler straw. Grass, tufts and far tufts only (wheat is gold already,
 *   flowers keep their colour); never on the ink picture's paper grass.
 * - sliceGrassGlowBit (postBits, after celToonBit's soft cap): back-lit translucency. The light that passes through
 *   the blades: sun colour x the sun shadow (per-light snippet, directional only: shadowed blades stay dark) x
 *   pow(max(dot(-V, L), 0), 4) (peaks when the eye looks toward the sun through the blades) x tip weight x a warm
 *   body colour (the blade's own hue, saturated toward amber). The add keeps the peak <= max(old peak, SG_CAP).
 *
 * `?sliceGrass=gold` (default: mostly dry, a few green clumps) | `mix` (half dry, in patches) | `green` (no recolour,
 * glow only). The GI foliage key accepts the dry hues behind the same flag (sunlitGiWgsl.ts).
 * Data: sgDry (dryness bias, field amount, value lift, tip pale), sgStraw / sgOchre / sgAmber (linear rgb),
 * sgSun (toward-sun xyz, dev view 0 | 1), sgGlow (strength, power, tip power, body sat).
 */
const SG_CAP = 1.2;

export const sliceGrassColorBit: ShaderBit = {
  name: 'sliceGrassColor',
  bindings: {
    material: { sgDry: 'vec4<f32>', sgStraw: 'vec4<f32>', sgOchre: 'vec4<f32>', sgAmber: 'vec4<f32>', sgHue: 'vec4<f32>', sgFol: 'vec4<f32>' },
  },
  gpu: {
    header: /* wgsl */ `${SLICE_FOL_FN}
fn sgHash(p: vec2<f32>) -> f32 {
  var p3 = fract(vec3<f32>(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}
fn sgNoise(p: vec2<f32>) -> f32 {
  let i = floor(p);
  let f = fract(p);
  let u = f * f * (3.0 - 2.0 * f);
  return mix(mix(sgHash(i), sgHash(i + vec2<f32>(1.0, 0.0)), u.x),
             mix(sgHash(i + vec2<f32>(0.0, 1.0)), sgHash(i + vec2<f32>(1.0, 1.0)), u.x), u.y);
}
`,
    fragment: {
      material: /* wgsl */ `
  {
    let sgLuma = vec3<f32>(0.2126, 0.7152, 0.0722);
    let sgKind = instance.mgParam.w;
    let sgIsGrass = select(0.0, 1.0, sgKind < 1.5 || sgKind > 3.5);
    var sgInk = 0.0;
    if (material.inkMask.x > 0.0 || material.inkMask.y < 1.19) {
      sgInk = inkMaskAt(input.vPosition);
    }
    let sgP = input.vPosition.xz;
    let sgN = sgNoise(sgP * 0.07) * 0.6 + sgNoise(sgP * 0.23 + vec2<f32>(7.3, 2.1)) * 0.4;
    let sgH = fract(instance.mgParam.x * 23.71 + instance.mgParam.y * 5.13);
    let sgDryK = smoothstep(0.35, 0.65, material.sgDry.x + (sgN - 0.5) * material.sgDry.y + (sgH - 0.5) * 0.3);
    // (pbr-7b, creative-7 r1: straw the most common hue, ochre less, amber rare; sgHue = ochre lo / hi, amber lo)
    let sgC = mix(mix(material.sgStraw.rgb, material.sgOchre.rgb, smoothstep(material.sgHue.x, material.sgHue.y, sgH)), material.sgAmber.rgb, smoothstep(material.sgHue.z, 1.0, sgH));
    let sgV = clamp(input.vUV.y, 0.0, 1.0);
    let sgL = dot(albedo, sgLuma);
    var sgDryCol = sgC * (sgL / max(dot(sgC, sgLuma), 1e-4)) * material.sgDry.z;
    // tips: paler straw (sun-bleached)
    sgDryCol = mix(sgDryCol, sgDryCol * vec3<f32>(1.04, 1.02, 1.0) + vec3<f32>(0.02, 0.018, 0.012), sgV * sgV * material.sgDry.w);
    albedo = mix(albedo, sgDryCol, sgDryK * sgIsGrass * (1.0 - sgInk));
    // (pbr-7b, note 4) green non-grass groundcover (ferns + wheat bases share kind 2): the canopy's late-summer olive
    let sgGreenK = smoothstep(0.02, 0.1, albedo.g - max(albedo.r, albedo.b));
    albedo = mix(albedo, sliceFolRamp(albedo, material.sgFol.x), material.sgFol.w * sgGreenK * (1.0 - sgIsGrass) * (1.0 - sgInk));
  }
`,
    },
  },
};

export const sliceGrassGlowBit: ShaderBit = {
  name: 'sliceGrassGlow',
  bindings: { material: { sgSun: 'vec4<f32>', sgGlow: 'vec4<f32>', sgGlow2: 'vec4<f32>' } },
  gpu: {
    fragment: {
      lobePreLighting: /* wgsl */ `
  var sgShadow = 0.0;
  var sgSunCol = vec3<f32>(0.0);
`,
      lobePerLight: /* wgsl */ `
    if (light.kind == LIGHT_DIRECTIONAL) {
      sgShadow = shadow;
      sgSunCol = light.color * attenuation;
    }
`,
      lobePostLighting: /* wgsl */ `
  {
    let sgLuma = vec3<f32>(0.2126, 0.7152, 0.0722);
    let sgKind = instance.mgParam.w;
    // grass, tufts, wheat, far tufts; flowers a little (petals are thin too)
    let sgK = select(1.0, 0.35, abs(sgKind - 3.0) < 0.5);
    var sgInk = 0.0;
    if (material.inkMask.x > 0.0 || material.inkMask.y < 1.19) {
      sgInk = inkMaskAt(input.vPosition);
    }
    let sgL = normalize(material.sgSun.xyz);
    // (pbr-7b, creative-7 r1) a wide wrap lobe under the tight one: the right half of the ff frame (eye ~90 deg off the sun)
    // had a view term of ~0; sgGlow2 = (wrap strength, wrap power, amber mix of the body, peak cap)
    let sgVL = dot(-normalize(viewDir), sgL);
    let sgInto = pow(max(sgVL, 0.0), material.sgGlow.y) + material.sgGlow2.x * pow(clamp(sgVL * 0.5 + 0.5, 0.0, 1.0), material.sgGlow2.y);
    let sgTip = pow(clamp(input.vUV.y, 0.0, 1.0), material.sgGlow.z);
    let sgPk = max(albedo.r, max(albedo.g, albedo.b));
    let sgHue = albedo / max(sgPk, 1e-4);
    let sgBody = mix(vec3<f32>(dot(sgHue, sgLuma)), sgHue, material.sgGlow.w) * mix(vec3<f32>(1.0), vec3<f32>(1.0, 0.72, 0.38), material.sgGlow2.z);
    let sgAdd = sgBody * sgSunCol * (sgShadow * sgInto * sgTip * sgK * material.sgGlow.x * (1.0 - sgInk));
    let sgOld = max(finalColor.r, max(finalColor.g, finalColor.b));
    let sgAddPk = max(sgAdd.r, max(sgAdd.g, sgAdd.b));
    finalColor += sgAdd * clamp((max(sgOld, material.sgGlow2.w) - sgOld) / max(sgAddPk, 1e-5), 0.0, 1.0);
    // dev view (sgSun.w = 1): r = sun shadow, g = view term, b = tip weight
    if (material.sgSun.w > 0.5) { finalColor = vec3<f32>(sgShadow, sgInto, sgTip); }
  }
`,
    },
  },
};

type Mat = { data: Record<string, unknown> };

function linHex(hex: number): [number, number, number] {
  const f = (v: number): number => (v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4));
  return [f(((hex >> 16) & 255) / 255), f(((hex >> 8) & 255) / 255), f((hex & 255) / 255)];
}

/** Dryness bias per `?sliceGrass` option (the `mix` bias per season: autumn 0.5 = b15, summer drier patches only). */
const DRY = { gold: 0.7, mix: SLICE_SEASON.grassDry[0], green: 0 } as const;

/** Colour bits (after meadowGrassBit + inkMaskBit) and post bits (after celToonBit); empty when the slice is off. */
export function sliceGrassBits(): { extra: ShaderBit[]; post: ShaderBit[] } {
  if (!SLICE.on) return { extra: [], post: [] };
  // (nature-8, wave 8 item 3) natGrass blade form / sheen / petals: empty unless `?natGrass=1` (natGrass.ts)
  const nat = natGrassBits();
  return {
    extra: [...(SLICE.grass === 'green' ? [] : [sliceGrassColorBit]), ...nat.extra],
    post: [sliceGrassGlowBit, ...nat.post],
  };
}

/** Writes the slice grass data (call after the material exists, only when SLICE.on). */
export function writeSliceGrass(m: Mat): void {
  // tuning handle for run-time sweeps (light-8; the batched mesh hides its material): __sliceGrassMat.data.sgGlow etc.,
  // then __sliceGrassMat.update()
  (globalThis as unknown as { __sliceGrassMat?: Mat }).__sliceGrassMat = m;
  // the old unshadowed tip glow (meadowGrassBit mgSun.w 0.9) gives way to the shadow-gated translucency
  const sun = m.data.mgSun as number[] | Float32Array | undefined;
  if (sun) sun[3] = 0.3;
  m.data.sgSun = [SLICE_SUN_DIR[0], SLICE_SUN_DIR[1], SLICE_SUN_DIR[2], 0];
  m.data.sgGlow = [...SLICE_SEASON.grassGlow];
  m.data.sgGlow2 = [0.35, 2.2, 0.3, SG_CAP];
  // warm shade fill (creative-7 r1: the lavender sky fill turned the blade shade violet-grey; b5 sweep pick w3)
  m.data.shadowTint = [...linHex(SLICE_SEASON.grassShade[0]), SLICE_SEASON.grassShade[1]];
  writeNatGrass(m);
  if (SLICE.grass === 'green') return;
  m.data.sgDry = [DRY[SLICE.grass], SLICE_SEASON.grassDry[1], SLICE_SEASON.grassDry[2], SLICE_SEASON.grassDry[3]];
  // olive ramp for ferns / wheat bases (sliceFoliage.ts; tip luminance, -, -, amount). The wheat band's gold is the
  // meadow's wheat albedo + far paint: the grass glow, this ramp and a wheat-head tint (light-8 sweeps 23:2x-23:5x,
  // shots/light8/wk) do not move it (g/r 1.06-1.08); nature-8 owns it.
  m.data.sgFol = [0.3, 0, 0, SLICE_SEASON.ferns];
  // (pbr-7b, creative-7 r1) paler chroma (only the hue counts: the bit keeps the blade's own value), albedo b / r >= ~0.6
  // (b15 autumn: #eacb8c / #dcb06c / #cc9258, split 0.55 / 0.95 / 0.92; summer: straw only, ochre rare, amber off)
  m.data.sgStraw = [...linHex(SLICE_SEASON.straw), 0];
  m.data.sgOchre = [...linHex(SLICE_SEASON.ochre), 0];
  m.data.sgAmber = [...linHex(SLICE_SEASON.amber), 0];
  m.data.sgHue = [...SLICE_SEASON.grassHue, 0];
}
