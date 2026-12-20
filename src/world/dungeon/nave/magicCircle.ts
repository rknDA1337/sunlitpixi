import type { ShaderBit } from '@pixi/3d';
import { MeshBuilder, ellipsePath, sweep, type Vec3 } from '../../../geometry/kit/index.ts';
import { PALETTE } from '../../../look/palette';
import { buildGlyphs } from '../vestibule/vestibuleKit';

/**
 * The Crystal Nave's magic circle (owner: architecture): inlaid glowing lines on the floor, built as geometry
 * (no alpha texture), several rings that each turn at their own speed. Ring id lives in uv.x (id / 8); the
 * spin bit rotates each ring about the circle centre (local origin, Y axis) on the look clock (`mcTime.x`).
 * Circle-local metres; the mesh sits at the nave centre on the floor.
 */
const SPEEDS = [0, 0.11, -0.06, -0.24, 0.45]; // rad/s per ring id

export const circleSpinBit: ShaderBit = {
  name: 'naveCircleSpin',
  bindings: { material: { mcTime: 'vec4<f32>' } },
  gpu: {
    vertex: {
      beforeTransform: /* wgsl */ `{
        let mcId = i32(round(uv.x * 8.0));
        var mcW = 0.0;
        if (mcId == 1) { mcW = ${SPEEDS[1].toFixed(3)}; }
        else if (mcId == 2) { mcW = ${SPEEDS[2].toFixed(3)}; }
        else if (mcId == 3) { mcW = ${SPEEDS[3].toFixed(3)}; }
        else if (mcId == 4) { mcW = ${SPEEDS[4].toFixed(3)}; }
        let mcA = material.mcTime.x * mcW;
        let mcC = cos(mcA);
        let mcS = sin(mcA);
        position = vec4<f32>(position.x * mcC - position.z * mcS, position.y, position.x * mcS + position.z * mcC, position.w);
      }`,
    },
  },
};

const UP: Vec3 = [0, 1, 0];

/** Flat quad facing +Y whatever the corner order. */
function upQuad(b: MeshBuilder, p: Vec3[]): void {
  const e1 = [p[1][0] - p[0][0], p[1][2] - p[0][2]];
  const e2 = [p[2][0] - p[0][0], p[2][2] - p[0][2]];
  // y of (e1 x e2) for vectors in XZ: e1.z * e2.x - e1.x * e2.z
  const ny = e1[1] * e2[0] - e1[0] * e2[1];
  const order = ny > 0 ? p : [p[0], p[3], p[2], p[1]];
  const ids = order.map((q) => b.vertex(q, UP, [0, 0]));
  b.quad(ids[0], ids[1], ids[2], ids[3]);
}

function annulus(r0: number, r1: number, y: number, seg = 128): MeshBuilder {
  const b = new MeshBuilder();
  for (let i = 0; i < seg; i++) {
    const a0 = (i / seg) * Math.PI * 2;
    const a1 = ((i + 1) / seg) * Math.PI * 2;
    upQuad(b, [
      [Math.cos(a0) * r0, y, Math.sin(a0) * r0],
      [Math.cos(a0) * r1, y, Math.sin(a0) * r1],
      [Math.cos(a1) * r1, y, Math.sin(a1) * r1],
      [Math.cos(a1) * r0, y, Math.sin(a1) * r0],
    ]);
  }
  return b;
}

/** Flat strip from a to b (XZ), width w. */
function strip(a: [number, number], c: [number, number], w: number, y: number): MeshBuilder {
  const b = new MeshBuilder();
  const dx = c[0] - a[0];
  const dz = c[1] - a[1];
  const l = Math.hypot(dx, dz) || 1;
  const nx = (-dz / l) * (w / 2);
  const nz = (dx / l) * (w / 2);
  upQuad(b, [
    [a[0] + nx, y, a[1] + nz],
    [c[0] + nx, y, c[1] + nz],
    [c[0] - nx, y, c[1] - nz],
    [a[0] - nx, y, a[1] - nz],
  ]);
  return b;
}

function tag(b: MeshBuilder, id: number): MeshBuilder {
  const uv = b.uvs;
  for (let i = 0; i < b.vertexCount; i++) {
    uv[i * 2] = id / 8;
    uv[i * 2 + 1] = 0;
  }
  return b;
}

/** Runes lying flat around a ring, upright toward the centre. */
function runeRing(radius: number, count: number, size: number, y: number, color: number, seed: number): MeshBuilder {
  const out = new MeshBuilder();
  for (let k = 0; k < count; k++) {
    const a = (k / count) * Math.PI * 2;
    const g = buildGlyphs([{ pos: [0, 0, 0], glyph: (k * 3 + seed) % 8, size, color, phase: 0 }]);
    // glyph plane XY -> floor XZ (glyph up = toward the centre), then around the ring
    out.append(g, { position: [Math.cos(a) * radius, y, Math.sin(a) * radius], rotation: [-Math.PI / 2, 0, 0], scale: [1, 1, 0.35] }, {});
    // turn it about its own centre so its top points at the circle centre
    const last = out.parts[out.parts.length - 1];
    const cx = Math.cos(a) * radius;
    const cz = Math.sin(a) * radius;
    const yaw = Math.PI / 2 - a; // glyph up (-z after the tilt) turns to face the centre
    const cs = Math.cos(yaw);
    const sn = Math.sin(yaw);
    for (let i = last.vertexStart; i < last.vertexStart + last.vertexCount; i++) {
      const [px, py, pz] = out.getPosition(i);
      const lx = px - cx;
      const lz = pz - cz;
      out.setPosition(i, cx + lx * cs + lz * sn, py, cz - lx * sn + lz * cs);
    }
  }
  return out;
}

export function buildMagicCircle(): MeshBuilder {
  const C = PALETTE.crystalCyan;
  const G = PALETTE.emberGold;
  const y = 0.012;
  const out = new MeshBuilder();
  // ring 0 (static): outer double line, inner boundary
  const r0 = new MeshBuilder();
  r0.append(annulus(4.56, 4.64, y));
  r0.append(annulus(4.38, 4.42, y));
  r0.append(annulus(3.56, 3.62, y));
  r0.setColor(C);
  out.append(tag(r0, 0));
  // ring 1 (slow): rune band between the outer lines, with dots between the runes
  const r1 = runeRing(4.0, 16, 0.5, y + 0.005, C, 1);
  for (let k = 0; k < 16; k++) {
    const a = ((k + 0.5) / 16) * Math.PI * 2;
    const dot = sweep(ellipsePath(0.07, 0.07, 10), { closed: true, radius: 0.02, radialSegments: 4 });
    r1.append(dot, { position: [Math.cos(a) * 4.0, y, Math.sin(a) * 4.0], rotation: [Math.PI / 2, 0, 0] });
  }
  r1.setColor(C);
  out.append(tag(r1, 1));
  // ring 2 (counter, slow): hexagram + tick ring
  const r2 = new MeshBuilder();
  const R = 3.5;
  for (const off of [0, Math.PI / 3]) {
    const pts = [0, 1, 2].map((k) => [Math.cos(off + (k * 2 * Math.PI) / 3) * R, Math.sin(off + (k * 2 * Math.PI) / 3) * R] as [number, number]);
    for (let k = 0; k < 3; k++) r2.append(strip(pts[k], pts[(k + 1) % 3], 0.07, y + 0.002));
  }
  for (let k = 0; k < 48; k++) {
    const a = (k / 48) * Math.PI * 2;
    const l = k % 4 === 0 ? 0.3 : 0.14;
    r2.append(strip([Math.cos(a) * 3.2, Math.sin(a) * 3.2], [Math.cos(a) * (3.2 - l), Math.sin(a) * (3.2 - l)], 0.035, y));
  }
  r2.append(annulus(3.2, 3.24, y));
  r2.setColor(C);
  out.append(tag(r2, 2));
  // ring 3 (faster, counter): gold inner rune ring
  const r3 = runeRing(1.95, 8, 0.42, y + 0.005, G, 4);
  r3.append(annulus(1.55, 1.6, y).setColor(G));
  r3.append(annulus(2.32, 2.36, y).setColor(G));
  out.append(tag(r3, 3));
  // ring 4 (fastest): centre sigil, a six-point star in gold and cyan
  const r4 = new MeshBuilder();
  for (let k = 0; k < 6; k++) {
    const a = (k / 6) * Math.PI * 2;
    const tip: [number, number] = [Math.cos(a) * 1.0, Math.sin(a) * 1.0];
    const l: [number, number] = [Math.cos(a + 0.5) * 0.35, Math.sin(a + 0.5) * 0.35];
    const r: [number, number] = [Math.cos(a - 0.5) * 0.35, Math.sin(a - 0.5) * 0.35];
    r4.append(strip(l, tip, 0.05, y));
    r4.append(strip(r, tip, 0.05, y));
  }
  r4.setColor(C);
  r4.append(annulus(0.22, 0.3, y + 0.002, 48).setColor(G));
  out.append(tag(r4, 4));
  return out;
}
