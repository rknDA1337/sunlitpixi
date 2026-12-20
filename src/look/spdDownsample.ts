import { GPU_CAPS } from '../engine/gpuCaps';
import { PERF15 } from './perf15Flag';

const SPD_STORAGE_HOOKED = Symbol('perf15SpdStorageHooked');

/**
 * Wraps `device.createTexture` so `rgba16float` multi-mip 2D render targets automatically carry
 * `GPUTextureUsage.STORAGE_BINDING`, allowing single-pass compute SPD downsampling without extra copies.
 */
export function installMipStorageUsage(device: GPUDevice): void {
  if (!PERF15.subgroups || !GPU_CAPS.subgroups) return;
  const tagged = device as GPUDevice & { [SPD_STORAGE_HOOKED]?: boolean };
  if (tagged[SPD_STORAGE_HOOKED]) return;
  tagged[SPD_STORAGE_HOOKED] = true;

  const origCreate = device.createTexture.bind(device);
  device.createTexture = ((desc: GPUTextureDescriptor): GPUTexture => {
    const mipCount = desc.mipLevelCount ?? 1;
    const samples = desc.sampleCount ?? 1;
    const dim = desc.dimension ?? '2d';
    if (
      desc.format === 'rgba16float' &&
      mipCount > 1 &&
      samples === 1 &&
      dim === '2d' &&
      (desc.usage & GPUTextureUsage.RENDER_ATTACHMENT) !== 0 &&
      (desc.usage & GPUTextureUsage.STORAGE_BINDING) === 0
    ) {
      return origCreate({
        ...desc,
        usage: desc.usage | GPUTextureUsage.STORAGE_BINDING,
      });
    }
    return origCreate(desc);
  }) as typeof device.createTexture;
}

function buildSpdWgsl(outMips: number): string {
  const storageDecls: string[] = [];
  for (let i = 1; i <= outMips; i++) {
    storageDecls.push(`@group(0) @binding(${i + 1}) var mip${i}: texture_storage_2d<rgba16float, write>;`);
  }

  let body = /* wgsl */ `
  let lx = compact1by1(lid);
  let ly = compact1by1(lid >> 1u);
  let gx = wid.x * 16u + lx;
  let gy = wid.y * 16u + ly;

  let d1 = textureDimensions(mip1);
  let uv1 = (vec2<f32>(f32(gx), f32(gy)) + 0.5) / vec2<f32>(d1);
  let v1 = textureSampleLevel(srcTex, srcSampler, uv1, 0.0);
  if (gx < d1.x && gy < d1.y) {
    textureStore(mip1, vec2<i32>(i32(gx), i32(gy)), v1);
  }
`;

  if (outMips >= 2) {
    body += /* wgsl */ `
  let vx1 = (v1 + subgroupShuffleXor(v1, 1u)) * 0.5;
  let v2 = (vx1 + subgroupShuffleXor(vx1, 2u)) * 0.5;
  let d2 = textureDimensions(mip2);
  if ((lid & 3u) == 0u) {
    let idx1 = lid >> 2u;
    let mx2 = wid.x * 8u + compact1by1(idx1);
    let my2 = wid.y * 8u + compact1by1(idx1 >> 1u);
    if (mx2 < d2.x && my2 < d2.y) {
      textureStore(mip2, vec2<i32>(i32(mx2), i32(my2)), v2);
    }
    ${outMips >= 3 ? 'smA[idx1] = v2;' : ''}
  }
`;
  }

  if (outMips >= 3) {
    body += /* wgsl */ `
  workgroupBarrier();
  let s2 = smA[min(lid, 63u)];
  let vx2 = (s2 + subgroupShuffleXor(s2, 1u)) * 0.5;
  let v3 = (vx2 + subgroupShuffleXor(vx2, 2u)) * 0.5;
  let d3 = textureDimensions(mip3);
  if (lid < 64u && (lid & 3u) == 0u) {
    let idx2 = lid >> 2u;
    let mx3 = wid.x * 4u + compact1by1(idx2);
    let my3 = wid.y * 4u + compact1by1(idx2 >> 1u);
    if (mx3 < d3.x && my3 < d3.y) {
      textureStore(mip3, vec2<i32>(i32(mx3), i32(my3)), v3);
    }
    ${outMips >= 4 ? 'smB[idx2] = v3;' : ''}
  }
`;
  }

  if (outMips >= 4) {
    body += /* wgsl */ `
  workgroupBarrier();
  let s3 = smB[min(lid, 15u)];
  let vx3 = (s3 + subgroupShuffleXor(s3, 1u)) * 0.5;
  let v4 = (vx3 + subgroupShuffleXor(vx3, 2u)) * 0.5;
  let d4 = textureDimensions(mip4);
  if (lid < 16u && (lid & 3u) == 0u) {
    let idx3 = lid >> 2u;
    let mx4 = wid.x * 2u + compact1by1(idx3);
    let my4 = wid.y * 2u + compact1by1(idx3 >> 1u);
    if (mx4 < d4.x && my4 < d4.y) {
      textureStore(mip4, vec2<i32>(i32(mx4), i32(my4)), v4);
    }
    ${outMips >= 5 ? 'smC[idx3] = v4;' : ''}
  }
`;
  }

  if (outMips >= 5) {
    body += /* wgsl */ `
  workgroupBarrier();
  let d5 = textureDimensions(mip5);
  if (lid == 0u && wid.x < d5.x && wid.y < d5.y) {
    let v5 = 0.25 * (smC[0] + smC[1] + smC[2] + smC[3]);
    textureStore(mip5, vec2<i32>(i32(wid.x), i32(wid.y)), v5);
  }
`;
  }

  return /* wgsl */ `
enable subgroups;

@group(0) @binding(0) var srcSampler: sampler;
@group(0) @binding(1) var srcTex: texture_2d<f32>;
${storageDecls.join('\n')}

${outMips >= 3 ? 'var<workgroup> smA: array<vec4<f32>, 64>;' : ''}
${outMips >= 4 ? 'var<workgroup> smB: array<vec4<f32>, 16>;' : ''}
${outMips >= 5 ? 'var<workgroup> smC: array<vec4<f32>, 4>;' : ''}

fn compact1by1(x_in: u32) -> u32 {
  var x = x_in & 0x55555555u;
  x = (x | (x >> 1u)) & 0x33333333u;
  x = (x | (x >> 2u)) & 0x0f0f0f0fu;
  return x;
}

@compute @workgroup_size(256, 1, 1)
fn main(
  @builtin(local_invocation_index) lid: u32,
  @builtin(workgroup_id) wid: vec3<u32>,
) {
${body}
}
`;
}

interface TexMipCache {
  views: GPUTextureView[];
  bindGroups: Map<number, GPUBindGroup>;
}

const SHARED_PIPELINES = new WeakMap<GPUDevice, Map<number, GPUComputePipeline>>();
const SHARED_LAYOUTS = new WeakMap<GPUDevice, Map<number, GPUPipelineLayout>>();
const SHARED_PRECOMPILE = new WeakMap<GPUDevice, Promise<void>>();

function getDevicePipelineMap(device: GPUDevice): Map<number, GPUComputePipeline> {
  let map = SHARED_PIPELINES.get(device);
  if (!map) {
    map = new Map();
    SHARED_PIPELINES.set(device, map);
  }
  return map;
}

function getPipelineLayout(device: GPUDevice, outMips: number): GPUPipelineLayout {
  let map = SHARED_LAYOUTS.get(device);
  if (!map) {
    map = new Map();
    SHARED_LAYOUTS.set(device, map);
  }
  let layout = map.get(outMips);
  if (!layout) {
    const entries: GPUBindGroupLayoutEntry[] = [
      { binding: 0, visibility: GPUShaderStage.COMPUTE, sampler: { type: 'filtering' } },
      { binding: 1, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'float', viewDimension: '2d' } },
    ];
    for (let i = 1; i <= outMips; i++) {
      entries.push({
        binding: i + 1,
        visibility: GPUShaderStage.COMPUTE,
        storageTexture: { access: 'write-only', format: 'rgba16float', viewDimension: '2d' },
      });
    }
    const bgl = device.createBindGroupLayout({ label: `spd:bgl${outMips}`, entries });
    layout = device.createPipelineLayout({ label: `spd:pl${outMips}`, bindGroupLayouts: [bgl] });
    map.set(outMips, layout);
  }
  return layout;
}

/**
 * Asynchronously pre-compiles SPD compute pipelines (1..5 output mips) during boot
 * so first dungeon entry never stalls on synchronous `spd:mip1` compilation.
 */
export function precompileSpdAsync(device: GPUDevice): Promise<void> {
  if (!PERF15.subgroups || !GPU_CAPS.subgroups) return Promise.resolve();
  if (typeof device.createComputePipelineAsync !== 'function') return Promise.resolve();
  const inflight = SHARED_PRECOMPILE.get(device);
  if (inflight) return inflight;
  const map = getDevicePipelineMap(device);
  const jobs: Promise<void>[] = [];
  for (let outMips = 1; outMips <= 5; outMips++) {
    if (map.has(outMips)) continue;
    const mod = device.createShaderModule({ code: buildSpdWgsl(outMips) });
    jobs.push(
      device
        .createComputePipelineAsync({
          label: `spd:mip${outMips}`,
          layout: getPipelineLayout(device, outMips),
          compute: { module: mod, entryPoint: 'main' },
        })
        .then((p) => {
          if (!map.has(outMips)) map.set(outMips, p);
        })
        .catch(() => {
          /* fallback sync creation handles errors safely if needed */
        }),
    );
  }
  const job = Promise.all(jobs).then(() => undefined);
  SHARED_PRECOMPILE.set(device, job);
  return job;
}

/**
 * Single-Pass Compute Downsampler (SPD-style) using WebGPU `subgroups` (`subgroupShuffleXor`)
 * to generate up to 5 mip levels of an `rgba16float` storage-enabled texture per compute dispatch.
 */
export class SpdDownsampler {
  private readonly texCache = new WeakMap<GPUTexture, TexMipCache>();
  private sampler: GPUSampler | null = null;
  private samplerDevice: GPUDevice | null = null;

  private _getPipeline(device: GPUDevice, outMips: number): GPUComputePipeline {
    const map = getDevicePipelineMap(device);
    let pipe = map.get(outMips);
    if (pipe) return pipe;
    pipe = device.createComputePipeline({
      label: `spd:mip${outMips}`,
      layout: getPipelineLayout(device, outMips),
      compute: {
        module: device.createShaderModule({ code: buildSpdWgsl(outMips) }),
        entryPoint: 'main',
      },
    });
    map.set(outMips, pipe);
    return pipe;
  }

  private _getSampler(device: GPUDevice): GPUSampler {
    if (!this.sampler || this.samplerDevice !== device) {
      this.sampler = device.createSampler({
        minFilter: 'linear',
        magFilter: 'linear',
        mipmapFilter: 'nearest',
        addressModeU: 'clamp-to-edge',
        addressModeV: 'clamp-to-edge',
      });
      this.samplerDevice = device;
    }
    return this.sampler;
  }

  private _getTexCache(gpuTexture: GPUTexture): TexMipCache {
    let entry = this.texCache.get(gpuTexture);
    if (!entry) {
      const views: GPUTextureView[] = [];
      for (let m = 0; m < gpuTexture.mipLevelCount; m++) {
        views.push(gpuTexture.createView({ dimension: '2d', baseMipLevel: m, mipLevelCount: 1 }));
      }
      entry = { views, bindGroups: new Map() };
      this.texCache.set(gpuTexture, entry);
    }
    return entry;
  }

  /**
   * Generates `mipCount` mip levels starting from mip 0 using compute SPD with subgroup quad reductions.
   * Returns `false` if unsupported (non-rgba16float, missing STORAGE_BINDING, or subgroups off), allowing seamless fallback.
   */
  tryGenerate(
    device: GPUDevice,
    encoder: GPUCommandEncoder,
    gpuTexture: GPUTexture,
    mipCount: number,
    label: string,
  ): boolean {
    if (!PERF15.subgroups || !GPU_CAPS.subgroups) return false;
    if (gpuTexture.format !== 'rgba16float') return false;
    if ((gpuTexture.usage & GPUTextureUsage.STORAGE_BINDING) === 0) return false;
    const totalOut = Math.min(mipCount, gpuTexture.mipLevelCount - 1);
    if (totalOut <= 0) return true;

    const sampler = this._getSampler(device);
    const cache = this._getTexCache(gpuTexture);

    let baseMip = 0;
    let remaining = totalOut;
    while (remaining > 0) {
      const batch = Math.min(5, remaining);
      const pipe = this._getPipeline(device, batch);
      const key = (baseMip << 4) | batch;
      let bg = cache.bindGroups.get(key);
      if (!bg) {
        const entries: GPUBindGroupEntry[] = [
          { binding: 0, resource: sampler },
          { binding: 1, resource: cache.views[baseMip] },
        ];
        for (let i = 1; i <= batch; i++) {
          entries.push({ binding: i + 1, resource: cache.views[baseMip + i] });
        }
        bg = device.createBindGroup({
          layout: pipe.getBindGroupLayout(0),
          entries,
        });
        cache.bindGroups.set(key, bg);
      }

      const mip1W = Math.max(1, gpuTexture.width >> (baseMip + 1));
      const mip1H = Math.max(1, gpuTexture.height >> (baseMip + 1));
      const pass = encoder.beginComputePass({ label: `spd:${label}` });
      pass.setPipeline(pipe);
      pass.setBindGroup(0, bg);
      pass.dispatchWorkgroups(Math.ceil(mip1W / 16), Math.ceil(mip1H / 16));
      pass.end();

      baseMip += batch;
      remaining -= batch;
    }

    return true;
  }
}
