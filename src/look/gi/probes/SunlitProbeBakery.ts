import type { Container3D } from '@pixi/3d';
import { TextureSource, type WebGPURenderer } from 'pixi.js';
import { SUN_DIR, TOON_FILL } from '../../palette';
import { BAKE_MAX_LIGHTS, BAKE_PARAMS_BYTES, buildBakeWgsl } from './probeBakeWgsl';
import { PROBE_ATLAS, PROBE_DUNGEON, PROBE_MEADOW, PROBE_ZONE_Y } from './probeGrid';
import { buildProbeScene, HMAP_DIMS, VOX_DUNGEON, VOX_MEADOW, VOX_TOTAL } from './probeVoxels';

/**
 * Probe bakery (owner: lighting, wave 5 M2): voxelizes the live scene (probeVoxels.ts) and bakes the probe atlases
 * once, on the GPU, in its own command buffers before the frame that triggers it (WebGPU queue order: that frame and
 * every later one see the result). No temporal state: the same scene bakes the same atlases.
 * The atlases exist from module load (materials can bind them before the bake; they read zero until then).
 */

const atlas = (label: string): TextureSource =>
  new TextureSource({
    width: PROBE_ATLAS.width,
    height: PROBE_ATLAS.height,
    resolution: 1,
    format: 'rgba16float',
    storage: true,
    scaleMode: 'linear',
    addressMode: 'clamp-to-edge',
    autoGenerateMipmaps: false,
    label,
  } as ConstructorParameters<typeof TextureSource>[0]);

/** Row bands: L0 (bounce rgb, t0), L1 (bounce tilt k, escape fraction), L2 (visibility tilt kv, traced flag). */
export const giProbeAtlas = atlas('giProbeAtlas');

export interface ProbeBakeStats {
  cpuMs: number;
  voxelMs: number;
  gpuMs: number;
  meshes: number;
  tris: number;
  points: number;
  lights: number;
  sun: boolean;
  skipped: string[];
  list: string[];
  leafVox: number;
  leafTau: number[];
  emissive: [number, number];
  /** Set by `rebake()`: GPU time of a bake submitted while the page is idle (submit -> onSubmittedWorkDone). */
  idleGpuMs?: number;
}

let stats: ProbeBakeStats | null = null;
let pending: Promise<ProbeBakeStats> | null = null;
let submitted = false;
let pendingFlush: (() => void) | null = null;

export function flushProbeBake(): void {
  pendingFlush?.();
}

export function probeBakeStats(): ProbeBakeStats | null {
  return stats;
}
/** True once the bake is on the GPU queue (every later frame sees it). */
/** The device and the atlas texture once a bake has started (the control-row writer in probeLook.ts uses them). */
export function probeGpu(): { device: GPUDevice; atlas: GPUTexture } | null {
  if (!last) return null;
  const r = last.renderer;
  return { device: r.gpu.device, atlas: r.texture.getGpuSource(giProbeAtlas) as GPUTexture };
}
export function probesBaked(): boolean {
  return submitted;
}

function storageBuffer(device: GPUDevice, data: ArrayBufferView, label: string): GPUBuffer {
  const size = Math.max(16, Math.ceil(data.byteLength / 16) * 16);
  const buf = device.createBuffer({ label, size, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST, mappedAtCreation: true });
  new Uint8Array(buf.getMappedRange()).set(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
  buf.unmap();
  return buf;
}

let last: { renderer: WebGPURenderer; root: Container3D } | null = null;

interface ProbeBakePipes {
  layout: GPUBindGroupLayout;
  pTerrain: GPUComputePipeline;
  pDirect: [GPUComputePipeline, GPUComputePipeline];
  pProbes: [GPUComputePipeline, GPUComputePipeline];
}

const PROBE_PIPES = new WeakMap<GPUDevice, ProbeBakePipes>();
const PROBE_PIPES_PENDING = new WeakMap<GPUDevice, Promise<ProbeBakePipes | null>>();

function createProbeBakeLayout(device: GPUDevice): GPUBindGroupLayout {
  const C = GPUShaderStage.COMPUTE;
  return device.createBindGroupLayout({
    label: 'probeBake',
    entries: [
      { binding: 0, visibility: C, buffer: { type: 'uniform' } },
      { binding: 1, visibility: C, buffer: { type: 'read-only-storage' } },
      { binding: 2, visibility: C, buffer: { type: 'read-only-storage' } },
      { binding: 3, visibility: C, buffer: { type: 'read-only-storage' } },
      { binding: 4, visibility: C, buffer: { type: 'read-only-storage' } },
      { binding: 5, visibility: C, buffer: { type: 'storage' } },
      { binding: 6, visibility: C, buffer: { type: 'storage' } },
      { binding: 7, visibility: C, storageTexture: { access: 'write-only', format: 'rgba16float', viewDimension: '2d' } },
      { binding: 9, visibility: C, buffer: { type: 'uniform' } },
    ],
  });
}

/**
 * Asynchronously precompiles all 5 probe-bake compute pipelines in parallel right after device creation
 * so `bakeProbes()` reuses cached pipelines with zero synchronous GPU-main-thread stalls.
 */
export function precompileProbeBakeAsync(device: GPUDevice): Promise<ProbeBakePipes | null> {
  const cached = PROBE_PIPES.get(device);
  if (cached) return Promise.resolve(cached);
  const inflight = PROBE_PIPES_PENDING.get(device);
  if (inflight) return inflight;
  if (typeof device.createComputePipelineAsync !== 'function') return Promise.resolve(null);

  const layout = createProbeBakeLayout(device);
  const mod0 = device.createShaderModule({ label: 'probeBake:0', code: buildBakeWgsl(0) });
  const mod1 = device.createShaderModule({ label: 'probeBake:1', code: buildBakeWgsl(1) });
  const pipeLayout = device.createPipelineLayout({ bindGroupLayouts: [layout] });
  const make = (entryPoint: string, zone: 0 | 1): Promise<GPUComputePipeline> =>
    device.createComputePipelineAsync({
      label: `probeBake:${entryPoint}:${zone}`,
      layout: pipeLayout,
      compute: { module: zone === 0 ? mod0 : mod1, entryPoint },
    });

  const job = Promise.all([
    make('bakeTerrainSun', 0),
    make('bakeDirect', 0),
    make('bakeDirect', 1),
    make('bakeProbes', 0),
    make('bakeProbes', 1),
  ])
    .then(([pTerrain, d0, d1, p0, p1]): ProbeBakePipes => {
      const pipes: ProbeBakePipes = { layout, pTerrain, pDirect: [d0, d1], pProbes: [p0, p1] };
      PROBE_PIPES.set(device, pipes);
      return pipes;
    })
    .catch(() => null);
  PROBE_PIPES_PENDING.set(device, job);
  return job;
}

/**
 * Bakes the same scene again (console / timing jobs): the result is identical; the returned stats carry the GPU time
 * measured with nothing else in flight.
 */
export async function rebakeProbes(): Promise<ProbeBakeStats | null> {
  if (!last) return null;
  flushProbeBake();
  await last.renderer.gpu.device.queue.onSubmittedWorkDone();
  pending = null;
  const t = performance.now();
  const s = await bakeProbes(last.renderer, last.root, { paced: false });
  s.idleGpuMs = +(performance.now() - t - s.cpuMs).toFixed(1);
  return s;
}

/** Bakes once (later calls return the same promise). Call it before a render, after the worlds are built. */
export function bakeProbes(
  renderer: WebGPURenderer,
  root: Container3D,
  opts?: { paced?: boolean },
): Promise<ProbeBakeStats> {
  if (pending) return pending;
  last = { renderer, root };
  const t0 = performance.now();
  const scene = buildProbeScene(root);
  const device = renderer.gpu.device;

  // params
  const pbuf = new ArrayBuffer(BAKE_PARAMS_BYTES);
  const pf = new Float32Array(pbuf);
  const pu = new Uint32Array(pbuf);
  pf.set([SUN_DIR[0], SUN_DIR[1], SUN_DIR[2], scene.sun ? 1 : 0], 0);
  const sc = scene.sun?.color ?? [0, 0, 0];
  pf.set([sc[0], sc[1], sc[2], scene.hMax + 0.25], 4);
  const fm = TOON_FILL.meadow;
  const fd = TOON_FILL.dungeon;
  const avg = (s: readonly number[], g: readonly number[]): number[] =>
    [0, 1, 2].map((k) => 0.5 * (s[k] * s[3] + g[k] * g[3])).concat(0);
  pf.set(avg(fm.sky, fm.ground), 8);
  pf.set(avg(fd.sky, fd.ground), 12);
  pf[11] = scene.yTop[0] + 0.25;
  pf[15] = scene.yTop[1] + 0.25;
  const lights = scene.lights.filter((l) => l.pos[1] < PROBE_ZONE_Y).slice(0, BAKE_MAX_LIGHTS);
  pu.set([lights.length, 0, 0, 0], 16);
  lights.forEach((l, i) => {
    pf.set([l.pos[0], l.pos[1], l.pos[2], l.range], 20 + i * 4);
    pf.set([l.color[0], l.color[1], l.color[2], 0], 20 + BAKE_MAX_LIGHTS * 4 + i * 4);
  });
  const paramBuf = device.createBuffer({ label: 'probeBakeParams', size: BAKE_PARAMS_BYTES, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
  device.queue.writeBuffer(paramBuf, 0, pbuf);

  const voxBuf = storageBuffer(device, scene.voxels, 'probeVox');
  const emisBuf = storageBuffer(device, scene.emission, 'probeEmis');
  const hBuf = storageBuffer(device, scene.heights, 'probeHeights');
  const gaBuf = storageBuffer(device, scene.groundAlbedo, 'probeGroundAlb');
  const directBuf = device.createBuffer({ label: 'probeDirect', size: VOX_TOTAL * 16, usage: GPUBufferUsage.STORAGE });
  const tsunBuf = device.createBuffer({ label: 'probeTerrainSun', size: HMAP_DIMS[0] * HMAP_DIMS[1] * 4, usage: GPUBufferUsage.STORAGE });

  const atlasTex = renderer.texture.getGpuSource(giProbeAtlas) as GPUTexture;

  let pipes = PROBE_PIPES.get(device);
  if (!pipes) {
    const layout = createProbeBakeLayout(device);
    const mod0 = device.createShaderModule({ label: 'probeBake:0', code: buildBakeWgsl(0) });
    const mod1 = device.createShaderModule({ label: 'probeBake:1', code: buildBakeWgsl(1) });
    const pipeLayout = device.createPipelineLayout({ bindGroupLayouts: [layout] });
    const pipe = (entryPoint: string, zone: 0 | 1): GPUComputePipeline =>
      device.createComputePipeline({
        label: `probeBake:${entryPoint}:${zone}`,
        layout: pipeLayout,
        compute: { module: zone === 0 ? mod0 : mod1, entryPoint },
      });
    pipes = {
      layout,
      pTerrain: pipe('bakeTerrainSun', 0),
      pDirect: [pipe('bakeDirect', 0), pipe('bakeDirect', 1)],
      pProbes: [pipe('bakeProbes', 0), pipe('bakeProbes', 1)],
    };
    PROBE_PIPES.set(device, pipes);
  }
  const { layout, pTerrain, pDirect, pProbes } = pipes;

  const atlasView = atlasTex.createView();
  const temp: GPUBuffer[] = [paramBuf, voxBuf, emisBuf, hBuf, gaBuf, directBuf, tsunBuf];
  const group = (row: number): GPUBindGroup => {
    const cb = device.createBuffer({ label: 'probeBakeChunk', size: 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    device.queue.writeBuffer(cb, 0, new Uint32Array([row, 0, 0, 0]));
    temp.push(cb);
    return device.createBindGroup({
      layout,
      entries: [
        { binding: 0, resource: { buffer: paramBuf } },
        { binding: 1, resource: { buffer: voxBuf } },
        { binding: 2, resource: { buffer: emisBuf } },
        { binding: 3, resource: { buffer: hBuf } },
        { binding: 4, resource: { buffer: gaBuf } },
        { binding: 5, resource: { buffer: directBuf } },
        { binding: 6, resource: { buffer: tsunBuf } },
        { binding: 7, resource: atlasView },
        { binding: 9, resource: { buffer: cb } },
      ],
    });
  };
  const g0 = group(0);

  // 1 + 2: terrain sun and direct light (one command buffer)
  {
    const enc = device.createCommandEncoder({ label: 'probeBake:direct' });
    const pass = enc.beginComputePass({ label: 'probeBake:direct' });
    pass.setBindGroup(0, g0);
    pass.setPipeline(pTerrain);
    pass.dispatchWorkgroups(Math.ceil((HMAP_DIMS[0] * HMAP_DIMS[1]) / 64));
    const vm = VOX_MEADOW.dims[0] * VOX_MEADOW.dims[1] * VOX_MEADOW.dims[2];
    const vd = VOX_DUNGEON.dims[0] * VOX_DUNGEON.dims[1] * VOX_DUNGEON.dims[2];
    pass.setPipeline(pDirect[0]);
    pass.dispatchWorkgroups(Math.ceil(vm / 64));
    pass.setPipeline(pDirect[1]);
    pass.dispatchWorkgroups(Math.ceil(vd / 64));
    pass.end();
    device.queue.submit([enc.finish()]);
  }
  // 3: probes, in row chunks (one command buffer each, short GPU packets)
  const blocks = [PROBE_MEADOW, PROBE_DUNGEON];
  const paced = opts?.paced === true;
  const chunks: Array<{ z: 0 | 1; r: number; count: number }> = [];
  for (let z = 0 as 0 | 1; z < 2; z = (z + 1) as 0 | 1) {
    const b = blocks[z];
    const rows = paced ? (z === 0 ? 3 : 7) : (z === 0 ? 6 : 14);
    for (let r = 0; r < b.dims[2]; r += rows) {
      chunks.push({ z, r, count: Math.min(rows, b.dims[2] - r) });
    }
  }
  const submitChunk = (job: { z: 0 | 1; r: number; count: number }): void => {
    const b = blocks[job.z];
    const enc = device.createCommandEncoder({ label: 'probeBake:probes' });
    const pass = enc.beginComputePass({ label: 'probeBake:probes' });
    pass.setBindGroup(0, job.r === 0 ? g0 : group(job.r));
    pass.setPipeline(pProbes[job.z]);
    pass.dispatchWorkgroups(b.dims[0] * b.dims[1], job.count);
    pass.end();
    device.queue.submit([enc.finish()]);
  };

  let chunksDone: Promise<void>;
  if (!paced || chunks.length === 0) {
    for (const job of chunks) submitChunk(job);
    chunksDone = Promise.resolve();
  } else {
    chunksDone = new Promise<void>((resolve) => {
      let idx = 0;
      let rafId = 0;
      let timerId: ReturnType<typeof setTimeout> | undefined;
      let finished = false;
      const done = () => {
        if (finished) return;
        finished = true;
        if (rafId && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(rafId);
        if (timerId !== undefined) clearTimeout(timerId);
        pendingFlush = null;
        resolve();
      };
      pendingFlush = () => {
        if (finished) return;
        while (idx < chunks.length) submitChunk(chunks[idx++]);
        done();
      };
      const scheduleNext = () => {
        if (finished) return;
        if (idx >= chunks.length) {
          done();
          return;
        }
        const runOne = () => {
          rafId = 0;
          timerId = undefined;
          if (finished) return;
          if (idx < chunks.length) submitChunk(chunks[idx++]);
          scheduleNext();
        };
        if (typeof requestAnimationFrame === 'function' && (typeof document === 'undefined' || !document.hidden)) {
          rafId = requestAnimationFrame(runOne);
        } else {
          timerId = setTimeout(runOne, 16);
        }
      };
      scheduleNext();
    });
  }
  submitted = true;
  const cpuMs = performance.now() - t0;
  pending = chunksDone
    .then(() => device.queue.onSubmittedWorkDone())
    .then(() => {
    for (const b of temp) b.destroy();
    stats = {
      cpuMs: +cpuMs.toFixed(1),
      voxelMs: +scene.stats.ms.toFixed(1),
      gpuMs: +(performance.now() - t0 - cpuMs).toFixed(1),
      meshes: scene.stats.meshes,
      tris: scene.stats.tris,
      points: scene.stats.points,
      lights: lights.length,
      sun: !!scene.sun,
      skipped: scene.stats.skipped,
      list: scene.stats.list,
      leafVox: scene.stats.leafVox,
      leafTau: scene.stats.leafTau,
      emissive: scene.stats.emissive,
    };
    return stats;
  });
  return pending;
}
