import type { Geometry3D, Material3D, ShaderBit } from '@pixi/3d';
import { PALETTE, lin } from '../palette';
import { ENTRY_RIM } from '../magic';
import { registerLookTicker } from '../lookClock';
import { archGlowBit } from '../../shaders/portalRimBit';
import { PORTAL_ARCH, portalArchShape } from '../../world/meadow/landmarks/portalArchSpec';
import { SLICE } from './sliceFlag';
import { SLICE_SUN_DIR } from './sliceLook';
import { sliceTex } from './texLoad';
import { makePbrTriplanar } from './triplanar';
import { vcLumaPct } from './vcRef';
import { bindWetStone, reflWetBits, reflWetPostBits } from '../refl/reflWetStone';

/**
 * Slice material swaps (owner: pbr-7, wave 7 M2). The foreign files call these behind `if (SLICE.on)` only; the
 * labels stay (arch-stone, trees-bark, meadow-flagstones), so captures, stats and the probe bake still find them.
 * Vertex-colour rule (docs/pbr/README.md): the GLB COLOR_0 (albedo x baked AO) and the authored path colours scale the
 * texture by colour / ref ('value' mode), ref = the mesh's 90th-percentile COLOR_0 luminance (vcRef.ts).
 */

const MOSS = 0x7a8c3c;

/**
 * Portal arch stone: weathered stone triplanar + POM (gate 6.2: POM + self-shadow on an arch block), moss on the up faces,
 * the block hue and baked AO from COLOR_0, then archGlowBit (portal bounce, after the PBR soft cap as it runs after
 * celToonBit on the toon stone). Same agFrame / agShape / agColor / agPool data and look-clock ticker as
 * portalArch.makeArchGlowStone. Not in `collect` (a Material3D, not a ToonMaterial) and not in the runtime rim switch
 * list (dev tool; the shipped pick 'C' is written here).
 */
export function makeSliceArchStone(
  stoneGeo: Geometry3D,
  anchor: { x: number; y: number; z: number },
  // (pbr-7b: F4 threshold curbs share the arch stone material: label 'curb-stone', preserving glow pool)
  opts: { label?: string; pool?: readonly [number, number] } = {},
): Material3D {
  const m = makePbrTriplanar({
    label: opts.label ?? 'arch-stone',
    // M3: warm weathered carved stone via AmbientCG Rock043L (low-frequency weathering, toon beige from COLOR_0)
    texA: sliceTex('stoneA'),
    texB: sliceTex('stoneB'),
    scale: 0.7,
    sharpness: 6,
    aoStrength: 1.0,
    grade: { sat: 0.45, value: 1.0, contrast: 0.8 },
    moss: { amount: 0.75, color: MOSS, upStart: 0.45, upEnd: 0.85, heightBias: 1.2, noiseScale: 1.7 },
    detail: { freq: 4.7, strength: 0.25, fadeNear: 3, fadeFar: 9 },
    vc: { mode: 'tone', ref: vcLumaPct(stoneGeo, 0.9, 0.55), detail: 0.75, hueK: 0.1 },
    wear: { weather: 0.2, weatherFreq: 0.7, edge: 0.25, edgeCurv: [10, 40], crevMoss: 0.85, groove: 0.45 },
    pom: { depth: 0.02, fadeNear: 8, fadeFar: 14, sun: SLICE_SUN_DIR },
    vertexColors: true,
    family: 'stone',
    outline: true,
    postBits: [archGlowBit],
  });
  const pick = ENTRY_RIM.pick === 'today' ? lin(PALETTE.crystalCyan, 1.5) : lin(PALETTE.emberGold, 1.5);
  m.data.agFrame = [anchor.x, anchor.y, anchor.z + PORTAL_ARCH.quadZ, 0];
  m.data.agShape = portalArchShape();
  m.data.agColor = pick;
  m.data.agPool = [opts.pool?.[0] ?? 0, opts.pool?.[1] ?? 1, 0, 0];
  registerLookTicker((time) => {
    const f = m.data.agFrame as Float32Array;
    f[3] = time;
    m.update();
  });
  return m;
}

/** Tree bark (every trunk shares it): willow bark triplanar, deep vertical furrows, moss on the up-facing side. */
export const SLICE_BARK_REF = 0.165; // oak / hero oak COLOR_0 p90 (probe 2026-12-05; lime 0.19, birch 0.63)
export function makeSliceBark(): Material3D {
  return makePbrTriplanar({
    label: 'trees-bark',
    texA: sliceTex('barkA'),
    texB: sliceTex('barkB'),
    // M3 (lead): bigger furrows, deeper crevice AO, the toon trunk hue (COLOR_0: oak brown, birch pale) via 'tone'
    scale: 0.55,
    sharpness: 3,
    normalStrength: 1.6,
    aoStrength: 1.0,
    grade: { sat: 0.3, value: 1.0 },
    moss: { amount: 0.6, color: MOSS, upStart: 0.0, upEnd: 0.6, heightBias: 1.5, noiseScale: 1.6 },
    detail: { freq: 3.3, strength: 0.35, fadeNear: 2, fadeFar: 6 },
    vc: { mode: 'tone', ref: SLICE_BARK_REF, detail: 0.9, hueK: 0.1, sat: 0.7 },
    wear: { weather: 0.12, weatherFreq: 0.9, groove: 0.55 },
    vertexColors: true,
    family: 'bark',
    outline: true,
  });
}

/**
 * Path flagstones: Rock001 triplanar + POM, the authored per-slab value / hue from COLOR_0 ('value'), the far
 * retone (pathFadeBit, COLOR_1) BEFORE the triplanar bit so the bit reads the faded colour. No outline (as shipped).
 */
export function makeSliceFlagstones(geometry: Geometry3D, pathFadeBit: ShaderBit): Material3D {
  const m = makePbrTriplanar({
    label: 'meadow-flagstones',
    texA: sliceTex('flagA'),
    texB: sliceTex('flagB'),
    scale: 0.8,
    sharpness: 5,
    aoStrength: 0.9,
    // (pbr-8 w8 r2, lead 02:2x / Neon j2: sun-warmed limestone ~#928B7E (b/r ~0.86) in sun, warm grey in BOTH ff and
    // F1, not lilac, not yellow. [1.02, 1, 0.95] ran yellow (ff lit b/r 0.69); a grade tint alone cannot fix both views
    // (F1's near stones sit in tree shade, lit by the blue sky fill). Cooler albedo for the sun side + a warm ambient for
    // the shade side (summer only; autumn keeps the b15 ambient): ff lit b/r 0.80 (#9F9B7E), close 0.79, F1 0.98; the
    // lilac index (r + b) / 2 - g stays negative in every view; autumn ff 0.61. A/B shots/pbr/w8g/tint5-sheet.png)
    grade: { sat: 0.5, value: 1.05, tint: [0.96, 0.99, 1.1] },
    light: SLICE.season === 'summer' ? { tint: [1.41, 0.95, 0.63] } : undefined,
    // (b5, Neon w8 j1: moss only in the bevels and pits, the crowns read warm grey-buff ~#9A9486)
    moss: { amount: 0.28, color: MOSS, upStart: 0.72, upEnd: 0.95, heightBias: 2.1, noiseScale: 2.0 },
    // (pbr-8 w8) sat 0.15: the green on the crowns was the toon moss paint in COLOR_0 (pathStones rings at 0.55 / 0.93 R,
    // decomposition shots/pbr/w8g/decomp-sheet.png), not the moss term: flat tops keep 15 % of the vertex chroma, the
    // bevels keep the authored moss (triplanar 'value' crown chroma)
    vc: { mode: 'value', ref: vcLumaPct(geometry, 0.9, 0.4), albedoK: 0.9, sat: 0.15 },
    pom: { depth: 0.02, fadeNear: 7, fadeFar: 12, sun: SLICE_SUN_DIR },
    vertexColors: true,
    family: 'stone',
    outline: false,
    preBits: [pathFadeBit],
    // refl-10 step 5D (`refl10Wet=1` only; Neon r7): wet waterline band on the 3 ford stones + the sunken ford slabs
    extraBits: reflWetBits('ford'),
    postBits: reflWetPostBits('ford'),
  });
  bindWetStone(m, 'ford');
  return m;
}
