import type { Material3D, ShaderBit } from '@pixi/3d';
import type { ToonMaterial } from '@pixi/3d/extras';
import { WIND } from '../wind';
import { type Course, groundY } from './course';

/**
 * Ford ripples (owner: stream, wave 5 M2 round 3): when the player stands or walks in the stream, thin pale rings spread
 * from the feet over the water, a landing after a jump throws a bigger one. The state is a ring buffer of 4 slots kept
 * here (separate from `windFoliageBit` — both only read `WIND.playerX/Y/Z` from `wind.ts`). Each slot is one `vec4` uniform on the ribbon material:
 *   stR0..stR3 = (across m, arc length m, start look time s, strength)  -- the ribbon's own uv space (course anchored)
 *   stRt.x     = look time
 * A slot with start time < 0 is empty. Rings run on the look clock, so a frozen capture repeats exactly.
 */

export const RIPPLE_SLOTS = 4;
/** Life of one spawn, s. */
const LIFE = 1.8;
/** Ring growth, m/s (times the strength). */
const SPEED = 1.15;
/** Drift of the rings along the flow, m/s. */
const DRIFT = 0.7;
/** Minimum time between two spawns while walking / while standing in the water, s. */
const MOVE_GAP = 0.45;
const STAND_GAP = 1.15;
/** Distance walked since the last spawn that counts as moving, m. */
const MOVE_MIN = 0.35;
/** Eye height of the player (PlayerController.eyeHeight), m. */
const EYE = 1.7;

export const streamRippleBit: ShaderBit = {
  name: 'streamRipple',
  bindings: {
    material: {
      stRt: 'vec4<f32>',
      stR0: 'vec4<f32>',
      stR1: 'vec4<f32>',
      stR2: 'vec4<f32>',
      stR3: 'vec4<f32>',
    },
  },
  gpu: {
    header: /* wgsl */ `
// one slot: x = pale ring (0..1), y = splash fleck at the centre (0..1)
fn srRing(p: vec2<f32>, r: vec4<f32>, t: f32, px: f32) -> vec2<f32> {
  let age = t - r.z;
  if (r.z < 0.0 || age < 0.0 || age > ${LIFE.toFixed(2)}) {
    return vec2<f32>(0.0);
  }
  // the rings drift downstream with the water (arc length grows with the flow)
  let d = length(p - vec2<f32>(r.x, r.y + age * ${DRIFT.toFixed(2)}));
  let fade = 1.0 - age / ${LIFE.toFixed(2)};
  var ring = 0.0;
  // two rings, the second one 0.3 s behind and a little weaker
  for (var j = 0; j < 2; j = j + 1) {
    let a = age - f32(j) * 0.3;
    if (a > 0.0) {
      let rad = 0.14 + ${SPEED.toFixed(2)} * r.w * a;
      let w = max(0.05 + 0.02 * a, px * 1.5);
      let band = 1.0 - smoothstep(w * 0.5, w, abs(d - rad));
      ring = max(ring, band * select(1.0, 0.65, j == 1));
    }
  }
  let fleck = (1.0 - smoothstep(0.1, 0.22 * r.w, d)) * (1.0 - smoothstep(0.0, 0.4, age)) * min(r.w, 1.0);
  return vec2<f32>(ring * fade * min(r.w, 1.0), fleck);
}
`,
    fragment: {
      material: /* wgsl */ `
  var srInk: f32 = 0.0;
  var srLift: f32 = 0.0;
  {
    let srP = vec2<f32>(input.vUV.x, input.vUV.y);
    // metres per pixel (derivative taken before any branch)
    let srPx = max(fwidth(srP.x), fwidth(srP.y));
    let srT = material.stRt.x;
    var srV = srRing(srP, material.stR0, srT, srPx);
    srV = max(srV, srRing(srP, material.stR1, srT, srPx));
    srV = max(srV, srRing(srP, material.stR2, srT, srPx));
    srV = max(srV, srRing(srP, material.stR3, srT, srPx));
    let srA = clamp(max(srV.x, srV.y), 0.0, 1.0);
    albedo = mix(albedo, vec3<f32>(0.9, 0.98, 0.96), srA * 0.9);
    srLift = srA;
    // ink picture: the ring is a thin pen line (the water is paper there)
    if (material.inkMask.x > 0.0 || material.inkMask.y < 1.19) {
      srInk = smoothstep(0.6, 0.85, srV.x) * inkMaskAt(input.vPosition);
    }
  }
`,
      end: /* wgsl */ `
  finalColor = mix(finalColor, max(finalColor, vec3<f32>(0.68, 0.92, 0.9)), srLift * 0.8);
  finalColor = mix(finalColor, vec3<f32>(0.0), srInk);
`,
    },
  },
};

/** Create the uniforms (all slots empty). Call once on the ribbon material before its first render. */
export function initRippleUniforms(material: ToonMaterial): void {
  material.data.stRt = new Float32Array([0, 0, 0, 0]);
  material.data.stR0 = new Float32Array([0, 0, -1, 0]);
  material.data.stR1 = new Float32Array([0, 0, -1, 0]);
  material.data.stR2 = new Float32Array([0, 0, -1, 0]);
  material.data.stR3 = new Float32Array([0, 0, -1, 0]);
}

export interface Ripples {
  /** Run once per look tick, BEFORE `material.update()`. */
  update(time: number, dt: number): void;
}

export function createRipples(course: Course, material: ToonMaterial | Material3D): Ripples {
  const secs = course.sections;
  const total = secs[secs.length - 1].s;
  const rt = material.data.stRt as Float32Array;
  const slots = [material.data.stR0, material.data.stR1, material.data.stR2, material.data.stR3] as Float32Array[];
  let next = 0;
  let lastT = 0;
  let lastSpawn = -10;
  let lastX = Number.NaN;
  let lastZ = Number.NaN;
  let prevAbove = 0;

  const clear = (): void => {
    for (const s of slots) s[2] = -1;
    next = 0;
    lastSpawn = -10;
    lastX = Number.NaN;
    lastZ = Number.NaN;
  };

  return {
    update(time: number, dt: number): void {
      // the harness resets the look clock before each view: the rings of the old clock are void
      if (time < lastT - 1e-4) clear();
      lastT = time;
      rt[0] = time;

      const px = WIND.playerX;
      const pz = WIND.playerZ;
      const above = WIND.playerY - groundY(px, pz) - EYE;
      // nearest section of the course (170 sections: cheap)
      let best = 0;
      let bd = Infinity;
      for (let k = 0; k < secs.length; k++) {
        const d2 = (secs[k].x - px) ** 2 + (secs[k].z - pz) ** 2;
        if (d2 < bd) {
          bd = d2;
          best = k;
        }
      }
      const sec = secs[best];
      const lat = (px - sec.x) * sec.nx + (pz - sec.z) * sec.nz;
      const along = (px - sec.x) * sec.tx + (pz - sec.z) * sec.tz;
      // in the water: inside the banks, past the basin join, short of the lip, on or just above the ground (not flying)
      const inWater = bd < 25 && Math.abs(lat) < sec.w / 2 + 0.1 && sec.s > 1.0 && sec.s < total - 10 && above < 1.6;
      if (inWater && dt > 0) {
        const spawn = (k: number): void => {
          const s = slots[next];
          // ribbon uv: x = -lateral offset along the left normal, y = arc length
          s[0] = -lat;
          s[1] = sec.s + along;
          s[2] = time;
          s[3] = k;
          next = (next + 1) % RIPPLE_SLOTS;
          lastSpawn = time;
          lastX = px;
          lastZ = pz;
        };
        const since = time - lastSpawn;
        const moved = Number.isNaN(lastX) ? 99 : Math.hypot(px - lastX, pz - lastZ);
        if (prevAbove > 0.3 && above <= 0.05 && since >= 0.15) spawn(1.5);
        else if (since >= MOVE_GAP && moved >= MOVE_MIN) spawn(1.0);
        else if (since >= STAND_GAP) spawn(0.75);
      }
      prevAbove = above;
    },
  };
}
