import { Container3D, Material3D, Mesh3D, RenderPassBit, passBitRegistry } from '@pixi/3d';
import { Texture, TextureSource } from 'pixi.js';
import { MeshBuilder } from '../../../geometry/kit/index.ts';
import { GPU_SIM } from '../../../fx/gpuSim/GpuSimScheduler';
import { createSimPipesAsync } from '../../../fx/gpuSim/simPipeAsync';
import { tickOf, type GpuSimFrameCtx, type GpuSimPass, type GpuSimTicks, type GpuTexFn } from '../../../fx/gpuSim/types';
import { inkMaskBit, registerInkMaskMaterial } from '../../../look/inkMask';
import { SLICE } from '../../../look/pbr/sliceFlag';
import { MIST_SIM, MIST_SIM_WGSL, mistSim10Bit } from './mistSim10Bit';
import { registerRefractiveMesh } from './refractiveRegistry';

/**
 * water-10 step 4b (Neon r6 section 2.1): the compute fine mist of the fall foot, `?water10MistSim=1` (opt-in; needs
 * `?water10Mist=1`). One GPU sim pass (my own compute pipeline on the renderer's device) and one Material3D draw.
 * `?gpuSim=0` turns the pass off; `?water10MistSimDbg=1` writes a fixed grid by id in class colours (proves the read
 * path). Fails closed: a compile or validation error logs one warning and the draw stays hidden.
 * sim-10: runs through the shared GPU sim scheduler (`GpuSimScheduler.ts`, default ON;
 * `?gpuSimMist=0` or `?slice=0` keeps the local driver in `update()`), with matching ticks, resets, and frames.
 */

type V3 = { x: number; y: number; z: number };

/** The foot facts from mist10.ts (the same numbers that drive step 4's volume quads). */
export interface MistSimSetup {
  hit: V3;
  dHit: number;
  dir: [number, number];
  wind: [number, number];
  lip: V3;
  halfWidth: number;
  /** Sea top along the wind from the hit: y0, a, b, floor. */
  sea: [number, number, number, number];
  alongW: number;
  fallV0: number;
  summer: boolean;
  lit: Float32Array;
  shade: Float32Array;
  rim: Float32Array;
  under: Float32Array;
}

/** What encode() reads: the scheduler's frame ctx (`gpuSimMist=1`) or the local driver's (default). */
type MistEncodeCtx = Pick<GpuSimFrameCtx, 'device' | 'encoder' | 'ticks'>;
type MistStats = { encodes: number; tStart: number; tReady: number; tCheck: number };

export interface MistSimHandle {
  update(time: number, droplets: boolean): void;
}

const SLOT = 256;
const SLOTS = MIST_SIM.warmTicks + 4;
const GROUPS = Math.ceil(MIST_SIM.n / 64);

const flag = (name: string): string | null => (typeof location !== 'undefined' ? new URLSearchParams(location.search).get(name) : null);

const display = (label: string): TextureSource =>
  new TextureSource({
    width: MIST_SIM.w,
    height: MIST_SIM.h,
    resolution: 1,
    format: 'rgba16float',
    storage: true,
    scaleMode: 'nearest',
    addressMode: 'clamp-to-edge',
    autoGenerateMipmaps: false,
    autoGarbageCollect: false,
    label,
  } as ConstructorParameters<typeof TextureSource>[0]);

type PixiGpuRenderer = {
  name?: string;
  gpu?: { device: GPUDevice };
  texture?: { getGpuSource(src: TextureSource): GPUTexture };
};

class MistSimPass implements GpuSimPass {
  readonly id = 'water10-mist-sim';
  readonly zone = 'meadow';
  readonly phase = 2;
  readonly order = 20;
  readonly clock = 'look';
  readonly warmTicks = MIST_SIM.warmTicks;

  device: GPUDevice | null = null;
  private stepPipe: GPUComputePipeline | null = null;
  private resetPipe: GPUComputePipeline | null = null;
  private layout: GPUBindGroupLayout | null = null;
  private paramBuf: GPUBuffer | null = null;
  private stepBuf: GPUBuffer | null = null;
  private state: GPUTexture[] = [];
  private groups: GPUBindGroup[] = [];
  private dispTex: GPUTexture[] = [];
  private cur = 0;
  private gpuTex: GpuTexFn | null = null;
  private readonly slots = new ArrayBuffer(SLOTS * SLOT);
  private readonly slotsI32 = new Int32Array(this.slots);
  private readonly slotsF32 = new Float32Array(this.slots);
  droplets = 1;
  /** Set once init()'s synchronous part (module, layout, buffers, textures, pipelines) has run. */
  created = false;
  /** `gpuSimMist=1`: the builder's zone test and failure handler (the scheduler calls active() and onDisabled()). */
  activeFn: (() => boolean) | null = null;
  disabledFn: (() => void) | null = null;
  /** `gpuSimMist=1`: called once init()'s synchronous part has run (the builder shows the mesh then, Neon r3 #1). */
  readyFn: (() => void) | null = null;

  constructor(
    private readonly disp: [TextureSource, TextureSource],
    private readonly params: Float32Array<ArrayBuffer>,
    private readonly stats: MistStats,
  ) {}

  /**
   * The synchronous part creates everything (a throw reaches the caller and the error scope is still popped, Neon r3
   * #2); the returned promise is the async compile + validation check.
   */
  init(device: GPUDevice, gpuTex: GpuTexFn): Promise<boolean> {
    this.device = device;
    this.gpuTex = gpuTex;
    if (this.stats.tStart < 0) this.stats.tStart = performance.now();
    const C = GPUShaderStage.COMPUTE;
    device.pushErrorScope('validation');
    let module: GPUShaderModule;
    let pipeLayout: GPUPipelineLayout;
    let scope: Promise<GPUError | null>;
    try {
      module = device.createShaderModule({ label: 'water10MistSim', code: MIST_SIM_WGSL });
      this.layout = device.createBindGroupLayout({
        label: 'water10MistSim',
        entries: [
          { binding: 0, visibility: C, buffer: { type: 'uniform' } },
          { binding: 1, visibility: C, buffer: { type: 'uniform', hasDynamicOffset: true, minBindingSize: 16 } },
          { binding: 2, visibility: C, texture: { sampleType: 'unfilterable-float', viewDimension: '2d' } },
          { binding: 3, visibility: C, texture: { sampleType: 'unfilterable-float', viewDimension: '2d' } },
          { binding: 4, visibility: C, storageTexture: { access: 'write-only', format: 'rgba32float', viewDimension: '2d' } },
          { binding: 5, visibility: C, storageTexture: { access: 'write-only', format: 'rgba32float', viewDimension: '2d' } },
          { binding: 6, visibility: C, storageTexture: { access: 'write-only', format: 'rgba16float', viewDimension: '2d' } },
          { binding: 7, visibility: C, storageTexture: { access: 'write-only', format: 'rgba16float', viewDimension: '2d' } },
        ],
      });
      pipeLayout = device.createPipelineLayout({ label: 'water10MistSim', bindGroupLayouts: [this.layout] });
      this.paramBuf = device.createBuffer({ label: 'water10MistSimParams', size: this.params.byteLength, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
      device.queue.writeBuffer(this.paramBuf, 0, this.params);
      this.stepBuf = device.createBuffer({ label: 'water10MistSimStep', size: SLOTS * SLOT, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
      for (let i = 0; i < 4; i++) {
        this.state.push(
          device.createTexture({
            label: `water10MistSimState${i}`,
            size: [MIST_SIM.w, MIST_SIM.h],
            format: 'rgba32float',
            usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING,
          }),
        );
      }
      this.buildGroups();
    } finally {
      scope = device.popErrorScope().catch(() => null);
    }
    const pipesP = createSimPipesAsync(device, pipeLayout, module, 'water10MistSimStep', 'smStep', 'water10MistSimReset', 'smReset');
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
      console.warn('[water10MistSim] WGSL errors; the compute mist stays off:', errs.map((m) => `${m.lineNum}:${m.linePos} ${m.message}`).join(' | '));
      await scope;
      this.stats.tCheck = performance.now();
      return false;
    }
    const err = await scope;
    if (err) {
      this.stats.tCheck = performance.now();
      console.warn('[water10MistSim] validation error; the compute mist stays off:', err.message);
      return false;
    }
    try {
      const pipes = await pipesP;
      this.stepPipe = pipes.stepPipe;
      this.resetPipe = pipes.resetPipe;
    } catch (e) {
      this.stats.tCheck = performance.now();
      console.warn('[water10MistSim] compute pipeline error:', e);
      return false;
    }
    this.created = true;
    this.stats.tReady = performance.now();
    this.stats.tCheck = this.stats.tReady;
    this.readyFn?.();
    return true;
  }

  /** Bind groups: [0] reads state pair A (0, 1) and writes pair B (2, 3); [1] the reverse. Both write the display. */
  private buildGroups(): void {
    const device = this.device!;
    this.dispTex = [this.gpuTex!(this.disp[0]), this.gpuTex!(this.disp[1])];
    const s = this.state.map((t) => t.createView());
    const d = this.dispTex.map((t) => t.createView());
    const group = (i0: number, i1: number, o0: number, o1: number): GPUBindGroup =>
      device.createBindGroup({
        label: 'water10MistSim',
        layout: this.layout!,
        entries: [
          { binding: 0, resource: { buffer: this.paramBuf! } },
          { binding: 1, resource: { buffer: this.stepBuf!, offset: 0, size: 16 } },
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

  /** The reset arrives as ctx.ticks.reset (the scheduler or the local driver decides it); nothing to clear here. */
  reset(): void {}

  active(): boolean {
    return this.activeFn ? this.activeFn() : true;
  }

  onDisabled(): void {
    this.disabledFn?.();
  }

  /** Steps ticks first .. first + count - 1; on ticks.reset kills every particle first (count = warmTicks then). */
  encode(ctx: MistEncodeCtx): boolean {
    if (!this.stepPipe || !this.resetPipe) return false;
    const { first: from, reset } = ctx.ticks;
    const count = Math.min(ctx.ticks.count, SLOTS);
    if (count <= 0) return false;
    if (this.gpuTex!(this.disp[0]) !== this.dispTex[0] || this.gpuTex!(this.disp[1]) !== this.dispTex[1]) this.buildGroups();

    // the step slots go up before the pass opens, so a throw here leaves no open pass on a shared encoder (Neon r3 #4)
    const iv = this.slotsI32;
    const fv = this.slotsF32;
    for (let i = 0; i < count; i++) {
      const tick = from + i;
      const o = (i * SLOT) / 4;
      iv[o] = tick;
      fv[o + 1] = tick / 60;
      fv[o + 2] = this.droplets;
      fv[o + 3] = 0;
    }
    ctx.device.queue.writeBuffer(this.stepBuf!, 0, this.slots, 0, count * SLOT);
    const pass = ctx.encoder.beginComputePass({ label: 'water10MistSim' });
    if (reset) {
      // everything dead (written into pair A), then the warm-up: after W ticks the state equals an uninterrupted run
      pass.setPipeline(this.resetPipe!);
      pass.setBindGroup(0, this.groups[1], [0]);
      pass.dispatchWorkgroups(GROUPS);
      this.cur = 0;
    }
    pass.setPipeline(this.stepPipe!);
    for (let i = 0; i < count; i++) {
      pass.setBindGroup(0, this.groups[this.cur], [i * SLOT]);
      pass.dispatchWorkgroups(GROUPS);
      this.cur ^= 1;
    }
    pass.end();
    this.stats.encodes++;
    return true;
  }

  dispose(): void {
    for (const t of this.state) t.destroy();
    this.paramBuf?.destroy();
    this.stepBuf?.destroy();
    this.state = [];
    this.groups = [];
  }
}

export function buildMistSim10(parent: Container3D, s: MistSimSetup): MistSimHandle {
  // `?water10MistSimDbg=1`: a fixed grid by id in class colours (read path); `=2`: class colours on the live sim
  const dbgMode = flag('water10MistSimDbg');
  const dbg = dbgMode === '1';
  const dbgCol = dbg || dbgMode === '2';
  // `?water10MistSimOnly=k`: draw class k only (0 crest, 1 shear, 2 curls, 3 droplets), for reviews
  const only = Number(flag('water10MistSimOnly') ?? -1);
  const off = flag('gpuSim') === '0';
  // sim-10: shared scheduler steps the pass (default ON; `?gpuSimMist=0` or `?slice=0` = local driver)
  const viaScheduler = SLICE.on && flag('gpuSimMist') !== '0';
  const disp: [TextureSource, TextureSource] = [display('water10MistSimPos'), display('water10MistSimVel')];

  // static params: hit (xyz, dHit), dir (jet x, z, wind x, z), fall (lip xyz, half width), sea, misc (alongW, jet speed, debug, -)
  const params = new Float32Array([
    s.hit.x, s.hit.y, s.hit.z, s.dHit,
    s.dir[0], s.dir[1], s.wind[0], s.wind[1],
    s.lip.x, s.lip.y, s.lip.z, s.halfWidth,
    s.sea[0], s.sea[1], s.sea[2], s.sea[3],
    s.alongW, s.fallV0, dbg ? 1 : 0, 0,
  ]);

  // the draw: 6,144 quads; rest positions = the corners of a box around the foot (bounds only, the vertex stage places them)
  const BOX = { x: [s.hit.x - 24, s.hit.x + 24], y: [s.hit.y - 8, s.hit.y + 18], z: [s.hit.z - 24, s.hit.z + 24] };
  const pb = new MeshBuilder();
  let corner = 0;
  const boxCorner = (): [number, number, number] => {
    const c = corner++ % 8;
    return [BOX.x[c & 1], BOX.y[(c >> 1) & 1], BOX.z[(c >> 2) & 1]];
  };
  for (let k = 0; k < MIST_SIM.n; k++) {
    pb.beginPart();
    const v0 = pb.vertexCount;
    for (const [qx, qy] of [[0, 0], [1, 0], [1, 1], [0, 1]] as const) pb.vertex(boxCorner(), [0, 0, 1], [k + qx * 0.5, qy]);
    pb.triangle(v0, v0 + 1, v0 + 2);
    pb.triangle(v0, v0 + 2, v0 + 3);
    pb.endPart();
  }
  passBitRegistry.getOrAllocate('blendedRefraction', RenderPassBit.BLENDED_REFRACTION);
  const mat = new Material3D({
    baseColor: 0xffffff,
    metallic: 0,
    roughness: 0.6,
    alphaMode: 'blend',
    doubleSided: true,
    extraBits: [mistSim10Bit, inkMaskBit],
    label: 'meadow-stream-mistsim10',
  });
  mat.disablePass('transparent');
  mat.enablePass('blendedRefraction');
  mat.state.depthMask = false;
  mat.data.smTime = new Float32Array([0, 0, Number.isFinite(only) ? only : -1, s.summer ? 1 : 0]);
  mat.data.smHit = new Float32Array([s.hit.x, s.hit.y, s.hit.z, dbgCol ? 1 : 0]);
  mat.data.smDir = new Float32Array([s.dir[0], s.dir[1], s.wind[0], s.wind[1]]);
  mat.data.smSea = new Float32Array(s.sea);
  mat.data.smLit = s.lit;
  mat.data.smShade = s.shade;
  mat.data.smRim = s.rim;
  mat.data.smUnder = s.under;
  const textures = mat.textures as Record<string, Texture>;
  textures.msPos = new Texture({ source: disp[0], label: 'water10MistSimPos' });
  textures.msVel = new Texture({ source: disp[1], label: 'water10MistSimVel' });
  registerInkMaskMaterial(mat as never);
  const mesh = new Mesh3D({ geometry: pb.toGeometry(), material: mat, castShadow: false, receiveShadow: false, label: 'meadow-stream-mistsim10', parent });
  mesh.visible = false;
  registerRefractiveMesh(mesh);

  const stats = { calls: 0, encodes: 0, gated: 0, lastTime: 0, tBuild: performance.now(), tStart: -1, tReady: -1, tSettle: -1, tCheck: -1 };
  let pass: MistSimPass | null = null;
  let status: 'idle' | 'pending' | 'ready' | 'failed' = off ? 'failed' : 'idle';
  // the capture tools await __waterTexReady before they seek: hold it until the sim is ready (or has failed), 20 s at most
  let settle: () => void = () => {};
  const settled = new Promise<void>((res) => {
    settle = () => {
      if (stats.tSettle < 0) stats.tSettle = performance.now();
      res();
    };
    if (!viaScheduler) setTimeout(settle, 20000); // gpuSimMist=1: the scheduler's ready has its own 20 s cap
  });
  if (status === 'failed') settle();
  // gpuSimMist=1: GPU_SIM.register() chains __waterTexReady itself (the scheduler's ready, 20 s cap)
  if (!viaScheduler) {
    const g = globalThis as { __waterTexReady?: Promise<void> };
    g.__waterTexReady = Promise.all([g.__waterTexReady, settled]).then(() => undefined);
  }

  const start = (): void => {
    const r = (globalThis as { __sunlit?: { engine?: { app?: { renderer?: PixiGpuRenderer } } } }).__sunlit?.engine?.app?.renderer;
    if (!r) return; // the engine handle appears after the world build; try again next frame
    if (r.name !== 'webgpu' || !r.gpu?.device || !r.texture) {
      status = 'failed';
      settle();
      return;
    }
    status = 'pending';
    stats.tStart = performance.now();
    const p = new MistSimPass(disp, params, stats);
    // optimistic: usable as soon as the synchronous creation has run. The device answers the compile and validation
    // checks only when the page submits work again (a frozen capture page may not for a minute), so waiting for them
    // would miss the first captures. A failed check turns the sim off again (zero texels read as dead).
    const fail = (why: unknown): void => {
      if (why !== null) console.warn('[water10MistSim] init failed; the compute mist stays off:', why);
      p.dispose();
      pass = null;
      status = 'failed';
      mesh.visible = false;
      settle();
    };
    const tex = r.texture;
    let check: Promise<boolean>;
    try {
      check = p.init(r.gpu.device, (src) => tex.getGpuSource(src));
    } catch (e) {
      fail(e);
      return;
    }
    if (p.created) {
      pass = p;
      status = 'ready';
      settle();
    }
    check.then(
      (ok) => {
        if (!ok) fail(null);
      },
      (e) => fail(e),
    );
  };

  // start as soon as the engine handle exists (it appears after the world build): frozen captures call update() once per
  // frame, so the async init must finish during boot, not on the first update
  let tries = 0;
  const kick = (): void => {
    if (status !== 'idle' || viaScheduler) return;
    start();
    if (status === 'idle') {
      if (++tries < 600) setTimeout(kick, 50);
      else settle();
    }
  };
  if (!viaScheduler) setTimeout(kick, 0);

  // zone gate (lead, wave 10; Neon goal-A section 4: meadowActive = overworld visible || exit pass active): dispatch only
  // while the meadow can be seen. The overworld root hides past the vestibule bend, so the sim's parent chain is the
  // test; the exit feed is checked too (today it draws only before the bend, where the overworld is still visible).
  // A skipped stretch is caught up (or re-warmed past 280 ticks) on the next active frame, so captures do not change.
  const portal = (): { feedOn?: () => boolean } | undefined => (globalThis as { __sunlitPortal?: { feedOn?: () => boolean } }).__sunlitPortal;
  const meadowActive = (): boolean => {
    for (let n: { visible: boolean; parent: unknown } | null = parent; n; n = n.parent as typeof n) {
      if (!n.visible) return portal()?.feedOn?.() === true;
    }
    return true;
  };

  // `gpuSimMist=1`: register now; the scheduler attaches, inits (synchronous part, optimistic) and steps on the look clock
  if (viaScheduler && status !== 'failed') {
    const p = new MistSimPass(disp, params, stats);
    p.activeFn = meadowActive;
    p.disabledFn = () => {
      p.dispose();
      pass = null;
      status = 'failed';
      mesh.visible = false;
    };
    // shown as soon as the pass exists: zero display texels draw as dead (collapsed) quads, and the scheduler's prerender
    // encodes the reset + warm-up before the first draw, also on a frozen page that renders without an update()
    p.readyFn = () => {
      if (status === 'failed') return;
      status = 'ready';
      if (stats.tSettle < 0) stats.tSettle = performance.now();
      mesh.visible = true;
    };
    // set before register(): with the device already attached it inits (and may fail) synchronously
    pass = p;
    status = 'pending';
    if (!GPU_SIM.register(p)) {
      pass = null;
      status = 'failed';
    }
  }
  // gpuSimMist=1: ready once the scheduler has run init()'s synchronous part; failed without a WebGPU renderer
  const syncStatus = (): typeof status => {
    if (viaScheduler && status === 'pending') {
      if (pass?.created) {
        status = 'ready';
        if (stats.tSettle < 0) stats.tSettle = performance.now();
      } else if (!GPU_SIM.isEnabled()) {
        status = 'failed';
      }
    }
    return status;
  };

  // the local driver (default): the same tick grid and reset rules as the scheduler (contract section 3)
  const W = MIST_SIM.warmTicks;
  let prevTick: number | null = null;
  const localStep = (p: MistSimPass, time: number): void => {
    const n = tickOf(time);
    if (n === prevTick) return;
    const ticks: GpuSimTicks =
      prevTick === null || n < prevTick || n - prevTick > W
        ? { time, tick: n, frac: 0, first: n - W + 1, count: W, reset: true }
        : { time, tick: n, frac: 0, first: prevTick + 1, count: n - prevTick, reset: false };
    const device = p.device!;
    const encoder = device.createCommandEncoder({ label: 'water10MistSim' });
    if (p.encode({ device, encoder, ticks })) device.queue.submit([encoder.finish()]);
    prevTick = n;
  };

  // dev handle for probes
  (globalThis as { __sunlitMistSim10?: unknown }).__sunlitMistSim10 = { mesh, status: syncStatus, params, stats, viaScheduler };

  return {
    update(time: number, droplets: boolean) {
      stats.calls++;
      stats.lastTime = time;
      if (status === 'idle') start();
      syncStatus();
      // gpuSimMist=1: droplets and the clock stay current while the scheduler is still attaching (Neon r3 #1)
      const live = status === 'ready' || (viaScheduler && status === 'pending');
      if (!live || !pass) return;
      pass.droplets = droplets ? 1 : 0;
      if (meadowActive()) {
        if (!viaScheduler) localStep(pass, time);
      } else {
        stats.gated++;
      }
      const t = mat.data.smTime as Float32Array;
      t[0] = time;
      t[1] = Math.max(0, time - Math.floor(time * 60 + 1e-6) / 60);
      mat.update();
      if (status === 'ready') mesh.visible = true;
    },
  };
}
