import { Container3D, Mesh3D } from '@pixi/3d';
import { MeshBuilder, hexToLinear, icosphere, makeRng } from '../../../geometry/kit/index.ts';
import { makeToon } from '../../../look/materials';
import { PALETTE } from '../../../look/palette';
import { SLICE } from '../../../look/pbr/sliceFlag';
import { sliceTex } from '../../../look/pbr/texLoad';
import { makePbrTriplanar } from '../../../look/pbr/triplanar';
import { bindWetStone, markWetline, reflWetBits, reflWetPostBits } from '../../../look/refl/reflWetStone';
import { FORD_STONES } from '../foliage/pathStones';
import { type Course, groundY } from './course';
import { type StreamProfile } from './riverbed';

/**
 * Bank pebbles (owner: stream, wave 5 M2): small flattened stones along the waterline, half in the water, so the
 * stream sits IN the ground. Merged into one opaque mesh (no outline, no shadow). Skips the ford and the last 3 m (the lip).
 */
export function buildBanks(parent: Container3D, course: Course, profile?: StreamProfile): Mesh3D {
  const rng = makeRng(7141);
  const b = new MeshBuilder();
  const pebble = icosphere(1, 1);
  const bigStone = icosphere(1, 2);
  const cool = hexToLinear(PALETTE.stoneCool);
  const light = hexToLinear(PALETTE.stoneLight);
  const secs = course.sections;
  const total = secs[secs.length - 1].s;
  const pushPebble = (s: Course['sections'][number], lat: number, along: number, r: number, kIdx: number, wetBias = 1.0): void => {
    const x = s.x + s.nx * lat + s.tx * along;
    const z = s.z + s.nz * lat + s.tz * along;
    if (FORD_STONES.some((f) => Math.hypot(f.x - x, f.z - z) < 1.1)) return;
    const v = rng.range(0.62, 1.0) * wetBias;
    const m = rng.range(0, 1);
    const c: [number, number, number, number] = [
      (cool[0] + (light[0] - cool[0]) * m) * v,
      (cool[1] + (light[1] - cool[1]) * m) * v,
      (cool[2] + (light[2] - cool[2]) * m) * v,
      1,
    ];
    const wy = profile ? profile.waterY[Math.min(kIdx, profile.waterY.length - 1)] : groundY(x, z) + 0.05;
    const y = profile ? Math.max(groundY(x, z), wy - 0.04) + r * 0.22 : groundY(x, z) + 0.02 + r * 0.3;
    // (refl-10 5D part 2, water-10 OK 2026-12-07) v0 + markWetline: the wet band height in COLOR_0.a; no-op unless refl10Wet
    const v0 = b.vertexCount;
    b.append(
      r > 0.22 ? bigStone : pebble,
      {
        position: [x, y, z],
        scale: [r * rng.range(1.0, 1.5), r * rng.range(0.5, 0.72), r * rng.range(0.8, 1.2)],
        rotation: [rng.range(-0.15, 0.15), rng.range(0, 6.28), rng.range(-0.15, 0.15)],
      },
      { color: c },
    );
    // (refl-10) the wet band's waterline is the visible water: the ribbon's film rides 0.04 m over ground above the level
    // (water-9, ribbon.ts rows k > 3), so take the same max at the nearest interior ribbon column (|lat| <= 0.93 half-width)
    const lc = Math.max(-0.465 * s.w, Math.min(0.465 * s.w, lat));
    const wyWet = profile && kIdx > 3 ? Math.max(wy, groundY(s.x + s.nx * lc + s.tx * along, s.z + s.nz * lc + s.tz * along) + 0.04) : wy;
    markWetline(b, v0, wyWet);
  };

  if (SLICE.on && profile) {
    // Sculpted mossy cheek boulders & wet cobbles framing the basin outflow spillway (s = 0.2 .. 2.6 m)
    for (const [kIdx, side, r, wet] of [
      [1, 1, 0.24, 0.72],
      [1, -1, 0.26, 0.72],
      [3, 1, 0.17, 0.65],
      [3, -1, 0.19, 0.65],
      [5, 0.75, 0.14, 0.62],
      [5, -0.82, 0.15, 0.62],
    ] as const) {
      const s = secs[Math.min(kIdx, secs.length - 1)];
      pushPebble(s, side * (s.w * 0.5 + 0.08), rng.range(-0.15, 0.15), r, kIdx, wet);
    }
  }

  let next = 3.4;
  for (let k = 4; k < secs.length - 4; k++) {
    const s = secs[k];
    if (s.s < next || s.s > total - 11) continue;
    // bend strength: how far the tangent turns over +-2 m; gravel gathers on the inner bank of a bend
    const a0 = secs[k - 4];
    const a1 = secs[k + 4];
    const turn = (a1.tx - a0.tx) * s.nx + (a1.tz - a0.tz) * s.nz;
    const bend = Math.min(1, Math.abs(turn) * 5);
    const inner = turn >= 0 ? 1 : -1;
    next = s.s + rng.range(2.0, 4.6) * (1 - 0.5 * bend);
    if (bend < 0.25 && rng.range(0, 1) < 0.3) continue;
    const side = bend > 0.25 && rng.range(0, 1) < 0.8 ? inner : rng.range(0, 1) < 0.5 ? -1 : 1;
    const n = 1 + Math.floor(rng.range(0, 2.2) + bend * 2.5);
    for (let i = 0; i < n; i++) {
      const r = rng.range(0.07, 0.17);
      pushPebble(s, side * (s.w / 2 + rng.range(-0.08, 0.26)), rng.range(-0.35, 0.35) + i * 0.12, r, k, 0.85);
    }
  }

  if (SLICE.on) {
    const material = makePbrTriplanar({
      label: 'meadow-stream-banks',
      texA: sliceTex('stoneA'),
      texB: sliceTex('stoneB'),
      scale: 1.5,
      sharpness: 5,
      aoStrength: 0.9,
      roughMul: 0.65,
      grade: { sat: 0.55, value: 0.82 },
      moss: { amount: 0.45, color: SLICE.season === 'summer' ? 0x4f7430 : 0x7a763a, upStart: 0.55, upEnd: 0.92, heightBias: 1.3, noiseScale: 2.2 },
      vc: { mode: 'value', ref: 0.55, albedoK: 0.95 },
      vertexColors: true,
      family: 'stone',
      outline: false,
      extraBits: reflWetBits('bank'),
      postBits: reflWetPostBits('bank'),
    });
    bindWetStone(material, 'bank');
    return new Mesh3D({ geometry: b.toGeometry(), material, castShadow: false, receiveShadow: true, label: 'meadow-stream-banks', parent });
  }

  const material = makeToon('stone', { vertexColors: true, outline: false, label: 'meadow-stream-banks' });
  return new Mesh3D({ geometry: b.toGeometry(), material, castShadow: false, receiveShadow: false, label: 'meadow-stream-banks', parent });
}
