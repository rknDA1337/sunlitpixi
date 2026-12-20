import {
  RenderPass,
  RenderPassBit,
  getCameraData,
  DEPTH_VIEW_PLACEHOLDER,
  type ColorHandle,
  type DepthHandle,
  type PassBuilder,
  type RenderSession,
  type ShaderBit,
} from '@pixi/3d';
import { BindGroup, State, UniformGroup, type Geometry, type Shader, type WebGLRenderer, type WebGPURenderer } from 'pixi.js';
import { getBootPrecompileTier, isBootPrecompiling } from '../../engine/bootCompile';
import { INK_BURST } from './inkBurstConfig';
import { inkBurstMaskBit, inkBurstMaskTemplate } from './inkBurstMaskWgsl';

/** What the mask pass reads from the controller each frame. */
export interface InkBurstMaskSource {
  readonly isActive: boolean;
  /** Burst origin (world) and age (s). */
  readonly origin: { x: number; y: number; z: number };
  readonly age: number;
}

export interface InkBurstMaskPassOptions {
  renderer: WebGLRenderer | WebGPURenderer;
  source: InkBurstMaskSource;
  geometry: Geometry;
  depth: DepthHandle;
  writes: ColorHandle;
}

/**
 * Draws the burst's flecks (one indexed draw) into the transient mask. Gated by `condition()`: while the burst is not
 * playing the graph skips the pass (no draw, no target). Same render pattern as lighting's GiPass and @pixi/3d's
 * BackgroundPass: a pass shader from `compilePassShader`, groups [global, camera, fx], `pipe.renderGeometry`.
 * The geometry is shared and survives graph rebuilds (GI toggles); `destroy()` leaves it alone.
 */
export class InkBurstMaskPass extends RenderPass {
  private readonly _o: InkBurstMaskPassOptions;
  private readonly _uniforms = new UniformGroup({
    uOrigin: { value: new Float32Array(4), type: 'vec4<f32>' },
    uParams: { value: new Float32Array(4), type: 'vec4<f32>' },
    uViewport: { value: new Float32Array(4), type: 'vec4<f32>' },
  });
  private readonly _fx: BindGroup;
  private readonly _state: State;
  private _shader: Shader | null = null;

  constructor(o: InkBurstMaskPassOptions) {
    super({ renderer: o.renderer, name: 'inkBurstMask', bit: RenderPassBit.NONE });
    this._o = o;
    const state = new State();
    state.depthTest = false;
    state.depthMask = false;
    state.culling = false;
    state.blend = true;
    (state as unknown as { blendMode: string }).blendMode = 'add';
    this._state = state;
    this._fx = new BindGroup({ fx: this._uniforms, gDepth: DEPTH_VIEW_PLACEHOLDER } as unknown as ConstructorParameters<typeof BindGroup>[0]);
  }

  override condition(): boolean {
    return this._o.source.isActive || (isBootPrecompiling() && getBootPrecompileTier() !== 1);
  }

  override setup(b: PassBuilder): void {
    b.sample(this._o.depth, { group: this._fx, slot: 'gDepth' });
    b.writeColor(this._o.writes);
  }

  override render(session: RenderSession): void {
    if (!this._shader) {
      const ms = (this.pipe.renderer as unknown as { material3d: { compilePassShader(b: ShaderBit[], t: unknown): Shader } }).material3d;
      this._shader = ms.compilePassShader([inkBurstMaskBit], inkBurstMaskTemplate);
    }
    const camera = session.view3d.camera;
    const u = this._uniforms.uniforms as Record<string, Float32Array>;
    const src = this._o.source;
    u.uOrigin[0] = src.origin.x;
    u.uOrigin[1] = src.origin.y;
    u.uOrigin[2] = src.origin.z;
    u.uOrigin[3] = src.age;
    u.uParams[0] = INK_BURST.duration;
    u.uParams[1] = INK_BURST.rMax;
    u.uParams[2] = camera.near;
    u.uParams[3] = camera.far;
    const vp = session.activeViewport;
    u.uViewport[0] = 1 / Math.max(1, vp.width);
    u.uViewport[1] = 1 / Math.max(1, vp.height);
    u.uViewport[2] = vp.height;
    u.uViewport[3] = INK_BURST.dragK;
    this._uniforms.update();
    const shader = this._shader as Shader & { groups: unknown[] };
    shader.groups[0] = session.globalBindGroup;
    shader.groups[1] = getCameraData(camera).bindGroup;
    shader.groups[2] = this._fx;
    this.pipe.renderGeometry(this._o.geometry, this._shader, this._state);
  }

  override destroy(): void {
    this._shader?.destroy();
    this._shader = null;
    this._fx.destroy();
  }
}
