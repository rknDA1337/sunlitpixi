import { BatchedMesh3D, type Container3D, type Geometry3D, Matrix4, RenderPassBit } from '@pixi/3d';
import { CylinderGeometry, IcosahedronGeometry } from '@pixi/3d';
import { makeRng } from '../../geometry/kit/index.ts';
import { getModelGeometry, hasModel } from '../../engine/ModelLibrary';
import type { ChestMaterials } from './chestMaterials';

/**
 * 80 coins + gems in ONE BatchedMesh3D (two materials: toon gold, glowing gems).
 * Pieces fountain out of the chest mouth over ~0.45 s, tumble on all axes (so coin faces flash toward the
 * camera instead of reading as dark edge-on discs), bounce on the dais tiers and settle flat.
 */

const MODEL = 'creatures/chest';
const COUNT = 80;
const GEM_EVERY = 4; // every 4th piece is a gem (20 gems, 60 coins)
const GRAVITY = 12.5;

/**
 * Dais shape the loot bounces on, relative to the chest root (= `DungeonHandles.chestDaisPos`).
 * Same shape as `DungeonHandles.chestDais` (agreed with architecture): tier tops innermost first,
 * `radius` = edge of the top face (m), `y` = top height relative to the chest root; `floorY` = room floor.
 */
export interface ChestDaisInfo {
  tiers: readonly { radius: number; y: number }[];
  floorY: number;
}

export type LootBounceCallback = (
  localX: number,
  localY: number,
  localZ: number,
  impactSpeed: number,
  isGem: boolean,
  settled: boolean,
) => void;

/** Fallback until DungeonHandles exposes the dais (wave-1 TreasureSanctum numbers). */
const DEFAULT_DAIS: ChestDaisInfo = { tiers: [{ radius: 2.5, y: 0 }, { radius: 3.6, y: -0.43 }], floorY: -0.88 };
/** A coin rests on a tier only when its centre is this far inside the tier edge. */
const EDGE_INSET = 0.08;

interface Piece {
  x: number;
  y: number;
  z: number;
  vx: number;
  vy: number;
  vz: number;
  rx: number;
  ry: number;
  rz: number;
  wx: number;
  wy: number;
  wz: number;
  s: number;
  delay: number;
  age: number;
  rest: boolean;
  gem: boolean;
}

export class ChestLoot {
  readonly batch: BatchedMesh3D;
  private readonly pieces: Piece[] = [];
  private readonly m = new Matrix4();
  private readonly rot = { x: 0, y: 0, z: 0 };
  private readonly scl = { x: 1, y: 1, z: 1 };
  private readonly pos = { x: 0, y: 0, z: 0 };
  private active = false;
  private dais: ChestDaisInfo = DEFAULT_DAIS;

  constructor(parent: Container3D, mats: ChestMaterials) {
    const has = hasModel(MODEL);
    const coin: Geometry3D = has
      ? getModelGeometry(MODEL, 'LootCoin')
      : new CylinderGeometry({ radiusTop: 0.15, radiusBottom: 0.15, height: 0.04, radialSegments: 16 });
    const gemNames = ['LootGemRuby', 'LootGemCyan', 'LootGemMagenta', 'LootGemTopaz'];
    const gems: Geometry3D[] = has
      ? gemNames.map((n) => getModelGeometry(MODEL, n))
      : [new IcosahedronGeometry({ radius: 0.13, detail: 0 })];

    this.batch = new BatchedMesh3D({ size: COUNT, parent, label: 'chest-loot' });
    for (let i = 0; i < COUNT; i++) {
      const gem = i % GEM_EVERY === 0;
      this.batch.setGeometryAt(i, gem ? gems[(i / GEM_EVERY) % gems.length] : coin);
      this.batch.setMaterialAt(i, gem ? mats.gem : mats.coin);
      this.batch.setMatrixAt(i, this.m.makeTranslation(0, 0.5, 0));
      this.batch.setPassesAt(i, RenderPassBit.OPAQUE);
      this.batch.setVisibleAt(i, false);
      this.pieces.push({ x: 0, y: 0, z: 0, vx: 0, vy: 0, vz: 0, rx: 0, ry: 0, rz: 0, wx: 0, wy: 0, wz: 0, s: 1, delay: 0, age: 0, rest: false, gem });
    }
  }

  setDais(info: ChestDaisInfo): void {
    if (info.tiers.length > 0) this.dais = info;
  }

  private floorAt(x: number, z: number): number {
    const r = Math.hypot(x, z);
    for (const t of this.dais.tiers) if (r < t.radius - EDGE_INSET) return t.y;
    return this.dais.floorY;
  }

  burst(seed = 2026): void {
    const rng = makeRng(seed);
    this.active = true;
    for (let i = 0; i < this.pieces.length; i++) {
      const p = this.pieces[i];
      const ang = rng() * Math.PI * 2;
      const spd = 1.0 + rng() * 2.6;
      p.x = rng.spread(0.55);
      p.y = 0.62;
      p.z = rng.spread(0.32);
      p.vx = Math.cos(ang) * spd + p.x * 0.8;
      p.vz = Math.sin(ang) * spd * 0.85 + 0.45; // a little toward the camera side (+Z)
      p.vy = 5.2 + rng() * 3.6;
      p.rx = rng() * Math.PI * 2;
      p.ry = rng() * Math.PI * 2;
      p.rz = rng() * Math.PI * 2;
      p.wx = rng.spread(9);
      p.wy = rng.spread(6);
      p.wz = rng.spread(9);
      p.s = p.gem ? 0.72 + rng() * 0.35 : 0.66 + rng() * 0.26;
      p.delay = rng() * 0.42;
      p.age = 0;
      p.rest = false;
      this.batch.setVisibleAt(i, false);
    }
  }

  reset(): void {
    this.active = false;
    for (let i = 0; i < this.pieces.length; i++) this.batch.setVisibleAt(i, false);
  }

  update(dt: number, onBounce?: LootBounceCallback): void {
    if (!this.active) return;
    for (let i = 0; i < this.pieces.length; i++) {
      const p = this.pieces[i];
      p.age += dt;
      const t = p.age - p.delay;
      if (t < 0) continue;
      if (!this.batch.getVisibleAt(i)) this.batch.setVisibleAt(i, true);
      if (!p.rest) {
        p.vy -= GRAVITY * dt;
        p.x += p.vx * dt;
        p.y += p.vy * dt;
        p.z += p.vz * dt;
        p.rx += p.wx * dt;
        p.ry += p.wy * dt;
        p.rz += p.wz * dt;
        const fy = this.floorAt(p.x, p.z) + (p.gem ? 0.09 : 0.025) * p.s;
        if (p.y < fy && p.vy < 0) {
          const impactSpeed = -p.vy;
          p.y = fy;
          p.vy = Math.abs(p.vy) * 0.42;
          p.vx *= 0.62;
          p.vz *= 0.62;
          p.wx *= 0.45;
          p.wz *= 0.45;
          p.wy *= 0.7;
          const settled = p.vy < 0.9;
          if (settled) {
            p.rest = true;
            p.vy = 0;
          }
          onBounce?.(p.x, fy, p.z, impactSpeed, p.gem, settled);
        }
      } else {
        // settle: coins lie flat (snap tilt to the nearest face), gems sit on their pavilion side
        const k = 1 - Math.exp(-14 * dt);
        p.rx += (Math.round(p.rx / Math.PI) * Math.PI - p.rx) * k;
        p.rz += (Math.round(p.rz / Math.PI) * Math.PI - p.rz) * k;
        p.x += p.vx * dt;
        p.z += p.vz * dt;
        p.vx *= 1 - k;
        p.vz *= 1 - k;
        p.ry += p.wy * dt;
        p.wy *= 1 - k;
      }
      // pop-in from the mouth
      const pop = Math.min(1, t / 0.1);
      const s = p.s * (0.4 + 0.6 * pop);
      this.rot.x = p.rx;
      this.rot.y = p.ry;
      this.rot.z = p.rz;
      this.scl.x = this.scl.y = this.scl.z = s;
      this.pos.x = p.x;
      this.pos.y = p.y;
      this.pos.z = p.z;
      this.m.makeRotationFromEuler(this.rot).scale(this.scl).setPosition(this.pos);
      this.batch.setMatrixAt(i, this.m);
    }
  }
}
