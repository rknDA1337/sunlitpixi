import type { ShaderBit } from '@pixi/3d';
import { MEADOW_WIND_CONSTS as C } from './meadowGust';

/**
 * sim-10 (WP-2A): the WGSL of the meadow field (frozen contract v1, section 6).
 * - MF_GUST_WGSL: mfPcg, mfHash2, mfNoise2, mfGust(xz, t) (bit-exact twin of windGustAt in meadowGust.ts).
 * - MF_SAMPLE_WGSL: mfSample(p) for render bits (needs textures ['meadowField'] + MF_BINDINGS on a listed bit).
 * - MF_SAMPLE_COMPUTE_WGSL: mfSampleC(p, bounds) for compute (bindings meadowFieldTex, meadowFieldSamp).
 * - meadowGustBit: a helper-only bit (MF_GUST_WGSL) to list in requires, so two bits never declare it twice.
 * - meadowFieldSampleBit: a helper-only bit (MF_SAMPLE_WGSL, requires meadowGustBit).
 * - FIELD_SIM_WGSL: the field's own compute module (mfReset, mfStep).
 * No backtick may appear inside these strings.
 */
const f = (v: number): string => {
  const s = v.toFixed(6);
  return s.includes('.') ? s : `${s}.0`;
};

export const MF_GUST_WGSL = /* wgsl */ `
fn mfPcg(v: u32) -> u32 {
  let s = v * 747796405u + 2891336453u;
  let w = ((s >> ((s >> 28u) + 4u)) ^ s) * 277803737u;
  return (w >> 22u) ^ w;
}
fn mfHash2(i: vec2<i32>) -> f32 {
  let h = mfPcg((bitcast<u32>(i.x) * 1597334677u) ^ (bitcast<u32>(i.y) * 1013904223u));
  return f32(h >> 8u) / 16777216.0;
}
fn mfNoise2(p: vec2<f32>) -> f32 {
  let fl = floor(p);
  let i = vec2<i32>(fl);
  let fr = p - fl;
  let u = fr * fr * (vec2<f32>(3.0) - 2.0 * fr);
  let a = mfHash2(i);
  let b = mfHash2(i + vec2<i32>(1, 0));
  let c = mfHash2(i + vec2<i32>(0, 1));
  let d = mfHash2(i + vec2<i32>(1, 1));
  return a + (b - a) * u.x + (c - a) * u.y + (a - b - c + d) * u.x * u.y;
}
// gust intensity 0..1 at world xz, scene time t: warped hero front (on WIND.gustCoord) + travelling cells + puffs
fn mfGust(xz: vec2<f32>, t: f32) -> f32 {
  let along = xz.x * ${f(C.dirX)} + xz.y * ${f(C.dirZ)};
  let across = -xz.x * ${f(C.dirZ)} + xz.y * ${f(C.dirX)};
  let gc = fract((t * ${f(C.frontSpeed)} + ${f(C.frontOffset)}) / ${f(C.frontSpan)}) * ${f(C.frontSpan)} - ${f(C.frontSpan * 0.5)};
  let warp = (mfNoise2(vec2<f32>(across * 0.045, t * 0.12)) - 0.5) * ${f(C.frontWarp)};
  let gd = fract((along - gc + warp) / ${f(C.frontSpan)} + 0.5) * ${f(C.frontSpan)} - ${f(C.frontSpan * 0.5)};
  let gFront = exp(-(gd * gd) / ${f(C.frontWidth * C.frontWidth)}) * (${f(C.frontBreakLo)} + ${f(1 - C.frontBreakLo)} * mfNoise2(vec2<f32>(across * 0.07, along * 0.02 - t * 0.15)));
  let u1 = vec2<f32>(along * ${f(C.cellAlong)} - t * ${f(C.cellSpeed)} + ${f(C.cellPhase)}, across * ${f(C.cellAcross)} + along * ${f(C.cellSkew)});
  let w1 = vec2<f32>(mfNoise2(u1 * 0.55 + vec2<f32>(3.1, 1.7)), mfNoise2(u1 * 0.55 + vec2<f32>(-2.4, 5.3))) - vec2<f32>(0.5);
  let gCells = smoothstep(${f(C.cellLo)}, ${f(C.cellHi)}, mfNoise2(u1 + w1 * 0.85));
  let gDetail = smoothstep(0.48, 0.88, mfNoise2(vec2<f32>(along * ${f(C.detailAlong)} - t * ${f(C.detailSpeedA)}, across * ${f(C.detailAcross)} - t * ${f(C.detailSpeedC)}))) * ${f(C.detailGain)};
  let breath = 0.82 + 0.18 * sin(t * ${f(C.breathRate)} + ${f(C.breathPhase)});
  let base = max(gFront, gCells * ${f(C.cellGain)} * breath);
  return clamp(base + gDetail * (${f(C.detailBase)} + ${f(1 - C.detailBase)} * base), 0.0, 1.0);
}
`;

/** Material bindings a render bit declares (with textures: ['meadowField']). */
export const MF_BINDINGS = { mfBounds: 'vec4<f32>', mfInfo: 'vec4<f32>' } as const;

export const MF_SAMPLE_WGSL = /* wgsl */ `
fn mfSample(p: vec2<f32>) -> vec4<f32> {
  if (material.mfInfo.x < 0.5) { return vec4<f32>(0.0); }
  let uv = (p - material.mfBounds.xy) * material.mfBounds.zw;
  let e = smoothstep(vec2<f32>(0.0), vec2<f32>(0.03), uv) * smoothstep(vec2<f32>(0.0), vec2<f32>(0.03), vec2<f32>(1.0) - uv);
  return sampleMeadowFieldDirect(clamp(uv, vec2<f32>(0.0), vec2<f32>(1.0))) * (e.x * e.y);
}
`;

export const MF_SAMPLE_COMPUTE_WGSL = /* wgsl */ `
fn mfSampleC(p: vec2<f32>, bounds: vec4<f32>) -> vec4<f32> {
  let uv = (p - bounds.xy) * bounds.zw;
  let e = smoothstep(vec2<f32>(0.0), vec2<f32>(0.03), uv) * smoothstep(vec2<f32>(0.0), vec2<f32>(0.03), vec2<f32>(1.0) - uv);
  return textureSampleLevel(meadowFieldTex, meadowFieldSamp, clamp(uv, vec2<f32>(0.0), vec2<f32>(1.0)), 0.0) * (e.x * e.y);
}
`;

export const meadowGustBit: ShaderBit = { name: 'gpuSimMeadowGust', gpu: { header: MF_GUST_WGSL } };
export const meadowFieldSampleBit: ShaderBit = { name: 'gpuSimMeadowFieldSample', requires: [meadowGustBit], gpu: { header: MF_SAMPLE_WGSL } };

/** Field grid. */
export const FIELD_RES = 256;
/** Emitters per tick (2 vec4 each) in the 768-byte step slot. */
export const FIELD_MAX_EMITTERS = 16;
/** Bytes the step uniform holds: head (vec4i) + time (vec4f) + 32 vec4f. */
export const FIELD_STEP_BYTES = 16 + 16 + FIELD_MAX_EMITTERS * 2 * 16;

/**
 * The field's compute module. Bindings: 0 params, 1 step (dynamic offset), 2/3 state in (rgba32float, textureLoad),
 * 4/5 state out, 6 display out (rgba16float). State 0 = (bend x, bend z, vel x, vel z); state 1 = (disturbance, gust
 * at the previous tick, 0, 0). Display = (bend x, bend z, gust, disturbance).
 * Emitter kinds: 0 snail, 1 camera slipstream, 2 free-play feet, 3 swipe ring, 4 radial impulse.
 * e0 = (x, z, radius (ring radius for kind 3), force); e1 = (dir x, dir z, kind, disturbance gain).
 */
export const FIELD_SIM_WGSL = /* wgsl */ `
struct MfParams {
  bounds: vec4<f32>,
  spring: vec4<f32>,
  misc: vec4<f32>,
};
struct MfStep {
  head: vec4<i32>,
  timeV: vec4<f32>,
  em: array<vec4<f32>, ${FIELD_MAX_EMITTERS * 2}>,
};
@group(0) @binding(0) var<uniform> P: MfParams;
@group(0) @binding(1) var<uniform> S: MfStep;
@group(0) @binding(2) var s0In: texture_2d<f32>;
@group(0) @binding(3) var s1In: texture_2d<f32>;
@group(0) @binding(4) var s0Out: texture_storage_2d<rgba32float, write>;
@group(0) @binding(5) var s1Out: texture_storage_2d<rgba32float, write>;
@group(0) @binding(6) var dispOut: texture_storage_2d<rgba16float, write>;
${MF_GUST_WGSL}
fn mfWorld(g: vec2<u32>) -> vec2<f32> {
  return P.bounds.xy + (vec2<f32>(g) + vec2<f32>(0.5)) / (P.bounds.zw * ${f(FIELD_RES)});
}
fn mfB(xy: vec2<i32>) -> vec2<f32> {
  return textureLoad(s0In, clamp(xy, vec2<i32>(0), vec2<i32>(${FIELD_RES - 1})), 0).xy;
}
@compute @workgroup_size(8, 8)
fn mfReset(@builtin(global_invocation_id) gid: vec3<u32>) {
  if (gid.x >= ${FIELD_RES}u || gid.y >= ${FIELD_RES}u) { return; }
  let xy = vec2<i32>(gid.xy);
  let g0 = mfGust(mfWorld(gid.xy), S.timeV.y);
  textureStore(s0Out, xy, vec4<f32>(0.0));
  textureStore(s1Out, xy, vec4<f32>(0.0, g0, 0.0, 0.0));
  textureStore(dispOut, xy, vec4<f32>(0.0, 0.0, g0, 0.0));
}
@compute @workgroup_size(8, 8)
fn mfStep(@builtin(global_invocation_id) gid: vec3<u32>) {
  if (gid.x >= ${FIELD_RES}u || gid.y >= ${FIELD_RES}u) { return; }
  let xy = vec2<i32>(gid.xy);
  let p = mfWorld(gid.xy);
  let st0 = textureLoad(s0In, xy, 0);
  let st1 = textureLoad(s1In, xy, 0);
  var b = st0.xy;
  var v = st0.zw;
  let avg = (mfB(xy + vec2<i32>(-1, 0)) + mfB(xy + vec2<i32>(1, 0)) + mfB(xy + vec2<i32>(0, -1)) + mfB(xy + vec2<i32>(0, 1))) * 0.25;
  var F = vec2<f32>(0.0);
  var aAdd = 0.0;
  let n = u32(clamp(S.head.y, 0, ${FIELD_MAX_EMITTERS}));
  for (var i = 0u; i < n; i = i + 1u) {
    let e0 = S.em[i * 2u];
    let e1 = S.em[i * 2u + 1u];
    let d = p - e0.xy;
    let dist = length(d);
    let radial = d / max(dist, 0.0001);
    let kind = i32(e1.z + 0.5);
    if (kind == 3) {
      let x = (dist - e0.z) / 1.4;
      let fr = max(1.0 - x * x, 0.0);
      let k = fr * fr * (0.35 + 0.65 * smoothstep(-0.5, 0.7, dot(radial, e1.xy)));
      F = F + (radial + vec2<f32>(radial.y, -radial.x) * 0.3) * (e0.w * k);
      aAdd = aAdd + e1.w * k;
      continue;
    }
    if (dist >= e0.z) { continue; }
    let w0 = 1.0 - smoothstep(0.25 * e0.z, e0.z, dist);
    let w = w0 * w0;
    var dir = radial;
    let hv = e1.xy;
    if (kind == 0) {
      if (dist < 0.15 && dot(hv, hv) > 0.0001) {
        let pp = vec2<f32>(-hv.y, hv.x);
        dir = pp * select(-1.0, 1.0, dot(radial, pp) >= 0.0);
      } else {
        dir = normalize(radial * 0.85 - hv * 0.35 + vec2<f32>(0.00001, 0.0));
      }
    } else if (kind == 1) {
      let po = radial - hv * dot(radial, hv);
      let pl = length(po);
      let perpOut = select(radial, po / max(pl, 0.0001), pl > 0.001);
      dir = normalize(perpOut * 0.78 + hv * 0.62 + vec2<f32>(0.00001, 0.0));
    }
    F = F + dir * (e0.w * w);
    aAdd = aAdd + e1.w * w;
  }
  let dt = P.spring.z;
  v = (v + (F - P.spring.x * b) * dt) * exp(-P.spring.y * dt);
  b = b + v * dt;
  b = b + (avg - b) * P.spring.w;
  let vl = length(v);
  if (vl > 6.0) { v = v * (6.0 / vl); }
  let bl = length(b);
  if (bl > 1.0) {
    b = b / bl;
    v = v * 0.5;
  }
  let g = mfGust(p, S.timeV.x);
  let dG = max(0.0, g - st1.y) / dt;
  let A = clamp(st1.x * exp(-dt / P.misc.x) + aAdd * dt + smoothstep(0.14, 0.75, dG) * 1.85 * dt, 0.0, 1.0);
  textureStore(s0Out, xy, vec4<f32>(b, v));
  textureStore(s1Out, xy, vec4<f32>(A, g, 0.0, 0.0));
  textureStore(dispOut, xy, vec4<f32>(b, g, A));
}
`;
