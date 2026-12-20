import type { TextureSource } from 'pixi.js';
import type { BusV3, CameraBus } from '../../director/cameraBus';

/**
 * sim-10 (WP-2A, Gate 0): the frozen GpuSim pass contract, v1. Full text: docs/goalA/gpusim-contract.md.
 * Only sim-10 edits this file; every compute package (field, boids, particles, mist, embers, insects) codes against it.
 */

export type GpuSimZone = 'meadow' | 'dungeon' | 'both';
/** 0 fields, 1 agents (boids, insects), 2 particles (petals, mist, embers). */
export type GpuSimPhase = 0 | 1 | 2;
/** scene = WIND.time (the wind front); look = getLookTime() (the stream, water-10's mist). */
export type GpuSimClock = 'scene' | 'look';
/** = renderer.texture.getGpuSource(src). */
export type GpuTexFn = (src: TextureSource) => GPUTexture;

export interface GpuSimImpulse {
  pos: [number, number, number];
  /** metres */
  radius: number;
  /** radial m/s */
  strength: number;
  /** 0 swipe / wake, 1 BONK / rune pulse, 2 chest burst */
  kind: 0 | 1 | 2;
}

/** The ticks a pass steps this frame, on its own clock. One tick = 1/60 s. Ticks are signed. */
export interface GpuSimTicks {
  /** This clock now (s). */
  time: number;
  /** Math.floor(time * 60 + 1e-6). */
  tick: number;
  /** Math.max(0, time - tick / 60) (s): a vertex stage may extrapolate a display by it. */
  frac: number;
  /** First tick to step (negative during a warm-up near t = 0). */
  first: number;
  /** Ticks to step; 0 = record nothing. */
  count: number;
  /** True: clear the state first; ticks [first, first + count) are then the warm-up. */
  reset: boolean;
}

export interface MeadowFieldRef {
  /** The display texture (rgba16float), written in phase 0 of this frame. */
  view: GPUTextureView;
  /** Linear filter, clamp-to-edge. */
  sampler: GPUSampler;
  /** (originX, originZ, invSpanX, invSpanZ). */
  bounds: Float32Array;
  /** +1 when the view object changes (checked in phase 0): rebuild bind groups then. */
  version: number;
}

export interface GpuSimCamSample {
  pos: BusV3;
  vel: BusV3;
  fwd: BusV3;
}

export interface GpuSimFrameCtx {
  device: GPUDevice;
  /** Shared by every pass this frame. */
  encoder: GPUCommandEncoder;
  /** For this pass's clock. */
  ticks: GpuSimTicks;
  sceneTime: number;
  /** Math.floor(sceneTime * 60 + 1e-6); a look-clock pass maps its tick k to k + (sceneTick - ticks.tick). */
  sceneTick: number;
  lookTime: number;
  /** u32. 0 while the trailer plays or the page is frozen (captures); fresh non-zero at each reset in free play. */
  seed: number;
  season: 'summer' | 'autumn';
  /** inkFilter.activePresetId (3 = Ink Sketchbook). */
  inkPresetId: number;
  /** window.__sunlitCam now (pos, vel, fwd, hero, heroWindows, beats.*.pulse). */
  cam: Readonly<CameraBus>;
  /** The camera at that scene tick (300-tick ring; else cam). */
  camAt(sceneTick: number): Readonly<GpuSimCamSample>;
  /** groundCoverLodEye.eye ?? the camera position. */
  lodEye: [number, number, number];
  /** This pass's zone is visible only through a portal this frame. */
  throughPortal: boolean;
  /** The impulses stamped with that scene tick (max 8 per tick). */
  impulsesAt(sceneTick: number): readonly GpuSimImpulse[];
  /** Null while the field is off. */
  meadowField: MeadowFieldRef | null;
  /** Never reach for globalThis.__sunlit.engine.app.renderer. */
  gpuTex: GpuTexFn;
}

export interface GpuSimPass {
  readonly id: string;
  readonly zone: GpuSimZone;
  readonly phase: GpuSimPhase;
  /** Tie-break inside a phase (default 0); sort key (phase, order, id). */
  readonly order?: number;
  /** Default 'scene'. */
  readonly clock?: GpuSimClock;
  /** Default 120; must cover the longest memory of the state. */
  readonly warmTicks?: number;
  /**
   * Synchronous creation (shader module, layouts, buffers, textures, createComputePipeline: NOT the async variant)
   * inside pushErrorScope('validation'). The pass is used as soon as init returns. The promise is the async check
   * (compile info + error scope): false or a throw unregisters the pass. A 1-argument init(device) also fits.
   */
  init(device: GPUDevice, gpuTex: GpuTexFn): Promise<boolean>;
  /** Drop CPU-side state; the GPU state is cleared in the next encode (ticks.reset). */
  reset?(): void;
  /** Extra gate (frustum, distance); default true. */
  active?(): boolean;
  /** Record ticks.count steps (first clear the state if ticks.reset). Return false if nothing was recorded. */
  encode(ctx: GpuSimFrameCtx): boolean;
  /** Page teardown only; destroys private state, never a TextureSource a live material binds. */
  dispose?(): void;
}

export const GPU_SIM_TICK_HZ = 60;
export const tickOf = (time: number): number => Math.floor(time * GPU_SIM_TICK_HZ + 1e-6);
