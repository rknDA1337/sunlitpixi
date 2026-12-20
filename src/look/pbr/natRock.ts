import type { Geometry3D, Material3D } from '@pixi/3d';
import { SLICE } from './sliceFlag';
import { sliceTex } from './texLoad';
import { makePbrTriplanar, writePbrTriplanar, type PbrTriplanarOptions } from './triplanar';
import { vcLumaPct } from './vcRef';
import { POM12, POM12_LOOK } from './pom12Flag';
import { SLICE_SUN_DIR } from './sliceLook';

/**
 * natRock (owner: nature-8, wave 8 item 3, Neon j2 #3): the meadow boulder mesh (foliage/boulders.ts: meadow
 * boulders, rim rocks on the walking edge, the spring basin curb stones) on weathered mossy PBR granite, the hero
 * outcrop's kit (src/look/pbr/boulderOutcrop.ts, pbr-8) without POM. Only the material changes: the shapes, the draw
 * and the curb sites (springBasin.ts, the water agent's) stay. With the flag on, the boulder vertex colour carries only
 * the stone tone x the sunk-foot darkening (grey), read as AO ('ao' mode); the moss is the kit's own (up faces).
 * Default ON inside the slice (`?natRock=0` = toon boulders for A/B).
 * Uses a warmer grey toward the path stones with olive-green moss on up faces (summer; autumn drier).
 * Dev handle `__natRock({...})` (live retune).
 */
export const NAT_ROCK_ON =
  SLICE.on && !(typeof location !== 'undefined' && new URLSearchParams(location.search).get('natRock') === '0');

type Season = 'summer' | 'autumn';

export interface NatRockLook {
  /** grade: linear tint, saturation, value */
  tint: [number, number, number];
  sat: number;
  value: number;
  /** moss on the up faces: amount, colour (display hex), up start / end (N.y), roughness */
  mossAmt: number;
  mossCol: number;
  mossUp0: number;
  mossUp1: number;
}

// r1 (05:27): tint [0.97, 1, 0.98], sat 0.4, moss 0.65 0x7a8c3c from N.y 0.55 (read cool blue-grey, pale lichen moss)
export const NAT_ROCK: Record<Season, NatRockLook> = {
  summer: { tint: [1.06, 1.0, 0.9], sat: 0.5, value: 0.97, mossAmt: 0.9, mossCol: 0x5f7a2e, mossUp0: 0.5, mossUp1: 0.85 },
  autumn: { tint: [1.06, 1.0, 0.9], sat: 0.5, value: 0.97, mossAmt: 0.7, mossCol: 0x7a7a3a, mossUp0: 0.5, mossUp1: 0.85 },
};

const look: NatRockLook = { ...(NAT_ROCK[SLICE.season as Season] ?? NAT_ROCK.summer) };
const entries: { m: Material3D; o: PbrTriplanarOptions }[] = [];

function withLook(o: PbrTriplanarOptions, L: NatRockLook): PbrTriplanarOptions {
  return {
    ...o,
    grade: { ...o.grade, sat: L.sat, value: L.value, tint: [...L.tint] },
    moss: { ...o.moss!, amount: L.mossAmt, color: L.mossCol, upStart: L.mossUp0, upEnd: L.mossUp1 },
  };
}

export function makeNatBoulderMaterial(geo: Geometry3D): Material3D {
  const o = withLook(
    {
      label: 'meadow-boulders',
      texA: sliceTex('graniteA'),
      texB: sliceTex('graniteB'),
      scale: 2.6,
      sharpness: 6,
      normalStrength: 1.0,
      aoStrength: 0.85,
      // (the outcrop grade after Neon j2: value 0.95, sat 0.40; lead 06:0x: warmer, toward the path stones)
      grade: { sat: 0.4, value: 0.95, contrast: 0.5, tint: [0.97, 1.0, 0.98], lichen: 0.2, lichenDark: 0.7 },
      wear: { weather: 0.2, weatherFreq: 0.8, edge: 0.3, edgeCurv: [10, 40], crevMoss: 0.5 },
      // (Neon j2: moss on the up faces; lead 06:0x: olive-green, not pale lichen)
      moss: { amount: 0.65, color: 0x7a8c3c, upStart: 0.55, upEnd: 0.9, heightBias: 1.4, noiseScale: 2.2, roughness: 0.95 },
      detail: { freq: 4.7, strength: 0.35, fadeNear: 2, fadeFar: 7 },
      vc: { mode: 'ao', ref: vcLumaPct(geo, 0.95, 1), aoMin: 0.55, albedoK: 0.5 },
      // pom-12 (`pom12=1`): the hero outcrop's POM, adaptive (fades out by rockFar m)
      ...(POM12.on
        ? { pom: { depth: POM12_LOOK.rockDepth, fadeNear: POM12_LOOK.rockNear, fadeFar: POM12_LOOK.rockFar, sun: SLICE_SUN_DIR, cavity: POM12_LOOK.rockCav } }
        : {}),
      vertexColors: true,
      family: 'stone',
      outline: false,
      bakeColor: 0x8c8780,
    },
    look,
  );
  const m = makePbrTriplanar(o);
  entries.push({ m, o });
  const g = globalThis as unknown as Record<string, unknown>;
  g.__natRockMats = entries.map((e) => e.m);
  g.__natRock = (p: Partial<NatRockLook> = {}) => {
    Object.assign(look, p);
    for (const e of entries) {
      e.o = withLook(e.o, look);
      writePbrTriplanar(e.m, e.o);
      e.m.update?.();
    }
    return { ...look };
  };
  return m;
}
