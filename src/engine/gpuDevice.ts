import { PERF14 } from '../look/perf14Flag';
import { GPU_CAPS } from './gpuCaps';

const PIXI_FEATURES: GPUFeatureName[] = [
  'texture-compression-bc',
  'texture-compression-astc',
  'texture-compression-etc2',
  'indirect-first-instance',
  'bgra8unorm-storage',
  'texture-formats-tier1' as GPUFeatureName,
];

const EXTRA_PERF_FEATURES: GPUFeatureName[] = [
  'rg11b10ufloat-renderable' as GPUFeatureName,
  'shader-f16',
  'subgroups',
];

export interface CreatedGpuDevice {
  adapter: GPUAdapter;
  device: GPUDevice;
}

/**
 * Requests the WebGPU adapter & device with PixiJS's baseline features plus Wave 14 optional
 * hardware features (`rg11b10ufloat-renderable`, `shader-f16`, `subgroups`, `timestamp-query`).
 * Returns null if WebGPU is unavailable so DemoEngine can show the fallback notice.
 */
export async function createGpuDevice(): Promise<CreatedGpuDevice | null> {
  if (!('gpu' in navigator) || !navigator.gpu) return null;
  const adapter = await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' }).catch(() => null);
  if (!adapter) return null;

  const optFeatures: GPUFeatureName[] = PERF14.on
    ? [...EXTRA_PERF_FEATURES, 'timestamp-query']
    : ['timestamp-query'];
  const requiredFeatures = [...PIXI_FEATURES, ...optFeatures].filter((f) => adapter.features.has(f));
  const device = await adapter.requestDevice({
    requiredFeatures,
    requiredLimits: {
      maxSampledTexturesPerShaderStage: adapter.limits.maxSampledTexturesPerShaderStage,
      maxSamplersPerShaderStage: adapter.limits.maxSamplersPerShaderStage,
      maxStorageTexturesPerShaderStage: adapter.limits.maxStorageTexturesPerShaderStage,
      minUniformBufferOffsetAlignment: adapter.limits.minUniformBufferOffsetAlignment,
    },
  });

  GPU_CAPS.rg11b10 = device.features.has('rg11b10ufloat-renderable' as GPUFeatureName);
  GPU_CAPS.f16 = device.features.has('shader-f16');
  GPU_CAPS.subgroups = device.features.has('subgroups');
  GPU_CAPS.tier1 = device.features.has('texture-formats-tier1' as GPUFeatureName);
  GPU_CAPS.timestampQuery = device.features.has('timestamp-query');

  return { adapter, device };
}
