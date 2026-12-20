import type { ShaderBit } from '@pixi/3d';
import { SUN_DIR } from '../../../look/palette';
import { LIFE_HERO_BUTTERFLIES } from './lifeHabitats';
import { LIFE_DISP } from './lifeSimWgsl';

const f4 = (v: number): string => v.toFixed(4);

/**
 * sim-10 (camera-wake insects, Neon r5 plan step 1, render half; r6 = Neon insects round 2): the butterfly vertex stage.
 * Every vertex of the merged swarm mesh carries its agent in uv.x (id + 0.25 = right wing half, id + 0.75 = left) and
 * its rest shape (wing-pair space: body along +Z, span along +-X, up +Y) in position; uv.y = 0 root .. 1 margin, -1 body
 * (insectGeometry.ts). The stage reads the agent's display texels (nearest, texel centre; `sampleXDirect` is legal
 * there), flaps the half around the body (Z; r6: the margin lags the root, a silk tip flex, and the body heaves on the
 * down-stroke), pitches it with the climb, turns it to the heading and places it at the display origin + the texel
 * position + the velocity times the fraction of a tick. A dead agent, and any agent within 0.75..1.05 m of the camera,
 * collapses to a point; r6: within 2.5 m they shrink to 0.74x, and while the hero weight is up (lfOrigin.w) the ones
 * inside the inner hero cone (6.3..10.8 deg) fade out (a safety net behind the compute cone). No backtick in WGSL.
 * Uniforms: lfTime (scene time, seconds past the last tick, dev size multiplier, -), lfOrigin (display origin xyz,
 * hero weight). interStage vLfMeta: (|sin(flap)|, excited, hero 0 | 1, body 0 | 1).
 */
export const lifeButterflyBit: ShaderBit = {
  name: 'sim10LifeButterfly',
  textures: ['lfPos', 'lfVel', 'lfAux'],
  interStage: { vLfMeta: 'vec4<f32>' },
  bindings: {
    material: {
      lfTime: 'vec4<f32>',
      lfOrigin: 'vec4<f32>',
    },
  },
  gpu: {
    header: /* wgsl */ `
fn lfbTexel(id: f32) -> vec2<f32> {
  let iu = u32(max(id, 0.0));
  return vec2<f32>((f32(iu % ${LIFE_DISP.w}u) + 0.5) / ${LIFE_DISP.w}.0, (f32(iu / ${LIFE_DISP.w}u) + 0.5) / ${LIFE_DISP.h}.0);
}
fn lfbRotZ(v: vec3<f32>, a: f32) -> vec3<f32> {
  let c = cos(a);
  let s = sin(a);
  return vec3<f32>(v.x * c - v.y * s, v.x * s + v.y * c, v.z);
}
// nose-up pitch: +Z tips toward +Y for a > 0
fn lfbRotP(v: vec3<f32>, a: f32) -> vec3<f32> {
  let c = cos(a);
  let s = sin(a);
  return vec3<f32>(v.x, v.y * c + v.z * s, v.z * c - v.y * s);
}
// heading: +Z turns to (sin a, 0, cos a)
fn lfbRotY(v: vec3<f32>, a: f32) -> vec3<f32> {
  let c = cos(a);
  let s = sin(a);
  return vec3<f32>(v.x * c + v.z * s, v.y, v.z * c - v.x * s);
}
`,
    vertex: {
      // no braces around the declaration: vertex.end reads lfbMeta
      beforeTransform: /* wgsl */ `
      var lfbMeta = vec4<f32>(0.0);
      {
        let lfbId = floor(uv.x);
        let lbSide = select(-1.0, 1.0, fract(uv.x) < 0.5);
        let lbIsBody = select(0.0, 1.0, uv.y < -0.5);
        let lbSpan = max(uv.y, 0.0);
        let lfbT = lfbTexel(lfbId);
        let lb0 = sampleLfPosDirect(lfbT);
        let lb1 = sampleLfVelDirect(lfbT);
        let lb2 = sampleLfAuxDirect(lfbT);
        let lbAlive = step(0.0, lb1.w);
        let lbP0 = material.lfOrigin.xyz + lb0.xyz + lb1.xyz * material.lfTime.y;
        let lbCamRel = lbP0 - camera.uCameraPosition.xyz;
        let lbDist = length(lbCamRel);
        // r6b (Neon): the near-field cut follows the focus (lfTime.w, half the focus distance; 1.05 m without a lens)
        let lbCut = max(1.05, material.lfTime.w);
        let lbNear = smoothstep(max(0.75, lbCut * 0.65), lbCut, lbDist);
        // inner hero cone fade, eased in with the hero weight (no pop when the window opens or closes)
        let lbHw = clamp(material.lfOrigin.w, 0.0, 1.0);
        var lbHeroKeep = 1.0;
        if (lbHw > 0.0 && lbDist > 0.5 && lbDist < 22.0) {
          let lbVm = camera.uViewMatrix;
          let lbFwd = -vec3<f32>(lbVm[0].z, lbVm[1].z, lbVm[2].z);
          let lbSf = dot(lbCamRel, lbFwd);
          if (lbSf > 0.5) {
            let lbTan = length(lbCamRel - lbFwd * lbSf) / lbSf;
            lbHeroKeep = mix(1.0, smoothstep(0.12, 0.17, lbTan), lbHw);
          }
        }
        // wing beat: flying 0.28 + 0.98 sin (the margin lags the root by 0.55 rad), basking held up and slowly opening
        let lbPhase = lb0.w * 6.2831853;
        let lbBeat = sin(lbPhase);
        let lbTipBeat = sin(lbPhase - 0.55 * lbSpan);
        let lbBask = clamp(lb2.x, 0.0, 1.0);
        let lbAng = lbSide * (1.0 - lbIsBody) * mix(0.28 + 0.98 * lbTipBeat, 1.0 + 0.42 * lbBeat, lbBask);
        let lbHs = length(lb1.xz);
        let lbPitch = clamp(lb1.y / max(lbHs, 0.4), -1.0, 1.0) * 0.42 * (1.0 - lbBask);
        // r6b (Neon): a slightly deeper close-up taper (more delicate at 3.5 m)
        let lbClose = mix(0.68, 0.94, smoothstep(1.2, 4.5, lbDist));
        // (life13, r6b, r6c) far heroes grow up to 1.55x (5.5 m .. 13.5 m), so a wide shot still reads their silhouette
        let lbFar = select(1.0, mix(1.0, 1.55, smoothstep(5.5, 13.5, lbDist)), lfbId < ${LIFE_HERO_BUTTERFLIES}.0);
        // lfTime.z: a dev size multiplier (probes set it to find them in a frame; 0 = 1x)
        let lbS = lb2.z * lbClose * lbFar * max(1.0, material.lfTime.z) * lbAlive * lbNear * lbHeroKeep;
        let lbHeave = -0.022 * lbBeat * (1.0 - lbBask) * lbS;
        let lbP = lbP0 + vec3<f32>(0.0, lbHeave, 0.0);
        position = vec4<f32>(lbP + lfbRotY(lfbRotP(lfbRotZ(position.xyz * lbS, lbAng), lbPitch), lb2.w), position.w);
        normal = lfbRotY(lfbRotP(lfbRotZ(normal, lbAng), lbPitch), lb2.w);
        lfbMeta = vec4<f32>(abs(lbBeat), clamp(lb2.y, 0.0, 1.0), select(0.0, 1.0, lfbId < ${LIFE_HERO_BUTTERFLIES}.0), lbIsBody);
      }`,
      end: /* wgsl */ `output.vLfMeta = lfbMeta;`,
    },
  },
};

/**
 * r6 post-toon fragment bit (makeToon postBits, after celToonBit): sun through the wings (stained glass, stronger
 * when back-lit), a glint on the down-stroke, a rim, a crisp dark wing margin (uv.y 0.84..0.91, anti-aliased), a peak
 * cap of 1.42 linear (above the depth of field's highlight lift at 1.05, below bloom), a red floor (never the ink crown
 * key's red 0) and the ink picture (paper wings, ink margin and body). The derivative lives in the material slot
 * (uniform control flow; no braces, lobePostLighting reads it).
 */
export const lifeButterflyPostBit: ShaderBit = {
  name: 'sim10LifeButterflyPost',
  gpu: {
    header: /* wgsl */ `
const LFB_SUN: vec3<f32> = vec3<f32>(${f4(SUN_DIR[0])}, ${f4(SUN_DIR[1])}, ${f4(SUN_DIR[2])});
`,
    fragment: {
      material: /* wgsl */ `
  let lfbFw = max(fwidth(input.vUV.y), 0.0005);
  let lfbEdgeK = smoothstep(0.84 - lfbFw * 1.4, 0.91 + lfbFw * 0.6, input.vUV.y) * (1.0 - input.vLfMeta.w);
`,
      lobePostLighting: /* wgsl */ `{
        let lfbMeta = input.vLfMeta;
        let lfbWing = 1.0 - lfbMeta.w;
        let lfbN = normalize(normal);
        let lfbV = normalize(viewDir);
        let lfbNdV = abs(dot(lfbN, lfbV));
        let lfbBack = pow(clamp(dot(-lfbV, LFB_SUN), 0.0, 1.0), 1.6);
        let lfbSunWrap = 0.45 + 0.55 * abs(dot(lfbN, LFB_SUN));
        let lfbTrans = albedo * (0.28 + 0.44 * lfbBack) * lfbSunWrap * lfbWing;
        let lfbH = normalize(lfbV + LFB_SUN);
        let lfbSpec = pow(abs(dot(lfbN, lfbH)), 10.0) * (0.35 + 0.65 * lfbMeta.x);
        let lfbRim = pow(1.0 - lfbNdV, 2.2) * (0.34 + 0.24 * lfbMeta.z);
        let lfbWarm = vec3<f32>(1.08, 0.96, 0.72);
        let lfbGlow = (albedo * 0.55 + lfbWarm * 0.45) * (lfbSpec * 0.54 + lfbRim * 0.5) * lfbWing;
        var lfbCol = finalColor + lfbTrans + lfbGlow;
        lfbCol = mix(lfbCol, vec3<f32>(0.022, 0.014, 0.008), lfbEdgeK * 0.84);
        let lfbPk = max(lfbCol.r, max(lfbCol.g, lfbCol.b));
        if (lfbPk > 1.42) {
          lfbCol = lfbCol * (1.42 / lfbPk);
        }
        lfbCol.r = max(lfbCol.r, max(0.035, lfbCol.g * 0.06));
        if (material.inkMask.x > 0.0 || material.inkMask.y < 1.19) {
          let lfbInkW = inkMaskAt(input.vPosition.xyz);
          let lfbPaper = mix(vec3<f32>(0.92, 0.87, 0.72), vec3<f32>(0.0), max(lfbEdgeK, lfbMeta.w));
          lfbCol = mix(lfbCol, lfbPaper, lfbInkW);
        }
        finalColor = lfbCol;
      }`,
    },
  },
};
