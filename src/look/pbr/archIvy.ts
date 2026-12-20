import { Geometry3D, getAttributeData } from '@pixi/3d';
import type { ShaderBit } from '@pixi/3d';
import type { ToonMaterial } from '@pixi/3d/extras';
import { makeToon } from '../materials';
import { LIGHTS, SUN_DIR, lin } from '../palette';
import { SLICE } from './sliceFlag';
import { NAT_CANOPY, NAT_CANOPY_ON } from './natCanopy';

/**
 * Ruin and overlook ivy using the canopy look math (owner: arch-8, wave 8 r5). Read-only against nature-8's canopy
 * parameters (`NAT_CANOPY`), active only under `?slice=1` and `NAT_CANOPY_ON`.
 *
 * natCanopy.ts's bits need forestLeafBit (input.tlLeaf, material.tlSun) and the leaf-card atlas UVs; the ivy GLB meshes
 * have neither (COLOR_0 / NORMAL / POSITION), but every ivy leaf is real geometry (tools/blender/landmarks/lkit.py
 * Ivy.leaf: a 10-lobe ring + a raised centre per side, front and back 5 mm apart). So this file mirrors the canopy
 * math on the leaves and reads only nature-8's look values (NAT_CANOPY[season]: micro, trans, transPow, leafVar,
 * peak, hue, hueMix), and edits none of nature-8's files:
 *  - load time (ivyLeafGeometry): each leaf side (an 11-vertex fan) gets leaf coordinates in aColor1 (s across, t from
 *    the petiole to the tip, in leaf lengths), a hash per leaf, and its sun visibility: one ray from the leaf toward the
 *    sun against the landmark's stone (a CPU shadow grid), so a leaf on the far side of a wall never glows. Stems and
 *    moss: aColor1.w = -1 (untouched).
 *  - micro-normal (archIvyMatBit, material slot, before celToonBit): the canopy's tangent frame from screen
 *    derivatives on the leaf coordinates; a procedural ivy leaf instead of the card atlas: five palmate vein grooves
 *    (midrib + two pairs to the lobes, antialiased: thinner than a pixel -> fades), a dome and a per-leaf tilt; pale
 *    veins in the albedo. Faded with distance. celToonBit then breaks the bands leaf by leaf, as on the canopy.
 *  - translucency (archIvyPostBit, after celToonBit): natCanopyTrans's term (albedo x sun x strength x
 *    pow(dot(-V, L), power), hue mix, peak limit) on the side that faces away from the sun, x the per-leaf thickness
 *    (~40 % thick leaves stay dark, as leafVar), x the sun ray, veins darker in the transmitted light. Real leaves are
 *    thin everywhere, so the canopy's thin-shell term (a crown volume) is not used.
 * Family 'foliage' through makeToon, as before: the GI probe family, the slice olive / green ramp and the GI screen key
 * (green) stay; no ink crown tag (the ivy never had one: inkFoliageTagBit needs natureForestLeaf). Same meshes:
 * 0 extra draws. Dev: globalThis.__archIvy({ ... }) changes every ivy material live and returns the look.
 */

type Season = 'summer' | 'autumn';

export interface IvyLook {
  /** micro-normal strength (x NAT_CANOPY.micro), fade start / end (m) */
  micro: number;
  fade: readonly [number, number];
  /** vein groove depth, dome tilt, per-leaf random tilt */
  vein: number;
  dome: number;
  tilt: number;
  /** pale veins in the albedo (fraction) */
  veinLift: number;
  /** translucency strength (x NAT_CANOPY.trans), per-leaf thickness mix (x leafVar), vein darkening in the light */
  trans: number;
  thick: number;
  veinDark: number;
}

export const IVY_LOOK: IvyLook = {
  micro: 1.0,
  fade: [9, 28],
  vein: 0.5,
  dome: 0.35,
  tilt: 0.3,
  veinLift: 0.16,
  trans: 0.85,
  thick: 1.0,
  veinDark: 0.55,
};

export const ARCH_IVY_ON = SLICE.on && NAT_CANOPY_ON;

const archIvyMatBit: ShaderBit = {
  name: 'archIvyMicro',
  attributes: { aColor1: 'float32x4' },
  interStage: { ivLeaf: 'vec4<f32>' },
  bindings: { material: { ivMicro: 'vec4<f32>', ivMicro2: 'vec4<f32>' } },
  gpu: {
    vertex: { end: /* wgsl */ `output.ivLeaf = input.aColor1;` },
    fragment: {
      material: /* wgsl */ `
  var ivVein = 0.0;
  {
    let ivQ = input.ivLeaf;
    let ivOn = step(0.0, ivQ.w);
    // tangent frame from screen derivatives on the leaf coordinates (as natCanopyMicro); derivatives stay outside
    // any branch (uniform control flow)
    let ivPx = dpdx(input.vPosition.xyz);
    let ivPy = dpdy(input.vPosition.xyz);
    let ivUx = dpdx(ivQ.xy);
    let ivUy = dpdy(ivQ.xy);
    let ivDet = ivUx.x * ivUy.y - ivUx.y * ivUy.x;
    let ivDetOk = abs(ivDet) > 1e-14;
    let ivInv = select(0.0, 1.0, ivDetOk) / select(1.0, ivDet, ivDetOk);
    let ivTs = (ivPx * ivUy.y - ivPy * ivUx.y) * ivInv;
    let ivTt = (ivPy * ivUx.x - ivPx * ivUy.x) * ivInv;
    let ivTsl = length(ivTs);
    let ivTtl = length(ivTt);
    let ivOk = step(1e-6, ivTsl) * step(1e-6, ivTtl);
    // leaf space: petiole at (0, 0), tip at (0, 1); palmate veins at 0 (midrib), +-0.46 (upper lobes, end r 0.67),
    // +-1.17 (lower lobes, end r 0.51) rad from the midrib
    let ivS = ivQ.x;
    let ivT = ivQ.y;
    let ivR = length(ivQ.xy);
    let ivA = atan2(ivS, max(ivT, 0.0) + 0.02);
    let ivFw = length(vec2<f32>(dpdx(ivA), dpdy(ivA))) * ivR;
    let ivAa = abs(ivA);
    let ivD1 = ivAa - 0.46;
    let ivD2 = ivAa - 1.17;
    var ivDv = ivAa;
    var ivRe = 1.0;
    let ivUse1 = abs(ivD1) < abs(ivDv);
    ivDv = select(ivDv, ivD1, ivUse1);
    ivRe = select(ivRe, 0.67, ivUse1);
    let ivUse2 = abs(ivD2) < abs(ivDv);
    ivDv = select(ivDv, ivD2, ivUse2);
    ivRe = select(ivRe, 0.51, ivUse2);
    // signed arc distance to the nearest vein (leaf lengths); the groove narrows toward the margin
    let ivX = sign(ivA) * ivDv * ivR;
    let ivW = mix(0.03, 0.016, clamp(ivR, 0.0, 1.0));
    let ivWe = max(ivW, ivFw * 1.2);
    let ivU = ivX / ivWe;
    let ivG = exp(-ivU * ivU);
    let ivLen = (1.0 - smoothstep(0.82, 1.0, ivR / ivRe)) * (ivW / ivWe);
    ivVein = ivG * ivLen * ivOn;
    // groove: the normal tilts toward the vein line, across it; dome: away from the leaf middle; a tilt per leaf
    let ivPerp = vec2<f32>(cos(ivA), -sin(ivA));
    var ivOff = -ivPerp * (ivU * ivG * 2.33 * ivLen * material.ivMicro2.x);
    ivOff += vec2<f32>(ivS, (ivT - 0.45) * 0.6) * material.ivMicro2.y;
    let ivH = fract(ivQ.z);
    ivOff += (vec2<f32>(fract(ivH * 7.13), fract(ivH * 3.71)) - 0.5) * material.ivMicro2.z;
    let ivD = distance(camera.uCameraPosition.xyz, input.vPosition.xyz);
    let ivFade = 1.0 - smoothstep(material.ivMicro.y, material.ivMicro.z, ivD);
    let ivK = material.ivMicro.x * ivFade * ivOn * ivOk;
    let ivN = ivTs / max(ivTsl, 1e-6) * ivOff.x + ivTt / max(ivTtl, 1e-6) * ivOff.y;
    normal = normalize(normal + ivN * ivK);
    albedo *= 1.0 + ivVein * material.ivMicro.w * ivFade;
  }
`,
    },
  },
};

const archIvyPostBit: ShaderBit = {
  name: 'archIvyTrans',
  bindings: { material: { ivSun: 'vec4<f32>', ivTr: 'vec4<f32>', ivTr2: 'vec4<f32>', ivTr3: 'vec4<f32>' } },
  gpu: {
    fragment: {
      lobePostLighting: /* wgsl */ `
  {
    let ivQ2 = input.ivLeaf;
    let ivV = normalize(camera.uCameraPosition.xyz - input.vPosition.xyz);
    let ivL = material.ivSun.xyz;
    let ivInto = pow(max(dot(-ivV, ivL), 0.0), max(material.ivTr2.x, 0.5));
    // the visible side faces away from the sun: the light comes through the blade
    let ivAway = smoothstep(0.0, 0.3, -dot(normal, ivL));
    // per leaf: thick leaves stay dark (natCanopy's leafVar); veins are thicker -> darker lines in the light
    let ivTh = mix(1.0, smoothstep(0.3, 0.5, fract(ivQ2.z * 13.7)), material.ivTr2.y);
    let ivVk = 1.0 - ivVein * material.ivTr2.z;
    let ivSunVis = clamp(ivQ2.w, 0.0, 1.0);
    let ivAlb = mix(albedo, material.ivTr3.rgb * dot(albedo, vec3<f32>(0.2126, 0.7152, 0.0722)), material.ivTr3.w);
    var ivAdd = ivAlb * material.ivTr.rgb * (material.ivTr.w * ivInto * ivAway * ivTh * ivVk * ivSunVis);
    let ivPk0 = max(finalColor.r, max(finalColor.g, finalColor.b));
    let ivPkA = max(ivAdd.r, max(ivAdd.g, ivAdd.b));
    let ivRoom = max(material.ivTr2.w - ivPk0, 0.0);
    ivAdd *= min(1.0, ivRoom / max(ivPkA, 1e-5));
    finalColor += ivAdd;
  }
`,
    },
  },
};

function hash3(x: number, y: number, z: number): number {
  let h = Math.imul(x | 0, 73856093) ^ Math.imul(y | 0, 19349663) ^ Math.imul(z | 0, 83492791);
  h = Math.imul(h ^ (h >>> 13), 0x5bd1e995);
  h ^= h >>> 15;
  return (h >>> 0) / 4294967296;
}

/**
 * Sun visibility per point (1 lit, 0 the stone blocks the ray toward the sun): a CPU shadow grid in the plane across
 * the sun (cells ~0.1 m over the points' extent), triangles binned by their projected box, Moller-Trumbore per ray.
 */
function sunVisibility(org: number[], occluders: Geometry3D[], L: readonly number[]): Float32Array {
  const m = org.length / 3;
  const out = new Float32Array(m).fill(1);
  if (m === 0 || occluders.length === 0) return out;
  const ax = Math.abs(L[1]) < 0.9 ? [0, 1, 0] : [1, 0, 0];
  let e1 = [L[1] * ax[2] - L[2] * ax[1], L[2] * ax[0] - L[0] * ax[2], L[0] * ax[1] - L[1] * ax[0]];
  const l1 = Math.hypot(e1[0], e1[1], e1[2]);
  e1 = [e1[0] / l1, e1[1] / l1, e1[2] / l1];
  const e2 = [L[1] * e1[2] - L[2] * e1[1], L[2] * e1[0] - L[0] * e1[2], L[0] * e1[1] - L[1] * e1[0]];
  let u0 = Infinity, u1 = -Infinity, v0 = Infinity, v1 = -Infinity;
  for (let i = 0; i < m; i++) {
    const u = org[i * 3] * e1[0] + org[i * 3 + 1] * e1[1] + org[i * 3 + 2] * e1[2];
    const v = org[i * 3] * e2[0] + org[i * 3 + 1] * e2[1] + org[i * 3 + 2] * e2[2];
    u0 = Math.min(u0, u); u1 = Math.max(u1, u); v0 = Math.min(v0, v); v1 = Math.max(v1, v);
  }
  u0 -= 0.05; v0 -= 0.05; u1 += 0.05; v1 += 0.05;
  const cs = Math.max(0.1, Math.max(u1 - u0, v1 - v0) / 160);
  const nu = Math.ceil((u1 - u0) / cs) + 1;
  const nv = Math.ceil((v1 - v0) / cs) + 1;
  const cells: number[][] = new Array(nu * nv);
  const tri: number[] = [];
  for (const g of occluders) {
    const P = getAttributeData(g, 'aPosition', 3);
    const I = g.indices as ArrayLike<number> | undefined;
    const nt = I ? I.length / 3 : P.length / 9;
    for (let t = 0; t < nt; t++) {
      const a = I ? I[t * 3] : t * 3, b = I ? I[t * 3 + 1] : t * 3 + 1, c = I ? I[t * 3 + 2] : t * 3 + 2;
      let tu0 = Infinity, tu1 = -Infinity, tv0 = Infinity, tv1 = -Infinity;
      for (const k of [a, b, c]) {
        const u = P[k * 3] * e1[0] + P[k * 3 + 1] * e1[1] + P[k * 3 + 2] * e1[2];
        const v = P[k * 3] * e2[0] + P[k * 3 + 1] * e2[1] + P[k * 3 + 2] * e2[2];
        tu0 = Math.min(tu0, u); tu1 = Math.max(tu1, u); tv0 = Math.min(tv0, v); tv1 = Math.max(tv1, v);
      }
      if (tu1 < u0 || tu0 > u1 || tv1 < v0 || tv0 > v1) continue;
      const id = tri.length / 9;
      for (const k of [a, b, c]) tri.push(P[k * 3], P[k * 3 + 1], P[k * 3 + 2]);
      const iu0 = Math.max(0, Math.floor((tu0 - u0) / cs)), iu1 = Math.min(nu - 1, Math.floor((tu1 - u0) / cs));
      const iv0 = Math.max(0, Math.floor((tv0 - v0) / cs)), iv1 = Math.min(nv - 1, Math.floor((tv1 - v0) / cs));
      for (let iu = iu0; iu <= iu1; iu++) for (let iv = iv0; iv <= iv1; iv++) (cells[iu * nv + iv] ??= []).push(id);
    }
  }
  for (let i = 0; i < m; i++) {
    const ox = org[i * 3] + L[0] * 0.03, oy = org[i * 3 + 1] + L[1] * 0.03, oz = org[i * 3 + 2] + L[2] * 0.03;
    const iu = Math.floor((ox * e1[0] + oy * e1[1] + oz * e1[2] - u0) / cs);
    const iv = Math.floor((ox * e2[0] + oy * e2[1] + oz * e2[2] - v0) / cs);
    const list = iu >= 0 && iu < nu && iv >= 0 && iv < nv ? cells[iu * nv + iv] : undefined;
    if (!list) continue;
    for (const id of list) {
      const k = id * 9;
      const ex = tri[k + 3] - tri[k], ey = tri[k + 4] - tri[k + 1], ez = tri[k + 5] - tri[k + 2];
      const fx = tri[k + 6] - tri[k], fy = tri[k + 7] - tri[k + 1], fz = tri[k + 8] - tri[k + 2];
      const px = L[1] * fz - L[2] * fy, py = L[2] * fx - L[0] * fz, pz = L[0] * fy - L[1] * fx;
      const det = ex * px + ey * py + ez * pz;
      if (Math.abs(det) < 1e-9) continue;
      const inv = 1 / det;
      const tx = ox - tri[k], ty = oy - tri[k + 1], tz = oz - tri[k + 2];
      const u = (tx * px + ty * py + tz * pz) * inv;
      if (u < 0 || u > 1) continue;
      const qx = ty * ez - tz * ey, qy = tz * ex - tx * ez, qz = tx * ey - ty * ex;
      const v = (L[0] * qx + L[1] * qy + L[2] * qz) * inv;
      if (v < 0 || u + v > 1) continue;
      if ((fx * qx + fy * qy + fz * qz) * inv > 1e-4) {
        out[i] = 0;
        break;
      }
    }
  }
  return out;
}

/**
 * The ivy geometry with leaf coordinates in aColor1 (see the header). `occluders` share the ivy's local frame; `yaw`
 * is the frame's turn about +Y in the world (the landmark root's rotation.y), for the sun direction.
 */
export function ivyLeafGeometry(
  geo: Geometry3D,
  occluders: Geometry3D[],
  yaw: number,
): { geometry: Geometry3D; leaves: number; shaded: number } | null {
  const pos = getAttributeData(geo, 'aPosition', 3);
  const nrm = getAttributeData(geo, 'aNormal', 3);
  const col = getAttributeData(geo, 'aColor', 4);
  const idx = geo.indices as ArrayLike<number> | undefined;
  if (!idx || nrm.length !== pos.length || col.length / 4 !== pos.length / 3) return null;
  const n = pos.length / 3;
  const par = new Int32Array(n);
  for (let i = 0; i < n; i++) par[i] = i;
  const find = (i: number): number => {
    while (par[i] !== i) {
      par[i] = par[par[i]];
      i = par[i];
    }
    return i;
  };
  const val = new Int32Array(n);
  for (let t = 0; t < idx.length; t += 3) {
    const a = find(idx[t]);
    par[find(idx[t + 1])] = a;
    par[find(idx[t + 2])] = a;
    val[idx[t]]++;
    val[idx[t + 1]]++;
    val[idx[t + 2]]++;
  }
  const groups = new Map<number, number[]>();
  for (let i = 0; i < n; i++) {
    const r = find(i);
    const g = groups.get(r);
    if (g) g.push(i);
    else groups.set(r, [i]);
  }
  const c1 = new Float32Array(n * 4);
  for (let i = 0; i < n; i++) c1[i * 4 + 3] = -1;
  const org: number[] = [];
  const members: number[][] = [];
  for (const g of groups.values()) {
    if (g.length !== 11) continue;
    const centres = g.filter((i) => val[i] === 10);
    if (centres.length !== 1) continue;
    const ci = centres[0];
    const cx = pos[ci * 3], cy = pos[ci * 3 + 1], cz = pos[ci * 3 + 2];
    let tip = -1;
    let best = -1;
    let nx = 0, ny = 0, nz = 0;
    for (const i of g) {
      nx += nrm[i * 3]; ny += nrm[i * 3 + 1]; nz += nrm[i * 3 + 2];
      if (i === ci) continue;
      const d = (pos[i * 3] - cx) ** 2 + (pos[i * 3 + 1] - cy) ** 2 + (pos[i * 3 + 2] - cz) ** 2;
      if (d > best) {
        best = d;
        tip = i;
      }
    }
    const nl = Math.hypot(nx, ny, nz);
    if (nl < 1e-6 || tip < 0) continue;
    nx /= nl; ny /= nl; nz /= nl;
    let tx = pos[tip * 3] - cx, ty = pos[tip * 3 + 1] - cy, tz = pos[tip * 3 + 2] - cz;
    const along = Math.hypot(tx, ty, tz);
    const dn = tx * nx + ty * ny + tz * nz;
    tx -= nx * dn; ty -= ny * dn; tz -= nz * dn;
    const tl = Math.hypot(tx, ty, tz);
    if (tl < 1e-6) continue;
    tx /= tl; ty /= tl; tz /= tl;
    const sx = ny * tz - nz * ty, sy = nz * tx - nx * tz, sz = nx * ty - ny * tx;
    // lkit Ivy.leaf: the centre sits at 0.42 leaf lengths from the petiole, the tip at 1.0 (0.583 from the centre)
    const size = along / 0.583;
    const bx = cx - tx * 0.42 * size, by = cy - ty * 0.42 * size, bz = cz - tz * 0.42 * size;
    const h = hash3(Math.round(cx * 100), Math.round(cy * 100), Math.round(cz * 100));
    for (const i of g) {
      const dx = pos[i * 3] - bx, dy = pos[i * 3 + 1] - by, dz = pos[i * 3 + 2] - bz;
      c1[i * 4] = (dx * sx + dy * sy + dz * sz) / size;
      c1[i * 4 + 1] = (dx * tx + dy * ty + dz * tz) / size;
      c1[i * 4 + 2] = h;
    }
    org.push(cx, cy, cz);
    members.push(g);
  }
  const c = Math.cos(yaw), s = Math.sin(yaw);
  const S = SUN_DIR;
  const sl = Math.hypot(S[0], S[1], S[2]) || 1;
  const L = [(c * S[0] - s * S[2]) / sl, S[1] / sl, (s * S[0] + c * S[2]) / sl];
  const vis = sunVisibility(org, occluders, L);
  let shaded = 0;
  members.forEach((g, k) => {
    if (vis[k] < 0.5) shaded++;
    for (const i of g) c1[i * 4 + 3] = vis[k];
  });
  const ix = idx instanceof Uint32Array || n > 65535 ? Uint32Array.from(idx) : Uint16Array.from(idx);
  const geometry = new Geometry3D({
    positions: Float32Array.from(pos),
    normals: Float32Array.from(nrm),
    colors: Float32Array.from(col),
    colors1: c1,
    indices: ix,
  });
  return { geometry, leaves: members.length, shaded };
}

const ivyMats: ToonMaterial[] = [];
const look: IvyLook = { ...IVY_LOOK };

function writeIvy(m: ToonMaterial, L: IvyLook): void {
  const N = NAT_CANOPY[(SLICE.season === 'autumn' ? 'autumn' : 'summer') as Season];
  const sun = lin(LIGHTS.meadow.sunColor).slice(0, 3);
  const I = LIGHTS.meadow.sunIntensity;
  const luma = 0.2126 * sun[0] + 0.7152 * sun[1] + 0.0722 * sun[2];
  const autumn = SLICE.season === 'autumn';
  // as natCanopy write(): autumn = sun luminance (hue-neutral, the albedo keeps its olive-gold)
  const tr = sun.map((v, i) => (autumn ? luma : v * N.tint[i]) * I);
  const S = SUN_DIR;
  const sl = Math.hypot(S[0], S[1], S[2]) || 1;
  const h = lin(N.hue);
  const hl = 0.2126 * h[0] + 0.7152 * h[1] + 0.0722 * h[2];
  m.data.ivMicro = [N.micro * L.micro, L.fade[0], L.fade[1], L.veinLift];
  m.data.ivMicro2 = [L.vein, L.dome, L.tilt, 0];
  m.data.ivSun = [S[0] / sl, S[1] / sl, S[2] / sl, 0];
  m.data.ivTr = [tr[0], tr[1], tr[2], N.trans * L.trans];
  m.data.ivTr2 = [N.transPow, N.leafVar * L.thick, L.veinDark, N.peak];
  m.data.ivTr3 = [h[0] / hl, h[1] / hl, h[2] / hl, N.hueMix];
  m.update();
}

/**
 * The slice ivy (geometry + material) for one landmark, or null with the flag off / no leaves found (the caller keeps
 * its toon ivy). Throws on a build error (wrap in archTry).
 */
export function makeArchIvyMesh(
  geo: Geometry3D,
  occluders: Geometry3D[],
  yaw: number,
  label: string,
  collect: ToonMaterial[],
): { geometry: Geometry3D; material: ToonMaterial } | null {
  if (!ARCH_IVY_ON) return null;
  const built = ivyLeafGeometry(geo, occluders, yaw);
  if (!built || built.leaves === 0) return null;
  const material = makeToon('foliage', {
    vertexColors: true,
    collect,
    label,
    extraBits: [archIvyMatBit],
    postBits: [archIvyPostBit],
  });
  writeIvy(material, look);
  ivyMats.push(material);
  const g = globalThis as unknown as Record<string, unknown>;
  g.__archIvyStats = { ...((g.__archIvyStats as object) ?? {}), [label]: { leaves: built.leaves, shaded: built.shaded } };
  g.__archIvy = (o: Partial<IvyLook> = {}) => {
    Object.assign(look, o);
    for (const m of ivyMats) writeIvy(m, look);
    return { ...look };
  };
  return { geometry: built.geometry, material };
}
