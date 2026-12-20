import {
  RenderPass,
  RenderPassBit,
  fullscreenEffectTemplate,
  fullscreenTriangleGeometry,
  getCameraData,
  DEPTH_VIEW_PLACEHOLDER,
  type ColorHandle,
  type DepthHandle,
  type PassBuilder,
  type RenderGraph,
  type RenderSession,
  type ShaderBit,
} from '@pixi/3d';
import { BindGroup, State, Texture, TextureStyle, UniformGroup, type Shader, type WebGLRenderer, type WebGPURenderer } from 'pixi.js';
import { GPU_CAPS } from '../../engine/gpuCaps';
import { PERF14 } from '../perf14Flag';

/**
 * MultiPass - generalized fullscreen fragment pass supporting up to 10 named color reads + optional depth,
 * multiple UniformGroups in bind group 2 (`fx`), per-frame `condition`, and optional WGSL `enable f16;` ALU.
 *
 * WebGPU stage limits verified against baseline WebGPU limits:
 *  - Sampled textures per stage (max 16): global uses 3 (uEnvironmentTexture, uBrdfLutTexture, uShadowMap),
 *    leaving 13 in `fx`: up to MAX_READS (10) color textures + 1 optional gDepth = 11 <= 13 (total <= 14 <= 16).
 *  - Samplers per stage (max 16): global uses 3, `fx` uses 2 (`gLin`, `gNear`) -> total 5 <= 16.
 *  - Uniform buffers per stage (max 12): global (1) + camera (1) + fxh (1) = 3, leaving up to 9 in `fx`.
 */
export interface MultiRead {
  name: string;
  handle: ColorHandle;
}

export type MultiWrite = ColorHandle | 'scene' | null;

export interface MultiPassOptions {
  renderer: WebGLRenderer | WebGPURenderer;
  graph: RenderGraph;
  label: string;
  /** WGSL that defines `fn effect(uv: vec2<f32>) -> vec4<f32>` (helpers from this file are in scope). */
  wgsl: string;
  reads: MultiRead[];
  depth?: DepthHandle;
  /** Primary uniform group bound as `fx.<name>` in WGSL. */
  uniforms?: UniformGroup;
  /** Additional named uniform groups bound in bind group 2 (`<key>.<field>` in WGSL). */
  uniformGroups?: Record<string, UniformGroup>;
  writes: MultiWrite;
  blend?: 'none' | 'mulAdd';
  /** Called in prepare(): sync per-frame uniforms before any draw in the frame. */
  onPrepare?: (session: RenderSession) => void;
  /** Optional per-frame condition to skip this pass (and passes that only feed it). */
  condition?: (session: RenderSession) => boolean;
  /** Opt in to `enable f16;` when `GPU_CAPS.f16 && PERF14.f16` (aliases `f16_t`, `v2h`, `v3h`, `v4h` are always defined). */
  f16?: boolean;
}

export const MAX_READS = 10;
const MAX_FX_UBOS = 9;
const MAX_FX_TEXTURES = 13;

const fullscreenEffectTemplateF16 = {
  bindGroups: fullscreenEffectTemplate.bindGroups,
  gpu: `enable f16;\n${fullscreenEffectTemplate.gpu}`,
  gl: fullscreenEffectTemplate.gl,
};

function hash(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(36);
}

function readHelpers(name: string, i: number): string {
  return /* wgsl */ `
fn tap_${name}(uv: vec2<f32>) -> vec4<f32> {
  let c = fxh.uGiClamp[${i}];
  return textureSampleLevel(${name}, gLin, clamp(uv * (c.xy + c.zw), c.xy, c.zw), 0.0);
}
fn tapl_${name}(uv: vec2<f32>, lod: f32) -> vec4<f32> {
  let c = fxh.uGiClamp[${i}];
  return textureSampleLevel(${name}, gLin, clamp(uv * (c.xy + c.zw), c.xy, c.zw), lod);
}
fn pt_${name}(uv: vec2<f32>) -> vec4<f32> {
  let c = fxh.uGiClamp[${i}];
  return textureSampleLevel(${name}, gNear, clamp(uv * (c.xy + c.zw), c.xy, c.zw), 0.0);
}
fn texel_${name}() -> vec2<f32> {
  let c = fxh.uGiClamp[${i}];
  return 1.0 / (vec2<f32>(textureDimensions(${name}, 0)) * (c.xy + c.zw));
}
fn cs_${name}() -> vec2<f32> {
  let c = fxh.uGiClamp[${i}];
  return round(vec2<f32>(textureDimensions(${name}, 0)) * (c.xy + c.zw));
}
fn gr_${name}(uv: vec2<f32>) -> vec4<f32> {
  let c = fxh.uGiClamp[${i}];
  return textureGather(0, ${name}, gNear, clamp(uv * (c.xy + c.zw), c.xy, c.zw));
}
`;
}

function f16Aliases(useF16: boolean): string {
  const s = useF16 ? 'f16' : 'f32';
  return /* wgsl */ `
alias f16_t = ${s};
alias v2h = vec2<${s}>;
alias v3h = vec3<${s}>;
alias v4h = vec4<${s}>;
`;
}

const HEADER = /* wgsl */ `
fn giLinearDepth(d: f32) -> f32 {
  let n = fxh.uFxClip.x;
  let f = fxh.uFxClip.y;
  let z = d * 2.0 - 1.0;
  return 2.0 * n * f / (f + n - z * (f - n));
}
fn texel() -> vec2<f32> {
  return fxh.uFxTexel.xy;
}
fn viewTexel() -> vec2<f32> {
  return fxh.uFxTexel.xy * fxh.uFxTexel.w;
}
`;

const DEPTH_HELPERS = /* wgsl */ `
fn giDepthContent() -> vec2<f32> {
  return round(camera.uViewportUVScale * vec2<f32>(textureDimensions(gDepth, 0)));
}
fn giDepthRaw(uv: vec2<f32>) -> f32 {
  let content = giDepthContent();
  let coord = min(vec2<i32>(clamp(uv, vec2<f32>(0.0), vec2<f32>(1.0)) * content), vec2<i32>(content) - 1);
  return textureLoad(gDepth, coord, 0);
}
fn giLinZ(uv: vec2<f32>) -> f32 {
  return giLinearDepth(giDepthRaw(uv));
}
fn giViewFromZ(uv: vec2<f32>, lz: f32) -> vec3<f32> {
  let ndc = uv * 2.0 - 1.0;
  return vec3<f32>(ndc.x * lz / fxh.uFxClip.z, ndc.y * lz / fxh.uFxClip.w, -lz);
}
fn giViewPos(uv: vec2<f32>) -> vec3<f32> {
  return giViewFromZ(uv, giLinZ(uv));
}
fn giDepthTexel() -> vec2<f32> {
  return 1.0 / giDepthContent();
}
`;

function collectUniformTypes(ug: UniformGroup): Record<string, string> {
  const out: Record<string, string> = {};
  const us = (ug as unknown as { uniformStructures: Record<string, { type: string; size?: number }> }).uniformStructures;
  for (const name in us) {
    const s = us[name];
    out[name] = s.size && s.size > 1 ? `array<${s.type}, ${s.size}>` : s.type;
  }
  return out;
}

export class MultiPass extends RenderPass {
  private readonly _o: MultiPassOptions;
  private readonly _fx: BindGroup;
  private readonly _fxh: BindGroup;
  private readonly _fxhUniforms: UniformGroup;
  private readonly _state: State;
  private _shader: Shader | null = null;
  private readonly _bit: ShaderBit;
  private readonly _clamp = new Float32Array(4);
  private readonly _useF16: boolean;

  constructor(o: MultiPassOptions) {
    super({ renderer: o.renderer, name: o.label, bit: RenderPassBit.NONE });
    if (o.reads.length > MAX_READS) throw new Error(`MultiPass ${o.label}: at most ${MAX_READS} reads`);
    const texCount = o.reads.length + (o.depth ? 1 : 0);
    if (texCount > MAX_FX_TEXTURES) throw new Error(`MultiPass ${o.label}: ${texCount} textures exceeds ${MAX_FX_TEXTURES}`);
    const extraGroups = o.uniformGroups ? Object.entries(o.uniformGroups) : [];
    const uboCount = (o.uniforms ? 1 : 0) + extraGroups.length;
    if (uboCount > MAX_FX_UBOS) throw new Error(`MultiPass ${o.label}: ${uboCount} UBOs exceeds ${MAX_FX_UBOS}`);

    this._o = o;
    this._useF16 = Boolean(o.f16 && GPU_CAPS.f16 && PERF14.f16);

    const state = new State();
    state.depthTest = false;
    state.depthMask = false;
    state.culling = false;
    if (o.blend === 'mulAdd') {
      state.blend = true;
      (state as unknown as { blendMode: string }).blendMode = 'normal';
    } else {
      state.blend = false;
    }
    this._state = state;

    const entries: Record<string, unknown> = {};
    const fxTypes: Record<string, unknown> = {};
    if (o.uniforms) {
      entries.fx = o.uniforms;
      Object.assign(fxTypes, collectUniformTypes(o.uniforms));
    }
    for (const [groupName, ug] of extraGroups) {
      if (groupName === 'fx') throw new Error(`MultiPass ${o.label}: uniformGroups key cannot be 'fx'`);
      entries[groupName] = ug;
      fxTypes[groupName] = collectUniformTypes(ug);
    }
    for (const r of o.reads) {
      entries[r.name] = Texture.WHITE.source;
      fxTypes[r.name] = 'texture_2d<f32>';
    }
    entries.gLin = new TextureStyle({ scaleMode: 'linear', addressMode: 'clamp-to-edge' });
    entries.gNear = new TextureStyle({ scaleMode: 'nearest', addressMode: 'clamp-to-edge' });
    fxTypes.gLin = 'sampler';
    fxTypes.gNear = 'sampler';
    if (o.depth) {
      entries.gDepth = DEPTH_VIEW_PLACEHOLDER;
      fxTypes.gDepth = 'texture_depth_2d';
    }
    this._fx = new BindGroup(entries as ConstructorParameters<typeof BindGroup>[0]);

    this._fxhUniforms = new UniformGroup({
      uFxClip: { value: new Float32Array(4), type: 'vec4<f32>' },
      uFxTexel: { value: new Float32Array(4), type: 'vec4<f32>' },
      uGiClamp: { value: new Float32Array(4 * MAX_READS), type: 'vec4<f32>', size: MAX_READS },
    });
    this._fxh = new BindGroup({ fxh: this._fxhUniforms });

    let helpers = f16Aliases(this._useF16) + HEADER;
    o.reads.forEach((r, i) => {
      helpers += readHelpers(r.name, i);
    });
    if (o.depth) helpers += DEPTH_HELPERS;

    const ugKey = extraGroups.map(([k]) => k).join(',');
    this._bit = {
      name: `sunlitMultiPass:${o.label}:${this._useF16 ? 'h' : 'f'}:${ugKey}:${o.reads.map((r) => r.name).join(',')}:${o.depth ? 'd' : ''}:${hash(o.wgsl)}`,
      attributes: { aPosition: 'float32x2' },
      interStage: { vUv: 'vec2<f32>' },
      bindings: {
        fx: fxTypes,
        fxh: { uFxClip: 'vec4<f32>', uFxTexel: 'vec4<f32>', uGiClamp: `array<vec4<f32>, ${MAX_READS}>` },
      },
      gpu: { header: helpers + o.wgsl },
    } as unknown as ShaderBit;
  }

  override setup(b: PassBuilder): void {
    for (const r of this._o.reads) b.sample(r.handle, { group: this._fx, slot: r.name });
    if (this._o.depth) b.sample(this._o.depth, { group: this._fx, slot: 'gDepth' });
    if (this._o.writes === 'scene') {
      b.writeColor(b.targetColor);
      b.readDepthAttachment(b.targetDepth);
    } else if (this._o.writes === null) {
      b.writeColor(b.defaultColor);
      b.writeDepth(b.defaultDepth);
    } else {
      b.writeColor(this._o.writes);
    }
  }

  override condition(session: RenderSession): boolean {
    return this._o.condition ? this._o.condition(session) : true;
  }

  override prepare(session: RenderSession): void {
    this._o.onPrepare?.(session);
  }

  override render(session: RenderSession): void {
    if (!this._shader) {
      const ms = (this.pipe.renderer as unknown as { material3d: { compilePassShader(b: ShaderBit[], t: unknown): Shader } }).material3d;
      this._shader = ms.compilePassShader([this._bit], this._useF16 ? fullscreenEffectTemplateF16 : fullscreenEffectTemplate);
    }
    const camera = session.view3d.camera;
    const gpu = getCameraData(camera).projection.elements;
    const u = this._fxhUniforms.uniforms as Record<string, Float32Array>;
    const clip = u.uFxClip;
    clip[0] = camera.near;
    clip[1] = camera.far;
    clip[2] = gpu[0];
    clip[3] = -gpu[5];
    const tl = u.uFxTexel;
    tl[0] = 1 / session.activeViewport.width;
    tl[1] = 1 / session.activeViewport.height;
    const r = session.renderer as unknown as { renderTarget: { isFrontFaceInverted(): boolean } };
    tl[2] = 1 ^ (r.renderTarget.isFrontFaceInverted() !== session.defaultFrontFaceInverted ? 1 : 0);
    tl[3] = session.activeViewport.width / session.viewport.width;
    const graph = this._o.graph;
    const cl = u.uGiClamp;
    this._o.reads.forEach((rd, i) => {
      const { frame, source } = graph.getTexture(rd.handle, session);
      const hx = 0.5 / source.pixelWidth;
      const hy = 0.5 / source.pixelHeight;
      this._clamp[0] = hx;
      this._clamp[1] = hy;
      this._clamp[2] = frame.width / source.pixelWidth - hx;
      this._clamp[3] = frame.height / source.pixelHeight - hy;
      cl.set(this._clamp, i * 4);
    });
    this._fxhUniforms.update();
    const shader = this._shader as Shader & { groups: unknown[] };
    shader.groups[0] = session.globalBindGroup;
    shader.groups[1] = getCameraData(camera).bindGroup;
    shader.groups[2] = this._fx;
    shader.groups[3] = this._fxh;
    this.pipe.renderGeometry(fullscreenTriangleGeometry(), this._shader, this._state);
  }

  override destroy(): void {
    this._shader?.destroy();
    this._shader = null;
    this._fx.destroy();
    this._fxh.destroy();
  }
}
