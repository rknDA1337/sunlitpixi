import { Container3D, FlatMaterial, Mesh3D, PlaneGeometry, PointLight } from '@pixi/3d';
import type { ToonMaterial } from '@pixi/3d/extras';
import { MeshBuilder, arch, bevelBox, ellipsePath, fakeAO, jitterPartColors, lathe, sweep } from '../../geometry/kit/index.ts';
import { makeToon } from '../../look/materials';
import { SLICE } from '../../look/pbr/sliceFlag';
import { dngStone } from '../../look/pbr/dngStone';
import { registerShaft } from '../../look/pbr/sliceShafts';
import { dngApronColor, dngApronFill } from '../../look/pbr/dngFills';
import { DNG_METAL, makeDngMetal } from '../../look/pbr/pbrMetal';
import { PALETTE, lin } from '../../look/palette';
import { smoothstep } from '../../engine/mathUtils';
import { buildBeamGeometry, makeBeamMaterial, makeDungeonGlow, makePoolMaterial } from './dungeonFx';
import { NAVE, NAVE_STONE, clipPointed, flagstones, masonry, paintBlock, pointedBarrel, pointedTopAt } from './nave/naveKit';
import { buildCarvedDais, ringStone } from './sanctum/sanctumKit';
import { SANCTUM_COLLARS, buildSanctumGold } from './sanctum/sanctumGold';
import { buildSanctumRelief } from './sanctum/sanctumRelief';
import { THRESHOLD_ORDERS } from './sanctum/threshold';
import { buildGlyphs } from './vestibule/vestibuleKit';
import { registerLookTicker } from '../../look/lookClock';
import { INK_STATE } from '../../look/inkMask';
import { APSE, buildOrreryApse } from './sanctum/orreryApse';
import { APSE_POST_BITS, setupApse } from '../../look/magic';
import { RUNE_WALL, buildRuneAlcove, type RuneAlcove } from './sanctum/runeAlcove';
import { enableZPrepass } from '../../engine/depthPrepass';

/** Shared dungeon resources the sanctum uses (created once in DungeonWorld). */
export interface TreasureSanctumDeps {
  vestCeilMat: FlatMaterial;
  /** Wave-1 nave materials: no longer used by the rebuilt sanctum (milestone 3), kept for the old builders. */
  naveFloorMat?: ToonMaterial;
  naveWallMat?: ToonMaterial;
  naveRibMat?: ToonMaterial;
  naveY: number;
  /** Materials the rune pulse sweeps (the finale's gold pulse runs over the dais and the floor). */
  pulseMaterials?: ToonMaterial[];
}

/**
 * The chest dais, in sanctum-local metres (the sanctum container sits at x 16, y naveY, z -52).
 * Tiers innermost first: `radius` = edge of the flat top face, `rBottom` = foot of the tier,
 * `top` = height of the top face above the sanctum floor. The chest stands on tier 0 at `chestDaisPos`
 * (DungeonWorld: naveY + 0.88), so tier 0's top is 0.88. DungeonWorld's frozen collision steps
 * (2.6 / 3.8 m) were laid out for these radii. The carved dais (milestone 3) keeps them exactly.
 */
export const SANCTUM_DAIS = {
  center: { x: 0, z: -1.5 },
  tiers: [
    { radius: 2.5, rBottom: 2.9, top: 0.88, height: 0.45 },
    { radius: 3.6, rBottom: 4.1, top: 0.445, height: 0.45 },
  ],
} as const;

/** Same shape as `ChestDaisInfo` (src/entities/chest/chestLoot.ts), agreed with creatures. */
export interface SanctumDaisInfo {
  tiers: { radius: number; y: number }[];
  floorY: number;
}

export interface TreasureSanctum {
  sanctum: Container3D;
  /** Dais tiers relative to the chest root (`chestDaisPos`): y of each top face, and the room floor. */
  dais: SanctumDaisInfo;
  /** Warm bounce of the chest burst on the stone (0 = rest: cool, dim fill; 1 = burst peak). No extra light. */
  setBurstBounce(k: number): void;
  /** The oculus shaft in the parent (dungeon-root) space, for the shaft motes (wave 4). */
  shaft: { bottom: [number, number, number]; top: [number, number, number]; rBottom: number; rTop: number };
  /** Wave 6 (7A) A/B: true = the sun-orrery apse, false = the wave-3 cyan sigil. */
  setApse(on: boolean): void;
  /** Wave 6 (7A): 0..1 while the relic is up (DungeonWorld); the niche light falls to APSE_RELIC_DIM.k of itself. */
  setRelicDim(w: number): void;
  /** Wave 6 (7A) dev tuning: the niche-light fraction left while the relic is up (default APSE_RELIC_DIM.k). */
  setRelicDimFraction(k: number): void;
  /** Wave 6 (7A) dev A/B: force the relic weight (0..1; null = auto from the relic clock), optional linear ring tint. */
  forceRelicDim(w: number | null, tint?: readonly number[]): void;
  /** Wave 6 (7A) dev tuning: the warm niche light on the rings (intensity; optional local y, z, range). */
  setApseLight(intensity: number, y?: number, z?: number, range?: number): void;
  /** Wave 8 (dng-8, `?slice=1` only): the rune wall alcove behind the niche; null when off. */
  runeAlcove?: RuneAlcove | null;
}

/** Wave 6 (7A): apse replaces the sigil when true. */
const APSE_ON = true;
/** Wave 6 (7A): a small warm light in front of the niche so the rings get real toon shading (the sanctum key light is
 * ~9 m away at range 10). Sanctum-local; it stops short of the relic over the dais. Intensity 4 (a6-19 / a6-21: side-view
 * ring luma p50 / p75 0.28 / 0.32 -> 0.32 / 0.45, F6 p90 0.58 -> 0.67; the relic and the stone unchanged; 8 makes a bright
 * double ring behind the closed chest at chest 2.0). Dev hook `__sunlitDungeon.apseLight(i, y, z, range)`. */
const APSE_LIGHT = { intensity: 4, y: 5.8, z: -7.3, range: 3.4 };
/** Wave 6 (7A): from the relic reveal (finale t ~3.3) the niche light falls to `k` of itself
 * and the ring material (rings + brackets) tints toward linear antique bronze `tint` (magic-6 probe "L40T"), so the rings
 * read as darker antique bronze behind the relic's own gold ring; full gold in free play, the closed-chest views and the
 * ink beat. The weight comes from DungeonWorld (relic clock); both fade out under the selective-colour keys, so the end
 * card keeps its look. a6-27: light and tint work together (each alone ~-0.02 ring luma, both -0.055 of a -0.13 range;
 * at black albedo the rings fade into the oculus shaft haze, so the useful range ends near [0.5, 0.4, 0.3] + light 0).
 * Dev hook `__sunlitDungeon.apseRelicDim(w | null, [r, g, b]?)` (null = auto). */
const APSE_RELIC_DIM = { k: 0.4, tint: [0.6, 0.48, 0.36] };

/** Ceiling oculus: centre in sanctum-local space (offset so the shaft leans a little, like real daylight). */
const OCULUS = { x: 0.55, y: 12, z: -2.35, radius: 0.95 };

/** Room size (sanctum-local): 16 x 16, ceiling 12. */
const ROOM = { half: 8, height: 12 };
/** Floor top (same as the nave flagstones). */
const FT = NAVE.floorTop;
/** The passage opening in the north wall: the threshold's inner order, in sanctum-local heights. */
const C0 = NAVE.southArch.span / 2 - NAVE.southArch.span * NAVE.southArch.pointed;
const DOOR = {
  span: 2 * (THRESHOLD_ORDERS[2].rIn + C0),
  pointed: THRESHOLD_ORDERS[2].rIn / (2 * (THRESHOLD_ORDERS[2].rIn + C0)),
  spring: NAVE.southArch.spring - NAVE.floorY,
  ring: 0.42,
};
/** The tall lancet niche behind the dais (back wall), with the gold sigil. */
const NICHE = { span: 5.2, pointed: 0.62, spring: 4.6, depth: 0.9, ring: 0.5 };

/** The niche columns' shaft radius at a height (lathe profile in buildNiche: 0.32 at 0.5 m to 0.3 at 6.3 m). */
function nicheShaftRadius(y: number): number {
  return 0.32 - 0.02 * Math.min(1, Math.max(0, (y - 0.5) / 5.8));
}
/** The niche columns' centres (sanctum-local x, z). */
const NICHE_COLUMNS = [-1, 1].map((s) => ({ x: s * (NICHE.span / 2 + NICHE.ring + 0.5), z: -ROOM.half + 0.55 }));

/** Ring-extrados clip for a pointed opening of `span` with a voussoir ring `ring` thick. */
function ringClip(span: number, pointed: number, spring: number, ring: number) {
  const s = span + 2 * ring;
  return clipPointed(0, s, (span * pointed + ring) / s, spring, 0.05);
}

/** Ashlar jamb under a ring: alternating courses from the floor to the springline. */
function jambStack(out: MeshBuilder, x: number, z: number, w: number, d: number, spring: number, seed: number): void {
  let y = 0;
  let k = 0;
  while (y < spring - 0.05) {
    const h = Math.min(0.62 + 0.12 * ((k + seed) % 2), spring - y);
    const blk = bevelBox(w - 0.02, h - 0.03, d - 0.02, { bevel: 0.05, segments: 1 }).setColor((k + seed) % 2 ? NAVE_STONE.dress : 0x5e68aa);
    paintBlock(blk, 1.15, 0.7, 1.3);
    out.append(blk, { position: [x, y + h / 2, z] });
    y += h;
    k++;
  }
}

/** Masonry shell: four ashlar walls (north with the passage, back with the niche), corner piers, floor. */
function buildShell(): MeshBuilder {
  const out = new MeshBuilder();
  const H = ROOM.height;
  const W = ROOM.half;
  const top = () => H;
  // north wall (toward the nave): the threshold passage opens through it
  masonry(out, {
    axis: 'x', u0: -W, u1: W, plane: W, facing: -1, y0: 0, yTop: top, seed: 801, depth: 0.5, backing: false,
    clip: ringClip(DOOR.span, DOOR.pointed, DOOR.spring, DOOR.ring),
  });
  const doorRing = arch({ span: DOOR.span, style: 'pointed', pointedness: DOOR.pointed, thickness: DOOR.ring, depth: 0.52, stones: 13, gap: 0.03, bevel: 0.05, arcSamples: 4 });
  doorRing.setColor(NAVE_STONE.dress);
  jitterPartColors(doorRing, { value: 0.1, seed: 802 });
  paintBlock(doorRing, 1.12, 0.72, 1.25);
  out.append(doorRing, { position: [0, DOOR.spring, W + 0.26] });
  for (const s of [-1, 1]) jambStack(out, s * (DOOR.span / 2 + DOOR.ring / 2), W + 0.26, DOOR.ring, 0.52, DOOR.spring, s > 0 ? 3 : 4);
  // side walls
  masonry(out, { axis: 'z', u0: -W, u1: W, plane: -W, facing: 1, y0: 0, yTop: top, seed: 803, depth: 0.5 });
  masonry(out, { axis: 'z', u0: -W, u1: W, plane: W, facing: -1, y0: 0, yTop: top, seed: 805, depth: 0.5 });
  // back wall with the lancet niche
  masonry(out, {
    axis: 'x', u0: -W, u1: W, plane: -W, facing: 1, y0: 0, yTop: top, seed: 807, depth: 0.5,
    clip: ringClip(NICHE.span, NICHE.pointed, NICHE.spring, NICHE.ring),
    opening: (u) => (Math.abs(u) <= NICHE.span / 2 ? pointedTopAt(u, NICHE.span, NICHE.pointed, NICHE.spring) : null),
  });
  // corner piers hide the wall joints
  for (const sx of [-1, 1]) {
    for (const sz of [-1, 1]) {
      const pier = bevelBox(0.7, H, 0.7, { bevel: 0.06, segments: 1 }).setColor(0x2e3372);
      paintBlock(pier, 1.15, 0.7, 1.3);
      out.append(pier, { position: [sx * (W - 0.2), H / 2, sz * (W - 0.2)] });
    }
  }
  // engaged dark-indigo columns on the side walls: dark at rest, they catch the burst light as warm rims
  for (const sx of [-1, 1]) {
    for (const zc of [-3.9, 3.3]) {
      const col = lathe(
        [
          [0.44, 0], [0.44, 0.2], [0.36, 0.28], [0.3, 0.4], [0.27, 7.3], [0.31, 7.4], [0.44, 7.72], [0.48, 7.82],
          [0.48, 8.02], [0, 8.02],
        ],
        { segments: 12 },
      );
      col.colorBy((v) => (v.y > 7.3 || v.y < 0.4 ? 0x3b4188 : 0x272c64));
      out.append(col, { position: [sx * (W - 0.3), 0, zc] });
    }
  }
  // floor: flagstones around the dais (the dais covers its own footprint)
  const dc = SANCTUM_DAIS.center;
  out.append(flagstones(-W, W, -W, W, FT, 811, (x, z) => Math.hypot(x - dc.x, z - dc.z) < 4.4));
  // apron: a ring of curved paving round the dais foot covers the cut slab ends
  const apronN = 20;
  for (let k = 0; k < apronN; k++) {
    const a0 = (k / apronN) * Math.PI * 2 + 0.006;
    const a1 = ((k + 1) / apronN) * Math.PI * 2 - 0.006;
    const st = ringStone([[3.95, FT + 0.016], [4.86, FT + 0.016], [4.9, FT - 0.01], [4.9, FT - 0.12], [3.95, FT - 0.12]], a0, a1, 3);
    // dng-8 (wave 8, SLICE.on only): a per-stone value spread like the flagstones around (look/pbr/dngFills.ts)
    st.setColor(SLICE.on ? dngApronColor(k, k % 2 ? 0x6a72b4 : 0x646cae) : k % 2 ? 0x6a72b4 : 0x646cae);
    paintBlock(st, 1.18, 0.7, 1.3);
    out.append(st, { position: [dc.x, 0, dc.z] });
  }
  // dng-8 (wave 8, SLICE.on only): a dark annulus under the apron fills its joints (the floor is cut under r 4.4)
  if (SLICE.on) out.append(dngApronFill(FT), { position: [dc.x, 0, dc.z] });
  return out;
}

/** The niche behind the dais: voussoir ring, jambs, recess (panel, sides, vault), flanking columns. */
function buildNiche(stone: MeshBuilder, glow: MeshBuilder, sigil: MeshBuilder, panelOut?: MeshBuilder): void {
  const W = ROOM.half;
  const zf = -W; // wall face
  const ring = arch({ span: NICHE.span, style: 'pointed', pointedness: NICHE.pointed, thickness: NICHE.ring, depth: 0.62, stones: 15, gap: 0.03, bevel: 0.05, arcSamples: 4 });
  ring.setColor(NAVE_STONE.dress);
  jitterPartColors(ring, { value: 0.1, seed: 821 });
  paintBlock(ring, 1.12, 0.72, 1.25);
  stone.append(ring, { position: [0, NICHE.spring, zf - 0.19] });
  for (const s of [-1, 1]) jambStack(stone, s * (NICHE.span / 2 + NICHE.ring / 2), zf - 0.19, NICHE.ring, 0.62, NICHE.spring, s > 0 ? 1 : 2);
  // recess: back panel, side slabs, vault, a raised sill
  const back = zf - NICHE.depth;
  const apex = pointedTopAt(0, NICHE.span, NICHE.pointed, NICHE.spring);
  const panel = bevelBox(NICHE.span + 0.3, apex + 0.3, 0.2, { bevel: 0.03, segments: 1 }).setColor(0x262c66);
  // dng-8 (wave 8 rune wall, `?slice=1`): the panel goes to its own builder so the door can replace it (same pixels closed)
  (panelOut ?? stone).append(panel, { position: [0, (apex + 0.3) / 2, back - 0.1] });
  for (const s of [-1, 1]) {
    const side = bevelBox(0.2, NICHE.spring, NICHE.depth, { bevel: 0.02, segments: 1 }).setColor(0x3a4282);
    stone.append(side, { position: [s * (NICHE.span / 2 + 0.1), NICHE.spring / 2, zf - NICHE.depth / 2] });
  }
  stone.append(pointedBarrel({ axis: 'z', a0: zf + 0.01, a1: back - 0.01, c: 0, span: NICHE.span, pointed: NICHE.pointed, spring: NICHE.spring, colors: [0x343c7c, 0x1c2256], segments: 24, lengthSegments: 1 }));
  const sill = bevelBox(NICHE.span, 0.3, NICHE.depth, { bevel: 0.04, segments: 1 }).setColor(NAVE_STONE.dress);
  paintBlock(sill, 1.2, 0.7, 1.3);
  stone.append(sill, { position: [0, 0.15, zf - NICHE.depth / 2] });

  // the gold sigil on the panel: rune band, twelve-ray star, the eye at its heart. Wave 3 M2: 25 % larger and raised
  // so its rings frame the relic in the finale (chestrelic 3.8 s / 5.5 s) instead of hiding behind the chest lid.
  const S = 1.3;
  const cy = 4.7;
  const cz = back + 0.012;
  const gold = PALETTE.emberGold;
  const cyan = PALETTE.crystalCyan;
  // wave 6 (7A): the sigil is its own mesh (`sigil`) so the orrery apse can replace it; the collar inlays stay in `glow`
  const sigilStart = sigil.vertexCount;
  const ringAt = (r: number, w: number) => sweep(ellipsePath(r * S, r * S, 72), { closed: true, radius: w * S, radialSegments: 5 });
  sigil.append(ringAt(1.82, 0.045), { position: [0, cy, cz] });
  sigil.append(ringAt(1.42, 0.035), { position: [0, cy, cz] });
  sigil.append(ringAt(0.62, 0.035), { position: [0, cy, cz] });
  for (let k = 0; k < 12; k++) {
    const a = (k / 12) * Math.PI * 2 + Math.PI / 12;
    const g = buildGlyphs([{ pos: [0, 0, 0], glyph: (k * 7 + 1) % 8, size: 0.28 * S, color: gold, phase: 0 }]);
    sigil.append(g, { position: [Math.cos(a) * 1.62 * S, cy + Math.sin(a) * 1.62 * S, cz], rotation: [0, 0, a - Math.PI / 2], scale: [1, 1, 0.4] });
  }
  for (let k = 0; k < 12; k++) {
    const a = (k / 12) * Math.PI * 2;
    const l = (k % 3 === 0 ? 1.36 : 1.08) * S;
    sigil.append(sweep([[Math.cos(a) * 0.7 * S, Math.sin(a) * 0.7 * S, 0], [Math.cos(a) * l, Math.sin(a) * l, 0]], { radius: (k % 3 === 0 ? 0.035 : 0.025) * S, radialSegments: 4 }), { position: [0, cy, cz] });
  }
  // the sigil's lines are cyan (the nave's rune colour): the gold relic must stand out against them in the finale
  sigil.colorBy(() => cyan, { vertexStart: sigilStart, vertexCount: sigil.vertexCount - sigilStart });
  const sigilGold = sigil.vertexCount;
  const eyeL = sweep(ellipsePath(0.42 * S, 0.2 * S, 32), { closed: true, radius: 0.035 * S, radialSegments: 5 });
  sigil.append(eyeL, { position: [0, cy, cz] });
  sigil.append(lathe([[0, -0.04 * S], [0.12 * S, 0], [0, 0.04 * S]], { segments: 12 }), { position: [0, cy, cz + 0.02], rotation: [Math.PI / 2, 0, 0] });
  // a thin gold line drops from the sigil to the sill
  sigil.append(sweep([[0, cy - 1.82 * S, cz], [0, 0.32, cz]], { radius: 0.025, radialSegments: 4 }));
  sigil.colorBy(() => gold, { vertexStart: sigilGold, vertexCount: sigil.vertexCount - sigilGold });
  const goldStart = glow.vertexCount;

  // flanking columns with gold bands
  for (const s of [-1, 1]) {
    const x = s * (NICHE.span / 2 + NICHE.ring + 0.5);
    const col = lathe(
      [
        [0.5, 0], [0.5, 0.2], [0.42, 0.28], [0.36, 0.4], [0.32, 0.5],
        [0.3, 6.3], [0.34, 6.4], [0.48, 6.75], [0.52, 6.85], [0.52, 7.05], [0, 7.05],
      ],
      { segments: 14 },
    );
    col.colorBy((v) => (v.y > 6.3 || v.y < 0.5 ? NAVE_STONE.dress : 0x2c3270));
    stone.append(col, { position: [x, 0, zf + 0.55] });
    // (wave 5 M2) the bands are gilded collars now (sanctumGold.ts, metal toon); the glow keeps only a thin inlay
    // line in each collar's bead, so the gold sits on the shaft instead of floating on the dark column
    for (const { y: yb, k } of SANCTUM_COLLARS) {
      const r = nicheShaftRadius(yb) + 0.082 * (k < 1 ? 0.85 : 1) + 0.004;
      glow.append(lathe([[r - 0.006, -0.011 * k], [r, 0], [r - 0.006, 0.011 * k]], { segments: 22 }), { position: [x, yb, zf + 0.55] });
    }
  }
  glow.colorBy(() => gold, { vertexStart: goldStart, vertexCount: glow.vertexCount - goldStart });
}

/**
 * Room 3: the Treasure Sanctum (centred at x 16, y -4.5, z -52). Milestone 3: ashlar shell, the passage from the
 * threshold, the lancet niche with the gold sigil, the carved stepped rune dais, the ceiling oculus with a soft
 * static daylight shaft, warm key light. Scene-lit (the finale's PointLights must light it; the sun is off here).
 * The chest burst light (god rays, glows) belongs to creatures (TEAM.md section 8).
 */
export function buildTreasureSanctum(root: Container3D, deps: TreasureSanctumDeps): TreasureSanctum {
  const { vestCeilMat, naveY } = deps;

  const sanctum = new Container3D({ label: 'room3-treasure-sanctum', position: { x: 16, y: naveY, z: -52 }, parent: root });
  // wave 7 r2 (dng-7, R6): `?slice=1` only, the triplanar stone relief on the toon stone (look/pbr/dngStone.ts)
  const dng = SLICE.on ? dngStone('sanctum') : null;
  const stoneMat = makeToon('dungeonStone', { zone: 'dungeon', vertexColors: true, color: 0xffffff, collect: deps.pulseMaterials, label: 'sanctum-stone', extraBits: dng?.extraBits, postBits: dng?.postBits });
  dng?.bind(stoneMat);
  enableZPrepass(stoneMat);
  const glowMat = makeDungeonGlow(1.35, 0, undefined, 'sanctum-runes');
  const mesh = (b: MeshBuilder, material: Mesh3D['material'], label: string, parent: Container3D = sanctum) =>
    new Mesh3D({ geometry: b.toGeometry(), material, castShadow: false, receiveShadow: false, label, parent });

  // ceiling (dark; the oculus is the only light up there)
  sanctum.addChild(new Mesh3D({ geometry: new PlaneGeometry({ width: 16, height: 16 }), material: vestCeilMat, position: { x: 0, y: ROOM.height, z: 0 }, rotation: { x: Math.PI / 2, y: 0, z: 0 } }));

  const shell = buildShell();
  const glow = new MeshBuilder();
  const sigil = new MeshBuilder();
  const panelB = RUNE_WALL.on ? new MeshBuilder() : undefined;
  buildNiche(shell, glow, sigil, panelB);
  // value hierarchy (chest > dais > walls): the stone darkens away from the dais and up into the vault, and
  // cools as it darkens, so the lit dais and the chest carry the room
  const dc0 = SANCTUM_DAIS.center;
  const hierarchy = (b: MeshBuilder) =>
    b.colorBy((v) => {
      const d = Math.hypot(v.x - dc0.x, v.z - dc0.z);
      const k = (1 - 0.42 * smoothstep(4.8, 8.2, d)) * (1 - 0.6 * smoothstep(1.2, 9.5, v.y - FT));
      const c = 1 - k;
      return [v.color[0] * k * (1 - 0.08 * c), v.color[1] * k, v.color[2] * k * (1 + 0.12 * c), v.color[3]];
    });
  hierarchy(shell);
  mesh(shell, stoneMat, 'sanctum-shell');
  const panelMesh = panelB ? mesh(hierarchy(panelB), stoneMat, 'sanctum-niche-panel') : null;
  mesh(glow, glowMat, 'sanctum-niche-inlay');
  const sigilMesh = mesh(sigil, glowMat, 'sanctum-sigil');

  // --- Wave 6 (7A): the sun-orrery apse (sanctum/orreryApse.ts): three armillary rings turning in plane in the niche,
  // roller brackets, a lapis back disc: magic-6's virtual coffered dome (`src/look/magic/apse.ts`, seam
  // docs/board/magic.md "7A"); in the pulse list so the gold finale pulse warms the lower dome ---
  const apse = buildOrreryApse();
  const apseRingMat = makeToon('metalGold', { zone: 'dungeon', vertexColors: true, color: 0xffffff, outline: false, collect: deps.pulseMaterials, label: 'sanctum-orrery' });
  const apseDiscMat = makeToon('dungeonStone', { zone: 'dungeon', vertexColors: true, color: 0xffffff, outline: false, collect: deps.pulseMaterials, postBits: APSE_POST_BITS, label: 'sanctum-apse-back' });
  // the disc centre in world space (the dungeon root and the sanctum container are not rotated)
  setupApse(apseDiscMat, {
    centre: [root.position.x + sanctum.position.x, root.position.y + sanctum.position.y + APSE.cy, root.position.z + sanctum.position.z + APSE.disc.z],
    radius: APSE.disc.r,
    rings: APSE.rings.map((r) => ({ rIn: r.r0, rOut: r.r1, front: r.z - APSE.disc.z })),
  });
  // wave 8 metal trial (dng-8, `?slice=1` only; `dngMetal=0` = the toon ring): the middle ring as PBR gold, which follows
  // apseRingMat's tint and fill and takes the rune pulse (look/pbr/pbrMetal.ts); the rollout (`dngMetalRoll=0` off) takes
  // the outer and inner rings and the roller brackets too
  const ringMetal = SLICE.on && DNG_METAL.trial ? makeDngMetal('gold', apseRingMat, { label: 'sanctum-orrery-pbr', collect: deps.pulseMaterials, inkKeyDim: true }) : null;
  const ringAll = ringMetal && DNG_METAL.rollout ? ringMetal : null;
  const apseMeshes: Mesh3D[] = [mesh(apse.disc, apseDiscMat, 'sanctum-apse-back'), mesh(apse.brackets, ringAll ?? apseRingMat, 'sanctum-orrery-brackets')];
  const apseRings = apse.rings.map((r) => {
    const holder = new Container3D({ label: `sanctum-orrery-${r.key}`, position: { x: 0, y: 4.7, z: r.z }, parent: sanctum });
    apseMeshes.push(mesh(r.geometry, ringAll ?? (ringMetal && r.key === 'middle' ? ringMetal : apseRingMat), `sanctum-orrery-${r.key}`, holder));
    return { holder, speed: r.speed };
  });
  registerLookTicker((time) => {
    for (const r of apseRings) r.holder.rotation.z = time * r.speed;
  });
  // the niche light adds light before the ink filter: it fades out under the selective-colour keys (the finale ink beat,
  // the end card) and in the ink picture, so the lit gold rings never pass the warm keys (inkMask.ts INK_STATE rule)
  let relicDim = 0;
  let relicDimForced: number | null = null;
  const relicW = () => relicDimForced ?? relicDim;
  const apseLightK = () =>
    (1 - Math.min(1, Math.max(INK_STATE.selective, INK_STATE.mix))) * (1 - (1 - APSE_RELIC_DIM.k) * relicW());
  // the ring tint (written in place, uploaded only when it changes)
  let ringTintW = -1;
  const applyRingTint = () => {
    const w = relicW() * (1 - Math.min(1, Math.max(INK_STATE.selective, INK_STATE.mix)));
    if (Math.abs(w - ringTintW) < 1e-4) return;
    ringTintW = w;
    const tint = APSE_RELIC_DIM.tint;
    const ringColour = apseRingMat.data.baseColor;
    for (let i = 0; i < 3; i++) ringColour[i] = 1 - (1 - tint[i]) * w;
    apseRingMat.update();
  };
  const apseLight = new PointLight({ color: PALETTE.emberGold, intensity: 0, range: APSE_LIGHT.range, position: { x: 0, y: APSE_LIGHT.y, z: APSE_LIGHT.z } });
  sanctum.addChild(apseLight);
  let apseOn = APSE_ON;
  const setApse = (on: boolean) => {
    apseOn = on;
    sigilMesh.visible = !on;
    for (const m of apseMeshes) m.visible = on;
    apseLight.intensity = on ? APSE_LIGHT.intensity * apseLightK() : 0;
  };
  const setApseLight = (intensity: number, y?: number, z?: number, range?: number) => {
    APSE_LIGHT.intensity = intensity;
    if (y !== undefined) APSE_LIGHT.y = y;
    if (z !== undefined) APSE_LIGHT.z = z;
    if (range !== undefined) APSE_LIGHT.range = range;
    apseLight.position.set(0, APSE_LIGHT.y, APSE_LIGHT.z);
    apseLight.range = APSE_LIGHT.range;
    apseLight.intensity = apseOn ? APSE_LIGHT.intensity * apseLightK() : 0;
  };
  registerLookTicker(() => {
    apseLight.intensity = apseOn ? APSE_LIGHT.intensity * apseLightK() : 0;
    applyRingTint();
  });
  const setRelicDim = (w: number) => {
    relicDim = Math.min(1, Math.max(0, w));
  };
  const setRelicDimFraction = (k: number) => {
    APSE_RELIC_DIM.k = Math.min(1, Math.max(0, k));
  };
  const forceRelicDim = (w: number | null, tint?: readonly number[]) => {
    relicDimForced = w === null ? null : Math.min(1, Math.max(0, w));
    if (tint && tint.length >= 3) APSE_RELIC_DIM.tint = [tint[0], tint[1], tint[2]];
    ringTintW = -1;
  };
  setApse(APSE_ON);
  // dng-8 (wave 8 §5, `?slice=1` only, `runeWall=0` = off): the rune wall secret behind the niche (sanctum/runeAlcove.ts).
  // Closed by default (every alcove mesh hidden); the reveal is runeWallSequence.ts.
  const runeAlcove = panelMesh
    ? buildRuneAlcove({
        root,
        sanctum,
        stoneMat,
        hierarchy,
        panel: panelMesh,
        disc: apseMeshes[0],
        brackets: apseMeshes[1],
        ringHolders: apseRings.map((r) => r.holder),
        niche: NICHE,
        floorTop: FT,
      })
    : null;
  // (wave 5, architecture 5) side-wall relief: pilasters, a gilded string course at the collar height, blind arches
  const relief = buildSanctumRelief({ half: ROOM.half, supports: [-3.9, -0.3, 3.3] });
  mesh(hierarchy(relief.stone), stoneMat, 'sanctum-relief');

  // (wave 5 M2) gold dressing: gilded collars on the niche columns and coin heaps at the dais foot (one draw)
  const goldMat = makeToon('metalGold', { zone: 'dungeon', vertexColors: true, color: 0xffffff, outline: false, collect: deps.pulseMaterials, label: 'sanctum-gold' });
  // wave 8 metals rollout (dng-8, `?slice=1`, `dngMetalRoll=0` off): collars, coin heaps and the string course as PBR gold;
  // it copies goldMat's base colour and fill each frame, so the burst fill below still drives it
  const goldMetal = SLICE.on && DNG_METAL.rollout ? makeDngMetal('gold', goldMat, { label: 'sanctum-gold-pbr', collect: deps.pulseMaterials, inkKeyDim: true }) : null;
  mesh(
    buildSanctumGold({
      columns: NICHE_COLUMNS,
      shaftRadius: nicheShaftRadius,
      dais: { x: SANCTUM_DAIS.center.x, z: SANCTUM_DAIS.center.z, foot: SANCTUM_DAIS.tiers[1].rBottom },
      floor: FT + 0.016,
    }),
    goldMetal ?? goldMat,
    'sanctum-gold',
  );
  mesh(relief.gold, goldMetal ?? goldMat, 'sanctum-relief-gold');

  // --- Carved stepped rune dais (built from SANCTUM_DAIS so the exposed radii stay true) ---
  const daisRoot = new Container3D({ label: 'sanctum-dais', position: { x: SANCTUM_DAIS.center.x, y: 0, z: SANCTUM_DAIS.center.z }, parent: sanctum });
  const dais = buildCarvedDais(SANCTUM_DAIS.tiers);
  mesh(dais.stone, stoneMat, 'sanctum-dais', daisRoot);
  mesh(dais.glow, glowMat, 'sanctum-dais-runes', daisRoot);

  // --- Ceiling oculus: a ring of voussoir blocks around a pale glowing disc of daylight ---
  const ring = new MeshBuilder();
  const blocks = 14;
  for (let i = 0; i < blocks; i++) {
    const a = (i / blocks) * Math.PI * 2;
    const r = OCULUS.radius + 0.36;
    ring.append(bevelBox(0.62, 0.42, 0.66, { bevel: 0.05, jitter: 0.02, seed: 40 + i }), {
      position: [Math.cos(a) * r, -0.12, Math.sin(a) * r],
      rotation: [0, -a + Math.PI / 2, 0],
    });
  }
  ring.setColor(PALETTE.dungeonStoneLight);
  jitterPartColors(ring, { value: 0.14, seed: 7 });
  fakeAO(ring, { height: 0.0001, cavity: 0.35 });
  const oculusStone = makeToon('dungeonStone', { zone: 'dungeon', vertexColors: true, label: 'sanctum-oculus-stone' });
  new Mesh3D({
    geometry: ring.toGeometry(),
    material: oculusStone,
    position: { x: OCULUS.x, y: OCULUS.y, z: OCULUS.z },
    castShadow: false,
    label: 'sanctum-oculus',
    parent: sanctum,
  });
  // the daylight seen through the oculus (faces down; soft bloom, under the ceiling)
  const sky = lathe([[0, 0], [OCULUS.radius + 0.05, 0]], { segments: 28, caps: false }); // faces down
  sky.setColor(0xfff1cf);
  const skyMat = makeDungeonGlow(1.9, 0, undefined, 'sanctum-oculus-sky');
  new Mesh3D({
    geometry: sky.toGeometry(),
    material: skyMat,
    position: { x: OCULUS.x, y: OCULUS.y + 0.18, z: OCULUS.z },
    castShadow: false,
    label: 'sanctum-oculus',
    parent: sanctum,
  });

  // --- Soft, narrow, static daylight shaft from the oculus to the dais (gradient beam, additive, dim) ---
  const daisTop = SANCTUM_DAIS.tiers[0].top;
  // wave 6 (7A, option b): out of the ink picture so magic-6's dome line key holds (the rings stay grey: niche-light fade)
  // dng-8 (wave 8, SLICE.on only): dimmer, warmer, softer shaft edges so it doesn't read as a hard column on the back wall.
  // light-8's volumetric pass replaces it later (values sent to light-8).
  const shaftMat = makeBeamMaterial(SLICE.on ? 0xffd27a : 0xffe6b0, SLICE.on ? 0.24 : 0.4, 'sanctum-oculus-shaft', { inkOut: true });
  (shaftMat.data.dBeamP as Float32Array)[0] = SLICE.on ? 2.7 : 1.9; // softer edges
  (shaftMat.data.dBeamP as Float32Array)[3] = 0.3; // longer fade into the dais
  // wave 3 M2: from the nave (F5, ~35 m) the shaft read as a hard pale cylinder cut by the threshold arch. Past 14 m
  // its sides soften and its upper part fades out by t 0.7, so it glows up out of the dais instead
  shaftMat.data.dBeamD = [14, 26, 0.7, 1];
  shaftMat.update();
  const oculusMesh = new Mesh3D({
    geometry: buildBeamGeometry(
      [SANCTUM_DAIS.center.x, daisTop, SANCTUM_DAIS.center.z],
      [OCULUS.x, OCULUS.y + 0.1, OCULUS.z],
      [1.55, 1.55],
      [OCULUS.radius * 0.95, OCULUS.radius * 0.95],
      24,
      8,
    ),
    material: shaftMat,
    castShadow: false,
    label: 'sanctum-oculus-shaft',
    parent: sanctum,
  });
  // light-8 (wave 8 item 5, `?slice=1`): the half-res volumetric pass takes the shaft (the pool stays)
  const oculusR = OCULUS.radius * 0.95;
  if (registerShaft(sanctum, [SANCTUM_DAIS.center.x, daisTop, SANCTUM_DAIS.center.z], [OCULUS.x, OCULUS.y + 0.1, OCULUS.z], [1.55, 1.55], [oculusR, oculusR], 'sanctum')) oculusMesh.visible = false;
  // where it lands: a soft warm pool on the dais top
  const poolMat = makePoolMaterial(0xffd890, 0.34, 'sanctum-oculus-pool', { inkOut: true });
  new Mesh3D({
    geometry: new PlaneGeometry({ width: 3.6, height: 3.6 }),
    material: poolMat,
    position: { x: SANCTUM_DAIS.center.x, y: daisTop + 0.02, z: SANCTUM_DAIS.center.z },
    rotation: { x: -Math.PI / 2, y: 0, z: 0 },
    castShadow: false,
    label: 'sanctum-oculus-shaft',
    parent: sanctum,
  });

  // warm key, 1.8 m in front of the chest (toward the entrance) so the chest front reads at rest; range 10 keeps
  // it on the chest and dais and lets the walls fall off (value hierarchy)
  sanctum.addChild(new PointLight({ color: 0xffd24d, intensity: 52, range: 10, position: { x: 0, y: 5.0, z: 0.3 } }));

  // fill: cool and dim at rest; the burst warms it (setBurstBounce, driven by DungeonWorld's gold pulse)
  const restSky = Array.from(stoneMat.data.shadowTint as ArrayLike<number>);
  const restGround = Array.from(stoneMat.data.zGround as ArrayLike<number>);
  const goldSky = Array.from(goldMat.data.shadowTint as ArrayLike<number>);
  const goldGround = Array.from(goldMat.data.zGround as ArrayLike<number>);
  const warm = lin(0xffb066);
  const setBurstBounce = (k: number) => {
    const t = Math.max(0, Math.min(1, k));
    const mixc = (a: number[], amt: number, w: number) =>
      [a[0] + (warm[0] - a[0]) * amt, a[1] + (warm[1] - a[1]) * amt, a[2] + (warm[2] - a[2]) * amt, w];
    stoneMat.data.shadowTint = mixc(restSky, 0.65 * t, restSky[3] * 0.72 + 0.55 * t);
    stoneMat.data.zGround = mixc(restGround, 0.75 * t, restGround[3]);
    stoneMat.update();
    // the gold answers the burst too (wave 5): the heaps and collars warm with the stone
    goldMat.data.shadowTint = mixc(goldSky, 0.65 * t, goldSky[3] + 0.5 * t);
    goldMat.data.zGround = mixc(goldGround, 0.75 * t, goldGround[3]);
    goldMat.update();
  };
  setBurstBounce(0);

  const chestY = SANCTUM_DAIS.tiers[0].top;
  return {
    sanctum,
    dais: {
      tiers: SANCTUM_DAIS.tiers.map((t) => ({ radius: t.radius, y: t.top - chestY })),
      floorY: -chestY,
    },
    setBurstBounce,
    setApse,
    setApseLight,
    setRelicDim,
    setRelicDimFraction,
    forceRelicDim,
    runeAlcove,
    shaft: {
      bottom: [sanctum.position.x + SANCTUM_DAIS.center.x, sanctum.position.y + daisTop, sanctum.position.z + SANCTUM_DAIS.center.z],
      top: [sanctum.position.x + OCULUS.x, sanctum.position.y + OCULUS.y + 0.1, sanctum.position.z + OCULUS.z],
      rBottom: 1.55,
      rTop: OCULUS.radius * 0.95,
    },
  };
}

