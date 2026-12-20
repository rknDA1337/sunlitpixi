/**
 * Async helper for GPU simulation compute pipelines.
 * Compiles step and reset compute pipelines in parallel via `createComputePipelineAsync`
 * (falling back to synchronous creation when unavailable).
 */
export async function createSimPipesAsync(
  device: GPUDevice,
  layout: GPUPipelineLayout,
  module: GPUShaderModule,
  stepLabel: string,
  stepEntry: string,
  resetLabel: string,
  resetEntry: string,
): Promise<{ stepPipe: GPUComputePipeline; resetPipe: GPUComputePipeline }> {
  if (typeof device.createComputePipelineAsync === 'function') {
    const [stepPipe, resetPipe] = await Promise.all([
      device.createComputePipelineAsync({ label: stepLabel, layout, compute: { module, entryPoint: stepEntry } }),
      device.createComputePipelineAsync({ label: resetLabel, layout, compute: { module, entryPoint: resetEntry } }),
    ]);
    return { stepPipe, resetPipe };
  }
  return {
    stepPipe: device.createComputePipeline({ label: stepLabel, layout, compute: { module, entryPoint: stepEntry } }),
    resetPipe: device.createComputePipeline({ label: resetLabel, layout, compute: { module, entryPoint: resetEntry } }),
  };
}
