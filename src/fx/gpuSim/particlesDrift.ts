import type { TextureSource } from 'pixi.js';
import { CAMERA_BUS } from '../../director/cameraBus';
import { GpuSimStepRing } from './stepRing';
import { createSimPipesAsync } from './simPipeAsync';
import type { GpuSimFrameCtx, GpuSimPass, GpuTexFn, MeadowFieldRef } from './types';
import {
  DRIFT_CLOCKS,
  DRIFT_IMPULSES,
  DRIFT_PARAM_FLOATS,
  DRIFT_PATCHES,
  DRIFT_SIM,
  DRIFT_SIM_WGSL,
  DRIFT_STEP_BIND,
  DRIFT_SURF_RES,
  DRIFT_TREES,
  DRIFT_W,
} from './particlesDriftWgsl';

/**
 * drift-10 (WP-2D.1): the GPU drift particle pass on sim-10's scheduler (frozen contract v1: phase 2, zone meadow,
 * scene clock, warm-up 290 ticks). Owner: drift-10. My own compute pipeline on the renderer's device; the builder
 * (src/world/meadow/drift/gpuDrift.ts) owns the display textures and the draw.
 * - init(): synchronous creation inside a validation error scope (popped in finally), then the async check.
 * - encode(): params + one step slot per tick (written before the compute pass opens; camera + that tick's impulses),
 *   reset kernel on ticks.reset, then ticks.count steps ping-ponging the state; every step writes the display textures.
 */

export interface DriftSetup {
  /** Active particles (ids [0, count)); the grid is DRIFT_W x count / DRIFT_W. */
  count: number;
  /** Id bounds (driftBounds): n0 pollen end, nF flurry start, n1 leaves end, n2 petals end. */
  bounds: [number, number, number, number];
  /** 0 off, 1 debug grid. */
  dbg: number;
  /** Fluff on (step 2). */
  fluff: boolean;
  /** The camera's slipstream on (step 2). */
  wake: boolean;
  /** Neon r4: pollen counts as in a canopy shaft within this x the tree scale of an oak (m; fades in over the last
   *  21 %); written per step as camVel.w. */
  crownR: number;
  /** Field bounds (shared by the surface map). */
  fieldBounds: Float32Array;
  /** Built at init (needs the world): surface map (rgba32float texels), trees, patches and clocks (vec4 each). */
  prepare(): DriftWorld;
}

export interface DriftWorld {
  surf: Float32Array<ArrayBuffer>;
  trees: Float32Array;
  nTrees: number;
  patches: Float32Array;
  nPatches: number;
  clocks: Float32Array;
  nClocks: number;
}

export interface DriftStats {
  encodes: number;
  steps: number;
  resets: number;
  tPrepareMs: number;
  tCreateMs: number;
  lastTick: number;
  camMiss: number;
  /** Dandelion clocks baked for the fluff births, and impulses read since load (step 2). */
  clocks: number;
  impulses: number;
}

const SLOTS = DRIFT_SIM.warmTicks + 4;

export class DriftParticlesPass implements GpuSimPass {
  readonly id = 'drift10-particles';
  readonly zone = 'meadow';
  readonly phase = 2;
  readonly order = 10;
  readonly clock = 'scene';
  readonly warmTicks = DRIFT_SIM.warmTicks;

  device: GPUDevice | null = null;
  created = false;
  readonly stats: DriftStats = { encodes: 0, steps: 0, resets: 0, tPrepareMs: -1, tCreateMs: -1, lastTick: 0, camMiss: 0, clocks: 0, impulses: 0 };
  /** The builder's hooks: zone/preset gate, failure, readiness, the display anchor of the frame. */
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
  private surfTex: GPUTexture | null = null;
  private dummyField: GPUTexture | null = null;
  private dummySampler: GPUSampler | null = null;
  private groups: GPUBindGroup[] = [];
  private dispTex: GPUTexture[] = [];
  private fieldView: GPUTextureView | null = null;
  private fieldVersion = -1;
  private cur = 0;
  private readonly params = new Float32Array(DRIFT_PARAM_FLOATS);
  private lastFieldMode = 0;
  private readonly anchor: [number, number, number] = [0, 0, 0];

  constructor(
    private readonly disp: [TextureSource, TextureSource],
    private readonly setup: DriftSetup,
  ) {
    this.h = Math.ceil(setup.count / DRIFT_W);
  }

  init(device: GPUDevice, gpuTex: GpuTexFn): Promise<boolean> {
    this.device = device;
    this.gpuTex = gpuTex;
    const t0 = performance.now();
    const data = this.setup.prepare();
    const t1 = performance.now();
    this.stats.tPrepareMs = t1 - t0;
    const C = GPUShaderStage.COMPUTE;
    device.pushErrorScope('validation');
    let module: GPUShaderModule;
    let pipeLayout: GPUPipelineLayout;
    let scope: Promise<GPUError | null>;
    try {
      module = device.createShaderModule({ label: 'drift10Particles', code: DRIFT_SIM_WGSL });
      this.layout = device.createBindGroupLayout({
        label: 'drift10Particles',
        entries: [
          { binding: 0, visibility: C, buffer: { type: 'uniform' } },
          { binding: 1, visibility: C, buffer: { type: 'uniform', hasDynamicOffset: true, minBindingSize: DRIFT_STEP_BIND } },
          { binding: 2, visibility: C, texture: { sampleType: 'unfilterable-float', viewDimension: '2d' } },
          { binding: 3, visibility: C, texture: { sampleType: 'unfilterable-float', viewDimension: '2d' } },
          { binding: 4, visibility: C, storageTexture: { access: 'write-only', format: 'rgba32float', viewDimension: '2d' } },
          { binding: 5, visibility: C, storageTexture: { access: 'write-only', format: 'rgba32float', viewDimension: '2d' } },
          { binding: 6, visibility: C, storageTexture: { access: 'write-only', format: 'rgba16float', viewDimension: '2d' } },
          { binding: 7, visibility: C, storageTexture: { access: 'write-only', format: 'rgba16float', viewDimension: '2d' } },
          { binding: 8, visibility: C, texture: { sampleType: 'unfilterable-float', viewDimension: '2d' } },
          { binding: 9, visibility: C, texture: { sampleType: 'float', viewDimension: '2d' } },
          { binding: 10, visibility: C, sampler: { type: 'filtering' } },
        ],
      });
      pipeLayout = device.createPipelineLayout({ label: 'drift10Particles', bindGroupLayouts: [this.layout] });
      this.paramBuf = device.createBuffer({ label: 'drift10Params', size: this.params.byteLength, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
      this.ring = new GpuSimStepRing(device, SLOTS, 256, 'drift10Step', DRIFT_STEP_BIND);
      for (let i = 0; i < 4; i++) {
        this.state.push(
          device.createTexture({
            label: `drift10State${i}`,
            size: [DRIFT_W, this.h],
            format: 'rgba32float',
            usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING,
          }),
        );
      }
      this.surfTex = device.createTexture({
        label: 'drift10Surface',
        size: [DRIFT_SURF_RES, DRIFT_SURF_RES],
        format: 'rgba32float',
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
      });
      device.queue.writeTexture({ texture: this.surfTex }, data.surf, { bytesPerRow: DRIFT_SURF_RES * 16 }, [DRIFT_SURF_RES, DRIFT_SURF_RES]);
      this.dummyField = device.createTexture({ label: 'drift10NoField', size: [1, 1], format: 'rgba16float', usage: GPUTextureUsage.TEXTURE_BINDING });
      this.dummySampler = device.createSampler({ label: 'drift10NoField', magFilter: 'linear', minFilter: 'linear' });
      // static params: class bounds, counts, field bounds, trees, patches (mode.x is rewritten per encode)
      const p = this.params;
      const [n0, nF, n1, n2] = this.setup.bounds;
      p.set([n0, n1, n2, this.setup.count], 0);
      p.set([0, this.setup.dbg, Math.min(data.nTrees, DRIFT_TREES), Math.min(data.nPatches, DRIFT_PATCHES)], 4);
      p.set(this.setup.fieldBounds, 8);
      const nClocks = Math.min(data.nClocks, DRIFT_CLOCKS);
      p.set([this.setup.fluff ? 1 : 0, nF, nClocks, this.setup.wake ? 1 : 0], 12);
      p.set(data.trees.subarray(0, DRIFT_TREES * 4), 16);
      p.set(data.patches.subarray(0, DRIFT_PATCHES * 4), 16 + DRIFT_TREES * 4);
      p.set(data.clocks.subarray(0, DRIFT_CLOCKS * 4), 16 + (DRIFT_TREES + DRIFT_PATCHES) * 4);
      device.queue.writeBuffer(this.paramBuf, 0, this.params);
      this.stats.clocks = nClocks;
      this.buildGroups(null);
    } finally {
      scope = device.popErrorScope().catch(() => null);
    }
    const pipesP = createSimPipesAsync(device, pipeLayout, module, 'drift10Step', 'dStep', 'drift10Reset', 'dReset');
    return this.check(module, scope, pipesP, t1);
  }

  private async check(
    module: GPUShaderModule,
    scope: Promise<GPUError | null>,
    pipesP: Promise<{ stepPipe: GPUComputePipeline; resetPipe: GPUComputePipeline }>,
    t1: number,
  ): Promise<boolean> {
    const info = await module.getCompilationInfo();
    const errs = info.messages.filter((m) => m.type === 'error');
    if (errs.length > 0) {
      console.warn('[drift10] WGSL errors; the GPU drift stays off:', errs.map((m) => `${m.lineNum}:${m.linePos} ${m.message}`).join(' | '));
      await scope;
      return false;
    }
    const err = await scope;
    if (err) {
      console.warn('[drift10] validation error; the GPU drift stays off:', err.message);
      return false;
    }
    try {
      const pipes = await pipesP;
      this.stepPipe = pipes.stepPipe;
      this.resetPipe = pipes.resetPipe;
    } catch (e) {
      console.warn('[drift10] compute pipeline error:', e);
      return false;
    }
    this.created = true;
    this.stats.tCreateMs = performance.now() - t1;
    this.readyFn?.();
    return true;
  }

  /** [0] reads state pair A (0, 1) and writes pair B (2, 3); [1] the reverse. Both write the display. */
  private buildGroups(field: MeadowFieldRef | null): void {
    const device = this.device!;
    this.dispTex = [this.gpuTex!(this.disp[0]), this.gpuTex!(this.disp[1])];
    this.fieldView = field?.view ?? null;
    this.fieldVersion = field?.version ?? -1;
    const s = this.state.map((t) => t.createView());
    const d = this.dispTex.map((t) => t.createView());
    const surf = this.surfTex!.createView();
    const fView = field?.view ?? this.dummyField!.createView();
    const fSamp = field?.sampler ?? this.dummySampler!;
    const group = (i0: number, i1: number, o0: number, o1: number): GPUBindGroup =>
      device.createBindGroup({
        label: 'drift10Particles',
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
          { binding: 8, resource: surf },
          { binding: 9, resource: fView },
          { binding: 10, resource: fSamp },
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
    const field = ctx.meadowField;
    if (
      this.gpuTex!(this.disp[0]) !== this.dispTex[0] ||
      this.gpuTex!(this.disp[1]) !== this.dispTex[1] ||
      (field?.view ?? null) !== this.fieldView ||
      (field?.version ?? -1) !== this.fieldVersion
    ) {
      this.buildGroups(field);
    }
    // the display anchor of this frame: the camera now (half floats keep ~mm steps near the lens)
    const bus = CAMERA_BUS;
    this.anchor[0] = bus.pos[0];
    this.anchor[1] = bus.pos[1];
    this.anchor[2] = bus.pos[2];
    // params (the field's disturbance only when the field is on and this is not a warm-up: Neon r1 A5)
    const fieldMode = field !== null && !reset ? 1 : 0;
    if (fieldMode !== this.lastFieldMode) {
      this.lastFieldMode = fieldMode;
      this.params[4] = fieldMode;
      ctx.device.queue.writeBuffer(this.paramBuf!, 16, this.params, 4, 1);
    }
    const r = this.ring;
    const lastTick = ctx.sceneTick;
    for (let i = 0; i < count; i++) {
      const tick = first + i;
      const o = r.word(i);
      r.i32[o] = tick;
      r.f32[o + 1] = tick / 60;
      r.u32[o + 2] = ctx.seed >>> 0;
      // step 2: the impulses stamped on this tick (the count on every slot, 0 included: the ring keeps old data)
      const imps = ctx.impulsesAt(tick);
      const nImp = Math.min(imps.length, DRIFT_IMPULSES);
      r.u32[o + 3] = nImp;
      for (let j = 0; j < nImp; j++) {
        const im = imps[j];
        const w = o + 20 + j * 8;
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
      const cam = ctx.camAt(tick);
      // a ring miss (before the ring starts after a seek near t = 0) returns the bus now: back-extrapolate (Neon r1 A1)
      let back = 0;
      if (cam.pos === (bus.pos as unknown) && tick < lastTick) {
        back = Math.min((lastTick - tick) / 60, 1);
        this.stats.camMiss++;
      }
      for (let k = 0; k < 3; k++) {
        r.f32[o + 4 + k] = cam.pos[k] - cam.vel[k] * back;
        r.f32[o + 8 + k] = cam.vel[k];
        r.f32[o + 12 + k] = cam.fwd[k];
        r.f32[o + 16 + k] = this.anchor[k];
      }
      r.f32[o + 7] = 0;
      // camVel.w: the under-crown shaft reach (Neon r4; debug `gpuDriftCrownR`)
      r.f32[o + 11] = this.setup.crownR;
      // camFwd.w (Neon r3): the signed yaw rate (rad/s, +-3) from the last tick's heading; the wake whips the air
      // into the turn. 0 on a ring miss or a vertical view
      const prev = ctx.camAt(tick - 1);
      const lp = Math.hypot(prev.fwd[0], prev.fwd[2]);
      const lc = Math.hypot(cam.fwd[0], cam.fwd[2]);
      let yaw = 0;
      const miss = prev.pos === (bus.pos as unknown) || cam.pos === (bus.pos as unknown);
      if (lp > 1e-3 && lc > 1e-3 && prev !== cam && !miss) {
        const cr = (prev.fwd[0] * cam.fwd[2] - prev.fwd[2] * cam.fwd[0]) / (lp * lc);
        yaw = Math.max(-3, Math.min(3, cr * 60));
      }
      r.f32[o + 15] = yaw;
      r.f32[o + 19] = 0;
    }
    r.flush(ctx.device, count);
    const groups = Math.ceil(this.setup.count / 64);
    const pass = ctx.encoder.beginComputePass({ label: 'drift10Particles' });
    if (reset) {
      // every particle dead (written into pair A), then the warm-up steps (seek = step after 290 ticks)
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
    this.surfTex?.destroy();
    this.dummyField?.destroy();
    this.paramBuf?.destroy();
    this.ring?.destroy();
    this.state = [];
    this.groups = [];
  }
}
