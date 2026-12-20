import { Container3D, Mesh3D } from '@pixi/3d';
import type { ShaderBit } from '@pixi/3d';
import type { ToonMaterial } from '@pixi/3d/extras';
import { getModel, hasModel } from '../../../engine/ModelLibrary';
import { makeToon } from '../../../look/materials';
import { registerLookTicker } from '../../../look/lookClock';
import { sampleMeadowHeight } from '../../Heightfield';
import { SWORD_RUIN_SITE } from '../layout';
import { SLICE } from '../../../look/pbr/sliceFlag';
import { archHas } from '../../../look/pbr/archTex';
import { makeArchRuinMaterials } from '../../../look/pbr/archRuin';
import { fitGroundPlane } from './groundPlane';
import { archTry } from '../../../look/pbr/archProps';
import { makeArchIvyMesh } from '../../../look/pbr/archIvy';
import { addLm12Mesh, lm12Model } from './landmarks12';
import { enableZPrepass } from '../../../engine/depthPrepass';

/**
 * Blade glint (post bit, after celToonBit): every few seconds a narrow bright band runs up the steel, so the sword
 * catches the eye from the path. Only low-saturation albedo (the steel) takes it; gold, grip and gem do not. The peak
 * sits near the bloom knee (lit steel ~0.6-0.9 + 1.3): a brief soft sparkle, not a flare.
 * sgFrame = (blade bottom world y, blade length m, band centre 0..1 or < 0 = off, strength).
 * Driven by the look clock, so frozen captures reproduce.
 */
const swordGlintBit: ShaderBit = {
  name: 'ruinSwordGlint',
  bindings: { material: { sgFrame: 'vec4<f32>' } },
  gpu: {
    fragment: {
      lobePostLighting: /* wgsl */ `{
        let sgMax = max(albedo.r, max(albedo.g, albedo.b));
        let sgMin = min(albedo.r, min(albedo.g, albedo.b));
        let sgSat = 1.0 - sgMin / max(sgMax, 1e-3);
        let sgSteel = smoothstep(0.6, 0.45, sgSat) * smoothstep(0.2, 0.4, sgMax);
        let sgU = (input.vPosition.y - material.sgFrame.x) / max(material.sgFrame.y, 0.01);
        let sgD = (sgU - material.sgFrame.z) * material.sgFrame.y;
        let sgBand = exp(-(sgD * sgD) / 0.004) * step(0.0, material.sgFrame.z);
        finalColor += vec3<f32>(1.0, 0.98, 0.92) * sgBand * sgSteel * material.sgFrame.w;
      }`,
    },
  },
};

export interface SwordRuin {
  root: Container3D;
}

/**
 * Sword-in-arch ruin at SWORD_RUIN_SITE (Blender GLB `landmarks/sword_ruin`, tools/blender/landmarks/sword_ruin.py):
 * broken mossy arch, pedestal, fallen voussoirs (stone toon, outlined, shadow), ivy (foliage, no outline), a stylized
 * sword (metalGold toon with vertex colours, outlined, blade glint). 3 opaque + 2 shadow + 2 outline draws.
 * Returns null when the model is missing (the caller keeps its greybox fallback hidden).
 */
export function buildSwordRuin(parent: Container3D, collect: ToonMaterial[]): SwordRuin | null {
  const key = 'landmarks/sword_ruin';
  if (!hasModel(key)) return null;
  const g = getModel(key).geometry;
  if (!g.ruin_stone || !g.ruin_sword) {
    console.warn(`[swordRuin] meshes missing in ${key}`);
    return null;
  }
  const site = SWORD_RUIN_SITE;
  const root = new Container3D({
    label: 'sword-ruin',
    position: { x: site.x, y: sampleMeadowHeight(site.x, site.z), z: site.z },
    rotation: { x: 0, y: site.yaw, z: 0 },
    parent,
  });

  // wave 8 (arch-8): ?slice=1 -> the arch's PBR stone (rooted foot) + a PBR metal sword (src/look/pbr/archRuin.ts);
  // `sliceArch=0` (no landmark sets loaded) keeps the toon ruin with the rest of the slice
  // pipe-12 (WP-1B.1, `?landmarks12=1`): the dense weathered stone (its own tone reference); the shipped stone casts
  const hdStone = SLICE.on ? (lm12Model('ruin')?.geometry.ruin_stone ?? null) : null;
  const slice = SLICE.on && archHas('woodA') ? archTry('ruin', () => makeArchRuinMaterials(hdStone ?? g.ruin_stone, [swordGlintBit], fitGroundPlane(site.x, site.z, 3))) : null;
  const stoneMat = slice?.stone ?? makeToon('stone', { vertexColors: true, collect, label: 'ruin-stone' });
  enableZPrepass(stoneMat);
  addLm12Mesh({ hd: hdStone, shadowGeo: g.ruin_stone, material: stoneMat, label: 'ruin-stone', parent: root });
  if (g.ruin_ivy) {
    // wave 8 r5 (arch-8): ?slice=1 -> the leaves take nature-8's canopy look (leaf veins + per-leaf back-light; archIvy.ts)
    const ivy = slice ? archTry('ruin ivy', () => makeArchIvyMesh(g.ruin_ivy, [g.ruin_stone], site.yaw, 'ruin-ivy', collect)) : null;
    const ivyMat = ivy?.material ?? makeToon('foliage', { vertexColors: true, collect, label: 'ruin-ivy' });
    new Mesh3D({ geometry: ivy?.geometry ?? g.ruin_ivy, material: ivyMat, castShadow: false, label: 'ruin-ivy', parent: root });
  }
  const swordMat = slice?.sword ?? makeToon('metalGold', {
    vertexColors: true,
    postBits: [swordGlintBit],
    collect,
    label: 'ruin-sword',
  });
  // PBR steel sits at the soft cap (~1.1 lit), so the slice glint peaks lower to stay under the bloom threshold 2.0
  const GLINT = slice ? 0.8 : 1.3;
  const sword = new Mesh3D({ geometry: g.ruin_sword, material: swordMat, castShadow: true, label: 'ruin-sword', parent: root });

  // blade span in world y (the root only turns about Y, so local y + root y is world y)
  const b = sword.getLocalBounds();
  const y0 = root.position.y + b.min.y + 0.2; // the tip is buried 0.2 m in the pedestal
  const len = 1.0; // visible blade up to the guard
  swordMat.data.sgFrame = [y0, len, -1, 0];
  const PERIOD = 5.5;
  const SWEEP = 0.9;
  registerLookTicker((time) => {
    const f = swordMat.data.sgFrame as Float32Array;
    const ph = ((time % PERIOD) + PERIOD) % PERIOD;
    const on = ph < SWEEP;
    f[2] = on ? -0.1 + 1.2 * (ph / SWEEP) : -1;
    f[3] = on ? GLINT * Math.sin(Math.PI * (ph / SWEEP)) : 0; // peak near the bloom knee: a glint, not a flare
    swordMat.update();
  });

  return { root };
}
