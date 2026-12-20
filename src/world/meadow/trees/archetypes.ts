import { PALETTE } from '../../../look/palette';
import type { CanopyBlob, CanopyLook } from './forestCanopy';
import { ANCHORS_BIRCH } from './anchors/birch';
import { ANCHORS_LIME } from './anchors/lime';
import { ANCHORS_OAKB } from './anchors/oakb';
import { ANCHORS_WINDSWEPT } from './anchors/windswept';
import { ANCHORS_WINDSWEPTRIM } from './anchors/windsweptRim';
import { OAK_ANCHORS } from './oakAnchors';

/**
 * Tree archetypes (owner: nature). Each archetype = a Blender trunk (GLB key + object name) + the canopy anchors
 * the same Blender script wrote (blob ellipsoids at the bough tips, tree-local, Y up) + canopy/look numbers.
 * All archetypes share ONE leaf atlas, ONE leaf material and ONE canopy batch (forest.ts).
 */

export type TreeKind = 'heroOak' | 'oak' | 'birch' | 'lime' | 'windswept' | 'windsweptRim';

export interface TreeAnchors {
  readonly trunkTop: readonly number[];
  readonly blobs: readonly CanopyBlob[];
}

export interface TreeArchetype {
  kind: TreeKind;
  /** Trunk GLB key and object (mesh) name. */
  model: string;
  mesh: string;
  anchors: TreeAnchors;
  /** Blob radius scale (x, y, z) applied to the Blender anchors. */
  grow: readonly [number, number, number];
  /** Underside flattening of each mass (0.5 flat .. 1 round). */
  flatten: number;
  /** Lowest canopy edge (m above the trunk base, before the tree scale): keeps limbs and trunk readable. */
  skirt: number;
  /** Optional crown filler mass over the trunk top (so no view splits the crown into lobes). */
  filler?: { dy: number; r: readonly [number, number, number] };
  /** Domed top: height of the two crown-top masses (x their radius); omit for a flat-topped archetype. */
  dome?: number;
  /** Card edge length range (m, before the tree scale). */
  card: readonly [number, number];
  /** Cards per square metre of mass surface. */
  density: number;
  inner: number;
  centerBlend: number;
  coreScale: number;
  /** false: the core only casts the crown shadow (airy crowns would show it as dark balls). Default true. */
  coreVisible?: boolean;
  look: CanopyLook;
  /** Fraction of underside cards that are back-lit flecks. */
  backlit: number;
  /** Seam darkening between masses (0..1). */
  seam: number;
}

const LEAF = { deep: PALETTE.leafDeep, mid: PALETTE.leafMid, light: PALETTE.leafLight, warm: PALETTE.leafWarm };

export const ARCHETYPES: Record<TreeKind, TreeArchetype> = {
  /** The hero broad oak (F1, right): full-res trunk, densest canopy. */
  heroOak: {
    kind: 'heroOak',
    model: 'trees/oak',
    mesh: 'OakTrunk',
    anchors: OAK_ANCHORS as unknown as TreeAnchors,
    grow: [1.15, 1.36, 1.15],
    flatten: 0.62,
    skirt: 3.1,
    filler: { dy: 4.3, r: [2.9, 2.2, 2.9] },
    card: [0.8, 1.2],
    density: 6.5,
    inner: 0.72,
    centerBlend: 0.2,
    coreScale: 0.68,
    look: { ...LEAF, warmth: 0, topValue: 0.9 },
    backlit: 0.14,
    seam: 0.86,
  },
  /** Broad oak for the other sites: same skeleton family, light 7k trunk (tools/blender/trees/tree.py --kind oakb). */
  oak: {
    kind: 'oak',
    model: 'trees/oakb',
    mesh: 'OakBTrunk',
    anchors: ANCHORS_OAKB as unknown as TreeAnchors,
    grow: [1.12, 1.3, 1.12],
    flatten: 0.62,
    skirt: 3.0,
    filler: { dy: 4.2, r: [2.6, 2.0, 2.6] },
    dome: 1.0,
    card: [0.85, 1.3],
    density: 4.6,
    inner: 0.72,
    centerBlend: 0.2,
    coreScale: 0.68,
    look: { ...LEAF, warmth: 0, topValue: 0.9 },
    backlit: 0.12,
    seam: 0.86,
  },
  /** Silver-birch clump: tall white stems, airy stacked crown of small light masses, fine leaves. */
  birch: {
    kind: 'birch',
    model: 'trees/birch',
    mesh: 'BirchTrunk',
    anchors: ANCHORS_BIRCH as unknown as TreeAnchors,
    grow: [1.0, 1.05, 1.0],
    flatten: 0.8,
    skirt: 3.4,
    card: [0.55, 0.85],
    density: 6,
    inner: 0.6,
    centerBlend: 0.1,
    coreScale: 0.5,
    coreVisible: false,
    look: { ...LEAF, warmth: 0.6, topValue: 0.9 },
    backlit: 0.18,
    seam: 0.55,
  },
  /** Round lime / fruit tree: one dense dark dome, the cool value anchor among the lighter trees. */
  lime: {
    kind: 'lime',
    model: 'trees/lime',
    mesh: 'LimeTrunk',
    anchors: ANCHORS_LIME as unknown as TreeAnchors,
    grow: [1.05, 1.1, 1.05],
    flatten: 0.72,
    skirt: 2.6,
    filler: { dy: 3.2, r: [2.4, 2.0, 2.4] },
    dome: 0.8,
    card: [0.8, 1.2],
    density: 4.8,
    inner: 0.72,
    centerBlend: 0.35,
    coreScale: 0.7,
    look: { ...LEAF, warmth: -0.45, topValue: 0.86 },
    backlit: 0.1,
    seam: 0.86,
  },
  /** Cliff-edge flag tree: leans and streams downwind (local +X), flat tiered pads. */
  windswept: {
    kind: 'windswept',
    model: 'trees/windswept',
    mesh: 'WindsweptTrunk',
    anchors: ANCHORS_WINDSWEPT as unknown as TreeAnchors,
    grow: [1.0, 1.0, 1.0],
    flatten: 0.55,
    skirt: 1.8,
    card: [0.75, 1.1],
    density: 5,
    inner: 0.65,
    centerBlend: 0.15,
    coreScale: 0.62,
    look: { ...LEAF, warmth: -0.2, topValue: 0.88 },
    backlit: 0.12,
    seam: 0.75,
  },
  /**
   * (wave 5, nature 6) The flag tree grown on the rim lawn (tree D only): its own trunk (tools/blender/trees/tree.py
   * --kind windsweptrim) rises ~4 m before it bends downwind; a low tier half-way up and the crown tiers above it. The
   * shared windswept trunk (F2's cliff tree and the others) lies almost flat and read as a bush up close.
   */
  windsweptRim: {
    kind: 'windsweptRim',
    model: 'trees/windsweptRim',
    mesh: 'WindsweptRimTrunk',
    anchors: ANCHORS_WINDSWEPTRIM as unknown as TreeAnchors,
    grow: [1.0, 1.0, 1.0],
    flatten: 0.55,
    // low: the low downwind tier keeps its gap of sky under the crown (the crown pads all sit above 3.4 m)
    skirt: 2.2,
    card: [0.75, 1.1],
    density: 5,
    inner: 0.65,
    centerBlend: 0.15,
    coreScale: 0.62,
    look: { ...LEAF, warmth: -0.2, topValue: 0.88 },
    backlit: 0.12,
    seam: 0.75,
  },
};
