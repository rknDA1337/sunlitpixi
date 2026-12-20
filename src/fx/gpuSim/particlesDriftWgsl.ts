import { MEADOW_WIND_CONSTS as C } from './meadowGust';
import { MF_GUST_WGSL, MF_SAMPLE_COMPUTE_WGSL } from './meadowFieldWgsl';
// sim2-b: the step-2 flag (a leaf module: it imports only the slice flag)
import { SIM2B } from '../../world/meadow/life/sim2bFlag';

/**
 * drift-10 (WP-2D.1, Neon r1): the compute module of the GPU drift particles. Owner: drift-10 (a `particles*` file in
 * sim-10's folder, by the team map). No backtick may appear inside these WGSL strings.
 *
 * - Four classes by id range (shares scale with the tier): 0 sunlit pollen, 1 tumbling leaves, 2 blossom petals,
 *   3 dandelion fluff (step 2: off the dandelion clocks and the open turf; its ids stay dead with fluff off).
 * - Step 2 also adds the camera's slipstream (bow wave, trailing pull, corkscrew swirl; it lifts settled leaves and
 *   petals) and the scheduler's impulses (one kick on the tick they are stamped). Each is exact zero when off.
 * - Closed-form life cycles in (id, tick): a particle is born on its birth tick from hashes of (id, cycle, seed) and the
 *   camera at that tick (camAt(k), back-extrapolated before the ring starts), then integrated tick by tick. Lives are
 *   <= 4.2 s (period <= 283 ticks), so the 290-tick warm-up makes a seek equal a step (Neon r1 A1).
 * - Births: pollen in a wedge ahead of the camera (shifted upwind), leaves in real oak crowns, petals over real flower
 *   patches (70 %) or in crowns (30 %); heights from the baked surface map, never from the camera height (A3).
 * - Motion: the meadow wind (wind.ts eddy direction, mfGust contrast), two-octave curl noise, the gust's rising edge
 *   (closed form per tick) and the field's disturbance A as lift, class fall speeds, flutter; petals and leaves settle
 *   on the turf (rest, then fade) or float down the stream; over the void they fall free.
 * - Display (rgba16float): disp0 = (position - anchor, state: -1 dead, 0..1 flying age, 2..3 settled fade; pollen
 *   never settles: its state is age + 2 k, k 0..8 = its under-crown shaft weight x 8, Neon r4),
 *   disp1 = (velocity, class + 0.01 + seed x 0.98). The anchor is the frame's camera position.
 */

export const DRIFT_SIM = {
  /**
   * Class shares of the active count (Neon r3; 16k: pollen 9216, leaves 2880 near + 704 flurry, petals 2304,
   * fluff 1280). The flurry is the tail of the leaf range (wide-shot crown flurries, 8 ids per crown).
   */
  share: [0.5625, 0.21875, 0.140625, 0.078125],
  flurryShare: 0.04375,
  /** Life range (s); period = round(life x 60 x 1.12) <= 283 ticks. The flurry: 3.2-4.2 s. */
  lifeLo: [2.5, 2.9, 2.7, 2.6],
  lifeHi: [3.9, 4.2, 4.1, 4.2],
  /** Horizontal wind the class rides (m/s) and its drag rate toward the air (1/s). */
  wind: [0.75, 1.75, 1.45, 1.05],
  drag: [3.6, 1.5, 2.1, 3.0],
  /** Curl strength (m/s, x (0.70 + 0.90 gust)). Neon r2: stronger. */
  curl: [0.95, 1.05, 1.2, 0.9],
  /** Lift per unit lift signal (m/s). Neon r2: stronger. */
  lift: [1.75, 2.25, 2.7, 1.95],
  /** Fall speed range (m/s, by seed). Neon r2: slower leaves. */
  fallLo: [0.04, 0.55, 0.42, 0.14],
  fallHi: [0.04, 0.85, 0.58, 0.14],
  /** Flutter (m/s) and its rate range (rad/s). Neon r2: stronger leaf glide. */
  flutter: [0.0, 0.85, 0.45, 0.08],
  flutRateLo: [0.0, 1.8, 3.2, 1.4],
  flutRateHi: [0.0, 3.0, 4.8, 1.4],
  /** Rest on the turf after settling (s, by seed). */
  restLo: 0.6,
  restHi: 1.2,
  /** Step 2 (Neon r1 C4): camera slipstream and impulse gain per class (pollen, leaves, petals, fluff). */
  wake: [1.0, 1.1, 1.35, 1.2],
  warmTicks: 290,
} as const;

/** Grid width of the state and display textures; the height is count / DRIFT_W. */
export const DRIFT_W = 128;
/** Oak crowns (x, crown y, z, scale) and flower patches (x, z, radius, species) passed to the compute. */
export const DRIFT_TREES = 32;
export const DRIFT_PATCHES = 64;
/** Dandelion clock centres (x, y, z, 1) for the fluff births (step 2; ~57 in the meadow). */
export const DRIFT_CLOCKS = 64;
/**
 * Surface map: rgba32float over the meadow field footprint (R surface y, G B stream velocity xz, A meadow mask; the
 * path reads 0.6, so turf-only births ask for > 0.7).
 */
export const DRIFT_SURF_RES = 256;
/** Floats of the params uniform: 4 vec4 + trees + patches + clocks. */
export const DRIFT_PARAM_FLOATS = (4 + DRIFT_TREES + DRIFT_PATCHES + DRIFT_CLOCKS) * 4;
/** Scheduler impulses per tick the shader reads (the scheduler keeps up to 8). */
export const DRIFT_IMPULSES = 4;
/** Bytes the shader sees per step slot (DStep: 80 + 2 vec4 per impulse = 208 <= the 256-byte slot). */
export const DRIFT_STEP_BIND = 80 + DRIFT_IMPULSES * 32;
/** The portal plaza: no births within this radius of (0, -24) (the hero arch stays clean). */
export const DRIFT_PLAZA = { x: 0, z: -24, r: 5.5 } as const;

/**
 * Id bounds in whole workgroups: [n0 pollen end, nF flurry start (leaves end before it), n1 leaves end, n2 petals end].
 * The rest up to the count is fluff. Shared by the compute (params) and the render bit (baked constants).
 */
export function driftBounds(n: number): [number, number, number, number] {
  const g = (fr: number): number => Math.round((n * fr) / 64) * 64;
  const n0 = g(DRIFT_SIM.share[0]);
  const n1 = n0 + g(DRIFT_SIM.share[1]);
  const nF = n1 - g(DRIFT_SIM.flurryShare);
  const n2 = Math.min(n1 + g(DRIFT_SIM.share[2]), n);
  return [n0, nF, n1, n2];
}

const f = (v: number): string => {
  const s = v.toFixed(5);
  return s.includes('.') ? s : `${s}.0`;
};
const v4 =(a: readonly number[]): string => `vec4<f32>(${a.map(f).join(', ')})`;
const S = DRIFT_SIM;

/**
 * sim2-b step 2 (`?sim2b=1`): the gust crest wave. A share of the pollen (15 %) and petal (70 %) ids are born on the
 * crest of the gust front (gd = 0 in mfGust) where it sweeps the view, 4.2-18 m ahead, where the crest is strong (its
 * along-crest breakup above 0.66), over open turf: bursting off the grass with the front's push (petals 0.45-0.8 x its
 * 11.5 m/s, up 2.4-4.4 m/s). Rider petals keep a seed band of their own (variant + 0.8 .. 0.95, normal ones 0.3 .. 0.7;
 * poppy, buttercup or cream), which the render draws 1.8x larger (gpuDriftBit.ts). With no crest in view they fall
 * through to their normal birth, so the field between the fronts is as before. The text joins the shader only with the
 * flag (the default shader text stays the shipped one). First try (45 % of petals, 4-30 m, 1x size): the riders hid in
 * the flower carpet.
 */
const DCREST_FNS = /* wgsl */ `// sim2-b: the crest of the gust front at the wind line through xz: (crest point moved off m downwind, gd, breakup)
fn dCrestAt(xz: vec2<f32>, t: f32, off: f32) -> vec4<f32> {
  let along = xz.x * ${f(C.dirX)} + xz.y * ${f(C.dirZ)};
  let across = -xz.x * ${f(C.dirZ)} + xz.y * ${f(C.dirX)};
  let gc = fract((t * ${f(C.frontSpeed)} + ${f(C.frontOffset)}) / ${f(C.frontSpan)}) * ${f(C.frontSpan)} - ${f(C.frontSpan * 0.5)};
  let warp = (mfNoise2(vec2<f32>(across * 0.045, t * 0.12)) - 0.5) * ${f(C.frontWarp)};
  let gd = fract((along - gc + warp) / ${f(C.frontSpan)} + 0.5) * ${f(C.frontSpan)} - ${f(C.frontSpan * 0.5)};
  let aQ = along + off - gd;
  let brk = ${f(C.frontBreakLo)} + ${f(1 - C.frontBreakLo)} * mfNoise2(vec2<f32>(across * 0.07, aQ * 0.02 - t * 0.15));
  return vec4<f32>(xz + vec2<f32>(${f(C.dirX)}, ${f(C.dirZ)}) * (off - gd), gd, brk);
}
// sim2-b: a crest rider's birth (class 0 pollen or 2 petals); ok = false when the crest is not in the view there
fn dCrestBirth(id: u32, c: u32, cyc: u32, fw: vec2<f32>, cam: vec2<f32>) -> DBirth {
  var b: DBirth;
  b.ok = false;
  b.look = -1.0;
  let r = mix(4.5, 17.0, pow(dU(id, cyc, 1u), 0.9));
  let yaw = (dU(id, cyc, 2u) * 2.0 - 1.0) * 0.8;
  let cr = dCrestAt(cam + dRot(fw, yaw) * r, S.ts, mix(-1.4, 0.5, dU(id, cyc, 3u)));
  let xz = cr.xy;
  let rel = xz - cam;
  let dd = length(rel);
  if (dd < 4.2 || dd > 18.0 || dot(rel, fw) < dd * 0.62 || cr.w < 0.66) {
    return b;
  }
  let sf = dSurf(xz);
  if (sf.w < 0.7 || length(sf.yz) >= 0.05 || dInPlaza(xz)) {
    return b;
  }
  let wdir = vec3<f32>(${f(C.dirX)}, 0.0, ${f(C.dirZ)});
  if (c == 0u) {
    b.p = vec3<f32>(xz.x, sf.x + mix(0.15, 1.6, dU(id, cyc, 8u)), xz.y);
    b.v = wdir * (${f(C.frontSpeed)} * mix(0.35, 0.7, dU(id, cyc, 10u))) + vec3<f32>(0.0, mix(0.8, 2.0, dU(id, cyc, 11u)), 0.0);
  } else {
    b.p = vec3<f32>(xz.x, sf.x + mix(0.1, 0.6, dU(id, cyc, 8u)), xz.y);
    b.v = wdir * (${f(C.frontSpeed)} * mix(0.45, 0.8, dU(id, cyc, 10u))) + vec3<f32>(0.0, mix(2.4, 4.4, dU(id, cyc, 11u)), 0.0);
    // rider variants 5 poppy (40 %), 6 buttercup (35 %), 7 cream (25 %); dSeedOutR maps them back
    let k = dU(id, cyc, 9u);
    b.look = select(select(7.0, 6.0, k < 0.75), 5.0, k < 0.4);
  }
  b.ok = true;
  return b;
}
// sim2-b: dSeedOut with the rider variants (5, 6, 7 = poppy 3, buttercup 2, cream 0) in the seed band 0.8 .. 0.95
fn dSeedOutR(id: u32, look: f32) -> f32 {
  if (look > 4.5) {
    let base = select(select(0.0, 2.0, look < 6.5), 3.0, look < 5.5);
    return (base + 0.8 + 0.15 * dUF(id, 7u)) / 6.0;
  }
  return dSeedOut(id, look);
}
`;
const DCREST_POLLEN = /* wgsl */ `// sim2-b: a crest rider (15 % of the pollen ids) when the crest sweeps the view
    if (dUF(id, 11u) < 0.15) {
      let cb = dCrestBirth(id, c, cyc, fw, cam);
      if (cb.ok) {
        return cb;
      }
    }
    `;
const DCREST_PETALS = /* wgsl */ `// sim2-b: a crest rider (70 % of the petal ids) when the crest sweeps the view
    if (dUF(id, 11u) < 0.70) {
      let cb = dCrestBirth(id, c, cyc, fw, cam);
      if (cb.ok) {
        return cb;
      }
    }
    `;

export const DRIFT_SIM_WGSL = /* wgsl */ `
${MF_GUST_WGSL}
struct DParams {
  info: vec4<f32>,   // class bounds n0, n1, n2, active count N (ids)
  mode: vec4<f32>,   // field on 0/1 (and not a reset), debug mode, tree count, patch count
  fieldB: vec4<f32>, // meadow field bounds (origin x, z, inv span x, z); the surface map shares them
  misc: vec4<f32>,   // fluff on 0/1, flurry start id (leaf ids >= it are wide-shot crown flurries), clock count, wake on 0/1
  trees: array<vec4<f32>, ${DRIFT_TREES}>,     // x, crown y, z, scale
  patches: array<vec4<f32>, ${DRIFT_PATCHES}>, // x, z, radius, species (0 poppy, 1 buttercup, 2 lace, 3 bluebell)
  clocks: array<vec4<f32>, ${DRIFT_CLOCKS}>,   // dandelion clock centre x, y, z, 1
}
struct DStep {
  tick: i32,
  ts: f32,
  seed: u32,
  nImp: u32, // impulses stamped on this tick (written on every slot, 0 included)
  camPos: vec4<f32>,
  camVel: vec4<f32>,
  camFwd: vec4<f32>,
  anchor: vec4<f32>, // display anchor xyz
  imp: array<vec4<f32>, ${DRIFT_IMPULSES * 2}>, // per impulse: (centre xyz, radius m), (strength m/s, kind, 0, 0)
}
@group(0) @binding(0) var<uniform> P: DParams;
@group(0) @binding(1) var<uniform> S: DStep;
@group(0) @binding(2) var posIn: texture_2d<f32>;
@group(0) @binding(3) var velIn: texture_2d<f32>;
@group(0) @binding(4) var posOut: texture_storage_2d<rgba32float, write>;
@group(0) @binding(5) var velOut: texture_storage_2d<rgba32float, write>;
@group(0) @binding(6) var disp0: texture_storage_2d<rgba16float, write>;
@group(0) @binding(7) var disp1: texture_storage_2d<rgba16float, write>;
@group(0) @binding(8) var surfTex: texture_2d<f32>;
@group(0) @binding(9) var meadowFieldTex: texture_2d<f32>;
@group(0) @binding(10) var meadowFieldSamp: sampler;
${MF_SAMPLE_COMPUTE_WGSL}
const D_DT: f32 = 1.0 / 60.0;
const D_W: u32 = ${DRIFT_W}u;
const D_SURF: i32 = ${DRIFT_SURF_RES};
const D_LIFE_LO = ${v4(S.lifeLo)};
const D_LIFE_HI = ${v4(S.lifeHi)};
const D_WIND = ${v4(S.wind)};
const D_DRAG = ${v4(S.drag)};
const D_CURL = ${v4(S.curl)};
const D_LIFT = ${v4(S.lift)};
const D_FALL_LO = ${v4(S.fallLo)};
const D_FALL_HI = ${v4(S.fallHi)};
const D_FLUT = ${v4(S.flutter)};
const D_FLUT_LO = ${v4(S.flutRateLo)};
const D_FLUT_HI = ${v4(S.flutRateHi)};
const D_WAKE = ${v4(S.wake)};
const D_PLAZA = vec3<f32>(${f(DRIFT_PLAZA.x)}, ${f(DRIFT_PLAZA.z)}, ${f(DRIFT_PLAZA.r)});
const D_SETTLED: f32 = 1000.0;

fn dPick(c: u32, a: vec4<f32>) -> f32 {
  return select(select(select(a.w, a.z, c == 2u), a.y, c == 1u), a.x, c == 0u);
}
// uniform [0, 1) fixed per id (life, phase, look seed)
fn dUF(id: u32, k: u32) -> f32 {
  return f32(mfPcg(mfPcg(id * 16u + k) ^ 0x68E31DA4u) >> 8u) / 16777216.0;
}
// uniform [0, 1) per (id, cycle, stream) and the run seed (0 while the trailer plays: captures repeat)
fn dU(id: u32, cyc: u32, k: u32) -> f32 {
  return f32(mfPcg(mfPcg(id * 16u + k) ^ (cyc * 2654435761u + 0x9E3779B9u) ^ mfPcg(S.seed + 0x2545F491u)) >> 8u) / 16777216.0;
}
fn dClass(id: u32) -> u32 {
  let fid = f32(id);
  if (fid < P.info.x) { return 0u; }
  if (fid < P.info.y) { return 1u; }
  if (fid < P.info.z) { return 2u; }
  return 3u;
}
// the baked surface map at xz, bilinear: x surface y (stream water included), y z stream velocity, w meadow mask
fn dSurf(xz: vec2<f32>) -> vec4<f32> {
  let uv = clamp((xz - P.fieldB.xy) * P.fieldB.zw, vec2<f32>(0.0), vec2<f32>(1.0)) * f32(D_SURF - 1);
  let fl = floor(uv);
  let fr = uv - fl;
  let i0 = vec2<i32>(fl);
  let i1 = min(i0 + vec2<i32>(1), vec2<i32>(D_SURF - 1));
  let a = textureLoad(surfTex, i0, 0);
  let b = textureLoad(surfTex, vec2<i32>(i1.x, i0.y), 0);
  let c = textureLoad(surfTex, vec2<i32>(i0.x, i1.y), 0);
  let d = textureLoad(surfTex, i1, 0);
  return mix(mix(a, b, fr.x), mix(c, d, fr.x), fr.y);
}
// wind.ts windDirAt: WIND.dir turned by a large slow eddy (at most ~16 degrees)
fn dWindDir(xz: vec2<f32>, t: f32) -> vec2<f32> {
  let along = xz.x * ${f(C.dirX)} + xz.y * ${f(C.dirZ)};
  let across = -xz.x * ${f(C.dirZ)} + xz.y * ${f(C.dirX)};
  let ang = sin(along * 0.03 - t * 0.35 + across * 0.025) * ${f(C.eddySin)} + (mfNoise2(vec2<f32>(xz.x * 0.02 - ${f(C.dirX)} * t * 0.08, xz.y * 0.02 - ${f(C.dirZ)} * t * 0.08)) - 0.5) * ${f(C.eddyNoise)};
  let c = cos(ang);
  let s = sin(ang);
  return vec2<f32>(${f(C.dirX)} * c - ${f(C.dirZ)} * s, ${f(C.dirX)} * s + ${f(C.dirZ)} * c);
}
// divergence-free curl of a slowly drifting sine potential (|curl| <= ~2)
fn dCurl1(q: vec3<f32>) -> vec3<f32> {
  let dAzdy = sin(q.x + 0.7) * (-sin(q.y * 1.2) * 1.2);
  let dAydz = cos(q.z + 2.1) * cos(q.x * 0.9);
  let dAxdz = sin(q.y + 1.3) * (-sin(q.z * 1.1) * 1.1);
  let dAzdx = cos(q.x + 0.7) * cos(q.y * 1.2);
  let dAydx = sin(q.z + 2.1) * (-sin(q.x * 0.9) * 0.9);
  let dAxdy = cos(q.y + 1.3) * cos(q.z * 1.1);
  return vec3<f32>(dAzdy - dAydz, dAxdz - dAzdx, dAydx - dAxdy);
}
// two octaves (Neon r1 C2): a macro thermal riding the wind (0.22 /m) and a micro eddy (0.68 /m), salted by the seed
fn dCurl(p: vec3<f32>, t: f32, wd: vec2<f32>) -> vec3<f32> {
  let salt = f32(S.seed & 1023u) * 0.618;
  let drift = vec3<f32>(wd.x, 0.0, wd.y) * (0.35 * t);
  let cBig = dCurl1((p - drift) * 0.22 + vec3<f32>(salt, 0.0, -salt));
  let cSmall = dCurl1(p * 0.68 + vec3<f32>(t * 0.55, -t * 0.41, t * 0.37) + vec3<f32>(-salt, salt, 0.0));
  return (cBig * 0.55 + cSmall * 0.45) * 0.5;
}
fn dRot(v: vec2<f32>, a: f32) -> vec2<f32> {
  let c = cos(a);
  let s = sin(a);
  return vec2<f32>(v.x * c - v.y * s, v.x * s + v.y * c);
}
fn dInPlaza(xz: vec2<f32>) -> bool {
  return length(xz - D_PLAZA.xy) < D_PLAZA.z;
}
fn dFwdXZ() -> vec2<f32> {
  let f = S.camFwd.xz;
  let l = length(f);
  if (l < 1e-3) {
    return vec2<f32>(0.0, -1.0);
  }
  return f / l;
}
// view weight of a site seen from the camera: smoothstep(lo, hi, dot(dir to the site, camera forward)) (Neon r2)
fn dFwdW(site: vec2<f32>, lo: f32, hi: f32) -> f32 {
  let d = site - S.camPos.xz;
  return smoothstep(lo, hi, dot(d / max(length(d), 1e-3), dFwdXZ()));
}
// a crown picked by hash (key, cyc) with weight fwdW / (1 + d / dk), d = distance to t; crowns past maxD of t or
// outside [camMin, camMax] of the camera are left out. Returns (index or -1, the nearest qualifying distance to t)
fn dPickTree(key: u32, cyc: u32, t: vec2<f32>, maxD: f32, dk: f32, lo: f32, hi: f32, camMin: f32, camMax: f32) -> vec2<f32> {
  let nT = u32(P.mode.z);
  var sum = 0.0;
  var best = 1e9;
  for (var i = 0u; i < nT; i++) {
    let d = length(P.trees[i].xz - t);
    let dc = length(P.trees[i].xz - S.camPos.xz);
    if (d < maxD && dc >= camMin && dc <= camMax) {
      sum += dFwdW(P.trees[i].xz, lo, hi) / (1.0 + d / dk);
      best = min(best, d);
    }
  }
  if (sum <= 1e-4) {
    return vec2<f32>(-1.0, 1e9);
  }
  var r = dU(key, cyc, 4u) * sum;
  for (var i = 0u; i < nT; i++) {
    let d = length(P.trees[i].xz - t);
    let dc = length(P.trees[i].xz - S.camPos.xz);
    if (d < maxD && dc >= camMin && dc <= camMax) {
      r -= dFwdW(P.trees[i].xz, lo, hi) / (1.0 + d / dk);
      if (r <= 0.0) {
        return vec2<f32>(f32(i), best);
      }
    }
  }
  return vec2<f32>(-1.0, 1e9);
}
// a point in crown i (interior 3D ellipsoid: radius rad x s), y offset range in crown units
fn dInCrown(id: u32, cyc: u32, i: u32, yLo: f32, yHi: f32, rad: f32) -> vec3<f32> {
  let t = P.trees[i];
  let ang = dU(id, cyc, 6u) * 6.2831853;
  let yn = dU(id, cyc, 8u) * 2.0 - 1.0;
  let sliceR = sqrt(max(0.18, 1.0 - yn * yn * 0.78));
  let rr = sqrt(dU(id, cyc, 7u)) * rad * t.w * sliceR;
  let yOff = mix(yLo, yHi, (yn + 1.0) * 0.5) * t.w;
  return vec3<f32>(t.x + cos(ang) * rr, t.y + yOff, t.z + sin(ang) * rr);
}
fn dIsFlurry(id: u32, c: u32) -> bool {
  return c == 1u && f32(id) >= P.misc.y;
}
struct DBirth {
  p: vec3<f32>,
  v: vec3<f32>,
  ok: bool,
  look: f32, // petal colour variant (0 lace, 1 blush, 2 buttercup, 3 poppy, 4 bluebell), else -1
}
// a leaf leaving crown i: a gust over the crown peels it off fast (Neon r2 section 4), else it drifts off with the air
fn dLeafV(i: u32, wd: vec2<f32>) -> vec3<f32> {
  let gB = mfGust(P.trees[i].xz, S.ts);
  if (gB > 0.5) {
    return vec3<f32>(wd.x, 0.0, wd.y) * (2.6 + 1.8 * gB) + vec3<f32>(0.0, 0.7 * gB, 0.0);
  }
  return vec3<f32>(wd.x, 0.0, wd.y) * (${f(S.wind[1])} * 0.5);
}
${SIM2B.on ? DCREST_FNS : ''}// the birth of (id, cycle) at this tick (Neon r1 B, r2 table)
fn dBirthOf(id: u32, c: u32, cyc: u32) -> DBirth {
  var b: DBirth;
  b.ok = false;
  b.look = -1.0;
  let fw = dFwdXZ();
  let cam = S.camPos.xz;
  let wd = dWindDir(cam, S.ts);
  b.v = vec3<f32>(wd.x, 0.0, wd.y) * (dPick(c, D_WIND) * 0.5);
  if (c == 0u) {
    ${SIM2B.on ? DCREST_POLLEN : ''}// pollen (Neon r3): a wedge 2.2-22 m ahead (out of the near blur band), +-44 deg, 1.8 m upwind; 0.25-3.85 m
    // over the surface, biased low (u^1.5: open-hill pollen stays below the horizon)
    let r = mix(2.2, 22.0, pow(dU(id, cyc, 1u), 1.05));
    let yaw = (dU(id, cyc, 2u) * 2.0 - 1.0) * 0.77;
    let xz = cam + dRot(fw, yaw) * r - wd * 1.8;
    let sf = dSurf(xz);
    b.p = vec3<f32>(xz.x, sf.x + 0.25 + 3.6 * pow(dU(id, cyc, 3u), 1.5), xz.y);
    b.ok = sf.w >= 0.2 && !dInPlaza(xz);
    return b;
  }
  if (c == 1u) {
    if (dIsFlurry(id, c)) {
      // wide-shot flurry: 8 ids per crown (same key, same birth tick), crowns 18-95 m out, around 42 m ahead
      let key = 0x40000u + id / 8u;
      let t = cam + fw * 42.0;
      let pk = dPickTree(key, cyc, t, 1e9, 20.0, 0.15, 0.70, 18.0, 95.0);
      if (pk.x < 0.0) {
        return b;
      }
      let i = u32(pk.x);
      b.p = dInCrown(id, cyc, i, -0.55, 0.95, 2.25);
      b.v = dLeafV(i, wd);
      b.ok = true;
      return b;
    }
    // near / mid leaves: a crown within 26 m of 8 m ahead, 2.5 m upwind; 45 % sit out when the nearest is past 18 m.
    // In a gust over the pick point, 8 ids share a crown for half a second: streams peel off one crown
    let t = cam + fw * 8.0 - wd * 2.5;
    let gusty = mfGust(t, S.ts) > 0.5;
    let key = select(id, 0x80000u + id / 8u, gusty);
    let kc = select(cyc, u32(max(S.tick, 0) / 30), gusty);
    // Neon r4: a flatter distance weight (dk 4.5 -> 11) spreads them over more crowns; sit out past 24 m (was 18)
    let pk = dPickTree(key, kc, t, 26.0, 11.0, -0.15, 0.55, 0.0, 1e9);
    if (pk.x < 0.0 || (pk.y > 24.0 && dU(id, cyc, 5u) < 0.45)) {
      return b;
    }
    let i = u32(pk.x);
    b.p = dInCrown(id, cyc, i, -0.90, 0.85, 2.05);
    b.v = dLeafV(i, wd);
    // never born within 3.8 m of the lens (probe8, Neon r4): no leaf rain right on the lens under an oak
    b.ok = !dInPlaza(b.p.xz) && length(b.p.xz - cam) >= 3.8;
    return b;
  }
  if (c == 2u) {
    ${SIM2B.on ? DCREST_PETALS : ''}// Thin out petals so individual shapes read cleanly: 25 % of petal cycles stay dead
    if (dU(id, cyc, 12u) < 0.25) {
      return b;
    }
    let t = cam + fw * 7.5 - wd * 2.0;
    if (dU(id, cyc, 5u) < 0.7) {
      // petals: 70 % over a flower patch within 22 m of 7.5 m ahead, 2 m upwind, weight fwdW / (1 + d / 5);
      // 0.45-1.9 m over the surface (clears the tall grass), tossed up; 30 % cream / blush mixed into every patch.
      // Neon r3: in a gust over the pick point, 4 ids share a patch for half a second and the gust peels them off
      // in a ribbon (up and downwind); never born within 4.2 m of the lens (Neon r5; was 3 m)
      let gusty = mfGust(t, S.ts) > 0.52;
      let key = select(id, 0xE0000u + id / 4u, gusty);
      let kc = select(cyc, u32(max(S.tick, 0) / 30), gusty);
      let nP = u32(P.mode.w);
      var sum = 0.0;
      for (var i = 0u; i < nP; i++) {
        let d = length(P.patches[i].xy - t);
        if (d < 22.0) { sum += dFwdW(P.patches[i].xy, -0.15, 0.55) / (1.0 + d / 5.0); }
      }
      if (sum <= 1e-4) {
        return b;
      }
      var r = dU(key, kc, 4u) * sum;
      for (var i = 0u; i < nP; i++) {
        let pc = P.patches[i];
        let d = length(pc.xy - t);
        if (d < 22.0) {
          r -= dFwdW(pc.xy, -0.15, 0.55) / (1.0 + d / 5.0);
          if (r <= 0.0) {
            let ang = dU(id, cyc, 6u) * 6.2831853;
            let xz = pc.xy + vec2<f32>(cos(ang), sin(ang)) * sqrt(dU(id, cyc, 7u)) * pc.z;
            let sf = dSurf(xz);
            b.p = vec3<f32>(xz.x, sf.x + mix(0.45, 1.9, dU(id, cyc, 8u)), xz.y);
            b.v.y = mix(0.35, 1.1, dU(id, cyc, 10u));
            let gB = mfGust(pc.xy, S.ts);
            if (gB > 0.52) {
              b.v.y = mix(1.1, 2.2, dU(id, cyc, 11u));
              b.v += vec3<f32>(wd.x, 0.0, wd.y) * (1.8 + 1.4 * gB);
            }
            // cliff drift allowed near the rim (mask >= 0.05); never born on the stream. Neon r5: never within 4.2 m
            // of the lens (was 3.0: large foreground petals right before the sword ruin at ff 22.9)
            b.ok = sf.w >= 0.05 && !dInPlaza(xz) && length(sf.yz) < 0.05 && length(xz - cam) >= 4.2;
            // species -> colour: poppy 3, buttercup 2, lace 0, bluebell 4; 30 % cream / blush in every patch
            b.look = select(select(select(4.0, 0.0, pc.w < 2.5), 2.0, pc.w < 1.5), 3.0, pc.w < 0.5);
            let mixIn = dU(id, cyc, 9u);
            if (mixIn < 0.3) {
              b.look = select(0.0, 1.0, mixIn < 0.135);
            }
            return b;
          }
        }
      }
      return b;
    }
    // 30 %: blossom from a crown within 28 m (cream or blush)
    let pk = dPickTree(id, cyc, t, 28.0, 8.0, -0.15, 0.55, 0.0, 1e9);
    if (pk.x < 0.0) {
      return b;
    }
    b.p = dInCrown(id, cyc, u32(pk.x), -0.60, 0.70, 1.95);
    b.ok = !dInPlaza(b.p.xz) && length(b.p.xz - cam) >= 4.2;
    b.look = select(0.0, 1.0, dU(id, cyc, 9u) < 0.45);
    return b;
  }
  // fluff (step 2, Neon r1 B, r3): 65 % lets go of a dandelion clock within 22 m of 9 m ahead, 2 m upwind (never
  // within 3.2 m of the lens; a flat distance weight 1 / (1 + d / 14) spreads them over many clocks), 0.05-0.35 m over
  // the clock centre within 0.22 m, with a little lift. In a gust over the pick point, 4 ids share a clock for half a
  // second and a gust over the clock blows them off in a puff of parachutes. The rest (and any cycle with no clock in
  // reach) rises off the open turf (mask > 0.7: not the path) 2-20 m ahead, 0.35-1.9 m over the surface
  // Neon r4: 45 % of the fluff cycles stay dead (single parachutes read), 45 % of the rest off a clock (was 65 %),
  // jitter 0.45 m (was 0.22)
  if (dU(id, cyc, 12u) < 0.45) {
    return b;
  }
  b.v.y = mix(0.15, 0.45, dU(id, cyc, 10u));
  if (dU(id, cyc, 5u) < 0.45) {
    let t = cam + fw * 9.0 - wd * 2.0;
    let gusty = mfGust(t, S.ts) > 0.48;
    let key = select(id, 0xC0000u + id / 4u, gusty);
    let kc = select(cyc, u32(max(S.tick, 0) / 30), gusty);
    let nC = u32(P.misc.z);
    var sum = 0.0;
    for (var i = 0u; i < nC; i++) {
      let ck = P.clocks[i].xz;
      let d = length(ck - t);
      if (d < 22.0 && length(ck - cam) > 3.2) { sum += dFwdW(ck, -0.15, 0.55) / (1.0 + d / 14.0); }
    }
    if (sum > 1e-4) {
      var r = dU(key, kc, 4u) * sum;
      for (var i = 0u; i < nC; i++) {
        let ck = P.clocks[i];
        let d = length(ck.xz - t);
        if (d < 22.0 && length(ck.xz - cam) > 3.2) {
          r -= dFwdW(ck.xz, -0.15, 0.55) / (1.0 + d / 14.0);
          if (r <= 0.0) {
            let ang = dU(id, cyc, 6u) * 6.2831853;
            let jr = sqrt(dU(id, cyc, 7u)) * 0.45;
            b.p = vec3<f32>(ck.x + cos(ang) * jr, ck.y + mix(0.05, 0.35, dU(id, cyc, 8u)), ck.z + sin(ang) * jr);
            let gB = mfGust(ck.xz, S.ts);
            if (gB > 0.48) {
              b.v += vec3<f32>(wd.x, 0.0, wd.y) * (1.6 + 1.2 * gB) + vec3<f32>(0.0, 0.85 * gB, 0.0);
            }
            b.ok = !dInPlaza(b.p.xz);
            return b;
          }
        }
      }
    }
  }
  let r = mix(2.0, 20.0, pow(dU(id, cyc, 1u), 1.2));
  let yaw = (dU(id, cyc, 2u) * 2.0 - 1.0) * 0.8;
  let xz = cam + dRot(fw, yaw) * r - wd * 2.0;
  let sf = dSurf(xz);
  b.p = vec3<f32>(xz.x, sf.x + mix(0.35, 1.9, dU(id, cyc, 3u)), xz.y);
  b.ok = sf.w > 0.7 && !dInPlaza(xz) && length(sf.yz) < 0.05;
  return b;
}
// step 2 (Neon r1 C4, r3 corridor): the camera's slipstream at p, as (acceleration m/s^2, weight w). A corridor from
// 2 m behind to 11.5 m ahead of the lens (radius 2.6-5.4 m with speed): a bow wave parts the air ahead, a corkscrew
// swirl with an upward kick turns it, a trailing pull drags it along at the lens, and a turn (camFwd.w = signed yaw
// rate, rad/s) whips it into the curve. Zero below 0.8 m/s (nothing is normalized at rest: no NaN) and when the
// wake is off (misc.w = 0)
fn dWake(p: vec3<f32>) -> vec4<f32> {
  let cv = S.camVel.xyz;
  let spd = length(cv);
  if (P.misc.w < 0.5 || spd < 0.8) {
    return vec4<f32>(0.0);
  }
  let spdK = smoothstep(0.8, 13.5, spd);
  let fwdV = cv / spd;
  let rel = p - S.camPos.xyz;
  let ax = dot(rel, fwdV);
  let radV = rel - fwdV * ax;
  let rPerp = length(radV);
  let Rp = mix(2.6, 5.4, spdK);
  if (ax <= -2.0 || ax >= 11.5 || rPerp >= Rp) {
    return vec4<f32>(0.0);
  }
  let axW = smoothstep(-2.0, 0.5, ax) * (1.0 - smoothstep(4.5, 11.5, ax));
  let rW = 1.0 - smoothstep(0.5, Rp, rPerp);
  let w = axW * rW * spdK;
  let radDir = radV / max(rPerp, 1e-4);
  let tn = cross(fwdV, radDir);
  let tanDir = tn / max(length(tn), 1e-4);
  let acc = radDir * (14.0 * smoothstep(-0.5, 4.5, ax)) + tanDir * 18.0 + vec3<f32>(0.0, 6.5, 0.0) + fwdV * (7.0 * (1.0 - smoothstep(-0.5, 2.5, ax)));
  return vec4<f32>(acc * w + tanDir * (S.camFwd.w * 11.0 * axW * rW), w);
}
// the horizontal direction away from the camera's path at p (the settled re-lift's sideways toss)
fn dWakeOut(p: vec3<f32>) -> vec3<f32> {
  let cv = S.camVel.xyz;
  let fwdV = cv / max(length(cv), 1e-3);
  let rel = p - S.camPos.xyz;
  let rv = rel - fwdV * dot(rel, fwdV);
  let l = length(rv.xz);
  if (l < 1e-3) {
    return vec3<f32>(0.0);
  }
  return vec3<f32>(rv.x / l, 0.0, rv.z / l);
}
// step 2: the scheduler impulses stamped on this tick (one velocity kick, m/s): a swipe (kind 0) spirals the air out
// and up, a BONK or a chest burst (kinds 1, 2) throws it out and up; full inside 35 % of the radius
fn dImpulse(p: vec3<f32>) -> vec3<f32> {
  var dv = vec3<f32>(0.0);
  let n = min(S.nImp, ${DRIFT_IMPULSES}u);
  for (var i = 0u; i < n; i++) {
    let a = S.imp[i * 2u];
    let k = S.imp[i * 2u + 1u];
    let rel = p - a.xyz;
    let d = length(rel);
    if (d < a.w) {
      let fo = (1.0 - smoothstep(0.35 * a.w, a.w, d)) * k.x;
      let rh = vec3<f32>(rel.x, 0.0, rel.z) / max(length(rel.xz), 1e-3);
      if (k.y < 0.5) {
        dv += (rh * 0.6 + vec3<f32>(rh.z, 0.0, -rh.x) * 0.7 + vec3<f32>(0.0, 0.8, 0.0)) * fo;
      } else {
        dv += (rh + vec3<f32>(0.0, 0.6, 0.0)) * fo;
      }
    }
  }
  return dv;
}
struct DCycle {
  lifeT: i32,
  cyc: i32,
  ageT: i32,
}
fn dCycleOf(id: u32, c: u32, tick: i32) -> DCycle {
  var o: DCycle;
  // a flurry group (8 ids) shares its life and phase: born together at one crown
  let fl = dIsFlurry(id, c);
  let key = select(id, 0x40000u + id / 8u, fl);
  let lo = select(dPick(c, D_LIFE_LO), 3.2, fl);
  let hi = select(dPick(c, D_LIFE_HI), 4.2, fl);
  o.lifeT = max(i32(round(mix(lo, hi, dUF(key, 1u)) * 60.0)), 30);
  let periodT = i32(round(f32(o.lifeT) * 1.12));
  let offT = i32(floor(dUF(key, 2u) * f32(periodT)));
  let k = tick + offT + 6000000;
  o.cyc = k / periodT;
  o.ageT = k - o.cyc * periodT;
  return o;
}
// seed in [0, 1): fixed per id, except a petal's colour variant rides in it (variant + 0.5 +- 0.2) / 6
fn dSeedOut(id: u32, look: f32) -> f32 {
  let s = dUF(id, 7u);
  if (look >= 0.0) {
    return (look + 0.3 + 0.4 * s) / 6.0;
  }
  return s;
}
fn dStore(xy: vec2<i32>, c: u32, pa: vec4<f32>, vc: vec4<f32>, state: f32, seedOut: f32) {
  textureStore(posOut, xy, pa);
  textureStore(velOut, xy, vc);
  textureStore(disp0, xy, vec4<f32>(pa.xyz - S.anchor.xyz, state));
  // class + 0.01 + seed x 0.98: a never-written (zero) texel reads as dead
  textureStore(disp1, xy, vec4<f32>(vc.xyz, f32(c) + 0.01 + seedOut * 0.98));
}
fn dDead(xy: vec2<i32>, c: u32, cyc: i32) {
  textureStore(posOut, xy, vec4<f32>(0.0, 0.0, 0.0, -1.0));
  textureStore(velOut, xy, vec4<f32>(0.0, 0.0, 0.0, f32(cyc)));
  textureStore(disp0, xy, vec4<f32>(0.0, 0.0, 0.0, -1.0));
  textureStore(disp1, xy, vec4<f32>(0.0, 0.0, 0.0, f32(c) + 0.01));
}
// debug grid (gpuDriftDbg=1): 128 wide, 15 cm apart, 8 m ahead of the camera (proves the read path)
fn dDebug(xy: vec2<i32>, id: u32, c: u32) {
  let fw = dFwdXZ();
  let right = vec3<f32>(-fw.y, 0.0, fw.x);
  let gp = S.camPos.xyz + vec3<f32>(fw.x, 0.0, fw.y) * 8.0 + right * ((f32(id % D_W) - 64.0) * 0.15) + vec3<f32>(0.0, -1.5 + f32(id / D_W) * 0.04, 0.0);
  dStore(xy, c, vec4<f32>(gp, 0.5), vec4<f32>(0.0), 0.5, dUF(id, 7u));
}

@compute @workgroup_size(64)
fn dReset(@builtin(global_invocation_id) gid: vec3<u32>) {
  let id = gid.x;
  if (f32(id) >= P.info.w) { return; }
  let xy = vec2<i32>(i32(id % D_W), i32(id / D_W));
  dDead(xy, dClass(id), -1);
}

@compute @workgroup_size(64)
fn dStep(@builtin(global_invocation_id) gid: vec3<u32>) {
  let id = gid.x;
  if (f32(id) >= P.info.w) { return; }
  let xy = vec2<i32>(i32(id % D_W), i32(id / D_W));
  let c = dClass(id);
  if (P.mode.y > 0.5) {
    dDebug(xy, id, c);
    return;
  }
  if (c == 3u && P.misc.x < 0.5) {
    dDead(xy, c, -1);
    return;
  }
  let cy = dCycleOf(id, c, S.tick);
  var pa = textureLoad(posIn, xy, 0);
  var vc = textureLoad(velIn, xy, 0);
  if (cy.ageT == 0) {
    let b = dBirthOf(id, c, u32(cy.cyc));
    if (!b.ok) {
      dDead(xy, c, cy.cyc);
      return;
    }
    let so = dSeedOut${SIM2B.on ? 'R' : ''}(id, b.look);
    // a petal's colour variant rides in velCyc.w as cycle + variant / 8 (the cycle is floor(w))
    dStore(xy, c, vec4<f32>(b.p, 0.0), vec4<f32>(b.v, f32(cy.cyc) + max(b.look, 0.0) * 0.125), 0.0, so);
    return;
  }
  let cycIn = i32(floor(vc.w + 1e-3));
  if (pa.w < 0.0 || cycIn != cy.cyc || cy.ageT >= cy.lifeT) {
    dDead(xy, c, cy.cyc);
    return;
  }
  let look = select(-1.0, round((vc.w - f32(cycIn)) * 8.0), c == 2u);
  let so = dSeedOut${SIM2B.on ? 'R' : ''}(id, look);
  let ts = S.ts;
  let s = dUF(id, 7u);
  let age = f32(cy.ageT) * D_DT;
  let aN = f32(cy.ageT) / f32(cy.lifeT);
  var p = pa.xyz;
  var v = vc.xyz;
  var settledAt = select(-1.0, pa.w - D_SETTLED, pa.w >= D_SETTLED);
  let sf = dSurf(p.xz);
  let h = p.y - sf.x;
  // gust (closed form at this tick), its rising edge and the field's disturbance
  let g = mfGust(p.xz, ts);
  let dG = clamp((g - mfGust(p.xz, ts - 0.15)) / 0.15, 0.0, 1.5);
  let gustEdge = smoothstep(0.10, 0.65, dG);
  var fieldA = 0.0;
  if (P.mode.x > 0.5) {
    fieldA = mfSampleC(p.xz, P.fieldB).w;
  }
  let nearG = 1.0 - smoothstep(1.5, 6.5, h);
  let along = p.x * ${f(C.dirX)} + p.z * ${f(C.dirZ)};
  let liftSig = gustEdge * (0.65 + 0.55 * nearG) + g * 0.25 * max(0.0, sin(along * 0.11 - ts * 0.8 + s * 6.283)) + fieldA * 1.15 * nearG;
  let water = length(sf.yz) >= 0.05;

  // step 2: the camera's slipstream and this tick's impulses (zero when off or with none stamped)
  let wk = dWake(p);
  let kick = dImpulse(p) * dPick(c, D_WAKE);
  if (settledAt >= 0.0) {
    // settled: a gust edge, a disturbance, the camera's wake or an impulse lifts it again; on the stream it floats;
    // on the turf it rests, then fades
    if (wk.w > 0.10) {
      // Neon r3: the passing lens flips it up and tosses it aside
      settledAt = -1.0;
      v = vec3<f32>(0.0, mix(1.8, 3.0, s), 0.0) + dWakeOut(p) * 2.5 + kick;
    } else if (gustEdge + fieldA > 0.55 || dot(kick, kick) > 0.16) {
      settledAt = -1.0;
      v = vec3<f32>(0.0, mix(1.1, 1.8, s), 0.0) + kick;
    } else if (water) {
      p = vec3<f32>(p.x + sf.y * 0.85 * D_DT, 0.0, p.z + sf.z * 0.85 * D_DT);
      p.y = dSurf(p.xz).x + 0.025;
      dStore(xy, c, vec4<f32>(p, D_SETTLED + settledAt), vec4<f32>(0.0, 0.0, 0.0, vc.w), 2.0 + aN, so);
      return;
    } else {
      let restT = mix(${f(S.restLo)}, ${f(S.restHi)}, s);
      let rp = (age - settledAt) / restT;
      if (rp >= 1.0) {
        dDead(xy, c, cy.cyc);
        return;
      }
      dStore(xy, c, vec4<f32>(p, D_SETTLED + settledAt), vec4<f32>(0.0, 0.0, 0.0, vc.w), 2.0 + max(rp, aN), so);
      return;
    }
  }

  let wd = dWindDir(p.xz, ts);
  let wMul = 0.35 + 1.65 * smoothstep(0.08, 0.90, g);
  var goal = vec3<f32>(wd.x, 0.0, wd.y) * (dPick(c, D_WIND) * wMul);
  goal += dCurl(p, ts, wd) * (dPick(c, D_CURL) * (0.70 + 0.90 * g));
  goal.y += dPick(c, D_LIFT) * liftSig - mix(dPick(c, D_FALL_LO), dPick(c, D_FALL_HI), s);
  // soft ceiling above 8.5 m over the surface
  goal.y -= smoothstep(7.0, 8.5, h) * 1.5;
  let fl = dPick(c, D_FLUT);
  if (fl > 0.0) {
    let ph = ts * mix(dPick(c, D_FLUT_LO), dPick(c, D_FLUT_HI), s) + s * 37.0;
    if (c == 3u) {
      goal.y += sin(ph) * fl;
    } else {
      let side = vec3<f32>(-wd.y, 0.0, wd.x);
      goal += side * (cos(ph) * fl) + vec3<f32>(0.0, 0.3 * fl * sin(ph * 2.0), 0.0);
    }
  }
  v = mix(v, goal, 1.0 - exp(-dPick(c, D_DRAG) * D_DT));
  // the wake as an acceleration, the impulse as one kick (a settled one that just lifted already got it)
  v += wk.xyz * (dPick(c, D_WAKE) * D_DT) + select(kick, vec3<f32>(0.0), pa.w >= D_SETTLED);
  let sp = length(v);
  if (sp > 14.0) {
    v *= 14.0 / sp;
  }
  p += v * D_DT;

  // contact: over the void everything falls free; petals and leaves settle; pollen and fluff float over a soft floor
  let sf2 = dSurf(p.xz);
  if (sf2.w < 0.1) {
    if (p.y < sf2.x - 8.0) {
      dDead(xy, c, cy.cyc);
      return;
    }
  } else if (c == 1u || c == 2u) {
    let rest = select(0.03, 0.035, c == 1u);
    if (p.y < sf2.x + rest) {
      p.y = sf2.x + select(rest, 0.025, length(sf2.yz) >= 0.05);
      dStore(xy, c, vec4<f32>(p, D_SETTLED + age), vec4<f32>(0.0, 0.0, 0.0, vc.w), 2.0 + aN, so);
      return;
    }
  } else {
    let floorH = select(0.18, 0.12, c == 3u);
    if (p.y < sf2.x + floorH) {
      p.y = sf2.x + floorH;
      v.y = abs(v.y) * 0.3 + 0.04;
    }
  }
  // Neon r4: pollen under an oak crown (within R x scale, R = camVel.w, Neon's 9.5; below 5.5 m over the surface)
  // counts as in a canopy shaft. The weight (1 inside 0.79 R, 0 past R; no pop at the edge) rides in the display
  // state, 8 levels: state = age + 2 k (k 0..8; pollen never settles, so the render reads k = floor(state / 2) for
  // class 0 only)
  var stOut = aN;
  if (c == 0u && S.camVel.w > 0.0) {
    let h2 = p.y - sf2.x;
    if (h2 < 5.5) {
      var cw = 0.0;
      let nT = u32(P.mode.z);
      let cR = S.camVel.w;
      for (var ti = 0u; ti < nT; ti++) {
        let tr = P.trees[ti];
        let dn = length(p.xz - tr.xz) / max(tr.w, 0.1);
        cw = max(cw, 1.0 - smoothstep(cR * 0.79, cR, dn));
      }
      cw *= 1.0 - smoothstep(4.5, 5.5, h2);
      stOut = aN + 2.0 * round(cw * 8.0);
    }
  }
  dStore(xy, c, vec4<f32>(p, age), vec4<f32>(v, vc.w), stOut, so);
}
`;
