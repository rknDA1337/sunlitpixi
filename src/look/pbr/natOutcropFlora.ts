import { Container3D, Mesh3D, type ShaderBit } from '@pixi/3d';
import { MeshBuilder, makeRng } from '../../geometry/kit/index.ts';
import { sampleMeadowHeight } from '../../world/Heightfield';
import { buildFlowerTuft } from '../../world/meadow/foliage/groundCoverGeometry';
import { buildFern } from '../../world/meadow/foliage/speciesGeometry';
import { makeToon } from '../materials';
import { SLICE } from './sliceFlag';
import { SLICE_FOL_FN } from './sliceFoliage';
import { SLICE_SEASON } from './sliceLook';

/**
 * natOutcropFlora (owner: nature-8, wave 8 item 4): ferns and poppies tucked into the crevices of the hero outcrop
 * (pbr-8's boulderOutcrop.ts, which calls this with its stone specs; hook OK'd by pbr-8 07:1x). The hero clearing keeps
 * the meadow ground cover off the site, so without this the granite meets bare turf.
 * Spots: the gaps between two stones that nearly touch (a fern deep in the gap, a poppy at its mouth on the camera
 * side) and the feet of the larger stones on the side the ff camera sees (poppy or small fern), never on the crystals
 * (>= 0.45 m from the cluster centre) and never inside a stone. The meadow's own fern and poppy builders, one merged
 * mesh, one material (toon grass, vertex colours, double-sided), one draw, no shadow draw. A small sway (uv.y = bend
 * weight, the meadow contract) so the plants do not stand dead still beside the swaying meadow; ferns take the slice
 * fern ramp (the meadow ferns' olive, sliceFoliage.ts) so they match the ground-cover ferns.
 * Default ON in the slice across both seasons (`?natFlora=0` = off for A/B). Dev: `__natFlora` lists placed spots.
 */
export const NAT_FLORA_ON =
  SLICE.on && !(typeof location !== 'undefined' && new URLSearchParams(location.search).get('natFlora') === '0');

/** The outcrop stone spec fields this module reads (boulderOutcrop.ts StoneSpec). */
export interface FloraStone {
  dx: number;
  dz: number;
  h: number;
  rx: number;
  rz: number;
  yaw: number;
}

/** cluster -> ff camera (xz): the ff view direction at the cluster is (-0.52, -0.854) (boulderOutcrop.ts) */
const CAM: [number, number] = [0.52, 0.854];
/** keep off the amber prisms (their tilted tips reach ~0.4 m out) */
const CLEAR_R = 0.45;

interface Spot {
  x: number;
  z: number;
  kind: 'fern' | 'poppy';
  scale: number;
}

/** cluster offset -> stone-local (inverse of boulderOutcrop's yaw: offset = (ex c + ez s, -ex s + ez c)) */
function toLocal(s: FloraStone, ox: number, oz: number): [number, number] {
  const px = ox - s.dx, pz = oz - s.dz;
  const c = Math.cos(s.yaw), n = Math.sin(s.yaw);
  return [px * c - pz * n, px * n + pz * c];
}

/** the stone's ground footprint radius toward the unit direction (ux, uz) (cluster space) */
function rimRadius(s: FloraStone, ux: number, uz: number): number {
  const [lx, lz] = toLocal(s, s.dx + ux, s.dz + uz);
  return 1 / Math.sqrt((lx / s.rx) ** 2 + (lz / s.rz) ** 2);
}

/** inside any stone's footprint scaled by k */
function insideAny(stones: FloraStone[], ox: number, oz: number, k: number): boolean {
  return stones.some((s) => {
    const [lx, lz] = toLocal(s, ox, oz);
    return (lx / (s.rx * k)) ** 2 + (lz / (s.rz * k)) ** 2 < 1;
  });
}

function placeSpots(stones: FloraStone[], seed: number): Spot[] {
  const r = makeRng(seed);
  const spots: Spot[] = [];
  const ok = (x: number, z: number): boolean =>
    Math.hypot(x, z) >= CLEAR_R && !insideAny(stones, x, z, 0.95) && spots.every((p) => Math.hypot(p.x - x, p.z - z) > 0.14);
  // 1. crevices: two stones whose ground rims come within 0.22 m along the line between their centres
  for (let i = 0; i < stones.length; i++) {
    for (let j = i + 1; j < stones.length; j++) {
      const a = stones[i], b = stones[j];
      if (Math.max(a.h, b.h) < 0.2) continue;
      const vx = b.dx - a.dx, vz = b.dz - a.dz;
      const d = Math.hypot(vx, vz);
      const ux = vx / d, uz = vz / d;
      const ra = rimRadius(a, ux, uz), rb = rimRadius(b, -ux, -uz);
      const gap = d - ra - rb;
      if (gap > 0.22) continue;
      // the gap's middle, then out toward the camera along the crevice (perpendicular to the centre line)
      const t = ra + Math.max(gap, 0) * 0.5;
      const mx = a.dx + ux * t, mz = a.dz + uz * t;
      const side = Math.sign(-uz * CAM[0] + ux * CAM[1]) || 1;
      const px = -uz * side, pz = ux * side;
      for (let k = 0; k < 6; k++) {
        const out = 0.06 + k * 0.05;
        const fx = mx + px * out, fz = mz + pz * out;
        if (ok(fx, fz)) {
          spots.push({ x: fx, z: fz, kind: 'fern', scale: r.range(0.62, 0.78) });
          const qx = fx + px * 0.16 + r.spread(0.04), qz = fz + pz * 0.16 + r.spread(0.04);
          if (ok(qx, qz)) spots.push({ x: qx, z: qz, kind: 'poppy', scale: r.range(0.7, 0.85) });
          break;
        }
      }
    }
  }
  // 2. feet of the larger stones on the camera side (+-70 deg off the camera direction)
  // (lead 07:28: r2's foot poppies read as red specks: one foot in three is a poppy (r2 ~1 in 2), the rest ferns)
  let foot = 0;
  for (const s of stones) {
    if (s.h < 0.2) continue;
    for (const off of [-1.2, -0.45, 0.45, 1.2]) {
      const a = Math.atan2(CAM[1], CAM[0]) + off + r.spread(0.15);
      const ux = Math.cos(a), uz = Math.sin(a);
      const rr = rimRadius(s, ux, uz) * 1.04 + 0.03;
      const fx = s.dx + ux * rr, fz = s.dz + uz * rr;
      if (!ok(fx, fz)) continue;
      // (r2 07:2x: r1 ferns 0.36-0.55 read as specks; poppies took the frame)
      r.chance(0.5); // (keeps the rng stream of r2 for the scales)
      const fern = foot++ % 3 !== 1;
      spots.push({ x: fx, z: fz, kind: fern ? 'fern' : 'poppy', scale: fern ? r.range(0.5, 0.62) : r.range(0.65, 0.8) });
    }
  }
  return spots;
}

/** slice fern ramp on the green parts (the meadow ferns' late-summer olive) + a small sway (uv.y bend weight) */
const natFloraBit: ShaderBit = {
  name: 'natFlora',
  bindings: { material: { nfLook: 'vec4<f32>' } },
  gpu: {
    header: /* wgsl */ `${SLICE_FOL_FN}`,
    vertex: {
      beforeTransform: /* wgsl */ `{
        let nfW = uv.y * uv.y;
        let nfT = global.uTime * material.nfLook.z;
        let nfS = sin(nfT + position.x * 1.7 + position.z * 1.3) * 0.7 + sin(nfT * 2.3 + position.z * 2.9) * 0.3;
        position = vec4<f32>(position.x + 0.6 * nfS * nfW * material.nfLook.y, position.y, position.z + 0.8 * nfS * nfW * material.nfLook.y, 1.0);
      }`,
    },
    fragment: {
      material: /* wgsl */ `
  {
    let nfGreen = smoothstep(0.02, 0.1, albedo.g - max(albedo.r, albedo.b));
    albedo = mix(albedo, sliceFolRamp(albedo, 0.3), material.nfLook.x * nfGreen);
  }
`,
    },
  },
};

/** Ferns + poppies in the outcrop crevices around the cluster at world (x, z); no-op unless `?natFlora=1`. */
export function buildOutcropFlora(parent: Container3D, x: number, z: number, stones: readonly FloraStone[]): Mesh3D | null {
  if (!NAT_FLORA_ON) return null;
  const list = [...stones];
  const spots = placeSpots(list, 4711);
  if (!spots.length) return null;
  const b = new MeshBuilder();
  const r = makeRng(907);
  for (const s of spots) {
    const wx = x + s.x, wz = z + s.z;
    const y = sampleMeadowHeight(wx, wz) - 0.02;
    const part = s.kind === 'fern' ? buildFern(r.int(1, 9999)) : buildFlowerTuft(r.int(1, 9999), 'poppy');
    b.append(part, { position: [s.x, y, s.z], rotation: [0, r.range(0, Math.PI * 2), 0], scale: s.scale });
  }
  const geometry = b.toGeometry();
  const material = makeToon('grass', { vertexColors: true, doubleSided: true, extraBits: [natFloraBit], label: 'nat-outcrop-flora' });
  (material as unknown as { data: Record<string, unknown> }).data.nfLook = [SLICE_SEASON.ferns, 0.012, 1.6, 0];
  (globalThis as unknown as Record<string, unknown>).__natFlora = spots;
  return new Mesh3D({ geometry, material, castShadow: false, receiveShadow: true, label: 'nat-outcrop-flora', position: { x, y: 0, z }, parent });
}
