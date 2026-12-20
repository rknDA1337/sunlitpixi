import { Container3D, Mesh3D, Quaternion, type Geometry3D } from '@pixi/3d';
import type { ToonMaterial } from '@pixi/3d/extras';
import { getModelGeometry, hasModel } from '../../../engine/ModelLibrary';
import { makeRng, type CardAtlas } from '../../../geometry/kit/index.ts';
import { inkMaskBit, registerInkMaskMaterial } from '../../../look/inkMask';
import { inkFoliageTagBit, registerInkFoliageTag } from '../../../look/inkFoliage';
import { makeToon } from '../../../look/materials';
import { PALETTE, SUN_DIR, lin } from '../../../look/palette';
import { sampleMeadowHeight } from '../../Heightfield';
import { KEY_VIEWPOINTS, type TreeSite } from '../layout';
import { WIND } from '../wind';
import { ARCHETYPES, type TreeArchetype, type TreeKind } from './archetypes';
import { addCanopyCards, addCanopyCore, CanopyArrays, type CanopyBlob, type TreePlace } from './forestCanopy';
import { forestLeafBit, makeForestLeafFieldBit } from './forestLeafBit';
import { FIELD_ON, bindMeadowField } from '../../../fx/gpuSim/MeadowFieldSim';
import { getLeafAtlas, getLeafNormalAtlas, LEAF_CELLS } from './leafAtlas';
import { isRimTree } from '../foliage/seamsW5';
import { SLICE } from '../../../look/pbr/sliceFlag';
import { makeSliceBark } from '../../../look/pbr/sliceHooks';
import { NAT_CANOPY_ON, NAT_CANOPY_POST, NAT_CANOPY_PRE, natCanopySetup } from '../../../look/pbr/natCanopy';
import { AA } from '../../../engine/aaFlag';
import { enableZPrepass, registerCanopyPrepass } from '../../../engine/depthPrepass';
import { PERF15 } from '../../../look/perf15Flag';

/**
 * The meadow forest (owner: nature). Every tree at TREE_SITES (layout.ts, lead-owned) as one of a few archetypes.
 *
 * Draw structure (scene-wide, independent of the tree count):
 *  - canopies: ONE material (forestLeafBit + celToonBit) and two merged world-space meshes: all leaf cards
 *    (opaque pass, alpha-mask, no shadow) and all opaque cores (opaque + shadow pass). A BatchedMesh3D slot per
 *    tree would cost one draw per slot geometry per pass (measured: +60 draws for 20 trees);
 *  - trunks: one Mesh3D per tree sharing one bark material and one geometry per archetype (the view instances
 *    them), opaque + shadow + outline.
 * Per-tree variation: scale, yaw, lean, albedo tint and a jittered canopy (own seed), all from this file's RNG,
 * so meadow changes never re-roll the trees.
 */

export interface ForestTree {
  site: number;
  kind: TreeKind;
  x: number;
  y: number;
  z: number;
  scale: number;
  cards: number;
  crownX: number;
  crownY: number;
  crownZ: number;
  crownRadiusXZ: number;
  crownRadiusY: number;
}

let lastForestTrees: readonly ForestTree[] = [];

export function getForestTrees(): readonly ForestTree[] {
  return lastForestTrees;
}

function transformPoint(q: Quaternion, s: number, t: readonly [number, number, number], p: readonly number[]): [number, number, number] {
  const tx = 2 * (q.y * p[2] - q.z * p[1]);
  const ty = 2 * (q.z * p[0] - q.x * p[2]);
  const tz = 2 * (q.x * p[1] - q.y * p[0]);
  const rx = p[0] + q.w * tx + (q.y * tz - q.z * ty);
  const ry = p[1] + q.w * ty + (q.z * tx - q.x * tz);
  const rz = p[2] + q.w * tz + (q.x * ty - q.y * tx);
  return [t[0] + rx * s, t[1] + ry * s, t[2] + rz * s];
}

export interface ForestHandles {
  root: Container3D;
  leafMat: ToonMaterial;
  barkMat: ToonMaterial;
  trees: ForestTree[];
  update(time: number, dt: number): void;
}

/** TREE_SITES index of the hero broad oak (seen from F1 on the right). */
export const HERO_SITE = 3;

/**
 * Composition: which archetype stands at each TREE_SITES site (keyed by position, so a reordered list keeps its
 * kinds). Slender birches next to the F1/F4 eyes (they frame the view without a heavy overhead mass), dark round
 * limes as value anchors, windswept flag trees along the west cliff, broad oaks in between.
 */
const SITE_KINDS: Record<string, TreeKind> = {
  '13,18': 'heroOak',
  '-5,36': 'birch', '8,36': 'birch', '-13,-18': 'birch', '11,-22': 'birch', '-18,-10': 'birch', '21,-18': 'birch',
  '-22,24': 'windswept', '-21,-2': 'windswept', '-20,-28': 'windswept',
  '-11,26': 'lime', '-14,4': 'lime', '16,-15': 'lime', '22,20': 'lime', '18,-32': 'lime',
  '10,28': 'oak', '-16,16': 'oak', '15,-2': 'oak', '24,6': 'oak', '28,-8': 'oak',
  // (wave 5) rim breakers: flag trees on the S/E rim, the crown streams out over the drop on the wind
  '61,-9': 'windsweptRim', '-17,62': 'windswept', '-24,58': 'windswept',
  // (wave 5 M2, creative round 4) the leaning E-headland tree north of the fall
  '57.5,13.5': 'windswept',
  // (wave 5 M2) apron copse on the E lawn: wind-pruned flag trees with stone stubs at their feet
  '40,15': 'windswept', '43,18': 'windswept', '37.5,18.5': 'windswept',
  // (wave 5 M2) W spur terrace tree on the upper terrace of the hull crest, off the heightfield
  // (SITE_BASE_Y); it leans out over the step down to the lower terrace
  '-30.2,48.2': 'windswept',
};

/** (wave 5 M2) Sites off the heightfield (a rock spur crest, islandHull.glb): the hull top under the trunk, game y. */
const SITE_BASE_Y: Record<string, number> = { '-30.2,48.2': -0.93 };

/** The hull top under a spur site (undefined for a site on the heightfield). */
export function siteBaseY(site: { x: number; z: number }): number | undefined {
  return SITE_BASE_Y[`${site.x},${site.z}`];
}

/** The ground under a tree site: the hull crest for a spur site, else the meadow height. */
export function siteGroundY(site: { x: number; z: number }): number {
  return siteBaseY(site) ?? sampleMeadowHeight(site.x, site.z);
}

/** Which archetype stands at a site: the composition table, else rules (cliff edge, eye distance, hash). */
export function kindForSite(site: TreeSite, index: number): TreeKind {
  const k = SITE_KINDS[`${site.x},${site.z}`];
  if (k) return k;
  if (index === HERO_SITE) return 'heroOak';
  if (site.x < -19 || (site.z < -27 && site.x < -15)) return 'windswept';
  for (const v of KEY_VIEWPOINTS) if (Math.hypot(site.x - v.x, site.z - v.z) < 9) return 'birch';
  const h = Math.abs(Math.sin(site.x * 12.9898 + site.z * 78.233) * 43758.5453) % 1;
  return h < 0.45 ? 'lime' : h < 0.85 ? 'oak' : 'birch';
}

/** Yaw that turns a windswept tree's local +X (its downwind lean) onto the wind direction. */
const WIND_YAW = Math.atan2(-WIND.dirZ, WIND.dirX);

function treeBlobs(a: TreeArchetype, rng: ReturnType<typeof makeRng>, jitter: number): CanopyBlob[] {
  const out: CanopyBlob[] = a.anchors.blobs.map((b) => {
    const jr = () => 1 + rng.spread(jitter);
    const r = [b.r[0] * a.grow[0] * jr(), b.r[1] * a.grow[1] * jr(), b.r[2] * a.grow[2] * jr()];
    // keep the skirt above head height so the limbs and the trunk silhouette stay readable
    const bottom = b.c[1] - r[1] * a.flatten;
    const lift = Math.max(0, a.skirt - bottom) * 0.8;
    return {
      c: [b.c[0] + rng.spread(jitter * 1.6), b.c[1] + lift + rng.spread(jitter), b.c[2] + rng.spread(jitter * 1.6)],
      r,
    };
  });
  if (a.filler) {
    const t = a.anchors.trunkTop;
    out.push({ c: [t[0], t[1] + a.filler.dy, t[2]], r: [...a.filler.r] });
  }
  if (a.dome) {
    // domed, irregular top: the two highest masses each get a smaller mass on top, pulled toward the crown
    // axis (no table-top crowns at one height across the meadow)
    const t = a.anchors.trunkTop;
    const tops = [...out].sort((p, q) => q.c[1] + q.r[1] - (p.c[1] + p.r[1])).slice(0, 2);
    for (const b of tops) {
      const k = a.dome * rng.range(0.75, 1.2);
      out.push({
        c: [
          b.c[0] + (t[0] - b.c[0]) * 0.45 + rng.spread(0.7),
          b.c[1] + b.r[1] * 0.6 * k,
          b.c[2] + (t[2] - b.c[2]) * 0.45 + rng.spread(0.7),
        ],
        r: [b.r[0] * 0.74, b.r[1] * 0.82, b.r[2] * 0.74],
      });
    }
  }
  return out;
}

/**
 * UV of a fully opaque texel of an atlas cell, for the opaque canopy cores (constant uv: no billboard).
 * The leaf rosettes leave the exact cell centre transparent, and a core sampled there is discarded by the
 * alpha mask (it then only casts a shadow). Picks the solid 9x9 texel block nearest to the cell centre.
 */
function solidCellUv(atlas: CardAtlas, cell: number): [number, number] {
  const u = atlas.uv(cell);
  const fallback: [number, number] = [(u[0] + u[2]) / 2, (u[1] + u[3]) / 2];
  const src = atlas.texture.source.resource as HTMLCanvasElement | OffscreenCanvas | undefined;
  const ctx = src && 'getContext' in src ? (src.getContext('2d') as CanvasRenderingContext2D | null) : null;
  if (!src || !ctx) return fallback;
  const x0 = Math.round(u[0] * src.width);
  const y0 = Math.round(u[1] * src.height);
  const w = Math.round(u[2] * src.width) - x0;
  const h = Math.round(u[3] * src.height) - y0;
  const d = ctx.getImageData(x0, y0, w, h).data;
  const R = 4;
  let best = Infinity;
  let bx = -1;
  let by = -1;
  for (let y = R; y < h - R; y += 2) {
    for (let x = R; x < w - R; x += 2) {
      const dist = Math.hypot(x - w / 2, y - h / 2);
      if (dist >= best) continue;
      let ok = true;
      for (let dy = -R; dy <= R && ok; dy++) for (let dx = -R; dx <= R; dx++) if (d[((y + dy) * w + x + dx) * 4 + 3] < 250) { ok = false; break; }
      if (ok) { best = dist; bx = x; by = y; }
    }
  }
  if (bx < 0) return fallback;
  return [(x0 + bx + 0.5) / src.width, (y0 + by + 0.5) / src.height];
}

export function buildForest(parent: Container3D, sites: readonly TreeSite[]): ForestHandles {
  const root = new Container3D({ label: 'forest', parent });
  const rng = makeRng(4242);
  const atlas = getLeafAtlas();
  const cells = Array.from({ length: LEAF_CELLS }, (_, i) => atlas.uv(i));
  const solidUv = solidCellUv(atlas, 0);
  // gutter texel (matte, alpha ~0.02): the alpha mask discards a core there in the colour pass, while the
  // shadow pass (no alpha test) still draws it, so the core is a shadow-only mass
  const c0 = atlas.uv(0);
  const holeUv: [number, number] = [c0[0] / 2, c0[1] / 2];

  // sim-10 B3 (the field, default ON in the slice; `?gpuSimField=0` = off): the crowns take the GPU meadow field's gust (forestLeafBit.ts); flag off,
  // the shipped bit
  const fieldLeafBit = FIELD_ON ? makeForestLeafFieldBit() : null;
  const leafMat = makeToon('foliage', {
    vertexColors: true,
    texture: atlas.texture,
    alphaMode: 'mask',
    alphaCutoff: 0.45,
    // wave 8 (nature-8): slice-only canopy PBR bridge bits (empty arrays with the flag off)
    extraBits: [fieldLeafBit ?? forestLeafBit, inkMaskBit, ...NAT_CANOPY_PRE],
    // B3b: makeToon tags only the bit named natureForestLeaf for the ink crowns, so the field bit adds the tag here
    // (same place in the bit order as makeToon's own)
    postBits: fieldLeafBit ? [...NAT_CANOPY_POST, inkFoliageTagBit] : NAT_CANOPY_POST,
    rimIntensity: 0.24,
    label: 'trees-leaves',
  });
  leafMat.data.tlWind = [WIND.dirX, WIND.dirZ, WIND.time, WIND.gustCoord];
  leafMat.data.tlSun = [SUN_DIR[0], SUN_DIR[1], SUN_DIR[2], 1.6];
  leafMat.data.tlSway = [0.07, 0.32, 0.035, 9];
  leafMat.data.tlAlpha = [Math.max(atlas.texture.width, atlas.texture.height), 0.32, atlas.cols, atlas.rows];
  leafMat.data.tlLook = [0.9, 0.3, 0.18, 0];
  leafMat.data.tlGlow = lin(PALETTE.leafWarm);
  leafMat.data.tlLod = [26, 64, 0.55, 0];
  const paper = lin(PALETTE.paperMeadow);
  leafMat.data.tlInk = [paper[0], paper[1], paper[2], 0.22];
  registerInkMaskMaterial(leafMat);
  if (fieldLeafBit) {
    registerInkFoliageTag(leafMat);
    bindMeadowField(leafMat as unknown as Parameters<typeof bindMeadowField>[0]);
  }
  // wave 8 (nature-8): leaf micro-normal atlas + dome / translucency uniforms (slice only; no-op with the flag off)
  if (NAT_CANOPY_ON) natCanopySetup(leafMat as never, getLeafNormalAtlas());
  // wave 7 slice (pbr-7): PBR bark (no ToonMaterial consumer of barkMat outside this file)
  const barkMat = SLICE.on ? (makeSliceBark() as unknown as ToonMaterial) : makeToon('bark', { vertexColors: true, label: 'trees-bark' });
  enableZPrepass(barkMat);
  if (PERF15.zPrepass && AA.mode !== 'msaa') {
    registerCanopyPrepass(leafMat, atlas.texture, !!fieldLeafBit);
  }

  const cardClusters = Array.from({ length: 9 }, () => new CanopyArrays());
  const coreClusters = Array.from({ length: 9 }, () => new CanopyArrays());

  const trunkGeos = new Map<string, Geometry3D>();
  const trees: ForestTree[] = [];
  const q = new Quaternion();
  const qLean = new Quaternion();

  for (let i = 0; i < sites.length; i++) {
    const site = sites[i];
    const kind = kindForSite(site, i);
    const a = ARCHETYPES[kind];
    const hero = kind === 'heroOak';
    // variation (always draw the same number of values, so one site's kind never re-rolls the others)
    const vScale = rng.range(0.9, 1.1);
    const vYaw = rng.range(0, Math.PI * 2);
    const vLean = rng.range(0, 0.05);
    const vLeanAz = rng.range(0, Math.PI * 2);
    const vVal = rng.range(0.93, 1.06);
    const vWarm = rng.spread(1);
    const seed = 1000 + ((rng() * 1e6) | 0);
    const vTall = rng();

    // (wave 5, nature 6) tree D's rim variant yaws and stands like the other flag trees (no rng drawn here)
    const windswept = kind === 'windswept' || kind === 'windsweptRim';
    // a few taller trees break the even crown line (not the hero, not the cliff trees)
    const tall = !hero && !windswept && vTall < 0.28 ? 1.2 + vTall * 0.3 : 1;
    const s = site.scale * (hero ? 1 : vScale * tall);
    const yaw = hero ? 0 : windswept ? WIND_YAW + (vYaw / Math.PI - 1) * 0.2 : vYaw;
    const lean = hero || windswept ? 0 : vLean;
    const x = site.x;
    const z = site.z;
    const y = siteGroundY(site) - 0.08;

    q.setFromAxisAngle({ x: 0, y: 1, z: 0 }, yaw);
    if (isRimTree(site)) {
      // (wave 5) a rim tree leans OUT over the drop (radial ~ the rim normal on the S/E arc); computed, no rng drawn
      const r = Math.hypot(x, z) || 1;
      qLean.setFromAxisAngle({ x: z / r, y: 0, z: -x / r }, 0.07);
    } else qLean.setFromAxisAngle({ x: Math.cos(vLeanAz), y: 0, z: Math.sin(vLeanAz) }, lean);
    q.premultiply(qLean);

    // trunk
    if (hasModel(a.model)) {
      let geo = trunkGeos.get(a.model + '#' + a.mesh);
      if (!geo) {
        geo = getModelGeometry(a.model, a.mesh);
        trunkGeos.set(a.model + '#' + a.mesh, geo);
      }
      new Mesh3D({
        geometry: geo,
        material: barkMat,
        position: { x, y, z },
        quaternion: { x: q.x, y: q.y, z: q.z, w: q.w },
        scale: { x: s, y: s, z: s },
        castShadow: true,
        receiveShadow: true,
        label: `tree-${kind}-${i}-trunk`,
        parent: root,
      });
    }

    // canopy: cards + core, written in world space into the shared arrays
    const blobs = treeBlobs(a, makeRng(seed), hero ? 0 : 0.1);
    const place: TreePlace = {
      t: [x, y, z],
      q: [q.x, q.y, q.z, q.w],
      s,
      tint: hero ? [1, 1, 1] : [vVal * (1 + 0.06 * vWarm), vVal, vVal * (1 - 0.1 * vWarm)],
      phase: x * 0.37 + z * 0.61,
      cardSize: ((a.card[0] + a.card[1]) / 2) * s,
    };
    const bx = x < -5 ? 0 : x <= 25 ? 1 : 2;
    const bz = z < -5 ? 0 : z <= 25 ? 1 : 2;
    const cid = bz * 3 + bx;
    const stats = addCanopyCards(
      cardClusters[cid],
      blobs,
      {
        seed: hero ? 4242 : seed,
        cells,
        look: a.look,
        density: a.density,
        inner: a.inner,
        centerBlend: a.centerBlend,
        flatten: a.flatten,
        backlit: a.backlit,
        seam: a.seam,
      },
      place,
    );
    const coreUv = a.coreVisible === false ? holeUv : solidUv;
    addCanopyCore(coreClusters[cid], blobs, a.look.deep, coreUv, place, stats.maxY, a.coreScale, a.flatten);
    let wSum = 0;
    let cxSum = 0;
    let cySum = 0;
    let czSum = 0;
    let worldMinY = Infinity;
    let worldMaxY = -Infinity;
    const wBlobs: { wx: number; wy: number; wz: number; r: readonly number[] }[] = [];
    for (const b of blobs) {
      const [wx, wy, wz] = transformPoint(q, s, place.t, b.c);
      const w = b.r[0] * b.r[1] * b.r[2];
      wSum += w;
      cxSum += wx * w;
      cySum += wy * w;
      czSum += wz * w;
      worldMinY = Math.min(worldMinY, wy - b.r[1] * a.flatten * s);
      worldMaxY = Math.max(worldMaxY, wy + b.r[1] * s);
      wBlobs.push({ wx, wy, wz, r: b.r });
    }
    const crownX = wSum > 0 ? cxSum / wSum : x;
    const crownY = wSum > 0 ? cySum / wSum : y + 4 * s;
    const crownZ = wSum > 0 ? czSum / wSum : z;
    let maxSpanXZ = 0;
    for (const wb of wBlobs) {
      maxSpanXZ = Math.max(maxSpanXZ, Math.hypot(wb.wx - crownX, wb.wz - crownZ) + 0.55 * Math.max(wb.r[0], wb.r[2]) * s);
    }
    const crownRadiusXZ = Math.min(5.5, Math.max(1.4, maxSpanXZ * 0.78));
    const crownRadiusY = Math.min(3.8, Math.max(0.9, 0.5 * (worldMaxY - worldMinY) * 0.7));
    trees.push({ site: i, kind, x, y, z, scale: s, cards: stats.cards, crownX, crownY, crownZ, crownRadiusXZ, crownRadiusY });
  }
  lastForestTrees = trees;
  for (let cid = 0; cid < 9; cid++) {
    const cardArr = cardClusters[cid];
    const coreArr = coreClusters[cid];
    if (cardArr.idx.length > 0) {
      cardArr.pad(1.5);
      const cardMesh = new Mesh3D({
        geometry: cardArr.toGeometry(),
        material: leafMat,
        castShadow: false,
        receiveShadow: false,
        label: `forest-cards-c${cid}`,
        parent: root,
      });
      if (PERF15.zPrepass && AA.mode !== 'msaa') {
        cardMesh.enablePass('zprepassCanopy');
      }
    }
    if (coreArr.idx.length > 0) {
      coreArr.pad(1.5);
      new Mesh3D({
        geometry: coreArr.toGeometry(),
        material: leafMat,
        castShadow: true,
        receiveShadow: false,
        label: `forest-cores-c${cid}`,
        parent: root,
      });
    }
  }

  return {
    root,
    leafMat,
    barkMat,
    trees,
    update() {
      const w = leafMat.data.tlWind as Float32Array;
      w[0] = WIND.dirX;
      w[1] = WIND.dirZ;
      w[2] = WIND.time;
      w[3] = WIND.gustCoord;
      leafMat.update();
    },
  };
}
