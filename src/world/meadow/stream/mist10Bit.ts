import { screenSpaceFuncsBit, type ShaderBit } from '@pixi/3d';
import { SUN_DIR } from '../../../look/palette';

/**
 * water-10 step 4 (Neon r5 section 3): the shaders of the wind-blown fall foot (mist10.ts). Two draws replace mist.ts's
 * three (pool, foam heap, spray):
 * - `mistCauldron10Bit`: the boiling impact basin, a draped ellipse over the cloud sea in BLENDED_REFRACTION. It feathers
 *   against the opaque depth (cloud-sea billows, cliff, fall body), so it has no hard intersection line.
 * - `mistPlumes10Bit`: 100 camera-facing mist quads in four populations plus a mistbow ribbon, one transparent draw
 *   (drawn after the blended fall sheet and the cauldron). Every quad's path is integrated in the vertex stage from its
 *   birth to now (8 midpoint steps): the meadow's gust front (the fall's own `ffCliffGust`), and, in the sheltered lee
 *   pocket beside the cliff, a stalled wind and a cliff-thermal updraft that lifts the plumes 6-10 m up the face before
 *   the free stream above the rim hooks them downwind ("sometimes even upwards"), plus a slow eddy. All of it is a closed-form function of
 *   the look clock: no Math.random, the same frame for the same time.
 */

/** The four mist populations (index ranges in uv.x) and the mistbow ribbon (Neon r5 3.3, tuned in r6). */
export const MIST10 = {
  pops: [
    // A: boiling cauldron rollers, B: lee-cliff updraft plumes, C: sheet-peel wind veils, D: the boiling impact crown
    // (Neon r6 fix 2 + 3: smaller, denser, shorter-lived puffs; the fine sunlit motes move to step 4b's compute layer)
    { name: 'A', k0: 0, n: 32, life: [1.8, 2.8], rad: [0.95, 2.35], alpha: [0.66, 0.14], stretch: [1.0, 1.45], updraft: 0.25, sink: -0.35 },
    { name: 'B', k0: 32, n: 32, life: [3.2, 4.6], rad: [0.75, 2.55], alpha: [0.62, 0.1], stretch: [1.0, 1.85], updraft: 1.0, sink: -0.25 },
    { name: 'C', k0: 64, n: 20, life: [1.3, 2.1], rad: [0.55, 1.75], alpha: [0.42, 0.08], stretch: [1.3, 2.3], updraft: 0.75, sink: -0.25 },
    { name: 'D', k0: 84, n: 16, life: [0.9, 1.5], rad: [0.65, 1.35], alpha: [0.82, 0.2], stretch: [1.0, 1.25], updraft: 0.2, sink: -0.45 },
  ],
  /** Quads in the plume mesh (pops A-D). */
  quads: 100,
  /** The mistbow ribbon: uv.x offset, segments, radius and band width (m), peak strength. */
  bow: { u: 128, segments: 28, radius: 4.6, width: 0.95, strength: 0.34 },
  /** Path integration steps (Neon wrote 4; 8 keeps the paths smooth at the long lives, the vertex cost is negligible). */
  steps: 8,
} as const;

const f = (v: number): string => v.toFixed(4);
const SUN = `vec3<f32>(${f(SUN_DIR[0])}, ${f(SUN_DIR[1])}, ${f(SUN_DIR[2])})`;

/** Shared WGSL: the fall's gust (identical to fall10.ts ffCliffGust), the updraft, hashes, value noise, soft cap. */
export const MS_COMMON = /* wgsl */ `
fn msCliffGust(t: f32, alongW: f32) -> f32 {
  let gc = fract((t * 11.5 + 10.0) / 130.0) * 130.0 - 65.0;
  let gd = fract((alongW - gc) / 130.0 + 0.5) * 130.0 - 65.0;
  let gGlob = exp(-(gd * gd) / (18.0 * 18.0));
  let gLoc = smoothstep(0.22, 0.92, (0.5 + 0.5 * sin(t * 1.45 - 0.55)) * 0.65 + (0.5 + 0.5 * sin(t * 2.35 + 1.05)) * 0.35);
  return clamp(max(gLoc, gGlob * 1.15), 0.0, 1.25);
}
fn msGlobalGust(t: f32, alongW: f32) -> f32 {
  let gc = fract((t * 11.5 + 10.0) / 130.0) * 130.0 - 65.0;
  let gd = fract((alongW - gc) / 130.0 + 0.5) * 130.0 - 65.0;
  return exp(-(gd * gd) / (18.0 * 18.0));
}
// cliff thermals: two slow surges (crests across t 1.4..2.4 s and 2.4..3.5 s) plus the gust front
fn msUpdraftAt(t: f32, seed: f32, alongW: f32) -> f32 {
  let u1 = 0.5 + 0.5 * sin(t * 1.35 - 0.85 + seed * 0.45);
  let u2 = 0.5 + 0.5 * sin(t * 2.15 + 0.95 - seed * 0.30);
  let surge = smoothstep(0.28, 0.92, u1 * 0.68 + u2 * 0.32);
  return clamp(surge + msGlobalGust(t, alongW) * 0.55, 0.0, 1.35);
}
fn msHash(n: f32) -> f32 {
  return fract(sin(n) * 43758.5453);
}
fn msHash2(p: vec2<f32>) -> f32 {
  var p3 = fract(vec3<f32>(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}
fn msNoise(p: vec2<f32>) -> f32 {
  let i = floor(p);
  let fr = fract(p);
  let u = fr * fr * (3.0 - 2.0 * fr);
  return mix(mix(msHash2(i), msHash2(i + vec2<f32>(1.0, 0.0)), u.x),
             mix(msHash2(i + vec2<f32>(0.0, 1.0)), msHash2(i + vec2<f32>(1.0, 1.0)), u.x), u.y);
}
// hue-preserving soft knee (= fall10 ffSoftCap)
fn msSoftCap(c: vec3<f32>, knee: f32, ceilV: f32) -> vec3<f32> {
  let peak = max(c.r, max(c.g, c.b));
  let x = max(peak - knee, 0.0) / max(ceilV - knee, 1e-3);
  let mapped = select(peak, knee + (ceilV - knee) * x / (1.0 + x), peak > knee);
  return max(c * (mapped / max(peak, 1e-5)), vec3<f32>(0.0));
}
`;

/** Population table and life cycle (shared by the vertex and the fragment stage of the plumes). */
const popWgsl = (): string => {
  const rows = MIST10.pops
    .map(
      (p, i) =>
        `  ${i < MIST10.pops.length - 1 ? `if (k < ${f(p.k0 + p.n)}) ` : ''}{ return MsPop(vec2<f32>(${f(p.life[0])}, ${f(p.life[1])}), vec2<f32>(${f(p.rad[0])}, ${f(p.rad[1])}), vec2<f32>(${f(p.alpha[0])}, ${f(p.alpha[1])}), vec2<f32>(${f(p.stretch[0])}, ${f(p.stretch[1])}), ${f(p.updraft)}, ${f(p.sink)}, ${i}); }`,
    )
    .join('\n');
  return /* wgsl */ `
struct MsPop {
  life: vec2<f32>,
  rad: vec2<f32>,
  alpha: vec2<f32>,
  stretch: vec2<f32>,
  updraft: f32,
  sink: f32,
  id: i32,
}
fn msPopOf(k: f32) -> MsPop {
${rows}
}
// (age s, life s, per-cycle seed, age / life); a quad repeats every 1.12 lives with its own phase, new hashes per cycle
fn msLife(k: f32, t: f32, pop: MsPop) -> vec4<f32> {
  let h0 = msHash(k * 12.9898 + 1.7);
  let h1 = msHash(k * 78.233 + 4.1);
  let life = mix(pop.life.x, pop.life.y, h1);
  let period = life * 1.12;
  let tt = t + h0 * period;
  let cyc = floor(tt / period);
  let age = tt - cyc * period;
  return vec4<f32>(age, life, k * 7.31 + cyc * 3.17, age / life);
}
// the cloud-sea top along the wind from the hit (measured: -10.20 at +0 m, -11.01 at +3 m, -12.0 from +6 m)
fn msSeaY(p: vec3<f32>) -> f32 {
  let s = max(dot(p.xz - material.msHit.xz, material.msDir.zw), 0.0);
  return max(material.msSea.w, material.msSea.x - material.msSea.y * s - material.msSea.z * s * s);
}
`;
};

/**
 * The plumes (FlatMaterial, blend, no depth write, double sided). Vertex layout:
 * - pops A-D: uv.x = quad index k + corner x * 0.5, uv.y = corner y; every rest position is a corner of the plume box
 *   (culling needs the bounds only; the vertex stage places the quad).
 * - mistbow: uv.x = MIST10.bow.u + s (s = 0..1 along the arch), uv.y = 0 inner .. 1 outer; rest position = centre +
 *   (0, b, a) in the arch's own plane (the vertex stage turns it to the camera, as the wave-9 spray arch).
 * The vertex stage writes the quad's screen stretch axis into `normal.xy` (the fragment reads input.vNormal): the noise
 * then turns with the quad, and the pseudo-sphere normal is rotated back into the camera frame for the light.
 * Uniforms: msTime (look time, mistbow strength (0 = off), motes 0/1, summer01), msHit (hit x, y, z, -),
 * msDir (jet dx, dz, wind dx, dz), msFall (lip centre x, y, z, half lip width), msParam (lip centre along the wind m,
 * lip speed V0, visible drop dHit m, -), msSea (sea top at the hit, slope a, curvature b, floor y), msBow (arch centre
 * x, y, z, -), msLit / msShade (rgb, -), msRim (rgb, amount), msUnder (rgb, amount), msInk (paper, amount).
 */
export const mistPlumes10Bit: ShaderBit = {
  name: 'mistPlumes10',
  interStage: { vPlume: 'vec4<f32>' },
  bindings: {
    material: {
      msTime: 'vec4<f32>',
      msHit: 'vec4<f32>',
      msDir: 'vec4<f32>',
      msFall: 'vec4<f32>',
      msParam: 'vec4<f32>',
      msSea: 'vec4<f32>',
      msBow: 'vec4<f32>',
      msLit: 'vec4<f32>',
      msShade: 'vec4<f32>',
      msRim: 'vec4<f32>',
      msUnder: 'vec4<f32>',
    },
  },
  gpu: {
    header: MS_COMMON + popWgsl(),
    vertex: {
      beforeTransform: /* wgsl */ `{
        let msT = material.msTime.x;
        let msAlongW = material.msParam.x;
        if (uv.x >= ${f(MIST10.bow.u - 0.5)}) {
          // the mistbow: a billboard about its centre (a = along the camera's right axis, b = along its up axis)
          let arA = position.z - material.msBow.z;
          let arB = position.y - material.msBow.y;
          let arC = material.msBow.xyz;
          let arToCam = normalize(camera.uCameraPosition - arC);
          let arK = clamp(length(camera.uCameraPosition - arC) / 30.0, 1.0, 2.2);
          let arR0 = max(length(vec2<f32>(arA, arB)), 1e-4);
          let arSc = (${f(MIST10.bow.radius)} + (arR0 - ${f(MIST10.bow.radius)}) * arK) / arR0;
          let arRight = normalize(cross(vec3<f32>(0.0, 1.0, 0.0), arToCam) + vec3<f32>(1e-4, 0.0, 0.0));
          let arUp = cross(arToCam, arRight);
          position = vec4<f32>(arC + (arRight * arA + arUp * arB) * arSc, position.w);
          output.vPlume = vec4<f32>(0.0, 0.0, 1.0, -1.0);
        } else {
          let k = floor(uv.x);
          let pop = msPopOf(k);
          let L = msLife(k, msT, pop);
          let age = L.x;
          let aN = L.w;
          let seed = L.z;
          let tBirth = msT - age;
          let r1 = msHash(seed * 1.13 + 0.71);
          let r2 = msHash(seed * 1.71 + 4.13);
          let r3 = msHash(seed * 2.33 + 9.71);
          let r4 = msHash(seed * 3.17 + 2.93);
          let dir3 = vec3<f32>(material.msDir.x, 0.0, material.msDir.y);
          let side3 = vec3<f32>(-material.msDir.y, 0.0, material.msDir.x);
          let wind3 = vec3<f32>(material.msDir.z, 0.0, material.msDir.w);
          // the live bowed foot at the quad's birth (fall10: bow = fDrop^2 * (0.18 + 0.52 g), fDrop = 1 at dHit)
          let gB = msCliffGust(tBirth, msAlongW);
          let hitOff = material.msHit.xyz + wind3 * (0.18 + 0.52 * gB);
          var p0 = hitOff;
          var v0 = vec3<f32>(0.0);
          if (pop.id == 0) {
            // A: horseshoe around the foot on the sea top; outward burst + up
            p0 = hitOff + dir3 * mix(-0.3, 2.0, r1) + side3 * mix(-2.3, 2.3, r2);
            p0.y = msSeaY(p0) + 0.45;
            let outA = normalize((p0 - hitOff).xz + material.msDir.xy * 0.3);
            v0 = vec3<f32>(outA.x, 0.0, outA.y) * mix(1.4, 2.4, r4) + vec3<f32>(0.0, mix(1.5, 2.6, r3), 0.0);
          } else if (pop.id == 1) {
            // B: both flanks of the cascade (they frame it, no shadow across its centre); a strong lift
            let sgnB = select(-1.0, 1.0, fract(k * 0.5) < 0.25);
            p0 = hitOff + dir3 * mix(-0.1, 1.4, r1) + side3 * (sgnB * mix(1.1, 3.0, r2));
            p0.y = material.msHit.y + 0.45;
            v0 = side3 * (sgnB * mix(0.2, 0.7, r4)) + vec3<f32>(0.0, mix(2.2, 3.6, r3), 0.0);
          } else if (pop.id == 2) {
            // C: peel off the bowed sheet (outer flanks, and a third on the front face) at drop d0
            let d0 = mix(3.0, 8.8, r1);
            let fDrop = d0 / max(material.msParam.z, 1.0);
            let out0 = material.msParam.y * sqrt(2.0 * d0 / 9.81);
            let hw = material.msFall.w * (1.0 + 0.035 * d0);
            let sgn = select(-1.0, 1.0, fract(k * 0.5) < 0.25);
            let sOff = select(sgn * hw * mix(0.55, 1.0, r2), (r2 * 2.0 - 1.0) * hw * 0.8, r3 < 0.35);
            p0 = material.msFall.xyz + dir3 * (out0 + 0.15) + vec3<f32>(0.0, -d0, 0.0) + wind3 * fDrop * fDrop * (0.18 + 0.52 * gB) + side3 * sOff;
            v0 = dir3 * 1.4 + vec3<f32>(0.0, -0.30 * sqrt(2.0 * 9.81 * d0), 0.0);
          } else {
            // D: the bright boiling impact crown on the live bowed foot; reaches 2.25 m to the left (the ff 3.20 sliver)
            // 0.5 m upwind: the residual drift then centres the crown on the foot (builder fill, r6 sheet)
            p0 = hitOff - wind3 * 0.5 + dir3 * mix(-0.45, 0.85, r1) + side3 * mix(-2.25, 2.0, r2);
            p0.y = msSeaY(p0) + 0.35;
            let outD = normalize((p0 - hitOff).xz + material.msDir.xy * 0.3);
            v0 = vec3<f32>(outD.x, 0.0, outD.y) * mix(0.5, 1.2, r3) + vec3<f32>(0.0, mix(1.1, 2.1, r4), 0.0);
          }
          // midpoint path integration from the birth to now (closed form of the look clock)
          var p = p0;
          var vel = v0;
          let dt = age / ${f(MIST10.steps)};
          let hitXZ = material.msHit.xz;
          for (var s: i32 = 0; s < ${MIST10.steps}; s = s + 1) {
            let ts = tBirth + (f32(s) + 0.5) * dt;
            let g = msCliffGust(ts, msAlongW);
            let u = msUpdraftAt(ts, seed, msAlongW);
            // the sheltered lee pocket beside the cliff: the outward wind stalls (B to 0.06, never back into the rock),
            // the cliff thermal lifts; above the rim (relH 4.2..9.2 m) the free stream takes the plume downwind
            let relH = p.y - material.msHit.y;
            let aloft = smoothstep(4.2, 9.2, relH);
            let nearCliff = (1.0 - smoothstep(1.4, 6.2, length(p.xz - hitXZ))) * (1.0 - aloft * 0.88);
            let horizBase = 1.35 + 4.4 * g;
            // the crown (D) stalls to 0.12 so it stays on the foot through its short life (builder fill, r6 sheet)
            let horizScale = select(select(mix(1.0, 0.36, nearCliff), mix(1.0, 0.12, nearCliff), pop.id == 3), mix(1.0, 0.06, nearCliff), pop.id == 1);
            let capHigh = 1.0 - smoothstep(9.2, 12.2, relH);
            let upLift = pop.updraft * (1.65 + 3.55 * u) * mix(0.35, 1.15, nearCliff) * capHigh;
            let ang = ts * 1.25 + p.y * 0.32 + seed * 6.28318;
            let eddy = vec3<f32>(cos(ang), 0.45 * sin(ang * 1.35), sin(ang)) * (0.45 + 0.75 * g) * mix(0.65, 1.0, aloft);
            let windV = wind3 * (horizBase * horizScale)
              + side3 * (sin(ts * 1.15 + seed * 6.28318) * 0.7 * nearCliff)
              + vec3<f32>(0.0, pop.sink * (1.0 - nearCliff * 0.75) + upLift, 0.0)
              + eddy;
            vel = mix(vel, windV, clamp(dt * 1.55, 0.0, 1.0));
            p += vel * dt;
          }
          // size, life envelope (scale 0 between cycles)
          let alive = step(aN, 1.0);
          var rad = mix(pop.rad.x, pop.rad.y, pow(clamp(aN, 0.0, 1.0), 0.7));
          let toCam = normalize(camera.uCameraPosition - p);
          let right = normalize(cross(vec3<f32>(0.0, 1.0, 0.0), toCam) + vec3<f32>(1e-4, 0.0, 0.0));
          let up = cross(toCam, right);
          // stretch along the screen-projected velocity (gusts shear the plumes into tendrils)
          let sp = vec2<f32>(dot(vel, right), dot(vel, up));
          let spL = length(sp);
          let ex = (sp + vec2<f32>(1e-3, 0.0)) / max(length(sp + vec2<f32>(1e-3, 0.0)), 1e-4);
          let ey = vec2<f32>(-ex.y, ex.x);
          let str = mix(pop.stretch.x, pop.stretch.y, clamp(spL / 6.0, 0.0, 1.0));
          let qx = fract(uv.x) * 4.0 - 1.0;
          let qy = uv.y * 2.0 - 1.0;
          let A = qx * rad * str * alive;
          let B = qy * rad * alive;
          position = vec4<f32>(p + right * (ex.x * A + ey.x * B) + up * (ex.y * A + ey.y * B), position.w);
          normal = vec3<f32>(ex.x, ex.y, 1.0);
          let aNc = clamp(aN, 0.0, 1.0);
          let env = smoothstep(0.0, 0.12, aNc) * (1.0 - smoothstep(0.62, 1.0, aNc)) * alive;
          let envAlpha = env * mix(pop.alpha.x, pop.alpha.y, aNc);
          output.vPlume = vec4<f32>(aNc, seed, envAlpha, f32(pop.id));
        }
      }`,
    },
    fragment: {
      material: /* wgsl */ `
  {
    let msT = material.msTime.x;
    let wp = input.vPosition;
    let sun = ${SUN};
    if (input.vUV.x >= ${f(MIST10.bow.u - 0.5)}) {
      var inkK: f32 = 0.0;
      if (material.inkMask.x > 0.0 || material.inkMask.y < 1.19) {
        inkK = inkMaskAt(wp);
      }
      // the mistbow: soft along s, soft across the band, broken by drifting mist density, anti-solar gated
      let arS = clamp(input.vUV.x - ${f(MIST10.bow.u)}, 0.0, 1.0);
      let arV = input.vUV.y;
      let arEnd = pow(sin(3.14159 * arS), 0.8);
      let arAcross = 1.0 - smoothstep(0.2, 1.0, abs(arV * 2.0 - 1.0));
      let arN = msNoise(vec2<f32>(arS * 7.0 + msT * 0.18, 2.3 + msT * 0.05));
      let arBreak = mix(0.35, 1.0, smoothstep(0.25, 0.75, arN));
      let arView = normalize(material.msBow.xyz - camera.uCameraPosition.xyz);
      let arFace = smoothstep(0.15, 0.5, dot(arView, -sun));
      let gustNow = msCliffGust(msT, material.msParam.x);
      let arT = clamp(arV, 0.0, 1.0) * 5.0;
      var arCol = mix(vec3<f32>(0.62, 0.5, 0.95), vec3<f32>(0.45, 0.65, 1.0), clamp(arT, 0.0, 1.0));
      arCol = mix(arCol, vec3<f32>(0.55, 0.95, 0.7), clamp(arT - 1.0, 0.0, 1.0));
      arCol = mix(arCol, vec3<f32>(1.0, 0.95, 0.6), clamp(arT - 2.0, 0.0, 1.0));
      arCol = mix(arCol, vec3<f32>(1.0, 0.72, 0.5), clamp(arT - 3.0, 0.0, 1.0));
      arCol = mix(arCol, vec3<f32>(1.0, 0.55, 0.55), clamp(arT - 4.0, 0.0, 1.0));
      albedo = mix(arCol, vec3<f32>(1.0), 0.25);
      alpha = clamp(arEnd * arAcross * arBreak * arFace * material.msTime.y * (0.55 + 0.45 * gustNow) * (1.0 - inkK), 0.0, 1.0);
    } else {
      let q = vec2<f32>(fract(input.vUV.x) * 4.0 - 1.0, input.vUV.y * 2.0 - 1.0);
      let r = length(q);
      let envAlpha = input.vPlume.z;
      if (r > 1.09 || envAlpha < 0.002) {
        discard;
      }
      let aN = input.vPlume.x;
      let seed = input.vPlume.y;
      let popId = i32(round(input.vPlume.w));
      // the quad's stretch axis (vertex stage, normal.xy): noise and light work in the camera frame
      let e = normalize(input.vNormal.xy + vec2<f32>(1e-5, 0.0));
      let ePerp = vec2<f32>(-e.y, e.x);
      let qc = e * q.x + ePerp * q.y;
      // 2-octave drifting fBm erosion: crisp cauliflower lobes when young, lacy wisps as it ages
      let drift = vec2<f32>(seed * 0.37, seed * 0.61 - msT * 0.15);
      let n1 = msNoise(qc * 2.6 + drift);
      let n2 = msNoise(qc * 5.8 + drift * 1.7 + vec2<f32>(3.1, 1.7));
      let n = n1 * 0.62 + n2 * 0.38;
      let edgeSoft = mix(0.08, 0.36, aN);
      let edgeR = 0.78 + (n - 0.5) * 0.62;
      let body = 1.0 - smoothstep(edgeR - edgeSoft, edgeR, r);
      let holes = mix(1.0, smoothstep(0.28, 0.64, n2), 0.6 * aN);
      let seaF = smoothstep(-0.4, 1.35, wp.y - msSeaY(wp)) * smoothstep(0.85, 1.2, length(camera.uCameraPosition.xyz - wp));
      var inkK: f32 = 0.0;
      if (material.inkMask.x > 0.0 || material.inkMask.y < 1.19) {
        inkK = inkMaskAt(wp);
      }
      var a = clamp(body * holes * envAlpha * seaF * (1.0 - inkK), 0.0, 1.0);
      if (material.msParam.w > 0.5) {
        a = clamp(a * 3.0, 0.0, 0.95);
      }
      if (a < 0.003) {
        discard;
      }
      let V = normalize(camera.uCameraPosition - wp);
      let msRight = normalize(cross(vec3<f32>(0.0, 1.0, 0.0), V) + vec3<f32>(1e-4, 0.0, 0.0));
      let msUp = cross(V, msRight);
      // pseudo-sphere normal, back into the world through the camera frame
      let nLoc = normalize(vec3<f32>(qc.x, qc.y, sqrt(max(1.0 - dot(q, q), 0.08))));
      let nW = normalize(msRight * nLoc.x + msUp * nLoc.y + V * nLoc.z);
      // the cloud sea's light: top-biased sun with a little viewer fill, a painted two-stop lit / mid / shade ramp
      let Ls = normalize(vec3<f32>(sun.x * 0.9, max(sun.y, 0.3) + 0.16, sun.z * 0.9) + V * 0.14);
      let lam = dot(nW, Ls) * 0.5 + 0.5;
      var tone = clamp(lam + (n - 0.5) * 0.34 - (1.0 - body) * 0.12, 0.0, 1.0);
      // the crown (D) and the sheet-peel veils (C) stay sunlit bright, so they never grey the lower fall
      if (popId == 3) {
        tone = max(tone, 0.72);
      } else if (popId == 2) {
        tone = max(tone, 0.56);
      }
      let midCol = mix(material.msShade.rgb, material.msLit.rgb, 0.56);
      var col = mix(material.msShade.rgb, midCol, smoothstep(0.30, 0.50, tone));
      col = mix(col, material.msLit.rgb, smoothstep(0.56, 0.76, tone));
      // backlit silver lining on the sun-side contour of the thin edge only (no all-round floor)
      let back = clamp(dot(-V, sun), 0.0, 1.0);
      let sunScr = normalize(vec2<f32>(dot(sun, msRight), dot(sun, msUp)) + vec2<f32>(1e-4, 0.0));
      let rimDir = pow(max(dot(normalize(qc + vec2<f32>(1e-4, 0.0)), sunScr), 0.0), 1.8);
      let edgeThin = smoothstep(0.52, 0.10, body);
      col += material.msRim.rgb * material.msRim.w * edgeThin * rimDir * (0.35 + 0.65 * back);
      // aqua bounce from the cauldron on the low mist
      col = mix(col, material.msUnder.rgb, material.msUnder.w * (1.0 - smoothstep(material.msHit.y, material.msHit.y + 2.8, wp.y)));
      col = msSoftCap(col, 1.0, 1.22);
      col.r = max(col.r, max(0.03, col.g * 0.06)); // crown-key floor (lead guard: red >= 0.03)
      albedo = col;
      alpha = a;
      // debug (?mist10Dbg=1): populations in flat colours, A red, B green, C blue, D yellow
      if (material.msParam.w > 0.5) {
        albedo = select(select(select(vec3<f32>(1.0, 1.0, 0.1), vec3<f32>(0.2, 0.35, 1.0), popId == 2), vec3<f32>(0.1, 1.0, 0.2), popId == 1), vec3<f32>(1.0, 0.15, 0.1), popId == 0);
      }
    }
  }
`,
    },
  },
};

/**
 * The cauldron (Material3D, BLENDED_REFRACTION, no depth write): rings of an ellipse draped 0.45 m over the sea top
 * with a 0.25 m boil dome at its centre.
 * Vertex layout: uv = (angle, normalised radius 0..1). Uniforms: mcTime (look time, lip centre along the wind m,
 * summer01, -), mcWind (wind dx, dz, centre x, z), mcCore (rgb, cap 1.20), mcAqua (rgb, -), mcRim (rgb, -).
 */
export const mistCauldron10Bit: ShaderBit = {
  name: 'mistCauldron10',
  requires: [screenSpaceFuncsBit],
  textures: ['mcWavesA', 'mcWavesB'],
  bindings: {
    material: {
      mcTime: 'vec4<f32>',
      mcWind: 'vec4<f32>',
      mcCore: 'vec4<f32>',
      mcAqua: 'vec4<f32>',
      mcRim: 'vec4<f32>',
    },
  },
  gpu: {
    header:
      MS_COMMON +
      /* wgsl */ `
fn mcLinDepth(rawD: f32) -> f32 {
  let p = camera.uProjectionMatrix;
  return p[3].z / min(rawD + p[2].z, -1e-6);
}
`,
    vertex: {
      beforeTransform: /* wgsl */ `{
        // the basin follows the fall's live bowed foot (0.85 of its downwind bow)
        let mcG = msCliffGust(material.mcTime.x, material.mcTime.y);
        let mcW = vec3<f32>(material.mcWind.x, 0.0, material.mcWind.y);
        position = vec4<f32>(position.xyz + mcW * (0.18 + 0.52 * mcG) * 0.85, position.w);
      }`,
    },
    fragment: {
      material: /* wgsl */ `
  var mcCol = vec3<f32>(1.0);
  {
    let wp = input.vPosition;
    let mcT = material.mcTime.x;
    let rN = clamp(input.vUV.y, 0.0, 1.0);
    // radial boiling churn: two drifting octaves that travel outward from the centre
    let mcG = msCliffGust(mcT, material.mcTime.y);
    let cNow = material.mcWind.zw + material.mcWind.xy * (0.18 + 0.52 * mcG) * 0.85;
    let d = wp.xz - cNow;
    let radial = d / max(length(d), 1e-3);
    let nA = sampleMcWavesA(d * 0.085 - radial * mcT * 0.06).b;
    let nB = sampleMcWavesB(d * 0.19 - radial * mcT * 0.13 + vec2<f32>(0.37, 0.61)).b;
    let nChurn = nA * 0.6 + nB * 0.4;
    let edgeFade = pow(1.0 - smoothstep(0.30, 0.96, rN + (nChurn - 0.5) * 0.34), 1.35);
    // depth feather against the opaque picture (cloud-sea billows, cliff, fall body)
    let suv = screenUVFromWorld(wp);
    let dims = vec2<f32>(textureDimensions(uOpaqueDepthTexture));
    let dc = clamp(vec2<i32>(suv * dims), vec2<i32>(0), vec2<i32>(dims) - vec2<i32>(1));
    let sceneZ = mcLinDepth(textureLoad(uOpaqueDepthTexture, dc, 0));
    let fragZ = -(camera.uViewMatrix * vec4<f32>(wp, 1.0)).z;
    let depthSoft = smoothstep(0.0, 0.65, max(sceneZ - fragZ, 0.0));
    // frothy cream core, a translucent aqua plunge glow, an airy periwinkle-cream rim
    var col = mix(material.mcCore.rgb, material.mcRim.rgb, smoothstep(0.42, 0.95, rN));
    let band = smoothstep(0.18, 0.36, rN) * (1.0 - smoothstep(0.5, 0.68, rN));
    col = mix(col, material.mcAqua.rgb, band * 0.42 * (1.0 - nChurn * 0.5));
    mcCol = col * (0.9 + 0.22 * nChurn);
    var a = 0.84 * depthSoft * edgeFade * smoothstep(0.85, 1.2, length(camera.uCameraPosition.xyz - wp));
    if (material.inkMask.x > 0.0 || material.inkMask.y < 1.19) {
      a *= 1.0 - inkMaskAt(wp);
    }
    if (a < 0.004) {
      discard;
    }
    albedo = vec3<f32>(1.0);
    alpha = clamp(a, 0.0, 1.0);
  }
`,
      lobePreLighting: /* wgsl */ `
  var mcSunVis: f32 = 1.0;
`,
      lobePerLight: /* wgsl */ `
  if (light.kind == LIGHT_DIRECTIONAL) {
    mcSunVis = min(mcSunVis, shadow);
  }
`,
      lobePostLighting: /* wgsl */ `
  {
    var col = msSoftCap(mcCol * mix(0.84, 1.0, mcSunVis), 1.0, material.mcCore.w);
    col.r = max(col.r, max(0.03, col.g * 0.06)); // crown-key floor (lead guard: red >= 0.03)
    finalColor = col;
  }
`,
    },
  },
};
