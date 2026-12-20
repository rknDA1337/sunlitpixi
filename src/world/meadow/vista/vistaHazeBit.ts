import type { ShaderBit } from '@pixi/3d';
import { MEADOW_FOG_LIFT, lin } from '../../../look/palette';
import { SLICE } from '../../../look/pbr/sliceFlag';
import { SLICE_SKY, SLICE_SUN_DIR } from '../../../look/pbr/sliceLook';

/**
 * (light-8, wave 8 item 2; Neon round 1) With the slice and the vista on (`sliceVista`, default on): a sun-aligned Mie
 * forward glow inside the haze, pow(max(dot(V, sun), 0), 6) x strength, season colour #FFE2B0 summer / #FFAC66 autumn,
 * strength 0.25 x the sky glow strength / 0.85 (summer 0.12, autumn 0.38), so the ridge haze follows the sky's own sun
 * haze (SLICE_SKY). Flag off or `sliceVista=0`: the shader string and the bindings are the shipped ones.
 */
const MIE_ON = SLICE.on && SLICE.vista;
const MIE = lin(SLICE.season === 'autumn' ? 0xffac66 : 0xffe2b0, 0.25 * (SLICE_SKY.glowStrength / 0.85));
const MIE_SUN = SLICE_SUN_DIR.map((v) => v.toFixed(4)).join(', ');

/**
 * Aerial perspective for far vista meshes (owner: look-dev). Use on materials built with `fog: false`.
 *
 * The frozen meadow fog (smoothstep 70 -> 300 m) would erase anything placed 230+ m away (83-93 %),
 * so far ridges carry their own, gentler distance haze instead: exponential with distance, capped,
 * thinner with altitude (snow caps stay crisp against the sky) and thicker at the foot, so the
 * base melts into the horizon / sea of clouds. It mixes toward global.uFogColor (= sky horizon), so
 * it stays on the frozen palette and follows the zone fog colour.
 *
 * Uniform (material.data.vistaHaze): (distance scale m, max haze 0..1, clear altitude m, foot altitude m)
 * Uniform (material.data.vistaFoot, wave 5): (foot colour from high cameras, linear rgb; w = on). From cameras above
 * MEADOW_FOG_LIFT.fromY the foot melts into this colour (the lavender sea) instead of the horizon (no turquoise ring).
 */
/** Vista haze materials and their own values: DAWN_AIR thins the haze (max haze x scale) during the trailer opening. */
const hazeMats: { mat: { data: Record<string, unknown> }; base: readonly [number, number, number, number] }[] = [];
let hazeScale = 1;

/** Set a material's vista haze and register it for setVistaHazeScale(). */
export function registerVistaHaze(mat: { data: Record<string, unknown> }, haze: readonly [number, number, number, number]): void {
  mat.data.vistaHaze = [haze[0], haze[1] * hazeScale, haze[2], haze[3]];
  if (MIE_ON) mat.data.vistaMie = [...MIE];
  hazeMats.push({ mat, base: haze });
}

/** Scale the max haze of every registered vista material (1 = their own values). Writes only on a change. */
export function setVistaHazeScale(s: number): void {
  if (s === hazeScale) return;
  hazeScale = s;
  for (const h of hazeMats) h.mat.data.vistaHaze = [h.base[0], h.base[1] * s, h.base[2], h.base[3]];
}

export const vistaHazeBit: ShaderBit = {
  name: 'vistaHaze',
  bindings: {
    material: {
      vistaHaze: 'vec4<f32>',
      vistaFoot: 'vec4<f32>',
      ...(MIE_ON ? { vistaMie: 'vec4<f32>' as const } : {}),
    },
  },
  gpu: {
    fragment: {
      end: /* wgsl */ `{
  let vh = material.vistaHaze;
  let vd = distance(input.vPosition, camera.uCameraPosition.xyz);
  let y = input.vPosition.y;
  var hz = (1.0 - exp(-vd / max(vh.x, 1.0))) * vh.y;
  hz *= mix(1.0, 0.62, smoothstep(0.0, vh.z, y));
  let vhFt = 1.0 - smoothstep(vh.w - 14.0, vh.w + 10.0, y);
  hz = mix(hz, 1.0, vhFt);
  // seen from above, the foot melts into the sea-rim lavender, not the horizon (0 at or below the lift's fromY)
  let vhUp = smoothstep(${MEADOW_FOG_LIFT.fromY.toFixed(1)}, ${MEADOW_FOG_LIFT.toY.toFixed(1)}, camera.uCameraPosition.y) * material.vistaFoot.w;
  ${MIE_ON ? 'var' : 'let'} vhC = mix(global.uFogColor, material.vistaFoot.rgb, vhFt * vhUp);
${MIE_ON ? `  // (light-8) sun-aligned Mie forward glow, inside the haze (setVistaHazeScale thins it too)
  vhC += material.vistaMie.rgb * pow(max(dot(normalize(input.vPosition - camera.uCameraPosition.xyz), vec3<f32>(${MIE_SUN})), 0.0), 6.0) * material.vistaMie.w;
` : ''}  finalColor = mix(finalColor, vhC, clamp(hz, 0.0, 1.0));
}`,
    },
  },
};
