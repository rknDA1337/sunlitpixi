import { MeshBuilder, bevelBox, lathe, type Vec3 } from '../../geometry/kit/index.ts';
import { PALETTE } from '../palette';
import { VEST, VEST_GRATE, alcoveTop, vaultY } from '../../world/dungeon/vestibule/vestibuleKit';
import { NAVE } from '../../world/dungeon/nave/naveKit';

/**
 * Dungeon geometry fills (owner: dng-8, wave 8): dark grout fills and backing slabs behind `SLICE.on` only (keeping the
 * baseline geometry untouched when `slice=0`). Appended into existing stone builders for 0 extra draw or outline calls.
 * Fill colours keep r and g above 0.02 linear (the ink line key) even after the tone rule darkens them.
 */

/** Dark fill: 0x3c3e66 = linear (0.045, 0.048, 0.133). NAVE_STONE.grout (0x161b40) is r 0.005 linear: too close to the key. */
export const DNG_FILL = 0x3c3e66;

/**
 * Vestibule (into the `vest-stone` builder):
 * - a footing under each side wall foot. The lowest course stands 1.25 cm above the floor; below it, between the floor
 *   bed (|x| <= 3.2, y >= -0.22) and the backing slab (|x| ~3.48, y >= -0.2), a downward view escaped under the slab and
 *   showed the meadow sky (cl pose, bottom-left; it turns dark with overworldRoot hidden).
 * - a recessed panel behind the far wall's upper courses: addFarWall skips every block whose NEAR end is under the
 *   grotto ring, so the haunches beside the ring apex showed the deep backing slab as black triangles. The panel sits
 *   0.3 m behind the block faces (inside the blocks and the ring where they exist), so only those holes show it.
 */
export function dngVestFills(out: MeshBuilder): void {
  const len = VEST.zNear - VEST.zFar + 0.6;
  const zc = (VEST.zNear + VEST.zFar) / 2;
  for (const s of [-1, 1]) {
    const foot = bevelBox(0.7, 0.5, len, { bevel: 0 }).setColor(DNG_FILL);
    out.append(foot, { position: [s * (VEST.halfW + 0.3), -0.28, zc] });
  }
  const a = VEST.alcove;
  const hw = a.span / 2;
  const z = VEST.zFar - 0.3;
  const panel = new MeshBuilder();
  const x0 = -VEST.halfW;
  const x1 = VEST.halfW + 0.5;
  const n = Math.ceil((x1 - x0) / 0.1);
  const bottom = (x: number): number => (Math.abs(x) <= hw ? Math.max(alcoveTop(x), a.spring) : a.spring);
  const top = (x: number): number => (x > VEST.halfW ? VEST.spring + 0.6 : vaultY(Math.min(x, VEST.halfW)) + 0.25);
  for (let i = 0; i < n; i++) {
    const xa = x0 + ((x1 - x0) * i) / n;
    const xb = x0 + ((x1 - x0) * (i + 1)) / n;
    const v0 = panel.vertex([xa, bottom(xa), z], [0, 0, 1]);
    const v1 = panel.vertex([xb, bottom(xb), z], [0, 0, 1]);
    const v2 = panel.vertex([xb, top(xb), z], [0, 0, 1]);
    const v3 = panel.vertex([xa, top(xa), z], [0, 0, 1]);
    // both windings (the room side must show whatever the builder's front-face convention is; the back is never seen)
    panel.quad(v0, v1, v2, v3);
    panel.quad(v0, v3, v2, v1);
  }
  panel.setColor(PALETTE.dungeonStone);
  out.append(panel);
}

/** `dngBack=0` (URL): no nave bay backing (dng-9 A/B; the shipped see-through joints). */
const DNG_BACK = !(typeof location !== 'undefined' && new URLSearchParams(location.search).get('dngBack') === '0');

/**
 * Nave bay backing (dng-9, wave 9 task 1): appended to the nave-shell builder behind `SLICE.on`.
 * The bay kit infill (tools/blender/dungeon/nave_bay.py) is loose 0.3 m blocks with 3.5 cm joints and nothing behind
 * them; the last course stops 1.75 cm under the vault spring, and the pilaster above each pier capital (0.95 m) leaves a
 * 7.5 cm slot beside the infill (which ends 0.55 m short of the bay line). At low view angles every joint and both slots
 * opened to the void behind the wall, and the overworld / background showed as bright 1-px cyan lines (trailer: firefly
 * 25.2-27.0 s, classic 18.6-20.3 s; shots/dng9/p3: the line pixels, and only they, change with the overworld hidden).
 * One thin dark slab per side, 0.2 m behind the wall face (inside the infill blocks, which reach 0.22-0.26 m back, so
 * only the joints show it), from under the floor to 1 m above the vault spring, the bay stretch +- 0.3 m (the ends sit
 * inside the north and south masonry). 0 new draws.
 */
export function dngNaveBayBacking(out: MeshBuilder): void {
  if (!DNG_BACK) return;
  const z0 = NAVE.bayS - 0.3;
  const z1 = NAVE.bayN + 0.3;
  const y0 = NAVE.floorY - 0.3;
  const y1 = NAVE.wallTop + 1.0;
  const t = 0.04;
  for (const x of [NAVE.x0 - 0.2 - t / 2, NAVE.x1 + 0.2 + t / 2]) {
    out.append(bevelBox(t, y1 - y0, z1 - z0, { bevel: 0 }).setColor(DNG_FILL), { position: [x, (y0 + y1) / 2, (z0 + z1) / 2] });
  }
}

/**
 * Sanctum apron (into the sanctum shell builder, at the dais centre): the 20 apron wedges leave 0.012 rad joints and
 * the floor flagstones are cut under r 4.4, so the joints showed the void (#080A18). A dark annulus just under the
 * apron top fills them, like the dais's own grout core.
 */
export function dngApronFill(floorTop: number): MeshBuilder {
  return lathe(
    [
      [3.9, floorTop - 0.1],
      [4.93, floorTop - 0.1],
      [4.93, floorTop + 0.004],
      [3.9, floorTop + 0.004],
    ],
    { segments: 60 },
  ).setColor(DNG_FILL);
}

/** Apron wedge colour with a per-stone value spread (the flagstones around carry one; the apron read flat beside them). */
export function dngApronColor(k: number, base: number): number {
  const h = Math.abs(Math.sin(k * 12.9898 + 4.1) * 43758.5453) % 1;
  const v = 0.9 + 0.18 * h;
  const ch = (sh: number) => Math.min(255, Math.round(((base >> sh) & 255) * v));
  return (ch(16) << 16) | (ch(8) << 8) | ch(0);
}

/** `dngCollar=0` (URL): no medallion collar (dng-9 A/B; the shipped holes round the vestibule medallion). */
const DNG_COLLAR = !(typeof location !== 'undefined' && new URLSearchParams(location.search).get('dngCollar') === '0');

/**
 * One stone of the medallion collar: like sanctumKit ringStone (a CLOCKWISE `[radius, y][]` profile revolved about +Y,
 * flat end caps, normals out), but the start and end angles depend on the radius, so an end face can be a straight line
 * parallel to the z axis (the rune channel and grate edges) instead of a radial cut.
 */
function collarStone(profile: [number, number][], a0: (r: number) => number, a1: (r: number) => number, steps: number): MeshBuilder {
  const b = new MeshBuilder();
  const n = profile.length;
  const at = (r: number, y: number, t: number): Vec3 => {
    const a = a0(r) + (a1(r) - a0(r)) * t;
    return [Math.cos(a) * r, y, Math.sin(a) * r];
  };
  for (let k = 0; k < n; k++) {
    const [r0, y0] = profile[k];
    const [r1, y1] = profile[(k + 1) % n];
    for (let i = 0; i < steps; i++) {
      const v0 = b.vertex(at(r0, y0, i / steps));
      const v1 = b.vertex(at(r1, y1, i / steps));
      const v2 = b.vertex(at(r1, y1, (i + 1) / steps));
      const v3 = b.vertex(at(r0, y0, (i + 1) / steps));
      b.quad(v0, v3, v2, v1);
    }
  }
  const cr = profile.reduce((s, p) => s + p[0], 0) / n;
  const cy = profile.reduce((s, p) => s + p[1], 0) / n;
  for (const [t, flip] of [[0, false], [1, true]] as const) {
    const c = b.vertex(at(cr, cy, t));
    const ids = profile.map(([r, y]) => b.vertex(at(r, y, t)));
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

/**
 * Vestibule medallion collar (dng-9, wave 9 task 3b; into the vest-stone builder, called behind SLICE.on in
 * VestibuleHall). addFloor skips every flagstone whose centre lies within med.r + 0.15 of the medallion, so the slab
 * stood in ragged holes that showed the dark bed 12 cm down (firefly 23.8-24.2 s, classic 18.0-18.6 s). A ring of
 * curved paving 5 cm under the flagstone tops (inside the flagstones where they exist, so only the holes show it)
 * turns the holes into a recessed collar. 20 wedges, 2 cm joints; each half stops at the rune channel (|x| 0.115, the
 * flagstone edge) on the far side and at the 4A grate frame (|x| 0.32, VEST_GRATE) on the near side. 0 new draws.
 */
export function dngMedallionCollar(out: MeshBuilder): void {
  if (!DNG_COLLAR) return;
  const med = VEST.medallion;
  const profile: [number, number][] = [
    [med.r - 0.01, -0.05],
    [2.1, -0.05],
    [2.1, -0.12],
    [med.r - 0.01, -0.12],
  ];
  // angle a: x = r cos a, z = r sin a (sin a > 0 = the near side, toward the grate and the entrance)
  const far = (r: number) => Math.asin(0.115 / r);
  const near = (r: number) => Math.asin((VEST_GRATE.trim + 0.01) / r);
  const halves = [
    { lo: (r: number) => -Math.PI / 2 + far(r), hi: (r: number) => Math.PI / 2 - near(r) }, // +x
    { lo: (r: number) => Math.PI / 2 + near(r), hi: (r: number) => (3 * Math.PI) / 2 - far(r) }, // -x
  ];
  const N = 10;
  let k = 0;
  for (const h of halves) {
    const a = (r: number, u: number) => h.lo(r) + (h.hi(r) - h.lo(r)) * u;
    for (let i = 0; i < N; i++, k++) {
      const st = collarStone(profile, (r) => a(r, i / N) + (i ? 0.01 / r : 0), (r) => a(r, (i + 1) / N) - (i < N - 1 ? 0.01 / r : 0), 4);
      st.setColor(dngApronColor(k, PALETTE.dungeonStone));
      out.append(st, { position: [0, 0, med.z] });
    }
  }
}
