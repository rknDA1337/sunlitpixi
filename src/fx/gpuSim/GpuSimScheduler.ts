import type { TextureSource } from 'pixi.js';
import { CAMERA_BUS, type BusV3 } from '../../director/cameraBus';
import { isBootPrecompiling } from '../../engine/bootCompile';
import { getLookTime, registerLookTicker } from '../../look/lookClock';
import { SLICE } from '../../look/pbr/sliceFlag';
import { groundCoverLodEye } from '../../world/meadow/foliage/MeadowGroundCover';
import { WIND, onWindTick } from '../../world/meadow/wind';
import { tickOf, type GpuSimCamSample, type GpuSimFrameCtx, type GpuSimImpulse, type GpuSimPass, type GpuSimTicks, type MeadowFieldRef } from './types';

/**
 * sim-10 (WP-2A): the one GpuSim scheduler (frozen contract v1: docs/goalA/gpusim-contract.md, sections 2-8).
 * - Attaches itself on the first register(): waits for `__sunlit.engine`, adds ONE `renderer.runners.prerender` hook.
 * - Per render: zone gates, per-pass ticks on its clock (fixed 1/60 s grid, catch-up, reset + warm-up), one shared
 *   encoder, ONE submit. Renders with no clock change record nothing.
 * - Clock observers (onWindTick, registerLookTicker) and the seed mode arm resets that a render-time comparison misses.
 * - Kill switches: `?gpuSim=0`, `?slice=0`, a non-WebGPU renderer (no hook; register() returns false).
 * - Console: `__sunlitGpuSim` (stats, timing).
 */

type V3 = { x: number; y: number; z: number };
type Node = { visible: boolean; parent: unknown } | null;
type RendererLike = {
  name?: string;
  gpu?: { device: GPUDevice };
  texture?: { getGpuSource(src: TextureSource): GPUTexture };
  runners?: Record<string, { add(o: object): void; remove(o: object): void }>;
};
type EngineLike = {
  app: { renderer: RendererLike };
  overworldRoot: Node;
  telemetry: { zone: string };
  isFrozen: boolean;
  view3d: { camera: { position: V3 } };
};
type PortalDebug = { feedOn?: () => boolean; feeds?: () => { entry: boolean } };

const flag = (name: string): string | null => (typeof location !== 'undefined' ? new URLSearchParams(location.search).get(name) : null);

interface Entry {
  pass: GpuSimPass;
  status: 'new' | 'compiling' | 'ready' | 'failed';
  lastTick: number | null;
  forceReset: boolean;
  seed: number;
  ready: Promise<void>;
  settle: () => void;
  stats: { encodes: number; steps: number; resets: number; gated: number; throttled: number; idle: number; failures: number; lastError: string };
}

const MAX_IMPULSES_PER_TICK = 8;
const IMPULSE_KEEP_TICKS = 600;
const CAM_RING = 300;
const RESUME_WARM_CAP = 96;
const MAX_WARM_PER_FRAME = 48;

interface CamSlot extends GpuSimCamSample {
  tick: number;
}

class GpuSimSchedulerImpl {
  private readonly killed: boolean;
  private readonly validate: boolean;
  private engine: EngineLike | null = null;
  private renderer: RendererLike | null = null;
  private device: GPUDevice | null = null;
  private attached = false;
  private attachTries = 0;
  /** One retry timer at a time (register() also calls attach() while the engine is not up yet). */
  private attachPending = false;
  private entries: Entry[] = [];
  private isolate = false;
  private field: MeadowFieldRef | null = null;
  private readonly impulses = new Map<number, GpuSimImpulse[]>();
  private lastSteppedSceneTick = Number.NEGATIVE_INFINITY;
  private lastObsSceneTick: number | null = null;
  private lastObsLookTime: number | null = null;
  private lastSeedMode: boolean | null = null;
  private readonly camRing: CamSlot[] = Array.from({ length: CAM_RING }, () => ({ tick: Number.NaN, pos: [0, 0, 0], vel: [0, 0, 0], fwd: [0, 0, -1] }));
  private readonly counters = { frames: 0, submits: 0, submitErrors: 0, isolations: 0, sceneResets: 0, lookResets: 0, modeResets: 0, lastSubmitError: '' };
  private readonly hook = { prerender: (): void => this.frame() };
  private readonly gpuTexFn = (src: TextureSource): GPUTexture => this.renderer!.texture!.getGpuSource(src);

  constructor() {
    this.killed = flag('gpuSim') === '0' || !SLICE.on;
    this.validate = flag('gpuSimValidate') === '1';
  }

  /** False when killed, or once attach() found no usable WebGPU renderer (device, prerender runner, textures). */
  isEnabled(): boolean {
    return !this.killed && (!this.attached || this.device !== null);
  }

  register(pass: GpuSimPass): boolean {
    if (this.killed) return false;
    if (this.attached && !this.device) return false; // attach() already found no WebGPU: nothing would ever step it
    if (this.entries.some((e) => e.pass.id === pass.id)) throw new Error(`[gpuSim] duplicate pass id ${pass.id}`);
    let settle: () => void = () => {};
    const ready = new Promise<void>((res) => {
      settle = res;
      setTimeout(res, 20000);
    });
    const entry: Entry = {
      pass,
      status: 'new',
      lastTick: null,
      forceReset: false,
      seed: 0,
      ready,
      settle,
      stats: { encodes: 0, steps: 0, resets: 0, gated: 0, throttled: 0, idle: 0, failures: 0, lastError: '' },
    };
    this.entries.push(entry);
    this.entries.sort((a, b) => a.pass.phase - b.pass.phase || (a.pass.order ?? 0) - (b.pass.order ?? 0) || (a.pass.id < b.pass.id ? -1 : a.pass.id > b.pass.id ? 1 : 0));
    // synchronous: the capture tools await __waterTexReady before they seek (historical name)
    const g = globalThis as { __waterTexReady?: Promise<void> };
    g.__waterTexReady = Promise.all([g.__waterTexReady, ready]).then(() => undefined);
    if (this.device) this.initEntry(entry);
    else this.attach();
    return true;
  }

  unregister(id: string): void {
    const i = this.entries.findIndex((e) => e.pass.id === id);
    if (i < 0) return;
    const [e] = this.entries.splice(i, 1);
    e.settle();
  }

  /** Stamped on the next scene tick no pass has stepped yet (fixedUpdate and DOM events run before updateWind). */
  pushImpulse(imp: GpuSimImpulse): void {
    if (this.killed) return;
    const t = Math.max(tickOf(WIND.time), this.lastSteppedSceneTick + 1);
    const list = this.impulses.get(t) ?? [];
    if (list.length >= MAX_IMPULSES_PER_TICK) return;
    list.push(imp);
    this.impulses.set(t, list);
    for (const k of this.impulses.keys()) if (k < t - IMPULSE_KEEP_TICKS) this.impulses.delete(k);
  }

  get ready(): Promise<void> {
    return Promise.all(this.entries.map((e) => e.ready)).then(() => undefined);
  }

  /** Attaches immediately once the engine is available instead of waiting for the retry timer. */
  kickAttach(): void {
    this.attach();
  }

  /** Resolves when all currently registered passes have finished async pipeline creation or failed. */
  whenReady(timeoutMs = 5000): Promise<void> {
    if (this.killed || this.entries.every((e) => e.status === 'ready' || e.status === 'failed')) {
      return Promise.resolve();
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    return Promise.race([
      this.ready.then(() => {
        if (timer !== undefined) clearTimeout(timer);
      }),
      new Promise<void>((r) => {
        timer = setTimeout(r, timeoutMs);
      }),
    ]);
  }

  /** Resolves when all registered passes for `zone` (and optionally `'both'`) have finished initializing or failed. */
  whenZoneReady(zone: 'meadow' | 'dungeon', timeoutMs = 5000, includeBoth = true): Promise<void> {
    const matching = this.entries.filter((e) => e.pass.zone === zone || (includeBoth && e.pass.zone === 'both'));
    if (this.killed || matching.every((e) => e.status === 'ready' || e.status === 'failed')) {
      return Promise.resolve();
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    return Promise.race([
      Promise.all(matching.map((e) => e.ready)).then(() => {
        if (timer !== undefined) clearTimeout(timer);
      }),
      new Promise<void>((r) => {
        timer = setTimeout(r, timeoutMs);
      }),
    ]);
  }

  /** MeadowFieldSim publishes its display (or null) here, in phase 0; phase 1 and 2 read it as ctx.meadowField. */
  publishMeadowField(ref: MeadowFieldRef | null): void {
    this.field = ref;
  }

  private attach(): void {
    if (this.attached || this.killed) return;
    const eng = (globalThis as { __sunlit?: { engine?: EngineLike } }).__sunlit?.engine;
    const r = eng?.app?.renderer;
    if (!eng || !r) {
      // 11:5x (lead): after 30 s (600 x 50 ms) settle the ready promises, so captures do not wait, but keep trying
      // every 250 ms: a sync pipeline compile can hold the engine back 60-80 s, and the passes were dropped before
      if (this.attachPending) return;
      this.attachPending = true;
      if (++this.attachTries === 600) for (const e of this.entries) e.settle();
      setTimeout(
        () => {
          this.attachPending = false;
          this.attach();
        },
        this.attachTries < 600 ? 50 : 250,
      );
      return;
    }
    if (this.attachTries >= 600) console.info(`[gpuSim] late attach after ${this.attachTries} tries`);
    this.attached = true;
    this.engine = eng;
    this.renderer = r;
    if (r.name !== 'webgpu' || !r.gpu?.device || !r.runners?.prerender || !r.texture) {
      for (const e of this.entries) this.fail(e, 'no WebGPU renderer', true);
      return;
    }
    this.device = r.gpu.device;
    onWindTick((time, tick) => this.observeScene(time, tick));
    registerLookTicker((time) => this.observeLook(time));
    for (const e of this.entries) this.initEntry(e);
    r.runners.prerender.add(this.hook);
    // the stream's texture loader assigns __waterTexReady (it does not chain it) during the world build, after the
    // module-load registers; chain the passes' ready again (the capture tools await it before they seek)
    const g = globalThis as { __waterTexReady?: Promise<void> };
    g.__waterTexReady = Promise.all([g.__waterTexReady, this.ready]).then(() => undefined);
  }

  private armReset(clock: 'scene' | 'look' | 'both'): void {
    for (const e of this.entries) {
      const c = e.pass.clock ?? 'scene';
      if (clock === 'both' || c === clock) e.forceReset = true;
    }
    if (clock !== 'look') {
      this.impulses.clear();
      for (const s of this.camRing) s.tick = Number.NaN;
    }
  }

  private seedMode(): boolean {
    return (this.engine?.isFrozen ?? false) || CAMERA_BUS.trailer;
  }

  private checkSeedMode(): void {
    const m = this.seedMode();
    if (this.lastSeedMode !== null && m !== this.lastSeedMode) {
      this.counters.modeResets++;
      this.armReset('both');
    }
    this.lastSeedMode = m;
  }

  /** onWindTick: once per update (once per tick in captures). */
  private observeScene(_time: number, tick: number): void {
    if (this.lastObsSceneTick !== null && tick < this.lastObsSceneTick) {
      this.counters.sceneResets++;
      this.armReset('scene');
      this.lastSteppedSceneTick = tick - 1;
      for (const s of this.camRing) s.tick = Number.NaN; // slots of the old timeline must not match again
    }
    this.lastObsSceneTick = tick;
    this.checkSeedMode();
    const s = this.camRing[((tick % CAM_RING) + CAM_RING) % CAM_RING];
    s.tick = tick;
    const c = CAMERA_BUS;
    for (let i = 0; i < 3; i++) {
      s.pos[i] = c.pos[i];
      s.vel[i] = c.vel[i];
      s.fwd[i] = c.fwd[i];
    }
  }

  private observeLook(time: number): void {
    if (this.lastObsLookTime !== null && time < this.lastObsLookTime - 1e-6) {
      this.counters.lookResets++;
      this.armReset('look');
    }
    this.lastObsLookTime = time;
  }

  /** The camera at scene tick k: the latest ring slot stamped <= k (8 ticks back at most), else the bus now. */
  camAt(k: number): GpuSimCamSample {
    for (let j = 0; j < 8; j++) {
      const t = k - j;
      const s = this.camRing[((t % CAM_RING) + CAM_RING) % CAM_RING];
      if (s.tick === t) return s;
    }
    return { pos: CAMERA_BUS.pos as BusV3, vel: CAMERA_BUS.vel as BusV3, fwd: CAMERA_BUS.fwd as BusV3 };
  }

  private initEntry(e: Entry): void {
    if (e.status !== 'new' || !this.device) return;
    let check: Promise<boolean>;
    try {
      check = e.pass.init(this.device, this.gpuTexFn);
    } catch (err) {
      this.fail(e, err);
      return;
    }
    e.status = 'compiling';
    check.then(
      (ok) => {
        if (ok && e.status === 'compiling') {
          e.status = 'ready';
          e.settle();
        } else if (!ok) {
          this.fail(e, 'async init check failed');
        }
      },
      (err) => this.fail(e, err),
    );
  }

  private fail(e: Entry, why: unknown, quiet = false): void {
    if (e.status === 'failed') return;
    e.status = 'failed';
    e.stats.failures++;
    e.stats.lastError = String(why);
    if (!quiet) console.warn(`[gpuSim] pass ${e.pass.id} disabled:`, why);
    e.settle();
    // optional hook outside the frozen interface: the pass drops what it published (the meadow field goes to zero)
    try {
      (e.pass as { onDisabled?: () => void }).onDisabled?.();
    } catch {
      /* ignore */
    }
  }

  private meadowGate(): { visible: boolean; viaPortal: boolean } {
    let visible = true;
    for (let n: Node = this.engine!.overworldRoot; n; n = n.parent as Node) {
      if (!n.visible) {
        visible = false;
        break;
      }
    }
    const portal = (globalThis as { __sunlitPortal?: PortalDebug }).__sunlitPortal;
    return { visible, viaPortal: !visible && portal?.feedOn?.() === true };
  }

  private dungeonGate(): { visible: boolean; viaPortal: boolean } {
    const visible = this.engine!.telemetry.zone === 'dungeon';
    const portal = (globalThis as { __sunlitPortal?: PortalDebug }).__sunlitPortal;
    return { visible, viaPortal: !visible && portal?.feeds?.().entry === true };
  }

  private ticksFor(e: Entry, time: number, detSeed: boolean): GpuSimTicks {
    const tick = tickOf(time);
    const warm = Math.max(1, e.pass.warmTicks ?? 120);
    const frac = Math.max(0, time - tick / 60);
    const last = e.lastTick;
    if (e.forceReset || last === null || tick < last) {
      return { time, tick, frac, first: tick - warm + 1, count: warm, reset: true };
    }
    if (detSeed) {
      if (tick - last > warm) return { time, tick, frac, first: tick - warm + 1, count: warm, reset: true };
      return { time, tick, frac, first: last + 1, count: tick - last, reset: false };
    }
    if (tick - last > warm) {
      const resumeWarm = Math.min(warm, RESUME_WARM_CAP);
      const count = Math.min(resumeWarm, MAX_WARM_PER_FRAME);
      return { time, tick, frac, first: tick - resumeWarm + 1, count, reset: true };
    }
    const count = Math.min(tick - last, MAX_WARM_PER_FRAME);
    return { time, tick, frac, first: last + 1, count, reset: false };
  }

  private makeCtx(device: GPUDevice, encoder: GPUCommandEncoder, ticks: GpuSimTicks, seed: number, throughPortal: boolean, sceneTime: number, lookTime: number): GpuSimFrameCtx {
    const eng = this.engine!;
    const cam = eng.view3d.camera.position;
    const eye = groundCoverLodEye.eye ?? cam;
    const ink = (globalThis as { __sunlit?: { inkFilter?: { activePresetId?: number } } }).__sunlit?.inkFilter?.activePresetId ?? 1;
    return {
      device,
      encoder,
      ticks,
      sceneTime,
      sceneTick: tickOf(sceneTime),
      lookTime,
      seed,
      season: SLICE.season,
      inkPresetId: ink,
      cam: CAMERA_BUS,
      camAt: (k: number) => this.camAt(k),
      lodEye: [eye.x, eye.y, eye.z],
      throughPortal,
      impulsesAt: (k: number) => this.impulses.get(k) ?? [],
      meadowField: this.field,
      gpuTex: this.gpuTexFn,
    };
  }

  private frame(): void {
    if (isBootPrecompiling()) return;
    const device = this.device;
    const eng = this.engine;
    if (!device || !eng || this.entries.length === 0) return;
    this.counters.frames++;
    this.checkSeedMode();
    const sceneTime = WIND.time;
    const lookTime = getLookTime();
    const meadow = this.meadowGate();
    const dungeon = this.dungeonGate();
    const detSeed = this.seedMode();

    let encoder: GPUCommandEncoder | null = null;
    let recorded = false;
    const isolated: Array<{ e: Entry; enc: GPUCommandEncoder }> = [];
    const isolate = this.isolate;
    this.isolate = false;

    for (const e of this.entries) {
      if (e.status !== 'ready') continue;
      const p = e.pass;
      const gate = p.zone === 'meadow' ? meadow : p.zone === 'dungeon' ? dungeon : { visible: true, viaPortal: false };
      if (!gate.visible && !gate.viaPortal) {
        e.stats.gated++;
        continue;
      }
      const throughPortal = !gate.visible;
      if (throughPortal && p.phase === 2) {
        e.stats.throttled++;
        continue;
      }
      if (p.active && !p.active()) {
        e.stats.gated++;
        continue;
      }
      const ticks = this.ticksFor(e, p.clock === 'look' ? lookTime : sceneTime, detSeed);
      if (ticks.count === 0) {
        e.stats.idle++;
        continue;
      }
      if (ticks.reset) {
        e.stats.resets++;
        e.forceReset = false;
        e.seed = detSeed ? 0 : (crypto.getRandomValues(new Uint32Array(1))[0] | 1) >>> 0;
        p.reset?.();
      } else if (detSeed) {
        e.seed = 0;
      }
      const enc = isolate ? device.createCommandEncoder({ label: `gpuSim:${p.id}` }) : (encoder ??= device.createCommandEncoder({ label: 'gpuSim' }));
      const ctx = this.makeCtx(device, enc, ticks, e.seed, throughPortal, sceneTime, lookTime);
      try {
        if (p.encode(ctx)) {
          recorded = true;
          e.stats.encodes++;
          e.stats.steps += ticks.count;
          if (isolate) isolated.push({ e, enc });
        }
        const steppedTick = ticks.first + ticks.count - 1;
        e.lastTick = steppedTick;
        if ((p.clock ?? 'scene') === 'scene' && steppedTick > this.lastSteppedSceneTick) this.lastSteppedSceneTick = steppedTick;
      } catch (err) {
        this.fail(e, err);
      }
    }

    if (isolate) {
      for (const { e, enc } of isolated) {
        device.pushErrorScope('validation');
        device.queue.submit([enc.finish()]);
        void device.popErrorScope().then((err) => {
          if (err) this.fail(e, `submit validation: ${err.message}`);
        });
      }
      return;
    }
    if (!recorded || !encoder) return;
    if (this.validate) device.pushErrorScope('validation');
    device.queue.submit([encoder.finish()]);
    this.counters.submits++;
    if (this.validate) {
      void device.popErrorScope().then((err) => {
        if (!err) return;
        this.counters.submitErrors++;
        this.counters.lastSubmitError = err.message;
        // find the culprit: the next frame runs one encoder per pass, each in its own error scope
        this.isolate = true;
        this.counters.isolations++;
      });
    }
  }

  stats(): Record<string, unknown> {
    return {
      killed: this.killed,
      attached: this.attached,
      device: this.device !== null,
      lastSteppedSceneTick: this.lastSteppedSceneTick,
      field: this.field !== null,
      ...this.counters,
      passes: this.entries.map((e) => ({ id: e.pass.id, phase: e.pass.phase, zone: e.pass.zone, clock: e.pass.clock ?? 'scene', status: e.status, lastTick: e.lastTick, seed: e.seed, ...e.stats })),
    };
  }

  /**
   * GPU cost probe: n forced steps of one pass in their own submit, timed to onSubmittedWorkDone (ms, wall clock,
   * includes queue latency: compare with n = 1). The pass re-warms on its next frame.
   */
  async timing(id: string, n = 60): Promise<{ n: number; ms: number; msPerStep: number } | null> {
    const e = this.entries.find((x) => x.pass.id === id);
    const device = this.device;
    if (!e || e.status !== 'ready' || !device || !this.engine) return null;
    const cap = Math.max(1, e.pass.warmTicks ?? 120);
    const steps = Math.max(1, Math.min(n, cap));
    await device.queue.onSubmittedWorkDone();
    const t0 = performance.now();
    const enc = device.createCommandEncoder({ label: `gpuSimTiming:${id}` });
    const time = e.pass.clock === 'look' ? getLookTime() : WIND.time;
    const tick = tickOf(time);
    const ctx = this.makeCtx(device, enc, { time, tick, frac: 0, first: tick - steps + 1, count: steps, reset: false }, e.seed, false, WIND.time, getLookTime());
    e.pass.encode(ctx);
    device.queue.submit([enc.finish()]);
    await device.queue.onSubmittedWorkDone();
    const ms = performance.now() - t0;
    e.forceReset = true;
    return { n: steps, ms, msPerStep: ms / steps };
  }
}

export const GPU_SIM = new GpuSimSchedulerImpl();
(globalThis as { __sunlitGpuSim?: unknown }).__sunlitGpuSim = GPU_SIM;
