import type { ShaderBit } from '@pixi/3d';
import { FIRE_W } from '../../../fx/gpuSim/dungeonParticlesWgsl';

/**
 * fire-13 (wave 13, WP-2D.3): the render side of the GPU dungeon particles. ONE FlatMaterial draw of camera-facing
 * quads, placed in the vertex stage from the display textures (texel centre, nearest). Embers, sparks and portal
 * sparks stretch along their screen motion into soft capsules (a short trail); dust motes are round. Blend: steady
 * light is CONVEX (alpha blend: a stack never passes its own colour, steady <= 1.45 linear), the rare sparks and the
 * shockwave flash are ADDITIVE through the same blend (rgb / alpha with a 1/256 floor, the beamMotes trick), so only
 * they reach the 2.0 bloom threshold. Near-lens fade, a pixel floor (energy kept) and a pixel cap (no big discs), the
 * soft 12 deg hero cone for dust and portal sparks, preset 3 (ink) thinned, inkMask, red >= 0.03.
 * Uniforms: frTime (scene time, frac of a tick, debug, class filter or -1), frAncD (dungeon anchor xyz, ink thin 0/1),
 * frAncM (meadow-arch anchor xyz, 0), frCam (camera forward xyz, hero weight). No backtick in the WGSL strings.
 */

const f = (v: number): string => {
  const s = v.toFixed(5);
  return s.includes('.') ? s : `${s}.0`;
};

/** The draw split: ids >= nD (exit sparks) and >= nX (arch sparks) are drawn by meshes placed at exit / arch. */
export type FireMeshOffsets = { nD: number; nX: number; exit: readonly number[]; arch: readonly number[] };

/**
 * Builds the bit for a particle count and the 8 brazier flame bases (world; the dust near a flame warms up). `offs`:
 * the exit and arch spark meshes sit at their portals (the transparent pass sorts by mesh position, so the sparks
 * draw after the portal quad), and the vertex stage subtracts that position from the world point.
 */
export function makeFireBit(
  count: number,
  braziers: readonly (readonly [number, number, number])[],
  offs: FireMeshOffsets,
  /** the nave window shafts (world bottoms, unit axis + length, mean radii); null = no shaft light on the dust */
  shafts: { bottoms: readonly (readonly number[])[]; axis: readonly number[]; r: readonly number[] } | null = null,
): ShaderBit {
  const H = Math.ceil(count / FIRE_W);
  const v3 = (p: readonly number[]): string => `vec3<f32>(${f(p[0])}, ${f(p[1])}, ${f(p[2])})`;
  const nSh = shafts ? Math.min(4, shafts.bottoms.length) : 0;
  const shB = nSh > 0 ? shafts!.bottoms.slice(0, nSh).map(v3).join(', ') : 'vec3<f32>(0.0, -1e6, 0.0)';
  const shAx = shafts ? `vec4<f32>(${f(shafts.axis[0])}, ${f(shafts.axis[1])}, ${f(shafts.axis[2])}, ${f(shafts.axis[3])})` : 'vec4<f32>(0.0, 1.0, 0.0, 1.0)';
  const shR = shafts ? `vec2<f32>(${f(shafts.r[0])}, ${f(shafts.r[1])})` : 'vec2<f32>(0.0, 0.0)';
  const brz = braziers
    .slice(0, 8)
    .map((b) => `vec3<f32>(${f(b[0])}, ${f(b[1] + 0.6)}, ${f(b[2])})`)
    .join(',\n  ');
  const header = /* wgsl */ `
const FR_BRZ = array<vec3<f32>, 8>(
  ${brz}
);
const FR_OFF_X = ${v3(offs.exit)};
const FR_OFF_M = ${v3(offs.arch)};
const FR_SH = array<vec3<f32>, ${Math.max(1, nSh)}>(${shB});
const FR_SHAX = ${shAx};
const FR_SHR = ${shR};
fn frTexel(id: f32) -> vec2<f32> {
  let iu = u32(max(id, 0.0));
  return vec2<f32>((f32(iu % ${FIRE_W}u) + 0.5) / ${f(FIRE_W)}, (f32(iu / ${FIRE_W}u) + 0.5) / ${f(H)});
}
fn frHash(n: f32) -> f32 {
  return fract(sin(n * 127.1 + 311.7) * 43758.5453);
}
`;
  return {
    name: 'fire13Particles',
    textures: ['frPos', 'frVel'],
    bindings: {
      material: {
        frTime: 'vec4<f32>',
        frAncD: 'vec4<f32>',
        frAncM: 'vec4<f32>',
        frCam: 'vec4<f32>',
      },
    },
    interStage: { vFrA: 'vec4<f32>', vFrB: 'vec4<f32>', vFrQ: 'vec4<f32>' },
    gpu: {
      header,
      vertex: {
        beforeTransform: /* wgsl */ `{
        let frId = floor(uv.x);
        let frQx = select(-1.0, 1.0, fract(uv.x) > 0.5);
        let frQy = uv.y * 2.0 - 1.0;
        let frT = frTexel(frId);
        let d0 = sampleFrPosDirect(frT);
        let d1 = sampleFrVelDirect(frT);
        let st = d0.w;
        var alive = step(0.0, st) * step(0.005, d1.w);
        let c = floor(d1.w);
        let s = clamp((fract(d1.w) - 0.01) / 0.98, 0.0, 1.0);
        let gq = floor(max(st, 0.0) * 0.5);
        let aN = clamp(st - 2.0 * gq, 0.0, 1.0);
        let glow = gq / 7.0;
        let anc = select(material.frAncD.xyz, material.frAncM.xyz, c > 3.5);
        let vel = d1.xyz;
        let p = anc + d0.xyz + vel * material.frTime.y;
        let toCam = camera.uCameraPosition - p;
        let dist = length(toCam);
        let V = toCam / max(dist, 1e-3);
        let pxW = dist / max(camera.uProjectionMatrix[1][1], 0.1) / 540.0;
        let hs = frHash(frId * 0.7311 + 0.17);
        let tt = material.frTime.x;
        // class table: core world radius (the quad holds a 2.4x halo), pixel floor and cap (of the halo), trail per
        // m/s, near fade, far fade
        var r0 = mix(0.016, 0.030, s);
        var floorPx = 2.4;
        var capPx = 12.0;
        var trail = 0.075;
        var nearF = vec2<f32>(0.25, 0.9);
        var farF = vec2<f32>(34.0, 48.0);
        var env = smoothstep(0.0, 0.05, aN) * (1.0 - smoothstep(0.62, 1.0, aN));
        var col = vec3<f32>(1.0);
        var add = vec3<f32>(0.0);
        var a = 0.95;
        if (c < 0.5) {
          // ember: white-gold when it leaves the flame, orange, then a deep red as it cools; a fast flicker
          let heat = 1.0 - aN;
          var base = mix(vec3<f32>(0.55, 0.07, 0.03), vec3<f32>(1.35, 0.42, 0.07), smoothstep(0.0, 0.55, heat));
          base = mix(base, vec3<f32>(1.45, 1.02, 0.46), smoothstep(0.72, 1.0, heat));
          let fl = 0.74 + 0.26 * sin(tt * (17.0 + 11.0 * s) + frId * 1.7) * sin(tt * (5.3 + 3.0 * hs) + frId);
          col = base * fl;
        } else if (c < 1.5) {
          // spark: a hot white-gold streak (additive, above the bloom threshold), cooling fast
          r0 = mix(0.010, 0.018, s);
          floorPx = 2.2;
          trail = 0.09;
          env = smoothstep(0.0, 0.03, aN) * (1.0 - smoothstep(0.55, 1.0, aN));
          let hot = pow(1.0 - aN, 1.3);
          col = vec3<f32>(1.4, 0.55, 0.1);
          add = vec3<f32>(3.0, 2.1, 1.0) * hot;
          a = 0.5;
        } else if (c < 2.5) {
          // arcane dust: violet, cyan, a few gold; a slow twinkle; warmed by a nearby flame
          r0 = mix(0.018, 0.042, s);
          floorPx = 2.6;
          capPx = 14.0;
          trail = 0.0;
          nearF = vec2<f32>(0.45, 1.5);
          farF = vec2<f32>(26.0, 40.0);
          env = smoothstep(0.0, 0.14, aN) * (1.0 - smoothstep(0.8, 1.0, aN));
          var base = select(select(vec3<f32>(1.25, 0.88, 0.36), vec3<f32>(0.2, 0.86, 1.2), s < 0.86), vec3<f32>(0.62, 0.33, 1.25), s < 0.46);
          let tw0 = 0.5 + 0.5 * sin(tt * (0.9 + 1.7 * hs) + frId * 2.3);
          let lum = mix(0.62, 1.15, hs) * (0.5 + 0.5 * tw0 * tw0 * tw0);
          var warm = 0.0;
          var brz = FR_BRZ;
          for (var k = 0u; k < 8u; k++) {
            let d = p - brz[k];
            warm += exp(-dot(d, d) / 4.5);
          }
          base = mix(base, vec3<f32>(1.35, 0.6, 0.2), 0.7 * clamp(warm, 0.0, 1.0));
          // a mote inside a window shaft catches the daylight: warm white, a little brighter (still <= 1.45)
          var shw = 0.0;
          var shb = FR_SH;
          for (var k = 0u; k < ${nSh}u; k++) {
            let rel = p - shb[k];
            let tq = clamp(dot(rel, FR_SHAX.xyz) / FR_SHAX.w, 0.0, 1.0);
            let rq = length(rel - FR_SHAX.xyz * (tq * FR_SHAX.w));
            let Rq = mix(FR_SHR.x, FR_SHR.y, tq);
            shw = max(shw, (1.0 - smoothstep(Rq * 0.6, Rq * 1.15, rq)) * smoothstep(0.0, 0.1, tq) * (1.0 - smoothstep(0.86, 1.0, tq)));
          }
          base = mix(base, vec3<f32>(1.3, 1.12, 0.86), 0.55 * shw);
          col = min(base * (lum * (1.0 + 0.3 * shw)), vec3<f32>(1.45));
          a = 0.9;
          // the burst front lights the motes it passes (additive gold flash: the ring blooms) and swells them
          add = vec3<f32>(1.7, 1.2, 0.45) * (glow * 2.0);
          r0 *= 1.0 + 1.3 * glow;
        } else {
          // portal sparks: gold, violet and cyan; one in ten pops above the bloom threshold
          r0 = mix(0.026, 0.045, s);
          floorPx = 2.6;
          trail = 0.12;
          env = smoothstep(0.0, 0.06, aN) * (1.0 - smoothstep(0.55, 1.0, aN));
          let hot = 1.0 - aN;
          let base = select(select(vec3<f32>(0.3, 1.0, 1.35), vec3<f32>(0.95, 0.45, 1.4), s < 0.8), vec3<f32>(1.45, 1.0, 0.35), s < 0.5);
          col = base * mix(0.55, 1.0, hot);
          add = select(vec3<f32>(0.0), vec3<f32>(2.5, 1.95, 1.1) * hot * hot, hs > 0.9);
          a = 0.9;
        }
        let r2 = r0 * 2.4;
        let rad = clamp(r2, floorPx * pxW, capPx * pxW);
        let keep = clamp((r2 * r2) / (rad * rad), 0.18, 1.0);
        env *= smoothstep(nearF.x, nearF.y, dist) * (1.0 - smoothstep(farF.x, farF.y, dist));
        // the soft 12 deg hero cone (18 deg feather) clears dust and portal sparks, the embers stay
        let cone = 1.0 - smoothstep(0.9511, 0.9781, dot(-V, material.frCam.xyz));
        if (c > 1.5) {
          env *= mix(1.0, cone, material.frCam.w);
        }
        // preset 3 (ink): sharply thinned
        if (material.frAncD.w > 0.5) {
          let thin = select(select(0.12, 0.08, c > 1.5 && c < 2.5), 0.3, c < 1.5);
          alive *= step(hs, thin);
        }
        var radV = rad;
        if (material.frTime.z > 0.5) {
          alive = step(0.0, st);
          env = 1.0;
          radV = 0.05;
          col = select(select(select(select(vec3<f32>(1.0, 1.0, 0.1), vec3<f32>(0.1, 1.0, 0.2), c > 3.5), vec3<f32>(0.2, 0.4, 1.0), c < 2.5), vec3<f32>(1.0, 1.0, 1.0), c < 1.5), vec3<f32>(1.0, 0.25, 0.05), c < 0.5);
          add = vec3<f32>(0.0);
          a = 1.0;
        }
        // the class filter after the debug colours (debug + filter = one class in flat colour)
        if (material.frTime.w > -0.5 && abs(c - material.frTime.w) > 0.5) {
          alive = 0.0;
        }
        alive *= step(0.002, env);
        // the quad: across the view, stretched back along the screen motion (a trail), round when slow
        let right0 = normalize(cross(vec3<f32>(0.0, 1.0, 0.0), V) + vec3<f32>(1e-4, 0.0, 0.0));
        let up0 = cross(V, right0);
        let vp = vel - V * dot(vel, V);
        let vl = length(vp);
        let L = min(vl * trail, 0.35) * select(1.0, 0.0, material.frTime.z > 0.5);
        var ax = right0;
        var ay = up0;
        if (L > radV * 0.25) {
          ax = vp / vl;
          ay = cross(V, ax);
        }
        let halfL = radV + L * 0.5;
        let pc = p + ax * (frQx * halfL - L * 0.5) + ay * (frQy * radV);
        let frOff = select(vec3<f32>(0.0), select(FR_OFF_X, FR_OFF_M, frId >= ${f(offs.nX)}), frId >= ${f(offs.nD)});
        position = vec4<f32>(select(p, pc, alive > 0.5) - frOff, position.w);
        output.vFrA = vec4<f32>(col, a * env * keep);
        output.vFrB = vec4<f32>(add * env * keep, radV / max(halfL, 1e-5));
        output.vFrQ = vec4<f32>(frQx, frQy, c, glow);
      }`,
      },
      fragment: {
        material: /* wgsl */ `
  {
    let q = input.vFrQ.xy;
    let e = clamp(input.vFrB.w, 0.02, 1.0);
    // a capsule in quad space: straight middle, round caps of radius e (along) x 1 (across); bright at the head
    let du = max(abs(q.x) - (1.0 - e), 0.0) / e;
    let d = length(vec2<f32>(du, q.y));
    // a bright core (~0.4 of the quad) and a soft halo to the edge: reads as a glowing mote in the dark
    var k = (exp(-d * d * 14.0) * 0.78 + exp(-d * d * 3.2) * 0.22) * (1.0 - smoothstep(0.8, 1.0, d));
    k *= mix(0.4, 1.0, smoothstep(-1.0, 0.6, q.x));
    var a = input.vFrA.w * k;
    var add = input.vFrB.xyz * k;
    var col = input.vFrA.xyz;
    // ink keys: red >= 0.03 (lead guard)
    col.r = max(col.r, max(0.03, col.g * 0.06));
    add.r = max(add.r, add.g * 0.06);
    let ink = inkMaskAt(input.vPosition);
    a *= 1.0 - ink;
    add *= 1.0 - ink;
    if (a + max(add.r, max(add.g, add.b)) < 0.002) {
      discard;
    }
    let al = max(a, 1.0 / 256.0);
    albedo = (col * a + add) / al;
    alpha = clamp(al, 0.0, 1.0);
  }
`,
      },
    },
  };
}
