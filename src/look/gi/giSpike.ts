import {
  Container3D,
  Pass3D,
  PostEffect,
  type ColorHandle,
  type DepthHandle,
  type EffectIO,
  type GraphRenderPass,
  type PassBuilder,
  type RenderGraph,
  type RenderSession,
} from '@pixi/3d';
import { normalOutput } from '@pixi/3d/extras';
import { Rectangle, TextureSource, UniformGroup, type WebGPURenderer } from 'pixi.js';
import { GiPass } from './giPass';
import { findSun, sunShadowSlot } from './giSun';

/**
 * Lighting spike (step 0, docs/lighting-brief.md). THROWAWAY debug tools, never in the default pass list.
 * Run from a capture: `const m = await import('/src/look/gi/giSpike.ts'); m.installSpike('<mode>')`.
 *  - 'compute'  : a raw WebGPU compute pass reads the MSAA scene depth (sample 0) and the normal output, writes my
 *                 own storage texture; a GiPass (fullscreen) reads it and shows it (normals as colour, depth as fog).
 *  - 'normal'   : the normal output (rgb), MAGENTA where a surface drew depth but no normal (alpha 0).
 *  - 'normalErr': angle between the normal output and a normal rebuilt from depth (white = 90 deg off).
 *  - 'shadow'   : sun visibility from the shadow map, read in a post pass through the global bindings.
 *  - 'normalOnly': requiredOutputs = [normalOutput] and nothing else (cost A/B).
 */

export { findSun, sunShadowSlot };

const SHADOW_WGSL = /* wgsl */ `
fn giViewToWorld(p: vec3<f32>) -> vec3<f32> {
  let v = camera.uViewMatrix;
  let r = mat3x3<f32>(v[0].xyz, v[1].xyz, v[2].xyz);
  return transpose(r) * (p - v[3].xyz);
}
fn giViewDirToWorld(d: vec3<f32>) -> vec3<f32> {
  let v = camera.uViewMatrix;
  let r = mat3x3<f32>(v[0].xyz, v[1].xyz, v[2].xyz);
  return transpose(r) * d;
}
fn giSunVis(world: vec3<f32>, nWorld: vec3<f32>) -> f32 {
  let idx = i32(fx.uSun.w);
  if (idx < 0) { return 1.0; }
  let slot = idx * 6;
  let m = mat4x4<f32>(global.uShadowData[slot], global.uShadowData[slot + 1], global.uShadowData[slot + 2], global.uShadowData[slot + 3]);
  let sp = global.uShadowData[slot + 4];
  let lsp = m * vec4<f32>(world + nWorld * sp.y, 1.0);
  let proj = lsp.xyz / lsp.w;
  let suv = proj.xy * vec2<f32>(0.5, -0.5) + vec2<f32>(0.5);
  if (any(suv < vec2<f32>(0.0)) || any(suv > vec2<f32>(1.0)) || proj.z < 0.0 || proj.z > 1.0) { return 1.0; }
  return textureSampleCompareLevel(uShadowMap, uShadowSampler, suv, idx, proj.z - sp.x);
}
fn giUnpackN(s: vec4<f32>) -> vec3<f32> {
  return normalize(s.xyz / max(s.w, 0.001) * 2.0 - 1.0);
}
fn giDepthNormal(uv: vec2<f32>, P: vec3<f32>) -> vec3<f32> {
  let dt = giDepthTexel();
  let pl = giViewPos(uv - vec2<f32>(dt.x, 0.0));
  let pr = giViewPos(uv + vec2<f32>(dt.x, 0.0));
  let pd = giViewPos(uv - vec2<f32>(0.0, dt.y));
  let pu = giViewPos(uv + vec2<f32>(0.0, dt.y));
  let ddx = select(pr - P, P - pl, abs(pl.z - P.z) < abs(pr.z - P.z));
  let ddy = select(pu - P, P - pd, abs(pd.z - P.z) < abs(pu.z - P.z));
  var n = normalize(cross(ddx, ddy));
  if (dot(n, -P) < 0.0) { n = -n; }
  return n;
}
`;

const DEBUG_WGSL: Record<string, string> = {
  normal: /* wgsl */ `
fn effect(uv: vec2<f32>) -> vec4<f32> {
  let scene = tap_gScene(uv);
  let d = giDepthRaw(uv);
  if (d >= 1.0) { return vec4<f32>(scene.rgb * 0.25, scene.a); }
  let s = pt_gNormal(uv);
  if (s.w < 0.01) { return vec4<f32>(1.0, 0.0, 1.0, scene.a); }
  let n = giUnpackN(s);
  return vec4<f32>(pow(n * 0.5 + 0.5, vec3<f32>(2.2)), scene.a);
}
`,
  normalErr: /* wgsl */ `
fn effect(uv: vec2<f32>) -> vec4<f32> {
  let scene = tap_gScene(uv);
  let d = giDepthRaw(uv);
  if (d >= 1.0) { return vec4<f32>(scene.rgb * 0.25, scene.a); }
  let s = pt_gNormal(uv);
  if (s.w < 0.01) { return vec4<f32>(1.0, 0.0, 1.0, scene.a); }
  let P = giViewPos(uv);
  let nd = giDepthNormal(uv, P);
  let n = giUnpackN(s);
  let e = 1.0 - clamp(dot(n, nd), 0.0, 1.0);
  return vec4<f32>(vec3<f32>(e), scene.a);
}
`,
  shadow: /* wgsl */ `
fn effect(uv: vec2<f32>) -> vec4<f32> {
  let scene = tap_gScene(uv);
  let d = giDepthRaw(uv);
  if (d >= 1.0) { return vec4<f32>(scene.rgb * 0.25, scene.a); }
  let P = giViewPos(uv);
  let s = pt_gNormal(uv);
  var nV = giDepthNormal(uv, P);
  if (s.w > 0.01) { nV = giUnpackN(s); }
  let vis = giSunVis(giViewToWorld(P), giViewDirToWorld(nV));
  let lum = dot(scene.rgb, vec3<f32>(0.2126, 0.7152, 0.0722));
  return vec4<f32>(mix(vec3<f32>(0.08, 0.02, 0.25), vec3<f32>(1.0, 0.9, 0.6), vis) * (0.4 + 0.6 * clamp(lum * 2.0, 0.0, 1.0)), scene.a);
}
`,
  compute: /* wgsl */ `
fn effect(uv: vec2<f32>) -> vec4<f32> {
  let scene = tap_gScene(uv);
  let c = pt_gCompute(uv);
  if (c.w >= 1.0) { return vec4<f32>(scene.rgb * 0.25, scene.a); }
  let fog = clamp(giLinearDepth(c.w) / 60.0, 0.0, 1.0);
  return vec4<f32>(pow(mix(c.rgb, vec3<f32>(0.8, 0.85, 1.0), fog), vec3<f32>(2.2)), scene.a);
}
`,
};

const COMPUTE_WGSL = (msDepth: boolean) => /* wgsl */ `
@group(0) @binding(0) var dTex: ${msDepth ? 'texture_depth_multisampled_2d' : 'texture_depth_2d'};
@group(0) @binding(1) var nTex: texture_2d<f32>;
@group(0) @binding(2) var outTex: texture_storage_2d<rgba16float, write>;
@compute @workgroup_size(8, 8)
fn main(@builtin(global_invocation_id) id: vec3<u32>) {
  let dims = textureDimensions(outTex);
  if (id.x >= dims.x || id.y >= dims.y) { return; }
  let p = vec2<i32>(id.xy);
  let d = textureLoad(dTex, p, 0);
  let n = textureLoad(nTex, p, 0);
  textureStore(outTex, p, vec4<f32>(n.xyz / max(n.w, 0.001), d));
}
`;

/** Raw WebGPU compute inside the graph: reads the scene depth (MSAA, sample 0) and the normal output. */
class GiComputeSpikePass implements GraphRenderPass {
  readonly name = 'gi:spikeCompute';
  private _pipeline: GPUComputePipeline | null = null;
  private _pipelineMs = false;
  private readonly _rect = new Rectangle();
  constructor(
    private readonly renderer: WebGPURenderer,
    private readonly graph: RenderGraph,
    private readonly depth: DepthHandle,
    private readonly normal: ColorHandle,
    private readonly out: ColorHandle,
    private readonly storage: TextureSource,
  ) {}

  setup(b: PassBuilder): void {
    b.read(this.depth);
    b.read(this.normal);
    b.produce(this.out);
  }

  prepare(session: RenderSession): void {
    this.graph.sceneViewport(session, this._rect);
    const w = Math.max(1, Math.round(this._rect.width));
    const h = Math.max(1, Math.round(this._rect.height));
    if (this.storage.pixelWidth !== w || this.storage.pixelHeight !== h) this.storage.resize(w, h, 1);
  }

  render(session: RenderSession): void {
    const r = this.renderer;
    (r.renderTarget as unknown as { finishRenderPass(): void }).finishRenderPass();
    session.activeTarget = null;
    const device = r.gpu.device;
    const depthTex = this.graph.getTexture(this.depth, session);
    const nTex = this.graph.getTexture(this.normal, session);
    const ms = (depthTex.source as unknown as { sampleCount?: number }).sampleCount! > 1 || depthTex.source.antialias;
    const gpuDepth = r.texture.getGpuSource(depthTex.source) as GPUTexture;
    const msReal = gpuDepth.sampleCount > 1;
    void ms;
    if (!this._pipeline || this._pipelineMs !== msReal) {
      this._pipeline = device.createComputePipeline({
        label: 'gi:spikeCompute',
        layout: 'auto',
        compute: { module: device.createShaderModule({ code: COMPUTE_WGSL(msReal) }), entryPoint: 'main' },
      });
      this._pipelineMs = msReal;
    }
    const depthView = gpuDepth.createView({ aspect: 'depth-only' });
    const nView = r.texture.getTextureView(nTex, {}) as GPUTextureView;
    const outView = r.texture.getTextureView(this.graph.getTexture(this.out, session), {}) as GPUTextureView;
    const bg = device.createBindGroup({
      layout: this._pipeline.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: depthView },
        { binding: 1, resource: nView },
        { binding: 2, resource: outView },
      ],
    });
    const enc = (r.encoder as unknown as { commandEncoder: GPUCommandEncoder }).commandEncoder;
    const pass = enc.beginComputePass({ label: 'gi:spikeCompute' });
    pass.setPipeline(this._pipeline);
    pass.setBindGroup(0, bg);
    pass.dispatchWorkgroups(Math.ceil(this.storage.pixelWidth / 8), Math.ceil(this.storage.pixelHeight / 8));
    pass.end();
    (globalThis as unknown as { __giSpikeInfo?: unknown }).__giSpikeInfo = {
      depthSampleCount: gpuDepth.sampleCount,
      depthFormat: gpuDepth.format,
      depthUsage: gpuDepth.usage,
      normalFormat: (r.texture.getGpuSource(nTex.source) as GPUTexture).format,
      normalSampleCount: (r.texture.getGpuSource(nTex.source) as GPUTexture).sampleCount,
      storage: [this.storage.pixelWidth, this.storage.pixelHeight],
    };
  }
}

export class GiSpikeEffect extends PostEffect {
  readonly requiredOutputs = [normalOutput];
  private readonly _u = new UniformGroup({
    uSun: { value: new Float32Array([0, 0, 0, -1]), type: 'vec4<f32>' },
  });
  private readonly _storage = new TextureSource({ width: 4, height: 4, resolution: 1, format: 'rgba16float', storage: true, label: 'giSpikeStorage' } as ConstructorParameters<typeof TextureSource>[0]);
  constructor(readonly mode: 'compute' | 'normal' | 'normalErr' | 'shadow', private readonly sunRoot: Container3D) {
    super();
  }

  override build(graph: RenderGraph, io: EffectIO): void {
    const normal = graph.getSceneOutput(normalOutput);
    const sun = findSun(this.sunRoot);
    const onPrepare = (): void => {
      (this._u.uniforms.uSun as Float32Array)[3] = sunShadowSlot(sun);
      this._u.update();
    };
    if (this.mode === 'compute') {
      const imported = graph.importColor(() => this._storage);
      graph.addPass(new GiComputeSpikePass(io.renderer as WebGPURenderer, graph, graph.sceneDepth, normal, imported, this._storage));
      graph.addPass(new GiPass({
        renderer: io.renderer, graph, label: 'gi:spikeView', wgsl: SHADOW_WGSL + DEBUG_WGSL.compute,
        reads: [{ name: 'gScene', handle: io.input }, { name: 'gCompute', handle: imported }],
        depth: graph.sceneDepth, uniforms: this._u, writes: io.output, onPrepare,
      }));
      return;
    }
    graph.addPass(new GiPass({
      renderer: io.renderer, graph, label: `gi:spike:${this.mode}`, wgsl: SHADOW_WGSL + DEBUG_WGSL[this.mode],
      reads: [{ name: 'gScene', handle: io.input }, { name: 'gNormal', handle: normal }],
      depth: graph.sceneDepth, uniforms: this._u, writes: io.output, onPrepare,
    }));
  }
}

/** requiredOutputs = [normalOutput] and no work: the cost of the normal attachment alone. */
export class GiNormalOnly extends Pass3D {
  readonly stage = 'afterTransparent' as const;
  readonly requiredOutputs = [normalOutput];
  build(): void {}
}

type Engine = { view3d: { passes: readonly Pass3D[] }; worldRoot: Container3D };

let basePasses: readonly Pass3D[] | null = null;
/** Debug: insert a spike effect before the bloom effect (or restore the base list with 'off'). */
export function installSpike(mode: 'compute' | 'normal' | 'normalErr' | 'shadow' | 'normalOnly' | 'off'): string {
  const engine = (globalThis as unknown as { __sunlit: { engine: Engine } }).__sunlit.engine;
  if (!basePasses) basePasses = [...engine.view3d.passes];
  const base = [...basePasses];
  if (mode === 'off') {
    engine.view3d.passes = base;
    return 'off';
  }
  if (mode === 'normalOnly') {
    engine.view3d.passes = [...base, new GiNormalOnly()];
    return 'normalOnly';
  }
  const bloomAt = base.findIndex((p) => p.constructor.name === 'BloomEffect' || (p as unknown as { stage?: string }).stage === 'beforeToneMapping');
  const fx = new GiSpikeEffect(mode, engine.worldRoot);
  base.splice(bloomAt < 0 ? base.length : bloomAt, 0, fx);
  engine.view3d.passes = base;
  return `${mode} at ${bloomAt}`;
}
