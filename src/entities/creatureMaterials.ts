import type { ShaderBit } from '@pixi/3d';
import type { ToonMaterial } from '@pixi/3d/extras';

/**
 * Creature shader bits (creatures-owned).
 *
 * `localColorBit` (postBit, after celToonBit): keeps part of a surface's local colour under strongly
 * coloured lights. The lit brightness stays; only the light's hue is pulled back toward the albedo hue.
 * Without it the nave's orange brazier light turns bone salmon and the iron pot copper, and the
 * cyan crystal light turns the far skeleton teal: the materials stop reading as bone / iron / wood.
 * Painterly logic: a Ghibli background keeps local colour and lets light mostly change value.
 *
 * Binding: `localKeep` (x = amount 0..1; y = value floor as a fraction of the albedo luminance, so a pale
 * material stays pale in a dim coloured light; z = keep factor in shadow (1 = same as lit; lower lets the zone's
 * fill tint the shadow side); w = cool shadow amount (0..1: the kept colour turns a fixed cool blue-lilac on the
 * shadow side, whatever the zone's fill hue: warm-lit, cool-shadowed bone). The floor lifts the lit colour's
 * value and keeps its hue.
 */
export const localColorBit: ShaderBit = {
  name: 'creaturesLocalColor',
  bindings: { material: { localKeep: 'vec4<f32>' } },
  gpu: {
    fragment: {
      lobePostLighting: /* wgsl */ `{
    let lkW = vec3<f32>(0.2126, 0.7152, 0.0722);
    let lkLum = dot(finalColor, lkW);
    let lkAlb = max(dot(albedo, lkW), 0.02);
    let lkTarget = max(lkLum, lkAlb * material.localKeep.y);
    let lkLifted = finalColor * min(lkTarget / max(lkLum, 0.001), 4.0);
    let lkLit = smoothstep(0.12, 0.5, lkLum / lkAlb);
    let lkKeep = material.localKeep.x * mix(material.localKeep.z, 1.0, lkLit);
    let lkCool = mix(vec3<f32>(1.0), vec3<f32>(0.8, 0.88, 1.12), (1.0 - lkLit) * material.localKeep.w);
    finalColor = mix(lkLifted, albedo * (lkTarget / lkAlb) * lkCool, lkKeep);
  }`,
    },
  },
  gl: {
    fragment: {
      lobePostLighting: /* glsl */ `{
    vec3 lkW = vec3(0.2126, 0.7152, 0.0722);
    float lkLum = dot(finalColor, lkW);
    float lkAlb = max(dot(albedo, lkW), 0.02);
    float lkTarget = max(lkLum, lkAlb * material.localKeep.y);
    vec3 lkLifted = finalColor * min(lkTarget / max(lkLum, 0.001), 4.0);
    float lkLit = smoothstep(0.12, 0.5, lkLum / lkAlb);
    float lkKeep = material.localKeep.x * mix(material.localKeep.z, 1.0, lkLit);
    vec3 lkCool = mix(vec3(1.0), vec3(0.8, 0.88, 1.12), (1.0 - lkLit) * material.localKeep.w);
    finalColor = mix(lkLifted, albedo * (lkTarget / lkAlb) * lkCool, lkKeep);
  }`,
    },
  },
};

/** Sets the local-colour keep amount on a material built with `postBits: [localColorBit]`. */
export function setLocalKeep(m: ToonMaterial, amount: number, valueFloor = 0, shadowKeep = 1, coolShadow = 0): ToonMaterial {
  m.data.localKeep = [amount, valueFloor, shadowKeep, coolShadow];
  return m;
}
