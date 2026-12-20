import { MeshBuilder, bevelBox, extrudePolygon, icosphere, lathe, type Vec2 } from '../../../geometry/kit/index.ts';
import { PALETTE } from '../../../look/palette';

/**
 * Wave 6 pick 7A, the sun-orrery apse (owner: architecture-6; the back "dome" shading is magic-6's,
 * `src/look/magic/**`, seam docs/board/magic.md "7A"). It replaces the cyan sigil in the sanctum niche.
 *
 * Three armillary rings at graded depths inside the 0.9 m niche, each turning IN PLANE about the niche axis on the
 * look clock (a 0.9 m recess leaves no room to tilt a 2.37 m ring), a lapis back disc for the virtual dome, and two
 * static bronze roller brackets at the niche sides that carry the outer ring. The centre stays dark and calm: the
 * relic rises in front of it.
 *
 * Sanctum-local metres (the sanctum container is not rotated, so its axes are the world axes). Ring geometry is built
 * about its own centre in the XY plane (normal +Z, into the room); the caller places each ring in a container at
 * (0, APSE.cy, ring.z) and turns it about Z.
 */
export const APSE = {
  /** Centre height (the wave-3 sigil centre: it frames the relic in the finale). */
  cy: 4.7,
  /** Niche back panel face (TreasureSanctum NICHE: wall face -8, depth 0.9). */
  backZ: -8.9,
  /** Back disc (magic's dome surface): 6 mm in front of the panel. */
  disc: { r: 2.45, z: -8.894 },
  /** Outer radius limit: the end-card top limit of the wave-3 sigil (S 1.3 x 1.82). */
  maxR: 2.37,
  rings: [
    { key: 'outer', r0: 2.17, r1: 2.37, z: -8.75, thick: 0.1, speed: 0.05 },
    { key: 'middle', r0: 1.5, r1: 1.66, z: -8.55, thick: 0.08, speed: -0.09 },
    { key: 'inner', r0: 0.92, r1: 1.02, z: -8.35, thick: 0.07, speed: 0.16 },
  ],
  /** Niche inner side faces (half span). */
  sideX: 2.6,
} as const;

const BRONZE = 0x8a5a1c;
const BRONZE_LIGHT = PALETTE.goldDeep;
const GOLD = PALETTE.gold;
const RUBY = 0xe8284a;
const TAU = Math.PI * 2;

/** A flat band ring (rectangular section with chamfers) in the XY plane, centred on z 0, thickness along Z. */
function bandRing(r0: number, r1: number, thick: number, bevel: number, seg: number, color: number): MeshBuilder {
  const h = thick / 2;
  const b = Math.min(bevel, h * 0.9, (r1 - r0) * 0.45);
  // lathe revolves about +Y with the profile (radius, y); the loop runs so that every face looks outward
  const prof: Vec2[] = [
    [r1, -h + b], [r1, h - b], [r1 - b, h], [r0 + b, h], [r0, h - b], [r0, -h + b], [r0 + b, -h], [r1 - b, -h], [r1, -h + b],
  ];
  const ring = lathe(prof, { segments: seg, creaseAngle: 30, caps: false }).setColor(color);
  // axis +Y -> +Z: rotate +90 deg about X ((x, y, z) -> (x, -z, y))
  return new MeshBuilder().append(ring, { rotation: [Math.PI / 2, 0, 0] });
}

/** A small dome (cabochon) facing +Z, base on z 0. */
function cabochon(r: number, h: number, color: number): MeshBuilder {
  const dome = lathe([[0, 0], [r, 0], [r * 0.92, h * 0.45], [r * 0.6, h * 0.9], [0, h]], { segments: 14, creaseAngle: 60 }).setColor(color);
  return new MeshBuilder().append(dome, { rotation: [Math.PI / 2, 0, 0] });
}

/** A polygon (XY) extruded along Z, its back face on z0, front on z1. */
function plate(poly: Vec2[], z0: number, z1: number, bevel: number, color: number): MeshBuilder {
  const p = extrudePolygon(poly, { depth: z1 - z0, bevel, bevelSegments: 1, creaseAngle: 35 }).setColor(color);
  return new MeshBuilder().append(p, { position: [0, 0, (z0 + z1) / 2] });
}

export interface ApseRing {
  key: string;
  geometry: MeshBuilder;
  /** Ring centre (sanctum-local). */
  z: number;
  /** rad/s, look clock. */
  speed: number;
}

export interface ApseParts {
  rings: ApseRing[];
  /** Static bronze brackets and rollers at the niche sides (sanctum-local, absolute). */
  brackets: MeshBuilder;
  /** The back disc for magic's dome (sanctum-local, absolute). Lapis vertex colour, uv = (x, y - cy) m. */
  disc: MeshBuilder;
}

export function buildOrreryApse(): ApseParts {
  const A = APSE;
  const rings: ApseRing[] = [];
  const [outer, middle, inner] = A.rings;

  // --- Outer ring: bronze band, a raised gold rim bead on the front, 24 gold ticks, 4 ruby cabochons ---
  {
    const g = bandRing(outer.r0, outer.r1, outer.thick, 0.02, 96, BRONZE);
    const zf = outer.thick / 2;
    g.append(bandRing(outer.r1 - 0.035, outer.r1 - 0.012, 0.024, 0.006, 96, GOLD), { position: [0, 0, zf] });
    g.append(bandRing(outer.r0 + 0.012, outer.r0 + 0.03, 0.02, 0.005, 96, BRONZE_LIGHT), { position: [0, 0, zf] });
    for (let k = 0; k < 24; k++) {
      const a = (k / 24) * TAU;
      const major = k % 6 === 0;
      if (major) continue; // the cabochons and the two side marks sit on the majors
      const len = k % 2 === 0 ? 0.11 : 0.07;
      const tick = bevelBox(len, 0.022, 0.016, { bevel: 0.005, segments: 1 }).setColor(GOLD);
      const rm = outer.r0 + 0.04 + len / 2;
      g.append(tick, { position: [Math.cos(a) * rm, Math.sin(a) * rm, zf + 0.008], rotation: [0, 0, a] });
    }
    for (let k = 0; k < 4; k++) {
      const a = (k / 4) * TAU + Math.PI / 4;
      const rm = (outer.r0 + outer.r1) / 2;
      const seat = lathe([[0, 0], [0.07, 0], [0.07, 0.012], [0, 0.012]], { segments: 16, creaseAngle: 40 }).setColor(GOLD);
      g.append(new MeshBuilder().append(seat, { rotation: [Math.PI / 2, 0, 0] }), { position: [Math.cos(a) * rm, Math.sin(a) * rm, zf] });
      g.append(cabochon(0.05, 0.04, RUBY), { position: [Math.cos(a) * rm, Math.sin(a) * rm, zf + 0.012] });
    }
    rings.push({ key: outer.key, geometry: g, z: outer.z, speed: outer.speed });
  }

  // --- Middle ring: gold band with 12 sun-ray teeth on its outer edge ---
  {
    const g = bandRing(middle.r0, middle.r1, middle.thick, 0.016, 96, GOLD);
    const zf = middle.thick / 2;
    g.append(bandRing(middle.r0 + 0.04, middle.r1 - 0.04, 0.012, 0.004, 96, BRONZE_LIGHT), { position: [0, 0, zf] });
    for (let k = 0; k < 12; k++) {
      const a = (k / 12) * TAU;
      const long = k % 3 === 0;
      const t0 = middle.r1 - 0.01;
      const t1 = middle.r1 + (long ? 0.2 : 0.12);
      const hw = long ? 0.065 : 0.05;
      const tooth: Vec2[] = [
        [Math.cos(a) * t1, Math.sin(a) * t1],
        [Math.cos(a + hw / t0) * t0, Math.sin(a + hw / t0) * t0],
        [Math.cos(a - hw / t0) * t0, Math.sin(a - hw / t0) * t0],
      ];
      g.append(plate(tooth, -middle.thick * 0.35, middle.thick * 0.35, 0.008, GOLD));
    }
    rings.push({ key: middle.key, geometry: g, z: middle.z, speed: middle.speed });
  }

  // --- Inner ring: bronze-gold band carrying 8 small gold planet balls on short pins ---
  {
    const g = bandRing(inner.r0, inner.r1, inner.thick, 0.014, 72, BRONZE_LIGHT);
    const zf = inner.thick / 2;
    for (let k = 0; k < 8; k++) {
      const a = (k / 8) * TAU + Math.PI / 8;
      const rm = (inner.r0 + inner.r1) / 2;
      const big = k % 4 === 0;
      const ball = icosphere(big ? 0.055 : 0.038, 2).setColor(GOLD);
      g.append(ball, { position: [Math.cos(a) * rm, Math.sin(a) * rm, zf + (big ? 0.05 : 0.035)] });
    }
    rings.push({ key: inner.key, geometry: g, z: inner.z, speed: inner.speed });
  }

  // --- Brackets: an arm from each niche side face, a roller (axis along Z) bearing on the outer ring's edge ---
  const brackets = new MeshBuilder();
  for (const s of [-1, 1]) {
    const rollR = 0.07;
    const rollX = s * (outer.r1 + rollR + 0.004);
    const arm = bevelBox(A.sideX - Math.abs(rollX) + 0.02, 0.09, 0.07, { bevel: 0.015, segments: 1 }).setColor(BRONZE);
    brackets.append(arm, { position: [s * (A.sideX + Math.abs(rollX)) / 2, A.cy, outer.z - outer.thick / 2 - 0.06] });
    const roller = lathe([[0, 0], [rollR, 0], [rollR, outer.thick + 0.06], [0, outer.thick + 0.06]], { segments: 14, creaseAngle: 40 }).setColor(BRONZE_LIGHT);
    brackets.append(new MeshBuilder().append(roller, { rotation: [Math.PI / 2, 0, 0] }), { position: [rollX, A.cy, outer.z - outer.thick / 2 - 0.08] });
    // a gold cap on the roller's front
    brackets.append(cabochon(0.045, 0.02, GOLD), { position: [rollX, A.cy, outer.z + outer.thick / 2 - 0.02] });
  }

  // --- Back disc (96-gon fan), lapis ---
  const disc = new MeshBuilder();
  {
    const seg = 96;
    const col = PALETTE.sanctumLapis;
    const c0 = disc.vertex([0, A.cy, A.disc.z], [0, 0, 1], [0, 0], col);
    const ring: number[] = [];
    for (let i = 0; i < seg; i++) {
      const a = (i / seg) * TAU;
      const x = Math.cos(a) * A.disc.r;
      const y = Math.sin(a) * A.disc.r;
      ring.push(disc.vertex([x, A.cy + y, A.disc.z], [0, 0, 1], [x, y], col));
    }
    // CCW seen from +Z
    for (let i = 0; i < seg; i++) disc.triangle(c0, ring[i], ring[(i + 1) % seg]);
  }
  return { rings, brackets, disc };
}
