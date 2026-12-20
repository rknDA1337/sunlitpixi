import { Container3D, Mesh3D } from '@pixi/3d';
import type { Geometry3D } from '@pixi/3d';
import { ToonMaterial } from '@pixi/3d/extras';
import { getModel, hasModel } from '../../../engine/ModelLibrary';
import { TOON_FAMILIES, applyToonLook, makeToon } from '../../../look/materials';
import { celToonBit } from '../../../shaders/celToonBit';
import { PALETTE, lin, type Vec4 } from '../../../look/palette';
import { CARTOUCHE_POST_BITS, ENTRY_RIM, setupCartouche, type EntryRimPick } from '../../../look/magic';
import { archGlowBit } from '../../../shaders/portalRimBit';
import { registerLookTicker } from '../../../look/lookClock';
import { PORTAL_ARCH, portalArchShape } from './portalArchSpec';
import { SLICE } from '../../../look/pbr/sliceFlag';
import { makeSliceArchStone } from '../../../look/pbr/sliceHooks';
import { addLm12Mesh, lm12Model } from './landmarks12';
import { enableZPrepass } from '../../../engine/depthPrepass';

export interface PortalArch {
  root: Container3D;
  update(time: number, dt: number): void;
}

/**
 * Rune portal archway (Blender GLB `landmarks/portal_arch`, tools/blender/landmarks/portal_arch.py):
 * stone (vertex colours + baked AO, the only shadow caster, portal light bounce on the soffit),
 * wave 6 (2A): 17 bronze cartouche frames (metalGold toon) around recessed windows (magic-6's celestial cavity bit,
 * `src/look/magic/cartouche.ts`: parallax star cavity, gold sigil, kindle to the keystone), ivy (foliage toon, no
 * outline, no shadow). 4 opaque draws + 1 shadow + 2 outline. Returns null when the model is missing.
 */
export function buildPortalArch(
  parent: Container3D,
  anchor: { x: number; y: number; z: number },
  collect: ToonMaterial[],
): PortalArch | null {
  if (!hasModel(PORTAL_ARCH.model)) return null;
  const model = getModel(PORTAL_ARCH.model);
  const geo = (name: string): Geometry3D | null => {
    const g = model.geometry[name];
    if (!g) console.warn(`[portalArch] mesh "${name}" missing in ${PORTAL_ARCH.model}`);
    return g ?? null;
  };
  const stoneGeo = geo(PORTAL_ARCH.meshes.stone);
  const frameGeo = geo(PORTAL_ARCH.meshes.frames);
  const windowGeo = geo(PORTAL_ARCH.meshes.windows);
  const vineGeo = geo(PORTAL_ARCH.meshes.vines);
  if (!stoneGeo) return null;

  const root = new Container3D({ label: 'portal-arch', position: { ...anchor }, parent });

  // wave 7 slice (pbr-7): PBR granite + POM arch stone (keeps archGlowBit)
  // pipe-12 (WP-1B.1, `?landmarks12=1`): the dense weathered stone (its own tone reference: the dense AO bake is
  // darker); the shipped stone casts its shadow
  const hdStone = SLICE.on ? (lm12Model('arch')?.geometry[PORTAL_ARCH.meshes.stone] ?? null) : null;
  const stoneMat = SLICE.on ? makeSliceArchStone(hdStone ?? stoneGeo, anchor) : makeArchGlowStone('arch-stone', anchor, collect);
  enableZPrepass(stoneMat);
  addLm12Mesh({ hd: hdStone, shadowGeo: stoneGeo, material: stoneMat, label: 'arch-stone', parent: root });

  if (frameGeo) {
    const frameMat = makeToon('metalGold', { vertexColors: true, collect, label: 'arch-frames' });
    new Mesh3D({ geometry: frameGeo, material: frameMat, castShadow: false, label: 'arch-frames', parent: root });
  }
  if (windowGeo) {
    const windowMat = makeToon('stone', { vertexColors: false, outline: false, collect, postBits: CARTOUCHE_POST_BITS, label: 'arch-windows' });
    new Mesh3D({ geometry: windowGeo, material: windowMat, castShadow: false, label: 'arch-windows', parent: root });
    setupCartouche(windowMat, { anchor: [anchor.x, anchor.y, anchor.z], right: [1, 0, 0], lip: PORTAL_ARCH.cartoucheLip });
  }
  if (vineGeo) {
    const vineMat = makeToon('foliage', { vertexColors: true, collect, label: 'arch-vines' });
    new Mesh3D({ geometry: vineGeo, material: vineMat, castShadow: false, label: 'arch-vines', parent: root });
  }

  return {
    root,
    // the cartouche kindle runs on magic-6's own look-clock ticker (setupCartouche)
    update() {},
  };
}

/**
 * archGlowBit bounce colour per entry rim palette: 'C' = emberGold 1.5, a peach lip that
 * continues the gold rim onto the stone, with warm threshold flags; 'today' = the wave-5 crystalCyan 1.5. Max channel 1.5.
 */
const ARCH_GLOW_COLS: Record<EntryRimPick, () => Vec4> = {
  C: () => lin(PALETTE.emberGold, 1.5),
  today: () => lin(PALETTE.crystalCyan, 1.5),
};

/** Every archGlowBit stone (arch, threshold curbs, iris stone), so the bounce follows a runtime rim switch. */
const archGlowMats: ToonMaterial[] = [];

/** Writes the bounce colour for `pick` on every archGlowBit stone (`__sunlitPortal.rim(pick)` calls it). */
export function applyArchGlowRim(pick: EntryRimPick = ENTRY_RIM.pick): void {
  const col = (ARCH_GLOW_COLS[pick] ?? ARCH_GLOW_COLS.C)();
  for (const m of archGlowMats) {
    m.data.agColor = col;
    m.update();
  }
}

/**
 * A stone ToonMaterial lit by the portal opening (archGlowBit). Hand-built (art bible §8): archGlowBit must run AFTER
 * celToonBit, which rewrites finalColor; makeToon puts extra bits before it. Same numbers as
 * makeToon('stone', { vertexColors: true }). `pool` = archGlowBit `agPool` (side glow strength, falloff m): 0 on the
 * arch itself; the F4 curbs use side glow.
 * @param anchor - the portal's base anchor (PORTAL_POS at meadow height), as for buildPortalArch
 */
export function makeArchGlowStone(
  label: string,
  anchor: { x: number; y: number; z: number },
  collect: ToonMaterial[],
  pool: readonly [number, number] = [0, 1],
): ToonMaterial {
  const fam = TOON_FAMILIES.stone;
  const mat = new ToonMaterial({
    baseColor: 0xffffff,
    vertexColors: true,
    bands: fam.bands,
    rimIntensity: fam.rim,
    rimPower: 3,
    specularSize: fam.spec,
    outline: fam.outline,
    label,
    extraBits: [celToonBit, archGlowBit],
  });
  applyToonLook(mat, 'stone', 'meadow', { color: 0xffffff });
  collect.push(mat);
  mat.data.agFrame = [anchor.x, anchor.y, anchor.z + PORTAL_ARCH.quadZ, 0];
  mat.data.agShape = portalArchShape();
  mat.data.agColor = (ARCH_GLOW_COLS[ENTRY_RIM.pick] ?? ARCH_GLOW_COLS.C)();
  archGlowMats.push(mat);
  mat.data.agPool = [pool[0], pool[1], 0, 0];
  // bounce flicker on the look clock (agFrame.w), not global.uTime: frozen captures reproduce
  registerLookTicker((time) => {
    const f = mat.data.agFrame as Float32Array;
    f[3] = time;
    mat.update();
  });
  return mat;
}
