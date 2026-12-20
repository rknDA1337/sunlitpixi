import type { View3D } from '@pixi/3d';
import type { Application } from 'pixi.js';
import { GPU_CAPS } from './gpuCaps';

export interface PassTimingEntry {
  name: string;
  kind: 'render' | 'compute';
  callsPerFrame: number;
  medianMs: number;
  p95Ms: number;
  meanMs: number;
  pct: number;
}

export interface GpuProfileReport {
  supported: boolean;
  caps: typeof GPU_CAPS;
  frames: number;
  resolution: { width: number; height: number; dpr: number };
  wallMedianMs: number;
  gpuSumMedianMs: number;
  gpuSumMeanMs: number;
  passes: PassTimingEntry[];
}

interface PassRecord {
  name: string;
  kind: 'render' | 'compute';
  beginIdx: number;
  endIdx: number;
  logicalPasses: string[];
  descLabel: string;
  closed: boolean;
}

const MAX_QUERIES = 512;

function median(sorted: number[]): number {
  const n = sorted.length;
  if (n === 0) return 0;
  const mid = n >> 1;
  return n % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) * 0.5;
}

function p95(sorted: number[]): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95));
  return sorted[idx];
}

/**
 * Installs an on-demand WebGPU `timestamp-query` pass profiler on `window.__sunlitPerf`.
 * Zero per-frame overhead until `capture()` is explicitly called.
 */
export function installGpuProfiler(app: Application, view3d: View3D): void {
  const gpuSys = (app.renderer as unknown as { gpu?: { device?: GPUDevice } }).gpu;
  const mipChain = (app.renderer as unknown as { mipChain3d?: { generate?: (s: unknown) => void } }).mipChain3d;

  const api = {
    caps: () => ({ ...GPU_CAPS }),
    async capture(frames = 15, warmup = 2): Promise<GpuProfileReport> {
      const device = gpuSys?.device;
      const canvas = app.canvas;
      const resolution = {
        width: canvas.width,
        height: canvas.height,
        dpr: app.renderer.resolution,
      };

      if (!device || !GPU_CAPS.timestampQuery) {
        return {
          supported: false,
          caps: { ...GPU_CAPS },
          frames: 0,
          resolution,
          wallMedianMs: 0,
          gpuSumMedianMs: 0,
          gpuSumMeanMs: 0,
          passes: [],
        };
      }

      const querySet = device.createQuerySet({ type: 'timestamp', count: MAX_QUERIES });
      const resolveBuf = device.createBuffer({
        size: MAX_QUERIES * 8,
        usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC,
      });
      const readBuf = device.createBuffer({
        size: MAX_QUERIES * 8,
        usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
      });

      const proto = GPUCommandEncoder.prototype;
      const origBeginRender = proto.beginRenderPass;
      const origBeginCompute = proto.beginComputePass;
      const origMipGen = mipChain?.generate?.bind(mipChain);

      let frameRecords: PassRecord[] = [];
      let nextQuery = 0;
      let activeRenderRec: PassRecord | null = null;
      let currentGraphPass: string | null = null;
      let currentMipLabel: string | null = null;
      let capturing = false;

      // Wrap RenderGraph passes (both compiled `passes` and legacy `_activePasses`) to capture logical pass names.
      type GraphPassLike = { name?: string; constructor?: { name?: string }; render: (...a: unknown[]) => void };
      const graph = (view3d as unknown as {
        _graph?: {
          passes?: GraphPassLike[];
          _activePasses?: { pass: GraphPassLike }[];
        };
      })._graph;
      const origRenders: { pass: GraphPassLike; fn: (...a: unknown[]) => void }[] = [];

      const attachGraphHooks = () => {
        if (!graph) return;
        const seen = new Set<GraphPassLike>();
        const list: GraphPassLike[] = [];
        if (Array.isArray(graph.passes)) {
          for (const p of graph.passes) {
            if (p && !seen.has(p)) {
              seen.add(p);
              list.push(p);
            }
          }
        }
        if (Array.isArray(graph._activePasses)) {
          for (const ap of graph._activePasses) {
            if (ap?.pass && !seen.has(ap.pass)) {
              seen.add(ap.pass);
              list.push(ap.pass);
            }
          }
        }
        for (const p of list) {
          if (typeof p.render !== 'function') continue;
          const orig = p.render;
          origRenders.push({ pass: p, fn: orig });
          const pName = p.name || p.constructor?.name || 'pass';
          p.render = function (this: unknown, ...args: unknown[]) {
            const prev = currentGraphPass;
            currentGraphPass = pName;
            if (activeRenderRec && !activeRenderRec.closed && !currentMipLabel) {
              if (!activeRenderRec.logicalPasses.includes(pName)) {
                activeRenderRec.logicalPasses.push(pName);
              }
            }
            try {
              return orig.apply(this, args);
            } finally {
              currentGraphPass = prev;
            }
          };
        }
      };

      const detachGraphHooks = () => {
        for (const { pass, fn } of origRenders) {
          pass.render = fn;
        }
        origRenders.length = 0;
      };

      if (mipChain && origMipGen) {
        mipChain.generate = function (source: unknown) {
          const src = source as { label?: string } | undefined;
          const prev = currentMipLabel;
          currentMipLabel = `mip:${src?.label || 'tex'}`;
          try {
            return origMipGen(source);
          } finally {
            currentMipLabel = prev;
          }
        };
      }

      proto.beginRenderPass = function (this: GPUCommandEncoder, descriptor: GPURenderPassDescriptor) {
        if (!capturing || descriptor.timestampWrites || nextQuery + 2 > MAX_QUERIES) {
          return origBeginRender.call(this, descriptor);
        }
        const beginIdx = nextQuery;
        const endIdx = nextQuery + 1;
        nextQuery += 2;
        const rec: PassRecord = {
          name: '',
          kind: 'render',
          beginIdx,
          endIdx,
          logicalPasses: currentMipLabel
            ? [currentMipLabel]
            : currentGraphPass
              ? [currentGraphPass]
              : [],
          descLabel: descriptor.label || '',
          closed: false,
        };
        frameRecords.push(rec);
        activeRenderRec = rec;

        const patched: GPURenderPassDescriptor = {
          ...descriptor,
          timestampWrites: {
            querySet,
            beginningOfPassWriteIndex: beginIdx,
            endOfPassWriteIndex: endIdx,
          },
        };
        const encoder = origBeginRender.call(this, patched);
        const origEnd = encoder.end.bind(encoder);
        encoder.end = () => {
          rec.closed = true;
          if (activeRenderRec === rec) activeRenderRec = null;
          origEnd();
        };
        return encoder;
      };

      proto.beginComputePass = function (this: GPUCommandEncoder, descriptor?: GPUComputePassDescriptor) {
        if (!capturing || descriptor?.timestampWrites || nextQuery + 2 > MAX_QUERIES) {
          return origBeginCompute.call(this, descriptor);
        }
        const beginIdx = nextQuery;
        const endIdx = nextQuery + 1;
        nextQuery += 2;
        const rec: PassRecord = {
          name: '',
          kind: 'compute',
          beginIdx,
          endIdx,
          logicalPasses: currentGraphPass ? [currentGraphPass] : [],
          descLabel: descriptor?.label || (currentGraphPass ? '' : 'cull'),
          closed: false,
        };
        frameRecords.push(rec);

        const patched: GPUComputePassDescriptor = {
          ...(descriptor ?? {}),
          timestampWrites: {
            querySet,
            beginningOfPassWriteIndex: beginIdx,
            endOfPassWriteIndex: endIdx,
          },
        };
        return origBeginCompute.call(this, patched);
      };

      const perPassSamples = new Map<string, { kind: 'render' | 'compute'; frameSums: number[]; counts: number[] }>();
      const frameGpuTotals: number[] = [];
      const frameWallMs: number[] = [];

      try {
        // Warmup frames (not instrumented)
        for (let w = 0; w < warmup; w++) {
          app.render();
        }
        await device.queue.onSubmittedWorkDone();

        attachGraphHooks();

        for (let f = 0; f < frames; f++) {
          frameRecords = [];
          nextQuery = 0;
          activeRenderRec = null;
          currentGraphPass = null;
          currentMipLabel = null;

          capturing = true;
          const t0 = performance.now();
          app.render();
          capturing = false;
          // Resolve all timestamp queries ONCE after app.render() finishes all encoders (ComputeSystemGpu + main render encoder).
          if (nextQuery > 0) {
            const resolveEnc = device.createCommandEncoder({ label: 'gpuProf:resolve' });
            resolveEnc.resolveQuerySet(querySet, 0, nextQuery, resolveBuf, 0);
            resolveEnc.copyBufferToBuffer(resolveBuf, 0, readBuf, 0, nextQuery * 8);
            device.queue.submit([resolveEnc.finish()]);
          }
          await device.queue.onSubmittedWorkDone();
          const wallMs = performance.now() - t0;
          frameWallMs.push(wallMs);

          if (nextQuery > 0) {
            await readBuf.mapAsync(GPUMapMode.READ, 0, nextQuery * 8);
            const ts = new BigUint64Array(readBuf.getMappedRange(0, nextQuery * 8));
            const frameAgg = new Map<string, { kind: 'render' | 'compute'; ms: number; count: number }>();
            let totalMs = 0;

            for (const rec of frameRecords) {
              const tStart = ts[rec.beginIdx];
              const tEnd = ts[rec.endIdx];
              const ms = tEnd > tStart ? Number(tEnd - tStart) / 1e6 : 0;
              totalMs += ms;

              let label = '';
              if (rec.kind === 'compute') {
                label = rec.descLabel && rec.descLabel !== 'compute'
                  ? `compute:${rec.descLabel}`
                  : rec.logicalPasses.length
                    ? `compute:${rec.logicalPasses.join('+')}`
                    : 'compute:unknown';
              } else {
                const logical = rec.logicalPasses.join('+');
                if (logical && rec.descLabel && !logical.includes(rec.descLabel)) {
                  label = `${logical} (${rec.descLabel})`;
                } else {
                  label = logical || rec.descLabel || 'render:unknown';
                }
              }

              const cur = frameAgg.get(label);
              if (cur) {
                cur.ms += ms;
                cur.count += 1;
              } else {
                frameAgg.set(label, { kind: rec.kind, ms, count: 1 });
              }
            }

            readBuf.unmap();
            frameGpuTotals.push(totalMs);

            for (const [name, v] of frameAgg) {
              let entry = perPassSamples.get(name);
              if (!entry) {
                entry = { kind: v.kind, frameSums: [], counts: [] };
                perPassSamples.set(name, entry);
              }
              entry.frameSums.push(v.ms);
              entry.counts.push(v.count);
            }
          } else {
            frameGpuTotals.push(0);
          }
        }
      } finally {
        capturing = false;
        detachGraphHooks();
        proto.beginRenderPass = origBeginRender;
        proto.beginComputePass = origBeginCompute;
        if (mipChain && origMipGen) mipChain.generate = origMipGen;
        querySet.destroy();
        resolveBuf.destroy();
        readBuf.destroy();
      }

      const sortedGpu = [...frameGpuTotals].sort((a, b) => a - b);
      const sortedWall = [...frameWallMs].sort((a, b) => a - b);
      const gpuSumMedianMs = median(sortedGpu);
      const gpuSumMeanMs = frameGpuTotals.reduce((a, b) => a + b, 0) / Math.max(1, frameGpuTotals.length);

      const passes: PassTimingEntry[] = [];
      for (const [name, info] of perPassSamples) {
        // Pad with 0 if a conditional pass didn't run on every captured frame
        while (info.frameSums.length < frames) info.frameSums.push(0);
        const s = [...info.frameSums].sort((a, b) => a - b);
        const med = median(s);
        const mean = info.frameSums.reduce((a, b) => a + b, 0) / frames;
        const calls = info.counts.reduce((a, b) => a + b, 0) / info.counts.length;
        passes.push({
          name,
          kind: info.kind,
          callsPerFrame: Math.round(calls * 10) / 10,
          medianMs: Math.round(med * 1000) / 1000,
          p95Ms: Math.round(p95(s) * 1000) / 1000,
          meanMs: Math.round(mean * 1000) / 1000,
          pct: gpuSumMedianMs > 0 ? Math.round((med / gpuSumMedianMs) * 1000) / 10 : 0,
        });
      }
      passes.sort((a, b) => b.medianMs - a.medianMs);

      return {
        supported: true,
        caps: { ...GPU_CAPS },
        frames,
        resolution,
        wallMedianMs: Math.round(median(sortedWall) * 1000) / 1000,
        gpuSumMedianMs: Math.round(gpuSumMedianMs * 1000) / 1000,
        gpuSumMeanMs: Math.round(gpuSumMeanMs * 1000) / 1000,
        passes,
      };
    },
  };

  (window as unknown as { __sunlitPerf?: unknown }).__sunlitPerf = api;
}
