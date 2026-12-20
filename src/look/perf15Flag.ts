/**
 * Wave 15 (perf15) runtime switches. Zero-import module so any subsystem can read flags at load time.
 * Default ON (`?perf15=0` reverts all Wave 15 optimizations for clean A/B comparison against Wave 14).
 */
const q: URLSearchParams | null = typeof location === 'undefined' ? null : new URLSearchParams(location.search);
const on = q ? q.get('perf15') !== '0' : true;

const drsRaw = q?.get('drs');
const drsParsed = drsRaw != null ? Number(drsRaw) : 0;
const drsTarget =
  drsRaw === '0' || drsRaw === 'off'
    ? 0
    : Number.isFinite(drsParsed) && drsParsed >= 30 && drsParsed <= 240
      ? Math.round(drsParsed)
      : 0;

export const PERF15 = {
  on,
  /** Drop redundant camera-only velocityOutput MRT + zero-copy TAA history ping-pong + f16 ALU (`?perf15Taa=0`). */
  taaOpt: on && q?.get('perf15Taa') !== '0',
  /** Depth prepass (less-equal color passes) for rigid heavy occluders + alpha-cutout forest-cards (`?perf15ZPrepass=0`). */
  zPrepass: on && q?.get('perf15ZPrepass') !== '0',
  /** Foliage early clip-discard, finer frustum-culled grass chunks, distance thinning, 20-tri pebbles, ground dist guard (`?perf15Foliage=0`). */
  foliageLod: on && q?.get('perf15Foliage') !== '0',
  /** Skip redundant celToonBit lighting behind vestibuleLightBit, brush guard, triplanar cutoff 0.02 (`?perf15Shader=0`). */
  shaderOpt: on && q?.get('perf15Shader') !== '0',
  /** Volumetric air raymarch precomputed steps, ray pocket cull, half-rate noise/cloud, transmittance early-out (`?perf15Air=0`). */
  airOpt: on && q?.get('perf15Air') !== '0',
  /** Screen-area-adaptive 3-tier portal resolution + distant half-rate cadence (`?perf15Portal=0`). */
  portalOpt: on && q?.get('perf15Portal') !== '0',
  /** WebGPU subgroups-accelerated HiZPass & single-pass compute SPD downsampler (`?perf15Subgroups=0`). */
  subgroups: on && q?.get('perf15Subgroups') !== '0',
  /** Opt-in automatic Dynamic Resolution Scaling target FPS (0 = OFF by default for honest native 4K; `?drs=60|90|120`). */
  drsTarget,
} as const;
