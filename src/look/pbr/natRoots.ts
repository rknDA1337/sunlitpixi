import type { Geometry3D } from '@pixi/3d';
import { SLICE } from './sliceFlag';

/**
 * natRoots (wave 8, nature-8, Neon j3 round 3): tuck and soften the hanging roots under the floating shards
 * (islandRocks.glb; tools/blender/meadow/islandHull.py build_shard: 3-6 four-sided tapered tubes per shard, up to
 * 4.5 m long, coloured earth x 0.42 .. earth/ochre x 0.7). On the PBR stone they read as dark spiky slivers, and
 * the ink hull makes them darker still (lip_fall right, pier).
 *
 * A CPU edit of the geometry at load time, NOT a shader bit: the ink outline pass draws the mesh with its own shader
 * (inkOutlinePass.ts), so only a vertex edit moves the outline with the root. Each root (a connected set of vertices
 * on the root colour ramp) shrinks along its own axis toward the point where it leaves the rock: length x `k`, at
 * most `cap` m. The tube width and the wiggle stay, so the roots read as short stubby roots, not as spikes. Their
 * vertex colour gains `gain` (the stone band contrast keys on the vertex value; the dark ramp read near black).
 * Runs once, before the mesh is drawn, after the material has read its vertex-colour pivots (the rest of the rocks
 * keep the same band). 0 draws, 0 shader cost. `?natRoots=0` = the shipped roots. Sweep: `natRootsK`, `natRootsCap`,
 * `natRootsGain`.
 */
const Q = typeof location !== 'undefined' ? new URLSearchParams(location.search) : null;
export const NAT_ROOTS_ON = SLICE.on && Q?.get('natRoots') !== '0';

export interface NatRootsLook {
  /** length scale (along the root axis) */
  k: number;
  /** longest root after the scale, m */
  cap: number;
  /** vertex colour gain */
  gain: number;
}
// c3 (09:3x): A = k 0.55 / cap 1.1 / gain 1.6 left a short dark tuft at lip_fall; B (this) tucks it
export const NAT_ROOTS: NatRootsLook = { k: 0.4, cap: 0.75, gain: 1.9 };

function num(name: string, d: number): number {
  const v = Q?.get(name);
  const n = v == null ? NaN : Number(v);
  return Number.isFinite(n) ? n : d;
}

function srgbLin(hex: number): [number, number, number] {
  const f = (v: number): number => (v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4));
  return [f(((hex >> 16) & 255) / 255), f(((hex >> 8) & 255) / 255), f((hex & 255) / 255)];
}

interface Attr {
  buffer?: { data?: unknown; update?: () => void };
  format?: string;
}

/** Tuck the shard roots of the island rocks geometry in place. Returns the number of roots changed. */
export function natRootsApply(geo: Geometry3D): number {
  if (!NAT_ROOTS_ON) return 0;
  const L: NatRootsLook = {
    k: num('natRootsK', NAT_ROOTS.k),
    cap: num('natRootsCap', NAT_ROOTS.cap),
    gain: num('natRootsGain', NAT_ROOTS.gain),
  };
  const g = geo as unknown as { attributes?: Record<string, Attr>; indexBuffer?: { data?: unknown } };
  const pa = g.attributes?.aPosition;
  const ca = g.attributes?.aColor;
  const pos = pa?.buffer?.data;
  const col = ca?.buffer?.data;
  const idx = g.indexBuffer?.data;
  if (!(pos instanceof Float32Array) || !ArrayBuffer.isView(col) || !ArrayBuffer.isView(idx)) return 0;
  if ((pa?.format ?? 'float32x3') !== 'float32x3') return 0;
  const C = col as unknown as Uint16Array | Uint8Array | Float32Array;
  const I = idx as unknown as Uint16Array | Uint32Array;
  const nV = pos.length / 3;
  const cc = Math.round(C.length / nV);
  if (cc < 3) return 0;
  const norm = C instanceof Uint8Array ? 255 : C instanceof Uint16Array ? 65535 : 1;

  // the build script's root ramp (linear): top earth x 0.42 .. tip lerp(earth, ochre, 0.3) x 0.7
  const earth = srgbLin(0x9b7650);
  const ochre = srgbLin(0xc9a46e);
  const top = earth.map((e) => e * 0.42);
  const tip = earth.map((e, i) => (e + (ochre[i] - e) * 0.3) * 0.7);
  const d = [tip[0] - top[0], tip[1] - top[1], tip[2] - top[2]];
  const dd = d[0] * d[0] + d[1] * d[1] + d[2] * d[2];
  const isRoot = new Uint8Array(nV);
  for (let v = 0; v < nV; v++) {
    const r = C[v * cc] / norm - top[0];
    const gg = C[v * cc + 1] / norm - top[1];
    const b = C[v * cc + 2] / norm - top[2];
    const t = Math.min(1, Math.max(0, (r * d[0] + gg * d[1] + b * d[2]) / dd));
    const er = r - t * d[0];
    const eg = gg - t * d[1];
    const eb = b - t * d[2];
    if (er * er + eg * eg + eb * eb < 0.004 * 0.004) isRoot[v] = 1;
  }

  // roots = connected sets (shared triangles, and split vertices at the same position)
  const par = new Int32Array(nV).map((_, i) => i);
  const find = (i: number): number => {
    while (par[i] !== i) {
      par[i] = par[par[i]];
      i = par[i];
    }
    return i;
  };
  const join = (a: number, b: number): void => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) par[ra] = rb;
  };
  for (let t = 0; t + 2 < I.length; t += 3) {
    const a = I[t];
    const b = I[t + 1];
    const c = I[t + 2];
    if (isRoot[a] && isRoot[b] && isRoot[c]) {
      join(a, b);
      join(b, c);
    }
  }
  const at = new Map<string, number>();
  for (let v = 0; v < nV; v++) {
    if (!isRoot[v]) continue;
    const key = `${Math.round(pos[v * 3] * 1e4)},${Math.round(pos[v * 3 + 1] * 1e4)},${Math.round(pos[v * 3 + 2] * 1e4)}`;
    const o = at.get(key);
    if (o === undefined) at.set(key, v);
    else join(v, o);
  }
  const groups = new Map<number, number[]>();
  for (let v = 0; v < nV; v++) {
    if (!isRoot[v]) continue;
    const r = find(v);
    const list = groups.get(r);
    if (list) list.push(v);
    else groups.set(r, [v]);
  }

  let roots = 0;
  for (const vs of groups.values()) {
    if (vs.length < 8) continue;
    // the tip: the lowest vertex; the base: the ring farthest from the tip
    let tv = vs[0];
    for (const v of vs) if (pos[v * 3 + 1] < pos[tv * 3 + 1]) tv = v;
    const tx = pos[tv * 3];
    const ty = pos[tv * 3 + 1];
    const tz = pos[tv * 3 + 2];
    const dist = vs.map((v) => Math.hypot(pos[v * 3] - tx, pos[v * 3 + 1] - ty, pos[v * 3 + 2] - tz));
    const far = Math.max(...dist);
    let bx = 0;
    let by = 0;
    let bz = 0;
    let n = 0;
    vs.forEach((v, i) => {
      if (dist[i] < far - 0.03) return;
      bx += pos[v * 3];
      by += pos[v * 3 + 1];
      bz += pos[v * 3 + 2];
      n++;
    });
    bx /= n;
    by /= n;
    bz /= n;
    let ax = tx - bx;
    let ay = ty - by;
    let az = tz - bz;
    const len = Math.hypot(ax, ay, az);
    if (len < 0.05) continue;
    ax /= len;
    ay /= len;
    az /= len;
    const s = Math.min(L.k, L.cap / len);
    for (const v of vs) {
      const px = pos[v * 3] - bx;
      const py = pos[v * 3 + 1] - by;
      const pz = pos[v * 3 + 2] - bz;
      const along = px * ax + py * ay + pz * az;
      if (along <= 0) continue;
      const pull = along * (1 - s);
      pos[v * 3] -= ax * pull;
      pos[v * 3 + 1] -= ay * pull;
      pos[v * 3 + 2] -= az * pull;
    }
    for (const v of vs) {
      for (let c = 0; c < 3; c++) C[v * cc + c] = Math.min(norm, C[v * cc + c] * L.gain);
    }
    roots++;
  }
  pa?.buffer?.update?.();
  ca?.buffer?.update?.();
  const gl = globalThis as unknown as Record<string, unknown>;
  gl.__natRoots = { roots, ...L };
  return roots;
}
