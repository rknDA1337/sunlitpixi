/**
 * Ink burst (owner: ink-burst; plan: Neon, docs/inkburst/neon-plan.md). For a moment the warm sepia end-card ink look
 * leaks into the colour picture through a world-space spherical burst of ink-window flecks that rushes out of the
 * relic, thins and stutters out. Every constant of the look lives here.
 */
export const INK_BURST = {
  /** Flecks (one draw). Cohorts: shell / inner wake / stragglers, 3500 + 800 + 700 (Neon review 3, rank 2: coherent windows). */
  count: 5000,
  cohorts: { shell: 3500, wake: 800, straggler: 700 },
  /** Burst life (s) and the shell's radius law: R = r0 + (rMax - r0) * (1 - e^(-k u)) / (1 - e^(-k)), u = age / duration. */
  /** Neon review 1, rank 2: slower, smaller wave that stays inside the sanctum (was 1.7 s, 0.15, 8.2, 3.8). */
  duration: 1.55,
  r0: 0.18,
  rMax: 7.0,
  dragK: 2.2,
  /**
   * Finale trigger: this long after the relic first shows in a playing finale (finale t 2.8 s -> 3.90 s; classic
   * trailer 30.70 s). Neon review 1, rank 3: after the coins settle and the relic faces square (was 0.65).
   */
  finaleDelay: 1.1,
  /** Free play (key B): anchor on the chest when the camera is this close to it, else this far ahead of the camera. */
  keyChestRange: 18,
  keyAhead: 4.5,
  /** Chest-centre anchor when the relic is hidden (chest-local up offset, m). */
  chestCentreY: 1.15,
  /** Surface-contact grain: default weight, half-width of its band around the shell front (m), cut-off age (s). */
  /** Neon review 1, rank 5: off by default (was 0.65); `__sunlit.inkBurst.surface(v)` keeps it for A/B. */
  surface: 0,
  shellHalfWidth: 0.35,
  surfaceEnd: 1.15,
  /** Thin warm ink rim on the merged mask edge (0..1). */
  rim: 0.62,
  /** Deterministic geometry seed ("INKB"). */
  seed: 0x494e4b42,
  /** Filaments the sphere's directions lean toward (count, max pull rad) and the per-fleck jitter (rad). */
  filaments: 12,
  filamentPull: 0.30,
  jitter: 0.055,
} as const;

/** Burst shell radius (m) at burst age `age` (s). Same law as the mask shader (speed multiplier 1). */
export function inkBurstRadius(age: number): number {
  const { duration, r0, rMax, dragK } = INK_BURST;
  const u = Math.min(1, Math.max(0, age / duration));
  return r0 + (rMax - r0) * ((1 - Math.exp(-dragK * u)) / (1 - Math.exp(-dragK)));
}

/**
 * What the ink filter needs from the burst: declared by look-dev's InkFilterEffect (type-only re-export).
 * `buildMaskPass` adds the gated mask pass to the graph and returns its transient mask (R coverage, G warmth);
 * `writeUniforms` fills uBurstA (envelope, shell radius m, shell half-width m, age s), uBurstB (surface, rim, debug
 * mask, 0) and uBurstOrigin (xyz, 0).
 */
export type { InkBurstHook } from '../../shaders/inkFilterEffect';
