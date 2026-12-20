/**
 * sim-10 (WP-2A): per-tick uniform slots with dynamic offsets (the water-10 mist pattern). A pass that steps N ticks in
 * one frame fills N slots, writes them with ONE queue.writeBuffer inside its encode (before the scheduler's one
 * submit), and binds slot i with `setBindGroup(g, group, [ring.offset(i)])`. Never rewrite one buffer per tick: every
 * writeBuffer lands before the submit, so only the last write would be seen.
 *
 * Bind group layout entry: `{ buffer: { type: 'uniform', hasDynamicOffset: true, minBindingSize: ring.bindSize } }`,
 * resource `{ buffer: ring.buffer, offset: 0, size: ring.bindSize }`.
 */
/** Slot size granularity: minUniformBufferOffsetAlignment is 256 on every WebGPU device. */
export const STEP_SLOT_BYTES = 256;

export class GpuSimStepRing {
  readonly buffer: GPUBuffer;
  readonly capacity: number;
  /** Bytes per slot (a multiple of 256). */
  readonly slotBytes: number;
  /** Bytes the shader sees per slot (<= slotBytes). */
  readonly bindSize: number;
  readonly f32: Float32Array;
  readonly i32: Int32Array;
  readonly u32: Uint32Array;
  private readonly data: ArrayBuffer;

  constructor(device: GPUDevice, capacity: number, slotBytes = STEP_SLOT_BYTES, label = 'gpuSimStepRing', bindSize = slotBytes) {
    this.capacity = capacity;
    this.slotBytes = Math.max(1, Math.ceil(slotBytes / STEP_SLOT_BYTES)) * STEP_SLOT_BYTES;
    this.bindSize = Math.min(this.slotBytes, Math.max(16, Math.ceil(bindSize / 16) * 16));
    this.data = new ArrayBuffer(capacity * this.slotBytes);
    this.f32 = new Float32Array(this.data);
    this.i32 = new Int32Array(this.data);
    this.u32 = new Uint32Array(this.data);
    this.buffer = device.createBuffer({ label, size: capacity * this.slotBytes, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
  }

  /** Word index (4-byte units) of slot i: write fields at f32[o + k] / i32[o + k] / u32[o + k]. */
  word(i: number): number {
    return (i * this.slotBytes) / 4;
  }

  /** Byte offset of slot i, for setBindGroup's dynamic offsets. */
  offset(i: number): number {
    return i * this.slotBytes;
  }

  /** Upload slots [0, count) in one writeBuffer. */
  flush(device: GPUDevice, count: number): void {
    const n = Math.min(count, this.capacity);
    if (n > 0) device.queue.writeBuffer(this.buffer, 0, this.data, 0, n * this.slotBytes);
  }

  destroy(): void {
    this.buffer.destroy();
  }
}
