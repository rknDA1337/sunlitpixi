import { Container3D, Mesh3D } from '@pixi/3d';
import type { ToonMaterial } from '@pixi/3d/extras';
import { MeshBuilder, hexToLinear } from '../../../geometry/kit/index.ts';
import { inkMaskBit, registerInkMaskMaterial } from '../../../look/inkMask';
import { makeToon } from '../../../look/materials';
import { PALETTE } from '../../../look/palette';
import { SLICE } from '../../../look/pbr/sliceFlag';
import { FORD_STONES } from '../foliage/pathStones';
import { type Course, groundY } from './course';
import { LIFT } from './ribbon';
import { streamFoamBit } from './streamBits';

/**
 * Foam around the ford stones (owner: stream, wave 5 M2). The stones are nature's (`FORD_STONES` in pathStones.ts,
 * read-only here). Each stone gets a ring of foam (wider on the upstream side, where the water piles up against it)
 * and a tail of foam that trails downstream and narrows. All of it is one merged opaque mesh draped on the water sheet
 * (ground + LIFT + a hair), with ragged edges cut by `streamFoamBit`.
 */

const HAIR = 0.025;
const RING_SEGMENTS = 24;
const TAIL_STEPS = 6;

export interface FordResult {
  mesh: Mesh3D;
  material: ToonMaterial;
}

function quadUp(b: MeshBuilder, a: number, bb: number, c: number, d: number): void {
  const pa = b.getPosition(a);
  const pb = b.getPosition(bb);
  const pc = b.getPosition(c);
  const ny = (pb[2] - pa[2]) * (pc[0] - pa[0]) - (pb[0] - pa[0]) * (pc[2] - pa[2]);
  if (ny >= 0) b.quad(a, bb, c, d);
  else b.quad(a, d, c, bb);
}

/** The course section nearest to a point. */
function nearestSection(course: Course, x: number, z: number): Course['sections'][number] {
  let best = course.sections[0];
  let bestD = Infinity;
  for (const s of course.sections) {
    const d = (s.x - x) * (s.x - x) + (s.z - z) * (s.z - z);
    if (d < bestD) {
      bestD = d;
      best = s;
    }
  }
  return best;
}

/** Keep a foam vertex on the water sheet: clamp its offset from the centre line to the bank. */
function onWater(course: Course, x: number, z: number): [number, number] {
  const s = nearestSection(course, x, z);
  const lat = (x - s.x) * s.nx + (z - s.z) * s.nz;
  const hw = Math.max(0.1, s.w / 2 - 0.05);
  const over = lat - Math.max(-hw, Math.min(hw, lat));
  return [x - s.nx * over, z - s.nz * over];
}

export function buildFord(parent: Container3D, course: Course): FordResult | null {
  if (SLICE.on || FORD_STONES.length === 0) return null;
  const b = new MeshBuilder();
  const white: [number, number, number, number] = [1, 1, 1, 0];
  const yAt = (x: number, z: number): number => groundY(x, z) + LIFT + HAIR;

  for (const st of FORD_STONES) {
    const sec = nearestSection(course, st.x, st.z);
    const fx = sec.tx;
    const fz = sec.tz;
    // ring: three radial rows, the outer one pushed out on the upstream side
    const radii = [st.r * 0.8, st.r + 0.08, st.r + 0.3];
    const edge = [0, 0.5, 1];
    const rowStart: number[] = [];
    for (let k = 0; k < 3; k++) {
      rowStart.push(b.vertexCount);
      for (let i = 0; i < RING_SEGMENTS; i++) {
        const a = (i / RING_SEGMENTS) * Math.PI * 2;
        const cx = Math.cos(a);
        const cz = Math.sin(a);
        const upstream = Math.max(0, -(cx * fx + cz * fz));
        const R = radii[k] + (k === 2 ? 0.12 * upstream : k === 1 ? 0.05 * upstream : 0);
        const [x, z] = onWater(course, st.x + cx * R, st.z + cz * R);
        b.addVertex(x, yAt(x, z), z, 0, 1, 0, a * (st.r + 0.3), R - st.r, [white[0], white[1], white[2], edge[k]]);
      }
    }
    for (let k = 0; k < 2; k++) {
      for (let i = 0; i < RING_SEGMENTS; i++) {
        const j = (i + 1) % RING_SEGMENTS;
        quadUp(b, rowStart[k] + i, rowStart[k] + j, rowStart[k + 1] + j, rowStart[k + 1] + i);
      }
    }
    // tail: from the stone's centre downstream, narrowing, edge factor grows with the distance
    const len = 0.5 + 1.8 * st.r;
    const nx = -fz;
    const nz = fx;
    const across = [-1, -0.5, 0, 0.5, 1];
    const tailStart: number[] = [];
    for (let s = 0; s <= TAIL_STEPS; s++) {
      const u = s / TAIL_STEPS;
      const half = st.r * (0.95 - 0.6 * u);
      tailStart.push(b.vertexCount);
      for (const a of across) {
        const [x, z] = onWater(course, st.x + fx * u * len + nx * a * half, st.z + fz * u * len + nz * a * half);
        b.addVertex(x, yAt(x, z), z, 0, 1, 0, u * len, a * half, [white[0], white[1], white[2], Math.max(Math.abs(a), u * 0.95)]);
      }
    }
    for (let s = 0; s < TAIL_STEPS; s++) {
      for (let c = 0; c < across.length - 1; c++) {
        quadUp(b, tailStart[s] + c, tailStart[s] + c + 1, tailStart[s + 1] + c + 1, tailStart[s + 1] + c);
      }
    }
  }

  const material = makeToon('stone', {
    vertexColors: true,
    outline: false,
    specularSize: 0.5,
    rimIntensity: 0,
    cloudShadows: 0.4,
    emissive: { color: 0xdff8f0, strength: 0.1 },
    extraBits: [streamFoamBit, inkMaskBit],
    label: 'meadow-stream-ford',
  });
  const sky = hexToLinear(0xd6f4f2);
  const paper = hexToLinear(PALETTE.paperMeadow);
  material.data.stTime = new Float32Array([0, 0, 0, 0]);
  material.data.stSky = new Float32Array([sky[0], sky[1], sky[2], 0]);
  material.data.stInk = new Float32Array([paper[0], paper[1], paper[2], 0.85]);
  registerInkMaskMaterial(material);

  const mesh = new Mesh3D({
    geometry: b.toGeometry(),
    material,
    castShadow: false,
    receiveShadow: false,
    label: 'meadow-stream-ford',
    parent,
  });
  return { mesh, material };
}
