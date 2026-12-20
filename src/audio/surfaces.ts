import type { WorldZone } from '../engine/DemoEngine';
import { clamp, smoothstep } from '../engine/mathUtils';
import { sampleCliffDrop, sampleMeadowHeight, samplePathFactor } from '../world/Heightfield';
import {
  CAMP_SITE,
  OVERLOOK_SITE,
  PORTAL_SITE,
  SPRING_SITE,
  STREAM_COURSE,
  SWORD_RUIN_SITE,
  TREE_SITES,
  WINDMILL_SITE,
} from '../world/meadow/layout';
import { wheatBand } from '../world/meadow/foliage/farFields';
import { DUNGEON_ORIGIN } from '../world/DungeonWorld';
import { VEST_GRATE } from '../world/dungeon/vestibule/vestibuleKit';
import { NAVE } from '../world/dungeon/nave/naveKit';
import { ABYSS } from '../world/dungeon/nave/abyss';

export type FootstepSurface = 'grass' | 'wheat' | 'stone' | 'dirt' | 'water' | 'metal' | 'glass';
export type AcousticRoom = 'meadow' | 'vestibule' | 'tunnel' | 'nave' | 'sanctum';

export interface Vec3Like {
  x: number;
  y: number;
  z: number;
}

export interface StreamClosestPoint {
  x: number;
  y: number;
  z: number;
  dist: number;
  width: number;
  /** Arc length (m) along STREAM_COURSE from the spring outflow notch. */
  arc: number;
}

export interface StreamRibbonSample {
  center: StreamClosestPoint;
  upstream: Vec3Like;
  downstream: Vec3Like;
  totalLen: number;
}

export interface TreeCanopySample {
  x: number;
  y: number;
  z: number;
  dist: number;
  scale: number;
}

export interface TreeBirdContext {
  nearest: TreeCanopySample;
  second: TreeCanopySample;
  nearby: TreeCanopySample[];
  /** Smooth 0..1 sheltered woodland enclosure factor (high in groves, 0 on bare cliff edges). */
  canopyDensity: number;
}

export interface RoomAcousticProfile {
  room: AcousticRoom;
  /** 0 at exit portal threshold -> 1 around the 90-deg vestibule bend & beyond. */
  vestibuleOcclusion: number;
  /** Continuous 0..1 crossfade across the Vestibule->Tunnel->Nave stair gallery. */
  naveBlend: number;
  /** Continuous 0..1 crossfade from Crystal Nave through the Sanctum arch. */
  sanctumBlend: number;
  /** Continuous 0..1 crossfade entering the deeper Solar-Wyrm Vault rotunda (lz < -58). */
  vaultBlend: number;
}

function pointToSegmentDist2D(
  px: number,
  pz: number,
  ax: number,
  az: number,
  bx: number,
  bz: number,
): { dist: number; t: number; cx: number; cz: number } {
  const dx = bx - ax;
  const dz = bz - az;
  const lenSq = dx * dx + dz * dz;
  const t = lenSq > 1e-6 ? clamp(((px - ax) * dx + (pz - az) * dz) / lenSq, 0, 1) : 0;
  const cx = ax + dx * t;
  const cz = az + dz * t;
  return { dist: Math.hypot(px - cx, pz - cz), t, cx, cz };
}

const STREAM_CUM_LEN: number[] = (() => {
  const cum = [0];
  for (let i = 1; i < STREAM_COURSE.length; i++) {
    const a = STREAM_COURSE[i - 1];
    const b = STREAM_COURSE[i];
    cum.push(cum[i - 1] + Math.hypot(b.x - a.x, b.z - a.z));
  }
  return cum;
})();
const STREAM_TOTAL_LEN = STREAM_CUM_LEN[STREAM_CUM_LEN.length - 1] || 1;

function sampleStreamAtArc(arc: number): Vec3Like {
  const s = clamp(arc, 0, STREAM_TOTAL_LEN);
  for (let i = 0; i < STREAM_COURSE.length - 1; i++) {
    const s0 = STREAM_CUM_LEN[i];
    const s1 = STREAM_CUM_LEN[i + 1];
    if (s <= s1 || i === STREAM_COURSE.length - 2) {
      const a = STREAM_COURSE[i];
      const b = STREAM_COURSE[i + 1];
      const t = s1 > s0 + 1e-6 ? clamp((s - s0) / (s1 - s0), 0, 1) : 0;
      const x = a.x + (b.x - a.x) * t;
      const z = a.z + (b.z - a.z) * t;
      return { x, y: sampleMeadowHeight(x, z) + 0.14, z };
    }
  }
  const last = STREAM_COURSE[STREAM_COURSE.length - 1];
  return { x: last.x, y: sampleMeadowHeight(last.x, last.z) + 0.14, z: last.z };
}

/** Closest world point, distance, width, and arc length along the Meadow stream course. */
export function nearestStreamPoint(x: number, z: number): StreamClosestPoint {
  let bestDist = Infinity;
  let bestX = STREAM_COURSE[0].x;
  let bestZ = STREAM_COURSE[0].z;
  let bestW = STREAM_COURSE[0].w;
  let bestArc = 0;

  for (let i = 0; i < STREAM_COURSE.length - 1; i++) {
    const a = STREAM_COURSE[i];
    const b = STREAM_COURSE[i + 1];
    const seg = pointToSegmentDist2D(x, z, a.x, a.z, b.x, b.z);
    if (seg.dist < bestDist) {
      bestDist = seg.dist;
      bestX = seg.cx;
      bestZ = seg.cz;
      bestW = a.w + (b.w - a.w) * seg.t;
      bestArc = STREAM_CUM_LEN[i] + (STREAM_CUM_LEN[i + 1] - STREAM_CUM_LEN[i]) * seg.t;
    }
  }

  return {
    x: bestX,
    y: sampleMeadowHeight(bestX, bestZ),
    z: bestZ,
    dist: bestDist,
    width: bestW,
    arc: bestArc,
  };
}

/**
 * Sample a volumetric 2-point ribbon along STREAM_COURSE (upstream + downstream offset from closest point)
 * so bank-side listeners hear water wrapping naturally upstream and downstream instead of a single pinpoint.
 */
export function sampleStreamRibbon(x: number, z: number): StreamRibbonSample {
  const center = nearestStreamPoint(x, z);
  const spread = clamp(3.4 + center.dist * 0.52, 3.4, 8.5);
  return {
    center,
    upstream: sampleStreamAtArc(center.arc - spread),
    downstream: sampleStreamAtArc(center.arc + spread),
    totalLen: STREAM_TOTAL_LEN,
  };
}

/** Classify the walkable surface directly beneath a world position for reactive footsteps. */
export function classifyFootstepSurface(zone: WorldZone, pos: Vec3Like): FootstepSurface {
  if (zone === 'meadow') {
    if (Math.hypot(pos.x - SPRING_SITE.x, pos.z - SPRING_SITE.z) < SPRING_SITE.r + 0.35) {
      return 'water';
    }
    const stream = nearestStreamPoint(pos.x, pos.z);
    if (stream.dist <= stream.width * 0.55) {
      return 'water';
    }

    const path = samplePathFactor(pos.x, pos.z);
    const pier = pointToSegmentDist2D(
      pos.x,
      pos.z,
      OVERLOOK_SITE.x,
      OVERLOOK_SITE.z,
      OVERLOOK_SITE.tip.x,
      OVERLOOK_SITE.tip.z,
    );
    if (
      Math.hypot(pos.x - PORTAL_SITE.x, pos.z - (PORTAL_SITE.z + 1.5)) < 4.5 ||
      path > 0.62 ||
      Math.hypot(pos.x - SWORD_RUIN_SITE.x, pos.z - SWORD_RUIN_SITE.z) < 2.2 ||
      pier.dist < 2.6
    ) {
      return 'stone';
    }

    if (
      path > 0.22 ||
      Math.hypot(pos.x - CAMP_SITE.x, pos.z - CAMP_SITE.z) < 3.0 ||
      Math.hypot(pos.x - WINDMILL_SITE.x, pos.z - WINDMILL_SITE.z) < 4.2
    ) {
      return 'dirt';
    }

    if (wheatBand(pos.x, pos.z) > 0.28) {
      return 'wheat';
    }
    return 'grass';
  }

  const lx = pos.x - DUNGEON_ORIGIN.x;
  const lz = pos.z - DUNGEON_ORIGIN.z;
  if (Math.abs(lx) <= VEST_GRATE.outer + 0.22 && lz <= VEST_GRATE.z0 + 0.12 && lz >= VEST_GRATE.z1 - 0.12) {
    return 'metal';
  }
  if (Math.hypot(lx - NAVE.cx, lz + 26) <= ABYSS.glassR) {
    return 'glass';
  }
  return 'stone';
}

/**
 * Return the integer stone stair tread index (0..9) while walking the Vestibule->Nave stair gallery,
 * or -1 when outside the stairs. Used to trigger tactile per-tread stone footsteps rather than flat ramp strides.
 */
export function sampleDungeonStairTread(zone: WorldZone, pos: Vec3Like): number {
  if (zone !== 'dungeon') return -1;
  const lx = pos.x - DUNGEON_ORIGIN.x;
  const lz = pos.z - DUNGEON_ORIGIN.z;
  const s = NAVE.stair;
  if (lx < s.x0 || lx > s.x1 || lz < s.zS || lz > s.zN) return -1;
  const run = (s.x1 - s.x0) / s.steps;
  return clamp(Math.floor((lx - s.x0) / run), 0, s.steps - 1);
}

/** Classify the active acoustic room and smooth continuous transition weights across the dungeon. */
export function classifyAcousticRoom(zone: WorldZone, pos: Vec3Like): RoomAcousticProfile {
  if (zone === 'meadow') {
    return { room: 'meadow', vestibuleOcclusion: 0, naveBlend: 0, sanctumBlend: 0, vaultBlend: 0 };
  }

  const lx = pos.x - DUNGEON_ORIGIN.x;
  const lz = pos.z - DUNGEON_ORIGIN.z;

  // Continuous occlusion from the sunlit exit doorway (z=0.05) down the hall (z=-8.5) & around the 90-deg stone corner (x=3..10)
  const depthOcc = smoothstep(-0.3, -10.5, lz) * 0.52;
  const bendOcc = smoothstep(1.8, 9.2, lx) * 0.68;
  const vestibuleOcclusion = clamp(depthOcc + bendOcc, 0, 1);

  // Smooth crossfade down the 10m stair gallery (x=4.2..14.4) from tight Vestibule IR to expansive Crystal Nave IR
  const naveFromStairs = smoothstep(4.2, 14.2, lx);
  const naveFromDepth = smoothstep(-11.0, -15.5, lz) * smoothstep(5.5, 9.0, lx);
  const naveBlend = clamp(Math.max(naveFromStairs, naveFromDepth), 0, 1);

  // Smooth crossfade from Nave through the carved Sanctum threshold arch (z=-42)
  const sanctumBlend = smoothstep(-39.5, -45.5, lz);
  // Entering the octagonal Solar-Wyrm Vault rotunda behind the Sanctum niche (z=-59..-65)
  const vaultBlend = smoothstep(-58.5, -64.5, lz);

  let room: AcousticRoom;
  if (lz <= -42.2) {
    room = 'sanctum';
  } else if (lx >= 13.5 || (lz <= -12.0 && lx >= 7.0)) {
    room = 'nave';
  } else if (lx >= 3.2) {
    room = 'tunnel';
  } else {
    room = 'vestibule';
  }

  return { room, vestibuleOcclusion, naveBlend, sanctumBlend, vaultBlend };
}

/**
 * High-rim & cliff exposure (0..1) driving rim wind layer swells and distant cliff gulls
 * near the W/NW cliff vista (including F2 at -22, -4), North drop, South overlook, and East rim.
 */
export function sampleRimExposure(x: number, z: number): number {
  const cliff = sampleCliffDrop(x, z);
  const westVista = smoothstep(-15, -31, x) * (1 - smoothstep(16, 30, z));
  const northRim = smoothstep(-25, -42, z);
  const outerRim = smoothstep(36, 58, Math.hypot(x, z));
  return clamp(Math.max(cliff, westVista * 0.85, northRim * 0.9, outerRim), 0, 1);
}

interface TreeCanopyNode {
  x: number;
  y: number;
  z: number;
  scale: number;
}

/** Sheltered woodland tree crowns (excluding exposed solitary outer-rim flag trees where wind dominates). */
let cachedTreeCanopies: TreeCanopyNode[] | null = null;
function getTreeCanopies(): readonly TreeCanopyNode[] {
  if (cachedTreeCanopies) return cachedTreeCanopies;
  cachedTreeCanopies = TREE_SITES.filter((t) => sampleRimExposure(t.x, t.z) < 0.52).map((t) => ({
    x: t.x,
    y: sampleMeadowHeight(t.x, t.z) + 5.2 * t.scale,
    z: t.z,
    scale: t.scale,
  }));
  return cachedTreeCanopies;
}

/**
 * Locate the nearest sheltered tree crowns and local woodland canopy density so songbirds
 * sound anchored up inside actual nearby trees and naturally vanish out on open windy cliff edges.
 */
export function sampleTreeBirdContext(x: number, z: number): TreeBirdContext {
  const trees = getTreeCanopies();
  let best1: TreeCanopySample = { x: 0, y: 6, z: 20, dist: 999, scale: 1 };
  let best2: TreeCanopySample = { x: 0, y: 6, z: 20, dist: 999, scale: 1 };
  const nearby: TreeCanopySample[] = [];
  let densitySum = 0;

  for (let i = 0; i < trees.length; i++) {
    const t = trees[i];
    const dist = Math.hypot(x - t.x, z - t.z);
    if (dist < 20) {
      const w = 1 - dist / 20;
      densitySum += w * w * t.scale;
    }
    if (dist <= 22) {
      nearby.push({ x: t.x, y: t.y, z: t.z, dist, scale: t.scale });
    }
    if (dist < best1.dist) {
      best2 = best1;
      best1 = { x: t.x, y: t.y, z: t.z, dist, scale: t.scale };
    } else if (dist < best2.dist) {
      best2 = { x: t.x, y: t.y, z: t.z, dist, scale: t.scale };
    }
  }

  return {
    nearest: best1,
    second: best2,
    nearby,
    canopyDensity: clamp(densitySum / 1.65, 0, 1),
  };
}

const DUNGEON_BRAZIERS: readonly Vec3Like[] = [
  // Vestibule twin braziers
  { x: DUNGEON_ORIGIN.x - 2.4, y: DUNGEON_ORIGIN.y + 2.0, z: DUNGEON_ORIGIN.z - 4.0 },
  { x: DUNGEON_ORIGIN.x + 2.4, y: DUNGEON_ORIGIN.y + 2.0, z: DUNGEON_ORIGIN.z - 4.0 },
  // 8 Crystal Nave bay braziers (4 west + 4 east)
  ...NAVE.bayZ.flatMap((bz) => [
    { x: DUNGEON_ORIGIN.x + NAVE.cx - 7.9, y: DUNGEON_ORIGIN.y + NAVE.floorY + 2.35, z: DUNGEON_ORIGIN.z + bz },
    { x: DUNGEON_ORIGIN.x + NAVE.cx + 7.9, y: DUNGEON_ORIGIN.y + NAVE.floorY + 2.35, z: DUNGEON_ORIGIN.z + bz },
  ]),
  // Sanctum twin braziers
  { x: DUNGEON_ORIGIN.x + 10.8, y: DUNGEON_ORIGIN.y + NAVE.floorY + 2.35, z: DUNGEON_ORIGIN.z - 51.0 },
  { x: DUNGEON_ORIGIN.x + 21.2, y: DUNGEON_ORIGIN.y + NAVE.floorY + 2.35, z: DUNGEON_ORIGIN.z - 51.0 },
];

const VAULT_BRAZIERS: readonly Vec3Like[] = [
  // 4 Solar-Wyrm Vault dragon braziers (sanctum origin = x+16, y-4.5, z-52; local sites [-3.6/-4.4, -13.0/-17.4])
  { x: DUNGEON_ORIGIN.x + 12.4, y: DUNGEON_ORIGIN.y + NAVE.floorY + 2.35, z: DUNGEON_ORIGIN.z - 65.0 },
  { x: DUNGEON_ORIGIN.x + 19.6, y: DUNGEON_ORIGIN.y + NAVE.floorY + 2.35, z: DUNGEON_ORIGIN.z - 65.0 },
  { x: DUNGEON_ORIGIN.x + 11.6, y: DUNGEON_ORIGIN.y + NAVE.floorY + 2.35, z: DUNGEON_ORIGIN.z - 69.4 },
  { x: DUNGEON_ORIGIN.x + 20.4, y: DUNGEON_ORIGIN.y + NAVE.floorY + 2.35, z: DUNGEON_ORIGIN.z - 69.4 },
];

/** Nearest lit dungeon brazier world coordinate for moving the 3D crackling brazier loop. */
export function nearestDungeonBrazier(pos: Vec3Like, includeVault = false): Vec3Like {
  let best = DUNGEON_BRAZIERS[0];
  let bestD2 = Infinity;
  const scan = (list: readonly Vec3Like[]) => {
    for (let i = 0; i < list.length; i++) {
      const b = list[i];
      const dx = pos.x - b.x;
      const dy = pos.y - b.y;
      const dz = pos.z - b.z;
      const d2 = dx * dx + dy * dy + dz * dz;
      if (d2 < bestD2) {
        bestD2 = d2;
        best = b;
      }
    }
  };
  scan(DUNGEON_BRAZIERS);
  if (includeVault) scan(VAULT_BRAZIERS);
  return best;
}
