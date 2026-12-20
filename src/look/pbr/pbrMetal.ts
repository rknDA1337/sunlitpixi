import type { ShaderBit } from '@pixi/3d';
import { Material3D } from '@pixi/3d';
import type { ToonMaterial } from '@pixi/3d/extras';
import { PROBE_TOON_WGSL, probeMaterial } from '../gi/probes/probeLook';
import { INK_STATE } from '../inkMask';
import { registerLookTicker } from '../lookClock';
import { lin } from '../palette';
import { runePulseBit } from '../runePulse';
import { REFL10 } from '../refl/refl10Flag';
import { reflTagMetal } from '../refl/reflOutput';

/**
 * Dungeon PBR metal (owner: dng-8, wave 8 "metals"; `?slice=1` only: every call site is behind `SLICE.on`). Other
 * members import it read-only (tell dng-8 before a change). Trial object: the orrery's middle ring (TreasureSanctum).
 *
 * A `Material3D` (metallic, GGX, reads `view.environment`), lit by the scene's point lights (the sanctum's room light and
 * niche light) in toon-compatible units. pbrLight.ts drops point-light specular and scales the point pool by
 * (1 - metallic), so a metal under it is black away from the IBL; this bit owns the light instead:
 *  - highlights: the engine's GGX term per light, clamped (`pmK2.z`) and with the attenuation clamped (a lamp a few cm
 *    away cannot overflow fp32, the M3 gate fix in pbrLight.ts);
 *  - room reflection (`pmK2.y`): a broad lobe per lamp, albedo x light x (pool sqrt(N.L) + a wide gloss gain N.H^exp; `pmK3`),
 *    the toon pool's soft compression: a rough metal mirrors the lit room around the lamp, which the flat dungeon cube
 *    cannot give; the gloss slides with the camera;
 *  - painted environment (`pmK2.x`): the toon fill (shadowTint / zGround, copied from a toon reference material each
 *    frame) looked up along the reflection vector (ground below the horizon, sky above), x Fresnel (F0 -> 1 at grazing:
 *    a natural rim) x the GI probe fill + bounce;
 *  - the engine's IBL stays (it reads `view.environment`): with today's flat 0x182048 dungeon cube it is near black on
 *    gold, so a real dungeon cube (light-8) will add on top: lower `fill` then;
 *  - soft cap (hue preserving) knee `pmCap.x`, ceiling `pmCap.y` (lit gold <= 1.35 linear: tonemapHue burns above
 *    ~1.3, bloom threshold 2.0), optional hot-core whitening (`pmCap.z`, default 0 to avoid cream clipping); then emissive and
 *    the rune pulse (celToonBit's weights: walls 0.3, floors 1).
 * Albedo: vertex colour x `pmTint` (#E8B43A gold tint); roughness from the
 * vertex luma (bright gold `pmK.y`, deep gold `pmK.w`) + a faint breakup + the engine's specular AA.
 * Dev: `dngMetalDbg=1` paints pixels whose lit peak passed the ceiling before the cap (red) over a grey picture.
 */
export const PBR_METAL = {
  gold: { color: 0xe8b43a, palette: 0xf2bd3d, metallic: 0.95, roughness: 0.28, roughnessDeep: 0.34 },
  iron: { color: 0x3a3d4c, palette: 0x3a3d4c, metallic: 0.88, roughness: 0.48, roughnessDeep: 0.58 },
  /** painted env share; 1.0 -> 0.35 once light-8's dungeon cube landed (03:1x: middle-ring R-clipped px 758 -> 220) */
  fill: 0.35,
  broad: 1.0,
  specMax: 24,
  knee: 0.95,
  ceil: 1.3,
  /** hot-core whitening of the compressed highlight (0 = pure hue-preserving cap; 0.35 burned the top arc to cream) */
  hot: 0,
  /**
   * broad lobe: wrapped pool weight, view-dependent gloss gain and N.H exponent (v2: pool 0.4 + gloss 1.5 read dull bronze,
   * ring luma 90 vs toon 113; x2.2 = toon level, shots/dng7/_dbg/orrClose-bracket.png)
   */
  pool: 1.0,
  gloss: 3.3,
  glossExp: 24,
  /**
   * (wave 8 gleam, lead-approved 05:5x) the oculus core as a sharp view-dependent highlight on low-roughness gold: a virtual
   * light at the sanctum oculus, N.H^ocExp x ocGain x Fresnel, before the soft cap (so lit gold stays <= ceil). The cube
   * cannot give it: the face-on ring mirrors only the broad belt (roughness 0.28 vs 0.16 changed nothing).
   * World position = sanctum container (dungeon-local 16, -4.5, -52) + OCULUS (0.55, 12, -2.35) + DUNGEON_ORIGIN (0, -80, -300).
   */
  ocPos: [16.55, -72.5, -354.35] as [number, number, number],
  /** r3 (06:2x): exp 180 lit the whole flat top face as a pale band; 450 = a short streak that slides with the camera */
  ocGain: 2.4,
  ocExp: 450,
};

const dq: URLSearchParams | null = typeof location === 'undefined' ? null : new URLSearchParams(location.search);
const dqNum = (k: string, d: number): number => {
  const v = Number(dq?.get(k));
  return dq?.get(k) != null && Number.isFinite(v) ? v : d;
};

/** The trial switch (default ON with the slice): `dngMetal=0` keeps the toon ring for an A/B. */
/**
 * trial = the orrery middle ring (wave 8, `dngMetal=0` off). rollout = the rest of the dungeon metal (lead 06:5x,
 * `dngMetalRoll=0` off): the sanctum gold on makeDngMetal, the nave / vestibule rig toons through dngMetalVl.ts.
 */
export const DNG_METAL = { trial: dq?.get('dngMetal') !== '0', rollout: dq?.get('dngMetal') !== '0' && dq?.get('dngMetalRoll') !== '0' };

export const pbrMetalBit: ShaderBit = {
  name: 'dngPbrMetal',
  requires: [runePulseBit],
  textures: ['giProbe'],
  bindings: {
    material: {
      pmK: 'vec4<f32>',
      pmTint: 'vec4<f32>',
      pmK2: 'vec4<f32>',
      pmCap: 'vec4<f32>',
      pmK3: 'vec4<f32>',
      pmOc: 'vec4<f32>', // oculus world xyz, gain (0 = off); the exponent is pmK3.w
      pmFill: 'vec4<f32>',
      pmGround: 'vec4<f32>',
      zGi: 'vec4<f32>',
      runePulse: 'vec4<f32>',
      runeOrigin: 'vec4<f32>',
      // ptA: unused here; declared so the GI probe bake (probeVoxels.ts, data.ptA) takes the metal like the toon it replaces
      ptA: 'vec4<f32>',
    },
  },
  gpu: {
    header: PROBE_TOON_WGSL,
    fragment: {
      // after the engine's material slot: albedo = vertex colour x baseColor (the ring tint); re-derive F0 from it
      material: /* wgsl */ `
  {
    let pmVcL = dot(albedo, vec3<f32>(0.2126, 0.7152, 0.0722));
    albedo *= material.pmTint.rgb;
    metallic = material.pmK.x;
    let pmDeep = 1.0 - smoothstep(0.3, 0.45, pmVcL);
    let pmCell = floor(input.vPosition.xyz * 23.0);
    let pmN = fract(sin(dot(pmCell, vec3<f32>(12.9898, 78.233, 37.719))) * 43758.5453);
    roughness = mix(material.pmK.y, material.pmK.w, pmDeep) + (pmN - 0.5) * 0.04;
    roughness = clamp(max(roughness, 0.045) + geometricRoughness, 0.0, 1.0);
    fresnelF0 = mix(vec3<f32>(0.04), albedo, metallic);
  }
`,
      lobePreLighting: /* wgsl */ `
  var pmSpec = vec3<f32>(0.0);
  var pmBroad = vec3<f32>(0.0);
  let pmPrev = directLight;
`,
      lobePerLight: /* wgsl */ `
    {
      // this bit owns the light: undo the lobe's add (no huge GGX term ever enters directLight)
      directLight = pmPrev;
      let pmDir = select(1.0, material.pmK.z, light.kind == LIGHT_DIRECTIONAL);
      let pmC = light.color * min(attenuation, 16.0) * shadow * pmDir;
      pmSpec += min(specular, vec3<f32>(material.pmK2.z)) * pmC * nDotL;
      // the broad lobe: the wrapped pool (v1's level) + a wide view-dependent gloss on top (it slides with the camera)
      let pmGloss = pow(nDotH, material.pmK3.z) * material.pmK3.y;
      pmBroad += pmC * (material.pmK3.x * sqrt(nDotL) + pmGloss);
    }
`,
      lobePostLighting: /* wgsl */ `
  {
    let pmGi = giProbeToon(input.vPosition.xyz, normal, material.zGi);
    // the painted environment is looked up along the REFLECTION vector (a metal mirrors its surroundings): ground below the
    // horizon, sky fill above, a soft horizon band; curved bands then show the two tones like polished metal
    let pmRv = reflect(-viewDir, normal);
    let pmUp = smoothstep(0.3, 0.7, clamp(pmRv.y * 0.5 + 0.5, 0.0, 1.0));
    let pmEnvC = mix(material.pmGround.rgb, material.pmFill.rgb, pmUp) * material.pmFill.w * pmGi.w + pmGi.rgb;
    let pmFv = exp2((-5.55473 * nDotV - 6.98316) * nDotV);
    let pmEnvF = fresnelF0 + (vec3<f32>(f90) - fresnelF0) * pmFv;
    let pmBMax = max(pmBroad.r, max(pmBroad.g, pmBroad.b));
    // the oculus gleam: low roughness only, sanctum only (fades 10-15 m from the oculus), facing it only
    let pmOl = material.pmOc.xyz - input.vPosition.xyz;
    let pmOd = length(pmOl);
    let pmOL = pmOl / max(pmOd, 1e-4);
    let pmOH = normalize(pmOL + viewDir);
    // tinted by measured gold F0 (linear 1, 0.71, 0.29), not the saturated toon albedo: the hue-preserving cap holds the
    // red channel, so the glint reads through green and blue (hue ~40 deg sRGB: yellower than the toon rings, never cream)
    let pmOk = material.pmOc.w * (1.0 - smoothstep(0.25, 0.5, roughness)) * (1.0 - smoothstep(10.0, 15.0, pmOd)) * smoothstep(0.0, 0.1, dot(normal, pmOL));
    let pmOcF0 = vec3<f32>(1.0, 0.71, 0.29);
    let pmOcSpec = (pmOcF0 + (vec3<f32>(1.0) - pmOcF0) * pmFv) * (pow(max(dot(normal, pmOH), 0.0), max(material.pmK3.w, 1.0)) * pmOk);
    let pmLit = ambient * occlusion + pmOcSpec
              + pmEnvC * pmEnvF * occlusion * material.pmK2.x
              + albedo * pmBroad / (1.0 + pmBMax * 0.45) * material.pmK2.y
              + pmSpec;
    let pmPeak = max(pmLit.r, max(pmLit.g, pmLit.b));
    let pmKnee = material.pmCap.x;
    let pmCeil = max(material.pmCap.y, pmKnee + 1e-3);
    let pmX = max(pmPeak - pmKnee, 0.0) / (pmCeil - pmKnee);
    let pmMapped = select(pmPeak, pmKnee + (pmCeil - pmKnee) * pmX / (1.0 + pmX), pmPeak > pmKnee);
    // hot core: what the shoulder compresses leans toward the peak's white (pmCap.z), as a filmic shoulder would; the
    // peak channel never rises, so the ceiling holds
    let pmCapped = pmLit * (pmMapped / max(pmPeak, 1e-5));
    let pmHot = clamp(pmX / (1.0 + pmX), 0.0, 1.0) * material.pmCap.z;
    // pmCap.w (opt-in, inkKeyDim): under the ink and selective-colour keys the lit metal dims below the finale's warm key
    // (HDR luma 0.35), so only the chest stays in colour (inkMask.ts rule; the toon gold sat below it)
    let pmOut = mix(pmCapped, vec3<f32>(pmMapped), pmHot) * (1.0 - 0.65 * material.pmCap.w);
    finalColor = min(max(pmOut + emissive, vec3<f32>(0.0)), vec3<f32>(4.0));
    if (material.runePulse.w > 0.5) {
      let pmFloorK = mix(0.3, 1.0, smoothstep(0.5, 0.9, normal.y));
      let pmRuneK = 0.55 + 0.45 * clamp(dot(albedo, vec3<f32>(0.2126, 0.7152, 0.0722)) * 8.0, 0.0, 1.0);
      finalColor += ztRunePulseCol(input.vPosition.xyz, material.runePulse, material.runeOrigin) * pmFloorK * pmRuneK;
    }
    if (material.pmK2.w > 0.5) {
      let pmG = dot(finalColor, vec3<f32>(0.2126, 0.7152, 0.0722));
      finalColor = select(vec3<f32>(pmG), vec3<f32>(1.0, 0.0, 0.0), pmPeak > pmCeil);
    }
  }
`,
    },
  },
};

export type MetalKind = 'gold' | 'iron';

/**
 * refl-10 step 2 (`refl10=1` only): tags the PBR metal for the reflection post effect (look/refl), Neon r2: gold
 * roughness x 0.72, weight 0.85; iron weight 0.5; both x (1 - pmCap.w) (dim under the ink keys like the metal itself).
 * Runs after pbrMetalBit (it reads its roughness); emissive faces (> 0.9) are not tagged.
 */
const pmReflBit: ShaderBit = {
  name: 'dngPbrMetalRefl10',
  outputs: { refl: 'vec4<f32>' },
  bindings: { material: { pmRefl: 'vec4<f32>' } },
  gpu: {
    fragment: {
      lobePostLighting: /* wgsl */ `
  {
    let rfE = max(emissive.r, max(emissive.g, emissive.b));
    let rfW = material.pmRefl.x * (1.0 - material.pmCap.w) * (1.0 - smoothstep(0.9, 1.1, rfE));
    ${reflTagMetal('roughness * material.pmRefl.y', 'rfW', 'material.pmRefl.z')}
  }
`,
    },
  },
};

/**
 * A dungeon PBR metal material that shadows a toon reference (`ref`): each frame it copies the reference's base colour
 * (the orrery's relic-dim tint, the ink keys) and its fill (shadowTint / zGround, the burst bounce), so every existing
 * hook on the toon keeps driving it. `collect` (the rune pulse list) takes it like a toon.
 */
export function makeDngMetal(
  kind: MetalKind,
  ref: ToonMaterial,
  o: {
    label: string;
    collect?: unknown[];
    /** appended after pbrMetalBit (emissive set in the material slot stays uncapped) */
    extraBits?: ShaderBit[];
    /** dim under the ink / selective keys (max(selective, mix)) so the metal never passes the finale's warm key: set it
     *  for set dressing (the sanctum gold), never for the chest, which the key must catch */
    inkKeyDim?: boolean;
  },
): Material3D {
  const p = PBR_METAL[kind];
  const m = new Material3D({
    label: o.label,
    baseColor: 0xffffff,
    vertexColors: true,
    metallic: p.metallic,
    roughness: p.roughness,
    extraBits: [pbrMetalBit, ...(REFL10.on ? [pmReflBit] : []), ...(o.extraBits ?? [])],
  });
  if (REFL10.on) {
    m.data.pmRefl = kind === 'gold' ? [0.85, 0.72, 1, 0] : [0.5, 1.0, 0, 0];
  }
  const t = lin(p.color);
  const s = lin(p.palette);
  m.data.pmTint = [t[0] / Math.max(s[0], 1e-4), t[1] / Math.max(s[1], 1e-4), t[2] / Math.max(s[2], 1e-4), 0];
  // dev brackets (gold only): `dngMetalRough` / `dngMetalRoughDeep` (the gleam trial after light-8's cube, wave 8)
  const gold = kind === 'gold';
  m.data.pmK = [p.metallic, gold ? dqNum('dngMetalRough', p.roughness) : p.roughness, 0, gold ? dqNum('dngMetalRoughDeep', p.roughnessDeep) : p.roughnessDeep];
  // refl-10: the painted fill steps back under the real reflection (Neon r1: 0.35 -> 0.12)
  m.data.pmK2 = [dqNum('dngMetalFill', REFL10.on ? 0.25 : PBR_METAL.fill), dqNum('dngMetalBroad', PBR_METAL.broad), PBR_METAL.specMax, dq?.get('dngMetalDbg') === '1' ? 1 : 0];
  m.data.pmCap = [PBR_METAL.knee, dqNum('dngMetalCeil', PBR_METAL.ceil), dqNum('dngMetalHot', PBR_METAL.hot), 0];
  m.data.pmK3 = [dqNum('dngMetalPool', PBR_METAL.pool), dqNum('dngMetalGloss', PBR_METAL.gloss), dqNum('dngMetalGlossExp', PBR_METAL.glossExp), dqNum('dngMetalOcExp', PBR_METAL.ocExp)];
  // the oculus gleam: gold only (knob `dngMetalOc` = gain, 0 = off)
  const ocGain = gold ? dqNum('dngMetalOc', PBR_METAL.ocGain) : 0;
  m.data.pmOc = [...PBR_METAL.ocPos, ocGain];
  m.data.runePulse = [0, 1.5, 0, 0];
  m.data.runeOrigin = [0, 0, 0, 0];
  m.data.ptA = [1, 0, 0, 0];
  m.data.zGi = [0, 0, 0, 0];
  probeMaterial(m as never, 'dungeon');
  const copy = (): void => {
    const rd = ref.data as Record<string, ArrayLike<number> | undefined>;
    const bc = rd.baseColor;
    const st = rd.shadowTint;
    const zg = rd.zGround;
    if (bc) {
      const d = m.data.baseColor;
      d[0] = bc[0];
      d[1] = bc[1];
      d[2] = bc[2];
    }
    if (st) m.data.pmFill = [st[0], st[1], st[2], st[3]];
    if (zg) m.data.pmGround = zg[3] > 0 ? [zg[0], zg[1], zg[2], zg[3]] : [st ? st[0] * 0.55 : 0, st ? st[1] * 0.55 : 0, st ? st[2] * 0.55 : 0, 1];
    if (o.inkKeyDim) {
      const w = Math.min(1, Math.max(INK_STATE.selective, INK_STATE.mix));
      m.data.pmCap = [PBR_METAL.knee, dqNum('dngMetalCeil', PBR_METAL.ceil), dqNum('dngMetalHot', PBR_METAL.hot), w];
    }
    if (ocGain > 0) {
      // the gleam is a light, not albedo: it follows the relic-dim tint (base colour luma) and goes out under the ink and
      // selective-colour keys (inkMask.ts rule: lit gold never passes the warm keys), like the apse light
      const tintL = bc ? 0.2126 * bc[0] + 0.7152 * bc[1] + 0.0722 * bc[2] : 1;
      const inkK = 1 - Math.min(1, Math.max(INK_STATE.selective, INK_STATE.mix));
      m.data.pmOc = [...PBR_METAL.ocPos, ocGain * tintL * inkK];
    }
    m.update();
  };
  copy();
  registerLookTicker(copy);
  o.collect?.push(m);
  return m;
}
