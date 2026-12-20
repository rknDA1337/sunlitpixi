import {
  BatchedMesh3D,
  Container3D,
  Matrix4,
  Mesh3D,
  RenderPassBit,
  type Vector3,
} from '@pixi/3d';
import { mat4Compose } from '../geometry/kit/index.ts';
import { buildMeadowGroundCover, createGroundCoverSeed } from './meadow/foliage/MeadowGroundCover';
import { buildWindRibbons } from './meadow/foliage/windRibbons';
import { buildDandelionSeeds } from './meadow/foliage/dandelionSeeds';
import { buildDandelionPuffs, type PuffSite } from './meadow/foliage/dandelionPuffs';
import { inCrag, inOverlookBase, inStream, onWall } from './meadow/foliage/seamsW5';
import { meadowSwipe, swipeRingArrival } from './meadow/foliage/meadowGrassBit';
import { DRIFT_SLOTS, buildDriftLife, driftTintBit, playerDriven } from './meadow/foliage/driftLife';
import {
  BUTTERFLY_STYLES,
  DANDELION_PUFF_HEIGHT,
  buildButterflyWing,
  buildDandelion,
  buildDriftLeaf,
} from './meadow/foliage/groundCoverGeometry';
import { WIND } from './meadow/wind';
import { LIFE_ON, onLifeFallback, onLifeLive } from './meadow/life/lifeFlag';
import { COVER_TREES_W3, groundCoverMask, inLateClearing } from './meadow/foliage/meadowPatches';
import { makeToon } from '../look/materials';
import { mulberry32 } from '../engine/mathUtils';
import { sampleCliffDrop, sampleMeadowHeight, samplePathFactor } from './Heightfield';

export interface FoliageHandles {
  update(time: number, dt: number, playerPos: Vector3): void;
  triggerDandelionBurstAt(x: number, y: number, z: number): void;
}

export interface PrebuiltGroundCover {
  root: Container3D;
  groundCover: ReturnType<typeof buildMeadowGroundCover>;
}

export function createFoliageGroundCover(overworldRoot: Container3D): PrebuiltGroundCover {
  const root = new Container3D({ label: 'meadow-foliage', parent: overworldRoot });
  const groundCover = buildMeadowGroundCover(root);
  return { root, groundCover };
}

function isChainVisible(n: Container3D): boolean {
  let cur: Container3D | null = n;
  while (cur) {
    if (!cur.visible) return false;
    cur = cur.parent;
  }
  return true;
}

export function buildMeadowFoliage(
  overworldRoot: Container3D,
  opts?: { deferGroundCover?: boolean },
): FoliageHandles & { attachGroundCover(): void } {
  const root = new Container3D({ label: 'meadow-foliage', parent: overworldRoot });
  const rand = mulberry32(9001);

  // --- 1. Batched ground cover (optionally seeded in Stage 1 and built during Stage 2 overlap) ---
  let groundCover: ReturnType<typeof buildMeadowGroundCover> | null = opts?.deferGroundCover
    ? null
    : buildMeadowGroundCover(root);
  let groundSeed: { dispose(): void } | null = opts?.deferGroundCover ? createGroundCoverSeed(root) : null;
  const attachGroundCover = () => {
    if (groundCover) return;
    groundSeed?.dispose();
    groundSeed = null;
    groundCover = buildMeadowGroundCover(root);
  };

  // --- 2. Trees moved to the meadow composer (src/world/meadow/Trees.ts, own seed). Wind: src/world/meadow/wind.ts ---

  // --- 2b. Wind ribbons: tapered cream strokes riding WIND (one transparent draw) ---
  const ribbons = buildWindRibbons(root);

  // --- 3. Dandelion clocks (wave 6, nature 6: their seeds are dandelionSeeds.ts; a step or a swipe blows a clock) ---
  // the stalk only: the seed head is a camera-facing sprite (dandelionPuffs.ts) centred just over the stem top
  const stemTop: number[] = [];
  const dandelionGeo = buildDandelion(4401, true, stemTop).toGeometry();
  // a blown clock: the same stalk with a bare seed head
  const bareGeo = buildDandelion(4401, false).toGeometry();
  const dandelionMat = makeToon('cloud', { vertexColors: true, label: 'meadow-dandelion' });
  const dandelions: { x: number; y: number; z: number; mesh: Mesh3D; poppedAt: number; bare: boolean }[] = [];
  const puffSites: PuffSite[] = [];
  for (let i = 0; i < 70; i++) {
    const dx = (rand() - 0.5) * 44;
    const dz = -16 + rand() * 48;
    if (samplePathFactor(dx, dz) > 0.2 || sampleCliffDrop(dx, dz) > 0.15 || groundCoverMask(dx, dz) < 0.9) continue;
    const gy = sampleMeadowHeight(dx, dz) - 0.02;
    const rotY = rand() * Math.PI * 2;
    const sy = 0.85 + rand() * 0.35;
    // (wave 4) a clearing added after the layout freeze (layoutW3.ts): skip AFTER the rng draws, so the others stay put
    if (inLateClearing(dx, dz, 0.3)) continue;
    // (wave 6) nor in the stream corridor (wave 5), under a rim crag or a wall (two clocks stood in the water)
    if (inStream(dx, dz) || inCrag(dx, dz) || onWall(dx, dz) || inOverlookBase(dx, dz)) continue;
    const mesh = new Mesh3D({
      geometry: dandelionGeo,
      material: dandelionMat,
      position: { x: dx, y: gy, z: dz },
      rotation: { x: 0, y: rotY, z: 0 },
      scale: { x: 1, y: sy, z: 1 },
      castShadow: false,
      parent: root,
    });
    // y: the clock's centre (the stalk scales with sy)
    dandelions.push({ x: dx, y: gy + DANDELION_PUFF_HEIGHT * sy, z: dz, mesh, poppedAt: -1e9, bare: false });
    mesh.updateLocalTransform();
    const e = mesh.localTransform.elements;
    const hx = stemTop[0], hy = stemTop[1] + 0.01, hz = stemTop[2];
    puffSites.push({
      x: e[0] * hx + e[4] * hy + e[8] * hz + e[12],
      y: e[1] * hx + e[5] * hy + e[9] * hz + e[13],
      z: e[2] * hx + e[6] * hy + e[10] * hz + e[14],
      s: sy,
    });
  }
  const seeds = buildDandelionSeeds(root, dandelions);
  const puffs = buildDandelionPuffs(root, puffSites);
  /** A blown clock grows back after this long (s), once the player is this far away (m). */
  const REGROW = 16;
  const REGROW_AWAY = 6;
  const popped = (i: number, t: number) => {
    const d = dandelions[i];
    // until it has grown back (a bare clock with the player near stays bare)
    return d.poppedAt > -1e8 && t >= d.poppedAt;
  };
  const blow = (i: number, t0: number, dirX: number, dirZ: number, swirl: number) => {
    const d = dandelions[i];
    if (d.poppedAt > -1e8) return;
    d.poppedAt = t0;
    seeds.burst(i, t0, dirX, dirZ, swirl);
  };
  // capture hook: blow the nearest clock 2-8 m in front of the camera as a step would (proof frames only)
  (globalThis as { __dandelionStep?: () => number }).__dandelionStep = () => {
    const cam = root.view3d?.camera;
    if (!cam) return -1;
    const q = cam.quaternion;
    let fx = -2 * (q.x * q.z + q.w * q.y), fz = -(1 - 2 * (q.x * q.x + q.y * q.y));
    const fl = Math.hypot(fx, fz) || 1;
    fx /= fl;
    fz /= fl;
    let best = -1, bd = Infinity;
    dandelions.forEach((d, i) => {
      const dx = d.x - cam.position.x, dz = d.z - cam.position.z, dd = Math.hypot(dx, dz);
      if (d.poppedAt < -1e8 && dd > 2 && dd < 8 && (dx * fx + dz * fz) / dd > 0.8 && dd < bd) { bd = dd; best = i; }
    });
    if (best >= 0) blow(best, WIND.time, fx, fz, 0);
    return best;
  };
  let prevPX = NaN, prevPZ = NaN;
  let lastTime = -Infinity;
  let lastSwipeT = WIND.swipe.t;

  // --- 4. Butterflies: real two-sided wings that flap (left/right wing slots roll around the body) ---
  const m = new Matrix4();
  const BF = 18;
  // driftTintBit: per-instance tint for the drift petals (butterflies and leaves keep white)
  const wingMat = makeToon('creature', { vertexColors: true, doubleSided: true, outline: false, extraBits: [driftTintBit], label: 'meadow-butterfly' });
  const wingGeos = BUTTERFLY_STYLES.map((_, s) => [buildButterflyWing(s, 1).toGeometry(), buildButterflyWing(s, -1).toGeometry()]);
  // drifting leaves share the batch and the material (one draw per leaf variant)
  const LEAVES = 16;
  const butterflyBatch = new BatchedMesh3D({
    size: BF * 2 + LEAVES + DRIFT_SLOTS,
    instanceData: { dlTint: { value: [1, 1, 1, 1], type: 'vec4<f32>' } },
    label: 'butterflies',
    parent: root,
  });
  const bfState = Array.from({ length: BF }, (_, i) => {
    const bx = (rand() - 0.5) * 28;
    const bz = -10 + rand() * 40;
    const style = i % wingGeos.length;
    for (let k = 0; k < 2; k++) {
      butterflyBatch.setGeometryAt(i * 2 + k, wingGeos[style][k]);
      butterflyBatch.setMaterialAt(i * 2 + k, wingMat);
      butterflyBatch.setPassesAt(i * 2 + k, RenderPassBit.OPAQUE);
    }
    return { cx: bx, cz: bz, radius: 1.5 + rand() * 2.5, speed: 0.7 + rand() * 0.6, phase: rand() * Math.PI * 2, size: 0.9 + rand() * 0.5 };
  });
  // sim-10 (gpuSimLife, default ON in the slice; `?gpuSimLife=0` = off): the GPU swarm replaces these 18 on its first drawn frame (onLifeLive); they come
  // back if the GPU pass fails (onLifeFallback). Flag off: never hidden.
  let bfHidden = false;
  if (LIFE_ON) {
    const setBf = (hide: boolean): void => {
      bfHidden = hide;
      for (let i = 0; i < BF * 2; i++) butterflyBatch.setVisibleAt(i, !hide);
    };
    onLifeLive(() => setBf(true));
    onLifeFallback(() => setBf(false));
  }

  // --- 5. Drifting leaves: a few leaves let go from the nearer crowns and drift downwind, tumbling, then settle ---
  const leafGeos = [buildDriftLeaf(0).toGeometry(), buildDriftLeaf(1).toGeometry()];
  // Uses the frozen wave-3 tree list so late site additions never alter leaf release positions.
  const leafTrees = COVER_TREES_W3.filter((t) => t.z > -20 && Math.abs(t.x) < 24);
  const leafState = Array.from({ length: LEAVES }, (_, i) => {
    const slot = BF * 2 + i;
    butterflyBatch.setGeometryAt(slot, leafGeos[i % 3 === 2 ? 1 : 0]);
    butterflyBatch.setMaterialAt(slot, wingMat);
    butterflyBatch.setPassesAt(slot, RenderPassBit.OPAQUE);
    const t = leafTrees[Math.floor(rand() * leafTrees.length)];
    const a = rand() * Math.PI * 2;
    const rr = 1 + rand() * 2.2 * t.scale;
    const sx = t.x + Math.cos(a) * rr;
    const sz = t.z + Math.sin(a) * rr;
    return {
      sx, sz, sy: sampleMeadowHeight(sx, sz) + (4.2 + rand() * 2.2) * t.scale,
      period: 9 + rand() * 6, offset: rand() * 20, phase: rand() * Math.PI * 2, size: 0.85 + rand() * 0.4,
    };
  });

  // --- 6. Drift life (wave 3): cliff leaves past the windswept tree, meadow petals, footstep petals ---
  const drift = buildDriftLife(butterflyBatch, BF * 2 + LEAVES, wingMat, leafGeos, RenderPassBit.OPAQUE);


  return {
    attachGroundCover,
    triggerDandelionBurstAt(x: number, y: number, z: number) {
      // the nearest clock within 2.5 m of the point blows (away from it)
      void y;
      let best = -1, bd = 2.5;
      dandelions.forEach((d, i) => {
        const dd = Math.hypot(d.x - x, d.z - z);
        if (d.poppedAt < -1e8 && dd < bd) { bd = dd; best = i; }
      });
      if (best < 0) return;
      const d = dandelions[best];
      const l = Math.hypot(d.x - x, d.z - z) || 1;
      blow(best, WIND.time, (d.x - x) / l, (d.z - z) / l, 0);
    },
    update(time: number, dt: number, playerPos: Vector3) {
      if (!isChainVisible(root)) return;
      // Ground cover reads WIND (gust front, time, player) every frame.
      groundCover?.update();
      ribbons.update();

      // Update butterflies: drifting loops, bobbing, quick wing beats with glide pauses
      for (let i = 0; !bfHidden && i < bfState.length; i++) {
        const b = bfState[i];
        const a = time * b.speed + b.phase;
        const wob = Math.sin(time * 0.9 + b.phase * 3) * 0.6;
        const bx = b.cx + Math.cos(a) * b.radius + wob * 0.4;
        const bz = b.cz + Math.sin(a) * b.radius;
        const by = sampleMeadowHeight(bx, bz) + 0.95 + Math.sin(time * 3.1 + b.phase) * 0.22 + Math.sin(time * 7.3 + b.phase * 2) * 0.05;
        const yaw = Math.atan2(-Math.sin(a), Math.cos(a)) + wob * 0.5;
        const beat = Math.sin(time * 17 + b.phase * 5);
        const glide = 0.55 + 0.45 * Math.max(0, Math.sin(time * 1.3 + b.phase * 7));
        const flapAng = 0.35 + 0.95 * beat * glide;
        for (let k = 0; k < 2; k++) {
          const roll = k === 0 ? flapAng : -flapAng;
          m.fromArray(mat4Compose({ position: [bx, by, bz], rotation: [0.12, yaw, roll], scale: [b.size, b.size, b.size] }));
          butterflyBatch.setMatrixAt(i * 2 + k, m);
        }
      }

      // Drifting leaves: release from the crown, drift downwind with a side-to-side flutter, tumble, land and fade
      for (let i = 0; i < leafState.length; i++) {
        const L = leafState[i];
        const cyc = ((time + L.offset) % L.period) / L.period;
        const t = cyc * L.period;
        const sway = Math.sin(t * 1.4 + L.phase) * 0.7;
        const px = L.sx + WIND.dirX * t * 0.95 - WIND.dirZ * sway;
        const pz = L.sz + WIND.dirZ * t * 0.95 + WIND.dirX * sway;
        const ground = sampleMeadowHeight(px, pz) + 0.04;
        const fall = L.sy - t * 0.62 + Math.sin(t * 2.3 + L.phase) * 0.18;
        const landed = fall <= ground;
        const py = Math.max(ground, fall);
        const fade = 1 - Math.max(0, (cyc - 0.85) / 0.15);
        const s = L.size * fade * Math.min(1, cyc * 12);
        const rx = landed ? 0.05 : Math.sin(t * 2.7 + L.phase) * 1.1;
        const rz = landed ? 0.05 : Math.cos(t * 3.1 + L.phase) * 0.9;
        m.fromArray(mat4Compose({ position: [px, py, pz], rotation: [rx, t * 1.2 + L.phase, rz], scale: [s, s, s] }));
        butterflyBatch.setMatrixAt(BF * 2 + i, m);
      }

      drift.update(time, dt, playerPos);

      // (wave 6, nature 6) dandelion clocks: a step or a swipe blows one (free play only: the trailer camera drags the
      // player along); a reset scene clock (captures) brings every clock back
      if (time < lastTime - 1e-6) {
        for (const d of dandelions) {
          d.poppedAt = -1e9;
          if (d.bare) d.mesh.geometry = dandelionGeo;
          d.bare = false;
        }
        seeds.reset();
        prevPX = NaN;
      }
      lastTime = time;
      const live = playerDriven();
      const px = playerPos.x, pz = playerPos.z;
      if (live && Number.isFinite(prevPX) && dt > 0) {
        const step = Math.hypot(px - prevPX, pz - prevPZ);
        const grounded = Math.abs(playerPos.y - 1.7 - sampleMeadowHeight(px, pz)) < 0.4;
        if (step < 2 && grounded && step / dt > 0.8) {
          const mx = (px - prevPX) / step, mz = (pz - prevPZ) / step;
          // a clock at the feet, or just ahead of them
          dandelions.forEach((d, i) => {
            if (d.poppedAt > -1e8) return;
            const dx = d.x - px, dz = d.z - pz;
            const dd = Math.hypot(dx, dz);
            if (dd > 1.7) return;
            const ahead = (dx * mx + dz * mz) / (dd || 1);
            if (dd > 0.9 && ahead < 0.3) return;
            // pushed along the walk and a little away from the feet
            let bx = mx + (0.6 * dx) / (dd || 1), bz = mz + (0.6 * dz) / (dd || 1);
            const bl = Math.hypot(bx, bz) || 1;
            bx /= bl;
            bz /= bl;
            blow(i, time, bx, bz, 0);
          });
        }
      }
      prevPX = px;
      prevPZ = pz;
      // a new swipe: its wind ring blows the nearest clocks ahead (at most 3) as its front reaches them
      if (WIND.swipe.t !== lastSwipeT) {
        lastSwipeT = WIND.swipe.t;
        const S = live ? meadowSwipe() : null;
        if (S) {
          const fx = -Math.sin(S.yaw), fz = -Math.cos(S.yaw);
          const near = dandelions
            .map((d, i) => ({ i, dx: d.x - S.x, dz: d.z - S.z, dd: Math.hypot(d.x - S.x, d.z - S.z) }))
            .filter((c) => c.dd < 5.5 && c.dd > 0.05 && (c.dx * fx + c.dz * fz) / c.dd > 0.2)
            .sort((a, b) => a.dd - b.dd)
            .slice(0, 3);
          for (const c of near) {
            blow(c.i, time + Math.max(0, swipeRingArrival(c.dd) - S.age), c.dx / c.dd, c.dz / c.dd, -1);
          }
        }
      }
      for (const d of dandelions) {
        if (d.poppedAt < -1e8) continue;
        if (!d.bare && time >= d.poppedAt) {
          d.mesh.geometry = bareGeo;
          d.bare = true;
        }
        if (time >= d.poppedAt + REGROW && Math.hypot(px - d.x, pz - d.z) > REGROW_AWAY) {
          d.mesh.geometry = dandelionGeo;
          d.bare = false;
          d.poppedAt = -1e9;
        }
      }
      seeds.update(popped);
      puffs.update((i) => dandelions[i].bare);
    },
  };
}
