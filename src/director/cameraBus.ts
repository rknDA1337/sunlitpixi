/**
 * cam-10 (wave 10): the read-only camera bus. One global object, filled once per fixed tick (60 Hz) by
 * `TrailerDirector.publishCamera` (called from main.ts right after the trailer / player tick, so every system in the
 * frame update reads this tick's values). Builders READ it (butterflies, birds, sparks, DoF focus pulls); never write.
 *
 * - TS: `import { CAMERA_BUS } from '../director/cameraBus'`. Console / tools: `window.__sunlitCam`.
 * - While the trailer plays (`trailer: true`) every field is a pure function of the trailer clock `t`, so seeks and
 *   captures reproduce. Free play: position and forward are the live camera; velocity is smoothed (tau 0.1 s).
 * - Beats: `t` (absolute s), `since` (= t - beat; negative before), `pulse` (0 before, 1 at the beat, exp decay
 *   tau 0.35 s). Outside the trailer: t / since = NaN, pulse = 0.
 * - `hero`: 0..1 weight of a hero window (particles and agents keep out of a soft 12 deg centre cone, Neon guard 5);
 *   `read`: 0..1 weight of a readability window (hero subject steady and centred; keep the screen centre clean).
 *   Both ramp in/out over RAMP_S. `heroWindows` lists the active flight's windows.
 */

export type BusV3 = [number, number, number];

export interface CameraBusBeat {
  /** Beat time on the trailer clock (s); NaN outside the trailer. */
  t: number;
  /** Trailer t - beat t (s); negative before the beat; NaN outside the trailer. */
  since: number;
  /** 0 before the beat, 1 at the beat, exp(-since / 0.35 s) after. */
  pulse: number;
}

export interface CameraBusWindow {
  readonly id: string;
  readonly kind: 'hero' | 'read';
  readonly t0: number;
  readonly t1: number;
}

export interface CameraBus {
  readonly version: 1;
  /** Publish counter (one per fixed tick). */
  tick: number;
  /** True while the trailer plays; then every field is a pure function of `t`. */
  trailer: boolean;
  variant: 'classic' | 'firefly' | null;
  /** cam-10 flight while the firefly trailer plays: '0' today, 'a' V2, 'b' V2b; null otherwise. */
  flight: '0' | 'a' | 'b' | null;
  /** Trailer clock (s); free play: seconds of fixed ticks since load. */
  t: number;
  zone: 'meadow' | 'dungeon';
  /** Baked shot index (firefly rig); legacy keys (classic): shot index counting hard cuts; free play: 0 meadow / 1 dungeon. */
  shot: number;
  /** Camera world position (m). */
  readonly pos: BusV3;
  /** Smoothed camera velocity (m/s). */
  readonly vel: BusV3;
  speed: number;
  /** Unit view direction (world). */
  readonly fwd: BusV3;
  /** Vertical FOV (deg) without the portal whoosh kick. */
  fovDeg: number;
  readonly beats: {
    readonly portal: CameraBusBeat;
    readonly bonk: CameraBusBeat;
    readonly chest: CameraBusBeat;
    /** Chest burst flash = chest + 133 fixed steps (ChestFinaleSequence). */
    readonly burst: CameraBusBeat;
    readonly endCard: CameraBusBeat;
  };
  /** Hero-window weight 0..1 and its id (null when 0). */
  hero: number;
  heroId: string | null;
  /** Readability-window weight 0..1 and its id (null when 0). */
  read: number;
  readId: string | null;
  /** The active flight's windows (trailer only; empty in free play). */
  heroWindows: readonly CameraBusWindow[];
}

const beat = (): CameraBusBeat => ({ t: Number.NaN, since: Number.NaN, pulse: 0 });

/** The one bus instance. Mutated only by TrailerDirector.publishCamera. */
export const CAMERA_BUS: CameraBus = {
  version: 1,
  tick: 0,
  trailer: false,
  variant: null,
  flight: null,
  t: 0,
  zone: 'meadow',
  shot: 0,
  pos: [0, 0, 0],
  vel: [0, 0, 0],
  speed: 0,
  fwd: [0, 0, -1],
  fovDeg: 62,
  beats: { portal: beat(), bonk: beat(), chest: beat(), burst: beat(), endCard: beat() },
  hero: 0,
  heroId: null,
  read: 0,
  readId: null,
  heroWindows: [],
};

if (typeof window !== 'undefined') {
  (window as unknown as { __sunlitCam: CameraBus }).__sunlitCam = CAMERA_BUS;
}

export const BEAT_PULSE_TAU_S = 0.35;
/** Window ramp (s): weights ease 0 -> 1 over this time before t0 and 1 -> 0 after t1. */
export const WINDOW_RAMP_S = 0.15;
/** Chest burst flash: ChestFinaleSequence fires it on fixed step 133 after finale.start() (chestT). */
export const BURST_AFTER_CHEST_S = 133 / 60;

export interface BeatTimes {
  portalT: number;
  bonkT: number;
  chestT: number;
  endCardT: number;
  endT: number;
}

/**
 * Hero and readability windows for a trailer flight. Beat-relative windows hold for every flight and the classic
 * trailer; flight-specific ones (opening waterfall, sword glint, nave reveal) come from the firefly focus targets.
 * Measured on the V2b flight (cam-10, 2026-12-06): arch 25.3-26.25 s keeps the portal arch <= 2.5 deg from centre;
 * burst 36.5-37.4 s keeps the chest <= 5.6 deg from centre with the camera turning <= 5 deg/s.
 */
export function buildCameraWindows(
  variant: 'classic' | 'firefly',
  flight: '0' | 'a' | 'b' | null,
  b: BeatTimes,
): CameraBusWindow[] {
  const burstT = b.chestT + BURST_AFTER_CHEST_S;
  const w: CameraBusWindow[] = [];
  if (variant === 'firefly') {
    // Kept span 0..15 s (same in every flight): the opening waterfall lock after the ink wipe.
    w.push({ id: 'waterfall', kind: 'hero', t0: 1.1, t1: 2.3 });
    if (flight === '0') {
      w.push({ id: 'sword', kind: 'hero', t0: 20.0, t1: 21.0 });
      w.push({ id: 'nave', kind: 'hero', t0: 25.3, t1: 26.1 });
    } else {
      // V2 / V2b: the sword hover sits on the blade glint (swordRuin.ts PERIOD 5.5 s -> 22.0-22.9 s).
      w.push({ id: 'sword', kind: 'hero', t0: 21.9, t1: 22.9 });
      w.push({ id: 'nave', kind: 'hero', t0: 28.8, t1: 29.6 });
    }
  }
  w.push({ id: 'arch', kind: 'hero', t0: b.portalT - 1.1, t1: b.portalT - 0.15 });
  w.push({ id: 'arch', kind: 'read', t0: b.portalT - 1.1, t1: b.portalT - 0.15 });
  w.push({ id: 'bonk', kind: 'hero', t0: b.bonkT - 0.75, t1: b.bonkT + 0.45 });
  w.push({ id: 'burst', kind: 'hero', t0: burstT - 0.65, t1: burstT + 0.65 });
  w.push({ id: 'burst', kind: 'read', t0: burstT - 0.25, t1: burstT + 0.65 });
  w.push({ id: 'endCard', kind: 'hero', t0: b.endCardT, t1: b.endT });
  return w;
}

const smooth = (x: number): number => {
  const c = x < 0 ? 0 : x > 1 ? 1 : x;
  return c * c * (3 - 2 * c);
};

/** Weight of one window at t (C1 ramps of WINDOW_RAMP_S outside [t0, t1]). */
export function windowWeightAt(win: CameraBusWindow, t: number): number {
  if (t >= win.t0 && t <= win.t1) return 1;
  if (t < win.t0) return smooth(1 - (win.t0 - t) / WINDOW_RAMP_S);
  return smooth(1 - (t - win.t1) / WINDOW_RAMP_S);
}

/** Fill one beat entry for trailer time t. */
export function setBeat(out: CameraBusBeat, beatT: number, t: number): void {
  out.t = beatT;
  out.since = t - beatT;
  out.pulse = out.since < 0 ? 0 : Math.exp(-out.since / BEAT_PULSE_TAU_S);
}

/** Clear a beat entry (free play). */
export function clearBeat(out: CameraBusBeat): void {
  out.t = Number.NaN;
  out.since = Number.NaN;
  out.pulse = 0;
}
