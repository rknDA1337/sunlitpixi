/**
 * Wave-6 magic materials (owner: magic-6). Seam with architecture-6: docs/board/magic.md.
 *
 * 5A abyss (nave):
 *   const m = makeVestibuleToon('dungeonStone', { lit: 1, glow: 0, fill: 1, rim: 0 },
 *     { label: 'nave-abyss-glass', collect: deps.pulseMaterials, postBits: ABYSS_POST_BITS });
 *   rig.add(m);
 *   setupAbyss(m, { centre: [16, -84.419, -326], glassRadius: 4.46, shaftRadius: 4.4, depth: 4.2, lattice: abyssLatticeLayout() });
 *
 * 2A cartouche windows (meadow portal arch, mesh `arch_windows`: uv0 metres + aColor1, see cartouche.ts):
 *   const m = makeToon('stone', { vertexColors: false, outline: false, collect, postBits: CARTOUCHE_POST_BITS, label: 'arch-windows' });
 *   new Mesh3D({ geometry, material: m, castShadow: false, ... });
 *   setupCartouche(m);
 *
 * 1A geode crystals (nave bays, batch 'nave-bay-geode': COLOR_0 albedo ramp + COLOR_1 shard frame, see geode.ts):
 *   const geodeMat = makeGeodeMaterial('nave-bay-geode', { collect: deps.pulseMaterials });
 *   (set it on every slot; no caller ticker: the glint and the light band run on the look clock in geode.ts)
 *   Meadow sunstone shards: makeGeodeMaterial('meadow-crystal-geode', { collect, zone: 'meadow' }) (GEODE_MEADOW_TUNING)
 *   Vestibule shards: makeGeodeMaterial('vest-crystal-geode', { collect, zone: 'vestibule' }) (GEODE_VESTIBULE_TUNING)
 *
 * 6A liquid-gold conduit cores (every `<area>-conduit-core` mesh: uv0 = (s metres along, flow +s; t 0..1 across)):
 *   const coreMat = makeConduitMaterial('dungeon-conduit-core', { collect: naveMaterials }); // ONE shared instance
 *   (meshes castShadow false; keep the cores IN the ink picture: the bit draws their preset-3 centre line; no caller
 *   ticker: the flow runs on the look clock in conduit.ts)
 *
 * 4A grate + light river (vestibule plane `vest-grate-river`, behind sixA; uv0 = (conduit s, t 0..1 across), river.ts):
 *   const m = makeVestibuleToon('metalGold', <vest-conduit-metal params>, { vertexColors: false, color: CONDUIT_BRONZE,
 *     outline: false, postBits: RIVER_POST_BITS, collect, label: 'vest-grate-river' });
 *   rig.add(m);
 *   setupRiver(m, { width: 0.5, s0: 5.544, length: 1.456 });
 *   (mesh castShadow false; no caller ticker: the look ticker writes the river each frame)
 * 3B blade iris edge (meadow ENTRY portal quad only; on top of today's rim; iris.ts). Architecture, PortalSystem.ts:
 *   new PortalMaterial({ texture: portalFeed, extraBits: [portalEnergyBit, irisPortalBit] });
 *   setupIrisPortal(entryMaterial, { frame: [anchor.x, anchor.y, anchor.z + PORTAL_ARCH.quadZ],
 *     shape: portalArchShape(), blades: 12, layout: 'head', seamStart: 0, insetRest: 0.25 });
 *   every frame it poses the blades: setIrisOpen(entryMaterial, open)   (0 = rest, 1 = fully open)
 *   Rim palette ('C' = emberGold / magicAmethyst; 'today' = cyan / magenta): replace the two spColA / spColB lines
 *   with applyEntryRim(entryMaterial) at material creation (before the GI bake). setupIrisPortal also applies it
 *   (option rim, default ENTRY_RIM.pick). Switch back in one line: ENTRY_RIM.pick = 'today' (iris.ts).
 */
export { MAGIC_CORE_WGSL, magicCoreBit } from './core';
export { MAGIC_HEX, magicLin, type MagicHexName } from './magicPalette';
export { registerMagicKind } from './registry';
export {
  ABYSS_INLAYS_DEFAULT,
  ABYSS_POST_BITS,
  ABYSS_RIM_POST_BITS,
  ABYSS_TUNING,
  abyssBit,
  abyssRimBit,
  setupAbyss,
  setupAbyssRim,
  type AbyssInlays,
  type AbyssLattice,
  type AbyssOptions,
  type AbyssRimOptions,
  type AbyssTuning,
} from './abyss';
export { APSE_POST_BITS, APSE_TUNING, apseBit, setupApse, type ApseOptions, type ApseRing, type ApseTuning } from './apse';
export {
  CARTOUCHE_POST_BITS,
  CARTOUCHE_TUNING,
  cartoucheBit,
  cartoucheKindle,
  setupCartouche,
  type CartoucheOptions,
  type CartoucheTuning,
} from './cartouche';
export {
  GEODE_POST_BITS,
  GEODE_TUNING,
  GEODE_MEADOW_TUNING,
  GEODE_VESTIBULE_TUNING,
  geodeBit,
  makeGeodeMaterial,
  setupGeode,
  type GeodeMaterialOptions,
  type GeodeTuning,
  type GeodeZone,
} from './geode';
export {
  CONDUIT_POST_BITS,
  CONDUIT_TUNING,
  conduitBit,
  makeConduitMaterial,
  setupConduit,
  type ConduitMaterialOptions,
  type ConduitTuning,
} from './conduit';
export {
  RIVER_POST_BITS,
  RIVER_TUNING,
  riverBit,
  setupRiver,
  type RiverOptions,
  type RiverTuning,
} from './river';
export {
  applyEntryRim,
  ENTRY_RIM,
  IRIS_TUNING,
  irisPortalBit,
  setIrisOpen,
  setupIrisPortal,
  type EntryRimPick,
  type IrisPortalOptions,
  type IrisTuning,
} from './iris';
