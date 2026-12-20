import { Matrix4, type BatchedMesh3D, type Geometry3D, type ShaderBit } from '@pixi/3d';
import { MeshBuilder, mat4Compose, mulberry32 } from '../../../geometry/kit/index.ts';
import { PALETTE, lin } from '../../../look/palette';
import { sampleCliffDrop, sampleMeadowHeight } from '../../Heightfield';
import { TREE_SITES } from '../layout';
import { getForestTrees, siteBaseY } from '../trees/forest';
import { WIND } from '../wind';
import { FLOWER_CLASS, flowerClassAt, flowerNear } from './MeadowGroundCover';
import { meadowSwipe, swipeRingArrival } from './meadowGrassBit';
import { COVER_TREES_W3, pathDistance, underLipCap } from './meadowPatches';

/**
 * Drift life (owner: nature, wave 3 M1; creative round 1, Do next 4c and Missing 9). Lives in the butterfly batch of
 * FoliageBuilder.ts (same toon material, so it costs only the new petal geometry: +1 opaque draw):
 *  - cliff leaves: leaves that blow in off the sea, past the windswept cliff tree, across the F2 frame;
 *  - meadow petals: petals that lift from the flower drifts (and pale lime blossom from the crowns), drift downwind
 *    and settle; the gust front lifts them higher as it passes;
 *  - footstep petals: walking through flowers kicks up a few petals of that flower and a grass bit (pooled);
 *  - (wave 5, nature 6) swipe swirl: an F swipe's wind ring (meadowGrassBit SWIPE_RING) throws the petals of the
 *    flowers ahead (and a few grass bits) up in a spiral as its front reaches them (same pool, 0 extra draws).
 * Colours come from a per-instance tint (`driftTintBit`, instance `dlTint`), so every petal colour is one draw.
 */

/** Footstep kicks fired since load (check: none while the trailer plays). */
let footKicks = 0;
export function driftLifeCheck(): { footKicks: number } {
  return { footKicks };
}
(globalThis as { __driftLifeCheck?: () => { footKicks: number } }).__driftLifeCheck = driftLifeCheck;

/**
 * (wave 6, nature 6) True while the player drives the camera (mode 'fps' or 'fly'). The trailer ('trailer') and a
 * capture camera ('cinematic') drag the player along the camera, so footstep life must not answer them. Read through
 * the capture API (main.ts `__sunlit.engine`, lead-owned); before it exists the page is in free play.
 */
export function playerDriven(): boolean {
  const mode = (globalThis as { __sunlit?: { engine?: { cameraMode?: string } } }).__sunlit?.engine?.cameraMode;
  return mode === undefined || mode === 'fps' || mode === 'fly';
}

/** Fragment tint per instance (butterflies and leaves keep [1, 1, 1, 1]). Runs before celToonBit. */
export const driftTintBit: ShaderBit = {
  name: 'meadowDriftTint',
  bindings: { instance: { dlTint: 'vec4<f32>' } },
  gpu: {
    fragment: {
      material: /* wgsl */ `
  albedo = albedo * instance.dlTint.rgb;
`,
    },
  },
};

/** A small cupped petal (7.5 x 5.5 cm), near white so the instance tint sets its colour. */
export function buildDriftPetal(): MeshBuilder {
  const b = new MeshBuilder();
  const L = 0.075;
  const W = 0.055;
  const cup = 0.012;
  // base (z -L/2) .. tip (z +L/2): half width as a share of W
  const prof: [number, number][] = [[-0.5, 0], [-0.36, 0.3], [-0.12, 0.47], [0.12, 0.5], [0.33, 0.43], [0.46, 0.24], [0.5, 0]];
  const spine: number[] = [];
  const left: number[] = [];
  const right: number[] = [];
  for (const [zz, hw] of prof) {
    const t = zz + 0.5;
    const v = 0.74 + 0.26 * Math.min(1, t * 1.6);
    const cS: [number, number, number, number] = [v * 0.97, v * 0.97, v * 0.95, 1];
    const cE: [number, number, number, number] = [Math.min(1, v * 1.04), Math.min(1, v * 1.04), Math.min(1, v * 1.02), 1];
    spine.push(b.addVertex(0, 0, zz * L, 0, 1, 0, 0.5, t, cS));
    left.push(b.addVertex(-hw * W, cup * (hw / 0.5) ** 2, zz * L, 0, 1, 0, 0, t, hw > 0 ? cE : cS));
    right.push(b.addVertex(hw * W, cup * (hw / 0.5) ** 2, zz * L, 0, 1, 0, 1, t, hw > 0 ? cE : cS));
  }
  for (let i = 0; i < prof.length - 1; i++) {
    b.quad(spine[i], left[i], left[i + 1], spine[i + 1]);
    b.quad(spine[i], spine[i + 1], right[i + 1], right[i]);
  }
  return b;
}

const sstep = (e0: number, e1: number, x: number) => {
  const t = Math.min(1, Math.max(0, (x - e0) / (e1 - e0)));
  return t * t * (3 - 2 * t);
};
const gustAt = (x: number, z: number) => {
  const d = x * WIND.dirX + z * WIND.dirZ - WIND.gustCoord;
  return Math.exp(-(d * d) / 50);
};
/** The cliff-top surface (the drop removed), so things off the edge fly at lip height. */
const topAt = (x: number, z: number) => sampleMeadowHeight(x, z) + 18 * sampleCliffDrop(x, z);

const CLIFF_LEAVES = 14;
/** (wave 3 M2) F2 read the 14 small dark leaves as specks: 8 fly, larger and lighter (the other slots stay hidden). */
const CLIFF_SHOWN = 8;
const CLIFF_SIZE = 1.6;
const CLIFF_TINT = [1.45, 1.4, 1.0];
const PETALS = 16;
const FOOT_PETALS = 20;
const FOOT_GRASS = 8;
/** (wave 5, nature 6) A swipe throws petals from at most this many flowers (2 each: the pool keeps room for steps). */
const SWIRL_FLOWERS = 4;
const SWIRL_GRASS = 3;
/** Slots this module uses in the butterfly batch. */
export const DRIFT_SLOTS = CLIFF_LEAVES + PETALS + FOOT_PETALS + FOOT_GRASS;

/** Petal tints (linear): poppy, buttercup, lace, bluebell (FLOWER_CLASS order), then lime blossom. */
const TINTS: number[][] = (() => {
  const red = lin(PALETTE.clothRed);
  const gold = lin(PALETTE.gold);
  const cream = lin(PALETTE.clothCream);
  const blue = lin(PALETTE.clothBlue);
  const mag = lin(PALETTE.crystalMagenta);
  const warm = lin(PALETTE.leafWarm);
  return [
    [red[0] * 1.05, red[1] * 1.1, red[2] * 1.1],
    [gold[0], gold[1] * 1.05, gold[2]],
    [cream[0], cream[1], cream[2]],
    [blue[0] * 0.75 + mag[0] * 0.25, blue[1] * 0.75 + mag[1] * 0.25, blue[2] * 0.75 + mag[2] * 0.25],
    [cream[0] * 0.72 + warm[0] * 0.28, cream[1] * 0.72 + warm[1] * 0.28, cream[2] * 0.72 + warm[2] * 0.28],
  ];
})();
const BLOSSOM = 4;
const GRASS_TINT = [0.82, 1.0, 0.78];

interface Petal {
  period: number;
  life: number;
  offset: number;
  seed: number;
  cycle: number;
  ok: boolean;
  x0: number;
  y0: number;
  z0: number;
  peak: number;
  speed: number;
  ph: number;
  size: number;
  crown: boolean;
}

interface Kick {
  age: number;
  life: number;
  x: number;
  y: number;
  z: number;
  vx: number;
  vy: number;
  vz: number;
  ph: number;
  size: number;
  landed: boolean;
  /** (wave 5, nature 6) Turn rate (rad/s) of the horizontal velocity: a swipe petal spirals; 0 = a footstep kick. */
  swirl: number;
}

export interface DriftLife {
  update(time: number, dt: number, player: { x: number; y: number; z: number }): void;
}

/**
 * Fills DRIFT_SLOTS slots of `batch` from `first` on (geometry, material and passes are set here). The batch must
 * carry the `dlTint` instance data and the material must include `driftTintBit`.
 */
export function buildDriftLife(
  batch: BatchedMesh3D,
  first: number,
  material: Parameters<BatchedMesh3D['setMaterialAt']>[1],
  leafGeos: Geometry3D[],
  passes: number,
): DriftLife {
  const petalGeo = buildDriftPetal().toGeometry();
  const m = new Matrix4();
  const hide = (slot: number) => {
    m.fromArray(mat4Compose({ position: [0, -500, 0], scale: [0, 0, 0] }));
    batch.setMatrixAt(slot, m);
  };
  const cliffSlot = first;
  const petalSlot = cliffSlot + CLIFF_LEAVES;
  const footSlot = petalSlot + PETALS;
  const grassSlot = footSlot + FOOT_PETALS;
  for (let i = 0; i < DRIFT_SLOTS; i++) {
    const s = first + i;
    const leaf = s < petalSlot || s >= grassSlot;
    batch.setGeometryAt(s, leaf ? leafGeos[i % 3 === 2 ? 1 : 0] : petalGeo);
    batch.setMaterialAt(s, material);
    batch.setPassesAt(s, passes);
    batch.setInstanceDataAt(s, 'dlTint', 1, 1, 1, 1);
    hide(s);
  }
  for (let i = 0; i < FOOT_GRASS; i++) batch.setInstanceDataAt(grassSlot + i, 'dlTint', GRASS_TINT[0], GRASS_TINT[1], GRASS_TINT[2], 1);
  for (let i = 0; i < CLIFF_LEAVES; i++) batch.setInstanceDataAt(cliffSlot + i, 'dlTint', CLIFF_TINT[0], CLIFF_TINT[1], CLIFF_TINT[2], 1);
  let tintDirty = true;
  const setTint = (slot: number, c: number[]) => {
    batch.setInstanceDataAt(slot, 'dlTint', c[0], c[1], c[2], 1);
    tintDirty = true;
  };

  // --- cliff leaves: world-fixed, a pure function of time (upwind of the windswept tree, over the drop) ---
  // the frozen wave 3 tree list (meadowPatches): an appended TREE_SITE further west never becomes the cliff tree
  const cliffTree = COVER_TREES_W3.reduce((a, t) => (t.x < a.x ? t : a), COVER_TREES_W3[0]);
  const rand = mulberry32(83021);
  const cliff = Array.from({ length: CLIFF_LEAVES }, (_, i) => ({
    period: 7.5 + rand() * 4,
    offset: rand() * 11 + i * 0.9,
    seed: 5000 + i * 3571,
    size: 2.0 + rand() * 0.6,
  }));

  // --- meadow petals: placed around the camera when each cycle starts (re-placed on a camera jump) ---
  const petals: Petal[] = Array.from({ length: PETALS }, (_, i) => {
    const period = 6.5 + rand() * 4;
    return {
      period, life: period * (0.7 + rand() * 0.15), offset: rand() * period, seed: 9000 + i * 6007, cycle: -1e9, ok: false,
      x0: 0, y0: 0, z0: 0, peak: 0, speed: 0, ph: 0, size: 1, crown: false,
    };
  });
  let camX = 0, camY = 0, camZ = 0, fwX = 0, fwZ = -1;
  let lastCX = Infinity, lastCY = Infinity, lastCZ = Infinity;
  const placePetal = (P: Petal, slot: number) => {
    const rng = mulberry32(P.seed + P.cycle * 7919);
    P.ok = false;
    P.crown = rng() < 0.3;
    if (P.crown) {
      // pale lime blossom from a crown in front of the camera
      const forestTrees = getForestTrees();
      if (forestTrees.length > 0) {
        let best = -1, bd = Infinity;
        for (let k = 0; k < forestTrees.length; k++) {
          const t = forestTrees[k];
          const dx = t.crownX - camX, dz = t.crownZ - camZ;
          const d = Math.hypot(dx, dz);
          if (d < 5 || d > 30 || (dx * fwX + dz * fwZ) / d < 0.55) continue;
          const score = d * (0.6 + rng());
          if (score < bd) { bd = score; best = k; }
        }
        if (best >= 0) {
          const t = forestTrees[best];
          const a = rng() * Math.PI * 2;
          const r = Math.sqrt(rng()) * 0.65 * t.crownRadiusXZ;
          P.x0 = t.crownX + Math.cos(a) * r;
          P.z0 = t.crownZ + Math.sin(a) * r;
          P.y0 = t.crownY + (rng() * 2 - 1) * 0.55 * t.crownRadiusY;
          P.peak = P.y0 + 0.2 + rng() * 0.4;
          setTint(slot, TINTS[BLOSSOM]);
          P.ok = true;
        } else P.crown = false;
      } else {
        let best = -1, bd = Infinity;
        for (let k = 0; k < TREE_SITES.length; k++) {
          const t = TREE_SITES[k];
          const dx = t.x - camX, dz = t.z - camZ;
          const d = Math.hypot(dx, dz);
          if (d < 5 || d > 30 || (dx * fwX + dz * fwZ) / d < 0.55) continue;
          const score = d * (0.6 + rng());
          if (score < bd) { bd = score; best = k; }
        }
        if (best >= 0) {
          const t = TREE_SITES[best];
          const a = rng() * Math.PI * 2;
          const r = (1 + rng() * 2) * t.scale;
          P.x0 = t.x + Math.cos(a) * r;
          P.z0 = t.z + Math.sin(a) * r;
          // (wave 5 M2) a spur tree stands on the hull crest, far above the heightfield there
          P.y0 = (siteBaseY(t) ?? sampleMeadowHeight(P.x0, P.z0)) + (3.6 + rng() * 2) * t.scale;
          P.peak = P.y0 + 0.2 + rng() * 0.4;
          setTint(slot, TINTS[BLOSSOM]);
          P.ok = true;
        } else P.crown = false;
      }
    }
    if (!P.crown) {
      for (let attempt = 0; attempt < 8 && !P.ok; attempt++) {
        const d = 5.5 + 17 * Math.pow(rng(), 1.2);
        const a = (rng() * 2 - 1) * 0.75;
        const ca = Math.cos(a), sa = Math.sin(a);
        const ax = camX + (fwX * ca - fwZ * sa) * d;
        const az = camZ + (fwZ * ca + fwX * sa) * d;
        if (sampleCliffDrop(ax, az) > 0.05 || pathDistance(ax, az) < 1.9) continue;
        // lift from a real flower near the spot when there is one (its colour), else a stray buttercup/lace petal
        const f = flowerNear(ax, az, 2.5);
        const cls = f >= 0 ? flowerClassAt(f) : rng() < 0.5 ? FLOWER_CLASS.buttercup : FLOWER_CLASS.lace;
        P.x0 = ax;
        P.z0 = az;
        P.y0 = sampleMeadowHeight(ax, az) + 0.3;
        P.peak = P.y0 + 0.9 + rng() * 1.3;
        setTint(slot, TINTS[cls]);
        P.ok = true;
      }
    }
    P.speed = 1.1 + rng() * 0.9;
    P.ph = rng() * Math.PI * 2;
    P.size = 1.05 + rng() * 0.45;
    // (wave 5 M2, creative round 4) a petal whose flight crosses a raised cliff-lip block (F2: it read as a poppy
    // clipping the rock face) sits this cycle out. After every rng draw, so the other petals keep their flights.
    // (samples ~0.3-0.5 m apart along the flight; each one also tests a 1.2 m ring: a petal in front of the dark face
    // read as a clip too)
    if (P.ok) {
      for (let k = 0; k <= 36 && P.ok; k++) {
        const a = (k / 36) * P.life;
        const sway = Math.sin(a * 1.9 + P.ph) * 0.45;
        const x = P.x0 + WIND.dirX * P.speed * a - WIND.dirZ * sway;
        const z = P.z0 + WIND.dirZ * P.speed * a + WIND.dirX * sway;
        if (x > -22) continue;
        for (let j = 0; j < 9 && P.ok; j++) {
          const r = j === 0 ? 0 : 1.2, t = (j * Math.PI) / 4;
          if (underLipCap(x + r * Math.cos(t), z + r * Math.sin(t))) P.ok = false;
        }
      }
    }
  };

  // --- footstep kicks: a pool of petals and grass bits ---
  const kicks: Kick[] = Array.from({ length: FOOT_PETALS + FOOT_GRASS }, () => ({
    age: 0, life: 0, x: 0, y: 0, z: 0, vx: 0, vy: 0, vz: 0, ph: 0, size: 0, landed: true, swirl: 0,
  }));
  let nextPetal = 0;
  let nextGrass = 0;
  let prevX = NaN, prevZ = NaN;
  let walked = 0;
  const kickRng = mulberry32(44017);
  const kicked = new Map<number, number>();
  const spawnKick = (grass: boolean, x: number, y: number, z: number, mx: number, mz: number, tint?: number[]) => {
    const i = grass ? FOOT_PETALS + nextGrass : nextPetal;
    if (grass) nextGrass = (nextGrass + 1) % FOOT_GRASS;
    else nextPetal = (nextPetal + 1) % FOOT_PETALS;
    const K = kicks[i];
    const side = (kickRng() * 2 - 1) * 0.55;
    K.age = 0;
    K.life = 2.0 + kickRng() * 0.9;
    K.x = x + (kickRng() - 0.5) * 0.25;
    K.y = y;
    K.z = z + (kickRng() - 0.5) * 0.25;
    K.vx = mx * (0.7 + kickRng() * 0.7) - mz * side;
    K.vz = mz * (0.7 + kickRng() * 0.7) + mx * side;
    K.vy = 1.35 + kickRng() * 0.75;
    K.ph = kickRng() * Math.PI * 2;
    K.size = grass ? 0.9 + kickRng() * 0.3 : 1.0 + kickRng() * 0.35;
    K.landed = false;
    K.swirl = 0;
    footKicks++;
    if (tint) setTint(footSlot + i, tint);
  };

  // --- (wave 5, nature 6) swipe swirl: from the same pool, on its own rng (seeded from the swipe), so the footstep
  // stream keeps its draws and a fired swipe repeats exactly. Each kick waits (negative age) until the ring front
  // reaches it, leaves outward and along the stroke (right to left: a turn about +Y), and its velocity keeps turning
  // that way while it rises, so it spirals up and floats down.
  let lastSwipeT = WIND.swipe.t;
  const swirlSeen = new Set<number>();
  const spawnSwirlKick = (grass: boolean, x: number, y: number, z: number, nx: number, nz: number, wait: number,
    rng: () => number, tint?: number[]) => {
    // a free slot first, else the one furthest through its life (a second swipe must not pop the first one's petals)
    const lo = grass ? FOOT_PETALS : 0, hi = grass ? kicks.length : FOOT_PETALS;
    let i = lo, best = -Infinity;
    for (let j = lo; j < hi; j++) {
      const q = kicks[j].age >= kicks[j].life ? 2 : kicks[j].age / kicks[j].life;
      if (q > best) { best = q; i = j; }
    }
    const K = kicks[i];
    const out = 0.6 + rng() * 0.6;
    const along = 1.0 + rng() * 0.7;
    K.age = -wait;
    K.life = 2.6 + rng() * 0.9;
    K.x = x + (rng() - 0.5) * 0.3;
    K.y = y;
    K.z = z + (rng() - 0.5) * 0.3;
    // outward (n) plus along the stroke: the tangent (nz, -nx) of a turn about +Y
    K.vx = nx * out + nz * along;
    K.vz = nz * out - nx * along;
    // below eye height (seen from below, a petal shows its unlit side and reads as ash against the sky)
    K.vy = 1.7 + rng() * 0.6;
    K.ph = rng() * Math.PI * 2;
    K.size = grass ? 0.9 + rng() * 0.3 : 1.05 + rng() * 0.35;
    K.landed = false;
    // negative: the velocity rotation below turns about -Y for a positive rate
    K.swirl = -(3.2 + rng() * 1.6);
    if (tint) setTint(footSlot + i, tint);
  };
  const spawnSwirl = (S: { x: number; z: number; age: number; yaw: number }) => {
    // seeded from the swipe's place and time: a standing player gets a new swirl each swipe, a capture repeats it
    const rng = mulberry32(((Math.round(S.x * 97) * 73856093) ^ (Math.round(S.z * 89) * 19349663)
      ^ (Math.round(WIND.swipe.t * 60) * 83492791)) >>> 0);
    const fx = -Math.sin(S.yaw), fz = -Math.cos(S.yaw);
    const at = (a: number, d: number) => {
      const ca = Math.cos(a), sa = Math.sin(a);
      const nx = fx * ca - fz * sa, nz = fz * ca + fx * sa;
      return { nx, nz, x: S.x + nx * d, z: S.z + nz * d };
    };
    swirlSeen.clear();
    let flowers = 0;
    // the nearest flowers first: rings 1.5-4.5 m out from the ring centre (not in the camera's face), +-62 deg
    for (let ring = 0; ring < 4; ring++) {
      const d = 1.5 + ring;
      for (let k = -3; k <= 3; k++) {
        const P = at(k * 0.36 + (rng() - 0.5) * 0.2, d);
        if (flowers >= SWIRL_FLOWERS) continue;
        const f = flowerNear(P.x, P.z, 0.6);
        if (f < 0 || swirlSeen.has(f)) continue;
        swirlSeen.add(f);
        flowers++;
        const cls = flowerClassAt(f);
        const py = sampleMeadowHeight(P.x, P.z) + (cls === FLOWER_CLASS.lace ? 0.6 : 0.32);
        const wait = Math.max(0, swipeRingArrival(d) - S.age);
        for (let j = 0; j < 2; j++) spawnSwirlKick(false, P.x, py, P.z, P.nx, P.nz, wait, rng, TINTS[cls]);
      }
    }
    // a few grass bits from the lawn ahead (not on the path, not over the drop)
    for (let j = 0; j < SWIRL_GRASS; j++) {
      const d = 1.2 + rng() * 2.5;
      const P = at((rng() * 2 - 1) * 0.9, d);
      if (pathDistance(P.x, P.z) < 2 || sampleCliffDrop(P.x, P.z) > 0.05) continue;
      const wait = Math.max(0, swipeRingArrival(d) - S.age);
      spawnSwirlKick(true, P.x, sampleMeadowHeight(P.x, P.z) + 0.25, P.z, P.nx, P.nz, wait, rng);
    }
  };

  return {
    update(time: number, dt: number, player: { x: number; y: number; z: number }) {
      const cam = batch.view3d?.camera;
      if (cam) {
        camX = cam.position.x;
        camY = cam.position.y;
        camZ = cam.position.z;
        const q = cam.quaternion;
        const fx = -2 * (q.x * q.z + q.w * q.y);
        const fz = -(1 - 2 * (q.x * q.x + q.y * q.y));
        const fl = Math.hypot(fx, fz) || 1;
        fwX = fx / fl;
        fwZ = fz / fl;
      }
      const jumped = Math.hypot(camX - lastCX, camY - lastCY, camZ - lastCZ) > 5;
      lastCX = camX;
      lastCY = camY;
      lastCZ = camZ;
      const dX = WIND.dirX, dZ = WIND.dirZ;

      // cliff leaves
      for (let i = 0; i < CLIFF_SHOWN; i++) {
        const L = cliff[i];
        const tt = time + L.offset;
        const cycle = Math.floor(tt / L.period);
        const a = tt - cycle * L.period;
        const rng = mulberry32(L.seed + cycle * 104729);
        const back = 5 + rng() * 6;
        const across = (rng() * 2 - 1) * 3.2;
        const sx = cliffTree.x - dX * back - dZ * across;
        const sz = cliffTree.z - dZ * back + dX * across;
        const y0 = topAt(cliffTree.x, cliffTree.z) + (3.2 + rng() * 3) * cliffTree.scale;
        const speed = 2.3 + rng() * 1.1;
        const ph = rng() * Math.PI * 2;
        const sway = Math.sin(a * 1.6 + ph) * 0.8;
        const px = sx + dX * speed * a - dZ * sway;
        const pz = sz + dZ * speed * a + dX * sway;
        const ground = topAt(px, pz) + 0.05;
        const py = Math.max(ground, y0 - 0.32 * a + Math.sin(a * 2.2 + ph) * 0.25 + 0.7 * gustAt(px, pz));
        const fade = sstep(0, 0.6, a) * (1 - sstep(L.period * 0.78, L.period * 0.95, a));
        const s = L.size * CLIFF_SIZE * fade;
        const landed = py <= ground + 1e-3;
        m.fromArray(mat4Compose({
          position: [px, py, pz],
          rotation: [landed ? 0.05 : Math.sin(a * 2.9 + ph) * 1.2, a * 1.5 + ph, landed ? 0.05 : Math.cos(a * 3.3 + ph) * 1.0],
          scale: [s, s, s],
        }));
        batch.setMatrixAt(cliffSlot + i, m);
      }

      // meadow petals
      for (let i = 0; i < PETALS; i++) {
        const P = petals[i];
        const tt = time + P.offset;
        const cycle = Math.floor(tt / P.period);
        if (cycle !== P.cycle || jumped) {
          P.cycle = cycle;
          placePetal(P, petalSlot + i);
        }
        const a = tt - cycle * P.period;
        if (!P.ok || a >= P.life) {
          hide(petalSlot + i);
          continue;
        }
        const u = a / P.life;
        const sway = Math.sin(a * 1.9 + P.ph) * 0.45;
        const px = P.x0 + dX * P.speed * a - dZ * sway;
        const pz = P.z0 + dZ * P.speed * a + dX * sway;
        const ground = sampleMeadowHeight(px, pz) + 0.03;
        const rise = P.crown ? 0.12 : 0.35;
        const up = u < rise ? P.y0 + (P.peak - P.y0) * sstep(0, 1, u / rise) : P.peak + (ground - P.peak) * sstep(0, 1, (u - rise) / (1 - rise));
        const py = Math.max(ground, up + Math.sin(a * 4.3 + P.ph) * 0.07 + 0.8 * gustAt(px, pz) * (1 - sstep(0.85, 1, u)));
        const landed = py <= ground + 1e-3;
        const s = P.size * sstep(0, 0.06, u) * (1 - sstep(0.86, 1, u));
        m.fromArray(mat4Compose({
          position: [px, py, pz],
          rotation: [landed ? 0.04 : Math.sin(a * 3.1 + P.ph) * 1.3, a * 1.7 + P.ph, landed ? 0.04 : Math.cos(a * 2.6 + P.ph) * 1.1],
          scale: [s, s, s],
        }));
        batch.setMatrixAt(petalSlot + i, m);
      }

      // (wave 5, nature 6) a new swipe throws the swirl; a reset clock (sceneTime clears WIND.swipe) drops one in flight
      if (WIND.swipe.t !== lastSwipeT) {
        lastSwipeT = WIND.swipe.t;
        const S = meadowSwipe();
        if (S) spawnSwirl(S);
        else if (lastSwipeT < -1e8) {
          for (const K of kicks) {
            if (K.swirl === 0) continue;
            K.age = K.life;
            K.swirl = 0;
          }
        }
      }

      // footsteps: every 0.45 m walked on the ground, kick what is just ahead of the feet
      // (wave 6, nature 6) only in free play: the trailer camera drags the player along, so it kicked petals in the
      // low shots (t 5.0-7.4)
      const px0 = player.x, pz0 = player.z;
      if (Number.isFinite(prevX) && playerDriven()) {
        const step = Math.hypot(px0 - prevX, pz0 - prevZ);
        const groundY = sampleMeadowHeight(px0, pz0);
        const grounded = Math.abs(player.y - 1.7 - groundY) < 0.4;
        if (step < 2 && grounded && dt > 0 && step / dt > 0.8) {
          walked += step;
          if (walked > 0.45) {
            walked = 0;
            const mx = (px0 - prevX) / step, mz = (pz0 - prevZ) / step;
            const fx = px0 + mx * 0.75, fz = pz0 + mz * 0.75;
            const f = flowerNear(fx, fz, 0.75);
            const last = f >= 0 ? kicked.get(f) : undefined;
            if (f >= 0 && (last === undefined || time - last > 5)) {
              kicked.set(f, time);
              const cls = flowerClassAt(f);
              const fy = sampleMeadowHeight(fx, fz) + (cls === FLOWER_CLASS.lace ? 0.6 : 0.32);
              const n = 2 + (kickRng() < 0.5 ? 1 : 0);
              for (let k = 0; k < n; k++) spawnKick(false, fx, fy, fz, mx, mz, TINTS[cls]);
              spawnKick(true, fx, fy - 0.1, fz, mx, mz);
            } else if (pathDistance(fx, fz) > 2 && sampleCliffDrop(fx, fz) < 0.05 && kickRng() < 0.3) {
              spawnKick(true, fx, sampleMeadowHeight(fx, fz) + 0.25, fz, mx, mz);
            }
          }
        }
      }
      prevX = px0;
      prevZ = pz0;
      for (let i = 0; i < kicks.length; i++) {
        const K = kicks[i];
        const slot = footSlot + i;
        if (K.age >= K.life) {
          hide(slot);
          continue;
        }
        if (K.age < 0) {
          // a swipe kick waiting for the ring front
          K.age += dt;
          hide(slot);
          continue;
        }
        K.age += dt;
        if (!K.landed) {
          K.vy -= 3.0 * dt;
          if (K.swirl !== 0) {
            const ang = K.swirl * dt, c = Math.cos(ang), sn = Math.sin(ang);
            const vx = K.vx * c - K.vz * sn;
            K.vz = K.vx * sn + K.vz * c;
            K.vx = vx;
            K.swirl *= Math.exp(-0.9 * dt);
          }
          // a swirl keeps its spin longer (less drag toward the wind)
          const drag = Math.exp((K.swirl !== 0 ? -0.8 : -1.6) * dt);
          K.vx = K.vx * drag + dX * 0.7 * (1 - drag);
          K.vz = K.vz * drag + dZ * 0.7 * (1 - drag);
          if (K.vy < -0.55) K.vy = -0.55; // petals float down
          K.x += K.vx * dt;
          K.y += K.vy * dt;
          K.z += K.vz * dt;
          const g = sampleMeadowHeight(K.x, K.z) + 0.03;
          if (K.y <= g && K.vy < 0) {
            K.y = g;
            K.landed = true;
          }
        }
        const fl = K.landed ? 0 : Math.sin(K.age * 6 + K.ph) * 0.12;
        const s = K.size * sstep(0, 0.05, K.age) * (1 - sstep(K.life * 0.7, K.life, K.age));
        const grass = i >= FOOT_PETALS;
        m.fromArray(mat4Compose({
          position: [K.x - dZ * fl, K.y, K.z + dX * fl],
          rotation: K.landed ? [0.04, K.ph, 0.04] : [Math.sin(K.age * 5.1 + K.ph) * 1.4, K.age * 2.4 + K.ph, Math.cos(K.age * 4.3 + K.ph) * 1.2],
          scale: grass ? [s * 0.32, s, s * 1.1] : [s, s, s],
        }));
        batch.setMatrixAt(slot, m);
      }

      if (tintDirty) {
        batch.instanceData.update();
        tintDirty = false;
      }
    },
  };
}
