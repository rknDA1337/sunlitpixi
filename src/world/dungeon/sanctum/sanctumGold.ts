import { MeshBuilder, createSimplexNoise3D, deform, lathe, makeRng } from '../../../geometry/kit/index.ts';
import { PALETTE } from '../../../look/palette';

/**
 * Sanctum gold dressing (owner: architecture, wave 5 M2; creative round 3 "Sanctum set dressing": coin heaps at the dais
 * foot; the gold pillar bands floated on the dark pillars). One gold mesh (metalGold toon, vertex colours, no outline,
 * 1 draw), sanctum-local metres:
 *  - gilded collars on the two niche columns: a moulded band (fillets and a bead) at 2.2 and 4.4 m where the old glow
 *    lines were, plus a slimmer base band and neck band, so the gold sits ON the shaft as hardware;
 *  - four coin heaps piled against the walls, OUTSIDE the walk box (wave 5, architecture 5: the heaps at the dais foot
 *    were walk-through; the walk boxes are frozen): drifts of 2-4 merged mounds on the back wall between the niche
 *    columns and the corner piers, and on the side walls at the back corners. Each mound is centred on the wall face
 *    (its peak leans on the wall, the back half sinks into the masonry) and reaches at most 0.6 m into the room = the
 *    walk box edge (|x| 7.4, z -7.4); coins, gems and the loose spill lie on the room side only.
 * Everything comes from one seeded rng, so captures reproduce.
 */

export interface SanctumGoldSpec {
  /** Niche column centres (x, z) and the shaft radius at a height. */
  columns: readonly { x: number; z: number }[];
  shaftRadius: (y: number) => number;
  /** Dais centre and the radius of the lower tier's foot (rBottom). Unused since the heaps moved to the walls (kept for the call site). */
  dais: { x: number; z: number; foot: number };
  /** Floor top y. */
  floor: number;
}

/** Collar heights on the niche columns (the two upper ones replace the old glow lines) and their size factor. */
export const SANCTUM_COLLARS: readonly { y: number; k: number }[] = [
  { y: 0.66, k: 0.8 },
  { y: 2.2, k: 1 },
  { y: 4.4, k: 1 },
  { y: 6.12, k: 0.8 },
];

/** The room's inner wall face (sanctum-local |x| and back z; TreasureSanctum ROOM.half). */
const WALL = 8;
/**
 * Coin heaps against the walls: centre (x, z) on the wall face, `n` = the wall normal into the room (x, z), base
 * radius (<= 0.6: the walk box edge is 0.6 m from the wall), height at the wall.
 */
const HEAPS: readonly { x: number; z: number; n: readonly [number, number]; r: number; h: number; goblet?: boolean }[] = [
  // back wall, right of the niche: a drift of four mounds from the column base to the corner pier
  { x: 4.6, z: -WALL, n: [0, 1], r: 0.5, h: 0.3 },
  { x: 5.3, z: -WALL, n: [0, 1], r: 0.6, h: 0.52 },
  { x: 6.1, z: -WALL, n: [0, 1], r: 0.58, h: 0.42 },
  { x: 6.85, z: -WALL, n: [0, 1], r: 0.45, h: 0.28 },
  // back wall, left of the niche (the goblet)
  { x: -4.7, z: -WALL, n: [0, 1], r: 0.52, h: 0.34 },
  { x: -5.5, z: -WALL, n: [0, 1], r: 0.6, h: 0.5, goblet: true },
  { x: -6.4, z: -WALL, n: [0, 1], r: 0.5, h: 0.32 },
  // side walls toward the back corners
  { x: WALL, z: -6.55, n: [-1, 0], r: 0.5, h: 0.32 },
  { x: WALL, z: -5.75, n: [-1, 0], r: 0.56, h: 0.4 },
  { x: -WALL, z: -6.2, n: [1, 0], r: 0.5, h: 0.3 },
];

// Added light coin tone so shadowed back-corner heaps retain highlights (colour only, 0 cost).
const COIN_COLS = [PALETTE.gold, PALETTE.emberGold, 0xe2a52c, 0xf6cf5a, 0xffdc6e];

/** A moulded collar round a shaft of radius r0 (profile bottom to top: fillet, bead, fillet). */
function collar(r0: number, k: number): MeshBuilder {
  const h = 0.11 * k;
  const p: [number, number][] = [
    [r0 - 0.01, -h], [r0 + 0.03, -h * 0.96], [r0 + 0.045, -h * 0.78], [r0 + 0.045, -h * 0.45],
    [r0 + 0.07, -h * 0.32], [r0 + 0.082, 0], [r0 + 0.07, h * 0.32], [r0 + 0.045, h * 0.45],
    [r0 + 0.045, h * 0.78], [r0 + 0.03, h * 0.96], [r0 - 0.01, h],
  ];
  const b = lathe(p, { segments: 22, caps: false });
  // value: the bead and the fillet tops catch the light; the recesses go deep gold
  b.colorBy((v) => (Math.hypot(v.x, v.z) > r0 + 0.06 ? 0xf7cf63 : Math.hypot(v.x, v.z) > r0 + 0.035 ? PALETTE.gold : PALETTE.goldDeep));
  return b;
}

function coin(): MeshBuilder {
  return lathe([[0.05, 0], [0.052, 0.006], [0.05, 0.013], [0, 0.013]], { segments: 10, caps: false });
}

function heap(out: MeshBuilder, seed: number, cx: number, cy: number, cz: number, R: number, H: number, goblet: boolean, n: readonly [number, number]): void {
  const rng = makeRng(seed);
  // a direction on the room side of the wall: within +-80 deg of the normal
  const n0 = Math.atan2(n[0], n[1]);
  const roomAngle = () => n0 + (rng() - 0.5) * 2.8;
  const n3 = createSimplexNoise3D(seed + 17);
  // mound height at a radius (a soft cone with a rounded top)
  const hAt = (r: number) => H * Math.pow(Math.max(0, 1 - r / R), 1.35) * (1 + 0.15 * (1 - r / R));
  const prof: [number, number][] = [];
  for (let i = 0; i <= 7; i++) {
    const r = R * (1 - i / 7);
    prof.push([r, hAt(r)]);
  }
  const mound = deform(lathe(prof, { segments: 18, caps: false }), (x, y, z) => {
    const k = 1 + 0.16 * n3(x * 3.1, y * 3.1, z * 3.1);
    return [x * k, y * (0.9 + 0.2 * (0.5 + 0.5 * n3(x * 4.7 + 9, 0, z * 4.7))), z * k];
  });
  // brighter bands (wave 5 M2): the top half reads gold, the deep tone only at the very foot
  mound.colorBy((v) => (v.y > H * 0.45 ? PALETTE.gold : v.y > H * 0.12 ? 0xe0a42e : 0xc98d22));
  out.append(mound, { position: [cx, cy, cz] });
  // coins shingled over the mound: denser at the top, tilted with the slope plus a random twist
  const nC = Math.round(30 + 55 * R);
  for (let i = 0; i < nC; i++) {
    const r = R * 0.95 * Math.sqrt(rng());
    const a = roomAngle();
    const slope = Math.atan((hAt(Math.max(0, r - 0.02)) - hAt(Math.min(R, r + 0.02))) / 0.04);
    const c = coin().setColor(rng.pick(COIN_COLS));
    out.append(c, {
      position: [cx + Math.sin(a) * r, cy + hAt(r) - 0.006, cz + Math.cos(a) * r],
      rotation: [Math.cos(a) * slope + rng.spread(0.45), rng() * Math.PI, -Math.sin(a) * slope + rng.spread(0.45)],
    });
  }
  // loose coins spilled on the paving: flat, a few leaning
  for (let i = 0; i < 9; i++) {
    const r = R * rng.range(1.05, 1.9);
    const a = roomAngle();
    const lean = rng.chance(0.25) ? rng.range(0.4, 1.1) : rng.spread(0.06);
    out.append(coin().setColor(rng.pick(COIN_COLS)), {
      position: [cx + Math.sin(a) * r, cy + 0.003 + Math.abs(Math.sin(lean)) * 0.04, cz + Math.cos(a) * r],
      rotation: [lean, rng() * Math.PI, 0],
    });
  }
  // gems: a ruby and a cyan stone half sunk in the gold
  for (const [col, sz] of [[PALETTE.ruby, 0.055], [PALETTE.crystalCyan, 0.045]] as const) {
    const r = R * rng.range(0.2, 0.6);
    const a = roomAngle();
    const g = lathe([[0, -sz], [sz, 0], [sz * 0.6, sz * 0.7], [0, sz * 0.9]], { segments: 6, caps: false }).setColor(col);
    out.append(g, { position: [cx + Math.sin(a) * r, cy + hAt(r) + sz * 0.2, cz + Math.cos(a) * r], rotation: [rng.spread(0.5), rng() * 3, rng.spread(0.5)] });
  }
  if (goblet) {
    const gb = lathe(
      [[0.05, 0], [0.055, 0.012], [0.015, 0.03], [0.013, 0.1], [0.05, 0.12], [0.072, 0.17], [0.075, 0.2], [0.066, 0.2], [0, 0.16]],
      { segments: 14, caps: false },
    );
    gb.colorBy((v) => (v.y > 0.16 || v.y < 0.015 ? 0xf7cf63 : PALETTE.gold));
    const r = R * 0.45;
    const a = n0 + 0.5;
    out.append(gb, { position: [cx + Math.sin(a) * r, cy + hAt(r) - 0.03, cz + Math.cos(a) * r], rotation: [0.22, 0.5, -0.12] });
  }
}

/** The gold dressing as one builder (sanctum-local). */
export function buildSanctumGold(spec: SanctumGoldSpec): MeshBuilder {
  const out = new MeshBuilder();
  for (const c of spec.columns) {
    for (const { y, k } of SANCTUM_COLLARS) out.append(collar(spec.shaftRadius(y), k), { position: [c.x, y, c.z] });
  }
  HEAPS.forEach((hp, i) => {
    heap(out, 7100 + i * 13, hp.x, spec.floor, hp.z, hp.r, hp.h, !!hp.goblet, hp.n);
  });
  return out;
}
