import { ColorCubeTexture } from '@pixi/3d';
import type { View3D } from '@pixi/3d';
import { Assets } from 'pixi.js';
import type { CubeTexture, Renderer } from 'pixi.js';
import envA from '../../assets/pbr/env/slice_env_a.hdr?url';
import envB from '../../assets/pbr/env/slice_env_b.hdr?url';
import envC from '../../assets/pbr/env/slice_env_c.hdr?url';
import envSummerA from '../../assets/pbr/env/slice_env_summer_a.hdr?url';
import envSummerB from '../../assets/pbr/env/slice_env_summer_b.hdr?url';
import envSummerC from '../../assets/pbr/env/slice_env_summer_c.hdr?url';
import envDungeon from '../../assets/pbr/env/slice_env_dungeon.hdr?url';
import { SLICE } from './sliceFlag';
import { loadSliceTextures } from './texLoad';

/**
 * Wave 7 slice environment (owner: pbr-7). The meadow takes a golden-hour HDR cube (Poly Haven belfast_sunset, CC0;
 * tools/pbr/hdrPrep.mjs rolls its sun to the slice azimuth, clamps the sun to 8 x the sky mean, normalises the sky mean
 * to 1 and replaces the photo's dusk ground with our sunlit meadow bounce). The dungeon takes a flat cube near today's
 * dungeon hemisphere. Cube <-> cube switches at the portal crossing recompile nothing.
 * Only PBR surfaces (Material3D) read the environment: ToonMaterial ignores it. The slice PBR bits scale the IBL.
 * Seasons (light-8, wave 8): autumn keeps the golden-hour cube above; summer takes a clear daylight cube (Poly Haven
 * kloofendal_43d_clear_puresky, CC0; the same hdrPrep steps with a green meadow bounce --ground 0.3,0.46,0.17;
 * docs/pbr/assets.md). The photo keeps its 43 deg sun height (hdrPrep rolls the azimuth only).
 * Dungeon (light-8, wave 8; Neon rounds 1-2): a procedural HDR (tools/pbr/dngEnv.mjs, 256 x 128 equirect -> 128 faces):
 * indigo vault #1E265E x 0.55, floor bounce #2C326C x 0.35, a warm brazier belt #FF9A3C x 1.4 on the equator (six
 * soft fire lobes) and the oculus #FFE09E x 1.8 cos^16 overhead, so dungeon metals (pbrMetal.ts) reflect warm content.
 * `sliceDngLight=0` keeps the flat 0x182048 cube.
 */
const URLS = (SLICE.season === 'summer'
  ? { a: envSummerA, b: envSummerB, c: envSummerC }
  : { a: envA, b: envB, c: envC }) as Record<'a' | 'b' | 'c', string>;

let meadowEnv: CubeTexture | null = null;
let dungeonEnv: CubeTexture | null = null;
let current: 'meadow' | 'dungeon' | null = null;

let sliceEnvAssetsPromise: Promise<void> | null = null;
let meadowEnvPromise: Promise<void> | null = null;
let dungeonEnvPromise: Promise<void> | null = null;

function startDungeonEnvLoad(): Promise<void> {
  if (!SLICE.on || !SLICE.ibl) return Promise.resolve();
  dungeonEnvPromise ??= (async () => {
    if (SLICE.dngLight) {
      dungeonEnv = await Assets.load<CubeTexture>({ src: envDungeon, data: { faceSize: 128 } });
    } else {
      dungeonEnv = ColorCubeTexture.from(0x182048, 255, 'slice-dungeon-env');
    }
  })();
  return dungeonEnvPromise;
}

/** Preloads only the meadow HDR environment cube so Stage 1 avoids fetching dungeon HDR early. */
export function preloadMeadowEnvOnly(): Promise<void> {
  if (!SLICE.on || !SLICE.ibl) return Promise.resolve();
  meadowEnvPromise ??= Assets.load<CubeTexture>({ src: URLS[SLICE.sun], data: { faceSize: 256 } }).then((loaded) => {
    meadowEnv = loaded;
  });
  return meadowEnvPromise;
}

/** Preloads slice textures + meadow HDR environment cube in parallel. */
export function preloadSliceEnvAssets(): Promise<void> {
  if (!SLICE.on) return Promise.resolve();
  sliceEnvAssetsPromise ??= Promise.all([loadSliceTextures(), preloadMeadowEnvOnly()]).then(() => undefined);
  return sliceEnvAssetsPromise;
}

/** Awaits the background dungeon HDR cube before Tier-2 dungeon captures/transitions. */
export async function awaitDungeonSliceEnv(): Promise<void> {
  await startDungeonEnvLoad();
}

/** Called once from DemoEngine.create or main bootstrap (before the first frame) when the slice is on. */
export async function loadSliceEnv(view: View3D): Promise<void> {
  if (!SLICE.on) return;
  await preloadMeadowEnvOnly();
  if (SLICE.ibl && meadowEnv) {
    view.environment = meadowEnv;
    current = 'meadow';
  }
}

/** Called from applyZoneAtmosphere: the meadow cube on the meadow side of the crossing, the dungeon cube past it. */
export function applySliceEnv(view: View3D, zoneBlend: number): void {
  if (!meadowEnv || !dungeonEnv) return;
  const want = zoneBlend < 0.5 ? 'meadow' : 'dungeon';
  if (want === current) return;
  view.environment = want === 'meadow' ? meadowEnv : dungeonEnv;
  current = want;
}

/** Pre-bakes and caches dungeonEnv's 30-pass 1024-sample GGX IBL cubemap at boot so portal crossing doesn't stall. */
export function prewarmDungeonEnv(renderer: Renderer): void {
  if (!dungeonEnv) return;
  const view3dPipe = (renderer as unknown as {
    renderPipes?: { view3d?: { _prefilteredEnvironment?(env: CubeTexture): unknown } };
  }).renderPipes?.view3d;
  view3dPipe?._prefilteredEnvironment?.(dungeonEnv);
}
