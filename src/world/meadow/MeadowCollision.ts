import type { Vector3 } from '@pixi/3d';
import { clamp, lerp, smoothstep } from '../../engine/mathUtils';
import { SLICE } from '../../look/pbr/sliceFlag';
import { pathCenterX, sampleMeadowHeight } from '../Heightfield';
import { placedBoulders } from './foliage/boulders';
import { CLIFF_LIP_CAPS, CLIFF_LIP_CROWNS } from './foliage/cliffLipData';
import { rimRockSites } from './foliage/edgeLip';
import { ISLAND_CRAGS } from './foliage/islandCragData';
import { onRimArc, RIM_BAND_START, rimRadius } from './foliage/islandRim';
import { cragDist, WALL_HALF } from './foliage/seamsW5';
import { springCurbSites, springNotchStone } from './foliage/springBasin';
import { MEADOW_CRYSTALS } from './landmarks/meadowCrystalsSpec';
import { WIND_SOCK } from './landmarks/windSock';
import { WINDMILL } from './landmarks/windmillSpec';
import {
  CAMP_SITE,
  F4_CURBS,
  OVERLOOK_SITE,
  OVERLOOK_WALLS,
  PORTAL_SITE,
  SLICE_HERO_AMBER,
  SWORD_RUIN_SITE,
  TREE_SITES,
  WINDMILL_SITE,
} from './layout';
import { kindForSite, siteGroundY } from './trees/forest';
import type { TreeKind } from './trees/archetypes';

/** Tight player capsule radius (m) so the 0.1 m near-plane never clips walls while allowing close inspection. */
export const MEADOW_PLAYER_RADIUS = 0.28;
/** Lowest walkable meadow terrain height (m); west/north cliff drops plunge to -18..-21 m. */
export const MEADOW_WALK_FLOOR = -3.4;

export interface MeadowCollisionResult {
  floorY: number;
  onPier: boolean;
  onCliffCap: boolean;
  collided: boolean;
}

interface CircleCollider {
  readonly kind: 0;
  readonly cx: number;
  readonly cz: number;
  readonly r: number;
  readonly topY: number;
}

interface ObbCollider {
  readonly kind: 1;
  readonly cx: number;
  readonly cz: number;
  readonly hx: number;
  readonly hz: number;
  readonly cosY: number;
  readonly sinY: number;
  readonly topY: number;
}

interface CapsuleCollider {
  readonly kind: 2;
  readonly ax: number;
  readonly az: number;
  readonly bx: number;
  readonly bz: number;
  readonly dx: number;
  readonly dz: number;
  readonly invL2: number;
  readonly r: number;
  readonly topY: number;
}

type Collider = CircleCollider | ObbCollider | CapsuleCollider;

interface CapPoly {
  readonly y: number;
  readonly minX: number;
  readonly maxX: number;
  readonly minZ: number;
  readonly maxZ: number;
  readonly pts: readonly (readonly [number, number])[];
}

const STEP_UP_CLEARANCE = 0.16;
const MIN_COLLIDER_HEIGHT = 0.24;

// Overlook pier constants (kept in sync with tools/blender/overlook/overlook.py)
const PIER_LEN = Math.hypot(OVERLOOK_SITE.tip.x - OVERLOOK_SITE.x, OVERLOOK_SITE.tip.z - OVERLOOK_SITE.z);
const PIER_DECK_HW = 1.7;
const PIER_PROW_R = 2.55;
const PIER_PROW_UC = PIER_LEN - PIER_PROW_R;
const PIER_ARCH_U0 = PIER_PROW_UC - 3.1;
const PIER_ARCH_U1 = PIER_ARCH_U0 + 1.35;
const PIER_U_FLARE = PIER_ARCH_U1;
const PIER_ARCH_UC = (PIER_ARCH_U0 + PIER_ARCH_U1) * 0.5;
const PIER_SIN_Y = Math.sin(OVERLOOK_SITE.yaw);
const PIER_COS_Y = Math.cos(OVERLOOK_SITE.yaw);
let pierBaseY = 0;

let colliders: Collider[] | null = null;
let cliffCaps: CapPoly[] | null = null;
let cliffCrowns: CapPoly[] | null = null;

function makeCircle(cx: number, cz: number, r: number, topY: number): CircleCollider {
  return { kind: 0, cx, cz, r, topY };
}

function makeObb(cx: number, cz: number, hx: number, hz: number, yaw: number, topY: number): ObbCollider {
  return { kind: 1, cx, cz, hx, hz, cosY: Math.cos(yaw), sinY: Math.sin(yaw), topY };
}

function makeCapsule(ax: number, az: number, bx: number, bz: number, r: number, topY: number): CapsuleCollider {
  const dx = bx - ax;
  const dz = bz - az;
  const l2 = dx * dx + dz * dz;
  return { kind: 2, ax, az, bx, bz, dx, dz, invL2: l2 > 1e-8 ? 1 / l2 : 0, r, topY };
}

function buildCapPolys(src: readonly (readonly [number, readonly (readonly [number, number])[]])[]): CapPoly[] {
  return src.map(([y, pts]) => {
    let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
    for (let i = 0; i < pts.length; i++) {
      const [x, z] = pts[i];
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (z < minZ) minZ = z;
      if (z > maxZ) maxZ = z;
    }
    return { y, minX, maxX, minZ, maxZ, pts };
  });
}

function pointInPoly(x: number, z: number, poly: CapPoly): boolean {
  if (x < poly.minX || x > poly.maxX || z < poly.minZ || z > poly.maxZ) return false;
  let inside = false;
  const P = poly.pts;
  for (let i = 0, j = P.length - 1; i < P.length; j = i++) {
    const [xi, zi] = P[i];
    const [xj, zj] = P[j];
    if (zi > z !== zj > z && x < ((xj - xi) * (z - zi)) / (zj - zi) + xi) inside = !inside;
  }
  return inside;
}

function sampleCliffCapY(x: number, z: number): number | null {
  if (!cliffCaps) cliffCaps = buildCapPolys(CLIFF_LIP_CAPS);
  if (!cliffCrowns) cliffCrowns = buildCapPolys(CLIFF_LIP_CROWNS);
  let topY = -Infinity;
  let hit = false;
  for (let i = 0; i < cliffCaps.length; i++) {
    const c = cliffCaps[i];
    if (pointInPoly(x, z, c)) {
      hit = true;
      if (c.y + 0.02 > topY) topY = c.y + 0.02;
    }
  }
  if (!hit) return null;
  for (let i = 0; i < cliffCrowns.length; i++) {
    const c = cliffCrowns[i];
    if (pointInPoly(x, z, c) && c.y + 0.02 > topY) {
      topY = c.y + 0.02;
    }
  }
  return topY;
}

function angDiff(a0: number, a1: number): number {
  return ((a0 - a1 + Math.PI) % (Math.PI * 2) + Math.PI * 2) % (Math.PI * 2) - Math.PI;
}

function pierLocalToWorld(u: number, v: number): [number, number] {
  return [
    OVERLOOK_SITE.x + u * PIER_SIN_Y + v * PIER_COS_Y,
    OVERLOOK_SITE.z + u * PIER_COS_Y - v * PIER_SIN_Y,
  ];
}

function ensureStaticData(): Collider[] {
  if (colliders) return colliders;
  const list: Collider[] = [];

  // 1. Portal archway piers + fallen blocks (opening |x| <= 1.58 remains completely unobstructed)
  const px = PORTAL_SITE.x;
  const pz = PORTAL_SITE.z;
  list.push(makeObb(px - 2.20, pz, 0.60, 0.56, 0, Infinity));
  list.push(makeObb(px + 2.20, pz, 0.60, 0.56, 0, Infinity));
  for (const [fx, fz, fr, fh] of [
    [3.45, -0.35, 0.40, 0.42],
    [3.95, 0.75, 0.36, 0.38],
    [3.25, 0.55, 0.30, 0.62],
    [-3.40, -0.60, 0.28, 0.32],
  ] as const) {
    const wx = px + fx;
    const wz = pz + fz;
    list.push(makeCircle(wx, wz, fr, sampleMeadowHeight(wx, wz) + fh));
  }

  // 2. Meadow crystal clusters flanking the portal
  list.push(makeCircle(MEADOW_CRYSTALS[0].x, MEADOW_CRYSTALS[0].z, 0.72, sampleMeadowHeight(MEADOW_CRYSTALS[0].x, MEADOW_CRYSTALS[0].z) + 1.8));
  list.push(makeCircle(MEADOW_CRYSTALS[1].x, MEADOW_CRYSTALS[1].z, 0.62, sampleMeadowHeight(MEADOW_CRYSTALS[1].x, MEADOW_CRYSTALS[1].z) + 1.5));

  // 3. F4 threshold curbs (jumpable low ruin blocks)
  const [curbL, curbR] = F4_CURBS;
  list.push(makeObb(curbL.x, curbL.z, 0.36, 0.76, 0, sampleMeadowHeight(curbL.x, curbL.z) + 0.68));
  list.push(makeObb(curbR.x, curbR.z, 0.32, 0.62, 0, sampleMeadowHeight(curbR.x, curbR.z) + 0.56));

  // 4. Slice hero amber outcrop
  if (SLICE.on) {
    const ax = SLICE_HERO_AMBER.x;
    const az = SLICE_HERO_AMBER.z;
    const ay = sampleMeadowHeight(ax, az);
    list.push(makeCircle(ax, az, 0.36, ay + 1.3));
    list.push(makeCircle(ax - 0.60, az - 0.31, 0.44, sampleMeadowHeight(ax - 0.60, az - 0.31) + 0.55));
    list.push(makeCircle(ax + 0.17, az - 0.69, 0.34, sampleMeadowHeight(ax + 0.17, az - 0.69) + 0.38));
  }

  // 5. Windmill tower + broken ruin ring wall (leaves front entrance gap & back-left arch open)
  const mx = WINDMILL_SITE.x;
  const mz = WINDMILL_SITE.z;
  const my = sampleMeadowHeight(mx, mz);
  const mCos = Math.cos(WINDMILL.yaw);
  const mSin = Math.sin(WINDMILL.yaw);
  const millWorld = (bx: number, by: number): [number, number] => {
    const gx = bx;
    const gz = -by;
    return [mx + gx * mCos + gz * mSin, mz - gx * mSin + gz * mCos];
  };
  list.push(makeCircle(mx, mz, 2.65, Infinity));

  const RUIN_R = WINDMILL.footprint.ruinWall;
  const RUIN_GAP = 0.55;
  const ARCH_TH = (150 * Math.PI) / 180;
  const N_SEG = 24;
  for (let i = 0; i < N_SEG; i++) {
    const th0 = (i / N_SEG) * Math.PI * 2 - Math.PI;
    const th1 = ((i + 1) / N_SEG) * Math.PI * 2 - Math.PI;
    const thM = (th0 + th1) * 0.5;
    if (Math.abs(angDiff(thM, -Math.PI * 0.5)) < RUIN_GAP || Math.abs(angDiff(thM, ARCH_TH)) < 0.22) continue;
    const [wx0, wz0] = millWorld(Math.cos(th0) * RUIN_R, Math.sin(th0) * RUIN_R);
    const [wx1, wz1] = millWorld(Math.cos(th1) * RUIN_R, Math.sin(th1) * RUIN_R);
    const back = 0.5 + 0.5 * Math.cos(thM - (140 * Math.PI) / 180);
    const estH = Math.max(0.45, 0.55 + 2.3 * back * back);
    const segGround = sampleMeadowHeight((wx0 + wx1) * 0.5, (wz0 + wz1) * 0.5);
    list.push(makeCapsule(wx0, wz0, wx1, wz1, 0.28, segGround + estH));
  }
  // Back-left ruined arch piers
  const pxB = Math.cos(ARCH_TH) * RUIN_R;
  const pyB = Math.sin(ARCH_TH) * RUIN_R;
  const txB = -Math.sin(ARCH_TH);
  const tyB = Math.cos(ARCH_TH);
  for (const sd of [-1, 1]) {
    const [ax, az] = millWorld(pxB + txB * sd * 1.30, pyB + tyB * sd * 1.30);
    list.push(makeCircle(ax, az, 0.44, my + 3.0));
  }

  // 6. Adventurer's Camp (fire pit, two seat logs, chopping stump)
  const cx = CAMP_SITE.x;
  const cz = CAMP_SITE.z;
  const cy = sampleMeadowHeight(cx, cz);
  list.push(makeCircle(cx, cz, 0.56, cy + 1.2));
  for (const [lx, ly, ln, lr, rz] of [
    [-1.3, 0.2, 1.6, 0.18, 1.38],
    [0.25, 1.3, 1.45, 0.16, 0.1],
  ] as const) {
    const hx = (ln * 0.5 - lr * 0.4) * Math.cos(rz);
    const hy = (ln * 0.5 - lr * 0.4) * Math.sin(rz);
    const ax = cx + (lx - hx);
    const az = cz - (ly - hy);
    const bx = cx + (lx + hx);
    const bz = cz - (ly + hy);
    list.push(makeCapsule(ax, az, bx, bz, lr, sampleMeadowHeight(cx + lx, cz - ly) + lr * 2.0));
  }
  list.push(makeCircle(cx + 1.3, cz - 0.62, 0.28, sampleMeadowHeight(cx + 1.3, cz - 0.62) + 0.50));

  // 7. Sword-in-arch ruin (pedestal + twin piers)
  const sx = SWORD_RUIN_SITE.x;
  const sz = SWORD_RUIN_SITE.z;
  const sy = sampleMeadowHeight(sx, sz);
  const syaw = SWORD_RUIN_SITE.yaw;
  list.push(makeObb(sx, sz, 0.62, 0.62, syaw, sy + 0.85));
  const sc = Math.cos(syaw);
  const ss = Math.sin(syaw);
  for (const [side, h] of [[-1, 2.1], [1, 1.7]] as const) {
    const lx = side * 1.16;
    const wx = sx + lx * sc;
    const wz = sz - lx * ss;
    list.push(makeObb(wx, wz, 0.30, 0.34, syaw, sy + h));
  }

  // 8. Wayfinder signpost & cliff wind sock pole
  const signX = pathCenterX(6.2) - 1.65;
  list.push(makeCircle(signX, 6.2, 0.12, sampleMeadowHeight(signX, 6.2) + 2.2));
  list.push(makeCircle(WIND_SOCK.x, WIND_SOCK.z, 0.09, (sampleCliffCapY(WIND_SOCK.x, WIND_SOCK.z) ?? sampleMeadowHeight(WIND_SOCK.x, WIND_SOCK.z)) + 2.0));

  // 9. Tree trunks (tight bole radii)
  const TRUNK_RADII: Record<TreeKind, number> = {
    heroOak: 0.60,
    oak: 0.52,
    lime: 0.38,
    birch: 0.26,
    windswept: 0.34,
    windsweptRim: 0.36,
  };
  for (let i = 0; i < TREE_SITES.length; i++) {
    const t = TREE_SITES[i];
    const kind = kindForSite(t, i);
    const r = Math.max(0.20, TRUNK_RADII[kind] * t.scale);
    const baseY = siteGroundY(t);
    if (baseY >= MEADOW_WALK_FLOOR - 0.5) {
      list.push(makeCircle(t.x, t.z, r, Infinity));
    }
  }

  // 10. Boulders, rim rocks, spring curb stones & island crags
  for (const b of placedBoulders()) {
    const h = b.r * b.squash * 1.1;
    if (h >= MIN_COLLIDER_HEIGHT) {
      list.push(makeCircle(b.x, b.z, b.r * 0.84, sampleMeadowHeight(b.x, b.z) + h));
    }
  }
  for (const rr of rimRockSites()) {
    if (cragDist(rr.x, rr.z) < 0) continue;
    const h = rr.r * rr.squash * 1.1;
    if (h >= MIN_COLLIDER_HEIGHT) {
      list.push(makeCircle(rr.x, rr.z, rr.r * 0.82, sampleMeadowHeight(rr.x, rr.z) + h));
    }
  }
  for (const cs of springCurbSites()) {
    if (springNotchStone(cs)) continue;
    const h = cs.r * cs.squash * 1.05;
    if (h >= MIN_COLLIDER_HEIGHT) {
      list.push(makeCircle(cs.x, cs.z, cs.r * 0.80, sampleMeadowHeight(cs.x, cs.z) + h));
    }
  }
  for (const c of ISLAND_CRAGS) {
    const gy = sampleMeadowHeight(c[0], c[1]);
    if (c[3] > gy + MIN_COLLIDER_HEIGHT) {
      list.push(makeCircle(c[0], c[1], c[2] * 0.82, c[3]));
    }
  }

  // 11. Overlook dry-stone field walls (jumpable over!)
  for (const line of OVERLOOK_WALLS.north) {
    for (let i = 0; i < line.length - 1; i++) {
      const [ax, az] = line[i];
      const [bx, bz] = line[i + 1];
      const topY = Math.max(sampleMeadowHeight(ax, az), sampleMeadowHeight(bx, bz)) + 0.82;
      list.push(makeCapsule(ax, az, bx, bz, WALL_HALF, topY));
    }
  }

  // 12. Overlook pier local obstacles (gate posts, broken arch piers, bench, sundial, flag plinth)
  pierBaseY = sampleMeadowHeight(OVERLOOK_SITE.x, OVERLOOK_SITE.z);
  const deckY = pierBaseY + 0.12;
  for (const v of [-1.82, 1.82]) {
    const [wx, wz] = pierLocalToWorld(0.55, v);
    list.push(makeCircle(wx, wz, 0.34, Infinity));
  }
  for (const [v, topOff] of [[-1.57, 1.65], [1.57, 3.0]] as const) {
    const [wx, wz] = pierLocalToWorld(PIER_ARCH_UC, v);
    list.push(makeObb(wx, wz, 0.40, 0.66, -OVERLOOK_SITE.yaw, deckY + topOff));
  }
  {
    const [bx, bz] = pierLocalToWorld(7.9, 0.95);
    list.push(makeObb(bx, bz, 0.28, 1.02, -OVERLOOK_SITE.yaw, deckY + 0.54));
  }
  {
    const [sxP, szP] = pierLocalToWorld(PIER_PROW_UC + 0.1, 0);
    list.push(makeCircle(sxP, szP, 0.42, deckY + 1.05));
  }
  {
    const [fx, fz] = pierLocalToWorld(PIER_LEN - 0.55, 0);
    list.push(makeObb(fx, fz, 0.36, 0.36, -OVERLOOK_SITE.yaw, deckY + 0.74));
  }

  colliders = list;
  return list;
}

function isPointWalkable(x: number, z: number): boolean {
  if (Math.abs(x) > 59.5 && !onRimArc(Math.atan2(z, x))) return false;
  if (Math.abs(z) > 59.5 && !onRimArc(Math.atan2(z, x))) return false;
  if (sampleCliffCapY(x, z) !== null) return true;
  return sampleMeadowHeight(x, z) >= MEADOW_WALK_FLOOR;
}

function clampToPerimeter(pos: Vector3, prevX: number, prevZ: number): boolean {
  let clamped = false;
  const th = Math.atan2(pos.z, pos.x);
  if (onRimArc(th) && (pos.x > RIM_BAND_START - 2 || pos.z > RIM_BAND_START - 2)) {
    const maxR = rimRadius(th) - 0.65;
    const r = Math.hypot(pos.x, pos.z);
    if (r > maxR && r > 1e-4) {
      const k = maxR / r;
      pos.x *= k;
      pos.z *= k;
      clamped = true;
    }
  } else {
    const cx = clamp(pos.x, -59.0, 59.0);
    const cz = clamp(pos.z, -59.0, 59.0);
    if (cx !== pos.x || cz !== pos.z) {
      pos.x = cx;
      pos.z = cz;
      clamped = true;
    }
  }

  // Smooth cliff-drop contour slide (no diagonal wall-stuttering on the W/N cliff)
  if (!isPointWalkable(pos.x, pos.z)) {
    clamped = true;
    const e = 0.4;
    const gx = sampleMeadowHeight(pos.x + e, pos.z) - sampleMeadowHeight(pos.x - e, pos.z);
    const gz = sampleMeadowHeight(pos.x, pos.z + e) - sampleMeadowHeight(pos.x, pos.z - e);
    const gl = Math.hypot(gx, gz);
    if (gl > 1e-4) {
      const nx = gx / gl;
      const nz = gz / gl;
      const mx = pos.x - prevX;
      const mz = pos.z - prevZ;
      const dot = mx * nx + mz * nz;
      // Project movement onto contour tangent and add tiny inward nudge
      const tx = prevX + (mx - dot * nx) + nx * 0.04;
      const tz = prevZ + (mz - dot * nz) + nz * 0.04;
      if (isPointWalkable(tx, tz)) {
        pos.x = tx;
        pos.z = tz;
        return true;
      }
    }
    if (isPointWalkable(prevX, pos.z)) {
      pos.x = prevX;
    } else if (isPointWalkable(pos.x, prevZ)) {
      pos.z = prevZ;
    } else {
      pos.x = prevX;
      pos.z = prevZ;
    }
  }
  return clamped;
}

const DEFAULT_OUT: MeadowCollisionResult = { floorY: 0, onPier: false, onCliffCap: false, collided: false };

/**
 * Resolves tight meadow object colliders, walkable cliff-lip shelves, the cantilevered South Overlook pier,
 * and the real S/E organic island rim. Zero heap allocations per tick.
 */
export function resolveMeadowCollision(
  pos: Vector3,
  prevX: number,
  prevZ: number,
  eyeHeight: number,
  out: MeadowCollisionResult = DEFAULT_OUT,
): MeadowCollisionResult {
  const list = ensureStaticData();
  const footY = pos.y - eyeHeight;
  let collided = false;
  let floorY = -Infinity;

  // 1. Overlook pier corridor detection & lateral/prow containment
  const dxP = pos.x - OVERLOOK_SITE.x;
  const dzP = pos.z - OVERLOOK_SITE.z;
  const u = dxP * PIER_SIN_Y + dzP * PIER_COS_Y;
  let v = dxP * PIER_COS_Y - dzP * PIER_SIN_Y;
  const prevDxP = prevX - OVERLOOK_SITE.x;
  const prevDzP = prevZ - OVERLOOK_SITE.z;
  const prevU = prevDxP * PIER_SIN_Y + prevDzP * PIER_COS_Y;
  const prevV = prevDxP * PIER_COS_Y - prevDzP * PIER_SIN_Y;
  const deckY = pierBaseY + 0.12;

  let onPier = false;
  const inPierWidth = Math.abs(prevV) <= PIER_PROW_R + 0.5 || Math.abs(v) <= PIER_PROW_R + 0.5;
  if (u >= 0 && inPierWidth && (prevU >= -1.2 || Math.abs(prevV) <= PIER_DECK_HW)) {
    onPier = true;
    let clampedU = u;
    let clampedV = v;
    if (u <= PIER_U_FLARE) {
      const limV = PIER_DECK_HW - 0.34;
      if (Math.abs(clampedV) > limV) {
        clampedV = Math.sign(clampedV) * limV;
        collided = true;
      }
    } else if (u < PIER_PROW_UC) {
      const t = (u - PIER_U_FLARE) / Math.max(0.01, PIER_PROW_UC - PIER_U_FLARE);
      const limV = lerp(PIER_DECK_HW - 0.34, PIER_PROW_R - 0.36, t);
      if (Math.abs(clampedV) > limV) {
        clampedV = Math.sign(clampedV) * limV;
        collided = true;
      }
    } else {
      const du = u - PIER_PROW_UC;
      const dist = Math.hypot(du, v);
      const maxR = PIER_PROW_R - 0.36;
      if (dist > maxR && dist > 1e-4) {
        const k = maxR / dist;
        clampedU = PIER_PROW_UC + du * k;
        clampedV = v * k;
        collided = true;
      }
    }
    if (collided) {
      const [wx, wz] = pierLocalToWorld(clampedU, clampedV);
      pos.x = wx;
      pos.z = wz;
    }
    const daisDist = Math.hypot(clampedU - (PIER_PROW_UC + 0.1), clampedV);
    floorY = daisDist <= 1.02 ? deckY + 0.20 : deckY;
  } else if (u >= -6.5 && u < 0 && Math.abs(v) <= PIER_DECK_HW + 0.8) {
    const terrainY = sampleMeadowHeight(pos.x, pos.z);
    const blend = smoothstep(-3.0, 0.0, u);
    floorY = Math.max(terrainY, lerp(terrainY, deckY, blend));
  }

  // 2. Real island perimeter & cliff drop guard (skipped when safely on cantilevered pier)
  if (!onPier) {
    if (clampToPerimeter(pos, prevX, prevZ)) collided = true;
  }

  // 3. Height-aware tight object colliders (3 push-out iterations)
  const R = MEADOW_PLAYER_RADIUS;
  for (let iter = 0; iter < 3; iter++) {
    let any = false;
    for (let i = 0; i < list.length; i++) {
      const c = list[i];
      if (c.kind === 0) {
        const dx = pos.x - c.cx;
        const dz = pos.z - c.cz;
        const minR = c.r + R;
        if (Math.abs(dx) >= minR || Math.abs(dz) >= minR) continue;
        const d2 = dx * dx + dz * dz;
        if (d2 >= minR * minR) continue;
        if (c.topY !== Infinity && footY >= c.topY - STEP_UP_CLEARANCE) {
          if (d2 <= (c.r + 0.05) * (c.r + 0.05) && c.topY > floorY) floorY = c.topY;
          continue;
        }
        const d = Math.sqrt(d2);
        const nx = d > 1e-5 ? dx / d : 1;
        const nz = d > 1e-5 ? dz / d : 0;
        const push = minR - d;
        pos.x += nx * push;
        pos.z += nz * push;
        any = true;
        collided = true;
      } else if (c.kind === 1) {
        const rx = pos.x - c.cx;
        const rz = pos.z - c.cz;
        const lx = rx * c.cosY - rz * c.sinY;
        const lz = rx * c.sinY + rz * c.cosY;
        const clampedX = clamp(lx, -c.hx, c.hx);
        const clampedZ = clamp(lz, -c.hz, c.hz);
        const dx = lx - clampedX;
        const dz = lz - clampedZ;
        const d2 = dx * dx + dz * dz;
        if (d2 >= R * R) continue;
        if (c.topY !== Infinity && footY >= c.topY - STEP_UP_CLEARANCE) {
          if (Math.abs(lx) <= c.hx + 0.04 && Math.abs(lz) <= c.hz + 0.04 && c.topY > floorY) floorY = c.topY;
          continue;
        }
        let plx = 0;
        let plz = 0;
        if (d2 > 1e-8) {
          const d = Math.sqrt(d2);
          const push = R - d;
          plx = (dx / d) * push;
          plz = (dz / d) * push;
        } else {
          // Center inside OBB: push out along nearest face
          const ox = c.hx - Math.abs(lx);
          const oz = c.hz - Math.abs(lz);
          if (ox < oz) plx = (lx >= 0 ? 1 : -1) * (ox + R);
          else plz = (lz >= 0 ? 1 : -1) * (oz + R);
        }
        pos.x += plx * c.cosY + plz * c.sinY;
        pos.z += -plx * c.sinY + plz * c.cosY;
        any = true;
        collided = true;
      } else {
        const t = clamp(((pos.x - c.ax) * c.dx + (pos.z - c.az) * c.dz) * c.invL2, 0, 1);
        const px = c.ax + c.dx * t;
        const pz = c.az + c.dz * t;
        const dx = pos.x - px;
        const dz = pos.z - pz;
        const minR = c.r + R;
        if (Math.abs(dx) >= minR || Math.abs(dz) >= minR) continue;
        const d2 = dx * dx + dz * dz;
        if (d2 >= minR * minR) continue;
        if (c.topY !== Infinity && footY >= c.topY - STEP_UP_CLEARANCE) {
          if (d2 <= (c.r + 0.05) * (c.r + 0.05) && c.topY > floorY) floorY = c.topY;
          continue;
        }
        const d = Math.sqrt(d2);
        const nx = d > 1e-5 ? dx / d : 0;
        const nz = d > 1e-5 ? dz / d : 1;
        const push = minR - d;
        pos.x += nx * push;
        pos.z += nz * push;
        any = true;
        collided = true;
      }
    }
    if (!any) break;
  }

  // 4. Final walkable floor height (pier, cliff cap, terrain, or top of jumpable collider)
  let onCliffCap = false;
  if (!onPier) {
    const capY = sampleCliffCapY(pos.x, pos.z);
    if (capY !== null) {
      onCliffCap = true;
      if (capY > floorY) floorY = capY;
    }
    const terrainY = sampleMeadowHeight(pos.x, pos.z);
    if (terrainY > floorY) floorY = terrainY;
  }

  out.floorY = floorY;
  out.onPier = onPier;
  out.onCliffCap = onCliffCap;
  out.collided = collided;
  return out;
}
