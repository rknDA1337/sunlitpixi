import type { ShaderBit } from '@pixi/3d';
import { inkMaskBit, registerInkMaskMaterial, type InkMaskTarget } from './inkMask';

/**
 * Ink edges (owner: look-dev, wave 4 M1): inner pen lines that the ink filter cannot find. The filter inks
 * silhouettes from DEPTH steps (4 % of the distance); an inner edge of a model (a timber frame on a stone wall, a
 * band on a tower) is a step of 1 m or less, which at 58 m is under 2 %, so it never inks. The model marks those
 * edges itself:
 *
 * DATA (the model, e.g. architecture's windmill.py): COLOR_0 ALPHA = edge distance per face corner.
 *   - A triangle that borders a marked edge: the two corners ON the edge get alpha 0, the opposite corner gets 1.
 *   - Every other corner: alpha 1 (the default; an RGB-only COLOR_0 reads as 1 everywhere, so no lines).
 *   - Mark BOTH triangles that share an edge: each draws half the line (a silhouette edge with one side gets half).
 *   - The corners must not be shared with unmarked triangles (split the vertices along marked edges; a flat-shaded
 *     or split-normal export already does).
 *   Opaque materials ignore the alpha (alphaOpaqueBit sets alpha 1), so the channel is free. Not for alphaMode
 *   'blend' or 'mask' materials.
 *
 * MATERIAL (vertexColors: true is required: the bit reads the vertex colour stage's vColor):
 *   const m = makeToon('stone', { vertexColors: true, postBits: INK_EDGE_BITS, ... });
 *   setupInkEdge(m); // once; registers the ink mask and sets the line width
 *
 * LOOK: the line is pure black (linear 0), one solid pixel per marked side (about 2 px across a shared edge, 1 px on
 * a one-sided edge), constant in pixels, and only in the ink picture (presets with ink, the ink side of the Ink <-> Colour wipe,
 * via inkMaskAt). It fades out with view distance (default full to 35 m, gone at 50 m): far away the marked faces are
 * only a few pixels high, so the line breaks into short dashes; the silhouette ink stays.
 * The colour picture is unchanged unless `colour` > 0 (a faint line, 0..1).
 */
export const inkEdgeBit: ShaderBit = {
  name: 'sunlitInkEdge',
  bindings: {
    material: {
      inkEdge: 'vec4<f32>', // (half width px, colour-picture strength 0..1, fade start m, fade end m; end <= start = no fade)
    },
  },
  gpu: {
    fragment: {
      // material slot: uniform control flow, so fwidth is legal here
      material: /* wgsl */ `
  let ieV = clamp(input.vColor.a, 0.0, 1.0);
  let iePx = ieV / max(fwidth(ieV), 0.00001);
  let ieHalf = material.inkEdge.x;
  // hard ramp: the ink filter keeps only near-black pixels as ink (its spotted blacks, luma < ~0.05), so a pixel
  // centre inside the half width must be fully black; pixel centres sit 0.5, 1.5, ... px from an axis-aligned edge
  let ieLine = 1.0 - smoothstep(ieHalf - 0.15, ieHalf + 0.25, iePx);
  // view-distance fade: a far marked face is only a few pixels high and its line breaks into dashes
  let ieDist = length(camera.uCameraPosition.xyz - input.vPosition);
  let ieFade = select(1.0, 1.0 - smoothstep(material.inkEdge.z, material.inkEdge.w, ieDist), material.inkEdge.w > material.inkEdge.z);
  let ieInk = ieLine * max(inkMaskAt(input.vPosition), material.inkEdge.y) * ieFade;
`,
      end: /* wgsl */ `
  finalColor = mix(finalColor, vec3<f32>(0.0), ieInk);
`,
    },
  },
};

/** Default view-distance fade of the edge lines, m (tuned on the windmill: clean at 21 m, dashes from ~45 m). */
export const INK_EDGE_FADE = { start: 35, end: 50 };

/** Add to `postBits` of an opaque, vertex-coloured toon material (inkMaskBit first: the edge reads inkMaskAt). */
export const INK_EDGE_BITS: ShaderBit[] = [inkMaskBit, inkEdgeBit];

export interface InkEdgeOptions {
  /**
   * 2 x the solid width on each marked side (default 1.5: one solid pixel per side). Only whole pixels count (the
   * filter needs solid black): one owner side, 1 px -> 2; 2 px -> 4. Meadow only: the dungeon ink picture does not keep
   * black pixels as ink (the filter's spotted-black rule is meadow only).
   */
  widthPx?: number;
  /** line strength in the colour picture, 0..1 (default 0: ink picture only) */
  colour?: number;
  /** view distance (m) where the line starts to fade (default 35) and where it is gone (default 50) */
  fadeStart?: number;
  fadeEnd?: number;
}

/** Sets the edge uniforms and registers the material with the ink mask. Returns an unregister function. */
export function setupInkEdge(material: InkMaskTarget, opts: InkEdgeOptions = {}): () => void {
  material.data.inkEdge = [(opts.widthPx ?? 1.5) * 0.5, opts.colour ?? 0, opts.fadeStart ?? INK_EDGE_FADE.start, opts.fadeEnd ?? INK_EDGE_FADE.end];
  return registerInkMaskMaterial(material);
}
