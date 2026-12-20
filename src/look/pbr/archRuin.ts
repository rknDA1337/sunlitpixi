import type { Geometry3D, ShaderBit } from '@pixi/3d';
import { Material3D } from '@pixi/3d';
import { probeMaterial } from '../gi/probes/probeLook';
import { SLICE_SUN_DIR } from './sliceLook';
import { sliceTex } from './texLoad';
import { makePbrTriplanar } from './triplanar';
import { vcLumaPct } from './vcRef';
import { applyPbrLight, pbrLightGiBit } from './pbrLight';
import { archGroundBit, writeArchGround, type GroundPlane } from './archMill';

/**
 * Slice sword ruin materials (owner: arch-8, wave 8; `?slice=1` only, called from swordRuin.ts behind SLICE.on).
 * - stone (piers, voussoirs, pedestal, fallen blocks): the portal arch's stone (Rock043L, makePbrTriplanar 'tone' on
 *   the warm sandstone COLOR_0), a little more moss and wear than the arch (an older, broken ruin).
 * - sword: a vertex-colour-keyed metal (archMetalBit): steel (low saturation) and gold (warm, saturated) turn metallic
 *   and read the HDR environment; the cyan gem is glossy dielectric; the leather grip stays rough. A faint brushed
 *   streak along the blade breaks the reflection. The glint post bit from swordRuin.ts rides on it.
 */
const MOSS = 0x7a8c3c;

export const archMetalBit: ShaderBit = {
  name: 'archVcMetal',
  // ptA: unused here; declared so the GI probe bake (probeVoxels.ts, data.ptA) takes the sword
  bindings: { material: { amK: 'vec4<f32>', ptA: 'vec4<f32>' } },
  gpu: {
    fragment: {
      material: /* wgsl */ `
  {
    let amC = albedo;
    let amMx = max(amC.r, max(amC.g, amC.b));
    let amMn = min(amC.r, min(amC.g, amC.b));
    let amSat = 1.0 - amMn / max(amMx, 1e-3);
    let amSteel = (1.0 - smoothstep(0.4, 0.6, amSat)) * smoothstep(0.06, 0.18, amMx) * step(amC.r, amC.b + 0.02);
    let amGold = smoothstep(0.55, 0.75, amSat) * step(amC.b, amC.g) * step(amC.g, amC.r) * smoothstep(0.12, 0.3, amMx);
    let amGem = step(amC.r * 2.0, amC.g) * step(amC.r * 2.0, amC.b) * smoothstep(0.45, 0.65, amSat);
    let amM = max(amSteel, amGold);
    let amP = input.vPosition;
    let amStreak = fract(sin(dot(floor(amP.xz * 180.0), vec2<f32>(12.9898, 78.233))) * 43758.5453);
    metallic = amM * material.amK.x;
    roughness = mix(0.62, mix(material.amK.z, material.amK.y, amSteel) + (amStreak - 0.5) * 0.06 * amSteel, amM);
    roughness = clamp(mix(roughness, 0.08, amGem), 0.045, 1.0);
    // the engine derives fresnelF0 before extraBits: re-derive it, or the metal shades like a dielectric (pbrMetal.ts)
    fresnelF0 = mix(vec3<f32>(0.04), albedo, metallic);
  }
`,
    },
  },
};

export interface ArchRuinMaterials {
  stone: Material3D;
  sword: Material3D;
}

export function makeArchRuinMaterials(stoneGeo: Geometry3D, swordPostBits: ShaderBit[], ground: GroundPlane): ArchRuinMaterials {
  const stone = makePbrTriplanar({
    label: 'ruin-stone',
    texA: sliceTex('stoneA'),
    texB: sliceTex('stoneB'),
    scale: 0.75,
    sharpness: 6,
    aoStrength: 1.0,
    grade: { sat: 0.45, value: 1.0, contrast: 0.85 },
    moss: { amount: 0.75, color: MOSS, upStart: 0.4, upEnd: 0.8, heightBias: 1.3, noiseScale: 1.7 },
    detail: { freq: 4.7, strength: 0.25, fadeNear: 3, fadeFar: 9 },
    vc: { mode: 'tone', ref: vcLumaPct(stoneGeo, 0.9, 0.55), detail: 0.8, hueK: 0.1 },
    wear: { weather: 0.25, weatherFreq: 0.7, edge: 0.3, edgeCurv: [10, 40], crevMoss: 0.9, groove: 0.5 },
    pom: { depth: 0.02, fadeNear: 8, fadeFar: 14, sun: SLICE_SUN_DIR },
    vertexColors: true,
    family: 'stone',
    outline: true,
    extraBits: [archGroundBit],
  });
  // Damp root band (candidate B calibration): deeper darkening (0.60 up to ~16 cm, fading out by 45 cm, moss 0.85)
  // so the plinths seat cleanly into the terrain.
  writeArchGround(stone, ground, { ramp: 0.45, dark: 0.6, moss: 0.85, hold: 0.35 });
  const sword = new Material3D({
    label: 'ruin-sword',
    baseColor: 0xffffff,
    roughness: 0.6,
    metallic: 0,
    vertexColors: true,
    extraBits: [archMetalBit, pbrLightGiBit, ...swordPostBits],
    passes: { outline: true },
  });
  // metallic gain, steel roughness, gold roughness; (ptA marks the material for the GI probe bake, probeVoxels.ts)
  // Neon w8 r1 shared metal: metallic 0.92, roughness ~0.26 (steel 0.26, gold 0.28)
  sword.data.amK = [0.92, 0.26, 0.28, 0];
  sword.data.ptA = [1, 0, 0, 0];
  applyPbrLight(sword);
  probeMaterial(sword as never, 'meadow', 'stone');
  return { stone, sword };
}
