import { Container3D } from '@pixi/3d';
import { registerLookTicker } from '../lookClock';
import { setReflLightOffset } from './reflLights';

/**
 * refl-10 step 5C (owner: refl-10, wave 10; `refl10=1` only; NaveHall.ts HANG and
 * VestibuleHall.ts HANGING): a calm swing for the hanging lanterns. Each lantern + chain hangs from a pivot at the chain
 * top; the pivot rolls (about z: x sway) and pitches (about x: z sway) on two slow sines with a slow draft envelope
 * (an elliptical Lissajous drift, never robotic, never at rest). The lantern's point light follows 75 % of the glass
 * centre's horizontal motion and none of the vertical (the GI / lamp lobes glide, no bounce pumping); the reflection
 * effect's off-screen hero light (reflLights.ts slot) follows 100 %.
 */
export interface SwingSpec {
  /** pivot (the chain top), in the parent's space */
  pivot: [number, number, number];
  /** glass centre distance below the pivot, m */
  len: number;
  /** roll / pitch amplitudes, degrees */
  roll: number;
  pitch: number;
  /** roll / pitch periods, s */
  rollT: number;
  pitchT: number;
  /** phase, rad */
  phase: number;
  /** draft envelope: base + amp * sin(t * rate + ph) */
  env: [number, number, number, number];
  /** the rig light that follows (75 % horizontal): its x / z are moved in place */
  light?: { x: number; z: number };
  /** the reflection effect's hero-light slot (reflLights.ts list index) */
  reflSlot?: number;
}

const DEG = Math.PI / 180;
/** dev: `refl10Swing=<k>` scales every amplitude (0: pivots built, no motion: the flicker A/B) */
const AMP = (() => {
  const v = typeof location === 'undefined' ? null : new URLSearchParams(location.search).get('refl10Swing');
  const n = Number(v);
  return v != null && Number.isFinite(n) ? n : 1;
})();

/** The swinging pivot under `parent`: add the lantern + chain to it with positions relative to `spec.pivot`. */
export function makeSwing(parent: Container3D, spec: SwingSpec, label: string): Container3D {
  const pivot = new Container3D({ label, parent });
  pivot.position.set(spec.pivot[0], spec.pivot[1], spec.pivot[2]);
  const lx = spec.light?.x ?? 0;
  const lz = spec.light?.z ?? 0;
  const tau = Math.PI * 2;
  registerLookTicker((t) => {
    const e = AMP * (spec.env[0] + spec.env[1] * Math.sin(t * spec.env[2] + spec.env[3]));
    const roll = spec.roll * DEG * e * Math.sin((tau * t) / spec.rollT + spec.phase);
    const pitch = spec.pitch * DEG * e * Math.sin((tau * t) / spec.pitchT + spec.phase * 1.3 + 0.7);
    pivot.rotation.z = roll;
    pivot.rotation.x = pitch;
    // the glass centre (0, -len, 0) turned by the pivot (small angles: x by the roll, z by the pitch)
    const dx = spec.len * Math.sin(roll);
    const dz = -spec.len * Math.sin(pitch);
    const dy = spec.len * (2 - Math.cos(roll) - Math.cos(pitch));
    if (spec.light) {
      spec.light.x = lx + 0.75 * dx;
      spec.light.z = lz + 0.75 * dz;
    }
    if (spec.reflSlot !== undefined) setReflLightOffset(spec.reflSlot, dx, dy, dz);
  });
  return pivot;
}
