import { MeshBuilder, hexToLinear, icosphere, makeRng, mixRGBA, type RGBA } from '../../../geometry/kit/index.ts';

/**
 * Leaf-card canopy generator (owner: trees). Pure geometry, tree-local space (trunk base at the origin).
 *
 * A canopy is a set of ellipsoid "blobs" (the painted cloud masses, usually at the bough tips). Cards sit in
 * each blob's outer shell as camera-facing billboards (expanded on the GPU by leafWindBit, so no card is ever
 * seen edge-on and the silhouette stays fluffy), and all four corners get the same RADIATING normal: blob-centre direction blended with the canopy-centre direction, plus a little
 * up. So the cel bands wrap each mass like a painted cloud instead of lighting thousands of flat cards.
 * Vertex colours carry the hue: warm sunny tops (leafWarm/leafLight) -> leafMid -> cool leafDeep undersides,
 * darker deep inside the shell. No light is baked in.
 */

export interface CanopyBlob {
  /** Centre (x, y, z), tree-local metres. */
  c: readonly number[];
  /** Radii (x, y, z). */
  r: readonly number[];
}

export interface CanopyPalette {
  deep: number;
  mid: number;
  light: number;
  warm: number;
}

export interface CanopyOptions {
  seed: number;
  /** Atlas cells to pick from: [u0, vTop, u1, vBottom] each. */
  cells: readonly (readonly number[])[];
  palette: CanopyPalette;
  /** Cards per square metre of blob surface. */
  density?: number;
  /** Shell depth: cards sit between inner*R and 1.0*R (biased outward). */
  inner?: number;
  /** 0 = pure blob-radial normals, 1 = pure canopy-radial. */
  centerBlend?: number;
  /** Underside flattening (scale of the lower half's y radius). */
  flatten?: number;
}

const tmp = { x: 0, y: 0, z: 0 };
function norm(x: number, y: number, z: number): { x: number; y: number; z: number } {
  const l = Math.hypot(x, y, z) || 1;
  tmp.x = x / l;
  tmp.y = y / l;
  tmp.z = z / l;
  return tmp;
}

function ellipsoidArea(r: readonly number[]): number {
  const p = 1.6;
  const [a, b, c] = r;
  return 4 * Math.PI * (((a * b) ** p + (a * c) ** p + (b * c) ** p) / 3) ** (1 / p);
}

/** Normalised distance of point p from blob b (1 = on the surface). */
function blobDist(b: CanopyBlob, x: number, y: number, z: number, flatten: number): number {
  const dy = y - b.c[1];
  const ry = dy < 0 ? b.r[1] * flatten : b.r[1];
  return Math.hypot((x - b.c[0]) / b.r[0], dy / ry, (z - b.c[2]) / b.r[2]);
}

export interface CanopyStats {
  cards: number;
  minY: number;
  maxY: number;
  center: [number, number, number];
}

/** Builds the leaf cards of one canopy. */
export function buildCanopyCards(blobs: readonly CanopyBlob[], o: CanopyOptions): { mesh: MeshBuilder; stats: CanopyStats } {
  const rng = makeRng(o.seed);
  const density = o.density ?? 7;
  const inner = o.inner ?? 0.72;
  const cb = o.centerBlend ?? 0.35;
  const flatten = o.flatten ?? 0.7;

  // canopy extents and mass centre
  let minY = Infinity, maxY = -Infinity, cx = 0, cy = 0, cz = 0, wsum = 0;
  for (const b of blobs) {
    minY = Math.min(minY, b.c[1] - b.r[1] * flatten);
    maxY = Math.max(maxY, b.c[1] + b.r[1]);
    const w = b.r[0] * b.r[1] * b.r[2];
    cx += b.c[0] * w;
    cy += b.c[1] * w;
    cz += b.c[2] * w;
    wsum += w;
  }
  cx /= wsum;
  cy /= wsum;
  cz /= wsum;

  const P = o.palette;
  const deep = hexToLinear(P.deep);
  const mid = hexToLinear(P.mid);
  const light = hexToLinear(P.light);
  const warm = hexToLinear(P.warm);
  // cool, slightly blue-shifted underside (stays inside the leaf family)
  const cool: RGBA = [deep[0] * 0.82, deep[1] * 0.95, deep[2] * 1.18, 1];

  const mesh = new MeshBuilder();
  let cards = 0;
  for (let bi = 0; bi < blobs.length; bi++) {
    const b = blobs[bi];
    const n = Math.round(ellipsoidArea(b.r) * density);
    const blobWarm = rng.range(-0.12, 0.18); // some masses a bit sunnier/yellower
    for (let k = 0; k < n; k++) {
      // uniform direction on the sphere
      const uy = rng.range(-1, 1);
      const ua = rng.range(0, Math.PI * 2);
      const ur = Math.sqrt(1 - uy * uy);
      const ux = Math.cos(ua) * ur;
      const uz = Math.sin(ua) * ur;
      const depth = inner + (1 - inner) * Math.sqrt(rng());
      const ry = uy < 0 ? b.r[1] * flatten : b.r[1];
      const px = b.c[0] + ux * b.r[0] * depth;
      const py = b.c[1] + uy * ry * depth;
      const pz = b.c[2] + uz * b.r[2] * depth;
      // skip cards buried inside a neighbouring mass (never seen, pure overdraw)
      let buried = false;
      for (let bj = 0; bj < blobs.length; bj++) {
        if (bj !== bi && blobDist(blobs[bj], px, py, pz, flatten) < 0.8) {
          buried = true;
          break;
        }
      }
      if (buried) continue;

      // surface normal of the ellipsoid at u (gradient), blended with the canopy-centre direction
      const sn = norm(ux / b.r[0], uy / ry, uz / b.r[2]);
      const snx = sn.x, sny = sn.y, snz = sn.z;
      const cn = norm(px - cx, (py - cy) * 1.25, pz - cz);
      const nn = norm(snx * (1 - cb) + cn.x * cb, sny * (1 - cb) + cn.y * cb + 0.04, snz * (1 - cb) + cn.z * cb);
      const nx = nn.x, ny = nn.y, nz = nn.z;

      // colour: each mass shades from a cool deep underside to a sunny top (blob-local facing), the whole canopy
      // gets lighter toward the crown; warm yellow-green only on the sunniest tops.
      const h = Math.min(1, Math.max(0, (py - minY) / (maxY - minY)));
      const up = sny * 0.75 + ny * 0.25; // blob-local facing dominates: every lump reads as its own mass
      let c = mixRGBA(cool, deep, Math.min(1, Math.max(0, (up + 0.7) / 0.6)));
      c = mixRGBA(c, mid, Math.min(1, Math.max(0, (up + 0.15) * 1.3 + (h - 0.4) * 0.6)));
      const sunny = Math.min(1, Math.max(0, (up - 0.3) * 1.5 + (h - 0.55) * 0.8 + blobWarm));
      c = mixRGBA(c, light, sunny * 0.5);
      c = mixRGBA(c, warm, Math.max(0, sunny - 0.7) * (0.9 + blobWarm));
      const dk = 0.66 + 0.24 * ((depth - inner) / (1 - inner)); // deeper = darker
      const jv = 1 + rng.spread(0.06);
      const jw = rng.spread(0.05); // tiny warm/cool shift
      const col: RGBA = [c[0] * dk * jv * (1 + jw), c[1] * dk * jv, c[2] * dk * jv * (1 - jw), 1];

      // Billboard card: all four corners sit at the card centre; leafWindBit spreads them toward the camera,
      // reading the corner from the atlas uv (u0/u1, vTop/vBottom) and the size/roll from a hash of the centre.
      const cell = o.cells[(rng() * o.cells.length) | 0];
      const [u0, vt, u1, vb] = cell;
      const i0 = mesh.addVertex(px, py, pz, nx, ny, nz, u0, vb, col);
      const i1 = mesh.addVertex(px, py, pz, nx, ny, nz, u1, vb, col);
      const i2 = mesh.addVertex(px, py, pz, nx, ny, nz, u1, vt, col);
      const i3 = mesh.addVertex(px, py, pz, nx, ny, nz, u0, vt, col);
      mesh.quad(i0, i1, i2, i3);
      cards++;
    }
  }
  return { mesh, stats: { cards, minY, maxY, center: [cx, cy, cz] } };
}

/**
 * Opaque inner core: one low-poly ellipsoid per blob at `scale` x the shell, dark leafDeep. It plugs sky holes
 * between cards and is the canopy's only shadow caster (thousands of cards never enter the shadow pass).
 */
export function buildCanopyCore(blobs: readonly CanopyBlob[], palette: CanopyPalette, scale = 0.7, flatten = 0.7): MeshBuilder {
  const out = new MeshBuilder();
  const deep = hexToLinear(palette.deep);
  const col: RGBA = [deep[0] * 0.78, deep[1] * 0.82, deep[2] * 0.9, 1];
  const ball = icosphere(1, 2);
  for (const b of blobs) {
    const part = ball.clone();
    part.forEachVertex((v) => {
      const yScale = v.y < 0 ? flatten : 1;
      part.positions[v.index * 3] = b.c[0] + v.x * b.r[0] * scale;
      part.positions[v.index * 3 + 1] = b.c[1] + v.y * b.r[1] * scale * yScale;
      part.positions[v.index * 3 + 2] = b.c[2] + v.z * b.r[2] * scale;
    });
    part.setColor(col);
    out.append(part);
  }
  return out;
}
