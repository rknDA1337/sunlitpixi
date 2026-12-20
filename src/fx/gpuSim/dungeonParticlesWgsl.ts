/**
 * fire-13 (wave 13, owner plan WP-2D.3): the compute module of the GPU dungeon particles. Owner: fire-13 (a `dungeon*`
 * file in sim-10's folder, by the wave-13 team map). No backtick may appear inside these WGSL strings.
 *
 * Classes (id ranges; ember ids hold the sparks): 0 brazier embers, 1 rare bloom sparks (from the same braziers),
 * 2 arcane dust (vestibule, stair, nave, sanctum), 3 exit-portal sparks (the vestibule), 4 meadow-arch sparks.
 * Life cycles are closed form in (id, tick): a period per id (with a phase), a life per (id, cycle), births from
 * hashes of (id, cycle, seed). A particle is (re)born on the first tick of its cycle; after a reset it is born
 * pre-aged (dust in place, embers moved along their rise), so a short warm-up gives a full room at once.
 * Forces: buoyancy + cooling + curl noise (embers), lazy curl drift + brazier updraft (dust), the camera's wake
 * (camAt per tick), the portal beat (a vortex and a gush through the exit portal, suction into the meadow arch), the
 * chest finale (a gathering spiral from the chest beat, then a shockwave ring from the burst that lights the motes it
 * passes), and the scheduler impulses (kind 2 also lights them).
 * Display (rgba16float): disp0 = (position - anchor, state: -1 dead, else age/life x 0.98 + 2 x glow step 0..7),
 * disp1 = (velocity, class + 0.01 + seed x 0.98). The anchor is the frame's camera (in the particle's zone) or a fixed
 * point at the portal through which that zone is seen.
 */

/** Grid width of the state and display textures; the height is count / FIRE_W. */
export const FIRE_W = 128;
/** Fixed class sizes (ids): embers + sparks (8 braziers x 192), exit sparks, arch sparks. Dust takes the rest. */
export const FIRE_FIXED = { embers: 1536, exit: 512, arch: 1024 } as const;
/** Warm-up ticks: >= the longest ember / spark period (4.9 s); the dust is born pre-aged. */
export const FIRE_WARM = 300;
/** Floats of the params uniform (30 vec4). */
export const FIRE_PARAM_FLOATS = 30 * 4;
/** Impulses per tick the shader reads. */
export const FIRE_IMPULSES = 4;
/** Bytes the shader sees per step slot (FStep: 112 + 2 vec4 per impulse = 240 <= 256). */
export const FIRE_STEP_BIND = 112 + FIRE_IMPULSES * 32;

/** Id bounds [nE embers end, nD dust end, nX exit sparks end, N]; shared by the compute and the render bit. */
export function fireBounds(n: number): [number, number, number, number] {
  const nE = FIRE_FIXED.embers;
  const nD = n - FIRE_FIXED.exit - FIRE_FIXED.arch;
  return [nE, nD, nD + FIRE_FIXED.exit, n];
}

export const FIRE_SIM_WGSL = /* wgsl */ `
struct FParams {
  info: vec4<f32>,   // nE (embers + sparks end), nD (dust end), nX (exit sparks end), N
  mode: vec4<f32>,   // debug, ember ceiling y (world), nave floor y (world), 0
  brz: array<vec4<f32>, 8>,  // brazier flame base (world xyz), w = side (+1: the room lies toward +x)
  zMin: array<vec4<f32>, 4>, // dust zone boxes: world min xyz, w = cumulative share
  zMax: array<vec4<f32>, 4>, // world max xyz, w = 0
  exitO: vec4<f32>,  // exit portal outline base centre (world)
  exitN: vec4<f32>,  // exit portal normal into the hall (unit)
  archO: vec4<f32>,  // meadow arch outline base centre (world)
  archN: vec4<f32>,  // meadow arch normal toward the meadow (unit)
  shape: vec4<f32>,  // outline: half width, spring, radius, length
  chest: vec4<f32>,  // chest burst centre (world)
  sh: array<vec4<f32>, 4>, // nave window shafts: bottom centre (world xyz), w = 1 if the shaft exists
  shAx: vec4<f32>,   // shared shaft axis bottom -> top (unit xyz), w = length
  shR: vec4<f32>,    // mean radius at the bottom, at the top, 0, 0
}
struct FStep {
  tick: i32,
  ts: f32,
  seed: u32,
  nImp: u32,
  camPos: vec4<f32>, // w = speed (m/s)
  camVel: vec4<f32>,
  beat: vec4<f32>,   // since the portal, chest and burst beats (s; -1e4 = none), 0
  rate: vec4<f32>,   // birth share: arch sparks, exit sparks, embers, dust (0..1)
  anchorD: vec4<f32>, // display anchor of the dungeon classes
  anchorM: vec4<f32>, // display anchor of the meadow-arch sparks
  imp: array<vec4<f32>, ${FIRE_IMPULSES * 2}>, // per impulse: (centre xyz, radius m), (strength m/s, kind, 0, 0)
}
@group(0) @binding(0) var<uniform> P: FParams;
@group(0) @binding(1) var<uniform> S: FStep;
@group(0) @binding(2) var posIn: texture_2d<f32>;
@group(0) @binding(3) var velIn: texture_2d<f32>;
@group(0) @binding(4) var posOut: texture_storage_2d<rgba32float, write>;
@group(0) @binding(5) var velOut: texture_storage_2d<rgba32float, write>;
@group(0) @binding(6) var disp0: texture_storage_2d<rgba16float, write>;
@group(0) @binding(7) var disp1: texture_storage_2d<rgba16float, write>;

const F_DT: f32 = 1.0 / 60.0;
const F_W: u32 = ${FIRE_W}u;
const F_UP = vec3<f32>(0.0, 1.0, 0.0);

fn fHash(a: u32) -> u32 {
  var x = a;
  x = x ^ (x >> 16u);
  x = x * 0x7feb352du;
  x = x ^ (x >> 15u);
  x = x * 0x846ca68bu;
  x = x ^ (x >> 16u);
  return x;
}
fn fRnd(id: u32, k: u32, salt: u32) -> f32 {
  let h = fHash((id * 0x9e3779b1u) ^ fHash(k * 0x85ebca77u + salt * 0xc2b2ae3du + S.seed));
  return f32(h >> 8u) / 16777216.0;
}
// 0..1: how lit a nave spot is (near a brazier flame, or in / beside a window shaft)
fn fNaveLight(p: vec3<f32>) -> f32 {
  var w = 0.0;
  for (var k = 0u; k < 8u; k++) {
    w = max(w, 1.0 - smoothstep(1.5, 4.5, length(p - P.brz[k].xyz)));
  }
  let ax = P.shAx.xyz;
  for (var k = 0u; k < 4u; k++) {
    if (P.sh[k].w > 0.5) {
      let rel = p - P.sh[k].xyz;
      let t = clamp(dot(rel, ax) / P.shAx.w, 0.0, 1.0);
      let r = length(rel - ax * (t * P.shAx.w));
      let R = mix(P.shR.x, P.shR.y, t);
      w = max(w, 1.0 - smoothstep(R * 0.8, R * 2.0, r));
    }
  }
  return w;
}
// curl of a sum of plane-wave potentials: divergence-free, smooth, about unit size
fn fCurl(p: vec3<f32>, t: f32) -> vec3<f32> {
  let A = vec3<f32>(0.83, 1.31, 0.57);
  let B = vec3<f32>(-1.17, 0.49, 1.03);
  let C = vec3<f32>(0.61, -0.97, 1.29);
  let ca = cos(dot(A, p) + t * 0.71);
  let cb = cos(dot(B, p) + t * 0.53 + 1.7);
  let cc = cos(dot(C, p) + t * 0.89 + 4.1);
  var r = vec3<f32>(C.y * cc - B.z * cb, A.z * ca - C.x * cc, B.x * cb - A.y * ca);
  let q = p * 2.31 + vec3<f32>(5.1, 2.3, 7.7);
  let da = cos(dot(B, q) - t * 1.13);
  let db = cos(dot(C, q) + t * 0.97 + 2.9);
  let dc = cos(dot(A, q) - t * 1.31 + 0.6);
  r += 0.45 * vec3<f32>(A.y * dc - C.z * db, B.z * da - A.x * dc, C.x * db - B.y * da);
  return r * 0.62;
}
fn fClass(id: u32) -> u32 {
  if (f32(id) < P.info.x) {
    return select(0u, 1u, fRnd(id, 0u, 9u) < 0.08);
  }
  if (f32(id) < P.info.y) {
    return 2u;
  }
  if (f32(id) < P.info.z) {
    return 3u;
  }
  return 4u;
}
// a point on the portal outline (left jamb, the round head, the right jamb) in the portal plane: (x, y, inward x, inward y)
fn fOutline(u: f32) -> vec4<f32> {
  let hw = P.shape.x;
  let sp = P.shape.y;
  let rr = P.shape.z;
  let s = u * P.shape.w;
  if (s < sp) {
    return vec4<f32>(-hw, s, 1.0, 0.0);
  }
  let arc = 3.14159265 * rr;
  if (s < sp + arc) {
    let th = (s - sp) / rr;
    let pt = vec2<f32>(-rr * cos(th), sp + rr * sin(th));
    return vec4<f32>(pt, cos(th), -sin(th));
  }
  return vec4<f32>(hw, sp - (s - sp - arc), -1.0, 0.0);
}
// the shockwave of the chest burst and the finale swirl: returns the velocity change of this tick, the glow in .w
fn fFinale(p: vec3<f32>, v: vec3<f32>, gain: f32) -> vec4<f32> {
  let sc = S.beat.y;
  let sb = S.beat.z;
  var dv = vec3<f32>(0.0);
  var glow = 0.0;
  if (sc < -100.0 && sb < -100.0) {
    return vec4<f32>(dv, glow);
  }
  let c = P.chest.xyz;
  let rel = p - c;
  let rh = max(length(rel.xz), 0.25);
  let tang = vec3<f32>(-rel.z, 0.0, rel.x) / rh;
  let inw = vec3<f32>(-rel.x, 0.0, -rel.z) / rh;
  let reach = 1.0 - smoothstep(4.5, 13.0, rh);
  // the gathering spiral (chest beat -> burst): round the chest, a little in and up
  if (sc >= 0.0 && sb < 0.0) {
    let g = smoothstep(0.0, 2.0, sc) * reach;
    let tv = tang * (1.9 * g) + inw * (0.45 * g) + F_UP * (0.35 * g);
    dv += (tv - v) * (g * (1.0 - exp(-3.2 * F_DT)));
  }
  // the burst: a ring front from the chest (fast, then slowing), radial kick + lift, and the swirl that lingers
  if (sb >= 0.0 && sb < 4.0) {
    let R = 15.0 * (1.0 - exp(-sb / 0.75));
    let d3 = max(length(rel), 0.2);
    let front = exp(-pow((d3 - R) / 1.25, 2.0)) * exp(-sb / 1.8);
    dv += (rel / d3 + F_UP * 0.4) * (front * 62.0 * F_DT * gain);
    glow = front;
    let s2 = exp(-sb / 2.4) * reach;
    let tv = tang * (1.2 * s2);
    dv += (tv - v) * (s2 * 0.5 * (1.0 - exp(-2.0 * F_DT)));
  }
  return vec4<f32>(dv, glow);
}
// the camera's wake: push aside across its motion, drag a little along (camAt per tick)
fn fWake(p: vec3<f32>, gain: f32) -> vec3<f32> {
  let spd = S.camPos.w;
  if (spd < 0.4) {
    return vec3<f32>(0.0);
  }
  let rel = p - S.camPos.xyz;
  let d2 = dot(rel, rel);
  if (d2 > 9.0) {
    return vec3<f32>(0.0);
  }
  let vh = S.camVel.xyz / spd;
  let perp = rel - vh * dot(rel, vh);
  let pl = max(length(perp), 0.05);
  let f = exp(-d2 / 1.4) * min(spd, 7.0);
  return (perp / pl * 1.6 + vh * 0.7) * (f * gain * F_DT * 3.0);
}
fn fImpulses(p: vec3<f32>) -> vec4<f32> {
  var dv = vec3<f32>(0.0);
  var glow = 0.0;
  let n = min(S.nImp, ${FIRE_IMPULSES}u);
  for (var j = 0u; j < n; j++) {
    let a = S.imp[j * 2u];
    let b = S.imp[j * 2u + 1u];
    let rel = p - a.xyz;
    let d = max(length(rel), 0.05);
    if (d < a.w) {
      let w = 1.0 - d / a.w;
      dv += (rel / d + F_UP * 0.3) * (b.x * w);
      if (b.y > 1.5) {
        glow = max(glow, w);
      }
    }
  }
  return vec4<f32>(dv, glow);
}

@compute @workgroup_size(64)
fn fReset(@builtin(global_invocation_id) gid: vec3<u32>) {
  let id = gid.x;
  if (f32(id) >= P.info.w) {
    return;
  }
  let tx = vec2<i32>(i32(id % F_W), i32(id / F_W));
  textureStore(posOut, tx, vec4<f32>(0.0, 0.0, 0.0, -1.0e9));
  textureStore(velOut, tx, vec4<f32>(0.0, 0.0, 0.0, -1.0));
  textureStore(disp0, tx, vec4<f32>(0.0, 0.0, 0.0, -1.0));
  textureStore(disp1, tx, vec4<f32>(0.0));
}

@compute @workgroup_size(64)
fn fStep(@builtin(global_invocation_id) gid: vec3<u32>) {
  let id = gid.x;
  if (f32(id) >= P.info.w) {
    return;
  }
  let tx = vec2<i32>(i32(id % F_W), i32(id / F_W));
  var A = textureLoad(posIn, tx, 0);
  var B = textureLoad(velIn, tx, 0);
  let cls = fClass(id);
  let h0 = fRnd(id, 0u, 1u);
  let h1 = fRnd(id, 0u, 2u);
  // period (s) by class
  var Ps = 3.0 + 1.9 * h0; // embers 3.0-4.9 s
  if (cls == 1u) {
    Ps = 1.8 + 1.6 * h0;
  } else if (cls == 2u) {
    Ps = 8.0 + 5.0 * h0;
  } else if (cls >= 3u) {
    Ps = 1.1 + 1.5 * h0;
  }
  let Pt = max(round(Ps * 60.0), 2.0);
  let tf = f32(S.tick) + floor(h1 * Pt);
  let cyc = floor(tf / Pt);
  let ageT = tf - cyc * Pt;
  let ck = bitcast<u32>(i32(cyc));
  let hl = fRnd(id, ck, 3u);
  var Ls = 1.6 + 1.7 * hl;
  if (cls == 1u) {
    Ls = 0.38 + 0.5 * hl;
  } else if (cls == 2u) {
    Ls = Ps - 0.5 - 0.8 * hl;
  } else if (cls >= 3u) {
    Ls = 0.55 + 0.85 * hl;
  }
  let Lt = min(round(Ls * 60.0), Pt - 1.0);
  let ts = S.ts;
  var p = A.xyz;
  var v = B.xyz;
  var glow = max(B.w, 0.0);
  var live = B.w >= 0.0;
  let side = P.brz[id % 8u].w;

  if (A.w != cyc) {
    // birth (on the first tick of the cycle, or pre-aged after a reset)
    let ha = fRnd(id, ck, 4u);
    let hb = fRnd(id, ck, 5u);
    let hc = fRnd(id, ck, 6u);
    let hd = fRnd(id, ck, 7u);
    let aS = ageT / 60.0;
    glow = 0.0;
    live = true;
    if (cls <= 1u) {
      let b = P.brz[id % 8u];
      let ang = ha * 6.2831853;
      let rad = sqrt(hb) * select(0.17, 0.10, cls == 1u);
      p = b.xyz + vec3<f32>(cos(ang) * rad, 0.10 + 0.22 * hc, sin(ang) * rad);
      if (cls == 0u) {
        v = vec3<f32>((hd - 0.5) * 1.2 + side * 0.5, 1.1 + 1.0 * hc, (ha - 0.5) * 1.2);
        live = hd < S.rate.z + 0.001;
        // pre-aged: along a rough rise
        p += v * (aS * 0.75) + vec3<f32>(side * 0.08, 0.25, 0.0) * (aS * aS);
      } else {
        let dir = normalize(vec3<f32>(cos(ang) * 0.62 * hb + side * 0.25, 1.0, sin(ang) * 0.62 * hb));
        v = dir * (2.3 + 1.9 * hd);
        p += v * (aS * 0.6);
      }
    } else if (cls == 2u) {
      // the dust zone is fixed per id (a stable share per room), the spot is fresh per cycle
      let hz = fRnd(id, 0u, 11u);
      var z = 3u;
      if (hz < P.zMin[0].w) {
        z = 0u;
      } else if (hz < P.zMin[1].w) {
        z = 1u;
      } else if (hz < P.zMin[2].w) {
        z = 2u;
      }
      let lo = P.zMin[z].xyz;
      let hi = P.zMax[z].xyz;
      p = vec3<f32>(mix(lo.x, hi.x, ha), mix(lo.y, hi.y, pow(hb, 1.55)), mix(lo.z, hi.z, hc));
      live = hd < S.rate.w + 0.001;
      // lead 17:3x: the nave dust reads as dust catching light, not a starfield. A quarter is born inside the window
      // shafts; the rest thins by up to a half away from the shafts and the braziers (net about -30 %)
      if (z == 2u && P.shAx.w > 0.0) {
        let he = fRnd(id, ck, 8u);
        let k = id % 4u;
        if (he < 0.25 && P.sh[k].w > 0.5) {
          let ax = P.shAx.xyz;
          let t = mix(0.06, 0.82, fRnd(id, ck, 9u));
          let ang = fRnd(id, ck, 10u) * 6.2831853;
          let rr = sqrt(fRnd(id, ck, 12u)) * mix(P.shR.x, P.shR.y, t) * 0.85;
          let ea = normalize(cross(ax, F_UP));
          let eb = cross(ax, ea);
          p = P.sh[k].xyz + ax * (t * P.shAx.w) + (ea * cos(ang) + eb * sin(ang)) * rr;
        } else {
          live = live && fRnd(id, ck, 13u) < mix(0.5, 1.0, fNaveLight(p));
        }
      }
      v = (fCurl(p * 0.38, ts * 0.12) * 0.12);
    } else {
      // portal sparks: on the outline, a little in front of the plane
      let isArch = cls == 4u;
      let O = select(P.exitO.xyz, P.archO.xyz, isArch);
      let N = select(P.exitN.xyz, P.archN.xyz, isArch);
      let R = normalize(cross(F_UP, N));
      let o = fOutline(ha);
      let inw = R * o.z + F_UP * o.w;
      p = O + R * o.x + F_UP * o.y + N * (0.06 + 0.10 * hb) + inw * (0.05 * hc);
      let tangent = cross(N, inw);
      v = inw * (0.18 + 0.25 * hc) + N * (0.12 + 0.35 * hb) + tangent * ((hd - 0.5) * 0.7) + F_UP * 0.15;
      let rate = select(S.rate.y, S.rate.x, isArch);
      live = hd < rate + 0.001;
      // the gush through the exit portal on the portal beat: out into the hall, FASTER than the camera that flies
      // through with it (~9.5 m/s at the plane), so the sparks overtake the lens and stream ahead into the vestibule
      let sp = S.beat.x;
      if (!isArch && sp >= 0.0 && sp < 0.9) {
        let spread = vec3<f32>(hb - 0.5, hc - 0.4, ha - 0.5) * 3.2;
        let camN = clamp(dot(S.camVel.xyz, N), 0.0, 14.0);
        v = N * (camN + 5.0 + 6.0 * hd) + spread + F_UP * 0.35;
        p = O + R * o.x * 0.85 + F_UP * mix(0.6, P.shape.y + 0.9, hc) + N * 0.15;
        live = true;
      }
    }
    if (!live) {
      glow = -1.0;
    }
    A = vec4<f32>(p, cyc);
  } else if (live && ageT < Lt) {
    let a = ageT / max(Lt, 1.0);
    var dv = vec3<f32>(0.0);
    if (cls == 0u) {
      let heat = 1.0 - a;
      let acc = vec3<f32>(side * 0.3, 2.4 * heat * heat - 0.25, 0.0) + fCurl(p * 1.15 + vec3<f32>(0.0, -ts * 0.4, 0.0), ts) * (1.0 + 2.8 * a);
      v = v * exp(-1.15 * F_DT) + acc * F_DT;
      dv += fWake(p, 0.6);
    } else if (cls == 1u) {
      let acc = vec3<f32>(0.0, -3.4, 0.0) + fCurl(p * 1.7, ts * 1.3) * 0.9;
      v = v * exp(-0.55 * F_DT) + acc * F_DT;
    } else if (cls == 2u) {
      let tv = fCurl(p * 0.38, ts * 0.12) * 0.15 + vec3<f32>(0.0, 0.018, 0.0);
      v += (tv - v) * (1.0 - exp(-0.85 * F_DT));
      // the braziers' updraft lifts the motes that pass over a flame
      for (var k = 0u; k < 8u; k++) {
        let d = p - P.brz[k].xyz;
        let hd2 = dot(d.xz, d.xz);
        if (d.y > -0.5 && d.y < 4.5 && hd2 < 2.6) {
          v.y += 1.5 * (1.0 - hd2 / 2.6) * F_DT;
        }
      }
      // the portal beat: a vortex round the exit portal axis that throws the vestibule's motes into the hall
      let sp = S.beat.x;
      if (sp > -1.6 && sp < 7.0) {
        let E = P.exitO.xyz + F_UP * (P.shape.y * 0.8);
        let N = P.exitN.xyz;
        let rel = p - E;
        let along = dot(rel, N);
        let radial = rel - N * along;
        let r = max(length(radial), 0.25);
        let fall = (1.0 - smoothstep(1.2, 5.5, r)) * smoothstep(-1.5, 0.3, along) * exp(-max(along, 0.0) / 7.0);
        let pre = smoothstep(-1.6, 0.0, sp) * step(sp, 0.0);
        let post = step(0.0, sp) * (exp(-sp / 0.45) + 0.55 * exp(-sp / 2.6));
        let tang = cross(N, radial) / r;
        let tv = tang * (2.6 * (0.5 * pre + post)) + N * (3.4 * post * exp(-sp / 0.8)) - radial / r * (0.7 * pre);
        let w = min(1.0, (pre + post) * fall);
        v += (tv - v) * (w * (1.0 - exp(-5.0 * F_DT)));
      }
      // keep to its room: soft walls 0.3 m outside the box
      let hz = fRnd(id, 0u, 11u);
      var z = 3u;
      if (hz < P.zMin[0].w) {
        z = 0u;
      } else if (hz < P.zMin[1].w) {
        z = 1u;
      } else if (hz < P.zMin[2].w) {
        z = 2u;
      }
      let pc = clamp(p, P.zMin[z].xyz - vec3<f32>(0.3), P.zMax[z].xyz + vec3<f32>(0.3));
      v += (pc - p) * (2.5 * F_DT);
      dv += fWake(p, 1.0);
    } else {
      let isArch = cls == 4u;
      let O = select(P.exitO.xyz, P.archO.xyz, isArch);
      let N = select(P.exitN.xyz, P.archN.xyz, isArch);
      let Cc = O + F_UP * (P.shape.y * 0.85);
      let rel = p - Cc;
      let along = dot(rel, N);
      let radial = rel - N * along;
      let r = max(length(radial), 0.3);
      var acc = cross(N, radial) / r * 1.5 + F_UP * 0.32 + fCurl(p * 1.4, ts * 0.9) * 0.55 - N * (along * 0.35);
      // the arch whirls its sparks faster and draws them in as the camera comes to the portal beat
      let sp = S.beat.x;
      if (isArch && sp > -3.5 && sp < 0.4) {
        let pre = smoothstep(-3.5, 0.0, sp);
        acc += (cross(N, radial) / r * 2.6 - radial / r * 0.9 - N * 0.6) * pre;
      }
      v = v * exp(-1.35 * F_DT) + acc * F_DT;
      dv += fWake(p, 0.8);
      // never through the portal plane (the feed quad would hide them): a soft floor 4 cm in front of it
      let gap = along - 0.04;
      if (gap < 0.0) {
        v -= N * min(dot(v, N), 0.0);
        p -= N * gap;
      }
    }
    let fin = fFinale(p, v, select(1.0, 0.6, cls <= 1u));
    let imp = fImpulses(p);
    dv += fin.xyz + imp.xyz * F_DT * 4.0;
    v += dv;
    p += v * F_DT;
    glow = max(glow * exp(-F_DT / 0.45), max(fin.w, imp.w));
    if (cls <= 1u && p.y > P.mode.y) {
      live = false;
    }
    A = vec4<f32>(p, cyc);
  }
  if (!live) {
    glow = -1.0;
  }
  textureStore(posOut, tx, A);
  textureStore(velOut, tx, vec4<f32>(v, glow));
  let anchor = select(S.anchorD.xyz, S.anchorM.xyz, cls == 4u);
  var st = -1.0;
  if (live && ageT < Lt) {
    st = (ageT / max(Lt, 1.0)) * 0.98 + 2.0 * floor(clamp(glow, 0.0, 1.0) * 7.99);
  }
  let s = fRnd(id, ck, 8u);
  textureStore(disp0, tx, vec4<f32>(A.xyz - anchor, st));
  textureStore(disp1, tx, vec4<f32>(v, f32(cls) + 0.01 + s * 0.98));
}
`;
