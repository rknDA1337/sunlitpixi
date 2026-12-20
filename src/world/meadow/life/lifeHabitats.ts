import { mulberry32 } from '../../../geometry/kit/index.ts';
import { pathCenterX, sampleMeadowHeight } from '../../Heightfield';
import { FLOWER_CLASS, flowerClassAt, flowerNear } from '../foliage/MeadowGroundCover';
import { streamEdgeDist } from '../foliage/seamsW5';
import { DOF13 } from '../../../look/post/dofLook';
import { SPRING_SITE, STREAM_COURSE } from '../layout';
import { SIM2B } from './sim2bFlag';
// sim2-b: the cattail tips (read only; reeds.ts reaches no life / GPU-sim module, checked 2026-12-07)
import { reedPerches } from '../stream/reeds';

/**
 * sim-10 (camera-wake insects, Neon r5 plan step 1): the static tables of the insect pass, built lazily (the flowers
 * must be placed first: buildMeadowGroundCover fills the lookup that flowerNear reads).
 *
 * - homes: 2 vec4 per agent: (homeX, homeY, homeZ, homeR), (species, style, size, phase). Species 0 butterfly,
 *   1 dragonfly, 2 firefly, -1 inactive (dragonflies and fireflies come in later steps).
 * - perches: 1 vec4 each: (x, y, z, kind); kind 0 = a flower head.
 * The flower lookup has no position export, so a 1 m grid is probed with a 0.35 m radius: a hit puts the perch on the
 * probe point (within 0.35 m of a real flower), at the flower head height driftLife uses (lace 0.6 m, others 0.32 m).
 * r6 (Neon insects round 2): the corridors add the sword ruin (9.5, 4.0) and the oak stream; ids 0..13 are the hero
 * butterflies (size 2.15-2.55, bold styles; they cross the depth-of-field focus band, lifeSimWgsl.ts), the rest are
 * ambient (size 1.45-2.05). Homes sit higher (ground + 1.8 / 2.1). Style per id: LIFE_STYLE (insectGeometry.ts too).
 */
export const LIFE_AGENTS = 256;
// sim2-b dof13: 200 ambient butterflies when `?dof13=1` disables the hero lane.
export const LIFE_BUTTERFLIES = DOF13.on ? 200 : 168;
// r6b (Neon): 8 lane heroes (14 clumped into one band at the campfire); the other 6 fly as ambient ones.
// sim2-b dof13: disable hero focus-band lane (`?dof13=1`) so butterflies roam naturally without triggering DoF pull.
export const LIFE_HERO_BUTTERFLIES = DOF13.on ? 0 : 8;
export const LIFE_PERCHES = 128;
/**
 * sim2-b step 2 (`?sim2b=1`): GPU dragonflies (species 1) right after the butterflies, over the stream and the spring
 * basin (lifeSimWgsl.ts lfDragonfly, gpuDragonflies.ts). 0 without the flag.
 */
export const LIFE_DRAGONFLIES = SIM2B.on ? 24 : 0;
/**
 * sim2-b: with the dragonflies on, the flowers take perch slots 0..103 and slot 104 + n holds dragonfly n's own cattail
 * tip (stream/reeds.ts reedPerches; w = 1, or w = 0 for none). The butterflies search only the flower slots.
 */
export const LIFE_REED_SLOT0 = LIFE_PERCHES - 24;
/** Patrol homes of the dragonflies: (x, water y, z, patrol radius) and (1, style, size, stream heading yaw). */
function dragonflyHomes(n: number, rand: () => number): number[][] {
  // the stream centre line by arc length, without the last ~10 m (the lip and the waterfall over the rim)
  const pts = STREAM_COURSE;
  const cum = [0];
  for (let i = 1; i < pts.length; i++) cum.push(cum[i - 1] + Math.hypot(pts[i].x - pts[i - 1].x, pts[i].z - pts[i - 1].z));
  const sMax = cum[cum.length - 1] - 10;
  const at = (s: number): [number, number, number] => {
    let i = 1;
    while (i < pts.length - 1 && cum[i] < s) i++;
    const u = (s - cum[i - 1]) / Math.max(cum[i] - cum[i - 1], 1e-6);
    const dx = pts[i].x - pts[i - 1].x;
    const dz = pts[i].z - pts[i - 1].z;
    return [pts[i - 1].x + dx * u, pts[i - 1].z + dz * u, Math.atan2(dx, dz)];
  };
  const out: number[][] = [];
  const nSpring = Math.min(4, n);
  for (let k = 0; k < n; k++) {
    let x: number, z: number, yaw: number, r: number;
    if (k < nSpring) {
      // the spring basin: a tight hover round the pool
      const a = (k / nSpring) * Math.PI * 2 + rand() * 0.8;
      x = SPRING_SITE.x + Math.cos(a) * SPRING_SITE.r * 0.45;
      z = SPRING_SITE.z + Math.sin(a) * SPRING_SITE.r * 0.45;
      yaw = rand() * Math.PI * 2;
      r = 1.1;
    } else {
      // spread along the stream (stratified), each patrolling 2.5-4 m of it
      const s = 3 + ((k - nSpring + rand()) / (n - nSpring)) * (sMax - 3);
      [x, z, yaw] = at(s);
      r = 2.5 + rand() * 1.5;
    }
    // the style by index (gpuDragonflies.ts paints the same one per id)
    const style = k % 5;
    // storybook scale like the butterflies: a body of about 0.25 .. 0.34 m (the first try at 0.85 .. 1.15 read as specks)
    const size = 1.2 + rand() * 0.4;
    out.push([x, sampleMeadowHeight(x, z) + 0.05, z, r, 1, style, size, yaw]);
  }
  return out;
}

/** Wing style of butterfly `id` (insectGeometry.ts BOLD_STYLES): heroes favour the vivid ones. */
export function lifeStyle(id: number): number {
  // r6b: hero pairs contrast (monarch / morpho, saffron / swallowtail)
  return id < LIFE_HERO_BUTTERFLIES ? [0, 1, 2, 0, 1, 3, 0, 2][id % 8] : id % 4;
}

export interface LifeHabitats {
  homes: Float32Array<ArrayBuffer>;
  perches: Float32Array<ArrayBuffer>;
  perchCount: number;
  flowerHits: number;
}

const sstep = (e0: number, e1: number, x: number): number => {
  const t = Math.min(1, Math.max(0, (x - e0) / (e1 - e0)));
  return t * t * (3 - 2 * t);
};

/** 0..1: trailer corridors (winding path, sword ruin, oak stream, campfire glade; the plaza centre kept clear). */
function corridorWeight(x: number, z: number): number {
  const path = z > -26 && z < 38 ? 1 - sstep(3.5, 13, Math.abs(x - pathCenterX(z))) : 0;
  const sword = 1 - sstep(3.5, 13.5, Math.hypot(x - 9.5, z - 4.0));
  const glade = 1 - sstep(4, 11, Math.hypot(x + 7, z - 14));
  const stream = x > -4 && x < 46 && z > 17 && z < 38 ? 1 - sstep(1.5, 8.5, Math.max(0, streamEdgeDist(x, z))) : 0;
  const plaza = Math.hypot(x, z + 24) < 3.8 ? 0 : 1;
  return Math.max(path, sword, glade, stream * 0.9) * plaza;
}

export function buildLifeHabitats(): LifeHabitats {
  const homes = new Float32Array(LIFE_AGENTS * 8);
  const perches = new Float32Array(LIFE_PERCHES * 4);
  const rand = mulberry32(51023);

  // flower spots along the corridors (one per flower)
  const seen = new Set<number>();
  const cands: { x: number; z: number; y: number; w: number }[] = [];
  for (let z = -30; z <= 42; z += 1) {
    for (let x = -24; x <= 46; x += 1) {
      const w = corridorWeight(x, z);
      if (w < 0.15) continue;
      const f = flowerNear(x, z, 0.35);
      if (f < 0 || seen.has(f)) continue;
      seen.add(f);
      const head = flowerClassAt(f) === FLOWER_CLASS.lace ? 0.6 : 0.32;
      cands.push({ x, z, y: sampleMeadowHeight(x, z) + head, w });
    }
  }
  // weighted pick without replacement (key = u^(1/w)), the strongest corridor spots first
  const keyed = cands.map((c) => ({ c, k: Math.pow(rand(), 1 / c.w) })).sort((a, b) => b.k - a.k);
  const perchCount = Math.min(LIFE_DRAGONFLIES > 0 ? LIFE_REED_SLOT0 : LIFE_PERCHES, keyed.length);
  for (let i = 0; i < perchCount; i++) {
    const c = keyed[i].c;
    perches.set([c.x, c.y, c.z, 0], i * 4);
  }

  // sim2-b: the dragonflies' own random stream (the butterflies' random draws are untouched; with the flag the flower
  // perches stop at 104, so the ambient butterflies' homes still shift a little)
  const dfHomes = LIFE_DRAGONFLIES > 0 ? dragonflyHomes(LIFE_DRAGONFLIES, mulberry32(77031)) : [];
  // each dragonfly's own cattail tip: the nearest free one within its patrol radius + 1.2 m of its home
  const usedReeds = new Set<number>();
  for (let k = 0; k < dfHomes.length && LIFE_REED_SLOT0 + k < LIFE_PERCHES; k++) {
    const h = dfHomes[k];
    let best = -1;
    let bestD = h[3] + 1.2;
    for (let r = 0; r < reedPerches.length; r++) {
      if (usedReeds.has(r)) continue;
      const d = Math.hypot(reedPerches[r][0] - h[0], reedPerches[r][2] - h[2]);
      if (d < bestD) {
        bestD = d;
        best = r;
      }
    }
    if (best >= 0) {
      usedReeds.add(best);
      const rp = reedPerches[best];
      perches.set([rp[0], rp[1], rp[2], 1], (LIFE_REED_SLOT0 + k) * 4);
    }
  }
  for (let i = 0; i < LIFE_AGENTS; i++) {
    const o = i * 8;
    if (i >= LIFE_BUTTERFLIES && i < LIFE_BUTTERFLIES + LIFE_DRAGONFLIES) {
      const h = dfHomes[i - LIFE_BUTTERFLIES];
      homes.set(h.slice(0, 4), o);
      homes.set(h.slice(4, 8), o + 4);
    } else if (i < LIFE_BUTTERFLIES) {
      const isHero = i < LIFE_HERO_BUTTERFLIES;
      let hx: number, hz: number;
      if (isHero) {
        // heroes: a ring over the sword ruin / path / stream belt (their home when the focus lane is off)
        const a = (i / LIFE_HERO_BUTTERFLIES) * Math.PI * 2;
        hx = 6.5 + Math.cos(a) * 9.0;
        hz = 5.5 + Math.sin(a) * 9.0;
      } else if (perchCount > 0) {
        const p = i % perchCount;
        hx = perches[p * 4] + (rand() - 0.5) * 2.4;
        hz = perches[p * 4 + 2] + (rand() - 0.5) * 2.4;
      } else {
        // no flowers yet: along the path
        hz = -20 + rand() * 56;
        hx = pathCenterX(hz) + (rand() - 0.5) * 12;
      }
      // size (render scale of the 0.105 m half-span wing): heroes 2.15-2.55 (about 0.45-0.54 m span), ambient 1.45-2.05
      const size = isHero ? 2.15 + rand() * 0.4 : 1.45 + rand() * 0.6;
      homes.set([hx, sampleMeadowHeight(hx, hz) + (isHero ? 2.1 : 1.8), hz, isHero ? 9.0 : 7.5], o);
      homes.set([0, lifeStyle(i), size, rand() * Math.PI * 2], o + 4);
    } else {
      homes.set([0, -500, 0, 1], o);
      homes.set([-1, 0, 1, 0], o + 4);
    }
  }
  return { homes, perches, perchCount, flowerHits: cands.length };
}
