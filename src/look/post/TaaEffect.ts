import {
  Matrix4,
  PostEffect,
  RenderPass,
  RenderPassBit,
  floatRgbFormat,
  getCameraData,
  type ColorHandle,
  type EffectIO,
  type PassBuilder,
  type RenderGraph,
  type RenderSession,
} from '@pixi/3d';
import { velocityOutput } from '@pixi/3d/extras';
import {
  Rectangle,
  RenderTexture,
  Texture,
  UniformGroup,
  type RenderTarget,
  type TEXTURE_FORMATS,
  type WebGLRenderer,
  type WebGPURenderer,
} from 'pixi.js';
import { AA } from '../../engine/aaFlag';
import { MultiPass, type MultiPassOptions } from './MultiPass';
import { PERF15 } from '../perf15Flag';
import { TAA_STATE } from './taaState';

const UPGRADED_TAG = Symbol('taaDisplayResUpgraded');

/**
 * Rewrites a transient `ColorHandle`'s descriptor so it allocates at `session.renderer.resolution`
 * (display resolution) instead of `graph.resolution` (`sceneResolution`), enabling `renderScale < 1.0`
 * temporal upscaling without modifying `@pixi/3d`'s `createDefaultGraph3D`.
 */
export function upgradeColorHandleToDisplayRes(graph: RenderGraph, handle: ColorHandle | null): void {
  if (!handle) return;
  const g = graph as unknown as {
    resolution: number;
    _resources: Array<{
      kind: string;
      describe: ((s: RenderSession) => { width: number; height: number; format?: TEXTURE_FORMATS }) & {
        [UPGRADED_TAG]?: boolean;
      };
    }>;
  };
  const entry = g._resources?.[handle._id];
  if (!entry || entry.kind !== 'transient' || entry.describe[UPGRADED_TAG]) return;
  const origDescribe = entry.describe;
  const wrapped = (session: RenderSession) => {
    const prev = g.resolution;
    g.resolution = session.renderer.resolution;
    try {
      return origDescribe(session);
    } finally {
      g.resolution = prev;
    }
  };
  wrapped[UPGRADED_TAG] = true;
  entry.describe = wrapped;
}

const TAA_RESOLVE_FAST_WGSL = /* wgsl */ `
fn taaLuma(c: v3h) -> f16_t {
  return dot(c, v3h(0.2126, 0.7152, 0.0722));
}

fn rgbToYcocg(c: v3h) -> v3h {
  let co = c.r - c.b;
  let t = c.b + co * f16_t(0.5);
  let cg = c.g - t;
  let y = t + cg * f16_t(0.5);
  return v3h(y, co, cg);
}

fn ycocgToRgb(ycc: v3h) -> v3h {
  let t = ycc.x - ycc.z * f16_t(0.5);
  let g = ycc.z + t;
  let b = t - ycc.y * f16_t(0.5);
  let r = b + ycc.y;
  return v3h(r, g, b);
}

fn clipAabb(aabbMin: v3h, aabbMax: v3h, p: v3h) -> v3h {
  let center = f16_t(0.5) * (aabbMax + aabbMin);
  let extents = max(f16_t(0.5) * (aabbMax - aabbMin), v3h(1e-4));
  let vClip = p - center;
  let aUnit = abs(vClip / extents);
  let maUnit = max(aUnit.x, max(aUnit.y, aUnit.z));
  if (maUnit > f16_t(1.0)) {
    return center + vClip / maUnit;
  }
  return p;
}

fn sampleHistoryCatmullRom(uv: vec2<f32>) -> v3h {
  let texSize = cs_gHist();
  let invSize = 1.0 / texSize;
  let samplePos = uv * texSize;
  let texPos1 = floor(samplePos - 0.5) + 0.5;
  let f = samplePos - texPos1;
  let w0 = f * (-0.5 + f * (1.0 - 0.5 * f));
  let w1 = 1.0 + f * f * (-2.5 + 1.5 * f);
  let w2 = f * (0.5 + f * (2.0 - 1.5 * f));
  let w3 = f * f * (-0.5 + 0.5 * f);
  let w12 = w1 + w2;
  let offset12 = w2 / max(w12, vec2<f32>(1e-5));
  let texPos0 = (texPos1 - 1.0) * invSize;
  let texPos3 = (texPos1 + 2.0) * invSize;
  let texPos12 = (texPos1 + offset12) * invSize;
  let c0 = v3h(clamp(tap_gHist(vec2<f32>(texPos12.x, texPos0.y)).rgb, vec3<f32>(0.0), vec3<f32>(65000.0))) * f16_t(w12.x * w0.y);
  let c1 = v3h(clamp(tap_gHist(vec2<f32>(texPos0.x, texPos12.y)).rgb, vec3<f32>(0.0), vec3<f32>(65000.0))) * f16_t(w0.x * w12.y);
  let c2 = v3h(clamp(tap_gHist(vec2<f32>(texPos12.x, texPos12.y)).rgb, vec3<f32>(0.0), vec3<f32>(65000.0))) * f16_t(w12.x * w12.y);
  let c3 = v3h(clamp(tap_gHist(vec2<f32>(texPos3.x, texPos12.y)).rgb, vec3<f32>(0.0), vec3<f32>(65000.0))) * f16_t(w3.x * w12.y);
  let c4 = v3h(clamp(tap_gHist(vec2<f32>(texPos12.x, texPos3.y)).rgb, vec3<f32>(0.0), vec3<f32>(65000.0))) * f16_t(w12.x * w3.y);
  let totalWeight = f16_t((w12.x * w0.y) + (w0.x * w12.y) + (w12.x * w12.y) + (w3.x * w12.y) + (w12.x * w3.y));
  return max((c0 + c1 + c2 + c3 + c4) / max(totalWeight, f16_t(1e-4)), v3h(0.0));
}

fn effect(uv: vec2<f32>) -> vec4<f32> {
  let sceneSize = cs_gScene();
  let sceneTexel = 1.0 / sceneSize;
  let isUpscale = fx.uTaaA.w < 0.999;
  let uvScene = select(uv, uv + fx.uTaaA.xy, isUpscale);

  let sampleCoord = uvScene * sceneSize;
  let baseIdx = floor(sampleCoord) + 0.5;
  let baseUv = baseIdx * sceneTexel;
  let centerRaw = pt_gScene(uvScene);

  var m1 = v3h(0.0);
  var m2 = v3h(0.0);
  var wMom = f16_t(0.0);
  var upscaledTm = v3h(0.0);
  var wFilterSum = f16_t(0.0);

  for (var j = -1; j <= 1; j = j + 1) {
    for (var i = -1; i <= 1; i = i + 1) {
      let off = vec2<f32>(f32(i), f32(j));
      let tapUv = baseUv + off * sceneTexel;
      let s = v3h(clamp(pt_gScene(tapUv).rgb, vec3<f32>(0.0), vec3<f32>(65000.0)));
      let l = taaLuma(s);
      let kw = f16_t(1.0) / (f16_t(1.0) + l);
      let tm = s * kw;
      let ycc = rgbToYcocg(tm);
      m1 += ycc * kw;
      m2 += ycc * ycc * kw;
      wMom += kw;

      if (isUpscale) {
        let d = (baseIdx + off) - sampleCoord;
        let wf = f16_t(exp(-2.29 * dot(d, d))) * kw;
        upscaledTm += tm * wf;
        wFilterSum += wf;
      }
    }
  }

  let currRgbRaw = max(centerRaw.rgb, vec3<f32>(0.0));
  var currRgb = currRgbRaw;
  if (isUpscale && wFilterSum > f16_t(1e-4)) {
    let uTm = vec3<f32>(upscaledTm / wFilterSum);
    let uL = dot(uTm, vec3<f32>(0.2126, 0.7152, 0.0722));
    currRgb = uTm / max(1.0 - min(uL, 0.998), 0.002);
  }
  let currH = v3h(clamp(currRgb, vec3<f32>(0.0), vec3<f32>(65000.0)));
  let currL = taaLuma(currH);
  let currYcc = rgbToYcocg(currH / (f16_t(1.0) + currL));

  // 3x3 closest-depth dilation (handles InkOutlinePass hulls).
  let dTexel = giDepthTexel();
  var minDepth = 1.0;
  var bestDepthUv = uvScene;
  for (var dy = -1; dy <= 1; dy = dy + 1) {
    for (var dx = -1; dx <= 1; dx = dx + 1) {
      let dUv = uvScene + vec2<f32>(f32(dx), f32(dy)) * dTexel;
      let d = giDepthRaw(dUv);
      if (d < minDepth) {
        minDepth = d;
        bestDepthUv = dUv;
      }
    }
  }

  // Analytical camera reprojection (uInvVp & uPreviousViewProjectionMatrix both include Halton jitter).
  var vel = vec2<f32>(0.0);
  let ndc = vec4<f32>(bestDepthUv.x * 2.0 - 1.0, 1.0 - bestDepthUv.y * 2.0, minDepth, 1.0);
  let worldH = fx.uInvVp * ndc;
  let prevClip = camera.uPreviousViewProjectionMatrix * worldH;
  if (prevClip.w > 1e-5) {
    let prevNdc = prevClip.xy / prevClip.w;
    vel = clamp((ndc.xy - prevNdc) * vec2<f32>(0.5, -0.5), vec2<f32>(-1.0), vec2<f32>(1.0));
  }

  let prevUv = uv - vel;
  let histValid = fx.uTaaA.z > 0.5 && prevUv.x >= 0.0 && prevUv.x <= 1.0 && prevUv.y >= 0.0 && prevUv.y <= 1.0;

  let histRgb = sampleHistoryCatmullRom(clamp(prevUv, vec2<f32>(0.0), vec2<f32>(1.0)));
  let histL = taaLuma(histRgb);
  let histYcc = rgbToYcocg(histRgb / (f16_t(1.0) + histL));

  let invWMom = f16_t(1.0) / max(wMom, f16_t(1e-4));
  let mu = m1 * invWMom;
  let sigma = sqrt(max(m2 * invWMom - mu * mu, v3h(0.0)));
  let speedPx = length(vel * cs_gHist());
  let motionK = clamp(speedPx / 4.0, 0.0, 1.0);
  let gamma = f16_t(mix(fx.uTaaB.x, fx.uTaaB.y, motionK));
  let clippedYcc = clipAabb(mu - gamma * sigma, mu + gamma * sigma, histYcc);

  let clipDist = f32(length(histYcc - clippedYcc));
  let lumaDiff = f32(abs(histYcc.x - currYcc.x) / max(max(histYcc.x, currYcc.x), f16_t(0.06)));
  let ghostBoost = 0.25 * smoothstep(0.02, 0.18, clipDist) + 0.18 * smoothstep(0.18, 0.65, lumaDiff);

  var alpha = clamp(mix(fx.uTaaB.z, fx.uTaaB.w, motionK) + ghostBoost, fx.uTaaB.z, 0.65);
  if (fx.uTaaC.x > 0.0) {
    alpha = fx.uTaaC.x;
  }
  if (!histValid) {
    alpha = 1.0;
  }

  let resolvedYcc = mix(clippedYcc, currYcc, f16_t(alpha));
  let resolvedTm = max(vec3<f32>(ycocgToRgb(resolvedYcc)), vec3<f32>(0.0));
  let tmL = dot(resolvedTm, vec3<f32>(0.2126, 0.7152, 0.0722));
  let resolvedHdr = resolvedTm / max(1.0 - min(tmL, 0.998), 0.002);
  let outRgb = select(resolvedHdr, currRgb, alpha >= 0.999);
  return vec4<f32>(outRgb, centerRaw.a);
}
`;

class TaaResolvePass extends MultiPass {
  private readonly _onBeforeRender?: (session: RenderSession) => void;

  constructor(options: MultiPassOptions & { onBeforeRender?: (session: RenderSession) => void }) {
    super(options);
    this._onBeforeRender = options.onBeforeRender;
  }

  override render(session: RenderSession): void {
    this._onBeforeRender?.(session);
    super.render(session);
  }
}

const TAA_RESOLVE_WGSL = /* wgsl */ `
fn taaLuma(c: vec3<f32>) -> f32 {
  return dot(c, vec3<f32>(0.2126, 0.7152, 0.0722));
}

fn rgbToYcocg(c: vec3<f32>) -> vec3<f32> {
  let co = c.r - c.b;
  let t = c.b + co * 0.5;
  let cg = c.g - t;
  let y = t + cg * 0.5;
  return vec3<f32>(y, co, cg);
}

fn ycocgToRgb(ycc: vec3<f32>) -> vec3<f32> {
  let t = ycc.x - ycc.z * 0.5;
  let g = ycc.z + t;
  let b = t - ycc.y * 0.5;
  let r = b + ycc.y;
  return vec3<f32>(r, g, b);
}

fn clipAabb(aabbMin: vec3<f32>, aabbMax: vec3<f32>, p: vec3<f32>) -> vec3<f32> {
  let center = 0.5 * (aabbMax + aabbMin);
  let extents = max(0.5 * (aabbMax - aabbMin), vec3<f32>(1e-5));
  let vClip = p - center;
  let vUnit = vClip / extents;
  let aUnit = abs(vUnit);
  let maUnit = max(aUnit.x, max(aUnit.y, aUnit.z));
  if (maUnit > 1.0) {
    return center + vClip / maUnit;
  }
  return p;
}

fn sampleHistoryCatmullRom(uv: vec2<f32>) -> vec3<f32> {
  let texSize = cs_gHist();
  let invSize = 1.0 / texSize;
  let samplePos = uv * texSize;
  let texPos1 = floor(samplePos - 0.5) + 0.5;
  let f = samplePos - texPos1;
  let w0 = f * (-0.5 + f * (1.0 - 0.5 * f));
  let w1 = 1.0 + f * f * (-2.5 + 1.5 * f);
  let w2 = f * (0.5 + f * (2.0 - 1.5 * f));
  let w3 = f * f * (-0.5 + 0.5 * f);
  let w12 = w1 + w2;
  let offset12 = w2 / max(w12, vec2<f32>(1e-5));
  let texPos0 = (texPos1 - 1.0) * invSize;
  let texPos3 = (texPos1 + 2.0) * invSize;
  let texPos12 = (texPos1 + offset12) * invSize;
  let c0 = tap_gHist(vec2<f32>(texPos12.x, texPos0.y)).rgb * (w12.x * w0.y);
  let c1 = tap_gHist(vec2<f32>(texPos0.x, texPos12.y)).rgb * (w0.x * w12.y);
  let c2 = tap_gHist(vec2<f32>(texPos12.x, texPos12.y)).rgb * (w12.x * w12.y);
  let c3 = tap_gHist(vec2<f32>(texPos3.x, texPos12.y)).rgb * (w3.x * w12.y);
  let c4 = tap_gHist(vec2<f32>(texPos12.x, texPos3.y)).rgb * (w12.x * w3.y);
  let totalWeight = (w12.x * w0.y) + (w0.x * w12.y) + (w12.x * w12.y) + (w3.x * w12.y) + (w12.x * w3.y);
  return max((c0 + c1 + c2 + c3 + c4) / max(totalWeight, 1e-5), vec3<f32>(0.0));
}

fn effect(uv: vec2<f32>) -> vec4<f32> {
  let sceneSize = cs_gScene();
  let sceneTexel = 1.0 / sceneSize;
  let isUpscale = fx.uTaaA.w < 0.999;
  let uvScene = select(uv, uv + fx.uTaaA.xy, isUpscale);

  let sampleCoord = uvScene * sceneSize;
  let baseIdx = floor(sampleCoord) + 0.5;
  let baseUv = baseIdx * sceneTexel;
  let centerRaw = pt_gScene(uvScene);

  // 3x3 Karis-weighted Reinhard YCoCg moments + Blackman-Harris reconstruction when upscaling.
  var m1 = vec3<f32>(0.0);
  var m2 = vec3<f32>(0.0);
  var wMom = 0.0;
  var upscaledTm = vec3<f32>(0.0);
  var wFilterSum = 0.0;

  for (var j = -1; j <= 1; j = j + 1) {
    for (var i = -1; i <= 1; i = i + 1) {
      let off = vec2<f32>(f32(i), f32(j));
      let tapUv = baseUv + off * sceneTexel;
      let s = max(pt_gScene(tapUv).rgb, vec3<f32>(0.0));
      let l = taaLuma(s);
      let kw = 1.0 / (1.0 + l);
      let tm = s * kw;
      let ycc = rgbToYcocg(tm);
      m1 += ycc * kw;
      m2 += ycc * ycc * kw;
      wMom += kw;

      let d = (baseIdx + off) - sampleCoord;
      let wf = exp(-2.29 * dot(d, d)) * kw;
      upscaledTm += tm * wf;
      wFilterSum += wf;
    }
  }

  let currRgbRaw = max(centerRaw.rgb, vec3<f32>(0.0));
  var currRgb = currRgbRaw;
  if (isUpscale && wFilterSum > 1e-5) {
    let uTm = upscaledTm / wFilterSum;
    currRgb = uTm / max(1.0 - min(taaLuma(uTm), 0.998), 0.002);
  }
  let currL = taaLuma(currRgb);
  let currYcc = rgbToYcocg(currRgb / (1.0 + currL));

  // 3x3 closest-depth velocity dilation (handles InkOutlinePass hulls).
  let dTexel = giDepthTexel();
  var minDepth = 1.0;
  var bestDepthUv = uvScene;
  for (var dy = -1; dy <= 1; dy = dy + 1) {
    for (var dx = -1; dx <= 1; dx = dx + 1) {
      let dUv = uvScene + vec2<f32>(f32(dx), f32(dy)) * dTexel;
      let d = giDepthRaw(dUv);
      if (d < minDepth) {
        minDepth = d;
        bestDepthUv = dUv;
      }
    }
  }
  var vel = pt_gVel(bestDepthUv).xy;

  // Analytical camera reprojection fallback for sky / unwritten velocity pixels.
  if (dot(vel, vel) < 1e-12 || minDepth >= 0.9999) {
    let ndc = vec4<f32>(bestDepthUv.x * 2.0 - 1.0, 1.0 - bestDepthUv.y * 2.0, minDepth, 1.0);
    let worldH = fx.uInvVp * ndc;
    let prevClip = camera.uPreviousViewProjectionMatrix * worldH;
    if (prevClip.w > 1e-5) {
      let prevNdc = prevClip.xy / prevClip.w;
      vel = clamp((ndc.xy - prevNdc) * vec2<f32>(0.5, -0.5), vec2<f32>(-1.0), vec2<f32>(1.0));
    }
  }

  let prevUv = uv - vel;
  let histValid = fx.uTaaA.z > 0.5 && prevUv.x >= 0.0 && prevUv.x <= 1.0 && prevUv.y >= 0.0 && prevUv.y <= 1.0;

  let histRgb = sampleHistoryCatmullRom(clamp(prevUv, vec2<f32>(0.0), vec2<f32>(1.0)));
  let histL = taaLuma(histRgb);
  let histYcc = rgbToYcocg(histRgb / (1.0 + histL));

  let mu = m1 / max(wMom, 1e-5);
  let sigma = sqrt(max(m2 / max(wMom, 1e-5) - mu * mu, vec3<f32>(0.0)));
  let speedPx = length(vel * cs_gHist());
  let motionK = clamp(speedPx / 4.0, 0.0, 1.0);
  let gamma = mix(fx.uTaaB.x, fx.uTaaB.y, motionK);
  let clippedYcc = clipAabb(mu - gamma * sigma, mu + gamma * sigma, histYcc);

  // Anti-ghosting modulation for dynamic meshes (skeletons, snails, windmill sails, wind grass) whose
  // per-object motion isn't recorded in camera-only velocityOutput.
  let clipDist = length(histYcc - clippedYcc);
  let lumaDiff = abs(histYcc.x - currYcc.x) / max(max(histYcc.x, currYcc.x), 0.06);
  let ghostBoost = 0.25 * smoothstep(0.02, 0.18, clipDist) + 0.18 * smoothstep(0.18, 0.65, lumaDiff);

  var alpha = clamp(mix(fx.uTaaB.z, fx.uTaaB.w, motionK) + ghostBoost, fx.uTaaB.z, 0.65);
  if (fx.uTaaC.x > 0.0) {
    alpha = fx.uTaaC.x;
  }
  if (!histValid) {
    alpha = 1.0;
  }

  let resolvedYcc = mix(clippedYcc, currYcc, alpha);
  let resolvedTm = max(ycocgToRgb(resolvedYcc), vec3<f32>(0.0));
  let tmL = taaLuma(resolvedTm);
  let resolvedHdr = resolvedTm / max(1.0 - min(tmL, 0.998), 0.002);
  let outRgb = select(resolvedHdr, currRgb, alpha >= 0.999);
  return vec4<f32>(outRgb, centerRaw.a);
}
`;

const _scratchRect = new Rectangle();
const _copyTarget = {
  target: null as unknown as RenderTarget,
  viewport: _scratchRect,
  colorSource: null,
  depthSource: null,
};

class TaaCopyHistoryPass extends RenderPass {
  private readonly _graph: RenderGraph;
  private readonly _source: ColorHandle;
  private readonly _historyWrite: ColorHandle;
  private readonly _effect: TaaEffect;

  constructor(
    renderer: WebGLRenderer | WebGPURenderer,
    graph: RenderGraph,
    source: ColorHandle,
    historyWrite: ColorHandle,
    effect: TaaEffect,
  ) {
    super({ renderer, name: 'taa:copyHistory', bit: RenderPassBit.NONE });
    this._graph = graph;
    this._source = source;
    this._historyWrite = historyWrite;
    this._effect = effect;
  }

  override setup(b: PassBuilder): void {
    b.read(this._source);
    b.produce(this._historyWrite);
  }

  override render(session: RenderSession): void {
    const dest = this._effect.historyWriteTexture;
    if (!dest) return;
    const outTex = this._graph.getTexture(this._source, session);
    const rtSys = session.renderer.renderTarget as unknown as {
      getRenderTarget(t: Texture): RenderTarget;
    };
    const activeTarget = session.activeTarget;
    _copyTarget.target = activeTarget ?? rtSys.getRenderTarget(outTex);
    if (activeTarget) {
      const av = session.activeViewport;
      _scratchRect.x = av.x;
      _scratchRect.y = av.y;
      _scratchRect.width = av.width;
      _scratchRect.height = av.height;
    } else {
      const res = outTex.source.resolution;
      _scratchRect.x = Math.round(outTex.frame.x * res);
      _scratchRect.y = Math.round(outTex.frame.y * res);
      _scratchRect.width = Math.max(1, Math.round(outTex.frame.width * res));
      _scratchRect.height = Math.max(1, Math.round(outTex.frame.height * res));
    }
    this.pipe.copyColor(_copyTarget, dest, session);
    this._effect.onHistoryCopied();
  }
}

/**
 * Temporal Anti-Aliasing & spatial-temporal upscaler (`stage: 'beforeToneMapping'`, `requiredOutputs: [velocityOutput]`).
 * Reads the jittered linear HDR scene, velocity buffer, and scene depth; resolves against a persistent
 * display-resolution Catmull-Rom ping-pong history with Karis-weighted YCoCg variance clipping.
 */
export class TaaEffect extends PostEffect {
  override readonly requiredOutputs = PERF15.taaOpt ? [] : [velocityOutput];

  readonly uniforms_ = new UniformGroup({
    // (jitterUv.x, jitterUv.y, historyValid, renderScale)
    uTaaA: { value: new Float32Array([0, 0, 0, AA.renderScale]), type: 'vec4<f32>' },
    // (gammaStatic, gammaMotion, blendMin, blendMax)
    uTaaB: { value: new Float32Array([1.25, 1.05, 0.08, 0.24]), type: 'vec4<f32>' },
    // (convergeAlphaOverride [-1 = off], 0, 0, 0)
    uTaaC: { value: new Float32Array([-1, 0, 0, 0]), type: 'vec4<f32>' },
    uInvVp: { value: new Float32Array(16), type: 'mat4x4<f32>' },
  });

  private readonly _invVp = new Matrix4();
  private _history: [RenderTexture | null, RenderTexture | null] = [null, null];
  private _ping = 0;
  private _historyWidth = 0;
  private _historyHeight = 0;
  private _historyFormat: TEXTURE_FORMATS | null = null;
  private _historyReady = false;
  private _writtenThisFrame = false;
  private _convergeAlpha: number | null = null;
  private _graph: RenderGraph | null = null;

  constructor() {
    super({ stage: 'beforeToneMapping' });
    this.enabled = AA.mode === 'taa';
  }

  /** Overrides blend alpha during `TaaController.converge()` for exact 1/N equal-weight accumulation. */
  setConvergeAlpha(alpha: number | null): void {
    this._convergeAlpha = alpha;
  }

  get historyReadTexture(): RenderTexture | null {
    return this._history[this._ping];
  }

  get historyWriteTexture(): RenderTexture | null {
    return this._history[1 - this._ping];
  }

  onHistoryCopied(): void {
    this._ping = 1 - this._ping;
    this._historyReady = true;
  }

  private _ensureHistory(session: RenderSession, outputHandle: ColorHandle | null): void {
    let w = session.viewport.width;
    let h = session.viewport.height;
    let fmt: TEXTURE_FORMATS = floatRgbFormat(session.renderer as WebGPURenderer | WebGLRenderer);
    if (outputHandle && this._graph) {
      const g = this._graph as unknown as {
        _resources: Array<{
          kind: string;
          describe: (s: RenderSession) => { width: number; height: number; format?: TEXTURE_FORMATS };
        }>;
      };
      const desc = g._resources?.[outputHandle._id]?.describe(session);
      if (desc) {
        w = desc.width;
        h = desc.height;
        if (desc.format) fmt = desc.format;
      }
    }
    w = Math.max(1, Math.round(w));
    h = Math.max(1, Math.round(h));

    if (
      this._history[0] &&
      this._history[1] &&
      this._historyWidth === w &&
      this._historyHeight === h &&
      this._historyFormat === fmt
    ) {
      return;
    }

    if (this._history[0] && this._history[1] && this._historyFormat === fmt) {
      this._history[0].resize(w, h, 1);
      this._history[1].resize(w, h, 1);
    } else {
      this._history[0]?.destroy(true);
      this._history[1]?.destroy(true);
      this._history[0] = RenderTexture.create({
        width: w,
        height: h,
        resolution: 1,
        format: fmt,
        scaleMode: 'linear',
        addressMode: 'clamp-to-edge',
        label: 'taaHistory0',
      });
      this._history[1] = RenderTexture.create({
        width: w,
        height: h,
        resolution: 1,
        format: fmt,
        scaleMode: 'linear',
        addressMode: 'clamp-to-edge',
        label: 'taaHistory1',
      });
    }
    this._historyWidth = w;
    this._historyHeight = h;
    this._historyFormat = fmt;
    this._ping = 0;
    this._historyReady = false;
  }

  private _prepare(session: RenderSession, outputHandle: ColorHandle | null, directPingPong = false): void {
    if (directPingPong && this._writtenThisFrame) {
      this._ping = 1 - this._ping;
      this._historyReady = true;
      this._writtenThisFrame = false;
    }
    this._ensureHistory(session, outputHandle);

    const u = this.uniforms_.uniforms as Record<string, Float32Array>;
    const a = u.uTaaA;
    const active = this.enabled;
    const valid = active && TAA_STATE.active && TAA_STATE.historyValid && this._historyReady;
    a[0] = active ? TAA_STATE.jitterUv[0] : 0;
    a[1] = active ? TAA_STATE.jitterUv[1] : 0;
    a[2] = valid ? 1 : 0;
    a[3] = AA.renderScale;

    u.uTaaC[0] = !active ? 1.0 : this._convergeAlpha !== null ? this._convergeAlpha : -1;
    if (directPingPong) {
      this._writtenThisFrame = true;
    }

    const camData = getCameraData(session.view3d.camera);
    this._invVp.getInverse(camData.viewProjection);
    u.uInvVp.set(this._invVp.elements);

    this.uniforms_.update();
  }

  /**
   * Builds TAA directly into the persistent ping-pong history buffer and returns that ColorHandle
   * so downstream MultiPass effects can read it zero-copy without TaaCopyHistoryPass.
   */
  buildDirect(graph: RenderGraph, io: Pick<EffectIO, 'renderer' | 'input'>): ColorHandle {
    this._graph = graph;
    this._writtenThisFrame = false;
    const histRead = graph.importColor(() => this.historyReadTexture ?? Texture.WHITE);
    const histWrite = graph.importColor(() => this.historyWriteTexture ?? Texture.WHITE);
    const useFast = PERF15.taaOpt;
    const reads = useFast
      ? [
          { name: 'gScene', handle: io.input },
          { name: 'gHist', handle: histRead },
        ]
      : [
          { name: 'gScene', handle: io.input },
          { name: 'gVel', handle: graph.getSceneOutput(velocityOutput) },
          { name: 'gHist', handle: histRead },
        ];

    graph.addPass(
      new TaaResolvePass({
        renderer: io.renderer,
        graph,
        label: 'taa:resolve',
        wgsl: useFast ? TAA_RESOLVE_FAST_WGSL : TAA_RESOLVE_WGSL,
        reads,
        depth: graph.sceneDepth,
        uniforms: this.uniforms_,
        writes: histWrite,
        f16: useFast,
        onPrepare: (session) => this._prepare(session, null, true),
        onBeforeRender: (session) => {
          if (this._historyWidth > 0 && this._historyHeight > 0) {
            const vp = session.activeViewport as { x: number; y: number; width: number; height: number };
            vp.x = 0;
            vp.y = 0;
            vp.width = this._historyWidth;
            vp.height = this._historyHeight;
          }
        },
      }),
    );
    return histWrite;
  }

  override build(graph: RenderGraph, io: EffectIO): void {
    this._graph = graph;
    this._writtenThisFrame = false;
    if (AA.mode === 'taa' && io.output) {
      upgradeColorHandleToDisplayRes(graph, io.output);
    }

    const histRead = graph.importColor(() => this.historyReadTexture ?? Texture.WHITE);
    const histWrite = graph.importColor(() => this.historyWriteTexture ?? Texture.WHITE);
    const useFast = PERF15.taaOpt;
    const reads = useFast
      ? [
          { name: 'gScene', handle: io.input },
          { name: 'gHist', handle: histRead },
        ]
      : [
          { name: 'gScene', handle: io.input },
          { name: 'gVel', handle: graph.getSceneOutput(velocityOutput) },
          { name: 'gHist', handle: histRead },
        ];

    graph.addPass(
      new TaaResolvePass({
        renderer: io.renderer,
        graph,
        label: 'taa:resolve',
        wgsl: useFast ? TAA_RESOLVE_FAST_WGSL : TAA_RESOLVE_WGSL,
        reads,
        depth: graph.sceneDepth,
        uniforms: this.uniforms_,
        writes: io.output,
        f16: useFast,
        onPrepare: (session) => this._prepare(session, io.output, false),
      }),
    );

    if (io.output) {
      graph.addPass(new TaaCopyHistoryPass(io.renderer, graph, io.output, histWrite, this));
    }
  }

  destroy(): void {
    this._history[0]?.destroy(true);
    this._history[1]?.destroy(true);
    this._history[0] = null;
    this._history[1] = null;
    this._historyReady = false;
    this._graph = null;
  }
}
