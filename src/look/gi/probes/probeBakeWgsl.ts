import { PROBE_BAND_ROWS, PROBE_DUNGEON, PROBE_MEADOW, type ProbeBlock } from './probeGrid';
import { HMAP_DIMS, VOX_DUNGEON, VOX_MEADOW, type VoxelGrid } from './probeVoxels';
import { SKY, lin } from '../../palette';

/**
 * Probe bake compute shaders (owner: lighting, wave 5 M2). One module, five dispatch kinds (SunlitProbeBakery.ts):
 *  1. bakeTerrainSun (meadow): sun transmittance at the ground of each heightmap column (shadows of trees, mill...).
 *  2. bakeDirect (per zone): direct light at each non-empty voxel. Meadow = sun x transmittance toward the sun;
 *     dungeon = the scene's point lights (inverse square x range window) x transmittance. Stores rgb + the main light
 *     direction (a facing term for the probe rays).
 *  3. bakeProbes (per zone): 64 threads x 2 rays = 128 Fibonacci directions, rotated per probe by a hash (fixed, no
 *     RNG state, so the bake repeats bit for bit). Each ray marches the voxels (DDA; leaves = a partial medium) and
 *     the terrain heightmap and gathers the light that leaves the surfaces it meets: albedo x (direct x facing + fill)
 *     + emission. Out: L0 = (mean radiance, t0), L1 = (bounce tilt k, escape fraction), L2 = (vis tilt kv, near).
 *     Visibility per ray: meadow = transmittance out of the scene (sky), dungeon = transmittance over 3 m (openness).
 *     t0 = its mean over all rays, kv = 2 mean(T w) / t0: the cosine-weighted visibility of the hemisphere around a
 *     normal n is V(n) = t0 (1 + kv . n) (open flat ground: 1 up, 0.5 sideways, 0 down).
 *     Probes with no voxel or ground within two probe spacings are never read: they skip the rays (near = 0).
 * Bindings: 0 params, 1 voxels, 2 emission, 3 heights, 4 ground albedo, 5 direct (rw), 6 terrain sun (rw),
 * 7 the atlas (L0 / L1 / L2 row bands), 9 chunk (row offset of this probe dispatch).
 * Params: sunDir.w = sun on, sunCol.w = highest ground, fillM.w / fillD.w = top of the occupied voxels per zone.
 */

/**
 * The cloud sea below the island (meadow only): a probe ray that leaves the scene heading down meets sunlit cloud
 * tops. Radiance = albedo x (sun x max(sun height, 0.2) + sky fill) x k, faded in over the first ~15 degrees below
 * the horizon. Warm bounce on hull ledges, overhangs and the pier underside (creative round 4). k = 0 -> off.
 */
export const CLOUD_SEA = { albedo: lin(SKY.cloudLit).slice(0, 3), k: 0.7 };

export const BAKE_MAX_LIGHTS = 8;
export const BAKE_PARAMS_BYTES = 16 * 5 + 16 * BAKE_MAX_LIGHTS * 2;
/** Probe rays per probe (64 threads x 2). */
export const BAKE_RAYS = 128;

const f = (v: number): string => (Number.isInteger(v) ? `${v}.0` : `${v}`);
const v3 = (a: readonly number[]): string => `vec3<f32>(${f(a[0])}, ${f(a[1])}, ${f(a[2])})`;
const i3 = (a: readonly number[]): string => `vec3<i32>(${a[0]}, ${a[1]}, ${a[2]})`;

const gridConsts = (p: string, g: VoxelGrid): string => `
const ${p}_O: vec3<f32> = ${v3(g.origin)};
const ${p}_S: f32 = ${f(g.size)};
const ${p}_D: vec3<i32> = ${i3(g.dims)};
const ${p}_OFF: u32 = ${g.offset}u;`;

const blockConsts = (p: string, b: ProbeBlock): string => `
const ${p}_O: vec3<f32> = ${v3(b.origin)};
const ${p}_S: f32 = ${f(b.spacing)};
const ${p}_D: vec3<i32> = ${i3(b.dims)};
const ${p}_ROW0: i32 = ${b.row0};`;

export function buildBakeWgsl(zone: 0 | 1): string {
  return /* wgsl */ `
struct BakeParams {
  sunDir: vec4<f32>,
  sunCol: vec4<f32>,
  fillM: vec4<f32>,
  fillD: vec4<f32>,
  counts: vec4<u32>,
  lightPos: array<vec4<f32>, ${BAKE_MAX_LIGHTS}>,
  lightCol: array<vec4<f32>, ${BAKE_MAX_LIGHTS}>,
}
const CLOUD_SEA_ALB = ${v3(CLOUD_SEA.albedo)};
const CLOUD_SEA_K: f32 = ${f(CLOUD_SEA.k)};
@group(0) @binding(0) var<uniform> P: BakeParams;
@group(0) @binding(1) var<storage, read> vox: array<u32>;
@group(0) @binding(2) var<storage, read> emis: array<u32>;
@group(0) @binding(3) var<storage, read> hmap: array<f32>;
@group(0) @binding(4) var<storage, read> galb: array<u32>;
@group(0) @binding(5) var<storage, read_write> direct: array<vec4<u32>>;
@group(0) @binding(6) var<storage, read_write> tsun: array<f32>;
@group(0) @binding(7) var outAtlas: texture_storage_2d<rgba16float, write>;
@group(0) @binding(9) var<uniform> chunk: vec4<u32>;
const BAND = vec2<i32>(0, ${PROBE_BAND_ROWS});

const ZONE: u32 = ${zone}u;

${gridConsts('VM', VOX_MEADOW)}
${gridConsts('VD', VOX_DUNGEON)}
${blockConsts('PM', PROBE_MEADOW)}
${blockConsts('PD', PROBE_DUNGEON)}
const HX: i32 = ${HMAP_DIMS[0]};
const HZ: i32 = ${HMAP_DIMS[1]};
const LUM = vec3<f32>(0.2126, 0.7152, 0.0722);
const NO_GROUND: f32 = -1000.0;

fn gO() -> vec3<f32> { return select(VM_O, VD_O, ZONE == 1u); }
fn gS() -> f32 { return select(VM_S, VD_S, ZONE == 1u); }
fn gD() -> vec3<i32> { return select(VM_D, VD_D, ZONE == 1u); }
fn gOff() -> u32 { return select(VM_OFF, VD_OFF, ZONE == 1u); }

fn hAt(c: vec2<i32>) -> f32 {
  if (ZONE == 1u || any(c < vec2<i32>(0)) || c.x >= HX || c.y >= HZ) { return NO_GROUND; }
  return hmap[u32(c.x + HX * c.y)];
}
// bilinear ground height between column centres; next to the rim (a column without ground) the nearest column
fn hBil(x: f32, z: f32) -> f32 {
  if (ZONE == 1u) { return NO_GROUND; }
  let g = vec2<f32>((x - VM_O.x) / VM_S - 0.5, (z - VM_O.z) / VM_S - 0.5);
  let c0 = vec2<i32>(floor(g));
  let fr = g - floor(g);
  let h00 = hAt(c0);
  let h10 = hAt(c0 + vec2<i32>(1, 0));
  let h01 = hAt(c0 + vec2<i32>(0, 1));
  let h11 = hAt(c0 + vec2<i32>(1, 1));
  if (min(min(h00, h10), min(h01, h11)) < NO_GROUND + 1.0) { return hAt(vec2<i32>(round(g))); }
  return mix(mix(h00, h10, fr.x), mix(h01, h11, fr.x), fr.y);
}
fn terrN(x: f32, z: f32) -> vec3<f32> {
  let h0 = hBil(x, z);
  var a = hBil(x - 0.5, z); if (a < NO_GROUND + 1.0) { a = h0; }
  var b = hBil(x + 0.5, z); if (b < NO_GROUND + 1.0) { b = h0; }
  var c = hBil(x, z - 0.5); if (c < NO_GROUND + 1.0) { c = h0; }
  var d = hBil(x, z + 0.5); if (d < NO_GROUND + 1.0) { d = h0; }
  return normalize(vec3<f32>(a - b, 1.0, c - d));
}

fn cellIndex(c: vec3<i32>, dims: vec3<i32>) -> u32 {
  return gOff() + u32(c.x + dims.x * (c.y + dims.y * c.z));
}
fn solidAt(p: vec3<f32>) -> bool {
  let dims = gD();
  let c = vec3<i32>(floor((p - gO()) / gS()));
  if (any(c < vec3<i32>(0)) || any(c >= dims)) { return false; }
  return (vox[cellIndex(c, dims)] >> 24u) >= 255u;
}

struct Hit {
  rad: vec3<f32>,
  T: f32,
  open: f32,
}

// DDA through the zone's voxels (and the meadow heightmap). skipFirst: the start cell is the lit voxel itself.
// wantRad: gather the light leaving what the ray meets (probe rays) or only the transmittance (shadow rays).
fn trace(p0: vec3<f32>, d: vec3<f32>, maxT: f32, skipFirst: bool, wantRad: bool, openD: f32) -> Hit {
  let o = gO();
  let vs = gS();
  let dims = gD();
  var cell = vec3<i32>(floor((p0 - o) / vs));
  let pos = d >= vec3<f32>(0.0);
  let sd = select(vec3<f32>(-1.0), vec3<f32>(1.0), pos);
  let ad = max(abs(d), vec3<f32>(1e-6));
  let inv = sd / ad;
  let stp = vec3<i32>(sd);
  let tDelta = vs / ad;
  let nb = vec3<f32>(cell) + select(vec3<f32>(0.0), vec3<f32>(1.0), pos);
  var tMax = (o + nb * vs - p0) * inv;
  var t = 0.0;
  var T = 1.0;
  var rad = vec3<f32>(0.0);
  var open = 1.0;
  var first = skipFirst;
  let fill = select(P.fillM.rgb, P.fillD.rgb, ZONE == 1u);
  let yTop = select(P.fillM.w, P.fillD.w, ZONE == 1u);
  for (var it = 0; it < 640; it++) {
    if (any(cell < vec3<i32>(0)) || any(cell >= dims)) { break; }
    let tn = min(min(tMax.x, tMax.y), tMax.z);
    let te = min(tn, maxT);
    let seg = te - t;
    let pe = p0 + d * te;
    // above everything and climbing: nothing left to meet
    if (d.y > 0.0 && p0.y + d.y * t > yTop) { break; }
    if (ZONE == 0u && !first && pe.y < P.sunCol.w) {
      let h = hBil(pe.x, pe.z);
      if (pe.y < h) {
        if (wantRad) {
          let cc = clamp(vec2<i32>(floor((pe.xz - VM_O.xz) / VM_S)), vec2<i32>(0), vec2<i32>(HX - 1, HZ - 1));
          let ci = u32(cc.x + HX * cc.y);
          let ga = unpack4x8unorm(galb[ci]).rgb;
          let ndl = max(0.0, dot(terrN(pe.x, pe.z), P.sunDir.xyz));
          rad += T * ga * (P.sunCol.rgb * tsun[ci] * ndl + fill);
        }
        if (t < openD) { open = 0.0; }
        T = 0.0;
        break;
      }
    }
    if (!first) {
      let vi = cellIndex(cell, dims);
      let w = vox[vi];
      if (w != 0u) {
        let a8 = w >> 24u;
        let solid = a8 >= 255u;
        let tau = f32(a8) / 32.0;
        let a = select(1.0 - exp(-tau * seg), 1.0, solid);
        if (wantRad) {
          let alb = unpack4x8unorm(w).rgb;
          let dr = direct[vi];
          let drgb = vec3<f32>(unpack2x16float(dr.x), unpack2x16float(dr.y).x);
          let ld = unpack4x8snorm(dr.z).xyz;
          let c = dot(-d, ld);
          let fac = select(0.65 + 0.35 * c, 0.5 + 0.5 * c, solid);
          let em = unpack4x8unorm(emis[vi]).rgb * 4.0;
          rad += T * a * (alb * (drgb * fac + fill) + em);
        }
        if (t < openD) { open *= select(exp(-tau * (min(te, openD) - t)), 0.0, solid); }
        T *= 1.0 - a;
        if (T < 0.01) { T = 0.0; break; }
      }
    }
    first = false;
    t = tn;
    if (t >= maxT) { break; }
    if (tMax.x <= tMax.y && tMax.x <= tMax.z) {
      cell.x += stp.x;
      tMax.x += tDelta.x;
    } else if (tMax.y <= tMax.z) {
      cell.y += stp.y;
      tMax.y += tDelta.y;
    } else {
      cell.z += stp.z;
      tMax.z += tDelta.z;
    }
  }
  // the cloud sea (CLOUD_SEA): a meadow ray that leaves the scene heading down
  if (ZONE == 0u && wantRad && T > 0.0 && d.y < -0.05) {
    let sea = P.sunCol.rgb * (max(P.sunDir.y, 0.2) * P.sunDir.w) + fill;
    rad += T * CLOUD_SEA_ALB * sea * (CLOUD_SEA_K * smoothstep(0.05, 0.3, -d.y));
  }
  var h: Hit;
  h.rad = rad;
  h.T = T;
  h.open = open;
  return h;
}

@compute @workgroup_size(64)
fn bakeTerrainSun(@builtin(global_invocation_id) gid: vec3<u32>) {
  let i = gid.x;
  if (i >= u32(HX * HZ)) { return; }
  let h = hmap[i];
  if (h < NO_GROUND + 1.0) {
    tsun[i] = 0.0;
    return;
  }
  let c = vec2<f32>(f32(i % u32(HX)), f32(i / u32(HX)));
  let p = vec3<f32>(VM_O.x + (c.x + 0.5) * VM_S, h + 0.15, VM_O.z + (c.y + 0.5) * VM_S);
  tsun[i] = select(trace(p, P.sunDir.xyz, 90.0, false, false, 0.0).T, 0.0, P.sunDir.w < 0.5);
}

@compute @workgroup_size(64)
fn bakeDirect(@builtin(global_invocation_id) gid: vec3<u32>) {
  let dims = gD();
  let n = u32(dims.x * dims.y * dims.z);
  let i = gid.x;
  if (i >= n) { return; }
  let vi = gOff() + i;
  let w = vox[vi];
  if (w == 0u) {
    direct[vi] = vec4<u32>(0u);
    return;
  }
  let cx = i32(i % u32(dims.x));
  let cy = i32((i / u32(dims.x)) % u32(dims.y));
  let cz = i32(i / u32(dims.x * dims.y));
  let p = gO() + (vec3<f32>(f32(cx), f32(cy), f32(cz)) + 0.5) * gS();
  var rgb = vec3<f32>(0.0);
  var dsum = vec3<f32>(0.0);
  if (ZONE == 0u) {
    if (P.sunDir.w > 0.5) {
      rgb = P.sunCol.rgb * trace(p, P.sunDir.xyz, 90.0, true, false, 0.0).T;
    }
    dsum = P.sunDir.xyz;
  } else {
    for (var l = 0u; l < P.counts.x; l++) {
      let lp = P.lightPos[l];
      let v = lp.xyz - p;
      let dist = length(v);
      if (dist >= lp.w || dist < 0.001) { continue; }
      let L = v / dist;
      let x = dist / lp.w;
      let win = clamp(1.0 - x * x * x * x, 0.0, 1.0);
      let att = win * win / max(dist * dist, 0.25);
      let c = P.lightCol[l].rgb * att * trace(p, L, dist, true, false, 0.0).T;
      rgb += c;
      dsum += L * dot(c, LUM);
    }
  }
  let ld = select(normalize(dsum), vec3<f32>(0.0, 1.0, 0.0), dot(dsum, dsum) < 1e-12);
  direct[vi] = vec4<u32>(pack2x16float(rgb.rg), pack2x16float(vec2<f32>(rgb.b, 0.0)), pack4x8snorm(vec4<f32>(ld, 0.0)), 0u);
}

fn pcg(v: u32) -> u32 {
  let s = v * 747796405u + 2891336453u;
  let w = ((s >> ((s >> 28u) + 4u)) ^ s) * 277803737u;
  return (w >> 22u) ^ w;
}
fn u01(v: u32) -> f32 { return f32(pcg(v) >> 8u) / 16777216.0; }
fn rotFor(seed: u32) -> mat3x3<f32> {
  let z = u01(seed) * 2.0 - 1.0;
  let ph = u01(seed + 1u) * 6.2831853;
  let s = sqrt(max(0.0, 1.0 - z * z));
  let a = vec3<f32>(s * cos(ph), z, s * sin(ph));
  let ang = u01(seed + 2u) * 6.2831853;
  let c = cos(ang);
  let sn = sin(ang);
  let k = 1.0 - c;
  return mat3x3<f32>(
    vec3<f32>(c + a.x * a.x * k, a.y * a.x * k + a.z * sn, a.z * a.x * k - a.y * sn),
    vec3<f32>(a.x * a.y * k - a.z * sn, c + a.y * a.y * k, a.z * a.y * k + a.x * sn),
    vec3<f32>(a.x * a.z * k + a.y * sn, a.y * a.z * k - a.x * sn, c + a.z * a.z * k),
  );
}
fn fib(i: u32) -> vec3<f32> {
  let y = 1.0 - (f32(i) + 0.5) * (2.0 / ${f(BAKE_RAYS)});
  let r = sqrt(max(0.0, 1.0 - y * y));
  let ph = f32(i) * 2.39996323;
  return vec3<f32>(cos(ph) * r, y, sin(ph) * r);
}

// probes under the ground move up onto it; probes inside a solid move to the nearest free cell (6 axes, 4 cells)
fn relocate(p0: vec3<f32>) -> vec3<f32> {
  var p = p0;
  if (ZONE == 0u) {
    let h = hBil(p.x, p.z);
    if (h > NO_GROUND + 1.0 && p.y < h + 0.4) { p.y = h + 0.4; }
  }
  if (!solidAt(p)) { return p; }
  var dirs = array<vec3<f32>, 6>(
    vec3<f32>(0.0, 1.0, 0.0), vec3<f32>(1.0, 0.0, 0.0), vec3<f32>(-1.0, 0.0, 0.0),
    vec3<f32>(0.0, 0.0, 1.0), vec3<f32>(0.0, 0.0, -1.0), vec3<f32>(0.0, -1.0, 0.0),
  );
  for (var s = 1; s <= 4; s++) {
    for (var a = 0; a < 6; a++) {
      let q = p + dirs[a] * gS() * f32(s);
      if (!solidAt(q) && q.y > hBil(q.x, q.z)) { return q; }
    }
  }
  return p;
}

var<workgroup> wA: array<vec4<f32>, 64>;
var<workgroup> wB: array<vec4<f32>, 64>;
var<workgroup> wC: array<vec4<f32>, 64>;
var<workgroup> wNear: atomic<u32>;

@compute @workgroup_size(64)
fn bakeProbes(@builtin(workgroup_id) wid: vec3<u32>, @builtin(local_invocation_index) li: u32) {
  let bo = select(PM_O, PD_O, ZONE == 1u);
  let bs = select(PM_S, PD_S, ZONE == 1u);
  let bd = select(PM_D, PD_D, ZONE == 1u);
  let row0 = select(PM_ROW0, PD_ROW0, ZONE == 1u);
  let pk = wid.y + chunk.x;
  let valid = pk < u32(bd.z);
  let pi = wid.x % u32(bd.x);
  let pj = wid.x / u32(bd.x);
  let pg = bo + vec3<f32>(f32(pi), f32(pj), f32(pk)) * bs;

  // near test: any voxel within two probe spacings (each thread checks a share of the cube), or the ground
  if (li == 0u) { atomicStore(&wNear, 0u); }
  workgroupBarrier();
  let dims = gD();
  let vs = gS();
  let rad = i32(ceil(2.0 * bs / vs));
  let side = u32(2 * rad + 1);
  let c0 = vec3<i32>(floor((pg - gO()) / vs)) - vec3<i32>(rad);
  for (var q = li; q < side * side * side; q += 64u) {
    let c = c0 + vec3<i32>(i32(q % side), i32((q / side) % side), i32(q / (side * side)));
    if (all(c >= vec3<i32>(0)) && all(c < dims)) {
      if (vox[cellIndex(c, dims)] != 0u) {
        atomicOr(&wNear, 1u);
        break;
      }
    }
  }
  if (li == 0u && ZONE == 0u) {
    let h = hBil(pg.x, pg.z);
    if (h > NO_GROUND + 1.0 && abs(pg.y - h) < 2.0 * bs) { atomicOr(&wNear, 1u); }
  }
  workgroupBarrier();
  let near = atomicLoad(&wNear) != 0u;

  let p = relocate(pg);
  let rot = rotFor(pcg(wid.x * 7919u + pk * 104729u + ZONE * 15485863u));
  let maxT = select(32.0, 24.0, ZONE == 1u);
  let openD = select(0.0, 3.0, ZONE == 1u);
  var a = vec4<f32>(0.0);
  var b = vec4<f32>(0.0);
  var c = vec4<f32>(0.0);
  if (valid && near) {
    for (var r = 0u; r < 2u; r++) {
      let d = rot * fib(li * 2u + r);
      let h = trace(p, d, maxT, false, true, openD);
      let v = select(h.T, h.open, ZONE == 1u);
      a += vec4<f32>(h.rad, v);
      b += vec4<f32>(d * dot(h.rad, LUM), h.T);
      c += vec4<f32>(d * v, 0.0);
    }
  }
  wA[li] = a;
  wB[li] = b;
  wC[li] = c;
  workgroupBarrier();
  for (var s = 32u; s > 0u; s >>= 1u) {
    if (li < s) {
      wA[li] += wA[li + s];
      wB[li] += wB[li + s];
      wC[li] += wC[li + s];
    }
    workgroupBarrier();
  }
  if (li == 0u && valid) {
    let texel = vec2<i32>(i32(wid.x), i32(pk) + row0);
    if (!near) {
      // never read by a surface: open sky, no bounce
      textureStore(outAtlas, texel, vec4<f32>(0.0, 0.0, 0.0, 0.5));
      textureStore(outAtlas, texel + BAND, vec4<f32>(0.0, 0.0, 0.0, 1.0));
      textureStore(outAtlas, texel + BAND * 2, vec4<f32>(0.0, 1.0, 0.0, 0.0));
      return;
    }
    let N = ${f(BAKE_RAYS)};
    let mean = wA[0].rgb / N;
    let t0 = wA[0].w / N;
    let lm = dot(mean, LUM);
    var k = vec3<f32>(0.0);
    if (lm > 1e-5) {
      k = 2.0 * (wB[0].xyz / N) / lm;
      let kl = length(k);
      if (kl > 2.0) { k *= 2.0 / kl; }
    }
    var kv = vec3<f32>(0.0);
    if (t0 > 1e-4) {
      kv = 2.0 * (wC[0].xyz / N) / t0;
      let kl = length(kv);
      if (kl > 2.0) { kv *= 2.0 / kl; }
    }
    textureStore(outAtlas, texel, vec4<f32>(mean, t0));
    textureStore(outAtlas, texel + BAND, vec4<f32>(k, wB[0].w / N));
    textureStore(outAtlas, texel + BAND * 2, vec4<f32>(kv, 1.0));
  }
}
`;
}
