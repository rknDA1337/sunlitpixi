import { Container3D, Mesh3D } from '@pixi/3d';
import { MeshBuilder, hexToLinear, icosphere, makeRng, type RGBA } from '../../../geometry/kit/index.ts';
import { makeToon } from '../../../look/materials';
import { FORD_STONES } from '../foliage/pathStones';
import { SLICE } from '../../../look/pbr/sliceFlag';
import { type Course, groundY } from './course';

/**
 * Water-edge reeds (owner: stream, wave 5 M2 round 2): a few tight clumps of green blades with brown cattail heads at
 * the bends of the stream, on the OUTER bank (the pebbles in banks.ts gather on the inner bank). Few and clumped on
 * purpose: they break the straight green line of the bank without turning into a hedge. One merged opaque mesh in the
 * toon grass family (double sided, no outline, no shadow).
 */
const SITES = 4;
/** Minimum distance along the stream between two clumps, m. */
const SPACING = 11;

const BASE = hexToLinear(SLICE.on && SLICE.season === 'autumn' ? 0x3b5826 : 0x1f5a2a);
const TIP = hexToLinear(SLICE.on && SLICE.season === 'autumn' ? 0xb4aa44 : 0x7cc23c);
const HEAD = hexToLinear(0x6b4426);
const HEAD_TIP = hexToLinear(0x3a2214);

const mix = (a: RGBA, b: RGBA, t: number): RGBA => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t, 1];

interface Site {
  k: number;
  bend: number;
  outer: 1 | -1;
}

/** Tips of the cattail spikes (x, y, z), filled by `buildReeds`: where a dragonfly may perch (dragonflies.ts). */
export const reedPerches: number[][] = [];

export function buildReeds(parent: Container3D, course: Course): Mesh3D | null {
  reedPerches.length = 0;
  const secs = course.sections;
  const total = secs[secs.length - 1].s;
  const cands: Site[] = [];
  for (let k = 4; k < secs.length - 4; k++) {
    const s = secs[k];
    if (s.s < 8 || s.s > total - 14) continue;
    const a0 = secs[k - 4];
    const a1 = secs[k + 4];
    // the same bend measure as banks.ts: how far the tangent turns over +-4 sections
    const turn = (a1.tx - a0.tx) * s.nx + (a1.tz - a0.tz) * s.nz;
    const bend = Math.min(1, Math.abs(turn) * 5);
    if (bend < 0.3) continue;
    if (FORD_STONES.some((f) => Math.hypot(f.x - s.x, f.z - s.z) < 3.5)) continue;
    cands.push({ k, bend, outer: turn >= 0 ? -1 : 1 });
  }
  cands.sort((a, b) => b.bend - a.bend);
  const picked: Site[] = [];
  for (const c of cands) {
    if (picked.length >= SITES) break;
    if (picked.every((p) => Math.abs(secs[p.k].s - secs[c.k].s) >= SPACING)) picked.push(c);
  }
  if (picked.length === 0) return null;

  const rng = makeRng(9127);
  const b = new MeshBuilder();
  const head = icosphere(1, 1);

  /** One blade: a curved strip from the ground to a leaning tip. */
  const blade = (
    x: number,
    z: number,
    h: number,
    w: number,
    lean: number,
    yaw: number,
    base: RGBA,
    tip: RGBA,
    /** How much the blade narrows toward the tip (0 = a straight stem) and the width of the tip row, relative to w. */
    taper = 0.85,
    tipW = 0.06,
  ): [number, number, number] => {
    const y0 = groundY(x, z) - 0.03;
    const dx = Math.cos(yaw);
    const dz = Math.sin(yaw);
    // width direction (across the blade)
    const wx = -dz;
    const wz = dx;
    const rows = [0, 0.38, 0.72, 1];
    const idx: number[] = [];
    let tx = x;
    let ty = y0;
    let tz = z;
    for (let i = 0; i < rows.length; i++) {
      const t = rows[i];
      const bend = lean * t * t;
      const cx = x + dx * bend;
      const cz = z + dz * bend;
      const cy = y0 + h * t;
      const half = (w * (i === rows.length - 1 ? tipW : 1 - t * taper)) / 2;
      const col = mix(base, tip, Math.min(1, t * 1.1));
      // lit like grass: the normal leans up and away from the lean direction
      const nx = dx * 0.35;
      const nz = dz * 0.35;
      idx.push(b.addVertex(cx - wx * half, cy, cz - wz * half, nx, 0.9, nz, 0, t, col));
      idx.push(b.addVertex(cx + wx * half, cy, cz + wz * half, nx, 0.9, nz, 1, t, col));
      tx = cx;
      ty = cy;
      tz = cz;
    }
    for (let i = 0; i < rows.length - 1; i++) b.quad(idx[i * 2], idx[i * 2 + 1], idx[i * 2 + 3], idx[i * 2 + 2]);
    return [tx, ty, tz];
  };

  for (const site of picked) {
    const s = secs[site.k];
    // two overlapping sub-clumps per site, a little apart along the bank
    for (let sub = 0; sub < 2; sub++) {
      const along = (sub === 0 ? -0.55 : 0.55) + rng.range(-0.2, 0.2);
      const lat = site.outer * (s.w / 2 + rng.range(0.12, 0.4));
      const cx = s.x + s.nx * lat + s.tx * along;
      const cz = s.z + s.nz * lat + s.tz * along;
      const nBlades = 15 + Math.floor(rng.range(0, 6));
      for (let i = 0; i < nBlades; i++) {
        const a = rng.range(0, Math.PI * 2);
        const r = Math.sqrt(rng.range(0, 1)) * 0.32;
        const h = rng.range(0.8, 1.45);
        // lean away from the clump centre, so the clump splays like a fountain
        blade(cx + Math.cos(a) * r, cz + Math.sin(a) * r, h, rng.range(0.1, 0.15), rng.range(0.15, 0.5), a + rng.range(-0.5, 0.5), mix(BASE, TIP, 0), mix(BASE, TIP, rng.range(0.65, 1)));
      }
      // 2-3 cattails: a thin stem with a brown head near the top
      const nCat = 2 + Math.floor(rng.range(0, 1.99));
      for (let i = 0; i < nCat; i++) {
        const a = rng.range(0, Math.PI * 2);
        const r = rng.range(0.05, 0.25);
        const h = rng.range(1.25, 1.65);
        // a straight olive stem (0.055 m, nearly constant width) so it still reads at 5-15 m, then a fat brown head
        const top = blade(cx + Math.cos(a) * r, cz + Math.sin(a) * r, h, 0.055, rng.range(0.08, 0.25), a, mix(BASE, TIP, 0.2), mix(BASE, TIP, 0.6), 0.25, 0.7);
        const hl = rng.range(0.22, 0.3);
        b.append(
          head,
          { position: [top[0], top[1] - hl * 0.5, top[2]], scale: [0.065, hl, 0.065] },
          { color: mix(HEAD, HEAD_TIP, rng.range(0, 0.4)) },
        );
        // the perch point sits 0.06 m below the spike tip, so the fly's thorax rests on the spike (the tip hides in the body)
        reedPerches.push([top[0], top[1] + hl * 0.62 + 0.04, top[2]]);
        // the thin spike on top of the head
        b.append(
          head,
          { position: [top[0], top[1] + hl * 0.62, top[2]], scale: [0.016, 0.1, 0.016] },
          { color: mix(BASE, TIP, 0.5) },
        );
      }
    }
  }

  const material = makeToon('grass', { vertexColors: true, doubleSided: true, outline: false, label: 'meadow-stream-reeds' });
  return new Mesh3D({ geometry: b.toGeometry(), material, castShadow: false, receiveShadow: false, label: 'meadow-stream-reeds', parent });
}
