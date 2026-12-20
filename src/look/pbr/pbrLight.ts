import type { ShaderBit } from '@pixi/3d';
import { PROBE_TOON_WGSL } from '../gi/probes/probeLook';
import { SLICE } from './sliceFlag';

/**
 * Light units for the slice PBR surfaces (owner: pbr-7). Calibrated with the grey card pair (docs/pbr/README.md).
 * - `direct`: @pixi/3d's PBR divides direct light by pi; ToonMaterial does not (a toon sun of 1.0 lights a face-on
 *   surface at its albedo). x pi puts a PBR face on the toon level.
 * - `lift` (M2): the toon bands lift mid N.L (0.58 of the sun from N.L 0.075 up). A PBR up-facing surface under the
 *   18 deg sun (N.L 0.31) read ~20 % darker than the toon lawn around it. The diffuse term takes
 *   mix(N.L, soft band, lift); soft band = 0.58 x smoothstep(0, 0.15, N.L) + 0.42 x smoothstep(0.2, 0.6, N.L), a
 *   smoothed copy of the toon 2-band key instead of N.L (per light, so the terminator and the cast shadow stay where they are).
 * - `ambient`: scales the IBL + AmbientLight term (the golden-hour HDR is normalised to a sky mean of 1, far above the
 *   toon fill); `tint` moves its hue onto the toon fill (violet-to-warm shade). `litCut`: the toon replaces its fill
 *   with the sun on lit faces (fill x (1 - W)); PBR adds the whole IBL on top, so a sun-facing PBR card read ~20 %
 *   brighter. The ambient term takes x (1 - litCut x W), W = the toon band weight of the sun (0.58 from N.L 0.075,
 *   1.0 from N.L 0.4, as celToonBit's 2-band key).
 * - Point / spot lights (M2): the toon pool (celToonBit: color x attenuation x sqrt(N.L), compressed by
 *   1 / (1 + 0.45 max)) instead of the PBR term x pi. The pool reads the albedo at luminance <= 0.35 (bright texture
 *   speckles clipped white next to the fireflies). M3 gate fix: the snippet restores directLight to its value before
 *   the point light (the lobe's add is undone in place, never subtracted at the end): a firefly a few cm from a
 *   surface has attenuation ~1/d^2 and a GGX peak ~1e4, so sun + point lost the sun in fp32 rounding (or Inf - Inf =
 *   NaN) and the cancelled sum burned a white bloom orb (arch pillar ff (820, 660), trunk dots). The pool attenuation
 *   is clamped and the output is clamped to [0, 4] (NaN -> 0 on min/max).
 * - Soft cap (M2): the toon curve (knee 0.92, ceiling 1.12, hue preserving) on the lit sum, so lit PBR stays under
 *   the bloom knee like every toon surface; emissive is added after it.
 * - GI (pbrLightGiBit): the M2 probe grid (probeLook.ts) as for the toon stone/bark: bounce light + the fill scale
 *   (sky visibility) on the ambient term. Bind with probeMaterial(m, 'meadow', family) after applyPbrLight.
 */
export const PBR_LIGHT = { direct: Math.PI, ambient: 0.36, lift: 1.0, litCut: 0.85, tint: [1.19, 0.95, 0.82] as [number, number, number] };

/**
 * Summer (wave 8, light-8 A/B shots/light8/tint2/tint-sheet.png, Neon w8 j1): the summer HDR is the daylight
 * kloofendal_43d_clear_puresky (live since 2026-12-05 23:17), so the effective summer meadow PBR tint is a neutral-cool
 * (0.94, 0.98, 1.08): SUMMER_TINT_K = that / PBR_LIGHT.tint = (0.790, 1.032, 1.317). (Wave 7 r2 had b15 x
 * (0.95, 0.99, 1.06) = (1.13, 0.94, 0.87), set for the sunset HDR.) Autumn (and no `SLICE.season` field) = b15.
 * Dungeon materials: pass `zone: 'dungeon'` (or a tint).
 */
const SUMMER_TINT: [number, number, number] = [0.94, 0.98, 1.08];
const SUMMER_TINT_K = SUMMER_TINT.map((v, i) => v / PBR_LIGHT.tint[i]) as [number, number, number];
const SUMMER = (SLICE as { season?: string }).season === 'summer';

export interface PbrLightOptions {
  /** 'dungeon': no season tint (the meadow sun and HDR do not reach it) */
  zone?: 'meadow' | 'dungeon';
  direct?: number;
  ambient?: number;
  lift?: number;
  litCut?: number;
  tint?: [number, number, number];
}

/** Writes the light-unit uniforms (`pbrLight`, `pbrTint`; `zGi` placeholder for the GI variant). */
export function applyPbrLight(m: { data: Record<string, unknown> }, o: PbrLightOptions = {}): void {
  const s = SUMMER && o.zone !== 'dungeon' ? SUMMER_TINT_K : [1, 1, 1];
  const t = o.tint ?? (PBR_LIGHT.tint.map((v, i) => v * s[i]) as [number, number, number]);
  m.data.pbrLight = [o.direct ?? PBR_LIGHT.direct, o.ambient ?? PBR_LIGHT.ambient, o.lift ?? PBR_LIGHT.lift, 0];
  m.data.pbrTint = [t[0], t[1], t[2], o.litCut ?? PBR_LIGHT.litCut];
  if (!('zGi' in m.data)) m.data.zGi = [0, 0, 0, 0];
}

export const PBR_LIGHT_BINDINGS = { pbrLight: 'vec4<f32>', pbrTint: 'vec4<f32>' } as const;

const PRE = /* wgsl */ `
  var plLift = vec3<f32>(0.0);
  var plW = 0.0;
  var plDirPrev = vec3<f32>(0.0);
  var plPt = vec3<f32>(0.0);
`;

const PER_LIGHT = /* wgsl */ `
    {
      // the PBR lobe added this light to directLight just before this snippet
      let plN = max(nDotL, 0.0);
      if (light.kind == LIGHT_DIRECTIONAL) {
        plLift += light.color * attenuation * shadow * (mix(plN, 0.58 * smoothstep(0.0, 0.15, plN) + 0.42 * smoothstep(0.2, 0.6, plN), material.pbrLight.z) - plN);
        let plS = plN * shadow;
        plW += 0.58 * smoothstep(0.05, 0.1, plS) + 0.42 * smoothstep(0.35, 0.45, plS);
        plDirPrev = directLight;
      } else {
        // point / spot: undo the lobe's add (no huge term ever enters directLight), then the toon's soft pool
        directLight = plDirPrev;
        plPt += light.color * min(attenuation, 64.0) * shadow * sqrt(clamp(nDotL, 0.0, 1.0));
      }
    }
`;

/** finalColor was just written as ambient * occlusion + directLight + emissive; rebuild it in toon light units. */
function post(gi: boolean): string {
  return /* wgsl */ `
  {
    ${gi ? 'let plGi = giProbeToon(input.vPosition.xyz, normal, material.zGi);' : 'let plGi = vec4<f32>(0.0, 0.0, 0.0, 1.0);'}
    let plPMax = max(plPt.r, max(plPt.g, plPt.b));
    // ambient (IBL diffuse + specular + AmbientLight) in toon fill units, soft-compressed on its own (knee 0.5,
    // ceiling 0.75): at grazing angles the IBL specular reflected the HDR sun lobe at full Fresnel (white dots on bevels);
    // the shade levels the cards matched (~0.3) sit under the knee
    var plAmb = ambient * occlusion * (material.pbrLight.y * material.pbrTint.rgb) * plGi.w * (1.0 - material.pbrTint.w * clamp(plW, 0.0, 1.0));
    let plAPeak = max(plAmb.r, max(plAmb.g, plAmb.b));
    let plAX = max(plAPeak - 0.5, 0.0) / 0.25;
    plAmb *= select(1.0, (0.5 + 0.25 * plAX / (1.0 + plAX)) / max(plAPeak, 1e-5), plAPeak > 0.5);
    var plLit = plAmb
              + directLight * material.pbrLight.x
              + albedo * (1.0 - metallic) * plLift * (material.pbrLight.x * INV_PI)
              + albedo * plGi.rgb * occlusion
              + albedo * min(1.0, 0.35 / max(dot(albedo, vec3<f32>(0.2126, 0.7152, 0.0722)), 1e-3)) * (1.0 - metallic) * plPt / (1.0 + plPMax * 0.45);
    let plPeak = max(plLit.r, max(plLit.g, plLit.b));
    let plX = max(plPeak - 0.92, 0.0) / 0.2;
    let plMapped = select(plPeak, 0.92 + 0.2 * plX / (1.0 + plX), plPeak > 0.92);
    finalColor = min(max(plLit * (plMapped / max(plPeak, 0.00001)) + emissive, vec3<f32>(0.0)), vec3<f32>(4.0));
  }
`;
}

/** Light units + lift + soft cap (cards, any slice Material3D without GI). Put it after the material bits. */
export const pbrLightBit: ShaderBit = {
  name: 'pbrSliceLight',
  bindings: { material: { ...PBR_LIGHT_BINDINGS } },
  gpu: { fragment: { lobePreLighting: PRE, lobePerLight: PER_LIGHT, lobePostLighting: post(false) } },
};

/** The same plus the M2 GI probe term (meadow PBR surfaces). Put it after the material bits; probeMaterial() binds it. */
export const pbrLightGiBit: ShaderBit = {
  name: 'pbrSliceLightGi',
  textures: ['giProbe'],
  bindings: { material: { ...PBR_LIGHT_BINDINGS, zGi: 'vec4<f32>' } },
  gpu: {
    header: PROBE_TOON_WGSL,
    fragment: { lobePreLighting: PRE, lobePerLight: PER_LIGHT, lobePostLighting: post(true) },
  },
};
