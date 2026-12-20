import { FlatMaterial, type Material3D, type ShaderBit } from '@pixi/3d';
import { ToonMaterial } from '@pixi/3d/extras';
import { applyToonLook, makeToon } from '../../look/materials';
import { EMISSIVE, PALETTE, lin } from '../../look/palette';
import { celToonBit } from '../../shaders/celToonBit';
import { PAINTED, makeContactShadow, makePaintedPbr } from '../../look/pbr/pbrPainted';
import { SLICE } from '../../look/pbr/sliceFlag';
import { makeDngMetal } from '../../look/pbr/pbrMetal';
import { reflLootCoinBits, reflLootGemBits, reflLootSetup } from '../../look/refl/reflLoot';

/**
 * dng-9 (wave 9 task 5, lead 15:3x option b; slice only, default ON, `dngCoin=0` = the toon coin): the
 * flying loot coins on dng-8's PBR gold (makeDngMetal 'gold', as the sanctum coin heaps: 0xe8b43a, metallic 0.95,
 * roughness 0.28, lit gold soft-capped near 1.3), so they read as metal beside the heaps instead of flat yellow chips.
 * The toon coin stays as its reference (fill copied each look tick); the coin sparkle keeps its glint and the warm
 * floor (no rim). The chest gold stays toon (standing ruling).
 */
const dqCoin = typeof location === 'undefined' ? null : new URLSearchParams(location.search);
const DNG_COIN = SLICE.on && dqCoin?.get('dngCoin') !== '0';
/**
 * Warm fill floor on the PBR coins' faces in shadow: the toon's own coinFx.x, gated off where the
 * face is already lit (coinSparkleBit's cfShade), so faces turned from the lamps stay a deep gold, never brown, and the
 * lit faces keep the metal flash. 0.5, not the toon's 0.3, keeps the ink picture (firefly 40.02) no darker than toon;
 * coin mean luma there toon 0.157, floor 0.3 0.109, 0.45 0.145 (shots/dng9/t5b). Dev knob `dngCoinFloor` (A/B).
 */
const coinFloorQ = Number(dqCoin?.get('dngCoinFloor'));
const DNG_COIN_FLOOR = dqCoin?.get('dngCoinFloor') != null && Number.isFinite(coinFloorQ) ? coinFloorQ : 0.5;

/**
 * Chest / loot materials (all from the look-dev factory, dungeon zone).
 *
 * Gems use a tiny post-lighting bit appended AFTER celToonBit: `finalColor += albedo * gemGlow.rgb`.
 * Unlike the factory's flat `zEmissive`, this glow follows the vertex colour, so the facet painting
 * (light table, dark pavilion) still reads while the gem glows from within (art bible: ruby <= 1.6,
 * loot gems 1.4, both below the bloom threshold). A per-channel tint lets the relic core glow GOLD
 * from cream facets instead of burning to white.
 */
export const chestGemGlowBit: ShaderBit = {
  name: 'creaturesGemGlow',
  bindings: { material: { gemGlow: 'vec4<f32>' } },
  gpu: { fragment: { lobePostLighting: /* wgsl */ `finalColor += albedo * material.gemGlow.rgb;` } },
  gl: { fragment: { lobePostLighting: /* glsl */ `finalColor += albedo * material.gemGlow.rgb;` } },
};

/**
 * Loot coins: the dungeon fill is blue-violet, so gold faces turned from both point lights went
 * olive-black. After the toon result this bit adds (all x albedo, so gold stays gold):
 *  x  a small "catching the room's glow" floor (shadow side reads as deep gold),
 *  y  a warm Fresnel rim (coin edges and faces turned away still outline in gold),
 *  z  a glint when a face turns square to the camera (tumbling coins twinkle; w = start of the glint).
 * Floor and rim fade out on faces the finale light already lights (no pastel wash in the burst);
 * steady-state peak stays near the toon cap; only the brief glint reaches the soft bloom knee.
 */
export const coinSparkleBit: ShaderBit = {
  name: 'creaturesCoinSparkle',
  bindings: { material: { coinFx: 'vec4<f32>' } },
  gpu: {
    fragment: {
      lobePostLighting: /* wgsl */ `{
    let cfV = clamp(abs(dot(normal, viewDir)), 0.0, 1.0);
    let cfRim = pow(1.0 - cfV, 3.0);
    let cfGlint = smoothstep(material.coinFx.w, 1.0, cfV);
    let cfShade = 1.0 - smoothstep(0.25, 0.75, dot(finalColor, vec3<f32>(0.2126, 0.7152, 0.0722)));
    finalColor += albedo * ((material.coinFx.x + material.coinFx.y * cfRim) * cfShade + material.coinFx.z * cfGlint * (0.35 + 0.65 * cfShade));
  }`,
    },
  },
  gl: {
    fragment: {
      lobePostLighting: /* glsl */ `{
    float cfV = clamp(abs(dot(normal, viewDir)), 0.0, 1.0);
    float cfRim = pow(1.0 - cfV, 3.0);
    float cfGlint = smoothstep(material.coinFx.w, 1.0, cfV);
    float cfShade = 1.0 - smoothstep(0.25, 0.75, dot(finalColor, vec3(0.2126, 0.7152, 0.0722)));
    finalColor += albedo * ((material.coinFx.x + material.coinFx.y * cfRim) * cfShade + material.coinFx.z * cfGlint * (0.35 + 0.65 * cfShade));
  }`,
    },
  },
};

/** Coin sparkle defaults: floor, rim, glint, glint start (|N.V|). */
export const COIN_FX: [number, number, number, number] = [0.3, 0.55, 0.45, 0.9];
/** Chest + relic gold: same gated fill and rim so the trims never go olive in shade; no glint on big faces. */
export const GOLD_FX: [number, number, number, number] = [0.22, 0.4, 0, 0.9];

export function makeGemMaterial(glow: number, outline = false, label = 'chest-gem', extra: ShaderBit[] = []): ToonMaterial {
  const m = new ToonMaterial({
    baseColor: 0xffffff,
    vertexColors: true,
    bands: 2,
    rimIntensity: 0.6,
    rimPower: 3,
    specularSize: 0.2,
    outline,
    label,
    extraBits: [celToonBit, chestGemGlowBit, ...extra],
  });
  applyToonLook(m, 'crystal', 'dungeon', { color: 0xffffff, emissive: { color: 0xffffff, strength: 0 } });
  setGemGlow(m, glow);
  return m;
}

/** Neutral glow (follows the vertex colour). */
export function setGemGlow(m: ToonMaterial, glow: number): void {
  m.data.gemGlow = [glow, glow, glow, 0];
}

/** Glow tinted toward a palette colour (linear tint x strength): cream facets glow gold, not white. */
export function setGemGlowTint(m: ToonMaterial, hex: number, strength: number): void {
  const c = lin(hex);
  m.data.gemGlow = [c[0] * strength, c[1] * strength, c[2] * strength, 0];
}

/** Factory emissive (flat colour x strength) for the seam ring / glow sheet. */
export function setToonGlow(m: ToonMaterial, hex: number, strength: number): void {
  m.data.zEmissive = strength > 0 ? lin(hex, Math.min(strength, EMISSIVE.ceiling)) : [0, 0, 0, 0];
}

export interface ChestMaterials {
  wood: ToonMaterial | Material3D;
  gold: ToonMaterial;
  ruby: ToonMaterial;
  seam: ToonMaterial;
  coin: ToonMaterial | Material3D;
  gem: ToonMaterial;
  /** wave 8 item 7 (SLICE only): the soft contact shadow under the chest (Mesh3D options) */
  contact?: ReturnType<typeof makeContactShadow>;
}

export function makeChestMaterials(): ChestMaterials {
  const zone = 'dungeon' as const;
  const coin = makeToon('metalGold', { vertexColors: true, zone, outline: false, postBits: [coinSparkleBit], label: 'chest-coin' });
  coin.data.coinFx = [...COIN_FX];
  const coinPbr = DNG_COIN ? makeDngMetal('gold', coin, { label: 'chest-coin-pbr', extraBits: [coinSparkleBit, ...reflLootCoinBits()] }) : null;
  if (coinPbr) coinPbr.data.coinFx = [DNG_COIN_FLOOR, 0, COIN_FX[2], COIN_FX[3]];
  // + gem glow (wave 3): the trims light up from within as the ink beat crests (HeroChest.setTrimGlow); 0 otherwise
  const gold = makeToon('metalGold', { vertexColors: true, zone, postBits: [coinSparkleBit, chestGemGlowBit], label: 'chest-gold' });
  gold.data.coinFx = [...GOLD_FX];
  gold.data.gemGlow = [0, 0, 0, 0];
  const woodToon = makeToon('wood', { vertexColors: true, zone, label: 'chest-wood' });
  // refl-10 step 5A (refl10=1 only; reflLoot.ts): cut-gem shading on the clasp ruby + loot gems, coin polish
  const ruby = makeGemMaterial(1.1, true, 'chest-ruby', reflLootGemBits());
  // 0.9, not 1.4: at 1.4 the bright channels hit the tone curve's white burn and the gems went pastel
  const gem = makeGemMaterial(0.9, false, 'chest-loot-gem', reflLootGemBits());
  reflLootSetup([ruby, gem], coinPbr);
  // wave 8 item 7 (pbr-8, lead-approved, SLICE only): painted PBR walnut (pbrPainted.ts; the toon stays as its ref).
  // The gold stays toon for now: dng-8's PBR gold renders darker in the ink-picture trailer (trailer29), so the
  // selective key no longer burns the bands to cream (shots/pbr/w8g/painted2-sheet.png)
  return {
    wood: SLICE.on ? makePaintedPbr(woodToon, { ...PAINTED.chestWood, label: 'chest-wood' }) : woodToon,
    gold,
    ruby,
    seam: makeToon('ember', {
      vertexColors: true,
      color: 0xffffff,
      zone,
      emissive: { color: PALETTE.emberGold, strength: 0 },
      label: 'chest-seam',
    }),
    coin: coinPbr ?? coin,
    gem,
    contact: SLICE.on ? makeContactShadow(1.86, 1.3, 0.6) : undefined,
  };
}

/**
 * Relic star-rays: soft light wedges behind the Sun-Crest relic disc. Vertex alpha shapes each ray (a hot spine in a wide soft wedge, a fading
 * tip); `relicRay` x = intensity, y = time (s, from the finale; deterministic), z = twinkle depth (neighbouring rays
 * breathe out of phase: uv.x = the ray's phase 0..1), w = peak gain. Additive through the premultiplied blend (alpha
 * 1/256, albedo x 256; the end-card motes and the sanctum shaft motes use the same path). The output is vertex colour
 * (<= 1) x vertex alpha x intensity x twinkle x gain, so the gain IS the HDR peak: 2.2 = the relic core's peak (art
 * bible 5: just above the bloom threshold 2.0, a faint bloom only; far under the 5.0 ceiling).
 */
export const relicRayBit: ShaderBit = {
  name: 'creaturesRelicRay',
  bindings: { material: { relicRay: 'vec4<f32>' } },
  gpu: {
    fragment: {
      material: /* wgsl */ `{
    let rrTw = 1.0 - material.relicRay.z * (0.5 + 0.5 * sin(material.relicRay.y * 2.4 + input.vUV.x * 6.2831853));
    let rrA = max(alpha * material.relicRay.x * material.relicRay.w * rrTw, 0.0);
    albedo = albedo * (rrA * 256.0);
    alpha = 1.0 / 256.0;
  }`,
    },
  },
  gl: {
    fragment: {
      material: /* glsl */ `{
    float rrA = max(alpha * material.relicRay.x * material.relicRay.w, 0.0);
    albedo = albedo * (rrA * 256.0);
    alpha = 1.0 / 256.0;
  }`,
    },
  },
};

/** Star-ray peak gain (relicRay.w); see `relicRayBit`. */
const RELIC_RAY_PEAK = 2.2;

export function makeRelicRayMaterial(): FlatMaterial {
  const m = new FlatMaterial({
    baseColor: 0xffffff,
    vertexColors: true,
    alphaMode: 'blend',
    doubleSided: true,
    fog: false,
    extraBits: [relicRayBit],
    label: 'relic-rays',
  });
  m.state.depthMask = false;
  m.data.relicRay = [0, 0, 0.45, RELIC_RAY_PEAK];
  return m;
}

/** Star-ray intensity (0 = off) and the twinkle clock. */
export function setRelicRays(m: FlatMaterial, intensity: number, time: number): void {
  m.data.relicRay = [Math.max(0, intensity), time, 0.45, RELIC_RAY_PEAK];
}
