import { mulberry32 } from '../../../engine/mathUtils';
import { MEADOW_HALF, sampleMeadowHeight } from '../../heightfieldMath';
import { RIM_TH0, RIM_TH1, onRimArc, rimRadius } from '../foliage/islandRim';
import { ISLAND_SPUR_FOOT } from '../foliage/islandSpursData';

/**
 * Pure-math cloud-sea geometry computation (worker-safe: zero Pixi/DOM imports).
 */

export const CLOUD_SEA = {
  floorY: -12,
  center: { x: 0, z: -10 },
  /** Carpet radius; the haze completes at RIM_END, before the dome (radius 360 around the camera). */
  radius: 250,
  rimStart: 205,
  rimEnd: 246,
  /** Aerial perspective: distance scale (m) and maximum. */
  hazeScale: 170,
  hazeMax: 0.92,
  breathe: 0.035,
  /** Ink picture: strength of the pen strokes the near heaps draw on their upper contours (0 = off). */
  inkStroke: 1,
} as const;

export interface CloudSeaBufferResult {
  pos: Float32Array;
  nor: Float32Array;
  col: Float32Array;
  col1: Float32Array;
  idx: Uint32Array;
  stats: Record<string, number>;
}

interface Billow {
  x: number;
  y: number;
  z: number;
  r: number;
  heap: number;
  jit: number;
  sy: number;
  dome: DomeSpec;
}

interface Heap {
  top: number;
}

const VIEW_ANCHORS: [number, number, number][] = [
  [-22, 4, -4],
  [-21, 4, -2],
  [0, 6, -16],
  [0, 3, 34],
  [2, 3, -4],
];

interface UnitSphere {
  pos: Float32Array;
  idx: Uint32Array;
  sag: number;
}

function icosphere(detail: number): UnitSphere {
  const t = (1 + Math.sqrt(5)) / 2;
  const verts: number[][] = [
    [-1, t, 0], [1, t, 0], [-1, -t, 0], [1, -t, 0],
    [0, -1, t], [0, 1, t], [0, -1, -t], [0, 1, -t],
    [t, 0, -1], [t, 0, 1], [-t, 0, -1], [-t, 0, 1],
  ].map((v) => {
    const l = Math.hypot(v[0], v[1], v[2]);
    return [v[0] / l, v[1] / l, v[2] / l];
  });
  let faces: number[][] = [
    [0, 11, 5], [0, 5, 1], [0, 1, 7], [0, 7, 10], [0, 10, 11],
    [1, 5, 9], [5, 11, 4], [11, 10, 2], [10, 7, 6], [7, 1, 8],
    [3, 9, 4], [3, 4, 2], [3, 2, 6], [3, 6, 8], [3, 8, 9],
    [4, 9, 5], [2, 4, 11], [6, 2, 10], [8, 6, 7], [9, 8, 1],
  ];
  for (let d = 0; d < detail; d++) {
    const cache = new Map<string, number>();
    const mid = (a: number, b: number): number => {
      const key = a < b ? `${a}_${b}` : `${b}_${a}`;
      const hit = cache.get(key);
      if (hit !== undefined) return hit;
      const va = verts[a];
      const vb = verts[b];
      const m = [va[0] + vb[0], va[1] + vb[1], va[2] + vb[2]];
      const l = Math.hypot(m[0], m[1], m[2]);
      verts.push([m[0] / l, m[1] / l, m[2] / l]);
      cache.set(key, verts.length - 1);
      return verts.length - 1;
    };
    const next: number[][] = [];
    for (const [a, b, c] of faces) {
      const ab = mid(a, b);
      const bc = mid(b, c);
      const ca = mid(c, a);
      next.push([a, ab, ca], [b, bc, ab], [c, ca, bc], [ab, bc, ca]);
    }
    faces = next;
  }
  let sag = 0;
  for (const [a, b, c] of faces) {
    const cx = (verts[a][0] + verts[b][0] + verts[c][0]) / 3;
    const cy = (verts[a][1] + verts[b][1] + verts[c][1]) / 3;
    const cz = (verts[a][2] + verts[b][2] + verts[c][2]) / 3;
    sag = Math.max(sag, 1 - Math.hypot(cx, cy, cz));
  }
  return { pos: new Float32Array(verts.flat()), idx: new Uint32Array(faces.flat()), sag };
}

const smooth = (a: number, b: number, x: number): number => {
  const t = Math.min(1, Math.max(0, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
};

function islandAbove(x: number, z: number, margin: number): boolean {
  if (Math.abs(x) > MEADOW_HALF || Math.abs(z) > MEADOW_HALF) return false;
  return sampleMeadowHeight(x, z) > CLOUD_SEA.floorY + margin;
}

interface DomeSpec {
  x: number;
  z: number;
  y0: number;
  rx: number;
  rz: number;
  h: number;
  yaw: number;
}

function addDome(out: Billow[], rand: () => number, heap: number, d: DomeSpec, skirt: boolean, crown: number, simple = false): void {
  const rS = Math.sqrt(d.rx * d.rz);
  const rmin = Math.min(rS, d.h);
  const cy = Math.cos(d.yaw);
  const sy = Math.sin(d.yaw);
  const place = (lx: number, ly: number, lz: number, r: number): void => {
    out.push({ x: d.x + lx * cy - lz * sy, y: d.y0 + ly, z: d.z + lx * sy + lz * cy, r, heap, jit: (rand() - 0.5) * 0.05, sy: 1, dome: d });
  };
  const onShell = (e: number, a: number, r: number, inset: number): void => {
    const px = d.rx * Math.cos(e) * Math.cos(a);
    const py = d.h * Math.sin(e);
    const pz = d.rz * Math.cos(e) * Math.sin(a);
    let nx = px / (d.rx * d.rx);
    let ny = py / (d.h * d.h);
    let nz = pz / (d.rz * d.rz);
    const nl = Math.hypot(nx, ny, nz) || 1;
    nx /= nl;
    ny /= nl;
    nz /= nl;
    place(px - nx * r * inset, py - ny * r * inset, pz - nz * r * inset, r);
  };
  const rc = 0.82 * Math.min(d.rx, d.rz, d.h * 1.05);
  const along = Math.max(d.rx, d.rz) - rc;
  const nCore = Math.max(1, Math.round(along / (rc * 0.8)) + 1);
  for (let i = 0; i < nCore; i++) {
    const u = nCore === 1 ? 0 : (i / (nCore - 1)) * 2 - 1;
    const lx = d.rx >= d.rz ? u * along * 0.9 : 0;
    const lz = d.rx >= d.rz ? 0 : u * along * 0.9;
    const k = 1 - 0.18 * Math.abs(u);
    place(lx, d.h * 0.93 * k - rc * k, lz, rc * k);
  }
  const nC = simple ? 3 : Math.min(9, Math.max(4, Math.round(3 + rS / 5)));
  const a0 = rand() * Math.PI * 2;
  for (let k = 0; k < nC; k++) {
    const e = (0.8 + rand() * 0.55) * crown;
    const a = a0 + ((k + rand() * 0.5) / nC) * Math.PI * 2;
    onShell(Math.min(e, 1.45), a, rmin * (0.44 + rand() * 0.16) * (0.85 + 0.15 * crown), 0.62);
  }
  const nF = simple ? 4 : Math.min(13, Math.max(5, Math.round((2 * Math.PI * rS) / (0.85 * rmin))));
  const a1 = rand() * Math.PI * 2;
  for (let k = 0; k < nF; k++) {
    const e = 0.22 + rand() * 0.42;
    const a = a1 + ((k + rand() * 0.6) / nF) * Math.PI * 2;
    onShell(e, a, rmin * (0.3 + rand() * 0.12), 0.55);
  }
  if (skirt && !simple) {
    const nS = Math.min(13, Math.max(6, Math.round((2 * Math.PI * rS) / (0.75 * rmin))));
    const a2 = rand() * Math.PI * 2;
    for (let k = 0; k < nS; k++) {
      const a = a2 + ((k + rand() * 0.6) / nS) * Math.PI * 2;
      const r = rmin * (0.2 + rand() * 0.12);
      place(Math.cos(a) * d.rx * 1.0, (rand() - 0.55) * r * 0.6, Math.sin(a) * d.rz * 1.0, r);
    }
  }
}

function addTerrace(out: Billow[], heap: number, d: DomeSpec): number {
  const rand = mulberry32(((Math.round(d.x * 37) * 73856093) ^ (Math.round(d.z * 37) * 19349663)) >>> 0);
  const cy = Math.cos(d.yaw);
  const sy = Math.sin(d.yaw);
  let top = d.y0;
  const put = (dome: DomeSpec, lx: number, ly: number, lz: number, r: number, squash: number): void => {
    const y = d.y0 + ly;
    out.push({ x: d.x + lx * cy - lz * sy, y, z: d.z + lx * sy + lz * cy, r, heap, jit: (rand() - 0.5) * 0.05, sy: squash, dome });
    top = Math.max(top, y + r * squash);
  };
  const minR = Math.min(d.rx, d.rz);
  const farK = smooth(66, 96, Math.hypot(d.x + 22, d.z + 4));
  const two = d.h > 2.0 && minR > 5 && farK < 0.5;
  const plates = two ? [{ k: 1, H: d.h * 0.6 }, { k: 0.58, H: d.h * 0.86 }] : [{ k: 1, H: d.h * 0.86 }];
  let ox = 0;
  let oz = 0;
  for (let t = 0; t < plates.length; t++) {
    const { k, H } = plates[t];
    if (t > 0) {
      const a = rand() * Math.PI * 2;
      ox = Math.cos(a) * d.rx * (1 - k) * 0.85;
      oz = Math.sin(a) * d.rz * (1 - k) * 0.85;
    }
    const ex = d.rx * k;
    const ez = d.rz * k;
    const dome: DomeSpec = { x: d.x + ox * cy - oz * sy, z: d.z + ox * sy + oz * cy, y0: d.y0, rx: ex, rz: ez, h: H, yaw: d.yaw };
    const rf = 0.5 * Math.min(ex, ez);
    const ryP = H * 0.55;
    const nRing = Math.min(7, Math.max(3, Math.round((Math.PI * (ex + ez) * 0.5) / (rf * 1.2))));
    put(dome, ox, H * (0.94 + rand() * 0.08) - ryP, oz, rf * (0.95 + rand() * 0.2), Math.min(1, ryP / rf));
    const aP = rand() * Math.PI * 2;
    for (let i = 0; i < nRing; i++) {
      const a = aP + ((i + rand() * 0.4) / nRing) * Math.PI * 2;
      const r = rf * (0.8 + rand() * 0.3);
      const ry = ryP * (0.85 + rand() * 0.2);
      put(dome, ox + Math.cos(a) * ex * 0.5, H * (0.88 + rand() * 0.12) - ry, oz + Math.sin(a) * ez * 0.5, r, Math.min(1, ry / r));
    }
    let rr = Math.max(1, Math.min(H * 0.9, minR * k * 0.32));
    if (farK > 0) rr *= 1 + (t > 0 ? 0.75 : 0.45) * farK;
    let sz = 0.7 + rand() * 0.5;
    let rimH = 0.9 + rand() * 0.1;
    const a0 = rand() * Math.PI * 2;
    let arc = t > 0 ? Math.PI * 2 * (0.55 + rand() * 0.25) : Math.PI * 2 - 0.05;
    if (t > 0 && farK > 0) arc *= 1 - 0.7 * farK;
    for (let a = a0, n = 0; a < a0 + arc && n < 40; n++) {
      sz = rand() < 0.14 ? 1.35 + rand() * 0.2 : Math.min(1.3, Math.max(0.62, sz + (rand() - 0.5) * 1.2));
      rimH = Math.min(1.04, Math.max(0.8, rimH + (rand() - 0.5) * 0.14));
      const r = rr * sz;
      const px = ex * Math.cos(a);
      const pz = ez * Math.sin(a);
      const rho = Math.hypot(px, pz);
      const sc = Math.max(0.3, (rho - r * (0.85 + rand() * 0.45)) / rho);
      let ry = r * (0.6 + rand() * 0.2);
      if (t === 0) ry = Math.max(ry, (H * rimH - 0.3) * 0.5);
      ry = Math.min(ry, r);
      if (farK > 0) ry = Math.min(ry, r * (1 - 0.4 * farK));
      put(dome, ox + px * sc, H * rimH - ry, oz + pz * sc, r, ry / r);
      a += (r * 1.15) / Math.max(Math.hypot(ex * Math.sin(a), ez * Math.cos(a)), 0.5);
    }
    if (t === plates.length - 1) {
      const ca = rand() * Math.PI * 2;
      const cx = ox + Math.cos(ca) * ex * 0.25;
      const cz = oz + Math.sin(ca) * ez * 0.25;
      const nC = 3 + Math.floor(rand() * 3);
      const crown: { lx: number; lz: number; r: number; ry: number }[] = [];
      for (let i = 0; i < nC; i++) {
        const r = d.h * (0.26 + rand() * 0.16) * (i === 0 ? 1.3 : 1);
        const ry = r * (0.75 + rand() * 0.2);
        const b = rand() * Math.PI * 2;
        const q = i === 0 ? 0 : Math.min(ex, ez) * (0.12 + rand() * 0.2);
        crown.push({ lx: cx + Math.cos(b) * q, lz: cz + Math.sin(b) * q, r, ry });
      }
      let rc = 0.5;
      let topC = H;
      for (const c of crown) {
        rc = Math.max(rc, Math.hypot(c.lx - cx, c.lz - cz) + c.r);
        topC = Math.max(topC, H + c.ry * 0.75);
      }
      const cBase = H * 0.85;
      const cDome: DomeSpec = { x: d.x + cx * cy - cz * sy, z: d.z + cx * sy + cz * cy, y0: d.y0 + cBase, rx: rc, rz: rc, h: Math.max(topC - cBase, 0.3), yaw: d.yaw };
      for (const c of crown) put(cDome, c.lx, H - c.ry * 0.25, c.lz, c.r, c.ry / c.r);
    }
  }
  return top;
}

function addHeap(
  out: Billow[],
  heaps: Heap[],
  rand: () => number,
  x: number,
  z: number,
  rx: number,
  rz: number,
  h: number,
  cloudDrift: readonly [number, number],
  tiers = 1,
  simple = false,
  terrace = false,
): void {
  const heap = heaps.length;
  const yaw = rand() * Math.PI;
  const y0 = CLOUD_SEA.floorY - 0.6;
  if (terrace) {
    addDome([], rand, heap, { x, z, y0, rx, rz, h, yaw }, true, 1, simple);
    heaps.push({ top: addTerrace(out, heap, { x, z, y0, rx, rz, h, yaw }) });
    return;
  }
  if (tiers <= 1) {
    addDome(out, rand, heap, { x, z, y0, rx, rz, h, yaw }, true, 1, simple);
  } else {
    let base = y0;
    let tx = x;
    let tz = z;
    const th = h / (tiers * 0.55 + 0.45);
    for (let t = 0; t < tiers; t++) {
      const k = 1 - 0.17 * t;
      addDome(out, rand, heap, { x: tx, z: tz, y0: base, rx: rx * k, rz: rz * k, h: th, yaw: yaw + t * 0.7 }, t === 0, t === tiers - 1 ? 1.0 : 0.75);
      base += th * 0.55;
      tx += cloudDrift[0] * 0.9 * (0.6 + rand() * 0.4);
      tz += cloudDrift[1] * 0.9 * (0.6 + rand() * 0.4);
    }
  }
  heaps.push({ top: y0 + h });
}

function layoutHeaps(cloudDrift: readonly [number, number]): { billows: Billow[]; heaps: Heap[] } {
  const rand = mulberry32(90411);
  const billows: Billow[] = [];
  const heaps: Heap[] = [];
  const placed: { x: number; z: number; r: number }[] = [];
  const C = CLOUD_SEA.center;
  const free = (x: number, z: number, r: number, gap: number): boolean => {
    for (let i = 0; i < placed.length; i++) {
      const p = placed[i];
      const dx = p.x - x;
      const dz = p.z - z;
      const lim = (p.r + r) * gap;
      if (dx * dx + dz * dz < lim * lim) return false;
    }
    return true;
  };
  const offIsland = (x: number, z: number, r: number): boolean => {
    for (let k = 0; k < 10; k++) {
      const a = (k / 10) * Math.PI * 2;
      if (islandAbove(x + Math.cos(a) * r * 1.1, z + Math.sin(a) * r * 1.1, 1.0)) return false;
    }
    return !islandAbove(x, z, 1.0);
  };

  const towers: [number, number, number, number][] = [
    [186, 214, 28, 50],
    [158, 205, 22, 42],
    [105, 196, 20, 36],
    [62, 214, 18, 30],
  ];
  for (const [deg, rad, r, h] of towers) {
    const a = (deg * Math.PI) / 180;
    const x = C.x + Math.cos(a) * rad;
    const z = C.z + Math.sin(a) * rad;
    addHeap(billows, heaps, rand, x, z, r, r * 0.85, h, cloudDrift, 3);
    placed.push({ x, z, r: r * 1.3 });
  }

  const sectorOf = (deg: number): 'cliff' | 'north' | 'ridge' | 'south' => {
    const d = ((deg % 360) + 360) % 360;
    if (d >= 135 && d < 262) return 'cliff';
    if (d >= 262 && d < 300) return 'north';
    if (d >= 300 || d < 25) return 'ridge';
    return 'south';
  };
  const capNear = (rad: number, h: number): number => (rad < 110 ? Math.min(h, 9 + (rad - 58) * 0.08) : h);
  const cliffHeaps: { x: number; z: number; r: number; rad: number }[] = [];
  const tryHeap = (x: number, z: number, r: number, h: number, elong: number, gap: number, terrace = false): boolean => {
    const rad = Math.hypot(x - C.x, z - C.z);
    const deg = (((Math.atan2(z - C.z, x - C.x) * 180) / Math.PI) % 360 + 360) % 360;
    if (rad < 58 || rad > 225) return false;
    if ((deg >= 226 || deg <= 31) && rad + r * elong > 176) return false;
    if (!free(x, z, r * elong, gap) || !offIsland(x, z, r * elong)) return false;
    addHeap(billows, heaps, rand, x, z, r * elong, r, capNear(rad, h), cloudDrift, 1, false, terrace);
    placed.push({ x, z, r: r * elong });
    cliffHeaps.push({ x, z, r: r * elong, rad });
    return true;
  };
  for (let n = 0, tries = 0; n < 6 && tries < 600; tries++) {
    const deg = 172 + rand() * 82;
    const a = (deg * Math.PI) / 180;
    const rad = 96 + rand() * 84;
    const r = 15 + rand() * 9 + smooth(80, 180, rad) * 4;
    const hk = deg < 208 ? 0.4 : 0.5 + rand() * 0.25;
    if (tryHeap(C.x + Math.cos(a) * rad, C.z + Math.sin(a) * rad, r, r * hk, 1.2 + rand() * 0.4, 1.0)) n++;
  }
  for (let n = 0, tries = 0; n < 12 && tries < 1500; tries++) {
    const deg = 165 + rand() * 105;
    const a = (deg * Math.PI) / 180;
    const rad = 60 + rand() * 40;
    const r = 7 + rand() * 5;
    if (tryHeap(C.x + Math.cos(a) * rad, C.z + Math.sin(a) * rad, r, Math.min(5.5, r * (0.3 + rand() * 0.2)), 1.2 + rand() * 0.5, 0.75, true)) n++;
  }
  const lean = (count: number, rMin: number, rMax: number, parentMin: number, gap: number): void => {
    for (let n = 0, tries = 0; n < count && tries < 3000; tries++) {
      const parents = cliffHeaps.filter((q) => q.r >= parentMin);
      if (!parents.length) return;
      const q = parents[Math.floor(rand() * parents.length)];
      const r = rMin + rand() * (rMax - rMin);
      const a = rand() * Math.PI * 2;
      const d = (q.r + r) * (0.62 + rand() * 0.2);
      if (tryHeap(q.x + Math.cos(a) * d, q.z + Math.sin(a) * d, r, r * (0.55 + rand() * 0.45), 1 + rand() * 0.5, gap)) n++;
    }
  };
  lean(18, 8, 13, 15, 0.7);
  lean(16, 4, 6.5, 8, 0.62);

  const target = { cliff: 0, north: 9, ridge: 14, south: 20 };
  const count = { cliff: 0, north: 0, ridge: 0, south: 0 };
  for (let tries = 0; tries < 4000; tries++) {
    const deg = rand() * 360;
    const sector = sectorOf(deg);
    if (count[sector] >= target[sector]) continue;
    const a = (deg * Math.PI) / 180;
    const u = rand();
    const rad = sector === 'cliff' ? 58 + Math.pow(u, 1.25) * 165 : 72 + u * (sector === 'ridge' ? 120 : 160);
    const x = C.x + Math.cos(a) * rad;
    const z = C.z + Math.sin(a) * rad;
    const far = smooth(60, 220, rad);
    let r = 6 + rand() * 7 + far * 7;
    let h = r * (0.55 + rand() * 0.5);
    if (sector === 'north') h = Math.min(h, 7);
    if (sector === 'ridge') h = Math.min(h, 10);
    if (rad < 110) h = Math.min(h, 9 + (rad - 58) * 0.08);
    const elong = 1 + rand() * 0.7;
    const dn = ((deg % 360) + 360) % 360;
    if ((dn >= 226 || dn <= 31) && rad + r * elong > 176) continue;
    if (!free(x, z, r, 0.95) || !offIsland(x, z, r)) continue;
    addHeap(billows, heaps, rand, x, z, r * elong, r, h, cloudDrift);
    placed.push({ x, z, r: r * elong });
    count[sector]++;
  }

  for (let z = -56; z < WN_FOOT.keepZ; z += 7.5) {
    let x = -24;
    while (x > -60 && sampleMeadowHeight(x, z) > CLOUD_SEA.floorY + 0.5) x -= 0.5;
    const fx = x - 1.5;
    const px = fx + (rand() - 0.5) * 3;
    const pz = z + (rand() - 0.5) * 3;
    const r = 3.2 + rand() * 2.8;
    addHeap(billows, heaps, rand, px, pz, r * (1 + rand() * 0.6), r, r * (0.6 + rand() * 0.4), cloudDrift, 1, true);
  }

  const swellRand = mulberry32(5501);
  for (let n = 0, tries = 0; n < 7 && tries < 1500; tries++) {
    const deg = 168 + swellRand() * 80;
    const a = (deg * Math.PI) / 180;
    const rad = 40 + swellRand() * 18;
    const r = 6 + swellRand() * 4;
    const elong = 1.3 + swellRand() * 0.5;
    const x = C.x + Math.cos(a) * rad;
    const z = C.z + Math.sin(a) * rad;
    if (!free(x, z, r * elong, 0.7) || !offIsland(x, z, r * elong)) continue;
    addHeap(billows, heaps, swellRand, x, z, r * elong, r, r * (0.26 + swellRand() * 0.12), cloudDrift, 1, false, true);
    placed.push({ x, z, r: r * elong });
    n++;
  }
  breakRoundBillows(billows);
  pushHeapsOffFoot(billows);
  addFootPuffs(billows, heaps);
  addWestNorthFootPuffs(billows, heaps);
  return { billows, heaps };
}

const ROUND_BILLOWS: [number, number, number][] = [
  [-87.6, -9.4, 3.7],
];

function breakRoundBillows(billows: Billow[]): void {
  const rand = mulberry32(7717);
  for (const [tx, tz, tr] of ROUND_BILLOWS) {
    const i = billows.findIndex((b) => Math.abs(b.x - tx) < 0.6 && Math.abs(b.z - tz) < 0.6 && Math.abs(b.r - tr) < 0.3);
    if (i < 0) continue;
    const o = billows[i];
    const F = CLOUD_SEA.floorY;
    const parts: [number, number, number, number, number][] = [
      [-0.6, 0.4, 0, o.r * 1.25, 0.42],
      [-0.8, 2.1, -1.6, o.r * 0.62, 0.8],
      [-0.3, 1.8, 1.4, o.r * 0.54, 0.75],
      [-1.8, 2.5, 0.1, o.r * 0.49, 0.85],
      [0.4, 1.2, 3.4, o.r * 0.41, 0.7],
      [-0.2, 1.1, -3.6, o.r * 0.43, 0.7],
    ];
    const out: Billow[] = parts.map(([dx, dy, dz, r, sq]) => ({
      x: o.x + dx + (rand() - 0.5) * 0.3,
      y: F + dy,
      z: o.z + dz + (rand() - 0.5) * 0.3,
      r: r * (0.95 + rand() * 0.1),
      heap: o.heap,
      jit: (rand() - 0.5) * 0.05,
      sy: sq,
      dome: o.dome,
    }));
    billows.splice(i, 1, ...out);
  }
}

const FOOT = {
  edgeR: 59.5,
  pushMargin: 1.0,
  pushMax: 12,
  cover: 0.5,
  seed: 6203,
} as const;

function footRadius(th: number): number {
  if (!onRimArc(th)) return NaN;
  const cs = Math.cos(th);
  const sn = Math.sin(th);
  const k = FOOT.edgeR / Math.max(Math.abs(cs), Math.abs(sn));
  if (sampleMeadowHeight(cs * k, sn * k) < CLOUD_SEA.floorY + 0.3) return NaN;
  return rimRadius(th);
}

function footGap(x: number, z: number): number {
  const th = Math.atan2(z, x);
  const R = footRadius(th);
  return Number.isNaN(R) ? NaN : Math.hypot(x, z) - R;
}

function pushHeapsOffFoot(billows: Billow[]): void {
  const F = CLOUD_SEA.floorY;
  const byHeap = new Map<number, Billow[]>();
  for (const b of billows) {
    let l = byHeap.get(b.heap);
    if (!l) byHeap.set(b.heap, (l = []));
    l.push(b);
  }
  for (const list of byHeap.values()) {
    let cx = 0;
    let cz = 0;
    for (const b of list) {
      cx += b.x;
      cz += b.z;
    }
    cx /= list.length;
    cz /= list.length;
    if (Math.abs(cx) < MEADOW_HALF && Math.abs(cz) < MEADOW_HALF) continue;
    let need = 0;
    for (const b of list) {
      if (b.y + b.r * b.sy < F + 0.3) continue;
      const g = footGap(b.x, b.z);
      if (Number.isNaN(g)) continue;
      need = Math.max(need, FOOT.pushMargin + b.r * 0.92 - g);
    }
    if (need <= 0) continue;
    need = Math.min(need, FOOT.pushMax);
    const l = Math.hypot(cx, cz) || 1;
    const dx = (cx / l) * need;
    const dz = (cz / l) * need;
    const domes = new Set<DomeSpec>();
    for (const b of list) {
      b.x += dx;
      b.z += dz;
      domes.add(b.dome);
    }
    for (const d of domes) {
      d.x += dx;
      d.z += dz;
    }
  }
}

function footPolyline(): { x: number; z: number; th: number; s: number; R: number }[] {
  const pts: { x: number; z: number; th: number; s: number; R: number }[] = [];
  let s = 0;
  let prev: { x: number; z: number } | null = null;
  for (let th = RIM_TH0; th <= RIM_TH1; th += 0.004) {
    const R = footRadius(th);
    if (Number.isNaN(R)) {
      prev = null;
      continue;
    }
    const x = Math.cos(th) * R;
    const z = Math.sin(th) * R;
    if (prev) s += Math.hypot(x - prev.x, z - prev.z);
    pts.push({ x, z, th, s, R });
    prev = { x, z };
  }
  return pts;
}

type BuriedFn = (x: number, z: number, r: number) => boolean;

function addCushionBank(
  billows: Billow[],
  heaps: Heap[],
  rand: () => number,
  px: number,
  pz: number,
  tx: number,
  tz: number,
  nx: number,
  nz: number,
  len: number,
  buried: BuriedFn,
): void {
  const F = CLOUD_SEA.floorY;
  const sz = 0.85 + rand() * 0.3;
  const heap = heaps.length;
  const parts: { t: number; n: number; y: number; r: number; sy: number }[] = [];
  const rM = (4.6 + rand() * 1.6) * sz;
  const nB = len > 13 ? 3 : 2;
  for (let k = 0; k < nB; k++) {
    const u = (k / (nB - 1)) * 2 - 1;
    parts.push({ t: u * (len * 0.5 - rM * 0.45) + (rand() - 0.5) * 1.2, n: rM * (0.22 + rand() * 0.18), y: 0.1, r: rM * (0.82 + rand() * 0.3), sy: 0.36 + rand() * 0.1 });
  }
  parts.push({ t: (rand() - 0.5) * len * 0.5, n: 0.3, y: 0.6, r: (2.6 + rand() * 0.8) * sz, sy: 0.6 + rand() * 0.12 });
  const nL = 1 + Math.floor(rand() * 2);
  for (let k = 0; k < nL; k++) {
    parts.push({
      t: (rand() - 0.5) * len * 0.6,
      n: (1.0 + rand() * 1.6) * sz,
      y: 1.0 + rand() * 0.7,
      r: (2.6 + rand() * 1.1) * sz,
      sy: 0.55 + rand() * 0.15,
    });
  }
  const nS = Math.floor(rand() * 2.4);
  for (let k = 0; k < nS; k++) {
    parts.push({ t: (rand() < 0.5 ? -1 : 1) * (0.3 + rand() * 0.25) * len, n: (4 + rand() * 2.5) * sz, y: 0.05, r: (2.8 + rand() * 1.0) * sz, sy: 0.32 + rand() * 0.08 });
  }
  for (let k = 0; k < nB; k++) {
    const l = parts[k];
    const nC = l.r > 4.5 ? 3 : 2;
    for (let j = 0; j < nC; j++) {
      const r = l.r * (0.4 + rand() * 0.15);
      const sy = 0.7 + rand() * 0.18;
      parts.push({ t: l.t + (rand() - 0.5) * l.r * 0.9, n: l.n + (rand() - 0.5) * l.r * 0.6, y: l.y + l.r * l.sy * 0.75 - r * sy * 0.3, r, sy });
    }
  }
  let top: number = F;
  for (const q of parts) top = Math.max(top, F + q.y + q.r * q.sy);
  const dome: DomeSpec = {
    x: px + nx * rM * 0.3,
    z: pz + nz * rM * 0.3,
    y0: F - 0.6,
    rx: len * 0.6,
    rz: rM * 1.1,
    h: Math.max(top - F + 0.6, 1),
    yaw: Math.atan2(tz, tx),
  };
  for (const q of parts) {
    const x = px + tx * q.t + nx * q.n;
    const z = pz + tz * q.t + nz * q.n;
    if (buried(x, z, q.r)) continue;
    billows.push({ x, y: F + q.y, z, r: q.r, heap, jit: (rand() - 0.5) * 0.05, sy: q.sy, dome });
  }
  heaps.push({ top });
}

function addFootPuffs(billows: Billow[], heaps: Heap[]): void {
  const rand = mulberry32(FOOT.seed);
  const pts = footPolyline();
  if (pts.length < 8) return;
  const total = pts[pts.length - 1].s;
  const bay = pts.map((p, i) => {
    let sum = 0;
    let n = 0;
    for (let j = i; j >= 0 && p.s - pts[j].s < 7; j--) (sum += pts[j].R), n++;
    for (let j = i + 1; j < pts.length && pts[j].s - p.s < 7; j++) (sum += pts[j].R), n++;
    return sum / n - p.R;
  });
  const key = bay.map((v) => v + (rand() - 0.5) * 1.2);
  const order = pts.map((_, i) => i).sort((a, b) => key[b] - key[a]);
  const chosen: { i: number; len: number }[] = [];
  let covered = 0;
  for (const i of order) {
    if (covered >= total * FOOT.cover) break;
    const len = 10 + rand() * 7;
    if (chosen.some((c) => Math.abs(pts[c.i].s - pts[i].s) < (c.len + len) * 0.5 + 4)) continue;
    chosen.push({ i, len });
    covered += len;
  }
  const buried: BuriedFn = (x, z, r) => {
    const g = footGap(x, z);
    return !Number.isNaN(g) && g < -r;
  };
  for (const { i, len } of chosen) {
    const p = pts[i];
    const a = pts[Math.max(0, i - 4)];
    const c = pts[Math.min(pts.length - 1, i + 4)];
    let tx = c.x - a.x;
    let tz = c.z - a.z;
    const tl = Math.hypot(tx, tz) || 1;
    tx /= tl;
    tz /= tl;
    let nx = tz;
    let nz = -tx;
    if (nx * p.x + nz * p.z < 0) {
      nx = -nx;
      nz = -nz;
    }
    addCushionBank(billows, heaps, rand, p.x, p.z, tx, tz, nx, nz, len, buried);
  }
}

const WN_FOOT = {
  keepZ: 0,
  seed: 6301,
  cover: 0.5,
  flankP: 0.75,
} as const;

type SpurCircle = readonly [number, number, number];

function spurChains(): SpurCircle[][] {
  const out: SpurCircle[][] = [];
  let cur: SpurCircle[] = [];
  for (const c of ISLAND_SPUR_FOOT) {
    const last = cur[cur.length - 1];
    if (!last || Math.hypot(c[0] - last[0], c[1] - last[1]) > 3) out.push((cur = []));
    cur.push(c);
  }
  for (const ch of out) if (ch.length > 1 && ch[0][2] < ch[ch.length - 1][2]) ch.reverse();
  return out;
}

function spurDepth(x: number, z: number): number {
  let d = -Infinity;
  for (const [cx, cz, r] of ISLAND_SPUR_FOOT) d = Math.max(d, r - Math.hypot(x - cx, z - cz));
  return d;
}

function wnSolid(x: number, z: number): boolean {
  return sampleMeadowHeight(x, z) >= CLOUD_SEA.floorY + 0.3 || spurDepth(x, z) > 0;
}

const wnBuried: BuriedFn = (x, z, r) => {
  if (!wnSolid(x, z)) return false;
  const k = r * 0.9;
  return wnSolid(x + k, z) && wnSolid(x - k, z) && wnSolid(x, z + k) && wnSolid(x, z - k);
};

function addWestNorthFootPuffs(billows: Billow[], heaps: Heap[]): void {
  const rand = mulberry32(WN_FOOT.seed);
  const F = CLOUD_SEA.floorY;
  const se = footPolyline();
  const nearSE = (x: number, z: number): boolean => se.some((p) => Math.hypot(p.x - x, p.z - z) < 10);
  for (const ch of spurChains()) {
    if (ch.length < 2) continue;
    const c0 = ch[0];
    const c1 = ch[ch.length - 1];
    let ax = c1[0] - c0[0];
    let az = c1[1] - c0[1];
    const L = Math.hypot(ax, az) || 1;
    ax /= L;
    az /= L;
    for (const side of [-1, 1]) {
      if (rand() > WN_FOOT.flankP) continue;
      const sx = -az * side;
      const sz = ax * side;
      const x0 = c0[0] + sx * c0[2];
      const z0 = c0[1] + sz * c0[2];
      let tx = c1[0] + sx * c1[2] - x0;
      let tz = c1[1] + sz * c1[2] - z0;
      const fl = Math.hypot(tx, tz) || 1;
      tx /= fl;
      tz /= fl;
      let nx = tz;
      let nz = -tx;
      if (nx * sx + nz * sz < 0) {
        nx = -nx;
        nz = -nz;
      }
      const u = 0.15 + rand() * 0.2;
      const len = Math.max(6, Math.min(11, fl * 0.6 + 4 + rand() * 2));
      const x = x0 + tx * fl * u;
      const z = z0 + tz * fl * u;
      if (nearSE(x, z)) continue;
      addCushionBank(billows, heaps, rand, x, z, tx, tz, nx, nz, len, wnBuried);
    }
  }
  type WallPt = { x: number; z: number; s: number; d: number };
  const stretches: WallPt[][] = [];
  for (const west of [true, false]) {
    let cur: WallPt[] = [];
    const flush = (): void => {
      if (cur.length > 8) stretches.push(cur);
      cur = [];
    };
    for (let v = -60; v <= 60; v += 0.5) {
      let x = west ? -24 : v;
      let z = west ? v : -34;
      if (sampleMeadowHeight(x, z) < F + 0.3) {
        flush();
        continue;
      }
      while (sampleMeadowHeight(x, z) >= F + 0.3 && x > -64 && z > -64) {
        if (west) x -= 0.25;
        else z -= 0.25;
      }
      const d = -spurDepth(x, z);
      if ((west && z < WN_FOOT.keepZ) || d < 1.5 || nearSE(x, z)) {
        flush();
        continue;
      }
      const prev = cur[cur.length - 1];
      cur.push({ x, z, s: prev ? prev.s + Math.hypot(x - prev.x, z - prev.z) : 0, d });
    }
    flush();
  }
  let total = 0;
  const cand: { st: WallPt[]; i: number; key: number }[] = [];
  for (const st of stretches) {
    total += st[st.length - 1].s;
    st.forEach((p, i) => cand.push({ st, i, key: rand() + 1.2 * (1 - smooth(1.5, 9, p.d)) }));
  }
  cand.sort((a, b) => b.key - a.key);
  const chosen: { st: WallPt[]; i: number; len: number }[] = [];
  let covered = 0;
  for (const { st, i } of cand) {
    if (covered >= total * WN_FOOT.cover) break;
    const len = Math.max(5, Math.min(10 + rand() * 7, st[st.length - 1].s + 2));
    if (chosen.some((c) => c.st === st && Math.abs(c.st[c.i].s - st[i].s) < (c.len + len) * 0.5 + 3)) continue;
    chosen.push({ st, i, len });
    covered += len;
  }
  for (const { st, i, len } of chosen) {
    const p = st[i];
    const a = st[Math.max(0, i - 4)];
    const c = st[Math.min(st.length - 1, i + 4)];
    let tx = c.x - a.x;
    let tz = c.z - a.z;
    const tl = Math.hypot(tx, tz) || 1;
    tx /= tl;
    tz /= tl;
    let nx = tz;
    let nz = -tx;
    if (nx * (p.x - CLOUD_SEA.center.x) + nz * (p.z - CLOUD_SEA.center.z) < 0) {
      nx = -nx;
      nz = -nz;
    }
    addCushionBank(billows, heaps, rand, p.x, p.z, tx, tz, nx, nz, len, wnBuried);
  }
}

export function cloudSeaDebugLayout(
  cloudDrift: readonly [number, number] = [1.4, 0.85],
): { billows: { x: number; y: number; z: number; r: number; sy: number; heap: number }[]; heaps: number } {
  const { billows, heaps } = layoutHeaps(cloudDrift);
  return { billows: billows.map((b) => ({ x: b.x, y: b.y, z: b.z, r: b.r, sy: b.sy, heap: b.heap })), heaps: heaps.length };
}

export function computeCloudSeaBuffers(
  sunDir: readonly [number, number, number],
  cloudDrift: readonly [number, number] = [1.4, 0.85],
): CloudSeaBufferResult {
  const { billows, heaps } = layoutHeaps(cloudDrift);
  const spheres = [icosphere(1), icosphere(2), icosphere(3)];
  const F = CLOUD_SEA.floorY;

  const nbr: number[][] = billows.map(() => []);
  const byHeap: number[][] = heaps.map(() => []);
  for (let i = 0; i < billows.length; i++) byHeap[billows[i].heap].push(i);
  for (let h = 0; h < byHeap.length; h++) {
    const group = byHeap[h];
    for (let gi = 0; gi < group.length; gi++) {
      const i = group[gi];
      const a = billows[i];
      for (let gj = gi + 1; gj < group.length; gj++) {
        const j = group[gj];
        const b = billows[j];
        const dx = a.x - b.x;
        const dy = a.y - b.y;
        const dz = a.z - b.z;
        const lim = (a.r + b.r) * 1.5;
        if (dx * dx + dy * dy + dz * dz < lim * lim) {
          nbr[i].push(j);
          nbr[j].push(i);
        }
      }
    }
  }
  const detailOf = (b: Billow): number => {
    let d2Min = Infinity;
    for (let k = 0; k < VIEW_ANCHORS.length; k++) {
      const a = VIEW_ANCHORS[k];
      const dx = b.x - a[0];
      const dy = b.y - a[1];
      const dz = b.z - a[2];
      const d2 = dx * dx + dy * dy + dz * dz;
      if (d2 < d2Min) d2Min = d2;
    }
    const px = (b.r / Math.max(Math.sqrt(d2Min), 1)) * 1200;
    return px < 38 ? 0 : px < 190 ? 1 : 2;
  };
  const detail = billows.map(detailOf);

  const NA = 224;
  const NR = 60;
  let billowVerts = 0;
  for (let i = 0; i < billows.length; i++) billowVerts += spheres[detail[i]].pos.length / 3;
  const totalVerts = billowVerts + (NR + 1) * NA;
  const pos = new Float32Array(totalVerts * 3);
  const nor = new Float32Array(totalVerts * 3);
  const col = new Float32Array(totalVerts * 4);
  const col1 = new Float32Array(totalVerts * 4);
  const idx: number[] = [];
  let vWrite = 0;

  const bMaxR = new Float32Array(billows.length);
  const bMaxR2 = new Float32Array(billows.length);
  const bInvSy = new Float32Array(billows.length);
  const bSag = new Float32Array(billows.length);
  for (let i = 0; i < billows.length; i++) {
    const o = billows[i];
    const mr = o.r * 1.45;
    bMaxR[i] = mr;
    bMaxR2[i] = mr * mr;
    bInvSy[i] = 1 / o.sy;
    bSag[i] = o.r * (1 - spheres[detail[i]].sag - 0.01);
  }
  const brM = CLOUD_SEA.breathe;

  for (let i = 0; i < billows.length; i++) {
    const b = billows[i];
    const s = spheres[detail[i]];
    const heapTop = heaps[b.heap].top;
    const nv = s.pos.length / 3;
    const base = vWrite;
    const inside = new Uint8Array(nv);
    const dm = b.dome;
    const cyw = Math.cos(dm.yaw);
    const syw = Math.sin(dm.yaw);
    const invRx2 = 1 / (dm.rx * dm.rx);
    const invH2 = 1 / (dm.h * dm.h);
    const invRz2 = 1 / (dm.rz * dm.rz);
    const heightSpan = Math.max(heapTop - F, 1);
    const squash = (1 - b.sy) * 0.45;
    const bSy = b.r * b.sy;
    const floorCutoff = F - 0.1 - brM * b.r;
    const nList = nbr[i];
    const nLen = nList.length;

    for (let v = 0; v < nv; v++) {
      const ux = s.pos[v * 3];
      const uy = s.pos[v * 3 + 1];
      const uz = s.pos[v * 3 + 2];
      const x = b.x + ux * b.r;
      const y = b.y + uy * bSy;
      const z = b.z + uz * b.r;
      let occ = 0;
      let buried = y < floorCutoff;
      for (let ni = 0; ni < nLen; ni++) {
        const j = nList[ni];
        const o = billows[j];
        const ndx = x - o.x;
        const ndy = (y - o.y) * bInvSy[j];
        const ndz = z - o.z;
        const d2 = ndx * ndx + ndy * ndy + ndz * ndz;
        const mr2 = bMaxR2[j];
        if (d2 < mr2) {
          const d = Math.sqrt(d2);
          const t = Math.min(1, Math.max(0, (bMaxR[j] - d) / (o.r * 0.45)));
          occ += t * t * (3 - 2 * t);
          if (d < bSag[j] - brM * (o.r + b.r)) buried = true;
        }
      }
      inside[v] = buried ? 1 : 0;
      const v3 = vWrite * 3;
      const v4 = vWrite * 4;
      pos[v3] = x;
      pos[v3 + 1] = y;
      pos[v3 + 2] = z;
      const dx = x - dm.x;
      const dz = z - dm.z;
      const lx = dx * cyw + dz * syw;
      const lz = -dx * syw + dz * cyw;
      const ly = y - dm.y0;
      const nlx = lx * invRx2;
      const nly = ly * invH2;
      const nlz = lz * invRz2;
      let mx = nlx * cyw - nlz * syw;
      let my = nly;
      let mz = nlx * syw + nlz * cyw;
      const ml = Math.sqrt(mx * mx + my * my + mz * mz);
      if (ml > 1e-6) {
        const invMl = 1 / ml;
        mx *= invMl;
        my *= invMl;
        mz *= invMl;
      } else {
        mx = ux;
        my = uy;
        mz = uz;
      }
      nor[v3] = mx;
      nor[v3 + 1] = my;
      nor[v3 + 2] = mz;
      col[v4] = Math.min(1, Math.max(0, (y - F) / heightSpan));
      col[v4 + 1] = Math.min(1, occ * 0.7);
      col[v4 + 2] = b.jit;
      col[v4 + 3] = squash;
      col1[v4] = b.x;
      col1[v4 + 1] = b.y;
      col1[v4 + 2] = b.z;
      col1[v4 + 3] = b.r;
      vWrite++;
    }
    for (let f = 0; f < s.idx.length; f += 3) {
      const a = s.idx[f];
      const c = s.idx[f + 1];
      const d = s.idx[f + 2];
      if (inside[a] && inside[c] && inside[d]) continue;
      idx.push(base + a, base + c, base + d);
    }
  }

  const heapIdx = idx.length;
  const C = CLOUD_SEA.center;
  const floorBase = vWrite;
  const rings: number[] = [];
  for (let k = 0; k <= NR; k++) rings.push(CLOUD_SEA.radius * Math.pow(k / NR, 1.3));
  const sunLen = Math.hypot(sunDir[0], sunDir[2]);
  const sunAz = [sunDir[0] / sunLen, sunDir[2] / sunLen];
  const elong = 1 / Math.max(sunDir[1], 0.2);
  const CELL = 16;
  const grid = new Map<number, number[]>();
  const key = (cx: number, cz: number): number => (cx + 512) * 1024 + (cz + 512);
  const insert = (x0: number, z0: number, x1: number, z1: number, i: number): void => {
    for (let cx = Math.floor(x0 / CELL); cx <= Math.floor(x1 / CELL); cx++)
      for (let cz = Math.floor(z0 / CELL); cz <= Math.floor(z1 / CELL); cz++) {
        const k = key(cx, cz);
        let list = grid.get(k);
        if (!list) grid.set(k, (list = []));
        if (list[list.length - 1] !== i) list.push(i);
      }
  };
  const shadowAt: { sx: number; sz: number }[] = [];
  for (let i = 0; i < billows.length; i++) {
    const b = billows[i];
    const t = Math.max(0, b.y - F) / Math.max(sunDir[1], 0.2);
    const sx = b.x - sunDir[0] * t;
    const sz = b.z - sunDir[2] * t;
    shadowAt.push({ sx, sz });
    const reach = b.r + 3 + 0.35 * b.r;
    insert(b.x - reach, b.z - reach, b.x + reach, b.z + reach, i);
    if (b.y + b.r * b.sy > F + 0.5) {
      const sr = b.r * elong * 1.15;
      insert(sx - sr, sz - sr, sx + sr, sz + sr, i);
    }
  }
  const floorKeep: boolean[] = [];
  for (let k = 0; k <= NR; k++) {
    for (let a = 0; a < NA; a++) {
      const ang = (a / NA) * Math.PI * 2;
      const x = C.x + Math.cos(ang) * rings[k];
      const z = C.z + Math.sin(ang) * rings[k];
      let shadow = 0;
      let contact = 0;
      const list = grid.get(key(Math.floor(x / CELL), Math.floor(z / CELL)));
      if (list) {
        for (const i of list) {
          const b = billows[i];
          const dy = b.y - F;
          const ry = b.r * b.sy;
          if (Math.abs(dy) < ry) {
            const rs = b.r * Math.sqrt(1 - (dy / ry) * (dy / ry));
            const dx = x - b.x;
            const dz = z - b.z;
            contact = Math.max(contact, 1 - smooth(rs * 0.85, rs + 3 + 0.35 * b.r, Math.sqrt(dx * dx + dz * dz)));
          }
          if (b.y + b.r * b.sy > F + 0.5) {
            const ox = x - shadowAt[i].sx;
            const oz = z - shadowAt[i].sz;
            const along = (ox * -sunAz[0] + oz * -sunAz[1]) / elong;
            const across = -ox * sunAz[1] + oz * sunAz[0];
            shadow = Math.max(shadow, 1 - smooth(b.r * 0.5, b.r * 1.35, Math.sqrt(along * along + across * across)));
          }
        }
      }
      if (Math.abs(x) < MEADOW_HALF + 8 && Math.abs(z) < MEADOW_HALF + 8) {
        let dMin = Infinity;
        if (islandAbove(x, z, 0)) dMin = 0;
        else {
          for (let s = 1; s <= 4 && dMin === Infinity; s++) {
            const rr = s * 2.2;
            for (let q = 0; q < 8; q++) {
              const qa = (q / 8) * Math.PI * 2;
              if (islandAbove(x + Math.cos(qa) * rr, z + Math.sin(qa) * rr, 0.5)) {
                dMin = rr;
                break;
              }
            }
          }
        }
        if (dMin < Infinity) contact = Math.max(contact, 1 - smooth(0, 9, dMin));
      }
      {
        const g = footGap(x, z);
        if (!Number.isNaN(g) && g < 10) contact = Math.max(contact, 1 - smooth(0, 10, Math.max(g, 0)));
        const sg = -spurDepth(x, z);
        if (sg < 8) contact = Math.max(contact, 1 - smooth(0, 8, Math.max(sg, 0)));
      }
      floorKeep.push(!islandAbove(x, z, 1.5));
      const v3 = vWrite * 3;
      const v4 = vWrite * 4;
      pos[v3] = x;
      pos[v3 + 1] = F;
      pos[v3 + 2] = z;
      nor[v3] = 0;
      nor[v3 + 1] = 1;
      nor[v3 + 2] = 0;
      col[v4] = 0;
      col[v4 + 1] = 0;
      col[v4 + 2] = 0;
      col[v4 + 3] = 1;
      col1[v4] = shadow;
      col1[v4 + 1] = contact;
      col1[v4 + 2] = 0;
      col1[v4 + 3] = 0;
      vWrite++;
    }
  }
  for (let k = 0; k < NR; k++) {
    for (let a = 0; a < NA; a++) {
      const a1 = (a + 1) % NA;
      const v00 = floorBase + k * NA + a;
      const v01 = floorBase + k * NA + a1;
      const v10 = floorBase + (k + 1) * NA + a;
      const v11 = floorBase + (k + 1) * NA + a1;
      const l = (v: number): boolean => floorKeep[v - floorBase];
      if (!l(v00) && !l(v01) && !l(v10) && !l(v11)) continue;
      if (k === 0) {
        idx.push(v00, v11, v10);
        continue;
      }
      idx.push(v00, v11, v10, v00, v01, v11);
    }
  }

  const indices = new Uint32Array(idx);
  const stats: Record<string, number> = {
    tris: indices.length / 3,
    floorTris: (indices.length - heapIdx) / 3,
    billows: billows.length,
    heaps: heaps.length,
  };
  for (let d = 0; d < 3; d++) stats[`detail${d + 1}`] = detail.filter((x) => x === d).length;
  return { pos, nor, col, col1, idx: indices, stats };
}
