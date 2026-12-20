import { lin } from '../palette';

/**
 * refl-10 (owner: refl-10, wave 10): the off-screen hero lights for the reflection miss fallback (Neon r1). A ray that
 * leaves the screen (mostly through the top, where the braziers and the oculus scroll off) still shows them as soft
 * roughness-widened lobes, so the mirrored flames never pop out at the frame edge.
 * World modules load lazily (dynamic import): a static import from look/refl into world/** would change the module
 * evaluation order of an import cycle (world -> look/pbr -> look/refl).
 */
export const REFL_LIGHT_MAX = 16;

export interface ReflLights {
  /** per light: world x, y, z, source radius m */
  pos: Float32Array;
  /** per light: linear rgb radiance, 0 */
  col: Float32Array;
  n: number;
}

/**
 * refl-10 5C: the live hero-light positions for the swinging lanterns (reflSwing.ts). Refl10Effect points `pos` at its
 * uLp uniform and keeps `base`; `setReflLightOffset` moves one light and marks the uniforms dirty (uploaded once a frame).
 */
export const REFL_LIGHT_LIVE = { pos: null as Float32Array | null, base: null as Float32Array | null, dirty: false };
export function setReflLightOffset(i: number, dx: number, dy: number, dz: number): void {
  const { pos, base } = REFL_LIGHT_LIVE;
  if (!pos || !base || i < 0 || i >= REFL_LIGHT_MAX) return;
  pos[i * 4] = base[i * 4] + dx;
  pos[i * 4 + 1] = base[i * 4 + 1] + dy;
  pos[i * 4 + 2] = base[i * 4 + 2] + dz;
  REFL_LIGHT_LIVE.dirty = true;
}

export async function loadReflLights(): Promise<ReflLights> {
  const [bays, hall, world, metal] = await Promise.all([
    import('../../world/dungeon/nave/naveBays'),
    import('../../world/dungeon/nave/NaveHall'),
    import('../../world/DungeonWorld'),
    import('../pbr/pbrMetal'),
  ]);
  const o = world.DUNGEON_ORIGIN;
  const c = hall.NAVE_CENTER;
  const list: { p: [number, number, number]; r: number; c: number; l: number }[] = [];
  // the 8 nave braziers (naveBays.ts brazierLightPositions: nave-local; NaveHall adds NAVE_CENTER), the flame body
  for (const b of bays.brazierLightPositions()) list.push({ p: [o.x + c.x + b.x, o.y + c.y + b.y - 0.2, o.z + c.z + b.z], r: 0.32, c: 0xff9a3c, l: 2.1 });
  // the 2 hanging nave lanterns (NaveHall.ts HANG, dungeon-local x 16, z -19.5 / -32.5, hook 4.6 - 0.45 * 2.2)
  for (const z of [-19.5, -32.5]) list.push({ p: [o.x + 16, o.y + 3.61, o.z + z], r: 0.3, c: 0xffb24a, l: 1.6 });
  // the sanctum oculus (pbrMetal.ts PBR_METAL.ocPos, world)
  const oc = metal.PBR_METAL.ocPos;
  list.push({ p: [oc[0], oc[1], oc[2]], r: 1.4, c: 0xffd078, l: 1.25 });
  // (Neon r2) the 3 hanging vestibule lanterns (VestibuleHall.ts HANGING hooks, glass 0.45 m below; dungeon-local,
  // floor y 0) and the amethyst grotto glow (its GROTTO_LIGHT spot, coloured as the crystal reads)
  for (const [x, y, z] of [[-1.0, 3.95, -3.0], [1.15, 3.65, -5.8], [-0.85, 4.15, -8.6]]) list.push({ p: [o.x + x, o.y + y - 0.45, o.z + z], r: 0.28, c: 0xffb24a, l: 1.5 });
  list.push({ p: [o.x, o.y + 1.9, o.z - 12.1], r: 0.9, c: 0xc39bff, l: 1.0 });
  const n = Math.min(list.length, REFL_LIGHT_MAX);
  const pos = new Float32Array(REFL_LIGHT_MAX * 4);
  const col = new Float32Array(REFL_LIGHT_MAX * 4);
  for (let i = 0; i < n; i++) {
    const e = list[i];
    pos.set([...e.p, e.r], i * 4);
    const k = lin(e.c);
    col.set([k[0] * e.l, k[1] * e.l, k[2] * e.l, 0], i * 4);
  }
  return { pos, col, n };
}
