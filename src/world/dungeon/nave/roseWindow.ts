import { MeshBuilder, extrudePolygon, jitterPartColors, triangulatePolygon, type Vec2 } from '../../../geometry/kit/index.ts';
import { PALETTE } from '../../../look/palette';
import { NAVE, paintBlock } from './naveKit';

/**
 * The rose window in the nave's south gable (owner: architecture, wave 5): a round traceried window above the sanctum threshold's wimperg, giving the long nave a focal end.
 * Dungeon-local metres; the gable face is z = NAVE.zSouth, the room is +z.
 *
 * Mounted proud of the gable (no cut into the masonry): two stepped orders (an outer voussoir ring, an inner splay
 * ring) project into the nave and their inner faces read as the reveal; the glass sits just in front of the wall face.
 * Tracery (8 spokes from a hub ring, 8 pointed petal heads, an outer ring, 16 short mullions) on the nave stone; the
 * glass glows from its own material (no light, no rune pulse): flat panes, brightest at the hub and dimmer toward the
 * rim, so the edge stays quiet where a trailer frame crops it (BONK beat). Members >= 0.08 m: in F5 the rose is ~145 px.
 * F5: the far great lantern (NaveHall HANG z -32.5) hangs in front of the lower petals; the hub sits just above its cap.
 */
export const ROSE = {
  cx: NAVE.cx,
  cy: 9.45,
  /** Gable face (z). */
  face: NAVE.zSouth,
  /** Glass radius, inner splay order outer radius, outer voussoir order outer radius. */
  glass: 1.6,
  splay: 1.84,
  outer: 2.1,
} as const;

/** Tracery layout (radii in metres from the centre). */
const T = {
  petals: 8,
  hub: [0.28, 0.4] as const,
  /** Petal head: base radius at the spokes, apex radius. */
  headBase: 1.02,
  headApex: 1.26,
  ring: [1.26, 1.35] as const,
  spoke: 0.1,
  head: 0.09,
  mullion: 0.08,
  depth: 0.14,
};

/** Glass colours (display sRGB) and the radial falloff (x albedo). */
const GLASS = {
  hub: 0xeafcff,
  petals: [PALETTE.crystalCyan, 0x4f86ea] as const,
  spandrel: 0xd45ad8,
  lights: [0x3d4fc4, 0x6b49c8] as const,
  /** Albedo factor at the hub, the petal heads and the rim. */
  fall: [1.0, 0.82, 0.6] as const,
};

const TAU = Math.PI * 2;
const DA = TAU / T.petals;
/** Spoke i angle (spoke 0 points up, under the lantern chain). */
const spokeA = (i: number) => Math.PI / 2 + i * DA;
const pol = (r: number, a: number): Vec2 => [Math.cos(a) * r, Math.sin(a) * r];

/** Petal head radius at angle offset s (0..1 across the petal from spoke i to spoke i+1): a pointed arch. */
const headR = (s: number) => T.headBase + (T.headApex - T.headBase) * Math.pow(1 - Math.abs(2 * s - 1), 0.55);

/** Annular sector polygon (XY), angles in radians CCW from +X. */
function sector(r0: number, r1: number, a0: number, a1: number, n: number): Vec2[] {
  const p: Vec2[] = [];
  for (let k = 0; k <= n; k++) p.push(pol(r1, a0 + ((a1 - a0) * k) / n));
  for (let k = n; k >= 0; k--) p.push(pol(r0, a0 + ((a1 - a0) * k) / n));
  return p;
}

/** A ring of stones (sectors) extruded along z, centred on z = 0; stone 0 is centred on the top. */
function ring(r0: number, r1: number, stones: number, depth: number, gap: number, color: number, seed: number): MeshBuilder {
  const out = new MeshBuilder();
  const step = TAU / stones;
  const g = gap / 2 / r1;
  for (let s = 0; s < stones; s++) {
    const a0 = Math.PI / 2 + (s - 0.5) * step + g;
    const a1 = Math.PI / 2 + (s + 0.5) * step - g;
    out.append(extrudePolygon(sector(r0, r1, a0, a1, 4), { depth, bevel: 0.035, bevelSegments: 1 }).setColor(color));
  }
  out.normalMode = { mode: 'angle', angle: 40 };
  jitterPartColors(out, { value: 0.1, seed });
  return out;
}

/** Flat glass pane (XY polygon) at z, one colour x the radial falloff. */
function pane(out: MeshBuilder, shape: Vec2[], z: number, color: number): void {
  // ear clipping wants a simple CCW polygon
  let area = 0;
  for (let i = 0; i < shape.length; i++) {
    const p = shape[i];
    const q = shape[(i + 1) % shape.length];
    area += p[0] * q[1] - q[0] * p[1];
  }
  const poly = area < 0 ? [...shape].reverse() : shape;
  const b = new MeshBuilder();
  const idx = poly.map(([x, y]) => b.vertex([x, y, z], [0, 0, 1], [0.5 + x / (2 * ROSE.glass), 0.5 + y / (2 * ROSE.glass)]));
  const tris = triangulatePolygon(poly);
  for (let t = 0; t < tris.length; t += 3) {
    const [a, c, d] = [poly[tris[t]], poly[tris[t + 1]], poly[tris[t + 2]]];
    // front faces look +z (CCW in XY)
    const ccw = (c[0] - a[0]) * (d[1] - a[1]) - (c[1] - a[1]) * (d[0] - a[0]) > 0;
    if (ccw) b.triangle(idx[tris[t]], idx[tris[t + 1]], idx[tris[t + 2]]);
    else b.triangle(idx[tris[t]], idx[tris[t + 2]], idx[tris[t + 1]]);
  }
  b.setColor(color);
  const [f0, f1, f2] = GLASS.fall;
  b.colorBy((v) => {
    const r = Math.hypot(v.x, v.y);
    const k = r < T.headBase ? f0 + (f1 - f0) * (r / T.headBase) : f1 + (f2 - f1) * Math.min(1, (r - T.headBase) / (ROSE.glass - T.headBase));
    return [v.color[0] * k, v.color[1] * k, v.color[2] * k, v.color[3]];
  });
  out.append(b);
}

export interface RoseWindowParts {
  /** Stone (nave stone material). */
  stone: MeshBuilder;
  /** Glass (its own glow material, vertex colours = albedo). */
  glass: MeshBuilder;
}

/** Builds the rose window (dungeon-local). */
export function buildRoseWindow(): RoseWindowParts {
  const R = ROSE;
  const at = (b: MeshBuilder, z: number) => ({ b, position: [R.cx, R.cy, z] as [number, number, number] });
  const stone = new MeshBuilder();
  const parts: { b: MeshBuilder; position: [number, number, number] }[] = [];

  // --- orders: outer voussoirs 0.36 proud, inner splay 0.22 proud (steps back toward the glass) ---
  const outerD = 0.36;
  parts.push(at(paintBlock(ring(R.splay - 0.02, R.outer, 16, outerD, 0.035, 0x8891d6, 501), 1.2, 0.72, 1.3), R.face + outerD / 2));
  const splayD = 0.22;
  const splay = paintBlock(ring(R.glass - 0.03, R.splay, 12, splayD, 0.03, PALETTE.dungeonStoneLight, 503), 1.2, 0.72, 1.3);
  // the reveal catches the glass: faces that look at the axis lean cyan and lighter (albedo only, no light)
  splay.colorBy((v) => {
    const r = Math.hypot(v.x, v.y) || 1;
    const k = Math.max(0, -(v.nx * v.x + v.ny * v.y) / r);
    if (k < 0.3) return undefined;
    const t = Math.min(1, (k - 0.3) / 0.5) * 0.55;
    const c = [0.42, 0.78, 1.0];
    return [v.color[0] + (c[0] - v.color[0]) * t, v.color[1] + (c[1] - v.color[1]) * t, v.color[2] + (c[2] - v.color[2]) * t, v.color[3]];
  });
  parts.push(at(splay, R.face + splayD / 2));

  // --- tracery: hub ring, spokes, petal heads, outer ring, mullions (one depth, just in front of the glass) ---
  const tz = R.face + 0.05 + T.depth / 2;
  const tracery = new MeshBuilder();
  const bar = (poly: Vec2[]) => tracery.append(extrudePolygon(poly, { depth: T.depth, bevel: 0.025, bevelSegments: 1 }));
  for (let i = 0; i < T.petals; i++) bar(sector(T.hub[0], T.hub[1], spokeA(i), spokeA(i + 1), 4));
  for (let i = 0; i < T.petals; i++) {
    // spoke: a slim colonnette, a little wider at the head
    const a = spokeA(i);
    const [ux, uy] = [Math.cos(a), Math.sin(a)];
    const [px, py] = [-uy, ux];
    const r0 = T.hub[1] - 0.02;
    const r1 = T.headBase + 0.02;
    const w0 = T.spoke * 0.42;
    const w1 = T.spoke * 0.6;
    bar([
      [ux * r0 - px * w0, uy * r0 - py * w0],
      [ux * r1 - px * w1, uy * r1 - py * w1],
      [ux * r1 + px * w1, uy * r1 + py * w1],
      [ux * r0 + px * w0, uy * r0 + py * w0],
    ]);
    // petal head: a pointed arch band from spoke i to spoke i+1
    const n = 14;
    const outerP: Vec2[] = [];
    const innerP: Vec2[] = [];
    for (let k = 0; k <= n; k++) {
      const s = k / n;
      const ang = a + s * DA;
      const r = headR(s);
      outerP.push(pol(r + T.head / 2, ang));
      innerP.push(pol(r - T.head / 2, ang));
    }
    bar([...outerP, ...innerP.reverse()]);
  }
  const lights = T.petals * 2;
  for (let k = 0; k < lights; k++) bar(sector(T.ring[0], T.ring[1], Math.PI / 2 + (k * TAU) / lights, Math.PI / 2 + ((k + 1) * TAU) / lights, 4));
  for (let k = 0; k < lights; k++) {
    const a = Math.PI / 2 + (k * TAU) / lights;
    const [ux, uy] = [Math.cos(a), Math.sin(a)];
    const [px, py] = [-uy * (T.mullion / 2), ux * (T.mullion / 2)];
    const r0 = T.ring[1] - 0.02;
    const r1 = R.glass;
    bar([[ux * r0 - px, uy * r0 - py], [ux * r1 - px, uy * r1 - py], [ux * r1 + px, uy * r1 + py], [ux * r0 + px, uy * r0 + py]]);
  }
  tracery.setColor(0x7c86c8);
  tracery.normalMode = { mode: 'angle', angle: 40 };
  jitterPartColors(tracery, { value: 0.06, seed: 507 });
  parts.push(at(paintBlock(tracery, 1.18, 0.75, 1.25), tz));
  for (const p of parts) stone.append(p.b, { position: p.position });

  // --- glass: flat panes on the tracery centre lines, just in front of the wall face ---
  const glassLocal = new MeshBuilder();
  const gz = 0;
  const hubR = (T.hub[0] + T.hub[1]) / 2;
  const ringR = (T.ring[0] + T.ring[1]) / 2;
  pane(glassLocal, Array.from({ length: 32 }, (_, k) => pol(hubR, (k / 32) * TAU)), gz, GLASS.hub);
  for (let i = 0; i < T.petals; i++) {
    const a = spokeA(i);
    // petal: hub arc -> spoke i+1 -> head (back to spoke i) -> spoke i
    const poly: Vec2[] = [];
    for (let k = 0; k <= 6; k++) poly.push(pol(hubR, a + (k / 6) * DA));
    const n = 14;
    for (let k = n; k >= 0; k--) poly.push(pol(headR(k / n), a + (k / n) * DA));
    pane(glassLocal, poly, gz, GLASS.petals[i % 2]);
    // spandrel over spoke i: head of petal i-1 (right half) and petal i (left half), up to the outer ring
    const sp: Vec2[] = [];
    for (let k = 0; k <= 7; k++) sp.push(pol(headR(k / n), a + (k / n) * DA));
    for (let k = 4; k >= -4; k--) sp.push(pol(ringR, a + (k / 8) * DA));
    for (let k = 7; k >= 1; k--) sp.push(pol(headR(1 - k / n), a - (k / n) * DA));
    pane(glassLocal, sp, gz, GLASS.spandrel);
  }
  for (let k = 0; k < lights; k++) {
    const a0 = Math.PI / 2 + (k * TAU) / lights;
    pane(glassLocal, sector(ringR, R.glass, a0, a0 + TAU / lights, 4), gz, GLASS.lights[k % 2]);
  }
  const glass = new MeshBuilder();
  glass.append(glassLocal, { position: [R.cx, R.cy, R.face + 0.04] });
  return { stone, glass };
}
