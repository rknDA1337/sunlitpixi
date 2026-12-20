import { Pass3D, type Pass3D as Pass3DType } from '@pixi/3d';
import { OutlinePass, SsaoEffect, normalOutput } from '@pixi/3d/extras';
import { PERF14 } from '../perf14Flag';
import { reflOutput } from '../refl/reflOutput';
import { REFL10 } from '../refl/refl10Flag';
import { withRefl10 } from '../refl';
import { SLICE } from './sliceFlag';

/**
 * Wave 7 slice SSAO (owner: pbr-7). Contact-scale ambient occlusion: GI M1 already does the large-scale GTAO, so this
 * one grounds grass tufts, stones and crystal bases (radius ~0.35 m) and fades out by 30-60 m. It runs before the ink
 * outline pass (crisp lines on top) and before the GI pass (main.ts wraps this list with withSunlitGi, which inserts
 * GI before the bloom). Flag off or `sliceSsao=0`: the list is returned unchanged.
 * Dev: `__sunlitSlice.ssao` = the effect (radius, intensity, bias, power, samples, maxDistance, enabled).
 */
export const SLICE_SSAO = { radius: 0.35, intensity: 2.0, bias: 0.02, power: 2.0, samples: 12, fadeDistance: [30, 60] as [number, number] };

/** Mutable contact-AO state read by SunlitGiEffect when PERF14.foldSsao is active. */
export const CONTACT_AO = {
  radius: SLICE_SSAO.radius,
  intensity: SLICE_SSAO.intensity,
  bias: SLICE_SSAO.bias,
  power: SLICE_SSAO.power,
  samples: SLICE_SSAO.samples,
  maxDistance: SLICE_SSAO.radius * 0.65,
  blurStep: 1.0,
  fadeDistance: [...SLICE_SSAO.fadeDistance] as [number, number] | null,
  enabled: SLICE.on && SLICE.ssao,
};

/**
 * Keeps scene outputs (`normalOutput` and `reflOutput` when REFL10.on) anchored on the persistent pass list
 * so toggling `SsaoEffect`, `SunlitGiEffect`, or `Refl10Effect` `.enabled` never changes `sceneOutputs` or triggers
 * scene material shader recompiles.
 */
class SceneOutputAnchorPass extends Pass3D {
  readonly stage = 'afterTransparent' as const;
  readonly requiredOutputs = [normalOutput, ...(REFL10.on ? [reflOutput] : [])];
  build(): void {}
}

let ssao: SsaoEffect | null = null;

function makeContactAoProxy(): Record<string, unknown> {
  return {
    get enabled() { return CONTACT_AO.enabled; },
    set enabled(v: boolean) { CONTACT_AO.enabled = !!v; },
    get radius() { return CONTACT_AO.radius; },
    set radius(v: number) { CONTACT_AO.radius = v; },
    get intensity() { return CONTACT_AO.intensity; },
    set intensity(v: number) { CONTACT_AO.intensity = v; },
    get bias() { return CONTACT_AO.bias; },
    set bias(v: number) { CONTACT_AO.bias = v; },
    get power() { return CONTACT_AO.power; },
    set power(v: number) { CONTACT_AO.power = v; },
    get samples() { return CONTACT_AO.samples; },
    set samples(v: number) { CONTACT_AO.samples = v; },
    get maxDistance() { return CONTACT_AO.maxDistance; },
    set maxDistance(v: number) { CONTACT_AO.maxDistance = v; },
    get blurStep() { return CONTACT_AO.blurStep; },
    set blurStep(v: number) { CONTACT_AO.blurStep = v; },
    get fadeDistance() { return CONTACT_AO.fadeDistance; },
    set fadeDistance(v: [number, number] | null) { CONTACT_AO.fadeDistance = v ? [v[0], v[1]] : null; },
  };
}

export function withSliceSsao(passes: Pass3DType[]): Pass3DType[] {
  const list = [...passes];
  if (PERF14.on) {
    list.unshift(new SceneOutputAnchorPass());
  }

  // refl-10 (wave 10): the reflection effect goes in after the SSAO (look/refl/index.ts; unchanged list unless `refl10=1`)
  if (!SLICE.on || !SLICE.ssao) return withRefl10(list);

  if (PERF14.foldSsao) {
    CONTACT_AO.enabled = true;
    const g = globalThis as unknown as { __sunlitSlice?: Record<string, unknown> };
    g.__sunlitSlice = { ...(g.__sunlitSlice ?? {}), ssao: makeContactAoProxy() };
    return withRefl10(list);
  }

  const dpr = typeof window !== 'undefined' ? Math.min(window.devicePixelRatio || 1, 2) : 1;
  ssao = PERF14.halfSsao
    ? new SsaoEffect({ ...SLICE_SSAO, sceneNormals: true, resolution: 0.5 * dpr, blurStep: 1.0 })
    : new SsaoEffect({ ...SLICE_SSAO, sceneNormals: true });
  const at = list.findIndex((p) => p instanceof OutlinePass);
  list.splice(at < 0 ? Math.max(0, list.length - 2) : at, 0, ssao);
  const g = globalThis as unknown as { __sunlitSlice?: Record<string, unknown> };
  g.__sunlitSlice = { ...(g.__sunlitSlice ?? {}), ssao };
  return withRefl10(list);
}
