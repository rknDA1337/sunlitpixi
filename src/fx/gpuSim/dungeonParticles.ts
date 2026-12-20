import type { TextureSource } from 'pixi.js';
import { GpuSimStepRing } from './stepRing';
import { createSimPipesAsync } from './simPipeAsync';
import type { GpuSimFrameCtx, GpuSimPass, GpuTexFn } from './types';
import { FIRE_IMPULSES, FIRE_PARAM_FLOATS, FIRE_SIM_WGSL, FIRE_STEP_BIND, FIRE_W, FIRE_WARM } from './dungeonParticlesWgsl';

/**
 * fire-13 (wave 13, WP-2D.3): the GPU dungeon particle pass on sim-10's scheduler (frozen contract v1 + E1-E3):
 * phase 2, zone 'both' + its own active() gate (the camera in the dungeon, or near and in front of the meadow arch:
 * a 'dungeon' phase-2 pass is throttled while the dungeon shows only through the portal, and the brief wants it to run
 * then), scene clock, warm-up 300 ticks. The builder (src/world/dungeon/particles/fireParticles.ts) owns the display
 * textures, the draw and the per-tick inputs (frameFn fills the step slots).
 */

export interface FireStepIn {
  /** Since the portal, chest and burst beats at that tick (s); NaN = none. */
  beats: [number, number, number];
  /** Birth shares: arch sparks, exit sparks, embers, dust. */
  rate: [number, number, number, number];
}

export interface FireSetup {
  count: number;
  /** The static params (FIRE_PARAM_FLOATS floats; the builder fills them). */
  params: Float32Array;
  /** Per-frame: the anchors (dungeon, meadow arch) of this frame's display. */
  anchors(): { d: [number, number, number]; m: [number, number, number] };
  /** Per tick k (scene ticks): the beats and the rates. */
  stepIn(tick: number, sceneTick: number): FireStepIn;
}

export interface FireStats {
  encodes: number;
  steps: number;
  resets: number;
  tCreateMs: number;
  lastTick: number;
  impulses: number;
}

const SLOTS = FIRE_WARM + 4;
const NO_BEAT = -1e4;

export class FireParticlesPass implements GpuSimPass {
  readonly id = 'fire13-dungeon';
  readonly zone = 'both';
  readonly phase = 2;
  readonly order = 30;
  readonly clock = 'scene';
  readonly warmTicks = FIRE_WARM;

  device: GPUDevice | null = null;
  created = false;
  readonly stats: FireStats = { encodes: 0, steps: 0, resets: 0, tCreateMs: -1, lastTick: 0, impulses: 0 };
  activeFn: (() => boolean) | null = null;
  disabledFn: (() => void) | null = null;
  readyFn: (() => void) | null = null;
  /** The anchors this frame's display was written with (the draw reads them). */
  anchorFn: ((d: [number, number, number], m: [number, number, number]) => void) | null = null;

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

  constructor(
    private readonly disp: [TextureSource, TextureSource],
    private readonly setup: FireSetup,
  ) {
    this.h = Math.ceil(setup.count / FIRE_W);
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
      module = device.createShaderModule({ label: 'fire13Particles', code: FIRE_SIM_WGSL });
      this.layout = device.createBindGroupLayout({
        label: 'fire13Particles',
        entries: [
          { binding: 0, visibility: C, buffer: { type: 'uniform' } },
          { binding: 1, visibility: C, buffer: { type: 'uniform', hasDynamicOffset: true, minBindingSize: FIRE_STEP_BIND } },
          { binding: 2, visibility: C, texture: { sampleType: 'unfilterable-float', viewDimension: '2d' } },
          { binding: 3, visibility: C, texture: { sampleType: 'unfilterable-float', viewDimension: '2d' } },
          { binding: 4, visibility: C, storageTexture: { access: 'write-only', format: 'rgba32float', viewDimension: '2d' } },
          { binding: 5, visibility: C, storageTexture: { access: 'write-only', format: 'rgba32float', viewDimension: '2d' } },
          { binding: 6, visibility: C, storageTexture: { access: 'write-only', format: 'rgba16float', viewDimension: '2d' } },
          { binding: 7, visibility: C, storageTexture: { access: 'write-only', format: 'rgba16float', viewDimension: '2d' } },
        ],
      });
      pipeLayout = device.createPipelineLayout({ label: 'fire13Particles', bindGroupLayouts: [this.layout] });
      this.paramBuf = device.createBuffer({ label: 'fire13Params', size: FIRE_PARAM_FLOATS * 4, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
      device.queue.writeBuffer(this.paramBuf, 0, this.setup.params as Float32Array<ArrayBuffer>);
      this.ring = new GpuSimStepRing(device, SLOTS, 256, 'fire13Step', FIRE_STEP_BIND);
      for (let i = 0; i < 4; i++) {
        this.state.push(
          device.createTexture({
            label: `fire13State${i}`,
            size: [FIRE_W, this.h],
            format: 'rgba32float',
            usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING,
          }),
        );
      }
      this.buildGroups();
    } finally {
      scope = device.popErrorScope().catch(() => null);
    }
    const pipesP = createSimPipesAsync(device, pipeLayout, module, 'fire13Step', 'fStep', 'fire13Reset', 'fReset');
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
      console.warn('[fire13] WGSL errors; the dungeon particles stay off:', errs.map((m) => `${m.lineNum}:${m.linePos} ${m.message}`).join(' | '));
      await scope;
      return false;
    }
    const err = await scope;
    if (err) {
      console.warn('[fire13] validation error; the dungeon particles stay off:', err.message);
      return false;
    }
    try {
      const pipes = await pipesP;
      this.stepPipe = pipes.stepPipe;
      this.resetPipe = pipes.resetPipe;
    } catch (e) {
      console.warn('[fire13] compute pipeline error:', e);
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
        label: 'fire13Particles',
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
    const an = this.setup.anchors();
    const r = this.ring;
    for (let i = 0; i < count; i++) {
      const tick = first + i;
      const o = r.word(i);
      r.i32[o] = tick;
      r.f32[o + 1] = tick / 60;
      r.u32[o + 2] = ctx.seed >>> 0;
      const imps = ctx.impulsesAt(tick);
      const nImp = Math.min(imps.length, FIRE_IMPULSES);
      r.u32[o + 3] = nImp;
      const cam = ctx.camAt(tick);
      const sp = Math.hypot(cam.vel[0], cam.vel[1], cam.vel[2]);
      for (let k = 0; k < 3; k++) {
        r.f32[o + 4 + k] = cam.pos[k];
        r.f32[o + 8 + k] = cam.vel[k];
        r.f32[o + 20 + k] = an.d[k];
        r.f32[o + 24 + k] = an.m[k];
      }
      r.f32[o + 7] = Number.isFinite(sp) ? sp : 0;
      r.f32[o + 11] = 0;
      r.f32[o + 23] = 0;
      r.f32[o + 27] = 0;
      const sin = this.setup.stepIn(tick, ctx.sceneTick);
      for (let k = 0; k < 3; k++) r.f32[o + 12 + k] = Number.isFinite(sin.beats[k]) ? sin.beats[k] : NO_BEAT;
      r.f32[o + 15] = 0;
      for (let k = 0; k < 4; k++) r.f32[o + 16 + k] = sin.rate[k];
      for (let j = 0; j < nImp; j++) {
        const im = imps[j];
        const w = o + 28 + j * 8;
        r.f32[w] = im.pos[0];
        r.f32[w + 1] = im.pos[1];
        r.f32[w + 2] = im.pos[2];
        r.f32[w + 3] = im.radius;
        r.f32[w + 4] = im.strength;
        r.f32[w + 5] = im.kind;
        r.f32[w + 6] = 0;
        r.f32[w + 7] = 0;
      }
      this.stats.impulses += nImp;
    }
    r.flush(ctx.device, count);
    const groups = Math.ceil(this.setup.count / 64);
    const pass = ctx.encoder.beginComputePass({ label: 'fire13Particles' });
    if (reset) {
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
    this.anchorFn?.(an.d, an.m);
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
