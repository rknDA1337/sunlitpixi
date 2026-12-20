/**
 * boot-11: async pre-compile of the boot render pipelines. Default ON with the slice (`?bootAsync=0` turns it off).
 * Board: docs/board/boot11.md. Brief: docs/goalA/boot-11-brief.md.
 *
 * Problem: the first frames create ~284 render pipelines with the SYNC `device.createRenderPipeline`; Chrome's GPU
 * process compiles them one by one (Tint -> HLSL -> DXC), so the page freezes 45-80 s after one frame.
 * `createRenderPipelineAsync` of the same descriptors compiles them in parallel (~5.4 s), and a later sync create of
 * an identical descriptor (same module and layout objects) is a Dawn in-device cache hit (~5 ms for all 284).
 *
 * Design A ("dry" frames):
 * 1. The caller stops the ticker. `dryFrames` frames render while pixi's `PipelineSystem._createPipeline` is wrapped:
 *    its `device.createRenderPipeline(descriptor)` call starts `createRenderPipelineAsync` with pixi's own descriptor and
 *    returns a fake pipeline. Other callers (MipChainSystemGpu, pixi's mipmap / depth-copy helpers) keep the real sync
 *    create, and so do the one-shot IBL bakes of @pixi/3d (isRealProgram: they cache their result forever).
 * 2. While dry, the render pass and render bundle encoders skip `setPipeline(fake)` and every draw after it, so the dry
 *    frames validate (no stub shaders, no compile) and draw nothing. The canvas is hidden meanwhile.
 * 3. Await every promise (with a timeout, and the device's `lost`). The async pipelines stay referenced for the page's
 *    life, so Dawn's cache keeps them (a later sync create of the same descriptor, even one used only later, hits).
 * 4. Clear pixi's pipeline caches in place, drop the encoder's bound pipeline and re-record the @pixi/3d bundles.
 *    The caller then runs the normal warmup: each sync create is now a cache hit.
 */
import type { Application } from 'pixi.js';
import { SLICE } from '../look/pbr/sliceFlag';
import { bootProgress } from './bootProgress';

const q: URLSearchParams | null = typeof location === 'undefined' ? null : new URLSearchParams(location.search);

/** Default ON with the slice (`?bootAsync=0` disables async precompile and runs sync warmup). */
export const BOOT_ASYNC = SLICE.on && q?.get('bootAsync') !== '0';

export type BootTierMode = 'full' | 'split';
const DEFAULT_BOOT_TIER: BootTierMode = 'split';
const bootTierParam = q?.get('bootTier');
export const BOOT_TIER: BootTierMode =
  bootTierParam === 'split' ? 'split' : bootTierParam === 'full' ? 'full' : DEFAULT_BOOT_TIER;

let bootPrecompiling = false;
let bootPrecompileTier: 0 | 1 | 2 = 0;
let bootWarmupActive = false;
let dungeonReady = true;
let tier2Boosted = false;
let detachedRoots: readonly unknown[] = [];
let dungeonReadyPromise: Promise<void> = Promise.resolve();
const precompileHooks = new Set<(active: boolean) => void>();

export function setBootDetachedRoots(roots: readonly unknown[]): void {
  detachedRoots = roots;
}

export function getBootDetachedRoots(): readonly unknown[] {
  return detachedRoots;
}

export function isDungeonReady(): boolean {
  return dungeonReady;
}

/** True only while boot dry-frame pipeline capture is running. */
export function isBootPrecompiling(): boolean {
  return bootPrecompiling;
}

export function getBootPrecompileTier(): 0 | 1 | 2 {
  return bootPrecompileTier;
}

export function whenDungeonReady(): Promise<void> {
  return dungeonReadyPromise;
}

/** Accelerates background Tier-2 pipeline compilation when approaching the portal or starting playback. */
export function boostTier2Compile(): void {
  tier2Boosted = true;
}

export function setBootPrecompiling(active: boolean): void {
  bootPrecompiling = active;
}

/** True during the entire boot warmup (keeps dungeon rooms visible for warmup frame 1). */
export function isBootWarmupActive(): boolean {
  return bootWarmupActive;
}

export function setBootWarmupActive(active: boolean): void {
  bootWarmupActive = active;
}

/** Registers a hook invoked with `(true)` before boot dry frames and `(false)` immediately after. */
export function registerBootPrecompileHook(fn: (active: boolean) => void): () => void {
  precompileHooks.add(fn);
  return () => precompileHooks.delete(fn);
}

/**
 * Programs whose pipelines are never faked: @pixi/3d's one-shot IBL bakes (`generateBrdfLut`,
 * `generateIblSpecialCubemap`) cache their output texture forever, so a skipped draw would leave a black BRDF LUT /
 * environment for the page's life (Neon r1 #1). Their shaders are small. They are found by a function that only their
 * WGSL defines: `compileWgslSource` gives the program no `name` (the 'brdfLut' / 'iblPrefilter' names sit on the
 * shader bits), so a name check never matched (Neon r2 #1).
 */
const REAL_WGSL = ['fn integrateBRDF(', 'fn sourceLod('];

function isRealProgram(program: { fragment?: { source?: string }; vertex?: { source?: string } } | undefined): boolean {
  const src = program?.fragment?.source ?? program?.vertex?.source;
  return typeof src === 'string' && REAL_WGSL.some((sig) => src.includes(sig));
}

/** Report for the probes (`window.__sunlitBoot`). Times in ms from navigation start (performance.now()). */
export interface BootCompileReport {
  dryStart: number;
  dryEnd: number;
  compileEnd: number;
  tier2CompileEnd: number;
  bootTier: BootTierMode;
  captured: number;
  tier1Captured: number;
  tier2Captured: number;
  /** New captures per dry frame. */
  capturedPerFrame: number[];
  /** Pipelines of the IBL bakes (isRealProgram) created sync during the dry frames. */
  realInDry: number;
  resolved: number;
  failed: number;
  /** When each async compile settled (resolved or failed), ms from navigation start, in settle order. */
  settleTimes: number[];
  /** Per capture, in submit order: [WGSL KB of vertex + fragment module, settle time ms from navigation start]. */
  pipes: number[][];
  firstError: string | null;
  timedOut: boolean;
  deviceLost: boolean;
  error: string | null;
  /** Render pass labels seen during the dry frames. */
  dryPasses: string[];
}

interface PipelineSystemInternals {
  _createPipeline: (...args: unknown[]) => GPURenderPipeline;
  _pipeStateCaches: Record<string, Map<number, GPURenderPipeline>> | null;
  /** pixi caches each shader module by its WGSL code. */
  _moduleCache?: Record<string, GPUShaderModule> | null;
  _createModule?: (code: string) => GPUShaderModule;
}

interface EncoderInternals {
  _boundPipeline: unknown;
  _passEncoder?: unknown;
  renderPassEncoder?: unknown;
  endRenderPass?: () => void;
  _clearCache?: () => void;
}

interface RendererInternals {
  pipeline?: PipelineSystemInternals;
  encoder?: EncoderInternals;
  renderTarget?: { adaptor?: { _activePass?: unknown } };
  gpu?: { device: GPUDevice };
}

/**
 * After an exception inside a dry frame, pixi's encoder can still hold an open pass or a render bundle encoder, and
 * the next `render()` (the caller's warmup) would throw in `beginBundle` / `endRenderPass` (Neon r2 #2). Best effort:
 * drop a bundle encoder, end the pass, forget the active pass. The unfinished command encoder is never submitted;
 * `renderStart` makes a new one each frame.
 */
function resetEncoder(renderer: RendererInternals): void {
  const enc = renderer.encoder;
  if (!enc) return;
  try {
    if (enc.renderPassEncoder !== enc._passEncoder) enc.renderPassEncoder = enc._passEncoder ?? null;
    enc.endRenderPass?.();
  } catch {
    enc._passEncoder = null;
    enc.renderPassEncoder = null;
  }
  try {
    enc._clearCache?.();
  } catch {
    /* best effort */
  }
  const adaptor = renderer.renderTarget?.adaptor;
  if (adaptor && '_activePass' in adaptor) adaptor._activePass = null;
}

type Restore = () => void;
type AnyFn = (...args: unknown[]) => unknown;

/** Shadows `obj[key]` with an own property; the restore puts back the earlier own property or deletes the shadow. */
function shadow(obj: object, key: string, make: (prev: AnyFn) => AnyFn): Restore {
  const rec = obj as Record<string, unknown>;
  const hadOwn = Object.prototype.hasOwnProperty.call(obj, key);
  const ownPrev = hadOwn ? rec[key] : undefined;
  const prev = rec[key] as AnyFn;
  rec[key] = make(prev);
  return () => {
    if (hadOwn) rec[key] = ownPrev;
    else delete rec[key];
  };
}

/** `shadow` for a prototype method: replaces it in place (prototype methods are own properties of the prototype). */
function shadowProto(proto: object, key: string, make: (prev: AnyFn) => AnyFn): Restore {
  const rec = proto as Record<string, unknown>;
  const prev = rec[key] as AnyFn;
  rec[key] = make(prev);
  return () => {
    rec[key] = prev;
  };
}

/** Async pipelines kept alive for the page's life (Dawn's in-device cache holds only live pipelines). */
const KEEP: GPURenderPipeline[] = [];

const HOLD_TIMEOUT_MS = 90_000;

interface QueuedPipeline {
  desc: GPURenderPipelineDescriptor;
  kb: number;
  rec: number[];
  tier: 0 | 1 | 2;
  submitted?: boolean;
}

function clonePipelineDescriptor(d: GPURenderPipelineDescriptor): GPURenderPipelineDescriptor {
  return {
    ...d,
    vertex: {
      ...d.vertex,
      buffers: d.vertex.buffers
        ? Array.from(d.vertex.buffers, (b) => (b ? { ...b, attributes: Array.from(b.attributes, (a) => ({ ...a })) } : b))
        : undefined,
    },
    fragment: d.fragment
      ? {
          ...d.fragment,
          targets: Array.from(d.fragment.targets, (t) => (t ? { ...t } : t)),
        }
      : undefined,
    primitive: d.primitive ? { ...d.primitive } : undefined,
    depthStencil: d.depthStencil ? { ...d.depthStencil } : undefined,
    multisample: d.multisample ? { ...d.multisample } : undefined,
  };
}

export interface BootCompileSession {
  readonly report: BootCompileReport;
  captureTier1Wave(onPrepare?: () => void, autoSubmit?: boolean): number;
  finishAndCaptureTier2(
    tier2PosesCount: number,
    onTier2Pose?: (poseIdx: number) => void,
    onTierTransition?: (tier: 0 | 1 | 2) => void,
  ): Promise<BootCompileReport>;
  startTier2Compile(extraWait?: () => Promise<void>): void;
  abort(): void;
}

/** One run per page (the prototype patches must never nest). */
let running = false;

function createSessionInternal(
  app: Application,
  invalidateBundles: () => void,
  onTierTransition?: (tier: 0 | 1 | 2) => void,
  splitMode = BOOT_TIER === 'split',
): {
  session: BootCompileSession;
  tier1Queue: QueuedPipeline[];
  tier2Queue: QueuedPipeline[];
  runTier2Capture: (start: number, end: number, onFrame?: (i: number) => void, transition?: (t: 0 | 1 | 2) => void) => void;
  submitQueueLpt: (queue: QueuedPipeline[], startIdx?: number) => Promise<void>;
  cleanup: (transition?: (t: 0 | 1 | 2) => void) => void;
  setReportError: (msg: string) => void;
} | null {
  const report: BootCompileReport = {
    dryStart: performance.now(),
    dryEnd: 0,
    compileEnd: 0,
    tier2CompileEnd: 0,
    bootTier: BOOT_TIER,
    captured: 0,
    tier1Captured: 0,
    tier2Captured: 0,
    capturedPerFrame: [],
    realInDry: 0,
    resolved: 0,
    failed: 0,
    settleTimes: [],
    pipes: [],
    firstError: null,
    timedOut: false,
    deviceLost: false,
    error: null,
    dryPasses: [],
  };
  if (running) {
    report.error = 'already running';
    return null;
  }
  (window as unknown as { __sunlitBoot?: BootCompileReport }).__sunlitBoot = report;
  const renderer = app.renderer as unknown as RendererInternals;
  const ps = renderer.pipeline;
  const device = renderer.gpu?.device;
  if (
    !ps ||
    !device ||
    typeof device.createRenderPipelineAsync !== 'function' ||
    typeof GPURenderPassEncoder === 'undefined' ||
    typeof GPUCommandEncoder === 'undefined'
  ) {
    report.error = 'no WebGPU pipeline system';
    return null;
  }
  running = true;

  const canvas = app.canvas as HTMLCanvasElement;
  const visibility = canvas.style.visibility;
  canvas.style.visibility = 'hidden';

  const modKB = new Map<object, number>();
  const mc = ps._moduleCache;
  if (mc) for (const code in mc) modKB.set(mc[code], code.length / 1024);
  const kbOf = (m: unknown): number => (m && typeof m === 'object' ? (modKB.get(m) ?? 0) : 0);
  const fakes = new WeakSet<object>();
  const skipping = new WeakSet<object>();
  const tier1Queue: QueuedPipeline[] = [];
  const tier2Queue: QueuedPipeline[] = [];
  const tier1Promises: Promise<void>[] = [];
  let submittedTier1 = 0;
  const dryPasses = new Set<string>();
  const restores: Restore[] = [];
  let inPixi = false;
  let done = false;
  let lost = false;
  let cleanedUp = false;
  let tier1Resolved = 0;
  let tier1Failed = 0;
  let allWavesCaptured = false;
  let tier2Started = false;
  let immediateSubmitActive = false;
  let resolveDungeonReady: (() => void) | null = null;
  void device.lost.then(() => {
    lost = true;
    report.deviceLost = true;
    KEEP.length = 0;
  });

  const setStatus = (): void => {
    if (done) return;
    if (splitMode) {
      const denom = allWavesCaptured ? report.tier1Captured : Math.max(report.tier1Captured, 1);
      bootProgress.setShaders(tier1Resolved + tier1Failed, denom, 42, 95);
    } else {
      bootProgress.setShaders(report.resolved + report.failed, report.captured, 42, 95);
    }
  };

  // 1. Capture pixi's descriptors so async compile uses the exact same module & layout objects.
  restores.push(
    shadow(ps, '_createPipeline', (prev) => function (this: unknown, ...args: unknown[]) {
      const real = isRealProgram(args[1] as Parameters<typeof isRealProgram>[0]);
      if (real) report.realInDry++;
      inPixi = !real;
      try {
        return prev.apply(this, args);
      } finally {
        inPixi = false;
      }
    }),
  );
  if (typeof ps._createModule === 'function') {
    restores.push(
      shadow(ps, '_createModule', (prev) => function (this: unknown, ...args: unknown[]) {
        const m = prev.apply(this, args);
        if (typeof args[0] === 'string' && m && typeof m === 'object') modKB.set(m, args[0].length / 1024);
        return m;
      }),
    );
  }
  restores.push(
    shadow(device, 'createRenderPipeline', (prev) => function (this: GPUDevice, ...args: unknown[]) {
      if (!inPixi) return prev.apply(this, args);
      const desc = args[0] as GPURenderPipelineDescriptor;
      const captureTier = bootPrecompileTier;
      const sameMod = desc.vertex?.module === desc.fragment?.module;
      const kb = sameMod ? kbOf(desc.vertex?.module) : kbOf(desc.vertex?.module) + kbOf(desc.fragment?.module);
      report.captured++;
      if (captureTier === 2) report.tier2Captured++;
      else report.tier1Captured++;
      const rec = [Math.round(kb * 10) / 10, 0];
      report.pipes.push(rec);
      const queue = captureTier === 2 ? tier2Queue : tier1Queue;
      const item: QueuedPipeline = { desc: clonePipelineDescriptor(desc), kb, rec, tier: captureTier };
      queue.push(item);
      if (captureTier === 1 && immediateSubmitActive && kb >= 28) {
        item.submitted = true;
        tier1Promises.push(submitOne(item));
      }
      const fake = { label: desc.label ?? '', __boot11Fake: true };
      fakes.add(fake);
      return fake;
    }),
  );

  // 2. Encoders skip the fake pipelines and the draws that follow them.
  const protos: object[] = [GPURenderPassEncoder.prototype];
  if (typeof GPURenderBundleEncoder !== 'undefined') protos.push(GPURenderBundleEncoder.prototype);
  for (const proto of protos) {
    restores.push(
      shadowProto(proto, 'setPipeline', (prev) => function (this: object, ...args: unknown[]) {
        if (fakes.has(args[0] as object)) {
          skipping.add(this);
          return undefined;
        }
        skipping.delete(this);
        return prev.apply(this, args);
      }),
    );
    for (const name of Object.getOwnPropertyNames(proto)) {
      if (!/^(draw|multiDraw)/.test(name)) continue;
      const desc = Object.getOwnPropertyDescriptor(proto, name);
      if (!desc || typeof desc.value !== 'function') continue;
      restores.push(
        shadowProto(proto, name, (prev) => function (this: object, ...args: unknown[]) {
          if (skipping.has(this)) return undefined;
          return prev.apply(this, args);
        }),
      );
    }
  }
  restores.push(
    shadowProto(GPUCommandEncoder.prototype, 'beginRenderPass', (prev) => function (this: object, ...args: unknown[]) {
      const d = args[0] as GPURenderPassDescriptor | undefined;
      dryPasses.add(d?.label ?? '(no label)');
      return prev.apply(this, args);
    }),
  );

  bootPrecompiling = true;
  bootPrecompileTier = 1;
  dungeonReady = !splitMode;
  onTierTransition?.(1);

  const deadline = performance.now() + HOLD_TIMEOUT_MS;
  const lostP = device.lost.then(() => 'lost' as const);
  const submitOne = (item: QueuedPipeline): Promise<void> =>
    device.createRenderPipelineAsync(item.desc).then(
      (p) => {
        if (!lost) KEEP.push(p);
        report.resolved++;
        if (item.tier !== 2) tier1Resolved++;
        report.settleTimes.push((item.rec[1] = Math.round(performance.now())));
        setStatus();
      },
      (e: unknown) => {
        report.failed++;
        if (item.tier !== 2) tier1Failed++;
        report.settleTimes.push((item.rec[1] = Math.round(performance.now())));
        report.firstError ??= String((e as Error)?.message ?? e).slice(0, 300);
        setStatus();
      },
    );

  const launchLpt = (items: QueuedPipeline[]): Promise<void>[] => {
    items.sort((a, b) => b.kb - a.kb);
    return items.map(submitOne);
  };

  const awaitPending = async (pending: Promise<void>[]): Promise<void> => {
    if (pending.length === 0) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<'timeout'>((r) => {
      timer = setTimeout(() => r('timeout'), Math.max(0, deadline - performance.now()));
    });
    const res = await Promise.race([Promise.all(pending).then(() => 'ok' as const), timeout, lostP]);
    clearTimeout(timer);
    if (res === 'timeout') report.timedOut = true;
  };

  const submitQueueLpt = async (queue: QueuedPipeline[], startIdx = 0): Promise<void> => {
    const slice = startIdx > 0 ? queue.slice(startIdx) : queue;
    if (slice.length === 0) return;
    await awaitPending(launchLpt(slice));
  };

  const nextFrame = (): Promise<void> =>
    new Promise((resolve) => {
      if (typeof document !== 'undefined' && document.hidden) {
        setTimeout(resolve, 16);
      } else if (typeof requestAnimationFrame === 'function') {
        requestAnimationFrame(() => resolve());
      } else {
        setTimeout(resolve, 16);
      }
    });

  /**
   * Paces Tier-2 pipeline compilation after first interactive frame so active rendering stays smooth.
   * Launches lightest pipelines first with a small concurrency cap and per-launch frame yields unless boosted.
   */
  const submitQueuePaced = async (queue: QueuedPipeline[]): Promise<void> => {
    if (queue.length === 0) return;
    for (let f = 0; f < 6 && !tier2Boosted && !lost; f++) {
      await nextFrame();
    }
    const sorted = [...queue].sort((a, b) => a.kb - b.kb);
    let cursor = 0;
    let inFlight = 0;
    let firstLaunch = true;

    await new Promise<void>((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => {
        report.timedOut = true;
        finish();
      }, Math.max(0, deadline - performance.now()));
      void lostP.then(() => finish());

      let pumping = false;
      let pendingPump = false;
      const pump = async (): Promise<void> => {
        if (settled || lost) return;
        if (pumping) {
          pendingPump = true;
          return;
        }
        pumping = true;
        try {
          while (!settled && !lost) {
            pendingPump = false;
            const maxConcurrency = tier2Boosted ? 6 : 2;
            while (cursor < sorted.length && inFlight < maxConcurrency && !settled && !lost) {
              if (!firstLaunch && !tier2Boosted) {
                await nextFrame();
                if (settled || lost) return;
              }
              firstLaunch = false;
              const cap = tier2Boosted ? 6 : 2;
              if (cursor >= sorted.length || inFlight >= cap) break;
              const item = sorted[cursor++];
              inFlight++;
              void submitOne(item).finally(() => {
                inFlight--;
                if (cursor >= sorted.length && inFlight === 0) {
                  finish();
                } else {
                  void pump();
                }
              });
            }
            if (cursor >= sorted.length && inFlight === 0) {
              finish();
              break;
            }
            if (!pendingPump) break;
          }
        } finally {
          pumping = false;
        }
      };

      void pump();
    });
  };

  const runTier2Capture = (
    start: number,
    end: number,
    onFrame?: (i: number) => void,
    transition?: (t: 0 | 1 | 2) => void,
  ): void => {
    bootPrecompileTier = 2;
    transition?.(2);
    for (const hook of precompileHooks) hook(true);
    for (let i = start; i < end; i++) {
      onFrame?.(i);
      const before = report.captured;
      app.render();
      report.capturedPerFrame.push(report.captured - before);
    }
  };

  const cleanup = (transition?: (t: 0 | 1 | 2) => void): void => {
    if (cleanedUp) return;
    cleanedUp = true;
    done = true;
    bootPrecompileTier = 0;
    bootPrecompiling = false;
    for (const hook of precompileHooks) hook(false);
    transition?.(0);
    for (let i = restores.length - 1; i >= 0; i--) restores[i]();
    const caches = ps._pipeStateCaches;
    if (caches) for (const k in caches) caches[k].clear();
    if (renderer.encoder) renderer.encoder._boundPipeline = null;
    try {
      invalidateBundles();
    } catch (e) {
      report.error ??= `invalidateBundles: ${String((e as Error)?.message ?? e).slice(0, 200)}`;
    }
    report.dryPasses = [...dryPasses];
    canvas.style.visibility = visibility;
    running = false;
  };

  const captureTier1Wave = (onPrepare?: () => void, autoSubmit = true): number => {
    bootPrecompileTier = 1;
    onTierTransition?.(1);
    for (const hook of precompileHooks) hook(true);
    onPrepare?.();
    const before = report.captured;
    immediateSubmitActive = autoSubmit;
    try {
      app.render();
    } finally {
      immediateSubmitActive = false;
    }
    const added = report.captured - before;
    report.capturedPerFrame.push(added);
    report.dryEnd = performance.now();
    setStatus();
    if (autoSubmit && tier1Queue.length > submittedTier1) {
      const fresh = tier1Queue.slice(submittedTier1).filter((it) => !it.submitted);
      for (const it of fresh) it.submitted = true;
      submittedTier1 = tier1Queue.length;
      if (fresh.length > 0) tier1Promises.push(...launchLpt(fresh));
    }
    return added;
  };

  const finishAndCaptureTier2 = async (
    tier2PosesCount: number,
    onTier2Pose?: (poseIdx: number) => void,
    transition?: (t: 0 | 1 | 2) => void,
  ): Promise<BootCompileReport> => {
    const activeTransition = transition ?? onTierTransition;
    allWavesCaptured = true;
    setStatus();
    try {
      if (tier2PosesCount > 0) {
        runTier2Capture(0, tier2PosesCount, onTier2Pose, activeTransition);
        onTier2Pose?.(-1);
        activeTransition?.(1);
      }
      await awaitPending(tier1Promises);
      report.compileEnd = performance.now();
    } catch (e) {
      report.error = String((e as Error)?.message ?? e).slice(0, 300);
      resetEncoder(renderer);
    } finally {
      onTier2Pose?.(-1);
      cleanup(activeTransition);
    }
    if (splitMode && tier2Queue.length > 0) {
      dungeonReadyPromise = new Promise<void>((r) => {
        resolveDungeonReady = r;
      });
    } else {
      dungeonReady = true;
      report.tier2CompileEnd = report.compileEnd;
      dungeonReadyPromise = Promise.resolve();
    }
    return report;
  };

  const startTier2Compile = (extraWait?: () => Promise<void>): void => {
    if (tier2Started) return;
    tier2Started = true;
    if (!splitMode || tier2Queue.length === 0) {
      if (extraWait) {
        void extraWait().then(() => {
          resolveDungeonReady?.();
          resolveDungeonReady = null;
        });
      } else {
        resolveDungeonReady?.();
        resolveDungeonReady = null;
      }
      return;
    }
    void submitQueuePaced(tier2Queue)
      .then(() => (extraWait ? extraWait() : Promise.resolve()))
      .then(() => {
        dungeonReady = true;
        report.tier2CompileEnd = performance.now();
        resolveDungeonReady?.();
        resolveDungeonReady = null;
      });
  };

  const abort = (): void => {
    if (cleanedUp) return;
    resetEncoder(renderer);
    cleanup(onTierTransition);
    dungeonReady = true;
    resolveDungeonReady?.();
    resolveDungeonReady = null;
    dungeonReadyPromise = Promise.resolve();
  };

  return {
    session: { report, captureTier1Wave, finishAndCaptureTier2, startTier2Compile, abort },
    tier1Queue,
    tier2Queue,
    runTier2Capture,
    submitQueueLpt,
    cleanup,
    setReportError: (msg: string) => {
      report.error = msg;
      resetEncoder(renderer);
    },
  };
}

/**
 * Starts a split-tier overlapped boot pipeline capture session for Wave A/B dry frames.
 */
export function beginBootCompileSession(
  app: Application,
  invalidateBundles: () => void,
  onTierTransition?: (tier: 0 | 1 | 2) => void,
): BootCompileSession | null {
  return createSessionInternal(app, invalidateBundles, onTierTransition, true)?.session ?? null;
}

/**
 * Dry frames + async compile + cache reset. The caller stops the ticker before and runs the normal warmup after.
 */
export async function precompileBootPipelines(
  app: Application,
  dryFrames: number,
  invalidateBundles: () => void,
  onDryFrame?: (frameIndex: number) => void,
  tierSplitFrame = dryFrames,
  onTierTransition?: (tier: 0 | 1 | 2) => void,
): Promise<BootCompileReport> {
  const splitAt = Math.max(1, Math.min(dryFrames, tierSplitFrame));
  const splitMode = BOOT_TIER === 'split' && splitAt < dryFrames;
  const ctx = createSessionInternal(app, invalidateBundles, onTierTransition, splitMode);
  if (!ctx) {
    return (
      (window as unknown as { __sunlitBoot?: BootCompileReport }).__sunlitBoot ?? {
        dryStart: performance.now(),
        dryEnd: 0,
        compileEnd: 0,
        tier2CompileEnd: 0,
        bootTier: BOOT_TIER,
        captured: 0,
        tier1Captured: 0,
        tier2Captured: 0,
        capturedPerFrame: [],
        realInDry: 0,
        resolved: 0,
        failed: 0,
        settleTimes: [],
        pipes: [],
        firstError: null,
        timedOut: false,
        deviceLost: false,
        error: 'boot compile unavailable',
        dryPasses: [],
      }
    );
  }
  const { session, tier1Queue, tier2Queue, runTier2Capture, submitQueueLpt, cleanup, setReportError } = ctx;
  try {
    for (let i = 0; i < splitAt; i++) {
      session.captureTier1Wave(() => onDryFrame?.(i), splitMode);
    }
    if (splitMode) {
      const rep = await session.finishAndCaptureTier2(
        dryFrames - splitAt,
        (idx) => onDryFrame?.(idx < 0 ? -1 : splitAt + idx),
        onTierTransition,
      );
      session.startTier2Compile();
      return rep;
    }
    if (splitAt < dryFrames) {
      runTier2Capture(splitAt, dryFrames, onDryFrame, onTierTransition);
    }
    session.report.dryEnd = performance.now();
    await submitQueueLpt([...tier1Queue, ...tier2Queue], 0);
    session.report.compileEnd = performance.now();
    session.report.tier2CompileEnd = session.report.compileEnd;
    dungeonReady = true;
    dungeonReadyPromise = Promise.resolve();
  } catch (e) {
    setReportError(String((e as Error)?.message ?? e).slice(0, 300));
  } finally {
    onDryFrame?.(-1);
    cleanup(onTierTransition);
  }
  return session.report;
}
