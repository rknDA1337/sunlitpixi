import type { TextureSource } from 'pixi.js';
import { CAMERA_BUS } from '../../director/cameraBus';
import { BOID_P, BOID_PARAM_FLOATS, BOID_SIM, BOID_STEP_BIND, BOID_W, BOIDS_SIM_WGSL } from './boidsWgsl';
import { GpuSimStepRing } from './stepRing';
import { createSimPipesAsync } from './simPipeAsync';
import type { GpuSimFrameCtx, GpuSimPass, GpuTexFn } from './types';

/**
 * vista-11 (WP-2C): the GPU boid flock pass on sim-10's scheduler (frozen contract v1: phase 1, zone meadow, scene
 * clock, warm-up 360 ticks). The builder (src/world/meadow/vista/BoidFlock.ts) owns the display textures and the draw.
 * - init(): synchronous creation inside a validation error scope (popped in finally), then the async check.
 * - encode(): params + one step slot per tick (camera at that tick, hero weight, display anchor), written before the
 *   compute pass opens; the reset kernel on ticks.reset (every bird on its home circle at the first tick), then
 *   ticks.count steps ping-ponging the state; every step writes the display textures.
 */

export interface BoidSetup {
  /** Birds (ids [0, count)); the grid is BOID_W x ceil(count / BOID_W). */
  count: number;
  /** 0 flocking, 1 closed-form circles (read-path proof). */
  dbg: number;
  /** The static params (flocks, obstacles, floor, wind), built by the builder; info.x / info.w are set here. */
  params: Float32Array;
}

export interface BoidStats {
  encodes: number;
  steps: number;
  resets: number;
  tCreateMs: number;
  lastTick: number;
}

const SLOTS = BOID_SIM.warmTicks + 4;

export class BoidFlockPass implements GpuSimPass {
  readonly id = 'vista11-boids';
  readonly zone = 'meadow';
  readonly phase = 1;
  readonly order = 10;
  readonly clock = 'scene';
  readonly warmTicks = BOID_SIM.warmTicks;

  device: GPUDevice | null = null;
  created = false;
  readonly stats: BoidStats = { encodes: 0, steps: 0, resets: 0, tCreateMs: -1, lastTick: 0 };
  /** The builder's hooks: extra gate, failure, readiness, the display anchor of the frame. */
  activeFn: (() => boolean) | null = null;
  disabledFn: (() => void) | null = null;
  readyFn: (() => void) | null = null;
  anchorFn: ((x: number, y: number, z: number) => void) | null = null;

  private readonly h: number;
  private gpuTex: GpuTexFn | null = null;
  private stepPipe: GPUComputePipeline | null = null;
  private resetPipe: GPUComputePipeline | null = null;
  private layout: GPUBindGroupLayout | null = null;
  private paramBuf: GPUBuffer | null = null;
  private ring: GpuSimStepRing | null = null;
  private state: GPUTexture[] = [];
  private groups: GPUBindGroup[] = [];
  private dispTex: GPUTexture[] = [];
  private cur = 0;
  private readonly params: Float32Array<ArrayBuffer>;
  private readonly anchor: [number, number, number] = [0, 0, 0];

  constructor(
    private readonly disp: [TextureSource, TextureSource],
    private readonly setup: BoidSetup,
  ) {
    this.h = Math.ceil(setup.count / BOID_W);
    this.params = new Float32Array(BOID_PARAM_FLOATS);
    this.params.set(setup.params.subarray(0, BOID_PARAM_FLOATS));
    this.params[BOID_P.info] = setup.count;
    this.params[BOID_P.info + 3] = setup.dbg;
  }

  init(device: GPUDevice, gpuTex: GpuTexFn): Promise<boolean> {
    this.device = device;
    this.gpuTex = gpuTex;
    const t0 = performance.now();
    const C = GPUShaderStage.COMPUTE;
    device.pushErrorScope('validation');
    let module: GPUShaderModule;
    let pipeLayout: GPUPipelineLayout;
    let scope: Promise<GPUError | null>;
    try {
      module = device.createShaderModule({ label: 'vista11Boids', code: BOIDS_SIM_WGSL });
      this.layout = device.createBindGroupLayout({
        label: 'vista11Boids',
        entries: [
          { binding: 0, visibility: C, buffer: { type: 'uniform' } },
          { binding: 1, visibility: C, buffer: { type: 'uniform', hasDynamicOffset: true, minBindingSize: BOID_STEP_BIND } },
          { binding: 2, visibility: C, texture: { sampleType: 'unfilterable-float', viewDimension: '2d' } },
          { binding: 3, visibility: C, texture: { sampleType: 'unfilterable-float', viewDimension: '2d' } },
          { binding: 4, visibility: C, storageTexture: { access: 'write-only', format: 'rgba32float', viewDimension: '2d' } },
          { binding: 5, visibility: C, storageTexture: { access: 'write-only', format: 'rgba32float', viewDimension: '2d' } },
          { binding: 6, visibility: C, storageTexture: { access: 'write-only', format: 'rgba16float', viewDimension: '2d' } },
          { binding: 7, visibility: C, storageTexture: { access: 'write-only', format: 'rgba16float', viewDimension: '2d' } },
        ],
      });
      pipeLayout = device.createPipelineLayout({ label: 'vista11Boids', bindGroupLayouts: [this.layout] });
      this.paramBuf = device.createBuffer({ label: 'vista11BoidParams', size: this.params.byteLength, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
      device.queue.writeBuffer(this.paramBuf, 0, this.params);
      this.ring = new GpuSimStepRing(device, SLOTS, 256, 'vista11BoidStep', BOID_STEP_BIND);
      for (let i = 0; i < 4; i++) {
        this.state.push(
          device.createTexture({
            label: `vista11BoidState${i}`,
            size: [BOID_W, this.h],
            format: 'rgba32float',
            usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING,
          }),
        );
      }
      this.buildGroups();
    } finally {
      scope = device.popErrorScope().catch(() => null);
    }
    const pipesP = createSimPipesAsync(device, pipeLayout, module, 'vista11BoidStep', 'bStep', 'vista11BoidReset', 'bReset');
    return this.check(module, scope, pipesP, t0);
  }

  private async check(
    module: GPUShaderModule,
    scope: Promise<GPUError | null>,
    pipesP: Promise<{ stepPipe: GPUComputePipeline; resetPipe: GPUComputePipeline }>,
    t0: number,
  ): Promise<boolean> {
    const info = await module.getCompilationInfo();
    const errs = info.messages.filter((m) => m.type === 'error');
    if (errs.length > 0) {
      console.warn('[vista11] boid WGSL errors; the GPU flocks stay off:', errs.map((m) => `${m.lineNum}:${m.linePos} ${m.message}`).join(' | '));
      await scope;
      return false;
    }
    const err = await scope;
    if (err) {
      console.warn('[vista11] boid validation error; the GPU flocks stay off:', err.message);
      return false;
    }
    try {
      const pipes = await pipesP;
      this.stepPipe = pipes.stepPipe;
      this.resetPipe = pipes.resetPipe;
    } catch (e) {
      console.warn('[vista11] boid compute pipeline error:', e);
      return false;
    }
    this.created = true;
    this.stats.tCreateMs = performance.now() - t0;
    this.readyFn?.();
    return true;
  }

  /** [0] reads state pair A (0, 1) and writes pair B (2, 3); [1] the reverse. Both write the display. */
  private buildGroups(): void {
    const device = this.device!;
    this.dispTex = [this.gpuTex!(this.disp[0]), this.gpuTex!(this.disp[1])];
    const s = this.state.map((t) => t.createView());
    const d = this.dispTex.map((t) => t.createView());
    const group = (i0: number, i1: number, o0: number, o1: number): GPUBindGroup =>
      device.createBindGroup({
        label: 'vista11Boids',
        layout: this.layout!,
        entries: [
          { binding: 0, resource: { buffer: this.paramBuf! } },
          { binding: 1, resource: { buffer: this.ring!.buffer, offset: 0, size: this.ring!.bindSize } },
          { binding: 2, resource: s[i0] },
          { binding: 3, resource: s[i1] },
          { binding: 4, resource: s[o0] },
          { binding: 5, resource: s[o1] },
          { binding: 6, resource: d[0] },
          { binding: 7, resource: d[1] },
        ],
      });
    this.groups = [group(0, 1, 2, 3), group(2, 3, 0, 1)];
  }

  reset(): void {}

  active(): boolean {
    return this.activeFn ? this.activeFn() : true;
  }

  onDisabled(): void {
    this.disabledFn?.();
  }

  encode(ctx: GpuSimFrameCtx): boolean {
    if (!this.stepPipe || !this.resetPipe) return false;
    const { first, reset } = ctx.ticks;
    const count = Math.min(ctx.ticks.count, SLOTS);
    if (count <= 0 || !this.ring) return false;
    if (this.gpuTex!(this.disp[0]) !== this.dispTex[0] || this.gpuTex!(this.disp[1]) !== this.dispTex[1]) this.buildGroups();
    // the display anchor of this frame: the camera now
    const bus = CAMERA_BUS;
    this.anchor[0] = bus.pos[0];
    this.anchor[1] = bus.pos[1];
    this.anchor[2] = bus.pos[2];
    const hero = Math.max(0, Math.min(1, ctx.cam.hero || 0));
    const r = this.ring;
    for (let i = 0; i < count; i++) {
      const tick = first + i;
      const o = r.word(i);
      r.i32[o] = tick;
      r.f32[o + 1] = tick / 60;
      r.u32[o + 2] = ctx.seed >>> 0;
      r.u32[o + 3] = 0;
      const cam = ctx.camAt(tick);
      for (let k = 0; k < 3; k++) {
        r.f32[o + 4 + k] = cam.pos[k];
        r.f32[o + 8 + k] = cam.fwd[k];
        r.f32[o + 12 + k] = this.anchor[k];
      }
      r.f32[o + 7] = hero;
      r.f32[o + 11] = 0;
      r.f32[o + 15] = 0;
    }
    r.flush(ctx.device, count);
    const groups = Math.ceil(this.setup.count / 64);
    const pass = ctx.encoder.beginComputePass({ label: 'vista11Boids' });
    if (reset) {
      // every bird on its home circle at the first tick (written into pair A), then the warm-up steps
      pass.setPipeline(this.resetPipe!);
      pass.setBindGroup(0, this.groups[1], [0]);
      pass.dispatchWorkgroups(groups);
      this.cur = 0;
      this.stats.resets++;
    }
    pass.setPipeline(this.stepPipe!);
    for (let i = 0; i < count; i++) {
      pass.setBindGroup(0, this.groups[this.cur], [r.offset(i)]);
      pass.dispatchWorkgroups(groups);
      this.cur ^= 1;
    }
    pass.end();
    this.stats.encodes++;
    this.stats.steps += count;
    this.stats.lastTick = first + count - 1;
    this.anchorFn?.(this.anchor[0], this.anchor[1], this.anchor[2]);
    return true;
  }

  dispose(): void {
    for (const t of this.state) t.destroy();
    this.paramBuf?.destroy();
    this.ring?.destroy();
    this.state = [];
    this.groups = [];
  }
}
