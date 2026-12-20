import type { ShaderBit } from '@pixi/3d';

/**
 * Ink-picture line key (owner: look-dev, interior-mapped magic surfaces). The magic
 * surfaces (the 5A abyss, the 7A apse, the 2A cartouches, ...) are flat, opaque geometry that SHOWS depth: the ink
 * filter draws its lines from real depth steps, so in the ink picture (preset 3, the ink side of a wipe) their virtual
 * rings and lattices would print as a blank disc. With this key a material tells the filter "ink here" / "paper here".
 *
 * KEY (scene HDR, linear, written by the material where it is in the ink picture, inkMaskAt > 0): red and green
 * exactly 0, blue carries the ink coverage. Use `inkLineKey(cov)` from `inkLineKeyBit` (cov 0 = paper, 1 = ink; give
 * it AA coverage, for example `mgAA(d, fwidth(d))`, NOT a mix with another colour: any red or green in the pixel drops
 * the key). Write it over the WHOLE magic surface in the ink picture (paper where there is no line), so the filter
 * also skips the hatching and the spotted blacks there.
 *
 * Why blue only: a scan of every colour in src, under each zone light and every pair of lights at 5 mixing ratios,
 * finds no other pixel with red / blue and green / blue under 0.012. A blue / green ratio key (for example 2.0) is hit
 * by the stream teal and the nave teal under mixed light. The crown key (red 0, blue / green 0.5, src/look/inkFoliage.ts)
 * never passes this one (its green is high).
 *
 * FILTER (src/shaders/inkFilterEffect.ts): key = (1 - smoothstep(gateLo, gateHi, max(r, g) / b)) * smoothstep(floorLo,
 * floorHi, b); coverage = clamp((b - paper) / (full - paper)). In the ink picture: ink amount = max(depth lines,
 * key * coverage), and no hatching or spotted blacks on key pixels. The colour picture inside the ink side (wipe
 * bristles and drops, selective keys) shows the same paper / ink there. Colour presets never see the key (materials
 * write it only where inkMaskAt > 0) and the colour lines never read it.
 *
 * Limits: light ADDED over the pixel after the material puts red / green into it and drops the key there; that pixel
 * draws as a plain ink-picture pixel. Sources: transparent additive meshes in front (a lantern's glow disc, motes, light
 * beams and beam pools, mist) and fog (from ~35 m in the dungeon). Bloom does NOT drop it: KeyedBloomEffect
 * (src/look/keyedBloom.ts) adds no glow on key pixels. GI keeps it: it only multiplies (and preset 3 has no GI). Key luma
 * stays <= 0.065 (no bloom of its own, no selective key). The written blue tops at `ink` (0.9), so the coverage is full
 * from `full` (0.85) on (AO in a meadow wipe, a little fog).
 *
 * Dev: `__sunlitLook.inkLineKey({ on, debug, ... })` returns the current values; debug paints key pixels yellow (dim =
 * paper, bright = ink).
 */
export const INK_LINE_KEY = {
  on: true,
  /** max(red, green) / blue from which a pixel stops being a key pixel (lo .. hi). */
  gateLo: 0.004,
  gateHi: 0.012,
  /** blue written for paper (cov 0) and for full ink (cov 1); the filter reads full coverage from `full` on. */
  paper: 0.35,
  ink: 0.9,
  full: 0.85,
  /** blue below which a pixel is no key pixel (lo .. hi): far fog, near-black navy. */
  floorLo: 0.08,
  floorHi: 0.15,
  debug: false,
};

/** WGSL helper for materials: the key colour for ink coverage 0..1. Header only (no material fields). */
export const INK_LINE_KEY_WGSL = /* wgsl */ `
// Ink-picture line key (src/look/inkLineKey.ts): cov 0 = paper, 1 = ink. Write it only where inkMaskAt() > 0.
fn inkLineKey(cov: f32) -> vec3<f32> {
  return vec3<f32>(0.0, 0.0, mix(${INK_LINE_KEY.paper.toFixed(3)}, ${INK_LINE_KEY.ink.toFixed(3)}, clamp(cov, 0.0, 1.0)));
}
`;

/** Header-only bit: list it in a material's extraBits or in a bit's `requires`. Unique name (shaders cache by name). */
export const inkLineKeyBit: ShaderBit = {
  name: 'sunlitInkLineKey',
  gpu: { header: INK_LINE_KEY_WGSL },
};

const g = globalThis as unknown as { __sunlitLook?: Record<string, unknown> };
g.__sunlitLook = {
  ...(g.__sunlitLook ?? {}),
  inkLineKey: (o: Partial<typeof INK_LINE_KEY> = {}) => {
    Object.assign(INK_LINE_KEY, o);
    return { ...INK_LINE_KEY };
  },
};
