import type { ShaderBit } from '@pixi/3d';

/**
 * Ink-picture crowns (owner: look-dev). In the ink picture (preset 3,
 * the ink side of a wipe) the forest's leaf cards turn to paper, and the ink filter drew a depth contour around every
 * card: a dense scribble instead of a crown. The filter cannot tell a card-over-card step from a carving by depth
 * alone, so the leaf material marks its pixels:
 *
 * TAG (this bit, a post bit of the forest leaf material, added by makeToon): where the material is in the ink picture
 * (inkMaskAt), its final colour turns to a key colour of the SAME linear luminance: red exactly 0, blue half the green
 * peak capped at 0.9 (under the toon soft cap and the bloom knee, which eases in from 1.0). The filter's gates are tight
 * (red / green < 0.004..0.012, blue / green within 0.03..0.06 of 0.5): a scan of every colour in src, unlit and under
 * each zone light, finds no other keyed colour; wave-6 magicJade (#28E0A8: red / green 0.023) stays out. A pure-green
 * key was tried and dropped: toon-shaded natural greens reach red / green < 0.05 with blue near 0.
 * In the ink picture the filter shows only paper, ink lines and hatching, and it gives key pixels the display luminance
 * of paper for the hatching, so nothing changes on screen but the filter's key. GI is off in preset 3 (PRESET_SCALE).
 *
 * FILTER (src/shaders/inkFilterEffect.ts, ink picture only): on keyed pixels a silhouette inks only when its depth step
 * is at least `stepLo`..`stepHi` metres (the crown against the sky or the ground, a front clump over a back clump), and
 * the crease lines drop (x `crease`). The hatching stays, so the shade between the masses still reads. In the colour
 * picture shown inside the ink side (wipe bristles and drops, selective keys) the filter turns keyed pixels back to
 * paper, as before. Colour presets never see the tag (inkMaskAt = 0), and their lines never read the key.
 *
 * Dev: `__sunlitLook.inkFoliage({ on, tag, stepLo, stepHi, keyLo, keyHi, crease, debug })`; returns the current values.
 */
/**
 * on    the filter rule (keyed pixels: big steps only, no creases); tag  the leaf-card key colour in the ink picture.
 * stepLo / stepHi  metres of depth step from which a keyed silhouette starts / is full; keyLo / keyHi  red / green of
 * the scene colour from which a pixel stops being a key pixel (the key also needs blue / green within 0.03..0.06 of 0.5);
 * crease  crease
 * lines kept on keyed pixels (0..1); debug  paints the key red.
 */
export const INK_FOLIAGE = { on: true, tag: true, stepLo: 0.6, stepHi: 1.6, keyLo: 0.004, keyHi: 0.012, crease: 0, debug: false };

/** Unique bit name (shaders are cached by name). Needs inkMaskBit in the same material (it calls inkMaskAt). */
export const inkFoliageTagBit: ShaderBit = {
  name: 'sunlitInkFoliageTag',
  bindings: {
    material: {
      inkFol: 'vec4<f32>', // (tag on 0 | 1, unused, unused, unused)
    },
  },
  gpu: {
    fragment: {
      end: /* wgsl */ `
  if (material.inkFol.x > 0.5 && (material.inkMask.x > 0.0 || material.inkMask.y < 1.19)) {
    let ifK = inkMaskAt(input.vPosition.xyz);
    let ifL = dot(finalColor, vec3<f32>(0.2126, 0.7152, 0.0722));
    // key colour (0, 1, 0.5) / its luma 0.7513: the same linear luminance, red 0; the peak (green) stays <= 0.9
    finalColor = mix(finalColor, vec3<f32>(0.0, 1.331, 0.6655) * min(ifL, 0.676), ifK);
  }
`,
    },
  },
};

export interface InkFoliageTarget {
  data: { [key: string]: unknown };
  update(): void;
}

const tagged = new Set<InkFoliageTarget>();

function writeTag(m: InkFoliageTarget): void {
  m.data.inkFol = [INK_FOLIAGE.tag ? 1 : 0, 0, 0, 0];
  m.update();
}

/** Called by makeToon for the forest leaf material (one call per material). */
export function registerInkFoliageTag(m: InkFoliageTarget): void {
  tagged.add(m);
  writeTag(m);
}

const g = globalThis as unknown as { __sunlitLook?: Record<string, unknown> };
g.__sunlitLook = {
  ...(g.__sunlitLook ?? {}),
  inkFoliage: (o: Partial<typeof INK_FOLIAGE> = {}) => {
    Object.assign(INK_FOLIAGE, o);
    for (const m of tagged) writeTag(m);
    return { ...INK_FOLIAGE };
  },
};
