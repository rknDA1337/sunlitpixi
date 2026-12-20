import { TextureSource } from 'pixi.js';
import { CAMERA_BUS, windowWeightAt } from '../../../director/cameraBus';
import { MEADOW_WIND_CONSTS, windGustAt } from '../../../fx/gpuSim/meadowGust';
import { GpuSimStepRing } from '../../../fx/gpuSim/stepRing';
import { createSimPipesAsync } from '../../../fx/gpuSim/simPipeAsync';
import { DOF_STATE } from '../../../look/post/dofFocus';
import { DOF13 } from '../../../look/post/dofLook';
import type { GpuSimFrameCtx, GpuSimPass, GpuTexFn } from '../../../fx/gpuSim/types';
import { sampleMeadowHeight } from '../../Heightfield';
import { triggerLifeFallback } from './lifeFlag';
import { LIFE_AGENTS, LIFE_BUTTERFLIES, LIFE_HERO_BUTTERFLIES, LIFE_PERCHES, buildLifeHabitats, type LifeHabitats } from './lifeHabitats';
import { LIFE_AGENT_BYTES, LIFE_DISP, LIFE_SIM_WGSL, LIFE_STEP_BYTES } from './lifeSimWgsl';

/**
 * sim-10 (camera-wake insects, Neon r5 plan step 1): the GpuSim pass `sim10-meadow-life` (phase 1 agents, scene clock,
 * warm-up 240 ticks). Frozen contract: docs/goalA/gpusim-contract.md.
 * - init(): synchronous creation inside a validation error scope (try/finally pop), then the async compile check.
 * - encode(): fills one step slot per tick (camera from ctx.camAt; a tick the camera ring does not hold, such as the
 *   warm-up after a seek, gets wake scale 0), uploads them before the compute pass opens, then reset (if asked) and steps.
 * - probe(): reads the agent buffer back (dev check: NaN, nearest distance to the camera, perched, excited, hero cone).
 */
const RING = 256;
const GROUPS = Math.ceil(LIFE_AGENTS / 64);

export interface LifeStats {
  status: 'new' | 'ready' | 'failed';
  encodes: number;
  steps: number;
  resets: number;
  wakeTicks: number;
  blindTicks: number;
  /** r6: ticks with the wake and the hero focus lane on (known camera, low over the meadow). */
  laneTicks: number;
  perches: number;
  flowerHits: number;
  lastError: string;
}

export interface LifeProbe {
  n: number;
  nan: number;
  minCamDist: number;
  perched: number;
  excited: number;
  inView: number;
  /** Agents within 8 m inside a 28 degree cone of the camera forward, and the nearest distance in that cone. */
  near8: number;
  nearView: number;
  heroW: number;
  heroConeHits: number;
  meanSpeed: number;
  maxSpeed: number;
  minAboveGround: number;
  /** The gust at the butterflies (CPU twin of mfGust at the last stepped tick): mean, share above 0.45 / 0.55. */
  gMean: number;
  gOver45: number;
  gOver55: number;
  /** Scene time of the last stepped tick. */
  ts: number;
  sample: number[][];
  /** r6 dev: the heroes (ids below LIFE_HERO_BUTTERFLIES): [depth along fwd, right, up, above ground, speed, timer]. */
  heroes: number[][];
}

export function lifeDisplay(label: string): TextureSource {
  return new TextureSource({
    width: LIFE_DISP.w,
    height: LIFE_DISP.h,
    resolution: 1,
    format: 'rgba16float',
    storage: true,
    scaleMode: 'nearest',
    addressMode: 'clamp-to-edge',
    autoGarbageCollect: false,
    label,
  } as ConstructorParameters<typeof TextureSource>[0]);
}

export class LifeSimPass implements GpuSimPass {
  readonly id = 'sim10-meadow-life';
  readonly zone = 'meadow' as const;
  readonly phase = 1 as const;
  readonly order = 10;
  readonly clock = 'scene' as const;
  readonly warmTicks = 240;
  readonly stats: LifeStats = { status: 'new', encodes: 0, steps: 0, resets: 0, wakeTicks: 0, blindTicks: 0, laneTicks: 0, perches: 0, flowerHits: 0, lastError: '' };
  /** Called once init()'s synchronous part has run (the render step shows its meshes then). */
  readyFn: (() => void) | null = null;
  /**
   * Called after each encode with the display origin, the scene time of the last stepped tick and its hero weight
   * (render uniforms; r6: the render fades butterflies inside the inner hero cone while the weight is up).
   */
  frameFn: ((ox: number, oy: number, oz: number, ts: number, heroW: number, nearCut: number) => void) | null = null;

  private device: GPUDevice | null = null;
  private gpuTex: GpuTexFn | null = null;
  private layout: GPUBindGroupLayout | null = null;
  private stepPipe: GPUComputePipeline | null = null;
  private resetPipe: GPUComputePipeline | null = null;
  private paramBuf: GPUBuffer | null = null;
  private homesBuf: GPUBuffer | null = null;
  private perchBuf: GPUBuffer | null = null;
  private agentBuf: GPUBuffer | null = null;
  private ring: GpuSimStepRing | null = null;
  private group: GPUBindGroup | null = null;
  private dispTex: GPUTexture[] = [];
  private habitats: LifeHabitats | null = null;
  private needReset = false;
  private retryIn = 0;
  private lastTs = 0;

  constructor(readonly disp: [TextureSource, TextureSource, TextureSource]) {}

  init(device: GPUDevice, gpuTex: GpuTexFn): Promise<boolean> {
    this.device = device;
    this.gpuTex = gpuTex;
    const C = GPUShaderStage.COMPUTE;
    device.pushErrorScope('validation');
    let module: GPUShaderModule;
    let pipeLayout: GPUPipelineLayout;
    let scope: Promise<GPUError | null>;
    try {
      module = device.createShaderModule({ label: 'sim10Life', code: LIFE_SIM_WGSL });
      this.ring = new GpuSimStepRing(device, RING, 256, 'sim10LifeStep', LIFE_STEP_BYTES);
      this.layout = device.createBindGroupLayout({
        label: 'sim10Life',
        entries: [
          { binding: 0, visibility: C, buffer: { type: 'uniform' } },
          { binding: 1, visibility: C, buffer: { type: 'uniform', hasDynamicOffset: true, minBindingSize: this.ring.bindSize } },
          { binding: 2, visibility: C, buffer: { type: 'read-only-storage' } },
          { binding: 3, visibility: C, buffer: { type: 'read-only-storage' } },
          { binding: 4, visibility: C, buffer: { type: 'storage' } },
          { binding: 5, visibility: C, storageTexture: { access: 'write-only', format: 'rgba16float', viewDimension: '2d' } },
          { binding: 6, visibility: C, storageTexture: { access: 'write-only', format: 'rgba16float', viewDimension: '2d' } },
          { binding: 7, visibility: C, storageTexture: { access: 'write-only', format: 'rgba16float', viewDimension: '2d' } },
        ],
      });
      pipeLayout = device.createPipelineLayout({ label: 'sim10Life', bindGroupLayouts: [this.layout] });
      const S = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST;
      this.paramBuf = device.createBuffer({ label: 'sim10LifeParams', size: 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
      this.homesBuf = device.createBuffer({ label: 'sim10LifeHomes', size: LIFE_AGENTS * 32, usage: S });
      this.perchBuf = device.createBuffer({ label: 'sim10LifePerches', size: LIFE_PERCHES * 16, usage: S });
      this.agentBuf = device.createBuffer({ label: 'sim10LifeAgents', size: LIFE_AGENTS * LIFE_AGENT_BYTES, usage: S | GPUBufferUsage.COPY_SRC });
      this.uploadHabitats();
      this.buildGroup();
    } finally {
      scope = device.popErrorScope().catch(() => null);
    }
    const pipesP = createSimPipesAsync(device, pipeLayout, module, 'sim10LifeStep', 'lfStep', 'sim10LifeReset', 'lfReset');
    return this.check(module, scope, pipesP);
  }

  private async check(
    module: GPUShaderModule,
    scope: Promise<GPUError | null>,
    pipesP: Promise<{ stepPipe: GPUComputePipeline; resetPipe: GPUComputePipeline }>,
  ): Promise<boolean> {
    const info = await module.getCompilationInfo();
    const errs = info.messages.filter((m) => m.type === 'error');
    if (errs.length > 0) {
      this.stats.lastError = errs.map((m) => `${m.lineNum}:${m.linePos} ${m.message}`).join(' | ');
      console.warn('[sim10Life] WGSL errors; the insect pass stays off:', this.stats.lastError);
      await scope;
      return false;
    }
    const err = await scope;
    if (err) {
      this.stats.lastError = err.message;
      console.warn('[sim10Life] validation error; the insect pass stays off:', err.message);
      return false;
    }
    try {
      const pipes = await pipesP;
      this.stepPipe = pipes.stepPipe;
      this.resetPipe = pipes.resetPipe;
    } catch (e) {
      this.stats.lastError = String(e);
      console.warn('[sim10Life] compute pipeline error:', e);
      return false;
    }
    this.stats.status = 'ready';
    this.readyFn?.();
    return true;
  }

  /** Homes and perches from the placed flowers; with no flowers yet, retried from encode() every 120 frames. */
  private uploadHabitats(): void {
    const d = this.device!;
    const h = buildLifeHabitats();
    this.habitats = h;
    d.queue.writeBuffer(this.homesBuf!, 0, h.homes);
    d.queue.writeBuffer(this.perchBuf!, 0, h.perches);
    d.queue.writeBuffer(this.paramBuf!, 0, new Float32Array([MEADOW_WIND_CONSTS.dirX, MEADOW_WIND_CONSTS.dirZ, h.perchCount, 0]));
    this.stats.perches = h.perchCount;
    this.stats.flowerHits = h.flowerHits;
    this.retryIn = h.perchCount > 0 ? 0 : 120;
  }

  private buildGroup(): void {
    const d = this.device!;
    this.dispTex = this.disp.map((s) => this.gpuTex!(s));
    this.group = d.createBindGroup({
      label: 'sim10Life',
      layout: this.layout!,
      entries: [
        { binding: 0, resource: { buffer: this.paramBuf! } },
        { binding: 1, resource: { buffer: this.ring!.buffer, offset: 0, size: this.ring!.bindSize } },
        { binding: 2, resource: { buffer: this.homesBuf! } },
        { binding: 3, resource: { buffer: this.perchBuf! } },
        { binding: 4, resource: { buffer: this.agentBuf! } },
        { binding: 5, resource: this.dispTex[0].createView() },
        { binding: 6, resource: this.dispTex[1].createView() },
        { binding: 7, resource: this.dispTex[2].createView() },
      ],
    });
  }

  /** Hero / readability window weight at scene tick k (trailer only). */
  private heroAt(ctx: GpuSimFrameCtx, k: number): number {
    const cam = ctx.cam;
    if (!cam.trailer || cam.heroWindows.length === 0) return 0;
    const t = cam.t + (k - ctx.sceneTick) / 60;
    let w = 0;
    for (const win of cam.heroWindows) w = Math.max(w, windowWeightAt(win, t));
    return w;
  }

  reset(): void {}

  /** Set by the render step: hides its meshes (the bound display textures stay alive). */
  hideFn: (() => void) | null = null;

  onDisabled(): void {
    this.stats.status = 'failed';
    this.hideFn?.();
    triggerLifeFallback();
  }

  encode(ctx: GpuSimFrameCtx): boolean {
    if (!this.stepPipe || !this.resetPipe) return false;
    const { first, reset } = ctx.ticks;
    const count = Math.min(ctx.ticks.count, RING);
    if (count <= 0) return false;
    if (this.retryIn > 0 && --this.retryIn === 0) {
      this.uploadHabitats();
      if (this.habitats!.perchCount > 0) this.needReset = true;
    }
    if (this.disp.some((s, i) => this.gpuTex!(s) !== this.dispTex[i])) this.buildGroup();

    // the step slots go up before the pass opens (a throw leaves no open pass on the shared encoder)
    const ring = this.ring!;
    const ox = Math.floor(ctx.lodEye[0]);
    const oy = Math.floor(ctx.lodEye[1]);
    const oz = Math.floor(ctx.lodEye[2]);
    // r6 focus lane: the depth-of-field focus distance (6 m without a playing lens) and the vertical half-angle, read
    // once per encode (DOF_STATE snaps on a seek; blind ticks run without the lane anyway)
    const lens = DOF_STATE.playing && DOF_STATE.amount > 0.02;
    const zf = lens ? DOF_STATE.zf : 6.0;
    // r6c (Neon): the lane chases DOF_STATE.target, which leads the diopter spring on a fast rack (ff 23.5: zf stays
    // under 7 m until the last 0.2 s); the lane gate and the near cut stay on the smooth zf. r6e (Neon r6d): only on
    // outward racks (target > zf); an inward rack (ff 21.2) follows zf, which reels them in
    const simZf = lens && Number.isFinite(DOF_STATE.target) && DOF_STATE.target > zf ? DOF_STATE.target : zf;
    // r6b (Neon): the render fades butterflies nearer than about half the focus distance (near-field DoF blobs after a
    // rack); r6c 0.54
    const nearCut = lens ? Math.max(1.05, Math.min(zf, 16) * 0.54) : 1.05;
    const tanHalf = Math.tan(((CAMERA_BUS.fovDeg || 60) * Math.PI) / 360);
    let lastHeroW = 0;
    for (let i = 0; i < count; i++) {
      const k = first + i;
      const o = ring.word(i);
      const c = ctx.camAt(k);
      // the bus fallback (no ring sample for k) shares the bus arrays: no wake and no focus lane for that tick
      const known = c.pos !== ctx.cam.pos;
      if (known) this.stats.wakeTicks++;
      else this.stats.blindTicks++;
      // r6: the wake and the lane only for a camera low over the meadow (not the high opening, not through the portal);
      // r6b (Neon): up to 17 m (wakes on the grove dive), and no lane on distant vistas (focus past 26 m)
      const alt = c.pos[1] - sampleMeadowHeight(c.pos[0], c.pos[2]);
      const live = known && !ctx.throughPortal && c.pos[1] > -15 && alt < 17;
      // sim2-b dof13 (Neon rank 1): no focus lane (the near cut above stays)
      const lane = !DOF13.on && live && (!lens || zf <= 26);
      const hw = this.heroAt(ctx, k);
      lastHeroW = hw;
      ring.i32[o] = k;
      ring.f32[o + 1] = k / 60;
      ring.u32[o + 2] = ctx.seed >>> 0;
      ring.u32[o + 3] = 0;
      ring.f32.set([c.pos[0], c.pos[1], c.pos[2], live ? 1 : 0], o + 4);
      ring.f32.set([c.vel[0], c.vel[1], c.vel[2], Math.hypot(c.vel[0], c.vel[1], c.vel[2])], o + 8);
      ring.f32.set([c.fwd[0], c.fwd[1], c.fwd[2], hw], o + 12);
      ring.f32.set([ox, oy, oz, 0], o + 16);
      // r6f: the camera's yaw rate (rad/s, about world up) in focus.w, so the lane follows a pan (ff 22.5: a 50 deg/s
      // pan swept world-placed heroes off the right edge). Taken over 6 ticks (0.1 s): a stepped capture moves the camera
      // once per 3 ticks, so a per-tick rate came in clipped 3x spikes and the strip ran another gain than real time.
      // 0 without two known ring ticks, and on a cut (more than 20 deg in 0.1 s)
      const p0 = ctx.camAt(k - 6);
      let yawRate = 0;
      if (known && p0 !== c && p0.pos !== ctx.cam.pos) {
        let dy = Math.atan2(c.fwd[0], c.fwd[2]) - Math.atan2(p0.fwd[0], p0.fwd[2]);
        dy = Math.atan2(Math.sin(dy), Math.cos(dy));
        yawRate = Math.abs(dy) < 0.35 ? dy * 10 : 0;
      }
      ring.f32.set([simZf, lane ? 1 : 0, tanHalf, yawRate], o + 20);
      if (lane) this.stats.laneTicks++;
    }
    ring.flush(ctx.device, count);

    const pass = ctx.encoder.beginComputePass({ label: 'sim10Life' });
    if (reset || this.needReset) {
      pass.setPipeline(this.resetPipe!);
      pass.setBindGroup(0, this.group!, [ring.offset(0)]);
      pass.dispatchWorkgroups(GROUPS);
      this.needReset = false;
      this.stats.resets++;
    }
    pass.setPipeline(this.stepPipe!);
    for (let i = 0; i < count; i++) {
      pass.setBindGroup(0, this.group!, [ring.offset(i)]);
      pass.dispatchWorkgroups(GROUPS);
    }
    pass.end();
    this.lastTs = (first + count - 1) / 60;
    this.stats.encodes++;
    this.stats.steps += count;
    this.frameFn?.(ox, oy, oz, this.lastTs, lastHeroW, nearCut);
    return true;
  }

  /** Dev check: reads the agent buffer back (own submit, outside the scheduler). Butterflies only in step 1. */
  async probe(): Promise<LifeProbe | null> {
    const d = this.device;
    if (!d || !this.agentBuf) return null;
    const size = LIFE_AGENTS * LIFE_AGENT_BYTES;
    const rb = d.createBuffer({ label: 'sim10LifeProbe', size, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
    const enc = d.createCommandEncoder({ label: 'sim10LifeProbe' });
    enc.copyBufferToBuffer(this.agentBuf, 0, rb, 0, size);
    d.queue.submit([enc.finish()]);
    await rb.mapAsync(GPUMapMode.READ);
    const f = new Float32Array(rb.getMappedRange().slice(0));
    rb.unmap();
    rb.destroy();
    const cp = CAMERA_BUS.pos;
    const fw = CAMERA_BUS.fwd;
    const heroW = Math.max(CAMERA_BUS.hero, CAMERA_BUS.read);
    const ts = this.lastTs;
    const r: LifeProbe = { n: LIFE_BUTTERFLIES, nan: 0, minCamDist: Infinity, perched: 0, excited: 0, inView: 0, near8: 0, nearView: Infinity, heroW, heroConeHits: 0, meanSpeed: 0, maxSpeed: 0, minAboveGround: Infinity, gMean: 0, gOver45: 0, gOver55: 0, ts, sample: [], heroes: [] };
    const rl = Math.hypot(fw[2], fw[0]) || 1;
    const right = [-fw[2] / rl, 0, fw[0] / rl];
    const up = [right[1] * fw[2] - right[2] * fw[1], right[2] * fw[0] - right[0] * fw[2], right[0] * fw[1] - right[1] * fw[0]];
    for (let i = 0; i < LIFE_BUTTERFLIES; i++) {
      const o = i * 16;
      const px = f[o], py = f[o + 1], pz = f[o + 2];
      const sp = Math.hypot(f[o + 4], f[o + 5], f[o + 6]);
      if (![px, py, pz, sp].every(Number.isFinite)) {
        r.nan++;
        continue;
      }
      const rx = px - cp[0], ry = py - cp[1], rz = pz - cp[2];
      const dist = Math.hypot(rx, ry, rz);
      r.minCamDist = Math.min(r.minCamDist, dist);
      if (f[o + 3] > 0.5) r.perched++;
      if (f[o + 7] > 0.2) r.excited++;
      const sF = rx * fw[0] + ry * fw[1] + rz * fw[2];
      if (dist < 25 && sF > dist * Math.cos((35 * Math.PI) / 180)) r.inView++;
      if (sF > dist * Math.cos((28 * Math.PI) / 180)) {
        r.nearView = Math.min(r.nearView, dist);
        if (dist < 8) r.near8++;
      }
      if (heroW > 0.5 && sF > 0.5 && sF < 22) {
        const lat = Math.hypot(rx - fw[0] * sF, ry - fw[1] * sF, rz - fw[2] * sF);
        if (lat < sF * 0.2126) r.heroConeHits++;
      }
      r.minAboveGround = Math.min(r.minAboveGround, py - sampleMeadowHeight(px, pz));
      const g = windGustAt(px, pz, ts);
      r.gMean += g / LIFE_BUTTERFLIES;
      if (g > 0.45) r.gOver45 += 1 / LIFE_BUTTERFLIES;
      if (g > 0.55) r.gOver55 += 1 / LIFE_BUTTERFLIES;
      r.meanSpeed += sp / LIFE_BUTTERFLIES;
      r.maxSpeed = Math.max(r.maxSpeed, sp);
      if (i < 4) r.sample.push([px, py, pz, f[o + 3], sp]);
      if (i < LIFE_HERO_BUTTERFLIES) {
        const q = (v: number): number => Math.round(v * 100) / 100;
        const rr = rx * right[0] + ry * right[1] + rz * right[2];
        const ru = rx * up[0] + ry * up[1] + rz * up[2];
        r.heroes.push([q(sF), q(rr), q(ru), q(py - sampleMeadowHeight(px, pz)), q(sp), q(f[o + 11])]);
      }
    }
    return r;
  }

  dispose(): void {
    this.paramBuf?.destroy();
    this.homesBuf?.destroy();
    this.perchBuf?.destroy();
    this.agentBuf?.destroy();
    this.ring?.destroy();
  }
}
