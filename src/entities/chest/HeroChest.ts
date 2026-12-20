import {
  Container3D,
  CubeGeometry,
  CylinderGeometry,
  type FlatMaterial,
  type Geometry3D,
  IcosahedronGeometry,
  Mesh3D,
  PointLight,
  type Vector3,
} from '@pixi/3d';
import { ConeShape, ParticleSystem3D, type ToonMaterial } from '@pixi/3d/extras';
import { createInkDustPuffTexture, createSoftDotTexture } from '../../geometry/ProceduralTextures';
import { registerBootPrecompileHook } from '../../engine/bootCompile';
import { getModelGeometry, hasModel } from '../../engine/ModelLibrary';
import { FINALE, PALETTE } from '../../look/palette';
import { buildGodRayGeometry, makeGodRayMaterial, setGodRayIntensity } from './chestGodRays';
import { ChestLoot, type ChestDaisInfo, type LootBounceCallback } from './chestLoot';
import {
  type ChestMaterials,
  chestGemGlowBit,
  coinSparkleBit,
  GOLD_FX,
  makeChestMaterials,
  makeGemMaterial,
  makeRelicRayMaterial,
  setGemGlow,
  setGemGlowTint,
  setRelicRays,
  setToonGlow,
} from './chestMaterials';
import { buildEndCardMotes, type EndCardMotes } from './endCardMotes';
import { makeToon } from '../../look/materials';
import { MeshBuilder } from '../../geometry/kit/index.ts';

const MODEL = 'creatures/chest';
const RELIC = 'creatures/relic';
/** Relic core glow (x emberGold, linear). Core peak ~2.2 in the burst light: soft bloom, gold/cream, not white. */
const RELIC_CORE_GLOW = 1.15;
/** Relic halo ring emissive (x emberGold): carries the bloom. */
const RELIC_HALO_GLOW = 2.6;
/**
 * Warm end card (wave 3, `setRelicGlow(1)`): a small lift only. Tested (shots/creatures/w3-02..w3-04): any glow that
 * lifts the gold body over HDR luminance ~1.0 burns it to peach-cream in the tone curve, so the relic keeps its own
 * deep gold; core and halo rise a little (under the 5.0 ceiling) and the gold body gets a faint amber glow. Look-dev's
 * warm end-card key selects it from a low luminance (~0.6).
 */
const RELIC_END_CARD = { core: 2.2, halo: 3.2, gold: 0.5 } as const;
/**
 * Relic star-rays: 12 soft light wedges in the relic disc plane, just
 * behind it (relic-local -Z; the relic yaws its disc to the camera). Every third ray is long. Lengths in metres from the
 * relic centre; the inner end hides behind the disc. `width` = the wedge's base width (long rays; the others x 0.75).
 * Capped so on the end card every tip stays well inside the sigil ring (at 0.86 m), whichever way the star has turned.
 */
const RELIC_RAYS = { count: 12, r0: 0.24, long: 0.86, mid: 0.72, short: 0.56, width: 0.2, z: -0.07 } as const;

function lin3(c: number): [number, number, number] {
  return [(c >> 16) & 255, (c >> 8) & 255, c & 255].map((v) => Math.pow(v / 255, 2.2)) as [number, number, number];
}

/**
 * The star: per ray a 5 x 5 grid (across: soft edge, glow, hot spine, glow, soft edge; along: base .. tip). Vertex
 * alpha = the ray's shape (a broad soft wedge, mean alpha ~0.4, so the light spreads instead of piling up on a thin
 * spine), vertex colour = cream at the base to gold.
 */
function buildRelicRayGeometry(): Geometry3D {
  const b = new MeshBuilder();
  const cream = lin3(FINALE.cream);
  const gold = lin3(PALETTE.emberGold);
  const { count, r0, width } = RELIC_RAYS;
  const rows = [0, 0.12, 0.4, 0.75, 1];
  const rowA = [0.7, 1, 0.9, 0.5, 0];
  const rowW = [0.9, 1, 0.68, 0.32, 0.04];
  const cols = [-1, -0.42, 0, 0.42, 1];
  const colA = [0, 0.8, 1, 0.8, 0];
  for (let i = 0; i < count; i++) {
    const a = (i / count) * Math.PI * 2 + Math.PI / 4;
    const len = i % 3 === 0 ? RELIC_RAYS.long : i % 3 === 1 ? RELIC_RAYS.short : RELIC_RAYS.mid;
    const w = i % 3 === 0 ? width : width * 0.75;
    const dx = Math.cos(a);
    const dy = Math.sin(a);
    const phase = (i % 2) * 0.5 + (i % 3) * 0.17;
    const idx: number[][] = [];
    rows.forEach((t, r) => {
      const along = r0 + (len - r0) * t;
      const half = w * rowW[r] * 0.5;
      const k = Math.min(1, t * 1.6);
      const c: [number, number, number] = [
        cream[0] + (gold[0] - cream[0]) * k,
        cream[1] + (gold[1] - cream[1]) * k,
        cream[2] + (gold[2] - cream[2]) * k,
      ];
      const row: number[] = [];
      cols.forEach((s, j) => {
        const x = dx * along - dy * half * s;
        const y = dy * along + dx * half * s;
        row.push(b.vertex([x, y, RELIC_RAYS.z], [0, 0, 1], [phase, t], [c[0], c[1], c[2], rowA[r] * colA[j]]));
      });
      idx.push(row);
    });
    for (let r = 0; r + 1 < rows.length; r++) {
      for (let j = 0; j + 1 < cols.length; j++) b.quad(idx[r][j], idx[r][j + 1], idx[r + 1][j + 1], idx[r + 1][j]);
    }
  }
  return b.toGeometry();
}

/** Hinge axis in chest-root space (Blender: lid mesh origin = hinge). */
export const CHEST_HINGE = { y: 0.95, z: -0.68 } as const;

/**
 * Big Fat Treasure Chest (Blender hero asset, tools/blender/creatures/chest.py) + 80-piece loot batch +
 * soft additive god-rays + seam glow + finale-only warm point light + Sun-Crest Relic + dust/confetti.
 *
 * Draws: body wood, body gold, ruby, lid wood, lid gold (one mesh per material and moving part), seam,
 * god-rays, relic, loot batch (2 materials), 2 particle systems.
 */
export class TreasureChest {
  readonly root: Container3D;
  readonly bodyGroup: Container3D;
  readonly lidPivot: Container3D;
  readonly seamGlow: Mesh3D;
  readonly godRays: Mesh3D;
  readonly relic: Container3D;
  readonly dustPuffs: ParticleSystem3D;
  readonly confetti: ParticleSystem3D;
  /** Finale-only light (zero outside the finale). */
  readonly finaleLight: PointLight;

  private readonly mats: ChestMaterials;
  private readonly loot: ChestLoot;
  private readonly rayMat: FlatMaterial;
  private readonly relicCoreMat: ToonMaterial;
  private readonly relicHaloMat: ToonMaterial;
  /** Relic gold: the chest gold look plus an albedo-following glow (0 outside the end card). */
  private readonly relicGoldMat: ToonMaterial;
  /** Relic star-rays (wave 5): additive star behind the disc; `setRelicRays`. */
  private readonly relicRayMat: FlatMaterial;
  private readonly relicRays: Mesh3D;
  /** End-card gold motes (wave 5): `setEndCardMotes`. */
  private readonly endCardMotes: EndCardMotes;

  constructor(parent: Container3D, position: Vector3) {
    this.root = new Container3D({
      label: 'big-fat-treasure-chest',
      position: { x: position.x, y: position.y, z: position.z },
      parent,
    });
    this.bodyGroup = new Container3D({ label: 'chest-body', parent: this.root });
    this.mats = makeChestMaterials();
    const m = this.mats;

    this.lidPivot = new Container3D({
      label: 'chest-lid-pivot',
      position: { x: 0, y: CHEST_HINGE.y, z: CHEST_HINGE.z },
      parent: this.bodyGroup,
    });

    if (hasModel(MODEL)) {
      const g = (name: string) => getModelGeometry(MODEL, name);
      this.bodyGroup.addChild(
        new Mesh3D({ geometry: g('ChestBodyWood'), material: m.wood, castShadow: false, label: 'chest-body-wood' }),
        new Mesh3D({ geometry: g('ChestBodyGold'), material: m.gold, castShadow: false, label: 'chest-body-gold' }),
        new Mesh3D({ geometry: g('ChestRuby'), material: m.ruby, castShadow: false, label: 'chest-ruby' }),
      );
      this.lidPivot.addChild(
        new Mesh3D({ geometry: g('ChestLidWood'), material: m.wood, castShadow: false, label: 'chest-lid-wood' }),
        new Mesh3D({ geometry: g('ChestLidGold'), material: m.gold, castShadow: false, label: 'chest-lid-gold' }),
      );
      this.seamGlow = new Mesh3D({ geometry: g('ChestSeam'), material: m.seam, castShadow: false, visible: false, label: 'chest-seam', parent: this.bodyGroup });
    } else {
      // Greybox fallback (model missing): keeps the finale working.
      this.bodyGroup.addChild(new Mesh3D({ geometry: new CubeGeometry({ width: 1.8, height: 0.87, depth: 1.24 }), material: m.wood, position: { x: 0, y: 0.515, z: 0 } }));
      this.lidPivot.addChild(new Mesh3D({ geometry: new CubeGeometry({ width: 1.84, height: 0.5, depth: 1.28 }), material: m.wood, position: { x: 0, y: 0.25, z: 0.68 } }));
      this.seamGlow = new Mesh3D({ geometry: new CubeGeometry({ width: 1.7, height: 0.04, depth: 1.15 }), material: m.seam, position: { x: 0, y: 0.94, z: 0 }, visible: false, parent: this.bodyGroup });
    }
    // wave 8 item 7 (pbr-8, lead-approved, SLICE only): soft contact shadow, on the root (the body group hops in the finale)
    if (m.contact) new Mesh3D({ ...m.contact, castShadow: false, label: 'chest-contact-shadow', parent: this.root });

    // Soft additive god-rays (beam fan + mouth glow)
    this.rayMat = makeGodRayMaterial();
    this.godRays = new Mesh3D({
      geometry: buildGodRayGeometry(),
      material: this.rayMat,
      castShadow: false,
      visible: false,
      label: 'chest-god-rays',
      // under the body so the seam-leak blades follow the wobble/hop during the anticipation
      parent: this.bodyGroup,
    });

    this.finaleLight = new PointLight({
      // warm cream (sky glow), not ember: keeps gold yellow, wood brown and velvet red instead of all-orange
      color: FINALE.light,
      intensity: 0,
      range: 7,
      // in front of the mouth: lights the open interior, the chest front, the loot and the dais (motivated by the beams)
      position: { x: 0, y: 1.7, z: 1.25 },
      parent: this.root,
    });

    // Rising spinning Sun-Crest Relic (Blender: tools/blender/creatures/relic.py)
    this.relic = new Container3D({ label: 'sun-crest-relic', position: { x: 0, y: 1.1, z: 0 }, visible: false, parent: this.root });
    this.relicCoreMat = this.makeRelicCoreMaterial();
    this.relicGoldMat = makeToon('metalGold', { vertexColors: true, zone: 'dungeon', postBits: [coinSparkleBit, chestGemGlowBit], label: 'relic-gold' });
    this.relicGoldMat.data.coinFx = [...GOLD_FX];
    setGemGlow(this.relicGoldMat, 0);
    this.relicHaloMat = makeToon('ember', { vertexColors: true, color: 0xffffff, zone: 'dungeon', emissive: { color: PALETTE.emberGold, strength: RELIC_HALO_GLOW }, label: 'relic-halo' });
    if (hasModel(RELIC)) {
      const g = (name: string) => getModelGeometry(RELIC, name);
      this.relic.addChild(
        new Mesh3D({ geometry: g('RelicGold'), material: this.relicGoldMat, castShadow: false, label: 'relic-gold' }),
        new Mesh3D({ geometry: g('RelicCore'), material: this.relicCoreMat, castShadow: false, label: 'relic-core' }),
        new Mesh3D({ geometry: g('RelicHalo'), material: this.relicHaloMat, castShadow: false, label: 'relic-halo' }),
      );
    } else {
      this.relic.addChild(
        new Mesh3D({ geometry: new IcosahedronGeometry({ radius: 0.3, detail: 0 }), material: this.relicCoreMat }),
        new Mesh3D({
          geometry: new CylinderGeometry({ radiusTop: 0.62, radiusBottom: 0.62, height: 0.04, radialSegments: 24 }),
          material: m.gold,
          rotation: { x: Math.PI / 2, y: 0, z: 0 },
        }),
      );
    }

    // Ink-outlined dust puffs & golden sparkles
    this.dustPuffs = new ParticleSystem3D({
      texture: createInkDustPuffTexture(),
      alphaMode: 'blend',
      capacity: 32,
      emitRate: 0,
      shape: new ConeShape({ angle: 80, radius: 0.6 }),
      life: [0.55, 0.9],
      speed: [1.2, 2.2],
      size: [0.35, 0.55],
      sizeEnd: [0.85, 1.1],
      alpha: 0.95,
      alphaEnd: 0,
      position: { x: 0, y: 0.2, z: 0 },
      parent: this.root,
    });
    this.confetti = new ParticleSystem3D({
      texture: createSoftDotTexture(),
      blendMode: 'add',
      capacity: 180,
      emitRate: 0,
      shape: new ConeShape({ angle: 55, radius: 0.45 }),
      life: [1.4, 2.6],
      speed: [3.0, 6.5],
      size: [0.07, 0.15],
      sizeEnd: 0.02,
      alpha: 0.9,
      alphaEnd: 0,
      color: FINALE.cream,
      colorEnd: FINALE.amber,
      gravity: 4.0,
      drag: 0.9,
      position: { x: 0, y: 1.0, z: 0 },
      parent: this.root,
    });

    this.loot = new ChestLoot(this.root, m);

    // (wave 5) relic star-rays: a child of the relic, so they rise, bob and face the camera with it
    this.relicRayMat = makeRelicRayMaterial();
    this.relicRays = new Mesh3D({
      geometry: buildRelicRayGeometry(),
      material: this.relicRayMat,
      castShadow: false,
      visible: false,
      label: 'relic-rays',
      parent: this.relic,
    });
    // (wave 5) end-card gold motes round the chest
    this.endCardMotes = buildEndCardMotes(this.root);

    registerBootPrecompileHook((active) => {
      if (active) {
        this.relic.visible = true;
        this.relicRays.visible = true;
        this.godRays.visible = true;
        this.seamGlow.visible = true;
      } else {
        this.relic.visible = false;
        this.relicRays.visible = false;
        this.godRays.visible = false;
        this.seamGlow.visible = false;
      }
    });
  }

  /**
   * Relic star-rays: intensity 0..1 (0 hides them), `time` (s) drives the twinkle and a slow turn of the star.
   * Additive light behind the relic disc (finale and end card only).
   */
  setRelicRays(intensity: number, time: number): void {
    const k = Math.max(0, Math.min(1, intensity));
    this.relicRays.visible = k > 0.001;
    if (!this.relicRays.visible) return;
    setRelicRays(this.relicRayMat, k, time);
    this.relicRays.rotation.z = time * 0.12;
  }

  /** End-card gold motes: weight 0..1 (0 hides them), `time` = the finale clock (s). */
  setEndCardMotes(weight: number, time: number): void {
    this.endCardMotes.set(weight, time);
  }

  /**
   * Relic core: cream table facets would burn to white under a neutral glow (tone curve burns peaks
   * above 1.3). The glow is tinted emberGold, so it reads as a hot gold/cream sun-gem; the halo ring
   * carries the bloom.
   */
  private makeRelicCoreMaterial() {
    const m = makeGemMaterial(0, true, 'relic-core');
    setGemGlowTint(m, PALETTE.emberGold, RELIC_CORE_GLOW);
    return m;
  }

  /** Dais tiers the loot bounces on (from `DungeonHandles.chestDais`; see chestLoot.ts). */
  setDais(info: ChestDaisInfo): void {
    this.loot.setDais(info);
  }

  burstLoot(seed = 2026): void {
    this.loot.burst(seed);
    this.confetti.spawn(120, { position: { x: 0, y: 1.0, z: 0 } });
  }

  /** Seam ring + glow sheet emissive, 0..1.3 (peak 1.3 = 3.5, the art-bible chest seam). 0 hides the slab. */
  setSeamGlow(k: number): void {
    const v = Math.max(0, k);
    this.seamGlow.visible = v > 0.01;
    setToonGlow(this.mats.seam, PALETTE.emberGold, (3.5 / 1.3) * Math.min(v, 1.3));
  }

  /** God-ray intensities: main beam fan, seam-leak blades, mouth glow (all 0 hides the mesh). */
  setRayIntensity(beams: number, seam = 0, mouth = beams, time = 0): void {
    this.godRays.visible = beams > 0.003 || seam > 0.003 || mouth > 0.003;
    setGodRayIntensity(this.rayMat, beams, seam, mouth, time);
  }

  /**
   * Gold trim glow from within (wave 3 ink-beat crest): a neutral glow that follows the trims' own gold vertex colour,
   * so they pass the ink beat's selective-colour knee as gold (an amber tint needed so much red to pass the luminance
   * key that it burned to peach-cream). 0 = off (the default; reset() clears it).
   */
  setTrimGlow(k: number): void {
    setGemGlow(this.mats.gold, Math.max(0, k));
  }

  /** Finale point light intensity (0 outside the finale). */
  setLight(intensity: number): void {
    this.finaleLight.intensity = Math.max(0, intensity);
  }

  /**
   * Relic end-card glow, 0..1 (0 = the finale look): core and halo rise toward `RELIC_END_CARD` so the relic stays in
   * colour through the ink filter's selective colour without the burst light.
   */
  setRelicGlow(k: number): void {
    const t = Math.min(1, Math.max(0, k));
    setGemGlowTint(this.relicCoreMat, PALETTE.emberGold, RELIC_CORE_GLOW + (RELIC_END_CARD.core - RELIC_CORE_GLOW) * t);
    setToonGlow(this.relicHaloMat, PALETTE.emberGold, RELIC_HALO_GLOW + (RELIC_END_CARD.halo - RELIC_HALO_GLOW) * t);
    // the gold body glows with its own painting (rays and rings keep their value steps), so the whole emblem clears
    // the selective-colour threshold, not only the core
    setGemGlowTint(this.relicGoldMat, FINALE.amber, RELIC_END_CARD.gold * t);
  }

  /** Ruby inner glow (art bible: <= 1.6). */
  setRubyGlow(g: number): void {
    setGemGlow(this.mats.ruby, Math.min(1.6, Math.max(0, g)));
  }

  reset(): void {
    this.bodyGroup.scale.set(1, 1, 1);
    this.bodyGroup.rotation.set(0, 0, 0);
    this.bodyGroup.position.set(0, 0, 0);
    this.lidPivot.rotation.x = 0;
    this.setSeamGlow(0);
    this.setRayIntensity(0);
    this.setLight(0);
    this.setRubyGlow(1.1);
    this.setTrimGlow(0);
    this.godRays.rotation.y = 0;
    this.relic.visible = false;
    this.relic.position.y = 1.1;
    this.setRelicGlow(0);
    this.setRelicRays(0, 0);
    this.setEndCardMotes(0, 0);
    this.loot.reset();
  }

  updateLoot(dt: number, onBounce?: LootBounceCallback): void {
    this.loot.update(dt, onBounce);
  }
}
