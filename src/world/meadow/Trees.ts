import { Container3D } from '@pixi/3d';
import type { ToonMaterial } from '@pixi/3d/extras';
import { TREE_SITES } from './layout';
import { buildForest } from './trees/forest';

export interface MeadowTrees {
  canopyMat: ToonMaterial;
  /** Per-frame wind: reads the shared WIND state (src/world/meadow/wind.ts). */
  update(time: number, dt: number): void;
}

/**
 * Stylized Ghibli trees at every TREE_SITES site (src/world/meadow/layout.ts): Blender trunks + painted leaf-card
 * canopies, all canopies in one GPU-culled batch (see trees/forest.ts for archetypes, variation and draw structure).
 *
 * Built by the meadow composer (MeadowWorld.ts). Trees use their own seeded RNG, so meadow changes never re-roll them.
 */
export function buildTrees(meadowRoot: Container3D): MeadowTrees {
  const root = new Container3D({ label: 'trees', parent: meadowRoot });
  const forest = buildForest(root, TREE_SITES);
  return {
    canopyMat: forest.leafMat,
    update(time: number, dt: number) {
      forest.update(time, dt);
    },
  };
}
