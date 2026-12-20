/**
 * Portal-crossing whoosh (owner: look-dev, wave 3; creative round 1 "Missing 3").
 *
 * One trigger, two curves on one clock:
 *  - the ink filter draws a 0.4 s ripple at the screen edges (`whooshEnvelope`, peaks on the trigger frame, so it
 *    hides the teleport cut; the centre of the screen stays calm);
 *  - DemoEngine breathes the camera FOV 62 -> 65 -> 62 (`whooshFovKick`, a smooth bump).
 * The clock ticks in DemoEngine's frame update (`tickWhoosh`), both in the ticker and in `advance()`, so frozen
 * captures are deterministic. Triggered from `triggerPortalWhoosh` during crossing (PlayerController) and from the
 * trailer (TrailerDirector, 17.5 s).
 */

export interface WhooshOptions {
  /** 0..1.5, default 1. */
  strength?: number;
  /** 'enter' = meadow -> dungeon (the ripple runs outward), 'exit' = dungeon -> meadow (it runs inward). */
  direction?: 'enter' | 'exit';
}

/** Seconds from trigger to rest. */
export const WHOOSH_DURATION = 0.4;
/** FOV kick in degrees at the top of the bump (62 -> 65 -> 62). */
export const WHOOSH_FOV_DEG = 3;

const state = {
  age: Number.POSITIVE_INFINITY,
  strength: 0,
  /** +1 outward (enter), -1 inward (exit). */
  dir: 1,
};

/** Start the whoosh now (restarts it if one is running). */
export function triggerPortalWhoosh(opts: WhooshOptions = {}): void {
  state.age = 0;
  state.strength = Math.min(1.5, Math.max(0, opts.strength ?? 1));
  state.dir = opts.direction === 'exit' ? -1 : 1;
}

/** Advance the whoosh clock (DemoEngine calls it once per frame update, after the scene callbacks). */
export function tickWhoosh(dt: number): void {
  if (Number.isFinite(state.age)) {
    state.age += dt;
    if (state.age > WHOOSH_DURATION + 0.05) state.age = Number.POSITIVE_INFINITY;
  }
}

/** 0..1 progress through the whoosh (1 when idle). */
export function whooshProgress(): number {
  return Number.isFinite(state.age) ? Math.min(1, state.age / WHOOSH_DURATION) : 1;
}

/** Ripple strength 0..strength: at its peak on the trigger frame, eased out to 0 at 0.4 s. */
export function whooshEnvelope(): number {
  const x = whooshProgress();
  if (x >= 1) return 0;
  return state.strength * Math.pow(1 - x, 1.6);
}

/** Smooth 0..strength bump for the FOV: rises over the first ~0.12 s, back to 0 at 0.4 s. */
export function whooshFovKick(): number {
  const x = whooshProgress();
  if (x >= 1) return 0;
  const s = (a: number, b: number, v: number): number => {
    const t = Math.min(1, Math.max(0, (v - a) / (b - a)));
    return t * t * (3 - 2 * t);
  };
  return state.strength * (x < 0.3 ? s(0, 0.3, x) : 1 - s(0.3, 1, x));
}

/** +1 outward (enter), -1 inward (exit). */
export function whooshDirection(): number {
  return state.dir;
}
