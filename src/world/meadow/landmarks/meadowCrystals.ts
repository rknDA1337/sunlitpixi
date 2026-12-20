import { Container3D, Mesh3D } from '@pixi/3d';
import type { ShaderBit } from '@pixi/3d';
import type { ToonMaterial } from '@pixi/3d/extras';
import { getModel, hasModel } from '../../../engine/ModelLibrary';
import { makeToon } from '../../../look/materials';
import { PALETTE, lin } from '../../../look/palette';
import { registerLookTicker } from '../../../look/lookClock';
import { sampleMeadowHeight } from '../../Heightfield';
import { makeCrystalMaterial } from '../../dungeon/dungeonFx';
import { makeGeodeMaterial } from '../../../look/magic';
import { MEADOW_CRYSTALS, MEADOW_CRYSTALS_MODEL, MEADOW_GEODE } from './meadowCrystalsSpec';

/**
 * Cyan bounce from the two crystal clusters onto their rock beds (post bit, after celToonBit). A gaussian around
 * each glowing cluster, stronger on faces that look at it, multiplied by albedo and held under the lit cap (1.12) so
 * it tints the stone but never blooms. cbA / cbB = (world centre xyz, sigma m); cbCol = (linear rgb, strength).
 */
const crystalBounceBit: ShaderBit = {
  name: 'meadowCrystalBounce',
  bindings: { material: { cbA: 'vec4<f32>', cbB: 'vec4<f32>', cbCol: 'vec4<f32>' } },
  gpu: {
    fragment: {
      lobePostLighting: /* wgsl */ `{
        let cbN = normalize(normal);
        let cbDa = material.cbA.xyz - input.vPosition;
        let cbLa = max(length(cbDa), 1e-3);
        let cbDb = material.cbB.xyz - input.vPosition;
        let cbLb = max(length(cbDb), 1e-3);
        let cbK = exp(-(cbLa * cbLa) / (material.cbA.w * material.cbA.w)) * (0.3 + 0.7 * max(dot(cbN, cbDa / cbLa), 0.0))
                + exp(-(cbLb * cbLb) / (material.cbB.w * material.cbB.w)) * (0.3 + 0.7 * max(dot(cbN, cbDb / cbLb), 0.0));
        let cbAdd = material.cbCol.rgb * material.cbCol.w * cbK * albedo;
        finalColor = min(finalColor + cbAdd, max(finalColor, vec3<f32>(1.12)));
      }`,
    },
  },
};

/**
 * Wave 6 1A part 2: geode-heart sunstone shards (Blender `landmarks/meadow_crystals_geode`, mesh `crystal_shards`:
 * the same 20 shards on the same roots, tools/blender/landmarks/meadow_crystals.py --geode) drawn with magic-6's
 * meadow geode material; the rock bed's bounce turns emberGold. Dev A/B `__sunlitMeadow.geode(true | false)`.
 * Default ON (`__sunlitMeadow.geode(false)` toggles cyan fallback). MEADOW_GEODE lives in the import-free meadowCrystalsSpec.ts (nature's crystalGlow
 * reads `on` at build time); setMeadowGeode writes it.
 */
export { MEADOW_GEODE };
const geodeSwitches: ((on: boolean) => void)[] = [];
export function setMeadowGeode(on: boolean): void {
  MEADOW_GEODE.on = on;
  for (const s of geodeSwitches) s(on);
}
{
  const g = globalThis as Record<string, unknown>;
  g.__sunlitMeadow = { ...((g.__sunlitMeadow as object | undefined) ?? {}), geode: setMeadowGeode };
}

export interface MeadowCrystals {
  root: Container3D;
}

/**
 * The two cyan crystal clusters seated by the portal arch (Blender GLB `landmarks/meadow_crystals`): a mossy rock bed
 * (stone toon, outlined, cyan bounce near the clusters) and faceted shards (the nave crystal material in the meadow
 * zone: dark indigo root, saturated body under the ink burn knee, only tips and rim bloom; slow sparks).
 * 2 opaque draws + 1 outline, no shadow casters. The GLB pivot is the portal anchor. Returns null without the model.
 */
export function buildMeadowCrystals(
  parent: Container3D,
  anchor: { x: number; y: number; z: number },
  collect: ToonMaterial[],
): MeadowCrystals | null {
  const M = MEADOW_CRYSTALS_MODEL;
  if (!hasModel(M.model)) return null;
  const model = getModel(M.model);
  const bedGeo = model.geometry[M.meshes.bed];
  const shardGeo = model.geometry[M.meshes.shards];
  if (!bedGeo || !shardGeo) {
    console.warn(`[meadowCrystals] meshes missing in ${M.model}`);
    return null;
  }
  const root = new Container3D({ label: 'meadow-crystals', position: { ...anchor }, parent });

  const bedMat = makeToon('stone', {
    vertexColors: true,
    postBits: [crystalBounceBit],
    collect,
    label: 'meadow-crystal-bed',
  });
  const glowY = 0.5; // glow centre above the ground at each cluster
  const [a, b] = MEADOW_CRYSTALS;
  bedMat.data.cbA = [a.x, sampleMeadowHeight(a.x, a.z) + glowY, a.z, 0.85];
  bedMat.data.cbB = [b.x, sampleMeadowHeight(b.x, b.z) + glowY * 0.82, b.z, 0.72];
  bedMat.data.cbCol = lin(PALETTE.crystalCyan, 0.75);
  new Mesh3D({ geometry: bedGeo, material: bedMat, castShadow: false, label: 'meadow-crystal-bed', parent: root });

  // body (inner) stays under ~1.3 so the ink filter keeps it saturated cyan; pale tips + Fresnel rim reach ~2-3
  const shardMat = makeCrystalMaterial(0.72, 2.4, 'meadow-crystals', 0.55, 'meadow');
  shardMat.data.dCrystal = [0.72, 2.4, 0, 0.55]; // w = lit weight: the sun shapes the facets
  collect.push(shardMat);
  const oldShards = new Mesh3D({ geometry: shardGeo, material: shardMat, castShadow: false, label: 'meadow-crystal-shards', parent: root });

  // 1A part 2: the geode shards (own GLB; COLOR_1 geometry stays under the aColor1-declaring geode material)
  const geodeGeo = hasModel(MEADOW_GEODE.model) ? getModel(MEADOW_GEODE.model).geometry[MEADOW_GEODE.mesh] : undefined;
  if (geodeGeo) {
    const geodeMat = makeGeodeMaterial('meadow-crystal-geode', { collect, zone: 'meadow' });
    const geode = new Mesh3D({ geometry: geodeGeo, material: geodeMat, castShadow: false, label: 'meadow-crystal-geode', parent: root });
    const cyanBounce = lin(PALETTE.crystalCyan, 0.75);
    const goldBounce = lin(PALETTE.emberGold, 0.6);
    geodeSwitches.push((on) => {
      geode.visible = on;
      oldShards.visible = !on;
      bedMat.data.cbCol = on ? goldBounce : cyanBounce;
      bedMat.update();
    });
    setMeadowGeode(MEADOW_GEODE.on);
  }

  registerLookTicker((time) => {
    const s = shardMat.data.dSpark as Float32Array;
    s[0] = time;
    const c = shardMat.data.dCrystal as Float32Array;
    c[2] = 0.5 + 0.5 * Math.sin(time * 1.1); // slow breathing pulse (0..1 -> 0.92..1.0)
    shardMat.update();
  });

  return { root };
}
