import { MeshBuilder, arch, bevelBox, extrudePolygon, jitterPartColors, type Vec2 } from '../../../geometry/kit/index.ts';
import { PALETTE } from '../../../look/palette';
import { NAVE_STONE, paintBlock, pointedTopAt } from '../nave/naveKit';

/**
 * Sanctum side-wall relief (owner: architecture, wave 5): breaks up flat side brick walls with calm shallow orders.
 * ink lines, so it stays big and shallow):
 *  - flat pilasters (floor to the impost) behind the engaged columns and one in the middle of the long bay; the corner
 *    piers close the ends;
 *  - a moulded string course at 4.4 m (the height of the niche columns' gilded collar) with a thin gold inlay line;
 *  - one pointed blind arch per bay springing from the string course, with a dark tympanum panel inside, so each bay
 *    reads as a shallow recess.
 * The niche, the sigil and the back wall are untouched. Sanctum-local metres; the side wall faces are x = +-half.
 */

export interface SanctumReliefSpec {
  /** Room half size (the side wall faces are at x = +-half; the corner piers' faces at z = +-(half - 0.55)). */
  half: number;
  /** Support centres along z on each side wall (columns and pilasters), from the back (-z) to the front. */
  supports: readonly number[];
}

/** Impost (string course) height and the arcade's proportions. */
export const SANCTUM_RELIEF = {
  impost: 4.4,
  /** Pilaster width (along the wall) and projection. */
  pilaster: { w: 0.86, d: 0.1 },
  /** String course: band height, projection; the gold inlay line height. */
  course: { h: 0.18, d: 0.13, inlay: 0.035 },
  /** Arch ring thickness and projection; pointedness. */
  ring: { th: 0.26, d: 0.14, pointed: 0.6 },
} as const;

export interface SanctumRelief {
  /** Stone (the sanctum stone material). */
  stone: MeshBuilder;
  /** Gold inlay (the sanctum gold material). */
  gold: MeshBuilder;
}

/** Pointed-arch outline (intrados) from springline to springline, as a closed polygon with its base on y = 0. */
function pointedPanel(span: number, pointed: number, n = 16): Vec2[] {
  const p: Vec2[] = [];
  for (let k = 0; k <= n; k++) {
    const x = -span / 2 + (span * k) / n;
    p.push([x, Math.max(0, pointedTopAt(x, span, pointed, 0))]);
  }
  return p;
}

export function buildSanctumRelief(spec: SanctumReliefSpec): SanctumRelief {
  const R = SANCTUM_RELIEF;
  const stone = new MeshBuilder();
  const gold = new MeshBuilder();
  const W = spec.half;
  const pierFace = W - 0.55;
  const ends = [-pierFace, ...spec.supports, pierFace];
  for (const side of [-1, 1] as const) {
    const face = side * W; // the wall face
    const into = -side; // into the room along x
    // everything is built along z in a wall frame: local x = into the room, so place with rotation about y
    const yaw = side > 0 ? -Math.PI / 2 : Math.PI / 2;
    const at = (b: MeshBuilder, out: number, y: number, z: number) => stone.append(b, { position: [face + into * out, y, z], rotation: [0, yaw, 0] });

    // pilasters (floor to the impost), with a plinth
    for (const z of spec.supports) {
      const h = R.impost;
      const pil = bevelBox(R.pilaster.w, h, R.pilaster.d, { bevel: 0.04, segments: 1 }).setColor(NAVE_STONE.wall);
      paintBlock(pil, 1.15, 0.72, 1.3);
      at(pil, R.pilaster.d / 2, h / 2, z);
      const plinth = bevelBox(R.pilaster.w + 0.16, 0.5, R.pilaster.d + 0.08, { bevel: 0.04, segments: 1 }).setColor(NAVE_STONE.dress);
      paintBlock(plinth, 1.15, 0.72, 1.3);
      at(plinth, (R.pilaster.d + 0.08) / 2, 0.25, z);
    }

    // string course from pier to pier: a band with a top fillet, a thin gold inlay on its face
    const len = 2 * pierFace;
    const band = bevelBox(len, R.course.h, R.course.d, { bevel: 0.035, segments: 1 }).setColor(NAVE_STONE.dress);
    paintBlock(band, 1.2, 0.72, 1.3);
    at(band, R.course.d / 2, R.impost + R.course.h / 2, 0);
    const fillet = bevelBox(len, 0.06, R.course.d + 0.05, { bevel: 0.02, segments: 1 }).setColor(0x7880c4);
    paintBlock(fillet, 1.2, 0.72, 1.3);
    at(fillet, (R.course.d + 0.05) / 2, R.impost + R.course.h + 0.03, 0);
    gold.append(bevelBox(len - 0.02, R.course.inlay, 0.012, { bevel: 0 }).setColor(PALETTE.gold), {
      position: [face + into * (R.course.d + 0.004), R.impost + R.course.h * 0.45, 0],
      rotation: [0, yaw, 0],
    });

    // one pointed blind arch per bay, springing from the string course top; a dark tympanum inside
    const spring = R.impost + R.course.h + 0.06;
    for (let i = 0; i < ends.length - 1; i++) {
      const z0 = ends[i];
      const z1 = ends[i + 1];
      const zc = (z0 + z1) / 2;
      // the intrados spans between the supports' faces (pilaster / pier)
      const inset = (z: number) => (Math.abs(Math.abs(z) - pierFace) < 1e-6 ? 0 : R.pilaster.w / 2);
      const span = z1 - inset(z1) - (z0 + inset(z0));
      const ring = arch({ span, style: 'pointed', pointedness: R.ring.pointed, thickness: R.ring.th, depth: R.ring.d, stones: 11, gap: 0.03, bevel: 0.04, arcSamples: 3 });
      ring.setColor(NAVE_STONE.dress);
      jitterPartColors(ring, { value: 0.08, seed: 900 + i + (side > 0 ? 20 : 0) });
      paintBlock(ring, 1.12, 0.72, 1.25);
      at(ring, R.ring.d / 2, spring, zc);
      const tym = extrudePolygon(pointedPanel(span, R.ring.pointed), { depth: 0.03, bevel: 0 }).setColor(0x262c66);
      at(tym, 0.015, spring, zc);
    }
  }
  stone.normalMode = { mode: 'angle', angle: 40 };
  return { stone, gold };
}
