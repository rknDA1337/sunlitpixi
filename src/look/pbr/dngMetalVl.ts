import type { ShaderBit } from '@pixi/3d';
import type { ToonMaterial } from '@pixi/3d/extras';
import { CAMERA_BUS } from '../../director/cameraBus';
import { SLICE } from './sliceFlag';
import { DNG_METAL } from './pbrMetal';
import { INK_STATE } from '../inkMask';
import { registerLookTicker } from '../lookClock';
import { REFL10 } from '../refl/refl10Flag';
import { reflTagMetal } from '../refl/reflOutput';

/**
 * (wave 8 metals rollout, dng-8; lead-approved 06:5x; `?slice=1` only, `dngMetalRoll=0` = off) Metal response for the
 * vestibule-rig toons (nave and vestibule gold and iron: conduits, floor rose, abyss rim gold, lantern cages, chains,
 * brackets, braziers). Those materials are lit by the rig's analytic lights (vlP / vlC uniforms, vestibuleLight.ts), not by
 * scene lights, so makeDngMetal would lose the lamps. This post bit runs after vestibuleLightBit (and any other post bit
 * of the material) and adds what the PBR orrery ring has:
 *  - a painted reflection: the dungeon fill (shadowTint sky / zGround) looked up along the reflection vector x Fresnel;
 *  - a sharp N.H^exp highlight from each rig lamp (the sanctum gleam, from the lamps that are there);
 * through a hue-preserving soft cap on the ADDED light only (knee 0.95, ceiling 1.3 = lit gold <= 1.35; a surface already
 * above that keeps its own peak, so glow materials keep their level). Both terms x the lit weight (vlParams.x); the lamp
 * term goes out under the ink and selective-colour keys (inkMask.ts rule), like the sanctum gleam.
 * Uniforms: dmVl = [env gain, lamp gain (x ink), exponent, 0], dmF0 = [F0 rgb linear, 0].
 */
export const DNG_METAL_VL = {
  on: SLICE.on && DNG_METAL.rollout,
  /** measured gold F0 (as the sanctum gleam); env gain; lamp gain; N.H exponent */
  gold: { f0: [1.0, 0.71, 0.29] as [number, number, number], env: 1.0, spec: 1.2, exp: 140 },
  /** dark wrought iron: a grey F0 (iron 0.56 x 0.75 for the soot) and a broader lobe */
  iron: { f0: [0.42, 0.43, 0.46] as [number, number, number], env: 0.3, spec: 0.9, exp: 60 },
};

const dq: URLSearchParams | null = typeof location === 'undefined' ? null : new URLSearchParams(location.search);
const dqNum = (k: string, d: number): number => {
  const v = Number(dq?.get(k));
  return dq?.get(k) != null && Number.isFinite(v) ? v : d;
};

const DM_HEADER = /* wgsl */ `
fn dmLamp(p: vec3<f32>, n: vec3<f32>, v: vec3<f32>, lp: vec4<f32>, lc: vec4<f32>, e: f32) -> vec3<f32> {
  let d = lp.xyz - p;
  let r = max(lp.w, 1e-3);
  let d2 = dot(d, d);
  if (d2 >= r * r) {
    return vec3<f32>(0.0);
  }
  let dist = max(sqrt(d2), 1e-4);
  let x = dist / r;
  let win = (1.0 - x * x) * (1.0 - x * x);
  let att = win / (1.0 + 6.0 * x * x);
  let l = d / dist;
  let h = normalize(l + v);
  return lc.rgb * (att * pow(max(dot(n, h), 0.0), e) * smoothstep(0.0, 0.1, dot(n, l)));
}
`;

const LIGHTS = SLICE.on ? 17 : 16;
let sharedVlBit: ShaderBit | null = null;

/** Shared metal specular bit for analytic rig lights: loops dynamically over `vlMeta.x`. */
export function makeDngMetalVlBit(_count = LIGHTS): ShaderBit {
  if (sharedVlBit) return sharedVlBit;
  const pNames: string[] = [];
  const cNames: string[] = [];
  for (let i = 0; i < LIGHTS; i++) {
    pNames.push(`material.vlP${i}`);
    cNames.push(`material.vlC${i}`);
  }
  const lampBlock =
    `    let dmCount = select(min(i32(material.vlMeta.x + 0.5), ${LIGHTS}), ${LIGHTS}, material.vlMeta.x <= 0.0);\n` +
    `    var dmPs = array<vec4<f32>, ${LIGHTS}>(${pNames.join(', ')});\n` +
    `    var dmCs = array<vec4<f32>, ${LIGHTS}>(${cNames.join(', ')});\n` +
    `    for (var dmi = 0; dmi < dmCount; dmi++) {\n` +
    `      dmS += dmLamp(dmPos, dmN, dmV, dmPs[dmi], dmCs[dmi], material.dmVl.z);\n` +
    `    }`;
  sharedVlBit = {
    name: 'dngMetalVl',
    bindings: { material: { dmVl: 'vec4<f32>', dmF0: 'vec4<f32>' } },
    gpu: {
      header: DM_HEADER,
      fragment: {
        lobePostLighting: /* wgsl */ `
  {
    let dmPos = input.vPosition.xyz;
    let dmN = normalize(normal);
    let dmV = viewDir;
    var dmS = vec3<f32>(0.0);
${lampBlock}
    let dmNv = max(dot(dmN, dmV), 0.0);
    let dmFv = exp2((-5.55473 * dmNv - 6.98316) * dmNv);
    let dmF = material.dmF0.rgb + (vec3<f32>(1.0) - material.dmF0.rgb) * dmFv;
    let dmR = reflect(-dmV, dmN);
    let dmUp = smoothstep(0.3, 0.7, clamp(dmR.y * 0.5 + 0.5, 0.0, 1.0));
    // desaturated (35 % of the fill's indigo): a cool sheen, not a colour shift on the warm toon iron (r2 lantern hoods)
    let dmEnvC = mix(material.zGround.rgb, material.shadowTint.rgb, dmUp) * material.shadowTint.w;
    let dmEnv = mix(vec3<f32>(dot(dmEnvC, vec3<f32>(0.2126, 0.7152, 0.0722))), dmEnvC, 0.35);
    // the indigo reflection only on the unlit side: on lamp-lit faces it desaturated the warm iron to pink (r1 lantern)
    let dmOld = max(finalColor.r, max(finalColor.g, finalColor.b));
    let dmDark = 1.0 - smoothstep(0.06, 0.3, dot(finalColor, vec3<f32>(0.2126, 0.7152, 0.0722)));
    let dmAdd = dmF * (dmEnv * (material.dmVl.x * dmDark) + dmS * material.dmVl.y) * material.vlParams.x;
    let dmSum = finalColor + dmAdd;
    let dmPeak = max(dmSum.r, max(dmSum.g, dmSum.b));
    let dmX = max(dmPeak - 0.95, 0.0) / 0.35;
    let dmMapped = max(select(dmPeak, 0.95 + 0.35 * dmX / (1.0 + dmX), dmPeak > 0.95), min(dmOld, dmPeak));
    finalColor = dmSum * (dmMapped / max(dmPeak, 1e-5));
  }
`,
      },
    },
  };
  return sharedVlBit;
}

export const dngMetalVlBit: ShaderBit = makeDngMetalVlBit(16);

/**
 * refl-10 step 2 (`refl10=1` only): tags the rig metal for the reflection post effect (look/refl): rfM = (roughness,
 * weight, gold flag, 0), set by setDngMetalVl. Runs after dngMetalVlBit; glowing faces (the conduit's liquid core, the
 * abyss rim glow: peak > 0.9) are not tagged, so the post effect never adds on top of a light source.
 */
const dngMetalReflBit: ShaderBit = {
  name: 'dngMetalRefl10',
  outputs: { refl: 'vec4<f32>' },
  bindings: { material: { rfM: 'vec4<f32>' } },
  gpu: {
    fragment: {
      lobePostLighting: /* wgsl */ `
  {
    let rfPk = max(finalColor.r, max(finalColor.g, finalColor.b));
    let rfW = material.rfM.y * (1.0 - smoothstep(0.9, 1.1, rfPk));
    ${reflTagMetal('material.rfM.x', 'rfW', 'material.rfM.z')}
  }
`,
    },
  },
};

/** refl-10 per kind (Neon r2): roughness, weight, the painted env gain under the real reflection (gold 1.0 -> 0.55,
 *  iron 0.3 -> 0.25: camera-facing faces, where the rays miss, keep their shine), the lamp gain scale (x 0.95) */
const REFL_M = { gold: { r: 0.16, w: 0.82, env: 0.55, spec: 0.95 }, iron: { r: 0.38, w: 0.55, env: 0.25, spec: 0.95 } };

/** The post bits to pass to makeVestibuleToon (`postBits`) for a rig metal: empty when the rollout is off. */
export const dngMetalVlBits = (count = 16): ShaderBit[] =>
  DNG_METAL_VL.on ? [makeDngMetalVlBit(count), ...(REFL10.on ? [dngMetalReflBit] : [])] : [];

const live: { m: ToonMaterial; spec: number }[] = [];
let inkW = -1;

/** Set the metal uniforms on a rig toon built with `dngMetalVlBits()` (no-op when the rollout is off). */
export function setDngMetalVl(m: ToonMaterial, kind: 'gold' | 'iron'): void {
  if (!DNG_METAL_VL.on) return;
  const p = DNG_METAL_VL[kind];
  const rf = REFL10.on ? REFL_M[kind] : null;
  const spec = dqNum(kind === 'gold' ? 'dngVlGoldSpec' : 'dngVlIronSpec', p.spec * (rf ? rf.spec : 1));
  m.data.dmVl = [dqNum(kind === 'gold' ? 'dngVlGoldEnv' : 'dngVlIronEnv', rf ? rf.env : p.env), spec, dqNum(kind === 'gold' ? 'dngVlGoldExp' : 'dngVlIronExp', p.exp), 0];
  m.data.dmF0 = [...p.f0, 0];
  if (rf) m.data.rfM = [rf.r, rf.w, kind === 'gold' ? 1 : 0, 0];
  m.update();
  if (live.length === 0) {
    registerLookTicker((_time, dt) => {
      if (dt !== 0 && CAMERA_BUS.zone !== 'dungeon') {
        const p = (globalThis as { __sunlitPortal?: { feeds?: () => { entry: boolean } } }).__sunlitPortal;
        if (p?.feeds?.().entry === false) return;
      }
      const k = 1 - Math.min(1, Math.max(INK_STATE.selective, INK_STATE.mix));
      if (Math.abs(k - inkW) < 1e-4) return;
      inkW = k;
      for (const e of live) {
        (e.m.data.dmVl as Float32Array)[1] = e.spec * k;
        e.m.update();
      }
    });
  }
  live.push({ m, spec });
}
