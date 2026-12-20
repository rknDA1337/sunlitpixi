import { PERF14 } from './perf14Flag';
import { PERF15 } from './perf15Flag';
import { SpdDownsampler } from './spdDownsample';

const MIP_CAPS: Record<string, number> = {
  giPrep: 5,
  refl10Prep: 6,
  opaqueColorCopy: 4,
};

interface MipCacheEntry {
  bindGroups: GPUBindGroup[];
  dstViews: GPUTextureView[];
}

interface MipChainSystemLike {
  _renderer: {
    gpu: { device: GPUDevice };
    encoder: { commandEncoder: GPUCommandEncoder };
  };
  _cache: Record<number, MipCacheEntry | undefined>;
  _pipeline(device: GPUDevice, format: string): GPURenderPipeline;
  _buildCacheEntry(source: MipSourceLike): MipCacheEntry;
  generate(source: MipSourceLike): void;
  __perf14Capped?: boolean;
}

interface MipSourceLike {
  uid: number;
  label?: string;
  format: string;
  mipLevelCount: number;
}

/**
 * Caps MipChainSystemGpu.generate() mip pass counts for known post/refraction textures when PERF14.mipCap is enabled,
 * and dispatches single-pass subgroup SPD compute downsampling for `rgba16float` targets when PERF15.subgroups is active.
 * Always builds the full cache entry first so pooled textures retain all dstViews if later reused with another label.
 */
export function installMipCap(renderer: unknown): void {
  if (!PERF14.mipCap && !PERF15.subgroups) return;
  const mip = (renderer as { mipChain3d?: MipChainSystemLike } | null | undefined)?.mipChain3d;
  if (!mip || mip.__perf14Capped) return;
  mip.__perf14Capped = true;

  const spd = new SpdDownsampler();
  const origGenerate = mip.generate.bind(mip);
  mip.generate = (source: MipSourceLike): void => {
    const cap = source.label ? MIP_CAPS[source.label] : undefined;
    if (cap === undefined && !PERF15.subgroups) {
      origGenerate(source);
      return;
    }
    if (source.mipLevelCount <= 1) return;
    const device = mip._renderer.gpu.device;
    const encoder = mip._renderer.encoder.commandEncoder;
    const count =
      cap !== undefined && PERF14.mipCap
        ? Math.min(cap, source.mipLevelCount - 1)
        : source.mipLevelCount - 1;
    if (cap !== undefined && PERF15.subgroups) {
      const texSys = (mip._renderer as unknown as { texture?: { getGpuSource?(s: unknown): GPUTexture } }).texture;
      const gpuTex = texSys?.getGpuSource?.(source);
      if (gpuTex && spd.tryGenerate(device, encoder, gpuTex, count, source.label ?? 'mip')) {
        return;
      }
    }
    if (cap === undefined) {
      origGenerate(source);
      return;
    }
    const pipeline = mip._pipeline(device, source.format);
    const entry = mip._cache[source.uid] || mip._buildCacheEntry(source);
    const passCount = Math.min(count, entry.dstViews.length);
    for (let i = 0; i < passCount; i++) {
      const pass = encoder.beginRenderPass({
        colorAttachments: [
          {
            view: entry.dstViews[i],
            loadOp: 'clear',
            storeOp: 'store',
            clearValue: { r: 0, g: 0, b: 0, a: 0 },
          },
        ],
      });
      pass.setPipeline(pipeline);
      pass.setBindGroup(0, entry.bindGroups[i]);
      pass.draw(3);
      pass.end();
    }
  };
}
