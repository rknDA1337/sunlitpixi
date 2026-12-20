import { Container3D, Mesh3D } from '@pixi/3d';
import { MeshBuilder, createSimplexNoise3D, hexToLinear, icosphere, makeRng, type RGBA } from '../../../geometry/kit/index.ts';
import { makeToon } from '../../../look/materials';
import { PALETTE } from '../../../look/palette';
import { sampleCliffDrop, sampleMeadowHeight } from '../../Heightfield';
import { GREEN, clearingMask, pathDistance } from './meadowPatches';
import { BOULDER_SITES, type BoulderSite } from './sites';
import { rimRockSites } from './edgeLip';
import { springCurbSites, springNotchStone } from './springBasin';
import { cragDist } from './seamsW5';
// wave 8 slice (nature-8): PBR granite for the boulder mesh behind natRock; the toon material otherwise
import { NAT_ROCK_ON, makeNatBoulderMaterial } from '../../../look/pbr/natRock';
import { enableZPrepass } from '../../../engine/depthPrepass';

/**
 * Mossy meadow boulders (owner: meadow, wave 2 M4). Chunky rounded stones with a few flat cut faces, sunk a
 * quarter into the turf, a moss cap on the upward faces and darker feet. ONE merged mesh: one opaque draw and one
 * shadow draw; no outline (outlines are for landmarks, creatures and the chest).
 */

const mixC = (a: readonly number[], b: readonly number[], t: number): RGBA => [
  a[0] + (b[0] - a[0]) * t,
  a[1] + (b[1] - a[1]) * t,
  a[2] + (b[2] - a[2]) * t,
  1,
];
const sstep = (e0: number, e1: number, x: number) => {
  const t = Math.min(1, Math.max(0, (x - e0) / (e1 - e0)));
  return t * t * (3 - 2 * t);
};

/** Boulders the builder keeps (not on the path, in a clearing or over the cliff face). */
export function placedBoulders(): BoulderSite[] {
  return BOULDER_SITES.filter(
    (b) => pathDistance(b.x, b.z) > b.r + 1.2 && clearingMask(b.x, b.z) < 0.05 && sampleCliffDrop(b.x, b.z) < 0.25,
  );
}

export function buildBoulders(root: Container3D): Mesh3D {
  const rng = makeRng(8801);
  const nShape = createSimplexNoise3D(8802);
  const nMoss = createSimplexNoise3D(8803);
  const STONES = [
    hexToLinear(PALETTE.stoneMid),
    mixC(hexToLinear(PALETTE.stoneMid), hexToLinear(PALETTE.stoneCool), 0.45),
    mixC(hexToLinear(PALETTE.cliffRock), hexToLinear(PALETTE.stoneLight), 0.35),
  ];
  const MOSS = mixC(mixC(GREEN.moss, GREEN.mid, 0.35), GREEN.leafDeep, 0.2);
  const MOSS_LIGHT = mixC(mixC(GREEN.moss, GREEN.light, 0.45), GREEN.tip, 0.2);
  const b = new MeshBuilder();

  const addStone = (site: BoulderSite, rng: ReturnType<typeof makeRng>, skip = false): void => {
    const part = new MeshBuilder();
    part.append(icosphere(1, 2));
    const seed = rng.range(0, 100);
    // flat cut faces: project vertices beyond a few random planes onto them (chunky, hand-cut look)
    const cuts = Array.from({ length: rng.int(3, 5) }, () => {
      const a = rng.range(0, Math.PI * 2);
      const e = rng.range(-0.2, 0.9);
      const n = [Math.cos(a) * Math.cos(e), Math.sin(e), Math.sin(a) * Math.cos(e)];
      return { n, d: rng.range(0.62, 0.8) };
    });
    const pos = part.positions;
    for (let i = 0; i < part.vertexCount; i++) {
      let x = pos[i * 3], y = pos[i * 3 + 1], z = pos[i * 3 + 2];
      const k = 1 + nShape(x * 1.3 + seed, y * 1.3, z * 1.3) * 0.16 + nShape(x * 3.1 + seed, y * 3.1, z * 3.1) * 0.05;
      x *= k; y *= k; z *= k;
      for (const c of cuts) {
        const dd = x * c.n[0] + y * c.n[1] + z * c.n[2] - c.d;
        if (dd > 0) { x -= c.n[0] * dd; y -= c.n[1] * dd; z -= c.n[2] * dd; }
      }
      pos[i * 3] = x;
      pos[i * 3 + 1] = y;
      pos[i * 3 + 2] = z;
    }
    const yaw = rng.range(0, Math.PI * 2);
    const sx = site.r * rng.range(0.95, 1.15);
    const sz = site.r * rng.range(0.8, 1.0);
    const sy = site.r * site.squash;
    const gy = sampleMeadowHeight(site.x, site.z);
    const stone = STONES[rng.int(0, STONES.length - 1)];
    const tone = rng.range(0.88, 1.05);
    // (wave 5) a skipped stone still drew its rng above, so the stones after it keep their shapes
    if (skip) return;
    const ca = Math.cos(yaw), sa = Math.sin(yaw);
    for (let i = 0; i < part.vertexCount; i++) {
      const lx = pos[i * 3] * sx, ly = pos[i * 3 + 1] * sy, lz = pos[i * 3 + 2] * sz;
      const wx = site.x + lx * ca - lz * sa;
      const wz = site.z + lx * sa + lz * ca;
      // sunk about a quarter into the ground (the ground follows the slope under it)
      pos[i * 3] = wx;
      pos[i * 3 + 1] = ly + sampleMeadowHeight(wx, wz) * 0.35 + gy * 0.65 + sy * 0.5;
      pos[i * 3 + 2] = wz;
    }
    part.computeNormals({ mode: 'smooth' });
    const nrm = part.normals;
    part.forEachVertex((v) => {
      const up = nrm[v.index * 3 + 1];
      const wn = nMoss(v.x * 1.6, v.y * 1.6, v.z * 1.6) * 0.5 + nMoss(v.x * 4.2, v.y * 4.2, v.z * 4.2) * 0.25;
      const moss = sstep(0.4, 0.52, up + wn * 0.5) * site.moss;
      const hgt = (v.y - (gy - sy * 0.1)) / Math.max(sy * 1.6, 0.01);
      const feet = 0.68 + 0.32 * sstep(0.0, 0.45, hgt);
      // (wave 8 slice, nature-8: with natRock the colour is only the tone x the sunk foot, read as AO by the PBR granite)
      const c = NAT_ROCK_ON ? [tone, tone, tone] : mixC(mixC(stone, [0, 0, 0], 1 - tone), mixC(MOSS, MOSS_LIGHT, sstep(0.55, 0.9, up) * 0.6), moss);
      part.setColorAt(v.index, [c[0] * feet, c[1] * feet, c[2] * feet, 1]);
    });
    b.append(part);
  };
  for (const site of placedBoulders()) addStone(site, rng);
  // (wave 4 M1) rim rocks on the walking edge (edgeLip.ts): own rng, after the meadow boulders, so those keep their shapes
  const rrng = makeRng(8871);
  // (wave 5) a rim rock whose centre lies inside a rim crag is left out (the crag is the rock there)
  for (const rr of rimRockSites()) addStone(rr, rrng, cragDist(rr.x, rr.z) < 0);
  // (wave 4 M1) the spring basin curb (springBasin.ts): own rng, last
  const crng = makeRng(8881);
  // (wave 5) the outflow notch: its stones are left out after their draws
  for (const cs of springCurbSites()) addStone(cs, crng, springNotchStone(cs));

  const geometry = b.toGeometry();
  const material = NAT_ROCK_ON ? makeNatBoulderMaterial(geometry) : makeToon('stone', { vertexColors: true, outline: false, label: 'meadow-boulders' });
  enableZPrepass(material);
  return new Mesh3D({
    geometry,
    material,
    castShadow: true,
    receiveShadow: true,
    label: 'meadow-boulders',
    parent: root,
  });
}
