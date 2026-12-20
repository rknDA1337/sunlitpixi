import { MF_GUST_WGSL } from './meadowFieldWgsl';

/**
 * vista-11 (WP-2C): the WGSL of the GPU boid flocks (one compute module, entry points bReset and bStep).
 * Frozen contract v1 (docs/goalA/gpusim-contract.md): phase 1, zone meadow, scene clock, fixed 1/60 s ticks.
 *
 * State (rgba32float, ping-pong pairs, read with textureLoad):
 *   pos = (x, y, z, round(flapAmp x 1000) + flapPhase)   vel = (vx, vy, vz, bank rad)
 * Display (rgba16float, nearest; the render bit reads them with sampleXDirect at texel centres):
 *   disp0 = (pos - anchor, flap = sin(2 pi phase) x amp)  disp1 = (vel, bank)
 * The anchor is the camera at the frame's encode (half floats keep ~mm steps near the lens).
 *
 * Flocks (params): each owns an id range, a home (centre + slow closed-form wander), a radius, a kind (0 kettle:
 * circles a thermal column and swings in altitude; 1 roam: homes in on the wandering centre, a slow wheel inside)
 * and a cruise speed. Rules per bird and tick: separation from every bird, alignment + cohesion with its own flock,
 * home, altitude swing, the closed-form meadow gust mfGust (push + lift; the flocks fly outside the field footprint,
 * so no field texture), personal wander, keep-out spheres (windmill, portal, castles), a floor over the island
 * (terrain + trees), the camera (a 14 m push and the soft 12 deg hero cone). Flap when climbing, slow or pushing,
 * glide otherwise; bank into the turn from the lateral acceleration.
 * No backtick may appear inside these strings.
 */

/** Texture width of the state and display grids (ids row-major). */
export const BOID_W = 64;
export const BOID_MAX_FLOCKS = 8;
export const BOID_MAX_OBST = 8;
/** Floor grid cells per side (over the meadow field footprint). */
export const BOID_FLOOR_N = 16;
/** Params floats: info, floorB, wind (3 vec4) + flockA/B/C + obst (4 x 8 vec4) + floor (16 x 16 / 4 vec4). */
export const BOID_PARAM_FLOATS = 12 + 4 * BOID_MAX_FLOCKS * 3 + 4 * BOID_MAX_OBST + BOID_FLOOR_N * BOID_FLOOR_N;
/** Bytes of one step slot the shader sees (tick, ts, seed, pad, camPos, camFwd, anchor). */
export const BOID_STEP_BIND = 64;
/** Offsets (floats) into the params array. */
export const BOID_P = {
  info: 0,
  floorB: 4,
  wind: 8,
  flockA: 12,
  flockB: 12 + 4 * BOID_MAX_FLOCKS,
  flockC: 12 + 8 * BOID_MAX_FLOCKS,
  obst: 12 + 12 * BOID_MAX_FLOCKS,
  floor: 12 + 12 * BOID_MAX_FLOCKS + 4 * BOID_MAX_OBST,
} as const;

/** Behaviour constants (m, m/s2). */
export const BOID_SIM = {
  warmTicks: 360,
  sepR: 2.2,
  nbR: 9,
  kSep: 2.2,
  kAli: 0.9,
  kCoh: 0.16,
  camR: 14,
  maxAcc: 14,
} as const;

const f = (v: number): string => {
  const s = v.toFixed(5);
  return s.includes('.') ? s : `${s}.0`;
};

export const BOIDS_SIM_WGSL = /* wgsl */ `
${MF_GUST_WGSL}
struct BParams {
  info: vec4<f32>,   // bird count N, flock count, obstacle count, debug (1 = closed-form circles)
  floorB: vec4<f32>, // floor grid origin x, z, 1 / cell m, cells per side
  wind: vec4<f32>,   // wind dir x, z, push m/s2 per gust unit, lift m/s2 per gust unit
  flockA: array<vec4<f32>, ${BOID_MAX_FLOCKS}>, // home centre xyz, radius m
  flockB: array<vec4<f32>, ${BOID_MAX_FLOCKS}>, // id start, id end, kind (0 kettle, 1 roam), cruise m/s
  flockC: array<vec4<f32>, ${BOID_MAX_FLOCKS}>, // wander amplitude xyz m, altitude swing m
  obst: array<vec4<f32>, ${BOID_MAX_OBST}>,     // keep-out sphere centre xyz, radius m
  floorY: array<vec4<f32>, ${(BOID_FLOOR_N * BOID_FLOOR_N) / 4}>, // floor heights m (4 per vec4), -1000 = none
}
struct BStep {
  tick: i32,
  ts: f32,
  seed: u32,
  pad: u32,
  camPos: vec4<f32>, // camera at this tick; w = hero-window weight 0..1
  camFwd: vec4<f32>, // camera forward
  anchor: vec4<f32>, // display anchor xyz
}
@group(0) @binding(0) var<uniform> P: BParams;
@group(0) @binding(1) var<uniform> S: BStep;
@group(0) @binding(2) var posIn: texture_2d<f32>;
@group(0) @binding(3) var velIn: texture_2d<f32>;
@group(0) @binding(4) var posOut: texture_storage_2d<rgba32float, write>;
@group(0) @binding(5) var velOut: texture_storage_2d<rgba32float, write>;
@group(0) @binding(6) var disp0: texture_storage_2d<rgba16float, write>;
@group(0) @binding(7) var disp1: texture_storage_2d<rgba16float, write>;

const B_DT: f32 = 1.0 / 60.0;
const B_W: u32 = ${BOID_W}u;
const B_TAU: f32 = 6.2831853;
const B_SEP_R2: f32 = ${f(BOID_SIM.sepR * BOID_SIM.sepR)};
const B_NB_R2: f32 = ${f(BOID_SIM.nbR * BOID_SIM.nbR)};
const B_K_SEP: f32 = ${f(BOID_SIM.kSep)};
const B_K_ALI: f32 = ${f(BOID_SIM.kAli)};
const B_K_COH: f32 = ${f(BOID_SIM.kCoh)};
const B_CAM_R: f32 = ${f(BOID_SIM.camR)};
const B_MAX_ACC: f32 = ${f(BOID_SIM.maxAcc)};

fn bXY(id: u32) -> vec2<i32> {
  return vec2<i32>(i32(id % B_W), i32(id / B_W));
}
// uniform 0..1 per (bird, key, seed): fixed for a bird's life
fn bU(id: u32, k: u32) -> f32 {
  return f32(mfPcg(id * 9781u + k * 6271u + S.seed * 26699u + 17u) >> 8u) / 16777216.0;
}
fn bSafeN(v: vec3<f32>) -> vec3<f32> {
  let l = length(v);
  return select(vec3<f32>(0.0), v / max(l, 1e-4), l > 1e-4);
}
fn bFlock(id: u32) -> u32 {
  let fid = f32(id);
  let n = min(u32(P.info.y), ${BOID_MAX_FLOCKS}u);
  for (var k = 0u; k < n; k++) {
    if (fid < P.flockB[k].y) {
      return k;
    }
  }
  return max(n, 1u) - 1u;
}
// the flock's home at scene time t: centre + slow closed-form wander (periods 90-135 s)
fn bCentre(k: u32, t: f32) -> vec3<f32> {
  let fk = f32(k);
  let w = vec3<f32>(sin(t * 0.071 + fk * 1.7), sin(t * 0.053 + fk * 2.3), sin(t * 0.047 + fk * 0.9 + 1.0));
  return P.flockA[k].xyz + P.flockC[k].xyz * w;
}
fn bFloorAt(i: u32, j: u32) -> f32 {
  let k = j * ${BOID_FLOOR_N}u + i;
  let v = P.floorY[k / 4u];
  return v[k % 4u];
}
// floor height (terrain + trees + clearance) over the island; -1000 outside the grid (open sky over the cloud sea)
fn bFloor(xz: vec2<f32>) -> f32 {
  let n = P.floorB.w;
  let g = (xz - P.floorB.xy) * P.floorB.z - vec2<f32>(0.5);
  if (any(g < vec2<f32>(-0.5)) || any(g > vec2<f32>(n - 0.5))) {
    return -1000.0;
  }
  let gc = clamp(g, vec2<f32>(0.0), vec2<f32>(n - 1.0));
  let fl = floor(gc);
  let i0 = vec2<u32>(fl);
  let i1 = min(i0 + vec2<u32>(1u), vec2<u32>(u32(n) - 1u));
  let fr = gc - fl;
  let a = mix(bFloorAt(i0.x, i0.y), bFloorAt(i1.x, i0.y), fr.x);
  let b = mix(bFloorAt(i0.x, i1.y), bFloorAt(i1.x, i1.y), fr.x);
  return mix(a, b, fr.y);
}
fn bWrite(id: u32, p: vec3<f32>, v: vec3<f32>, amp: f32, ph: f32, bank: f32) {
  let xy = bXY(id);
  let a = clamp(amp, 0.0, 1.0);
  let phw = fract(ph);
  textureStore(posOut, xy, vec4<f32>(p, floor(a * 1000.0 + 0.5) + min(phw, 0.999)));
  textureStore(velOut, xy, vec4<f32>(v, bank));
  textureStore(disp0, xy, vec4<f32>(p - S.anchor.xyz, sin(phw * B_TAU) * a));
  textureStore(disp1, xy, vec4<f32>(v, bank));
}
// a bird on its home circle (reset, debug, runaway guard)
fn bHome(id: u32, k: u32, t: f32) {
  let A = P.flockA[k];
  let B = P.flockB[k];
  let C = P.flockC[k];
  let c = bCentre(k, t);
  let ang = bU(id, 1u) * B_TAU;
  let r = A.w * (0.35 + 0.65 * sqrt(bU(id, 2u)));
  let p = c + vec3<f32>(cos(ang) * r, (bU(id, 3u) - 0.5) * 1.2 * max(C.w, 2.0), sin(ang) * r);
  let dir = select(-1.0, 1.0, (k & 1u) == 0u);
  let v = vec3<f32>(-sin(ang), 0.0, cos(ang)) * dir * B.w * (0.85 + 0.3 * bU(id, 4u));
  bWrite(id, p, v, 0.3, bU(id, 5u), 0.0);
}
// debug: closed-form circles (the read path proof; no flocking)
fn bDebug(id: u32, k: u32, t: f32) {
  let A = P.flockA[k];
  let B = P.flockB[k];
  let c = P.flockA[k].xyz;
  let dir = select(-1.0, 1.0, (k & 1u) == 0u);
  let r = A.w * (0.4 + 0.6 * bU(id, 2u));
  let ang = bU(id, 1u) * B_TAU + dir * t * B.w / max(r, 1.0);
  let p = c + vec3<f32>(cos(ang) * r, (bU(id, 3u) - 0.5) * 6.0, sin(ang) * r);
  let v = vec3<f32>(-sin(ang), 0.0, cos(ang)) * dir * B.w;
  bWrite(id, p, v, 1.0, fract(t * 2.5 + bU(id, 5u)), 0.3 * dir);
}

@compute @workgroup_size(64)
fn bReset(@builtin(global_invocation_id) gid: vec3<u32>) {
  let id = gid.x;
  if (id >= u32(P.info.x)) {
    return;
  }
  bHome(id, bFlock(id), S.ts);
}

@compute @workgroup_size(64)
fn bStep(@builtin(global_invocation_id) gid: vec3<u32>) {
  let id = gid.x;
  let n = u32(P.info.x);
  if (id >= n) {
    return;
  }
  let k = bFlock(id);
  let t = S.ts;
  if (P.info.w > 0.5) {
    bDebug(id, k, t);
    return;
  }
  let xy = bXY(id);
  let s0 = textureLoad(posIn, xy, 0);
  let s1 = textureLoad(velIn, xy, 0);
  var p = s0.xyz;
  var v = s1.xyz;
  var amp = floor(s0.w) * 0.001;
  var ph = fract(s0.w);
  var bank = s1.w;
  let A = P.flockA[k];
  let B = P.flockB[k];
  let C = P.flockC[k];
  let c = bCentre(k, t);
  let hA = bU(id, 11u);
  let hB = bU(id, 12u);

  // neighbours: separation from every bird; alignment and cohesion within the own flock
  var sep = vec3<f32>(0.0);
  var ali = vec3<f32>(0.0);
  var coh = vec3<f32>(0.0);
  var cnt = 0.0;
  for (var j = 0u; j < n; j++) {
    if (j == id) {
      continue;
    }
    let jxy = bXY(j);
    let q = textureLoad(posIn, jxy, 0).xyz;
    let d = p - q;
    let r2 = dot(d, d);
    if (r2 < B_SEP_R2) {
      sep += d / max(r2, 0.05);
    }
    let fj = f32(j);
    if (fj >= B.x && fj < B.y && r2 < B_NB_R2) {
      ali += textureLoad(velIn, jxy, 0).xyz;
      coh += q;
      cnt += 1.0;
    }
  }
  var acc = sep * B_K_SEP;
  if (cnt > 0.5) {
    acc += (ali / cnt - v) * B_K_ALI + (coh / cnt - p) * B_K_COH;
  }

  // home
  let cruise = B.w * (0.9 + 0.2 * hA);
  let h = p.xz - c.xz;
  let hd = length(h);
  let hn = select(vec2<f32>(1.0, 0.0), h / max(hd, 1e-3), hd > 1e-3);
  let dir = select(-1.0, 1.0, (k & 1u) == 0u);
  let tng = vec2<f32>(-hn.y, hn.x) * dir;
  if (B.z < 0.5) {
    // kettle: circle the thermal column near the flock radius (each bird its own ring)
    let rr = A.w * (0.55 + 0.45 * hB);
    let want = tng * cruise - hn * clamp((hd - rr) * 0.35, -4.0, 6.0);
    let dv = (want - v.xz) * 0.55;
    acc += vec3<f32>(dv.x, 0.0, dv.y);
  } else {
    // roam: home in on the wandering centre beyond the radius, a slow wheel inside it
    let pull = -hn * smoothstep(A.w * 0.4, A.w * 1.4, hd) * 2.4 + tng * 0.5;
    acc += vec3<f32>(pull.x, 0.0, pull.y);
  }
  // altitude: a slow personal swing around the home height (climb = flap, sink = glide)
  let ty = c.y + C.w * sin(t * (0.21 + 0.12 * hB) + hA * B_TAU);
  acc.y += clamp((ty - p.y) * 0.22 - v.y * 0.5, -2.5, 2.5);
  // the meadow gust (closed form, scene clock): push along the wind and lift
  let g = mfGust(p.xz, t);
  acc += vec3<f32>(P.wind.x * g * P.wind.z, g * P.wind.w, P.wind.y * g * P.wind.z);
  // personal wander
  let wt = t * (0.35 + 0.2 * hA) + hB * 50.0;
  acc += vec3<f32>(sin(wt * 1.3 + hA * 9.0), sin(wt * 0.9 + hB * 7.0) * 0.4, cos(wt * 1.1 + hA * 5.0)) * 0.9;
  // keep-out spheres
  let nObst = min(u32(P.info.z), ${BOID_MAX_OBST}u);
  for (var o = 0u; o < nObst; o++) {
    let ob = P.obst[o];
    let d = p - ob.xyz;
    let r = length(d);
    let m = ob.w + 6.0;
    if (r < m) {
      acc += bSafeN(d + vec3<f32>(0.0, 0.01, 0.0)) * (m - r) * 1.6;
    }
  }
  // floor over the island
  let fy = bFloor(p.xz);
  if (p.y < fy + 3.0) {
    acc.y += (fy + 3.0 - p.y) * 2.5 + max(-v.y, 0.0) * 1.5;
  }
  // the camera: a push out of a 14 m ball, and out of the soft 12 deg centre cone in hero windows
  let dc = p - S.camPos.xyz;
  let rc = length(dc);
  if (rc < B_CAM_R) {
    acc += bSafeN(dc + vec3<f32>(0.0, 0.01, 0.0)) * (B_CAM_R - rc) * 1.1;
  }
  if (S.camPos.w > 0.001) {
    let along = dot(dc, S.camFwd.xyz);
    if (along > 0.0) {
      let perp = dc - S.camFwd.xyz * along;
      let pl = length(perp);
      if (pl < along * 0.2126) {
        let pn = select(vec3<f32>(0.0, 1.0, 0.0), perp / max(pl, 1e-3), pl > 1e-3);
        acc += pn * S.camPos.w * 7.0;
      }
    }
  }

  // integrate (accel and speed clamped; no zero normalize)
  let al = length(acc);
  if (al > B_MAX_ACC) {
    acc *= B_MAX_ACC / al;
  }
  v += acc * B_DT;
  v.y = clamp(v.y, -4.5, 3.5);
  let sp = length(v);
  let spC = clamp(sp, cruise * 0.6, cruise * 1.5);
  v = select(vec3<f32>(tng.x, 0.0, tng.y) * cruise, v * (spC / max(sp, 1e-3)), sp > 1e-3);
  p += v * B_DT;

  // bank into the turn: the lateral acceleration (right of the heading) as a coordinated-turn angle
  let fw = bSafeN(v);
  let rgt = bSafeN(vec3<f32>(-fw.z, 0.0, fw.x));
  let latA = dot(acc, rgt);
  let bankT = clamp(atan(latA / 9.81) * 1.5, -1.05, 1.05);
  bank = mix(bank, bankT, 0.05);
  // flap when climbing, slow or pushing; glide otherwise (rare short bursts while gliding)
  let climb = smoothstep(0.15, 1.2, v.y);
  let slow = 1.0 - smoothstep(cruise * 0.7, cruise * 0.95, length(v));
  let push = smoothstep(0.6, 2.5, dot(acc, fw));
  let burst = step(0.86, fract(sin((floor(t * 0.4 + hA * 7.0) + hB * 13.0) * 12.9898) * 43758.5453));
  let ampT = clamp(max(max(climb, slow), max(push, burst)), 0.0, 1.0);
  amp += (ampT - amp) * select(0.012, 0.045, ampT > amp);
  ph = fract(ph + (2.3 + hB) * B_DT * (0.35 + 0.65 * amp));

  // runaway guard (a bird far from home, or a non-finite state): back on its home circle
  let away = distance(p, c);
  if (!(away < 400.0) || !(abs(bank) < 2.0)) {
    bHome(id, k, t);
    return;
  }
  bWrite(id, p, v, amp, ph, bank);
}
`;
