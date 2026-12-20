import type { Material3D, ShaderBit } from '@pixi/3d';
import type { ToonMaterial } from '@pixi/3d/extras';
import { INK_STATE } from '../inkMask';
import { registerLookTicker } from '../lookClock';
import { lin } from '../palette';
import { PBR_METAL } from '../pbr/pbrMetal';
import { REFL10 } from './refl10Flag';
import { reflTag } from './reflOutput';

/**
 * refl-10 step 5A (owner: refl-10, wave 10; `refl10=1` only): the burst loot.
 *
 * Cut gems (`cutGemBit`, appended after the gem ToonMaterial's glow bit): the 4 loot gem models (ruby, cyan, magenta,
 * topaz; flat-shaded brilliant cuts) are told apart by the HUE of the vertex colour. Each facet mirrors a hashed
 * environment cell of its reflection vector (dark pavilion / jewel body / bright rim-coloured facets that change as the
 * gem tumbles), plus a per-facet jitter; "fire" = the same cell hash along 3 rays refracted in (IOR 1.68 / 1.72 / 1.76)
 * and bounced off a virtual pavilion facet (coloured where the rays split); a Fresnel rim and a crown flash; soft cap
 * (knee 1.15, ceiling 1.48: steady <= ~1.55); then brief glints (only these may cross the bloom threshold): a facet in
 * one of the brightest cells twinkles on its own phase (sin^6), plus an N.H^480 star toward the oculus that blinks on
 * a second phase (never steady), capped 2.45.
 * Under the ink keys the gem returns to today's toon + glow. Tagged as glass for the reflection effect (roughness 0.04).
 * No facet ridges (fwidth): a derivative needs uniform control flow, which the slot cannot promise.
 *
 * Coins (the PBR gold coin, dng-9): two finishes (struck rim / boss 0.10, satin field 0.30), a sharper view gloss and a
 * smaller wrapped pool (pmK, pmK3; Neon r5 pool 0.38, gloss 4.2), ceiling 1.35; a brief warm flash toward the oculus
 * (smoothstep(0.35, 1, N.H^160) x 2.2, after the cap, blinking per coin: no steady crescent; under the ink keys:
 * today's coin); the shadow-side floor 0.22 in colour frames, 0.5 under the
 * ink picture so the end card stays no darker than baseline.
 */

const GEM = {
  //            pavilion   body       fire       rim        sparkle   (Neon r4, sRGB)
  ruby: [0x4a0416, 0xd41135, 0xff5438, 0xffd6cc, 0xfff2e6],
  cyan: [0x103a5c, 0x16c4e8, 0x78f4ff, 0xd8faff, 0xf4ffff],
  magenta: [0x3b0a4c, 0xc828c8, 0xff6ce0, 0xf6ccff, 0xfff0ff],
  topaz: [0x522004, 0xe89214, 0xffd84d, 0xfff0b8, 0xfffce6],
} as const;
const v3 = (h: number): string => {
  const c = lin(h);
  return `vec3<f32>(${c[0].toFixed(5)}, ${c[1].toFixed(5)}, ${c[2].toFixed(5)})`;
};
const set = (k: keyof typeof GEM): string =>
  `cgPav = ${v3(GEM[k][0])}; cgBody = ${v3(GEM[k][1])}; cgFire = ${v3(GEM[k][2])}; cgRim = ${v3(GEM[k][3])}; cgSpk = ${v3(GEM[k][4])};`;

export const cutGemBit: ShaderBit = {
  name: 'cutGemRefl10',
  outputs: { refl: 'vec4<f32>' },
  bindings: { material: { cgL: 'vec4<f32>', cgK: 'vec4<f32>', cgF: 'vec4<f32>', cgE: 'vec4<f32>', cgG: 'vec4<f32>' } },
  gpu: {
    fragment: {
      lobePostLighting: /* wgsl */ `
  {
    let cgN = normalize(normal);
    let cgV = normalize(viewDir);
    let cgL = normalize(material.cgL.xyz - input.vPosition);
    let cgH = normalize(cgL + cgV);
    let cgNdV = clamp(abs(dot(cgN, cgV)), 0.0, 1.0);
    let cgNdH = max(dot(cgN, cgH), 0.0);
    // the gem's hue class (its facets mix the colour with white or dark: the hue survives the normalisation)
    let cgA = max(albedo, vec3<f32>(1e-4));
    let cgQ = cgA / max(cgA.r, max(cgA.g, cgA.b));
    var cgPav: vec3<f32>; var cgBody: vec3<f32>; var cgFire: vec3<f32>; var cgRim: vec3<f32>; var cgSpk: vec3<f32>;
    if (cgQ.r < 0.6) { ${set('cyan')} }
    else if (cgQ.b - cgQ.g > 0.2) { ${set('magenta')} }
    else if (cgQ.g - cgQ.b > 0.2) { ${set('topaz')} }
    else { ${set('ruby')} }
    // facet scintillation: each facet mirrors a hashed environment cell (its reflection vector, quantised at cgE.x
    // cells per unit), so the facets alternate dark pavilion / jewel body / bright as the gem tumbles; up-facing
    // reflections see the lit vault more often; cgE.y mixes it with the plain oculus lighting; +-cgF.z facet jitter
    let cgR = reflect(-cgV, cgN);
    let cgEnv0 = fract(sin(dot(floor(cgR * material.cgE.x + vec3<f32>(0.5)), vec3<f32>(12.9898, 78.233, 37.719))) * 43758.5453);
    let cgEnv = clamp(cgEnv0 * 0.8 + 0.2 * smoothstep(-0.2, 0.9, cgR.y), 0.0, 1.0);
    let cgHf = fract(sin(dot(floor(cgN * 16.0), vec3<f32>(39.346, 11.135, 83.155))) * 43758.5453);
    let cgJ = (cgHf - 0.5) * 2.0 * material.cgF.z;
    let cgLit = 0.18 + 0.82 * smoothstep(-0.35, 0.75, dot(cgN, cgL));
    var cgC = mix(cgPav, cgBody, clamp(mix(cgLit, pow(cgEnv, material.cgE.z), material.cgE.y) * (1.0 + cgJ), 0.0, 1.0));
    // the brightest cells: the facet flashes toward the rim colour (black / jewel / white facets: a brilliant)
    cgC += cgRim * smoothstep(0.78, 1.0, cgEnv) * material.cgE.w;
    // dispersion fire: the same cell test along 3 rays refracted in (IOR 1.68 / 1.72 / 1.76) and bounced off a virtual
    // pavilion facet: in a bright cell the facet flashes warm white, where a cell edge splits the rays it flashes coloured
    let cgNi = normalize(-cgN + vec3<f32>(0.0, -0.55, 0.0));
    let cgFq = material.cgE.x * 1.7;
    let cgFk = vec3<f32>(27.619, 57.583, 13.271);
    let cgFr = fract(sin(dot(floor(reflect(refract(-cgV, cgN, 1.0 / 1.68), cgNi) * cgFq + vec3<f32>(0.5)), cgFk)) * 43758.5453);
    let cgFg = fract(sin(dot(floor(reflect(refract(-cgV, cgN, 1.0 / 1.72), cgNi) * cgFq + vec3<f32>(0.5)), cgFk)) * 43758.5453);
    let cgFb = fract(sin(dot(floor(reflect(refract(-cgV, cgN, 1.0 / 1.76), cgNi) * cgFq + vec3<f32>(0.5)), cgFk)) * 43758.5453);
    let cgFire3 = smoothstep(vec3<f32>(material.cgF.x), vec3<f32>(1.0), vec3<f32>(cgFr, cgFg, cgFb));
    cgC += cgFire * cgFire3 * material.cgF.y + cgBody * pow(cgNdV, 1.8) * 0.12;
    // Fresnel rim, crown flash, a share of the old glow, a share of the scene-lit toon (the room still tints it)
    cgC += cgRim * pow(1.0 - cgNdV, 4.2) * 0.6;
    cgC += cgSpk * pow(cgNdH, 220.0) * 1.25;
    cgC += albedo * material.gemGlow.rgb * material.cgK.x;
    cgC = mix(cgC, finalColor, material.cgK.y);
    // steady soft cap (hue preserving): knee cgK.z, ceiling cgK.w
    let cgPk = max(cgC.r, max(cgC.g, cgC.b));
    let cgKn = material.cgK.z;
    let cgSp = max(material.cgK.w - cgKn, 1e-3);
    if (cgPk > cgKn) {
      let cgX = (cgPk - cgKn) / cgSp;
      cgC *= (cgKn + cgSp * cgX / (1.0 + cgX)) / cgPk;
    }
    // brief glints (the only part that may cross the bloom threshold 2.0): a facet whose cell is among the brightest
    // (cgEnv0 > cgF.w) twinkles on its own phase (sin^6 at cgG.y rad/s: above bloom ~1/5 of each 0.7 s cycle), plus
    // the N.H^480 star where a facet lines up with the oculus, which blinks on a second phase (so a resting gem with a
    // still camera never holds a steady star); cgG.x gain, capped 2.45
    let cgTw = pow(max(sin(material.cgG.z * material.cgG.y + cgHf * 61.0), 0.0), 6.0) * smoothstep(material.cgF.w, 1.0, cgEnv0);
    let cgTs = pow(max(sin(material.cgG.z * material.cgG.y * 0.83 + cgHf * 37.0 + 1.3), 0.0), 6.0);
    cgC = min(cgC + cgSpk * (cgTw + pow(cgNdH, 480.0) * cgTs) * material.cgG.x, vec3<f32>(2.45));
    cgC.r = max(cgC.r, max(cgC.g * 0.06, 0.025));
    // under the ink keys (cgL.w): today's toon + glow gem (the ink picture and the end card stay as they are)
    cgC = mix(cgC, finalColor, material.cgL.w);
    finalColor = cgC;
    let cgLu = dot(cgC, vec3<f32>(0.2126, 0.7152, 0.0722));
    ${reflTag('glass', '0.04', '0.9 * (1.0 - smoothstep(1.1, 1.5, cgLu))')}
  }
`,
    },
  },
};

/** The brief warm coin flash toward the oculus (after coinSparkleBit, after the metal's soft cap). It blinks per coin
 * (sin^2 at cfT.y rad/s, phase from the coin's 1/3 m world cell), so a resting coin under a still camera never holds a
 * steady crescent above the bloom threshold; tumbling coins flash when the lobe and the blink meet. */
export const coinFlashBit: ShaderBit = {
  name: 'coinFlashRefl10',
  bindings: { material: { cfOc: 'vec4<f32>', cfT: 'vec4<f32>' } },
  gpu: {
    fragment: {
      lobePostLighting: /* wgsl */ `
  {
    let cfN = normalize(normal);
    let cfL = normalize(material.cfOc.xyz - input.vPosition);
    let cfH = normalize(cfL + normalize(viewDir));
    let cfS = pow(max(dot(cfN, cfH), 0.0), 160.0);
    let cfHs = fract(sin(dot(floor(input.vPosition * 3.0), vec3<f32>(12.9898, 78.233, 37.719))) * 43758.5453);
    let cfTw = pow(max(sin(material.cfT.x * material.cfT.y + cfHs * 61.0), 0.0), 2.0);
    finalColor += vec3<f32>(1.0, 0.88, 0.55) * min(smoothstep(0.35, 1.0, cfS) * material.cfOc.w, 2.25) * cfTw;
  }
`,
    },
  },
};

/** Extra bits for the loot gem ToonMaterial: none when `refl10` is off. */
export const reflLootGemBits = (): ShaderBit[] => (REFL10.on ? [cutGemBit] : []);
/** Extra bits for the PBR coin: none when `refl10` is off. */
export const reflLootCoinBits = (): ShaderBit[] => (REFL10.on ? [coinFlashBit] : []);

/** cut-gem knobs: fire threshold (top share of fire cells), fire gain, facet jitter, glint cell threshold, env cells per
 *  unit, env mix (vs plain oculus lighting), env value exponent (higher: more dark facets), bright-facet flash, glint
 *  gain, twinkle rate rad/s, share of today's glow, share of the scene-lit toon */
const GEM_FX = { fire: 0.72, fireGain: 0.95, jitter: 0.26, spark: 0.8, cells: 2.2, envMix: 1.0, envExp: 2.8, flash: 0.9, glint: 2.35, rate: 9, glowShare: 0.05, toonShare: 0.04 };
const COIN_FX_Z = 0.45;
const COIN_FX_W = 0.9;

/** Bind the loot uniforms and the ink-aware ticker (no-op when `refl10` is off). */
export function reflLootSetup(gems: ToonMaterial[], coin: Material3D | null): void {
  if (!REFL10.on) return;
  const oc = PBR_METAL.ocPos;
  for (const gem of gems) {
    gem.data.cgL = [oc[0], oc[1], oc[2], 0];
    gem.data.cgK = [GEM_FX.glowShare, GEM_FX.toonShare, 1.15, 1.48];
    gem.data.cgF = [GEM_FX.fire, GEM_FX.fireGain, GEM_FX.jitter, GEM_FX.spark];
    gem.data.cgE = [GEM_FX.cells, GEM_FX.envMix, GEM_FX.envExp, GEM_FX.flash];
    gem.data.cgG = [GEM_FX.glint, GEM_FX.rate, 0, 0];
    gem.update();
  }
  // the coin's own values today (makeDngMetal + chestMaterials): the ink picture and the end card keep them
  const old = coin
    ? { pmK: [...(coin.data.pmK as number[])], pmK3: [...(coin.data.pmK3 as number[])], pmCap: [...(coin.data.pmCap as number[])], fx: [...(coin.data.coinFx as number[])] }
    : null;
  const NEW = { pmK: [0.96, 0.1, 0, 0.3], pmK3: [0.38, 4.2, 72, PBR_METAL.ocExp], pmCap: [PBR_METAL.knee, 1.35, 0, 0], fx: [0.22, 0, COIN_FX_Z, COIN_FX_W] };
  const mixv = (a: number[], b: number[], t: number): number[] => a.map((v, i) => v + (b[i] - v) * t);
  const coinAt = (ink: number): void => {
    if (!coin || !old) return;
    coin.data.pmK = mixv(NEW.pmK, old.pmK, ink);
    coin.data.pmK3 = mixv(NEW.pmK3, old.pmK3, ink);
    coin.data.pmCap = mixv(NEW.pmCap, old.pmCap, ink);
    coin.data.coinFx = mixv(NEW.fx, old.fx, ink);
    coin.data.cfOc = [oc[0], oc[1], oc[2], 2.2 * (1 - ink)];
    coin.update();
  };
  if (coin) coin.data.cfT = [0, 11, 0, 0];
  coinAt(0);
  // live tuning handle (refl10=1 only): material.data.cgK / cgF on the gems; coinNew (pmK, pmK3, pmCap, fx) for the coin
  (globalThis as Record<string, unknown>).__sunlitLoot = { gems, coin, coinNew: NEW };
  registerLookTicker((time) => {
    // the ink keys: the ink picture (mix, fast: 0.1 = all the way) and the selective-colour keys
    const keys = Math.min(1, Math.max(INK_STATE.mix * 10, INK_STATE.selective));
    for (const gem of gems) {
      gem.data.cgL = [oc[0], oc[1], oc[2], keys];
      (gem.data.cgG as number[])[2] = time;
      gem.update();
    }
    if (coin) coin.data.cfT = [time, 11, 0, 0];
    coinAt(keys);
  });
}
