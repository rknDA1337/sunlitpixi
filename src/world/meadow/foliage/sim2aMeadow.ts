import type { ShaderBit } from '@pixi/3d';
import { meadowGustBit } from '../../../fx/gpuSim/meadowFieldWgsl';
import { SLICE } from '../../../look/pbr/sliceFlag';
import { WIND, onWindTick } from '../wind';

/**
 * sim2-a (Team A.2 pass 2, wave 13): meadow ground cover pass 2. DEFAULT ON (`?sim2a=0` = off; requires `GROUND11.on`
 * and slice look). Wind bands (2.) are DEFAULT ON as well (`?sim2aWave=0` disables bands). Nothing here imports
 * MeadowFieldSim (avoids boot cycle with ground-11).
 *
 * 1. Lawn fill: mid tier fades in nearer (6-10 m, was 12-17 m) so low passes keep a full carpet between hero grass
 *    and mid tier; mid and far clumps widen with distance (sim2aFillBit), avoiding bald patches in aerial views.
 * 2. Rolling wind bands across wheat/grass: wide soft bands ~s2Band.x m apart roll downwind at s2Band.y m/s over the
 *    WHOLE meadow, modulated by closed-form `mfGust` (covering areas outside field texture). One band function
 *    (s2BandAt) and one shade (s2Shade) on every grass tier (sim2aWaveBit: the old clumps, hero, mid, far carpet) and
 *    on the lawn terrain under them (sim2aTerrainBandBit), so the band is continuous from the air. On a band the
 *    blades bow downwind and show their lighter, sun-catching side (value lift + a slight desaturation toward
 *    silver-yellow); the troughs go a little darker and greener. Near the lens the bands fade out only when the eye
 *    is low (s2Near.zw: the aerial shots keep them to the lens). Consumer side only: mfGust and MEADOW_WIND_CONSTS
 *    are unchanged.
 * The bits sit only on materials built with the flags, so without them the shaders are byte-for-byte today's.
 * In-page A/B: `__sim2a.set(on)` (the gains go to zero and the mid fade goes back; same pipelines).
 */
const q: URLSearchParams | null = typeof location === 'undefined' ? null : new URLSearchParams(location.search);

export const SIM2A = {
  /** The lawn fill (+ the 256-bird tier in BoidFlock.ts): DEFAULT ON, `?sim2a=0` = off (with ground-11's tiers on). */
  on: SLICE.on && q?.get('sim2a') !== '0',
  /** Wind bands across the grass and terrain (`sim2aWaveBit` + `sim2aTerrainBandBit`): DEFAULT ON (`?sim2aWave=0` disables; also off when `?sim2a=0` or `?ground11=0`, since bands require grass tiers). Checked inline without importing `GROUND11` to avoid a cycle with `groundTiers11.ts`. */
  wave: SLICE.on && q?.get('sim2a') !== '0' && q?.get('ground11') !== '0' && q?.get('sim2aWave') !== '0',
};

/** Mid-tier fade (in from, in to, out from, out to) with the flag; ground-11's was [12, 17, 44, 50]. */
export const SIM2A_MID_FADE: readonly [number, number, number, number] = [6, 10, 44, 50];
export const G11_MID_FADE: readonly [number, number, number, number] = [12, 17, 44, 50];

/** s2Fill = (mid widen, far widen, distance from, distance to): x/z scale 1 + widen x smoothstep(from, to, d). */
export const SIM2A_FILL = [0.55, 0.35, 14, 42];

/** s2Wave = (lean gain, band value lift, trough darkening, on). */
export const SIM2A_WAVE = [0.6, 0.7, 0.35, 1];
/** s2Band = (band spacing m, band speed m/s downwind, silver mix on the band, gust weight 0..1). */
export const SIM2A_BAND = [34, 6.5, 0.6, 0.3];
/**
 * s2Tint = the silver-yellow of the lit, bent blades (rgb, times the luminance), trough green shift (w).
 * Autumn: a pale straw gold, a smaller green shift.
 */
export const SIM2A_TINT = SLICE.season === 'autumn' ? [0.9, 0.78, 0.46, 0.03] : [0.82, 0.84, 0.56, 0.05];
/**
 * s2Near = (fade from m, fade to m: distance from the lens; eye height from m, to m: above these the bands reach the
 * lens). Low passes keep today's close-up grass; the aerial shots keep the bands everywhere.
 */
export const SIM2A_NEAR = [3, 9, 4, 8];
/** Terrain gain (x s2Wave lift / darkening on the bare lawn ground under the blades). */
export const SIM2A_TERRAIN_GAIN = 1.0;

/**
 * Mid / far clumps widen with distance (vertex, AFTER ground11PlaceBit and BEFORE meadowGrassBit: local position about
 * the clump origin). Hero slots (g11Look.x = 0) keep their shape.
 */
export const sim2aFillBit: ShaderBit = {
  name: 'sim2aFill',
  bindings: { material: { s2Fill: 'vec4<f32>' } },
  gpu: {
    vertex: {
      beforeTransform: /* wgsl */ `
  {
    let s2O = modelMatrix[3].xyz;
    let s2D = distance(camera.uCameraPosition.xyz, s2O);
    let s2Amt = mix(material.s2Fill.x, material.s2Fill.y, step(0.75, instance.g11Look.x)) * step(0.25, instance.g11Look.x);
    let s2Wd = 1.0 + s2Amt * smoothstep(material.s2Fill.z, material.s2Fill.w, s2D);
    position = vec4<f32>(position.x * s2Wd, position.y, position.z * s2Wd, position.w);
  }
`,
    },
  },
};

/** The shared band function and shade (header only; needs mfGust / mfNoise2). */
const sim2aBandHeaderBit: ShaderBit = {
  name: 'sim2aBandHeader',
  requires: [meadowGustBit],
  gpu: {
    header: /* wgsl */ `
// wind band 0..1 at world xz (dir = wind dir, t = scene time, b = s2Band): soft rolling bands b.x m apart moving
// downwind at b.y m/s, bent along the crest, about 0.5; the gust (mfGust, weight b.w) swings them wider (mfGust is
// near 0 over most of the lawn, so it scales the swing, never the whole band)
fn s2BandAt(p: vec2<f32>, dir: vec2<f32>, t: f32, b: vec4<f32>) -> f32 {
  let al = dot(p, dir);
  let ac = dot(p, vec2<f32>(-dir.y, dir.x));
  let warp = (mfNoise2(vec2<f32>(ac * 0.028, al * 0.008 - t * 0.04)) - 0.5) * 16.0;
  let ph = (al + warp - t * b.y) * (6.2831853 / b.x);
  let band = smoothstep(-0.8, 0.8, sin(ph));
  let g = mfGust(p, t);
  return clamp(0.5 + (band - 0.5) * ((1.0 - b.w) + b.w * 2.0 * g), 0.0, 1.0);
}
// the shade: on the band (s above 0.5) a value lift + silver-yellow; in the trough darker and greener; k = weight
fn s2Shade(a: vec3<f32>, s: f32, k: f32, w: vec4<f32>, b: vec4<f32>, tint: vec4<f32>) -> vec3<f32> {
  let up = clamp((s - 0.5) * 2.0, 0.0, 1.0) * k;
  let dn = clamp((0.5 - s) * 2.0, 0.0, 1.0) * k;
  let lum = dot(a, vec3<f32>(0.2126, 0.7152, 0.0722));
  var c = a * (1.0 + w.y * up) * (1.0 - w.z * dn);
  c = mix(c, vec3<f32>(lum * (1.0 + w.y * up) * 1.25) * tint.rgb, b.z * up);
  return c * (vec3<f32>(1.0) + vec3<f32>(-1.0, 1.0, -1.0) * tint.w * dn);
}
`,
  },
};

/**
 * The wind bands on the grass (AFTER ground11FieldBit / meadowGrassBit: mgOrigin, mgWind = (dir, gustCoord, time)).
 * Vertex: the band bows the blades downwind (length-kept drop). Fragment: the shade on the whole blade (a little more
 * on the tips). Flowers keep their colour and lean less; off in the ink picture.
 */
export const sim2aWaveBit: ShaderBit = {
  name: 'sim2aWave',
  requires: [sim2aBandHeaderBit],
  bindings: { material: { s2Wave: 'vec4<f32>', s2Band: 'vec4<f32>', s2Tint: 'vec4<f32>', s2Near: 'vec4<f32>' } },
  gpu: {
    vertex: {
      afterTransform: /* wgsl */ `
  {
    if (material.s2Wave.w > 0.0) {
      let s2Eye = camera.uCameraPosition.y - mgOrigin.y;
      let s2Nk = max(smoothstep(material.s2Near.x, material.s2Near.y, distance(camera.uCameraPosition.xyz, mgOrigin)),
        smoothstep(material.s2Near.z, material.s2Near.w, s2Eye));
      let s2S = s2BandAt(mgOrigin.xz, material.mgWind.xy, material.mgWind.w, material.s2Band) * s2Nk;
      let s2Hgt = max(worldPosition.y - mgOrigin.y, 0.0);
      let s2W = s2Hgt * clamp(uv.y, 0.0, 1.0);
      let s2Fl = select(1.0, 0.4, abs(instance.mgParam.w - 3.0) < 0.5);
      let s2Off = material.mgWind.xy * (s2S * material.s2Wave.x * instance.mgParam.y * s2Fl * s2W);
      let s2L = length(s2Off);
      let s2Drop = min(s2L * s2L / max(2.0 * s2Hgt, 0.04), s2Hgt * 0.5);
      worldPosition = vec4<f32>(worldPosition.x + s2Off.x, worldPosition.y - s2Drop, worldPosition.z + s2Off.y, worldPosition.w);
      clipPosition = camera.uViewProjectionMatrix * worldPosition;
    }
  }
`,
    },
    fragment: {
      material: /* wgsl */ `
  {
    if (material.s2Wave.w > 0.0) {
      let s2P = input.vPosition;
      let s2Eye = camera.uCameraPosition.y - s2P.y;
      let s2Nk = max(smoothstep(material.s2Near.x, material.s2Near.y, distance(camera.uCameraPosition.xyz, s2P)),
        smoothstep(material.s2Near.z, material.s2Near.w, s2Eye));
      let s2S = s2BandAt(s2P.xz, material.mgWind.xy, material.mgWind.w, material.s2Band);
      let s2V = clamp(input.vUV.y, 0.0, 1.0);
      var s2K = min(step(instance.mgParam.w, 2.5) + step(3.5, instance.mgParam.w), 1.0) * s2Nk * (0.6 + 0.4 * s2V);
      if (material.inkMask.x > 0.0 || material.inkMask.y < 1.19) {
        s2K = s2K * (1.0 - inkMaskAt(s2P));
      }
      albedo = s2Shade(albedo, s2S, s2K, material.s2Wave, material.s2Band, material.s2Tint);
    }
  }
`,
    },
  },
};

/**
 * The same bands on the lawn terrain under the blades (MeadowTerrain's material, after its own bits): green lawn
 * ground only (the terrainLawnBit green test: not the paths, stones, banks or the ink paper). s2Time = (scene time,
 * wind dir xz, terrain gain), written every wind tick.
 */
export const sim2aTerrainBandBit: ShaderBit = {
  name: 'sim2aTerrainBand',
  requires: [sim2aBandHeaderBit],
  bindings: {
    material: { s2Wave: 'vec4<f32>', s2Band: 'vec4<f32>', s2Tint: 'vec4<f32>', s2Near: 'vec4<f32>', s2Time: 'vec4<f32>' },
  },
  gpu: {
    fragment: {
      material: /* wgsl */ `
  {
    if (material.s2Wave.w > 0.0) {
      let s2P = input.vPosition;
      let s2Eye = camera.uCameraPosition.y - s2P.y;
      let s2Nk = max(smoothstep(material.s2Near.x, material.s2Near.y, distance(camera.uCameraPosition.xyz, s2P)),
        smoothstep(material.s2Near.z, material.s2Near.w, s2Eye));
      let s2S = s2BandAt(s2P.xz, material.s2Time.yz, material.s2Time.x, material.s2Band);
      var s2K = smoothstep(0.02, 0.1, albedo.g - max(albedo.r, albedo.b)) * s2Nk * material.s2Time.w;
      if (material.inkMask.x > 0.0 || material.inkMask.y < 1.19) {
        s2K = s2K * (1.0 - inkMaskAt(s2P));
      }
      albedo = s2Shade(albedo, s2S, s2K, material.s2Wave, material.s2Band, material.s2Tint);
    }
  }
`,
    },
  },
};

type BandMat = { data: Record<string, unknown>; update(): void };
const bandTerrain: BandMat[] = [];

/** The terrain bits (empty with `?sim2aWave=0` / `?sim2a=0`: then the terrain shader is the pre-sim2a one). */
export function sim2aTerrainBits(): ShaderBit[] {
  return SIM2A.wave ? [sim2aTerrainBandBit] : [];
}

/** Writes the terrain band data and keeps its scene time in step with the wind (no-op without the flag). */
export function sim2aTerrainSetup(m: BandMat): void {
  if (!SIM2A.wave) return;
  m.data.s2Wave = [...SIM2A_WAVE];
  m.data.s2Band = [...SIM2A_BAND];
  m.data.s2Tint = [...SIM2A_TINT];
  m.data.s2Near = [...SIM2A_NEAR];
  m.data.s2Time = [WIND.time, WIND.dirX, WIND.dirZ, SIM2A_TERRAIN_GAIN];
  bandTerrain.push(m);
  // dev: the terrain material for live tuning (`__sim2aTerrain.data.s2Wave` ...)
  (globalThis as unknown as Record<string, unknown>).__sim2aTerrain = m;
  onWindTick((time) => {
    const t = m.data.s2Time as Float32Array;
    t[0] = time;
    m.update();
  });
}

/** In-page A/B of the terrain bands (`__sim2a.set`). */
export function sim2aTerrainSet(on: boolean): void {
  for (const m of bandTerrain) {
    const w = m.data.s2Wave as Float32Array;
    for (let k = 0; k < 4; k++) w[k] = on ? SIM2A_WAVE[k] : 0;
    m.update();
  }
}
