import { PostEffect, floatRgbFormat, type ColorHandle, type EffectIO, type RenderGraph } from '@pixi/3d';
import { normalOutput } from '@pixi/3d/extras';
import { UniformGroup } from 'pixi.js';
import { getSceneHiZHandle } from '../../engine/createSunlitGraph3D';
import { GPU_CAPS } from '../../engine/gpuCaps';
import { INK_STATE } from '../inkMask';
import { lin, POST } from '../palette';
import { PERF14 } from '../perf14Flag';
import { ReflPass } from './reflPass';
import { loadReflLights, REFL_LIGHT_LIVE, REFL_LIGHT_MAX } from './reflLights';
import { registerLookTicker } from '../lookClock';
import { REFL_BAND_WGSL, REFL_Z_WGSL, reflOutput } from './reflOutput';

/**
 * refl-10 reflection post effect (owner: refl-10, wave 10; docs/board/refl10.md; plan: Neon r1,
 * shots/refl10/neon/r1/answer.md). A PostEffect on the linear HDR frame, so it mirrors the blended light too (flames,
 * beams, pools, motes, coins). Reads the scene colour, the scene depth, the normal output and the 'refl' scene output
 * (reflOutput.ts: roughness, weight band, the surface's own depth).
 * Passes: prep (half res: hue-preserving HDR pre-clamp + mips) -> trace (half res: exponential view-space march
 * against the scene depth + 4 binary refines, no jitter; flat floors get a per-flagstone macro tilt) -> resolve (half
 * res: the prep mip by roughness and hit distance, a vertical stretch on floors; a = the pixel's depth) -> composite
 * (full res: depth-aware upsample, roughness-aware Fresnel per band, ink hull rejection by the stored depth + the ink
 * colour guard, ink-picture fade, soft cap above the pixel's own peak, crown-key floor).
 * `postAnchor`: gi/index.ts splices GI and the shafts before the first anchored pass (this one, then DoF).
 * Modes: 'full', 'dbg' / 'dbgZ' (the refl output), 'only' (the reflection term x 4 on black), 'hits' (hit uv + conf).
 */
export interface Refl10InkSource {
  activePresetId: number;
}

export interface ReflProducerHandles {
  res: ColorHandle;
  uniforms: UniformGroup;
  isGateActive: () => boolean;
  onFrame: () => void;
}

/** Per-preset scale (preset 3 Ink Sketchbook: none). */
const PRESET_SCALE: Record<number, number> = { 1: 1, 2: 0.85, 3: 0, 4: 1 };

export const REFL10_LOOK = {
  /** (ssr gain, diffuse darken under the reflection (wet-look contrast; stone floors only, fades out over roughness
   *  0.18..0.44), hull tolerance lo, hi) */
  k: [1.75, 0.34, 0.015, 0.03],
  /** (macro tilt noise frequency 1/m, tilt min rad, tilt max rad, tilt fade far m): smooth 2-octave noise on floors */
  tile: [0.55, 0.003, 0.016, 26],
  /** (stone gloss floor x (1 - rough)^2 (floors only, not glass), growth on the coarse branch, miss ambient gain,
   *  miss light gain) */
  g: [0.42, 1.38, 0.5, 1.35],
  /** (wet flatten: low-roughness floors mirror as a flat film, the flagstone normal map fades out; variance clamp
   *  k (the reflection <= k x its blurred neighbourhood + add; 0 = off), variance clamp add, resolve lod floor) */
  v: [0.96, 3.0, 0.12, 0],
  /** (variance clamp neighbourhood: lod + this, floor v-stretch base, + per m of ray, + x roughness) */
  s: [1.25, 0.65, 0.06, 3.0],
  /** (src knee, src ceiling, max hit m, growth) */
  cfg: [1.45, 2.35, 30, 1.25],
  /** (steps near, steps far / rough, step start near m, step start far m) */
  cfg2: [24, 14, 0.06, 0.18],
  /** (out knee, out ceiling, chroma lift, floor v-stretch px) */
  out: [1.1, 1.5, 1.08, 1.5],
};

const MODE_DBG: Record<string, number> = { full: 0, only: 1, hits: 2, refl: 2, miss: 3 };

export class Refl10Effect extends PostEffect {
  readonly postAnchor = 'refl10';
  readonly requiredOutputs = [reflOutput, normalOutput];
  readonly uniforms_ = new UniformGroup({
    uK: { value: new Float32Array(REFL10_LOOK.k), type: 'vec4<f32>' },
    uT: { value: new Float32Array(REFL10_LOOK.tile), type: 'vec4<f32>' },
    uC: { value: new Float32Array(REFL10_LOOK.cfg), type: 'vec4<f32>' },
    uC2: { value: new Float32Array(REFL10_LOOK.cfg2), type: 'vec4<f32>' },
    uO: { value: new Float32Array(REFL10_LOOK.out), type: 'vec4<f32>' },
    uInk: { value: new Float32Array(4), type: 'vec4<f32>' },
    uInkO: { value: new Float32Array([0.5, 0.5, 1, 0]), type: 'vec4<f32>' },
    uDbg: { value: new Float32Array(4), type: 'vec4<f32>' },
    uG: { value: new Float32Array(REFL10_LOOK.g), type: 'vec4<f32>' },
    uV: { value: new Float32Array(REFL10_LOOK.v), type: 'vec4<f32>' },
    uS: { value: new Float32Array(REFL10_LOOK.s), type: 'vec4<f32>' },
    uLn: { value: new Float32Array(4), type: 'vec4<f32>' },
    uLp: { value: new Float32Array(REFL_LIGHT_MAX * 4), type: 'vec4<f32>', size: REFL_LIGHT_MAX },
    uLc: { value: new Float32Array(REFL_LIGHT_MAX * 4), type: 'vec4<f32>', size: REFL_LIGHT_MAX },
  });

  constructor(readonly mode: string, private readonly ink: Refl10InkSource | null = null) {
    super();
    (this.uniforms_.uniforms.uDbg as Float32Array)[0] = MODE_DBG[mode] ?? 0;
    // the miss fallback's off-screen hero lights (world modules load lazily; until then n = 0: no lobes)
    void loadReflLights().then((l) => {
      const u = this.uniforms_.uniforms as Record<string, Float32Array>;
      u.uLp.set(l.pos);
      u.uLc.set(l.col);
      u.uLn[0] = l.n;
      this.uniforms_.update();
      // 5C: the swinging lanterns move their slots (reflSwing.ts -> setReflLightOffset); upload once a frame when moved
      REFL_LIGHT_LIVE.pos = u.uLp;
      REFL_LIGHT_LIVE.base = new Float32Array(l.pos);
      registerLookTicker(() => {
        if (!REFL_LIGHT_LIVE.dirty) return;
        REFL_LIGHT_LIVE.dirty = false;
        this.uniforms_.update();
      });
    }).catch((e: unknown) => console.warn('[refl10] hero lights', e));
  }

  /** Re-reads REFL10_LOOK (dev tuning: `__sunlitRefl.look` then `__sunlitRefl.effect.sync()`). */
  sync(): void {
    const u = this.uniforms_.uniforms as Record<string, Float32Array>;
    u.uK.set(REFL10_LOOK.k);
    u.uT.set(REFL10_LOOK.tile);
    u.uC.set(REFL10_LOOK.cfg);
    u.uC2.set(REFL10_LOOK.cfg2);
    u.uO.set(REFL10_LOOK.out);
    u.uG.set(REFL10_LOOK.g);
    u.uV.set(REFL10_LOOK.v);
    u.uS.set(REFL10_LOOK.s);
    this.uniforms_.update();
  }

  private _frame(): void {
    const u = this.uniforms_.uniforms as Record<string, Float32Array>;
    u.uInk[0] = INK_STATE.mix;
    u.uInk[1] = INK_STATE.wipe;
    u.uInk[2] = INK_STATE.mode;
    u.uInk[3] = INK_STATE.selective;
    u.uInkO[0] = INK_STATE.originU;
    u.uInkO[1] = INK_STATE.originV;
    u.uInkO[2] = PRESET_SCALE[this.ink?.activePresetId ?? 1] ?? 1;
    this.uniforms_.update();
  }

  private _buildProducer(
    graph: RenderGraph,
    io: EffectIO,
    prepInput: ColorHandle,
    halfRes: number,
    intermediatesOn: () => boolean,
  ): { resTex: ColorHandle; refl: ColorHandle; normal: ColorHandle } {
    const refl = graph.getSceneOutput(reflOutput);
    const normal = graph.getSceneOutput(normalOutput);
    const common = { renderer: io.renderer, graph, uniforms: this.uniforms_, depth: graph.sceneDepth };
    const half = { resolution: halfRes, format: 'rgba16float' as const };
    const prep = graph.createColor({ resolution: halfRes, format: floatRgbFormat(io.renderer), autoGenerateMipmaps: true, label: 'refl10Prep' });
    const trace = graph.createColor({ ...half, label: 'refl10Trace' });
    const resTex = graph.createColor({ ...half, label: 'refl10Res' });
    const head = REFL_Z_WGSL + REFL_BAND_WGSL + COMMON;
    const sceneHiZ = PERF14.hiz && GPU_CAPS.tier1 ? getSceneHiZHandle(graph) : null;

    graph.addPass(new ReflPass({
      ...common, label: 'refl10:prep', wgsl: head + PREP,
      reads: [{ name: 'gScene', handle: prepInput }],
      writes: prep,
      condition: intermediatesOn,
    }));
    graph.addPass(new ReflPass({
      ...common, label: 'refl10:trace', wgsl: head + NORMAL_AT + (sceneHiZ ? TRACE_HIZ : TRACE),
      reads: sceneHiZ
        ? [{ name: 'gRefl', handle: refl }, { name: 'gNormal', handle: normal }, { name: 'gHiZ', handle: sceneHiZ }]
        : [{ name: 'gRefl', handle: refl }, { name: 'gNormal', handle: normal }],
      writes: trace,
      condition: intermediatesOn,
    }));
    graph.addPass(new ReflPass({
      ...common, label: 'refl10:resolve', wgsl: head + NORMAL_AT + HERO_LIGHTS + RESOLVE,
      reads: [{ name: 'gTrace', handle: trace }, { name: 'gPrep', handle: prep }, { name: 'gRefl', handle: refl }, { name: 'gNormal', handle: normal }],
      writes: resTex,
      condition: intermediatesOn,
    }));
    return { resTex, refl, normal };
  }

  /**
   * Builds `refl10:prep`, `refl10:trace`, and `refl10:resolve` without `refl10:composite` so `UberLightingEffect`
   * can composite GI and reflections in a single full-res pass.
   */
  buildProducerPasses(
    graph: RenderGraph,
    io: EffectIO,
    halfLitHandle: ColorHandle,
    halfRes: number,
    overrideGate?: () => boolean,
  ): ReflProducerHandles {
    const isGateActive = (): boolean =>
      (overrideGate ? overrideGate() : true) && (this.mode !== 'full' || INK_STATE.mix < 0.995);
    const { resTex } = this._buildProducer(graph, io, halfLitHandle, halfRes, isGateActive);
    return {
      res: resTex,
      uniforms: this.uniforms_,
      isGateActive,
      onFrame: () => this._frame(),
    };
  }

  override build(graph: RenderGraph, io: EffectIO): void {
    const refl = graph.getSceneOutput(reflOutput);
    const normal = graph.getSceneOutput(normalOutput);
    const common = { renderer: io.renderer, graph, uniforms: this.uniforms_, depth: graph.sceneDepth };
    if (this.mode === 'dbg' || this.mode === 'dbgZ') {
      graph.addPass(new ReflPass({
        ...common, label: `refl10:${this.mode}`, wgsl: REFL_Z_WGSL + (this.mode === 'dbgZ' ? DBG_Z : DBG),
        reads: [{ name: 'gScene', handle: io.input }, { name: 'gRefl', handle: refl }],
        writes: io.output,
      }));
      return;
    }
    const intermediatesOn = (): boolean => this.mode !== 'full' || INK_STATE.mix < 0.995;
    const { resTex } = this._buildProducer(graph, io, io.input, 0.5 * io.renderer.resolution, intermediatesOn);
    const head = REFL_Z_WGSL + REFL_BAND_WGSL + COMMON;
    graph.addPass(new ReflPass({
      ...common, label: 'refl10:composite', wgsl: head + NORMAL_AT + inkConsts() + COMPOSITE,
      reads: [{ name: 'gScene', handle: io.input }, { name: 'gRes', handle: resTex }, { name: 'gRefl', handle: refl }, { name: 'gNormal', handle: normal }],
      writes: io.output,
      onPrepare: () => this._frame(),
    }));
  }
}

/** The two ink outline colours (linear; inkOutlinePass.ts): the composite never adds light on them. */
function inkConsts(): string {
  const m = lin(POST.outlineColor);
  const d = lin(POST.outlineColorDungeon);
  const v = (c: readonly number[]) => `vec3<f32>(${c[0].toFixed(5)}, ${c[1].toFixed(5)}, ${c[2].toFixed(5)})`;
  return `const RF_INK_M = ${v(m)};\nconst RF_INK_D = ${v(d)};\n`;
}

const COMMON = /* wgsl */ `
fn rfHash(p: vec2<f32>) -> f32 {
  var p3 = fract(vec3<f32>(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}
fn rfNoise(p: vec2<f32>) -> f32 {
  let i = floor(p);
  let f = fract(p);
  let u = f * f * (3.0 - 2.0 * f);
  return mix(mix(rfHash(i), rfHash(i + vec2<f32>(1.0, 0.0)), u.x),
             mix(rfHash(i + vec2<f32>(0.0, 1.0)), rfHash(i + vec2<f32>(1.0, 1.0)), u.x), u.y);
}
fn rfViewToWorld(p: vec3<f32>) -> vec3<f32> {
  let v = camera.uViewMatrix;
  let r = mat3x3<f32>(v[0].xyz, v[1].xyz, v[2].xyz);
  return transpose(r) * (p - v[3].xyz);
}
fn rfViewDirToWorld(d: vec3<f32>) -> vec3<f32> {
  let v = camera.uViewMatrix;
  let r = mat3x3<f32>(v[0].xyz, v[1].xyz, v[2].xyz);
  return transpose(r) * d;
}
fn rfWorldDirToView(d: vec3<f32>) -> vec3<f32> {
  return (camera.uViewMatrix * vec4<f32>(d, 0.0)).xyz;
}
// view point -> (uv, linear depth); the inverse of giViewFromZ
fn rfProj(q: vec3<f32>) -> vec3<f32> {
  let lz = max(-q.z, 1e-4);
  return vec3<f32>(vec2<f32>(q.x * fxh.uFxClip.z / lz, q.y * fxh.uFxClip.w / lz) * 0.5 + 0.5, lz);
}
fn rfLuma(c: vec3<f32>) -> f32 {
  return dot(c, vec3<f32>(0.2126, 0.7152, 0.0722));
}
`;

const NORMAL_AT = /* wgsl */ `
fn rfNormalAt(uv: vec2<f32>) -> vec3<f32> {
  let n = pt_gNormal(uv);
  return normalize(n.rgb / max(n.a, 1e-3) * 2.0 - 1.0);
}
`;

/** prep: 2x2 box (bilinear at the half-res texel centre), hue-preserving soft clamp of the peak (knee, ceiling). */
const PREP = /* wgsl */ `
fn effect(uv: vec2<f32>) -> vec4<f32> {
  var c = max(tap_gScene(uv).rgb, vec3<f32>(0.0));
  let pk = max(c.r, max(c.g, c.b));
  let kn = fx.uC.x;
  let span = max(fx.uC.y - kn, 1e-3);
  if (pk > kn) {
    let x = (pk - kn) / span;
    c *= (kn + span * x / (1.0 + x)) / pk;
  }
  return vec4<f32>(c, 1.0);
}
`;

/**
 * trace: out = (hit uv, hit distance m, confidence); 0 = no reflective surface or a miss. The ray follows the pixel's
 * normal (flat floors: + a per-flagstone tilt, so the mirror breaks tile by tile and never reads as sheet glass).
 */
const TRACE = /* wgsl */ `
fn effect(uv: vec2<f32>) -> vec4<f32> {
  let R = pt_gRefl(uv);
  let band = rfBand(R.g);
  if (R.a < 0.5 || band.x <= 0.0) { return vec4<f32>(0.0); }
  let raw = giDepthRaw(uv);
  if (raw >= 1.0) { return vec4<f32>(0.0); }
  let lz = giLinearDepth(raw);
  // an ink hull (or a surface off the engine template) drew over the tagged surface: no reflection here
  if (lz < rfDecodeZ(R.b) * (1.0 - fx.uK.z)) { return vec4<f32>(0.0); }
  let rough = R.r;
  let P = giViewFromZ(uv, lz);
  var N = rfNormalAt(uv);
  var Nw = rfViewDirToWorld(N);
  if (Nw.y > 0.85) {
    // wet film: water fills the stone's micro relief, so a low-roughness floor mirrors as a flat sheet (the flagstone
    // normal map broke the image tile by tile)
    Nw = normalize(mix(Nw, vec3<f32>(0.0, 1.0, 0.0), fx.uV.x * (1.0 - smoothstep(0.14, 0.36, rough))));
    // smooth 2-octave noise tilt (not per cell: a cell grid never matches the real flagstones and cut the mirror into
    // disjoint chunks)
    let p = rfViewToWorld(P).xz * fx.uT.x;
    let h = vec2<f32>(rfNoise(p) + 0.5 * rfNoise(p * 2.3 + vec2<f32>(17.0, 3.0)),
                      rfNoise(p + vec2<f32>(31.7, 9.2)) + 0.5 * rfNoise(p * 2.3 + vec2<f32>(5.0, 41.0))) / 1.5 - 0.5;
    let amt = mix(fx.uT.y, fx.uT.z, smoothstep(0.1, 0.5, rough)) * (1.0 - smoothstep(fx.uT.w * 0.55, fx.uT.w, lz));
    N = normalize(rfWorldDirToView(normalize(Nw + vec3<f32>(h.x, 0.0, h.y) * (2.0 * amt))));
  }
  let V = normalize(P);
  let Rv = normalize(reflect(V, N));
  let fwd = smoothstep(-0.15, 0.25, -Rv.z);
  // miss codes (in .z, w = 0; xy = the last on-screen uv): 1 left the top, 2 left a side or the bottom, 3 out of steps,
  // 4 toward the camera, 5 beyond the max hit distance
  if (fwd <= 0.002) { return vec4<f32>(uv, 4.0, 0.0); }
  let isFar = smoothstep(8.0, 26.0, lz);
  // the coarse branch (far or rough) takes fewer steps: a longer start and a faster growth keep its reach (~23 m;
  // 14 steps from 0.06 m at 1.19 reached only 3.3 m)
  let coarse = lz > 22.0 || rough > 0.45;
  var stepLen = mix(fx.uC2.z, fx.uC2.w, isFar);
  var growth = fx.uC.w;
  if (coarse) {
    stepLen = max(stepLen, fx.uC2.w);
    growth = fx.uG.y;
  }
  let maxSteps = i32(select(fx.uC2.x, fx.uC2.y, coarse));
  let ro = P + N * (0.02 + lz * 0.004) + Rv * (0.04 + lz * 0.008);
  var tCur = 0.0;
  var tPrev = 0.0;
  var prevDiff = -1.0;
  var hit = false;
  var hitS = vec3<f32>(0.0);
  var lastUv = uv;
  var code = 3.0;
  for (var i = 0; i < 24; i = i + 1) {
    if (i >= maxSteps) { break; }
    if (tCur > fx.uC.z) { code = 5.0; break; }
    tPrev = tCur;
    tCur += stepLen;
    let q = ro + Rv * tCur;
    if (q.z > -0.1) { code = 4.0; break; }
    let s = rfProj(q);
    if (s.y < 0.0) { code = 1.0; break; }
    if (s.x < 0.0 || s.x > 1.0 || s.y > 1.0) { code = 2.0; break; }
    lastUv = s.xy;
    let sz = giLinZ(s.xy);
    let diff = s.z - sz;
    let thick = max(0.18, stepLen * 1.65 + s.z * 0.015);
    if (diff > 0.0 && diff < thick && prevDiff <= 0.06) {
      var lo = tPrev;
      var hi = tCur;
      hitS = s;
      for (var b = 0; b < 4; b = b + 1) {
        let mid = 0.5 * (lo + hi);
        let ms = rfProj(ro + Rv * mid);
        if (ms.z > giLinZ(ms.xy)) { hi = mid; hitS = ms; } else { lo = mid; }
      }
      tCur = hi;
      hit = true;
      break;
    }
    prevDiff = diff;
    stepLen *= growth;
  }
  if (!hit) { return vec4<f32>(lastUv, code, 0.0); }
  // fades: the screen edges (gentler at the top, where off-screen braziers and the oculus leave), the ray turning to
  // the camera, the hit distance
  // (wave-10 guard 3: 10 % screen-edge fades; the top a little wider, where the hero-light fallback takes over)
  let eSide = smoothstep(0.0, 0.10, min(hitS.x, 1.0 - hitS.x));
  let eV = smoothstep(0.0, 0.14, hitS.y) * smoothstep(0.0, 0.10, 1.0 - hitS.y);
  let conf = eSide * eV * fwd * (1.0 - smoothstep(fx.uC.z * 0.66, fx.uC.z, tCur));
  return vec4<f32>(hitS.xy, tCur, conf);
}
`;

/** 12-step Hi-Z DDA traversal against `gHiZ` (sceneHiZ) with midpoint sub-check and 4-step binary refinement. */
const TRACE_HIZ = /* wgsl */ `
fn effect(uv: vec2<f32>) -> vec4<f32> {
  let R = pt_gRefl(uv);
  let band = rfBand(R.g);
  if (R.a < 0.5 || band.x <= 0.0) { return vec4<f32>(0.0); }
  let raw = giDepthRaw(uv);
  if (raw >= 1.0) { return vec4<f32>(0.0); }
  let lz = giLinearDepth(raw);
  if (lz < rfDecodeZ(R.b) * (1.0 - fx.uK.z)) { return vec4<f32>(0.0); }
  let rough = R.r;
  let P = giViewFromZ(uv, lz);
  var N = rfNormalAt(uv);
  var Nw = rfViewDirToWorld(N);
  if (Nw.y > 0.85) {
    Nw = normalize(mix(Nw, vec3<f32>(0.0, 1.0, 0.0), fx.uV.x * (1.0 - smoothstep(0.14, 0.36, rough))));
    let p = rfViewToWorld(P).xz * fx.uT.x;
    let h = vec2<f32>(rfNoise(p) + 0.5 * rfNoise(p * 2.3 + vec2<f32>(17.0, 3.0)),
                      rfNoise(p + vec2<f32>(31.7, 9.2)) + 0.5 * rfNoise(p * 2.3 + vec2<f32>(5.0, 41.0))) / 1.5 - 0.5;
    let amt = mix(fx.uT.y, fx.uT.z, smoothstep(0.1, 0.5, rough)) * (1.0 - smoothstep(fx.uT.w * 0.55, fx.uT.w, lz));
    N = normalize(rfWorldDirToView(normalize(Nw + vec3<f32>(h.x, 0.0, h.y) * (2.0 * amt))));
  }
  let V = normalize(P);
  let Rv = normalize(reflect(V, N));
  let fwd = smoothstep(-0.15, 0.25, -Rv.z);
  if (fwd <= 0.002) { return vec4<f32>(uv, 4.0, 0.0); }
  let isFar = smoothstep(8.0, 26.0, lz);
  let coarse = lz > 22.0 || rough > 0.45;
  var stepLen = mix(fx.uC2.z, fx.uC2.w, isFar) * 1.6;
  if (coarse) {
    stepLen = max(stepLen, fx.uC2.w * 1.6);
  }
  let growth = select(1.56, 1.64, coarse);
  let ro = P + N * (0.02 + lz * 0.004) + Rv * (0.04 + lz * 0.008);
  let hiZDims0 = vec2<f32>(textureDimensions(gHiZ, 0));
  let s0 = rfProj(ro);
  var prevUv = s0.xy;
  var prevZ = s0.z;
  var tCur = 0.0;
  var tPrev = 0.0;
  var prevDiff = -1.0;
  var hit = false;
  var hitS = vec3<f32>(0.0);
  var lastUv = uv;
  var code = 3.0;
  for (var i = 0; i < 12; i = i + 1) {
    if (tCur > fx.uC.z) { code = 5.0; break; }
    tPrev = tCur;
    tCur += stepLen;
    let q = ro + Rv * tCur;
    if (q.z > -0.1) { code = 4.0; break; }
    let s = rfProj(q);
    if (s.y < 0.0) { code = 1.0; break; }
    if (s.x < 0.0 || s.x > 1.0 || s.y > 1.0) { code = 2.0; break; }
    lastUv = s.xy;

    let pxSpan = length((s.xy - prevUv) * hiZDims0 * 2.0);
    let mip = clamp(i32(floor(log2(max(pxSpan, 1.0)))), 0, 5);
    let mDims = vec2<i32>(textureDimensions(gHiZ, mip));
    let hCoord = clamp(vec2<i32>(s.xy * vec2<f32>(mDims)), vec2<i32>(0), mDims - vec2<i32>(1));
    let hz = textureLoad(gHiZ, hCoord, mip).rg;
    let thick = max(0.18, stepLen * 1.65 + s.z * 0.015);

    if (s.z < hz.x && prevZ < hz.x) {
      prevDiff = s.z - hz.x;
    } else {
      if (mip > 0) {
        let tMid = 0.5 * (tPrev + tCur);
        let mq = ro + Rv * tMid;
        if (mq.z <= -0.1) {
          let ms0 = rfProj(mq);
          if (ms0.x >= 0.0 && ms0.x <= 1.0 && ms0.y >= 0.0 && ms0.y <= 1.0) {
            let msz0 = giLinZ(ms0.xy);
            let mdiff = ms0.z - msz0;
            let mthick = max(0.18, stepLen * 0.825 + ms0.z * 0.015);
            if (mdiff > 0.0 && mdiff < mthick && prevDiff <= 0.06) {
              var lo = tPrev;
              var hi = tMid;
              hitS = ms0;
              for (var b = 0; b < 4; b = b + 1) {
                let mid = 0.5 * (lo + hi);
                let ms = rfProj(ro + Rv * mid);
                if (ms.z > giLinZ(ms.xy)) { hi = mid; hitS = ms; } else { lo = mid; }
              }
              tCur = hi;
              hit = true;
              break;
            }
          }
        }
      }
      let sz = giLinZ(s.xy);
      let diff = s.z - sz;
      if (diff > 0.0 && diff < thick && prevDiff <= 0.06) {
        var lo = tPrev;
        var hi = tCur;
        hitS = s;
        for (var b = 0; b < 4; b = b + 1) {
          let mid = 0.5 * (lo + hi);
          let ms = rfProj(ro + Rv * mid);
          if (ms.z > giLinZ(ms.xy)) { hi = mid; hitS = ms; } else { lo = mid; }
        }
        tCur = hi;
        hit = true;
        break;
      }
      prevDiff = diff;
    }
    prevUv = s.xy;
    prevZ = s.z;
    stepLen *= growth;
  }
  if (!hit) { return vec4<f32>(lastUv, code, 0.0); }
  let eSide = smoothstep(0.0, 0.10, min(hitS.x, 1.0 - hitS.x));
  let eV = smoothstep(0.0, 0.14, hitS.y) * smoothstep(0.0, 0.10, 1.0 - hitS.y);
  let conf = eSide * eV * fwd * (1.0 - smoothstep(fx.uC.z * 0.66, fx.uC.z, tCur));
  return vec4<f32>(hitS.xy, tCur, conf);
}
`;

/** resolve: out rgb = the mirrored light x confidence, a = this pixel's linear depth (0 = no reflective surface). */
const RESOLVE = /* wgsl */ `
fn effect(uv: vec2<f32>) -> vec4<f32> {
  let R = pt_gRefl(uv);
  let band = rfBand(R.g);
  let raw = giDepthRaw(uv);
  if (R.a < 0.5 || band.x <= 0.0 || raw >= 1.0) { return vec4<f32>(0.0); }
  let lz = giLinearDepth(raw);
  let T = pt_gTrace(uv);
  let hitK = select(0.0, T.w, T.w > 0.0);
  // nothing traced here (an ink hull, the sky): no reflection, no fallback
  if (hitK <= 0.0 && T.z < 0.5) { return vec4<f32>(0.0, 0.0, 0.0, lz); }
  let rough = R.r;
  let maxLod = min(f32(textureNumLevels(gPrep) - 1u), 6.0);
  let N = rfNormalAt(uv);
  let Nw = rfViewDirToWorld(N);
  var col = vec3<f32>(0.0);
  if (hitK > 0.0) {
    // (Neon r2) no lod floor: the prep is already half res; wet stone (0.04..0.12) resolves crisp
    let lod = min(clamp(rough * 4.6 + log2(1.0 + T.z * 0.28) * (0.18 + rough * 1.3), fx.uV.w, 4.5), maxLod);
    if (Nw.y > 0.85) {
      // flat floors: the 5-tap vertical stretch (water and wet stone smear reflections toward the viewer)
      let o = vec2<f32>(0.0, texel_gPrep().y * fx.uO.w * (fx.uS.y + T.z * fx.uS.z + rough * fx.uS.w));
      col = tapl_gPrep(T.xy, lod).rgb * 0.4
          + (tapl_gPrep(T.xy - o, lod).rgb + tapl_gPrep(T.xy + o, lod).rgb) * 0.2
          + (tapl_gPrep(T.xy - o * 2.0, lod).rgb + tapl_gPrep(T.xy + o * 2.0, lod).rgb) * 0.1;
    } else {
      col = tapl_gPrep(T.xy, lod).rgb;
    }
    // variance clamp (wave-10 guard 3): no temporal accumulation here, so a lone hot texel (a coin glint, a mote) is
    // held to k x its blurred neighbourhood + add; steady broad lights pass unchanged
    if (fx.uV.y > 0.0) {
      let nb = tapl_gPrep(T.xy, min(lod + fx.uS.x, maxLod)).rgb;
      let lim = rfLuma(nb) * fx.uV.y + fx.uV.z;
      let lc = rfLuma(col);
      if (lc > lim) { col *= lim / lc; }
    }
  }
  if (fx.uDbg.x > 2.5) {
    // 'miss' view: green = hit x confidence; red = left the top, yellow = a side / the bottom, magenta = out of steps,
    // cyan = toward the camera, white = beyond the max hit distance
    if (hitK > 0.0) { return vec4<f32>(0.0, hitK, 0.0, lz); }
    let c = T.z;
    var m = vec3<f32>(1.0);
    if (c < 1.5) { m = vec3<f32>(1.0, 0.0, 0.0); } else if (c < 2.5) { m = vec3<f32>(1.0, 1.0, 0.0); }
    else if (c < 3.5) { m = vec3<f32>(1.0, 0.0, 1.0); } else if (c < 4.5) { m = vec3<f32>(0.0, 1.0, 1.0); }
    return vec4<f32>(m * 0.6, lz);
  }
  // miss fallback by (1 - confidence): the blurred exit colour (the screen's own light where the ray left it; the
  // whole-screen average for rays turning to the camera) + the off-screen hero lights (reflLights.ts)
  var fb = vec3<f32>(0.0);
  if (hitK < 0.999) {
    let P = giViewFromZ(uv, lz);
    let Rw = rfViewDirToWorld(normalize(reflect(normalize(P), N)));
    let towardCam = hitK <= 0.0 && T.z > 3.5 && T.z < 4.5;
    let amb = select(tapl_gPrep(clamp(T.xy, vec2<f32>(0.0), vec2<f32>(1.0)), min(5.5, maxLod)).rgb,
                     tapl_gPrep(vec2<f32>(0.5), maxLod).rgb * 0.7, towardCam);
    fb = amb * fx.uG.z + rfHeroLights(rfViewToWorld(P), Rw, rough) * fx.uG.w;
  }
  col = col * hitK + fb * (1.0 - hitK);
  let l = rfLuma(col);
  col = max(mix(vec3<f32>(l), col, fx.uO.z), vec3<f32>(0.0));
  return vec4<f32>(col, lz);
}
`;

/** The off-screen hero lights as soft lobes (world space): a Gaussian around each light's direction, widened by the
 * roughness, energy-kept (peak x (source angle / lobe width)^2), faded past 18..30 m (lights in another room). */
const HERO_LIGHTS = /* wgsl */ `
fn rfHeroLights(Pw: vec3<f32>, Rw: vec3<f32>, rough: f32) -> vec3<f32> {
  if (Pw.y > -30.0) { return vec3<f32>(0.0); }
  var acc = vec3<f32>(0.0);
  let n = i32(fx.uLn.x);
  let wr = 0.025 + rough * rough * 0.9;
  for (var i = 0; i < ${REFL_LIGHT_MAX}; i = i + 1) {
    if (i >= n) { break; }
    let lp = fx.uLp[i];
    let d = lp.xyz - Pw;
    let d2 = dot(d, d);
    if (d2 >= 900.0) { continue; }
    let dist = max(sqrt(d2), 0.05);
    let a = lp.w / dist;
    let w = max(a, wr);
    let c = dot(Rw, d / dist);
    let lobe = exp(-(1.0 - c) / (w * w));
    acc += fx.uLc[i].rgb * lobe * min(1.0, (a * a) / (w * w)) * (1.0 - smoothstep(18.0, 30.0, dist));
  }
  return acc;
}
`;

const COMPOSITE = /* wgsl */ `
// inkMaskAt on the screen uv (= giInkMask in sunlitGiWgsl.ts): 0 = colour picture, 1 = ink picture
fn rfInkMask(uv: vec2<f32>) -> f32 {
  let im = fx.uInk;
  if (im.x >= 0.995) { return 1.0; }
  if (im.y >= 1.2) { return clamp(im.x, 0.0, 1.0); }
  let aspect = abs(fxh.uFxClip.w) / max(fxh.uFxClip.z, 0.0001);
  var front = uv.x;
  if (im.z > 0.5) {
    let d = (uv - fx.uInkO.xy) * vec2<f32>(aspect, 1.0);
    let rl = length(d) / aspect;
    let ringDir = d / max(length(d), 0.00001);
    front = rl * 1.18
      + (rfNoise(ringDir * 2.6 + vec2<f32>(4.0, 1.0)) - 0.5) * 0.09
      + (rfNoise(ringDir * 9.0 + vec2<f32>(1.0, 7.0)) - 0.5) * 0.025;
  } else {
    front = uv.x
      + (rfNoise(vec2<f32>(uv.y * 2.2, 3.3)) - 0.5) * 0.08
      + (rfNoise(vec2<f32>(uv.y * 8.0, 8.1)) - 0.5) * 0.022;
  }
  let colorMask = smoothstep(-0.004, 0.004, im.y - front);
  return clamp(max(im.x, 1.0 - colorMask), 0.0, 1.0);
}

fn effect(uv: vec2<f32>) -> vec4<f32> {
  let C = pt_gScene(uv);
  let dbg = fx.uDbg.x;
  if (fx.uInk.x >= 0.995 && dbg < 0.5) { return C; }
  let base = select(C.rgb, vec3<f32>(0.0), dbg > 0.5);
  let R = pt_gRefl(uv);
  let band = rfBand(R.g);
  if (R.a < 0.5 || band.x <= 0.0) { return vec4<f32>(base, C.a); }
  let raw = giDepthRaw(uv);
  if (raw >= 1.0) { return vec4<f32>(base, C.a); }
  let lz = giLinearDepth(raw);
  let tz = rfDecodeZ(R.b);
  let hullK = 1.0 - smoothstep(fx.uK.z, fx.uK.w, (tz - lz) / lz);
  let inkK = max(1.0 - smoothstep(0.006, 0.016, length(C.rgb - RF_INK_D)), 1.0 - smoothstep(0.006, 0.016, length(C.rgb - RF_INK_M)));
  let fade = (1.0 - rfInkMask(uv)) * (1.0 - fx.uInk.w) * fx.uInkO.z;
  // (wave-10 guard 3: the SSR fades out above roughness ~0.55; the material's own lighting stays)
  let k = band.x * hullK * (1.0 - inkK) * fade * fx.uK.x * (1.0 - smoothstep(0.5, 0.62, R.r));
  if (k <= 0.0005) { return vec4<f32>(base, C.a); }

  // depth-aware upsample of the half-res reflection (a = each texel's depth; 0 = no reflective surface there)
  let hs = cs_gRes();
  let tc = uv * hs - 0.5;
  let i0 = floor(tc);
  let f = tc - i0;
  let t00 = pt_gRes((i0 + vec2<f32>(0.5, 0.5)) / hs);
  let t10 = pt_gRes((i0 + vec2<f32>(1.5, 0.5)) / hs);
  let t01 = pt_gRes((i0 + vec2<f32>(0.5, 1.5)) / hs);
  let t11 = pt_gRes((i0 + vec2<f32>(1.5, 1.5)) / hs);
  let tol = 0.04 * lz + 0.02;
  let w00 = (1.0 - f.x) * (1.0 - f.y) * max(0.0, 1.0 - abs(t00.a - lz) / tol);
  let w10 = f.x * (1.0 - f.y) * max(0.0, 1.0 - abs(t10.a - lz) / tol);
  let w01 = (1.0 - f.x) * f.y * max(0.0, 1.0 - abs(t01.a - lz) / tol);
  let w11 = f.x * f.y * max(0.0, 1.0 - abs(t11.a - lz) / tol);
  let ws = w00 + w10 + w01 + w11;
  if (ws <= 1e-4) { return vec4<f32>(base, C.a); }
  let refl = (t00.rgb * w00 + t10.rgb * w10 + t01.rgb * w01 + t11.rgb * w11) / ws;

  if (dbg > 1.5) { return vec4<f32>(refl, C.a); }

  // roughness-aware Fresnel (Lagarde) per band: stone F0 0.04, glass 0.06, iron (0.42, 0.43, 0.46), gold (1.0, 0.71, 0.29)
  let rough = R.r;
  let P = giViewFromZ(uv, lz);
  let V = -normalize(P);
  let N = rfNormalAt(uv);
  let NdV = clamp(dot(N, V), 0.0, 1.0);
  let isStone = band.y > 0.5 && band.y < 1.5;
  var F0 = vec3<f32>(0.04);
  // glass: F0 0.06; flat glass (the nave abyss lens, Neon r3) 0.16 so the mirrored hall reads at x 1
  if (band.y > 3.5) { F0 = vec3<f32>(select(0.06, 0.16, rfViewDirToWorld(N).y > 0.85)); }
  else if (band.y > 2.5) { F0 = vec3<f32>(1.0, 0.71, 0.29); } else if (band.y > 1.5) { F0 = vec3<f32>(0.42, 0.43, 0.46); }
  var F = F0 + (max(vec3<f32>(1.0 - rough), F0) - F0) * pow(1.0 - NdV, 5.0);
  // stone gloss floor (polished / wet stone reads as a mirror at every angle, not only at grazing ones); not on glass
  // or metal (Neon r2: on the crystals it pasted the dark room over the front facets)
  if (isStone) { F += vec3<f32>(fx.uG.x * (1.0 - rough) * (1.0 - rough)); }
  let add = refl * F * k;
  if (dbg > 0.5) { return vec4<f32>(add * 4.0, C.a); }

  // wet-look contrast: the diffuse steps back where wet stone mirrors (uK.y x the reflectance), so the mirrored light
  // reads without lifting the floor to milk; stone floors only, fading out on dry stone (Neon r2: it dimmed the gold,
  // the crystals and the warm vestibule flagstones)
  let Fl = clamp(dot(F, vec3<f32>(0.2126, 0.7152, 0.0722)) * k, 0.0, 1.0);
  let darkK = select(0.0, fx.uK.y * (1.0 - smoothstep(0.18, 0.44, rough)), isStone);
  var col = C.rgb * (1.0 - darkK * Fl) + add;
  // hue-preserving soft cap of the sum (knee, ceiling), never below the pixel's own peak
  let pk0 = max(C.r, max(C.g, C.b));
  let pk = max(col.r, max(col.g, col.b));
  let kn = fx.uO.x;
  let span = max(fx.uO.y - kn, 1e-3);
  if (pk > kn) {
    let x = (pk - kn) / span;
    let m = max(kn + span * x / (1.0 + x), min(pk0, pk));
    col *= m / pk;
  }
  // crown-key floor: red never ~0 beside green; line-key floor (wave-10 guard 7): red >= 0.025 where the SSR adds light
  col.r = max(col.r, max(col.g * 0.06, 0.025 * smoothstep(0.0, 0.01, rfLuma(add))));
  return vec4<f32>(col, C.a);
}
`;

const DBG = /* wgsl */ `
fn effect(uv: vec2<f32>) -> vec4<f32> {
  let C = pt_gScene(uv);
  let R = pt_gRefl(uv);
  let raw = giDepthRaw(uv);
  if (raw >= 1.0 || R.a < 0.01) { return vec4<f32>(C.rgb * 0.15, C.a); }
  let sz = giLinearDepth(raw);
  let tz = rfDecodeZ(R.b / max(R.a, 1e-3));
  let rej = select(0.0, 1.0, sz < tz * 0.97);
  return vec4<f32>(R.r, R.g, rej, C.a);
}
`;

const DBG_Z = /* wgsl */ `
fn effect(uv: vec2<f32>) -> vec4<f32> {
  let C = pt_gScene(uv);
  let R = pt_gRefl(uv);
  let raw = giDepthRaw(uv);
  if (raw >= 1.0 || R.a < 0.01) { return vec4<f32>(0.0, 0.0, 0.0, C.a); }
  let sz = giLinearDepth(raw);
  let tz = rfDecodeZ(R.b / max(R.a, 1e-3));
  let e = (tz - sz) / sz;
  // red = stored farther than the scene by > 2.5 % (an occluder drew over it), green = stored nearer by > 2.5 %,
  // grey = agree (the shade shows |e| x 10)
  let a = min(abs(e) * 10.0, 0.2);
  return vec4<f32>(0.05 + a + select(0.0, 0.6, e > 0.025), 0.05 + a + select(0.0, 0.6, e < -0.025), 0.05 + a, C.a);
}
`;
