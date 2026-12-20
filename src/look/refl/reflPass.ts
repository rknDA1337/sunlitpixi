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

/**
 * ReflPass (owner: refl-10, wave 10) - a copy of src/look/gi/giPass.ts (GiPass, owner: lighting), so the reflection
 * passes do not depend on a file another teammate edits. One fullscreen fragment draw with ANY number of named
 * texture reads.
 *
 * Same contract as @pixi/3d's FullscreenPass (it uses the exported fullscreen template, so `effect(uv)` returns
 * the colour), but:
 *  - every read is a named WGSL texture (`<name>` binding; `tap_<name>(uv)` bilinear, `pt_<name>(uv)` nearest,
 *    `texel_<name>()` its texel size). FullscreenPass binds only two.
 *  - imported textures work too (FullscreenPass's clamp throws for them).
 *  - optional depth (`gDepth`, resolved single-sample, shared with every other sampler): `giDepthRaw(uv)`,
 *    `giLinZ(uv)` (metres, positive), `giViewPos(uv)` (view space, -z forward).
 *  - optional blend into the target: 'mulAdd' = dst * src.a + src.rgb (premultiplied: one, src-alpha).
 *  - `cs_<name>()` content size in texels; `gr_<name>(uv)` textureGather of the red channel (bilinear footprint);
 *    `tapl_<name>(uv, lod)` bilinear at a mip level (the read needs autoGenerateMipmaps).
 * The shader bit name is stable (label + reads + WGSL hash), so a rebuilt graph reuses the compiled program.
 * The pass shaders always carry the view's global group (globalBitGpu), so `uShadowMap`, `uShadowSampler` and
 * `global.uShadowData` are usable in `wgsl`.
 */
export interface ReflRead {
  name: string;
  handle: ColorHandle;
}

export type ReflWrite = ColorHandle | 'scene' | null;

export interface ReflPassOptions {
  renderer: WebGLRenderer | WebGPURenderer;
  graph: RenderGraph;
  label: string;
  /** WGSL that defines `fn effect(uv: vec2<f32>) -> vec4<f32>` (helpers from this file are in scope). */
  wgsl: string;
  reads: ReflRead[];
  depth?: DepthHandle;
  /** Shared GI uniforms (read in WGSL as `fx.<name>`); one group may serve several passes. */
  uniforms: UniformGroup;
  writes: ReflWrite;
  blend?: 'none' | 'mulAdd';
  /** Called in prepare(): the place to sync per-frame uniforms (runs the same frame, before any draw). */
  onPrepare?: (session: RenderSession) => void;
  /** Optional per-frame condition to skip this pass (and passes that only feed it). */
  condition?: (session: RenderSession) => boolean;
  /** Extra passes to keep ordering: produce/read declarations (e.g. a compute pass output). */
}

const MAX_READS = 6;

/** FNV-1a of the WGSL: the shader bit name changes with every edit (programs are cached by name). */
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

export class ReflPass extends RenderPass {
  private readonly _o: ReflPassOptions;
  private readonly _fx: BindGroup;
  private readonly _fxh: BindGroup;
  private readonly _fxhUniforms: UniformGroup;
  private readonly _state: State;
  private _shader: Shader | null = null;
  private readonly _bit: ShaderBit;
  private readonly _clamp = new Float32Array(4);

  constructor(o: ReflPassOptions) {
    super({ renderer: o.renderer, name: o.label, bit: RenderPassBit.NONE });
    if (o.reads.length > MAX_READS) throw new Error(`ReflPass ${o.label}: at most ${MAX_READS} reads`);
    this._o = o;
    const state = new State();
    state.depthTest = false;
    state.depthMask = false;
    state.culling = false;
    if (o.blend === 'mulAdd') {
      state.blend = true;
      // pixi's 'normal' blend is premultiplied (one, one-minus-src-alpha): return vec4(add, 1 - mul) for dst * mul + add
      (state as unknown as { blendMode: string }).blendMode = 'normal';
    } else {
      state.blend = false;
    }
    this._state = state;

    const entries: Record<string, unknown> = { fx: o.uniforms };
    for (const r of o.reads) entries[r.name] = Texture.WHITE.source;
    entries.gLin = new TextureStyle({ scaleMode: 'linear', addressMode: 'clamp-to-edge' });
    entries.gNear = new TextureStyle({ scaleMode: 'nearest', addressMode: 'clamp-to-edge' });
    if (o.depth) entries.gDepth = DEPTH_VIEW_PLACEHOLDER;
    this._fx = new BindGroup(entries as ConstructorParameters<typeof BindGroup>[0]);

    this._fxhUniforms = new UniformGroup({
      uFxClip: { value: new Float32Array(4), type: 'vec4<f32>' },
      uFxTexel: { value: new Float32Array(4), type: 'vec4<f32>' },
      uGiClamp: { value: new Float32Array(4 * MAX_READS), type: 'vec4<f32>', size: MAX_READS },
    });
    this._fxh = new BindGroup({ fxh: this._fxhUniforms });

    const fxTypes: Record<string, string> = {};
    const us = (o.uniforms as unknown as { uniformStructures: Record<string, { type: string; size?: number }> }).uniformStructures;
    for (const name in us) {
      const s = us[name];
      fxTypes[name] = s.size && s.size > 1 ? `array<${s.type}, ${s.size}>` : s.type;
    }
    for (const r of o.reads) fxTypes[r.name] = 'texture_2d<f32>';
    fxTypes.gLin = 'sampler';
    fxTypes.gNear = 'sampler';
    if (o.depth) fxTypes.gDepth = 'texture_depth_2d';

    let helpers = HEADER;
    o.reads.forEach((r, i) => {
      helpers += readHelpers(r.name, i);
    });
    if (o.depth) helpers += DEPTH_HELPERS;

    this._bit = {
      name: `sunlitReflPass:${o.label}:${o.reads.map((r) => r.name).join(',')}:${o.depth ? 'd' : ''}:${hash(o.wgsl)}`,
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
      this._shader = ms.compilePassShader([this._bit], fullscreenEffectTemplate);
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
