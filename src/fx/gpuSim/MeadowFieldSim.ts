import { BufferImageSource, Texture, TextureSource } from 'pixi.js';
import { CAMERA_BUS } from '../../director/cameraBus';
import { SLICE } from '../../look/pbr/sliceFlag';
import { sampleMeadowHeight } from '../../world/Heightfield';
import { SWIPE_RING } from '../../world/meadow/foliage/meadowGrassBit';
import { WIND, onWindTick, windGustAt } from '../../world/meadow/wind';
import { GPU_SIM } from './GpuSimScheduler';
import { createSimPipesAsync } from './simPipeAsync';
import { FIELD_MAX_EMITTERS, FIELD_RES, FIELD_SIM_WGSL, FIELD_STEP_BYTES, MF_GUST_WGSL, MF_SAMPLE_COMPUTE_WGSL } from './meadowFieldWgsl';
import { GpuSimStepRing } from './stepRing';
import type { GpuSimFrameCtx, GpuSimPass, GpuTexFn, MeadowFieldRef } from './types';

/**
 * sim-10 (WP-2A, Neon r1 B1): the 256 x 256 meadow field (frozen contract v1, section 6). Default ON in the slice;
 * `?gpuSimField=0` = off.
 * Display (rgba16float, stable for the page): R, G = bend X, Z (snails, camera wake, swipes, impulses; spring k 3.2,
 * c 2.0, tau 1.0 s), B = gust (closed-form mfGust), A = disturbance (tau 0.27 s). Footprint origin (-70, -70), 140 m.
 * Consumers: render bits declare textures ['meadowField'] + MF_BINDINGS, require meadowFieldSampleBit, and call
 * bindMeadowField(material); compute passes read ctx.meadowField. `?gpuSimDebug=1`: three tiles bottom-left.
 */

export const FIELD_ORIGIN: readonly [number, number] = [-70, -70];
export const FIELD_SPAN = 140;
export const FIELD_BOUNDS = new Float32Array([FIELD_ORIGIN[0], FIELD_ORIGIN[1], 1 / FIELD_SPAN, 1 / FIELD_SPAN]);
const WARM = 240;
const SPRING = { k: 3.2, c: 2.0, lap: 0.01 } as const;
const A_TAU = 0.27;

const flag = (name: string): string | null => (typeof location !== 'undefined' ? new URLSearchParams(location.search).get(name) : null);
const KILLED = flag('gpuSim') === '0' || flag('slice') === '0' || typeof navigator === 'undefined' || !('gpu' in navigator);
/**
 * Page constant: the field runs. DEFAULT ON in the slice (`?gpuSimField=0` or `?slice=0` = off: the shipped wind ribbons
 * and canopy bit with a 1 x 1 zero texture, no GPU work).
 */
export const FIELD_ON = !KILLED && SLICE.on && flag('gpuSimField') !== '0';
const DEBUG = FIELD_ON && flag('gpuSimDebug') === '1';

/** The one display texture (created once, never swapped or destroyed) or a 1 x 1 zero texture when the field is off. */
const displaySource: TextureSource = FIELD_ON
  ? new TextureSource({
      width: FIELD_RES,
      height: FIELD_RES,
      resolution: 1,
      format: 'rgba16float',
      storage: true,
      scaleMode: 'linear',
      addressMode: 'clamp-to-edge',
      autoGenerateMipmaps: false,
      autoGarbageCollect: false,
      label: 'gpuSimMeadowField',
    } as ConstructorParameters<typeof TextureSource>[0])
  : new BufferImageSource({
      resource: new Uint8Array(4),
      width: 1,
      height: 1,
      resolution: 1,
      format: 'rgba8unorm',
      scaleMode: 'nearest',
      autoGarbageCollect: false,
      label: 'gpuSimMeadowFieldZero',
    } as ConstructorParameters<typeof BufferImageSource>[0]);
export const MEADOW_FIELD_TEXTURE = new Texture({ source: displaySource, label: 'gpuSimMeadowField' });

type FieldMaterial = { textures: unknown; data: Record<string, unknown>; update(): void };
const bound = new Set<FieldMaterial>();
let fieldLive: 0 | 1 = 0;

/** Once per material whose bit declares textures ['meadowField'] + MF_BINDINGS (contract section 6). */
export function bindMeadowField(material: FieldMaterial): void {
  (material.textures as Record<string, Texture>).meadowField = MEADOW_FIELD_TEXTURE;
  material.data.mfBounds = FIELD_BOUNDS;
  material.data.mfInfo = new Float32Array([fieldLive, 0, 0, 0]);
  bound.add(material);
  material.update();
}

function setFieldLive(on: 0 | 1): void {
  if (fieldLive === on) return;
  fieldLive = on;
  for (const m of bound) {
    if (!m.data) {
      bound.delete(m); // a destroyed material
      continue;
    }
    (m.data.mfInfo as Float32Array)[0] = on;
    m.update();
  }
}

/** Contract section 6: mfInfo = (live, field frac s, field time s, 0) on every bound material. */
function setFieldTime(frac: number, time: number): void {
  for (const m of bound) {
    if (!m.data) {
      bound.delete(m);
      continue;
    }
    const info = m.data.mfInfo as Float32Array;
    info[1] = frac;
    info[2] = time;
    m.update();
  }
}

/** Per-tick inputs recorded in onWindTick (contract section 3). */
interface Rec {
  tick: number;
  snails: Float32Array; // x, y, z per snail
  nSnails: number;
  swipe: { t: number; x: number; y: number; z: number; yaw: number };
  prevSwipe: { t: number; x: number; y: number; z: number; yaw: number };
  trailer: boolean;
}
const REC_N = WARM + 16;
const MAX_SNAILS = 8;
const recs: Rec[] = Array.from({ length: REC_N }, () => ({
  tick: Number.NaN,
  snails: new Float32Array(MAX_SNAILS * 3),
  nSnails: 0,
  swipe: { t: -1e9, x: 0, y: 0, z: 0, yaw: 0 },
  prevSwipe: { t: -1e9, x: 0, y: 0, z: 0, yaw: 0 },
  trailer: false,
}));
const slotOf = (tick: number): Rec => recs[((tick % REC_N) + REC_N) % REC_N];
let lastRecTick = Number.NaN;
const lastSwipe = { t: -1e9, x: 0, y: 0, z: 0, yaw: 0 };
const prevSwipe = { t: -1e9, x: 0, y: 0, z: 0, yaw: 0 };

function record(_time: number, tick: number): void {
  const s = WIND.swipe;
  if (s.t !== lastSwipe.t) {
    if (s.t > lastSwipe.t) Object.assign(prevSwipe, lastSwipe);
    else prevSwipe.t = -1e9; // a reset clock (sceneTime) drops older swipes
    Object.assign(lastSwipe, s);
  }
  if (tick < lastRecTick) for (const q of recs) q.tick = Number.NaN; // a reset clock: drop the old timeline
  lastRecTick = tick;
  const r = slotOf(tick);
  r.tick = tick;
  const n = Math.min(MAX_SNAILS, WIND.snails.length);
  for (let i = 0; i < n; i++) {
    const p = WIND.snails[i];
    r.snails[i * 3] = p.x;
    r.snails[i * 3 + 1] = p.y;
    r.snails[i * 3 + 2] = p.z;
  }
  r.nSnails = n;
  Object.assign(r.swipe, lastSwipe);
  Object.assign(r.prevSwipe, prevSwipe);
  r.trailer = CAMERA_BUS.trailer;
}

/** The latest record stamped <= k (16 ticks back at most). */
function recAt(k: number): Rec | null {
  for (let j = 0; j < 16; j++) {
    const r = slotOf(k - j);
    if (r.tick === k - j) return r;
  }
  return null;
}
/** The newest record (warm-up ticks before the first record use it, at zero speed). */
function latestRec(): Rec | null {
  if (!Number.isFinite(lastRecTick)) return null;
  const r = slotOf(lastRecTick);
  return r.tick === lastRecTick ? r : null;
}
/** The latest record stamped < r.tick (for snail speed). */
function recBefore(r: Rec): Rec | null {
  for (let j = 1; j < 16; j++) {
    const q = slotOf(r.tick - j);
    if (q.tick === r.tick - j) return q;
  }
  return null;
}

const smooth = (e0: number, e1: number, x: number): number => {
  const t = Math.min(1, Math.max(0, (x - e0) / (e1 - e0)));
  return t * t * (3 - 2 * t);
};

class MeadowFieldPass implements GpuSimPass {
  readonly id = 'sim10-meadow-field';
  readonly zone = 'meadow' as const;
  readonly phase = 0 as const;
  readonly order = 0;
  readonly clock = 'scene' as const;
  readonly warmTicks = WARM;

  /**
   * Scheduler reset (seek, mode switch; Neon r2 bug 3): drop the older recorded inputs. The newest record is the state
   * just recorded for this tick (updateWind runs before the render), so it stays: the warm-up uses it at zero speed.
   */
  reset(): void {
    for (const q of recs) if (q.tick !== lastRecTick) q.tick = Number.NaN;
    prevSwipe.t = -1e9;
  }

  /** Called by the scheduler when it disables this pass (not part of the frozen interface): consumers see zero. */
  onDisabled(): void {
    this.off();
  }

  private device: GPUDevice | null = null;
  private gpuTex: GpuTexFn | null = null;
  private stepPipe: GPUComputePipeline | null = null;
  private resetPipe: GPUComputePipeline | null = null;
  private layout: GPUBindGroupLayout | null = null;
  private paramBuf: GPUBuffer | null = null;
  private ring: GpuSimStepRing | null = null;
  private state: GPUTexture[] = [];
  private groups: GPUBindGroup[] = [];
  private dispTex: GPUTexture | null = null;
  private cur = 0;
  private ref: MeadowFieldRef | null = null;
  private sampler: GPUSampler | null = null;
  readonly dbg = { emitters: 0, steps: 0, lastTick: 0, seed: 0 };
  /** Debug readback hook (set by the debug view). */
  onEncoded: ((enc: GPUCommandEncoder, disp: GPUTexture, steps: number) => void) | null = null;

  /** Synchronous creation (a throw reaches the scheduler; the error scope is popped either way), then the async check. */
  init(device: GPUDevice, gpuTex: GpuTexFn): Promise<boolean> {
    this.device = device;
    this.gpuTex = gpuTex;
    const C = GPUShaderStage.COMPUTE;
    device.pushErrorScope('validation');
    let module: GPUShaderModule;
    let pipeLayout: GPUPipelineLayout;
    let scope: Promise<GPUError | null>;
    try {
      module = device.createShaderModule({ label: 'sim10MeadowField', code: FIELD_SIM_WGSL });
      this.layout = device.createBindGroupLayout({
        label: 'sim10MeadowField',
        entries: [
          { binding: 0, visibility: C, buffer: { type: 'uniform' } },
          { binding: 1, visibility: C, buffer: { type: 'uniform', hasDynamicOffset: true, minBindingSize: FIELD_STEP_BYTES } },
          { binding: 2, visibility: C, texture: { sampleType: 'unfilterable-float', viewDimension: '2d' } },
          { binding: 3, visibility: C, texture: { sampleType: 'unfilterable-float', viewDimension: '2d' } },
          { binding: 4, visibility: C, storageTexture: { access: 'write-only', format: 'rgba32float', viewDimension: '2d' } },
          { binding: 5, visibility: C, storageTexture: { access: 'write-only', format: 'rgba32float', viewDimension: '2d' } },
          { binding: 6, visibility: C, storageTexture: { access: 'write-only', format: 'rgba16float', viewDimension: '2d' } },
        ],
      });
      pipeLayout = device.createPipelineLayout({ label: 'sim10MeadowField', bindGroupLayouts: [this.layout] });
      const params = new Float32Array([...FIELD_BOUNDS, SPRING.k, SPRING.c, 1 / 60, SPRING.lap, A_TAU, FIELD_RES, 0, 0]);
      this.paramBuf = device.createBuffer({ label: 'sim10MeadowFieldParams', size: params.byteLength, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
      device.queue.writeBuffer(this.paramBuf, 0, params);
      this.ring = new GpuSimStepRing(device, WARM + 4, 768, 'sim10MeadowFieldStep', FIELD_STEP_BYTES);
      for (let i = 0; i < 4; i++) {
        this.state.push(
          device.createTexture({
            label: `sim10MeadowFieldState${i}`,
            size: [FIELD_RES, FIELD_RES],
            format: 'rgba32float',
            usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING,
          }),
        );
      }
      this.sampler = device.createSampler({ label: 'sim10MeadowFieldSampler', magFilter: 'linear', minFilter: 'linear', addressModeU: 'clamp-to-edge', addressModeV: 'clamp-to-edge' });
      this.buildGroups();
    } finally {
      scope = device.popErrorScope().catch(() => null);
    }
    const pipesP = createSimPipesAsync(device, pipeLayout, module, 'sim10MeadowFieldStep', 'mfStep', 'sim10MeadowFieldReset', 'mfReset');
    GPU_SIM.publishMeadowField(this.ref);
    setFieldLive(1);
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
      console.warn('[sim10 field] WGSL errors:', errs.map((m) => `${m.lineNum}:${m.linePos} ${m.message}`).join(' | '));
      await scope;
      this.off();
      return false;
    }
    const err = await scope;
    if (err) {
      console.warn('[sim10 field] validation error:', err.message);
      this.off();
      return false;
    }
    try {
      const pipes = await pipesP;
      this.stepPipe = pipes.stepPipe;
      this.resetPipe = pipes.resetPipe;
    } catch (e) {
      console.warn('[sim10 field] compute pipeline error:', e);
      this.off();
      return false;
    }
    return true;
  }

  private off(): void {
    setFieldLive(0);
    GPU_SIM.publishMeadowField(null);
  }

  /** [0] reads pair A (0, 1), writes pair B (2, 3); [1] the reverse. Both write the display. */
  private buildGroups(): void {
    const device = this.device!;
    this.dispTex = this.gpuTex!(displaySource);
    const s = this.state.map((t) => t.createView());
    const d = this.dispTex.createView();
    const group = (i0: number, i1: number, o0: number, o1: number): GPUBindGroup =>
      device.createBindGroup({
        label: 'sim10MeadowField',
        layout: this.layout!,
        entries: [
          { binding: 0, resource: { buffer: this.paramBuf! } },
          { binding: 1, resource: { buffer: this.ring!.buffer, offset: 0, size: FIELD_STEP_BYTES } },
          { binding: 2, resource: s[i0] },
          { binding: 3, resource: s[i1] },
          { binding: 4, resource: s[o0] },
          { binding: 5, resource: s[o1] },
          { binding: 6, resource: d },
        ],
      });
    this.groups = [group(0, 1, 2, 3), group(2, 3, 0, 1)];
    this.ref = { view: this.dispTex.createView(), sampler: this.sampler!, bounds: FIELD_BOUNDS, version: (this.ref?.version ?? 0) + 1 };
  }

  /** Fill slot i with tick k's header and emitters (Neon r1 B1.3). */
  private fill(i: number, k: number, seed: number, ctx: GpuSimFrameCtx): void {
    const ring = this.ring!;
    const o = ring.word(i);
    const f = ring.f32;
    const n0 = o + 8;
    let n = 0;
    const put = (x: number, z: number, r: number, force: number, dx: number, dz: number, kind: number, aGain: number): void => {
      if (n >= FIELD_MAX_EMITTERS) return;
      const q = n0 + n * 8;
      f[q] = x;
      f[q + 1] = z;
      f[q + 2] = r;
      f[q + 3] = force;
      f[q + 4] = dx;
      f[q + 5] = dz;
      f[q + 6] = kind;
      f[q + 7] = aGain;
      n++;
    };
    const tSec = k / 60;
    const exact = recAt(k);
    const rec = exact ?? latestRec();
    // snails (kind 0): R 1.35, F 3.0, A 1.4 x speed (Neon r2: F / k = 0.94, off the 1.0 clamp)
    if (rec) {
      const prev = exact ? recBefore(rec) : null;
      for (let s = 0; s < rec.nSnails; s++) {
        const x = rec.snails[s * 3];
        const z = rec.snails[s * 3 + 2];
        let vx = 0;
        let vz = 0;
        if (prev && prev.nSnails > s) {
          const dtp = (rec.tick - prev.tick) / 60;
          vx = (x - prev.snails[s * 3]) / dtp;
          vz = (z - prev.snails[s * 3 + 2]) / dtp;
        }
        const spd = Math.hypot(vx, vz);
        const hx = spd > 0.02 ? vx / spd : 0;
        const hz = spd > 0.02 ? vz / spd : 0;
        put(x, z, 1.35, 3.0, hx, hz, 0, 1.4 * Math.min(1, Math.max(0.25, spd / 0.35)));
      }
    }
    // camera wake (kind 1 slipstream, kind 2 free-play feet)
    // camAt falls back to the bus now (same arrays) for ticks the ring lacks (a warm-up after a seek): extrapolate the
    // last 1.5 s back along the velocity, skip older ticks (no 240-tick pile-up at one point)
    const cam = ctx.camAt(k);
    const back = cam.pos === CAMERA_BUS.pos ? (ctx.sceneTick - k) / 60 : 0;
    const cx = cam.pos[0] - cam.vel[0] * back;
    const cy = cam.pos[1] - cam.vel[1] * back;
    const cz = cam.pos[2] - cam.vel[2] * back;
    const alt = cy - sampleMeadowHeight(cx, cz);
    if (back <= 1.5 && alt >= -0.5 && alt < 3.0) {
      const hW = 1 - smooth(1.2, 3.0, alt);
      const spd = Math.hypot(cam.vel[0], cam.vel[2]);
      if (spd > 0.05) {
        const r = 2.6 * (0.75 + 0.25 * Math.min(1, spd / 10));
        put(cx, cz, r, 7.5 * hW * Math.min(1.25, spd / 8), cam.vel[0] / spd, cam.vel[2] / spd, 1, 3.4 * hW * Math.min(1.3, spd / 8));
      }
      // free-play feet: the recorded mode for a recorded tick, the mode now for a warm-up tick
      if (!(exact ? exact.trailer : CAMERA_BUS.trailer) && alt < 2.2) put(cx, cz, 1.5, 3.8 * hW, 0, 0, 2, 0);
    }
    // swipes (kind 3): the SWIPE_RING geometry of the grass, aged on this tick
    if (rec) {
      for (const S of [rec.swipe, rec.prevSwipe]) {
        const age = tSec - S.t;
        if (!(age >= 0 && age < SWIPE_RING.life)) continue;
        if (Math.abs(S.y - 1.7 - sampleMeadowHeight(S.x, S.z)) > 3) continue;
        const u = Math.min(1, Math.max(0, age / SWIPE_RING.grow));
        const r = SWIPE_RING.r0 + SWIPE_RING.reach * (1 - (1 - u) * (1 - u));
        const env = smooth(0, 0.06, age) * (1 - smooth(0.35, SWIPE_RING.life, age));
        put(S.x - Math.sin(S.yaw) * SWIPE_RING.ahead, S.z - Math.cos(S.yaw) * SWIPE_RING.ahead, r, 12 * env, -Math.sin(S.yaw), -Math.cos(S.yaw), 3, 5.5 * env);
      }
    }
    // impulses kind 0 (kind 4 here): radial
    for (const imp of ctx.impulsesAt(k)) {
      if (imp.kind !== 0) continue;
      put(imp.pos[0], imp.pos[2], imp.radius, Math.min(imp.strength, 15) * 1.2, 0, 0, 4, 1.0);
    }
    const iv = ring.i32;
    iv[o] = k;
    iv[o + 1] = n;
    ring.u32[o + 2] = seed >>> 0;
    iv[o + 3] = 0;
    f[o + 4] = tSec;
    f[o + 5] = (k - 1) / 60;
    f[o + 6] = 0;
    f[o + 7] = 0;
    this.dbg.emitters = n;
  }

  encode(ctx: GpuSimFrameCtx): boolean {
    try {
      return this.encodeInner(ctx);
    } catch (err) {
      this.off();
      throw err;
    }
  }

  private encodeInner(ctx: GpuSimFrameCtx): boolean {
    if (!this.stepPipe || !this.resetPipe) return false;
    if (ctx.gpuTex(displaySource) !== this.dispTex) this.buildGroups();
    if (fieldLive === 0) setFieldLive(1);
    const t = ctx.ticks;
    const count = Math.min(t.count, this.ring!.capacity);
    if (count === 0 && !t.reset) {
      GPU_SIM.publishMeadowField(this.ref);
      return false;
    }
    const first = t.first + (t.count - count);
    for (let i = 0; i < count; i++) this.fill(i, first + i, ctx.seed, ctx);
    this.ring!.flush(ctx.device, count);
    const pass = ctx.encoder.beginComputePass({ label: 'sim10MeadowField' });
    if (t.reset) {
      pass.setPipeline(this.resetPipe!);
      pass.setBindGroup(0, this.groups[1], [this.ring!.offset(0)]);
      pass.dispatchWorkgroups(FIELD_RES / 8, FIELD_RES / 8);
      this.cur = 0;
    }
    pass.setPipeline(this.stepPipe!);
    for (let i = 0; i < count; i++) {
      pass.setBindGroup(0, this.groups[this.cur], [this.ring!.offset(i)]);
      pass.dispatchWorkgroups(FIELD_RES / 8, FIELD_RES / 8);
      this.cur ^= 1;
    }
    pass.end();
    this.dbg.steps += count;
    this.dbg.lastTick = t.tick;
    this.dbg.seed = ctx.seed;
    this.onEncoded?.(ctx.encoder, this.dispTex!, count);
    GPU_SIM.publishMeadowField(this.ref);
    setFieldTime(t.frac, t.time);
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

const fieldPass = FIELD_ON ? new MeadowFieldPass() : null;
(globalThis as { __sunlitField?: unknown }).__sunlitField = { on: FIELD_ON, pass: fieldPass, live: () => fieldLive, bounds: FIELD_BOUNDS, twinCheck, sampleCheck };

/** CPU twin check (Neon r1 B2 bar: < 1e-4): mfGust on the GPU at 16 points and times vs windGustAt. */
async function twinCheck(): Promise<{ n: number; maxErr: number; worst: number[] } | null> {
  const device = fieldPass?.['device'];
  if (!device) return null;
  const N = 16;
  const pts = new Float32Array(N * 4);
  for (let i = 0; i < N; i++) {
    pts[i * 4] = -60 + ((i * 37) % 120) + 0.37 * i;
    pts[i * 4 + 1] = -55 + ((i * 53) % 110) - 0.21 * i;
    pts[i * 4 + 2] = [0, 0.05, 2.82, 6.42, 8.62, 11.4, 30, 41.7][i % 8] + 0.013 * i;
  }
  const code = MF_GUST_WGSL + `
@group(0) @binding(0) var<storage, read> tcIn: array<vec4<f32>, ${N}>;
@group(0) @binding(1) var<storage, read_write> tcOut: array<f32, ${N}>;
@compute @workgroup_size(${N})
fn tcMain(@builtin(local_invocation_index) i: u32) {
  tcOut[i] = mfGust(tcIn[i].xy, tcIn[i].z);
}
`;
  const module = device.createShaderModule({ label: 'sim10TwinCheck', code });
  const pipe = device.createComputePipeline({ label: 'sim10TwinCheck', layout: 'auto', compute: { module, entryPoint: 'tcMain' } });
  const inBuf = device.createBuffer({ size: pts.byteLength, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
  const outBuf = device.createBuffer({ size: N * 4, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
  const readBuf = device.createBuffer({ size: N * 4, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
  device.queue.writeBuffer(inBuf, 0, pts);
  const enc = device.createCommandEncoder({ label: 'sim10TwinCheck' });
  const cp = enc.beginComputePass();
  cp.setPipeline(pipe);
  cp.setBindGroup(0, device.createBindGroup({ layout: pipe.getBindGroupLayout(0), entries: [{ binding: 0, resource: { buffer: inBuf } }, { binding: 1, resource: { buffer: outBuf } }] }));
  cp.dispatchWorkgroups(1);
  cp.end();
  enc.copyBufferToBuffer(outBuf, 0, readBuf, 0, N * 4);
  device.queue.submit([enc.finish()]);
  await readBuf.mapAsync(GPUMapMode.READ);
  const gpu = new Float32Array(readBuf.getMappedRange().slice(0));
  readBuf.unmap();
  inBuf.destroy();
  outBuf.destroy();
  readBuf.destroy();
  let maxErr = 0;
  let worst: number[] = [];
  for (let i = 0; i < N; i++) {
    const cpu = windGustAt(pts[i * 4], pts[i * 4 + 1], pts[i * 4 + 2]);
    const e = Math.abs(cpu - gpu[i]);
    if (e >= maxErr) {
      maxErr = e;
      worst = [pts[i * 4], pts[i * 4 + 1], pts[i * 4 + 2], cpu, gpu[i]];
    }
  }
  return { n: N, maxErr, worst };
}
/** Compute-consumer check (contract section 6): MF_SAMPLE_COMPUTE_WGSL compiled with the documented bindings, run
 * on the published ref at an 8 x 8 grid; returns the compile messages and the max |channel| it read. */
async function sampleCheck(): Promise<{ messages: string[]; n: number; maxAbs: number[] } | null> {
  const device = fieldPass?.['device'];
  const ref = fieldPass?.['ref'];
  if (!device || !ref) return null;
  const N = 64;
  const code = MF_SAMPLE_COMPUTE_WGSL + `
@group(0) @binding(0) var meadowFieldTex: texture_2d<f32>;
@group(0) @binding(1) var meadowFieldSamp: sampler;
@group(0) @binding(2) var<uniform> scBounds: vec4<f32>;
@group(0) @binding(3) var<storage, read_write> scOut: array<vec4<f32>, ${N}>;
@compute @workgroup_size(${N})
fn scMain(@builtin(local_invocation_index) i: u32) {
  let p = vec2<f32>(-60.0 + f32(i % 8u) * 17.0, -60.0 + f32(i / 8u) * 17.0);
  scOut[i] = mfSampleC(p, scBounds);
}
`;
  const module = device.createShaderModule({ label: 'sim10SampleCheck', code });
  const messages = (await module.getCompilationInfo()).messages.map((m) => `${m.type}: ${m.message}`);
  const pipe = device.createComputePipeline({ label: 'sim10SampleCheck', layout: 'auto', compute: { module, entryPoint: 'scMain' } });
  const uBuf = device.createBuffer({ size: 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
  const outBuf = device.createBuffer({ size: N * 16, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
  const readBuf = device.createBuffer({ size: N * 16, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
  device.queue.writeBuffer(uBuf, 0, new Float32Array(ref.bounds));
  const enc = device.createCommandEncoder({ label: 'sim10SampleCheck' });
  const cp = enc.beginComputePass();
  cp.setPipeline(pipe);
  cp.setBindGroup(
    0,
    device.createBindGroup({
      layout: pipe.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: ref.view },
        { binding: 1, resource: ref.sampler },
        { binding: 2, resource: { buffer: uBuf } },
        { binding: 3, resource: { buffer: outBuf } },
      ],
    }),
  );
  cp.dispatchWorkgroups(1);
  cp.end();
  enc.copyBufferToBuffer(outBuf, 0, readBuf, 0, N * 16);
  device.queue.submit([enc.finish()]);
  await readBuf.mapAsync(GPUMapMode.READ);
  const v = new Float32Array(readBuf.getMappedRange().slice(0));
  readBuf.unmap();
  uBuf.destroy();
  outBuf.destroy();
  readBuf.destroy();
  const maxAbs = [0, 0, 0, 0];
  for (let i = 0; i < N * 4; i++) maxAbs[i % 4] = Math.max(maxAbs[i % 4], Math.abs(v[i]));
  return { messages, n: N, maxAbs };
}
if (fieldPass) {
  onWindTick(record);
  if (!GPU_SIM.register(fieldPass)) fieldPass.dbg.seed = -1;
  if (DEBUG) startDebugView(fieldPass);
}
// dev check: the first render consumer (loads only with the flag; works with the field on or off)
if (flag('gpuSimProbe') === '1') void import('./fieldProbeMesh');

/** `?gpuSimDebug=1`: bend / gust / disturbance tiles bottom-left, refreshed ~4 times a second (readback). */
function startDebugView(pass: MeadowFieldPass): void {
  const W = FIELD_RES;
  const canvas = document.createElement('canvas');
  canvas.width = W * 4;
  canvas.height = W + 16;
  canvas.style.cssText = 'position:fixed;left:8px;bottom:8px;z-index:9999;pointer-events:none;border:1px solid #fff;image-rendering:pixelated;background:#000';
  document.body.appendChild(canvas);
  const g = canvas.getContext('2d')!;
  const img = g.createImageData(W * 3, W);
  let buf: GPUBuffer | null = null;
  let busy = false;
  let lastAt = 0;
  let stepsSince = 0;
  let waiters: Array<(tick: number) => void> = [];
  const api = (globalThis as { __sunlitField?: Record<string, unknown> }).__sunlitField;
  if (api) {
    api.drawnTick = -1;
    /** Resolves with the tick of the next tile draw (captures wait on it before a screenshot). */
    api.nextDraw = (): Promise<number> => new Promise((res) => waiters.push(res));
  }
  const half = (h: number): number => {
    const s = h & 0x8000 ? -1 : 1;
    const e = (h >> 10) & 0x1f;
    const m = h & 0x3ff;
    if (e === 0) return s * m * 2 ** -24;
    if (e === 31) return m ? Number.NaN : s * Infinity;
    return s * (1 + m / 1024) * 2 ** (e - 15);
  };
  const ramp = (stops: number[][], x: number): number[] => {
    const t = Math.min(0.9999, Math.max(0, x)) * (stops.length - 1);
    const i = Math.floor(t);
    const u = t - i;
    return [0, 1, 2].map((c) => stops[i][c] + (stops[i + 1][c] - stops[i][c]) * u);
  };
  const GUST = [
    [10, 18, 60],
    [20, 120, 130],
    [240, 200, 60],
    [255, 250, 210],
  ];
  const DIST = [
    [0, 0, 0],
    [230, 110, 30],
    [255, 240, 200],
  ];
  // The readback runs in its own submit after the frame (a microtask after the scheduler's submit), so it always
  // copies the newest state; a waiter is served only by a copy that starts after it registered.
  let dirty = false;
  const kick = (): void => {
    if (busy || !dirty) return;
    const now = performance.now();
    if (now - lastAt < 250 && stepsSince < 6 && waiters.length === 0) return;
    const device = pass['device'];
    const disp = pass['dispTex'];
    if (!device || !disp) return;
    dirty = false;
    stepsSince = 0;
    lastAt = now;
    busy = true;
    const drawTick = pass.dbg.lastTick;
    const served = waiters;
    waiters = [];
    buf ??= device.createBuffer({ label: 'sim10FieldDebug', size: W * W * 8, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
    const enc = device.createCommandEncoder({ label: 'sim10FieldDebug' });
    enc.copyTextureToBuffer({ texture: disp }, { buffer: buf, bytesPerRow: W * 8 }, [W, W]);
    device.queue.submit([enc.finish()]);
    void buf.mapAsync(GPUMapMode.READ).then(
      () => {
        const u = new Uint16Array(buf!.getMappedRange());
        let nan = 0;
        let maxBend = 0;
        let sumGust = 0;
        let maxA = 0;
        for (let y = 0; y < W; y++) {
          for (let x = 0; x < W; x++) {
            const i = (y * W + x) * 4;
            const bx = half(u[i]);
            const bz = half(u[i + 1]);
            const gu = half(u[i + 2]);
            const a = half(u[i + 3]);
            if (!(Number.isFinite(bx) && Number.isFinite(bz) && Number.isFinite(gu) && Number.isFinite(a))) nan++;
            const bl = Math.hypot(bx, bz);
            if (bl > maxBend) maxBend = bl;
            sumGust += gu;
            if (a > maxA) maxA = a;
            const o = (y * W * 3 + x) * 4;
            const mag = Math.min(1, bl * 1.5);
            const hue = (Math.atan2(bz, bx) / (2 * Math.PI) + 1) % 1;
            for (let c = 0; c < 3; c++) img.data[o + c] = Math.round(255 * mag * (0.5 + 0.5 * Math.cos(2 * Math.PI * (hue + c / 3))));
            img.data[o + 3] = 255;
            let gc = ramp(GUST, gu);
            if (Math.abs(gu - 0.5) < 0.006 || Math.abs(gu - 0.8) < 0.006) gc = [255, 255, 255];
            const o2 = o + W * 4;
            for (let c = 0; c < 3; c++) img.data[o2 + c] = gc[c];
            img.data[o2 + 3] = 255;
            const dc = ramp(DIST, a);
            const o3 = o + W * 8;
            for (let c = 0; c < 3; c++) img.data[o3 + c] = dc[c];
            img.data[o3 + 3] = 255;
          }
        }
        buf!.unmap();
        g.putImageData(img, 0, 0);
        // 4th tile: the bend around the camera at 4x (35 m across), so snail partings and the wake read
        const toPx = (v: number, o: number): number => ((v - o) / FIELD_SPAN) * W;
        const cpx = Math.min(W - 32, Math.max(32, toPx(CAMERA_BUS.pos[0], FIELD_ORIGIN[0])));
        const cpy = Math.min(W - 32, Math.max(32, toPx(CAMERA_BUS.pos[2], FIELD_ORIGIN[1])));
        g.imageSmoothingEnabled = false;
        g.drawImage(canvas, cpx - 32, cpy - 32, 64, 64, W * 3, 0, W, W);
        const ring = (x: number, z: number, col: string, zoom: boolean): void => {
          let px = toPx(x, FIELD_ORIGIN[0]);
          let py = toPx(z, FIELD_ORIGIN[1]);
          let r = 3;
          if (zoom) {
            px = W * 3 + (px - (cpx - 32)) * 4;
            py = (py - (cpy - 32)) * 4;
            r = 6;
            if (px < W * 3 || px > W * 4 || py < 0 || py > W) return;
          }
          g.strokeStyle = col;
          g.lineWidth = 1;
          g.strokeRect(px - r, py - r, 2 * r, 2 * r);
        };
        for (const zoom of [false, true]) {
          for (const sn of WIND.snails) ring(sn.x, sn.z, '#fff', zoom);
          ring(CAMERA_BUS.pos[0], CAMERA_BUS.pos[2], '#f0f', zoom);
        }
        const meanGust = sumGust / (W * W);
        g.fillStyle = '#000';
        g.fillRect(0, W, W * 4, 16);
        g.fillStyle = '#fff';
        g.font = '11px monospace';
        g.fillText(
          `tick ${drawTick} seed ${pass.dbg.seed} emit ${pass.dbg.emitters} |b|max ${maxBend.toFixed(2)} gust ${meanGust.toFixed(2)} Amax ${maxA.toFixed(2)} nan ${nan}   bend | gust | disturbance | bend x4 at camera`,
          4,
          W + 12,
        );
        busy = false;
        if (api) {
          api.drawnTick = drawTick;
          api.tileStats = { tick: drawTick, maxBend, meanGust, maxA, nan };
        }
        for (const f of served) f(drawTick);
        kick();
      },
      () => {
        busy = false;
        for (const f of served) f(-1);
      },
    );
  };
  pass.onEncoded = (_enc, _disp, steps) => {
    stepsSince += steps;
    dirty = true;
    queueMicrotask(kick);
  };
}
