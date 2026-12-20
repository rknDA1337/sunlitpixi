import { MeshBuilder, lathe, makeRng, type Vec3 } from '../../../geometry/kit/index.ts';
import { PALETTE } from '../../../look/palette';
import { NAVE_STONE, paintBlock } from '../nave/naveKit';
import { buildGlyphs } from '../vestibule/vestibuleKit';

/**
 * Sanctum kit helpers (owner: architecture, milestone 3).
 */

/**
 * A profile `[radius, y][]` (closed polygon, star-shaped from its centroid, CLOCKWISE in the (r right, y up)
 * plane: top face outward, outer face down, bottom inward, inner face up) revolved from angle a0 to a1 about +Y,
 * with flat end caps: one stone of a segmented ring (dais risers, threshold steps). Normals face out.
 */
export function ringStone(profile: [number, number][], a0: number, a1: number, steps = 6): MeshBuilder {
  const b = new MeshBuilder();
  const n = profile.length;
  const at = (r: number, y: number, a: number): Vec3 => [Math.cos(a) * r, y, Math.sin(a) * r];
  // side surface: one quad strip per profile edge (own vertices, so edges stay crisp)
  for (let k = 0; k < n; k++) {
    const [r0, y0] = profile[k];
    const [r1, y1] = profile[(k + 1) % n];
    for (let i = 0; i < steps; i++) {
      const aa = a0 + ((a1 - a0) * i) / steps;
      const ab = a0 + ((a1 - a0) * (i + 1)) / steps;
      const v0 = b.vertex(at(r0, y0, aa));
      const v1 = b.vertex(at(r1, y1, aa));
      const v2 = b.vertex(at(r1, y1, ab));
      const v3 = b.vertex(at(r0, y0, ab));
      b.quad(v0, v3, v2, v1);
    }
  }
  // end caps: fan from the profile centroid
  const cr = profile.reduce((s, p) => s + p[0], 0) / n;
  const cy = profile.reduce((s, p) => s + p[1], 0) / n;
  for (const [a, flip] of [[a0, false], [a1, true]] as const) {
    const c = b.vertex(at(cr, cy, a));
    const ids = profile.map(([r, y]) => b.vertex(at(r, y, a)));
    for (let k = 0; k < n; k++) {
      const p = ids[k];
      const q = ids[(k + 1) % n];
      if (flip) b.triangle(c, q, p);
      else b.triangle(c, p, q);
    }
  }
  b.computeNormals({ mode: 'flat' });
  return b;
}

export interface DaisTierSpec {
  /** Edge of the flat top face (m): walkable radius, kept true for DungeonHandles. */
  radius: number;
  /** Foot of the tier (m). */
  rBottom: number;
  /** Top face height above the sanctum floor. */
  top: number;
  height: number;
}

/**
 * Moulded tier profile (clockwise, see ringStone): flat top to `radius`, a rounded nosing, a vertical riser band
 * (the rune band), and a sloped plinth skirt out to `rBottom`. `rIn` = inner edge (hidden under the tier above).
 */
function tierProfile(t: DaisTierSpec, rIn: number): { profile: [number, number][]; riserR: number; riserY0: number; riserY1: number } {
  const yT = t.top;
  const yB = t.top - t.height;
  const R = t.radius;
  const riserR = R + 0.045;
  const riserY1 = yT - 0.115;
  const riserY0 = yB + 0.125;
  const profile: [number, number][] = [
    [rIn, yT],
    [R, yT],
    [R + 0.045, yT - 0.012],
    [R + 0.075, yT - 0.045],
    [R + 0.08, yT - 0.08],
    [R + 0.06, yT - 0.105],
    [riserR, riserY1],
    [riserR, riserY0],
    [R + 0.2, yB + 0.1],
    [t.rBottom - 0.02, yB + 0.035],
    [t.rBottom, yB],
    [rIn, yB],
  ];
  return { profile, riserR, riserY0, riserY1 };
}

export interface CarvedDais {
  /** Carved ring stones, joints, grout core (vertex colours, flat normals). */
  stone: MeshBuilder;
  /** Gold rune inlays: riser bands, top circles (emissive). */
  glow: MeshBuilder;
}

/**
 * The carved stepped rune dais (dais-local: centre at the origin, sanctum floor at y 0). Tiers innermost first,
 * as in SANCTUM_DAIS. Each tier is a ring of moulded stones with dark joints; each stone carries a small gold rune
 * on its riser band; the top tier has an inlaid rune circle around the chest, the lower tier a dotted channel.
 */
export function buildCarvedDais(tiers: readonly DaisTierSpec[], seed = 600): CarvedDais {
  const stone = new MeshBuilder();
  const glow = new MeshBuilder();
  const rng = makeRng(seed);
  const gold = PALETTE.emberGold;
  const base = [0x6e77ba, 0x6a72b4, 0x737cc0, 0x666fae];
  tiers.forEach((t, ti) => {
    const inner = tiers[ti - 1];
    // stones run under the tier above (hidden); the top tier has a central plinth disc
    const rIn = inner ? inner.rBottom - 0.35 : 1.45;
    const { profile, riserR, riserY0, riserY1 } = tierProfile(t, rIn);
    const count = ti === 0 ? 12 : 16;
    const joint = 0.022; // m at the riser
    const dA = joint / riserR;
    // stagger the joints between tiers; the top tier centres a stone (and its rune) on the entrance axis (+z)
    const off = ti === 0 ? Math.PI / 12 : 0.11;
    for (let k = 0; k < count; k++) {
      const a0 = off + (k / count) * Math.PI * 2 + dA / 2;
      const a1 = off + ((k + 1) / count) * Math.PI * 2 - dA / 2;
      const s = ringStone(profile, a0, a1, ti === 0 ? 5 : 4);
      const c = rng.pick(base);
      const v = rng.range(0.92, 1.06);
      s.setColor(c);
      s.colorBy((vi) => [vi.color[0] * v, vi.color[1] * v, vi.color[2] * v, vi.color[3]]);
      paintBlock(s, 1.2, 0.7, 1.3);
      stone.append(s);
      // a small gold rune centred on the riser band of each stone, facing out
      const am = (a0 + a1) / 2;
      const g = buildGlyphs([{ pos: [0, 0, 0], glyph: (k * 5 + ti * 3) % 8, size: Math.min(0.17, riserY1 - riserY0 + 0.02), color: gold, phase: 0 }]);
      glow.append(g, {
        position: [Math.cos(am) * (riserR + 0.004), (riserY0 + riserY1) / 2, Math.sin(am) * (riserR + 0.004)],
        rotation: [0, Math.PI / 2 - am, 0],
        scale: [1, 1, 0.4],
      });
    }
    // grout core: fills the joints with deep shadow (slightly inside the riser and plinth)
    const core = lathe(
      [
        [0, t.top - t.height + 0.02],
        [riserR - 0.03, t.top - t.height + 0.02],
        [riserR - 0.03, t.top - 0.02],
        [0, t.top - 0.02],
      ],
      { segments: 32 },
    );
    core.setColor(NAVE_STONE.grout);
    stone.append(core);
  });

  // top tier: central plinth disc (one stone) with a gold rune circle around it
  const t0 = tiers[0];
  const disc = lathe(
    [
      [0, t0.top - t0.height],
      [1.47, t0.top - t0.height],
      [1.47, t0.top - 0.02],
      [1.42, t0.top + 0.012],
      [0, t0.top + 0.012],
    ],
    { segments: 40 },
  );
  disc.setColor(0x7a83c8);
  paintBlock(disc, 1.15, 0.7, 1.25);
  stone.append(disc);
  const y0 = t0.top + 0.006;
  glow.append(flatRing(1.56, 1.6, y0, 96));
  glow.append(flatRing(2.26, 2.3, y0, 112));
  for (let k = 0; k < 8; k++) {
    const a = (k / 8) * Math.PI * 2 + Math.PI / 8;
    const g = buildGlyphs([{ pos: [0, 0, 0], glyph: (k * 3 + 2) % 8, size: 0.36, color: gold, phase: 0 }]);
    // glyph plane XY -> floor (tilt), top toward the centre
    const p: Vec3 = [Math.cos(a) * 1.93, y0, Math.sin(a) * 1.93];
    const start = glow.vertexCount;
    glow.append(g, { position: [0, 0, 0], rotation: [-Math.PI / 2, 0, 0], scale: [1, 1, 0.3] });
    const yaw = Math.PI / 2 - a;
    const cs = Math.cos(yaw);
    const sn = Math.sin(yaw);
    for (let i = start; i < glow.vertexCount; i++) {
      const [px, py, pz] = glow.getPosition(i);
      glow.setPosition(i, p[0] + px * cs + pz * sn, p[1] + py, p[2] - px * sn + pz * cs);
    }
  }
  // tick marks between the runes
  for (let k = 0; k < 8; k++) {
    const a = (k / 8) * Math.PI * 2;
    glow.append(flatStrip(a, 1.7, 2.16, 0.035, y0));
  }
  // lower tier: a dotted channel around its top face
  const t1 = tiers[1];
  if (t1) {
    const rc = (t0.rBottom + t1.radius) / 2 + 0.02;
    glow.append(flatRing(rc - 0.022, rc + 0.022, t1.top + 0.006, 128));
    for (let k = 0; k < 24; k++) {
      const a = (k / 24) * Math.PI * 2;
      glow.append(lathe([[0.07, 0], [0.06, 0.006], [0, 0.012]], { segments: 8 }), { position: [Math.cos(a) * rc, t1.top + 0.004, Math.sin(a) * rc] });
    }
  }
  glow.setColor(gold);
  return { stone, glow };
}

/** Flat annulus facing +Y. */
export function flatRing(r0: number, r1: number, y: number, seg = 96): MeshBuilder {
  const b = new MeshBuilder();
  const up: Vec3 = [0, 1, 0];
  for (let i = 0; i < seg; i++) {
    const a0 = (i / seg) * Math.PI * 2;
    const a1 = ((i + 1) / seg) * Math.PI * 2;
    const p = [
      b.vertex([Math.cos(a0) * r0, y, Math.sin(a0) * r0], up, [0, 0]),
      b.vertex([Math.cos(a0) * r1, y, Math.sin(a0) * r1], up, [0, 0]),
      b.vertex([Math.cos(a1) * r1, y, Math.sin(a1) * r1], up, [0, 0]),
      b.vertex([Math.cos(a1) * r0, y, Math.sin(a1) * r0], up, [0, 0]),
    ];
    // (r0,a0) -> (r0,a1) -> (r1,a1): +Y with CCW winding seen from above
    b.quad(p[0], p[3], p[2], p[1]);
  }
  return b;
}

/** Flat radial strip at angle a from r0 to r1 (width w), facing +Y. */
function flatStrip(a: number, r0: number, r1: number, w: number, y: number): MeshBuilder {
  const b = new MeshBuilder();
  const up: Vec3 = [0, 1, 0];
  const c = Math.cos(a);
  const s = Math.sin(a);
  const tx = -s * (w / 2);
  const tz = c * (w / 2);
  const p0 = b.vertex([c * r0 - tx, y, s * r0 - tz], up, [0, 0]);
  const p1 = b.vertex([c * r1 - tx, y, s * r1 - tz], up, [0, 0]);
  const p2 = b.vertex([c * r1 + tx, y, s * r1 + tz], up, [0, 0]);
  const p3 = b.vertex([c * r0 + tx, y, s * r0 + tz], up, [0, 0]);
  b.quad(p0, p3, p2, p1);
  return b;
}
