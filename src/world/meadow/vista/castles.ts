import type { Geometry3D, ShaderBit } from '@pixi/3d';
import { MeshBuilder, arch, bevelBox, blob, createSimplexNoise3D, deform, hexToLinear, lathe, mixRGBA, toMat4, transformPoint } from '../../../geometry/kit/index.ts';
import { PALETTE, SKY, SNOW } from '../../../look/palette';
import { SLICE } from '../../../look/pbr/sliceFlag';

/**
 * vista-11 (WP-1B.4, slice only; default ON, `?vista11=0` off): a richer castle silhouette for the
 * ~200 m trailer views (0.24 m per pixel at 720p): crenellated curtain walls, wedge buttresses, corner turrets on the
 * keep, window slits; layered rock strata with overhanging ledges under both floating rocks (the lathe resampled
 * every 0.45 m); an arched viaduct from the island to a small watchtower rock (open arches against the sky, piers that
 * end in hanging rock drips) with its own pennant. Lit windows: `castleWindowBits` (in MeadowVista.ts, before the
 * haze). Default ON with the slice (`vista11=0` = legacy castle and ridges).
 */
const V11 = typeof location !== 'undefined' && new URLSearchParams(location.search).get('vista11') !== '0' && SLICE.on;

/**
 * (vista-11) Lamplight in the castle windows: every fragment whose vertex colour has red above 1.2 (only the
 * WINDOW_COL slits) gets a steady warm lamp colour (max channel 1.55: the team's accent cap, under bloom 2.0) in
 * place of the toon shading, so the slits glow alike on the sunlit and the shaded faces. A slow candle waver
 * (0.86-1.0) on the pennant clock (pnWind.x, so frozen captures reproduce), phase-shifted by position, so the windows
 * do not pulse together. Place it before vistaHazeBit: the haze then thins the glow with the stone. Empty when off.
 */
export const castleWindowBits: ShaderBit[] = V11
  ? [
      {
        name: 'vista11CastleWindows',
        gpu: {
          fragment: {
            end: /* wgsl */ `{
  if (input.vColor.r > 1.2) {
    let cwT = material.pnWind.x;
    let cwPh = dot(input.vPosition, vec3<f32>(0.37, 0.53, 0.29));
    let cwF = 0.93 + 0.07 * (0.6 * sin(cwT * 2.7 + cwPh) + 0.4 * sin(cwT * 6.1 + cwPh * 1.7));
    finalColor = vec3<f32>(1.55, 0.84, 0.33) * cwF;
  }
}`,
          },
        },
      },
    ]
  : [];

/**
 * Distant floating castles (owner: look-dev, wave 2): one merged geometry, one draw. A floating rock island
 * with a castle (curtain wall, corner towers with red cone roofs, a keep, one tall spire, one broken tower)
 * hovers in the cliff view's sky gap between the towering cumulus and the range; a smaller islet farther
 * west carries a ruined tower and a wall fragment. Rendered with makeToon('cliff', vertexColors, fog off)
 * + vistaHazeBit (MeadowVista), no outline (art bible: vista = no outline). Kit vertex colours are linear.
 */

/**
 * Pennant flap scale for architecture's `pennantFlutterBit` (`pnWind.z`, wave 3): the bit is tuned for the windmill;
 * at ~195 m one pixel is ~0.25 m, so the castle pennants flap ~0.5 m at the tip (2-3 px at 1080p).
 */
export const CASTLE_PENNANT_FLAP = 6;

/** Castle pennants (wave 3, "living castle"): island-local roof apex, length / width (world m), colour, phase. */
const CASTLE_PENNANTS = [
  // the spire: the long red streamer, the castle's silhouette mark
  { lx: -1.9, ly: 0.7 + 13.5 + 0.8 + 0.95 * 2.7, lz: -1.2, len: 5.6, w: 1.35, color: PALETTE.clothRed, phase: 0.13 },
  // the keep's pyramid: gold
  { lx: 1.2, ly: 0.7 + 8 + 3.6, lz: -0.6, len: 3.9, w: 1.1, color: PALETTE.gold, phase: 0.61 },
  // corner towers: cream, red, cream (the north-east one is broken)
  { lx: -4.5, ly: 0.7 + 7.2 + 0.8 + 1.25 * 2.7, lz: 3.5, len: 3.5, w: 1.0, color: PALETTE.clothCream, phase: 0.37 },
  { lx: 4.5, ly: 0.7 + 6.4 + 0.8 + 1.25 * 2.7, lz: 3.5, len: 3.3, w: 0.95, color: PALETTE.clothRed, phase: 0.84 },
  { lx: -4.5, ly: 0.7 + 6.8 + 0.8 + 1.25 * 2.7, lz: -3.5, len: 3.4, w: 0.95, color: PALETTE.clothCream, phase: 0.05 },
] as const;

/**
 * A swallowtail pennant along +X from its pole (pennantFlutterBit: uv.x 0 at the pole -> 1 at the tip, uv.y = phase),
 * flat in the XY plane, both sides built (the castle material is single-sided). The bit flaps it along Z.
 */
function pennant(len: number, w: number, phase: number, color: number): MeshBuilder {
  const b = new MeshBuilder();
  const N = 6;
  const uCut = 0.82;
  const half = (u: number): number => w * 0.5 * (1 - 0.5 * u);
  for (const side of [1, -1]) {
    const tri = (p: number, q: number, r: number): void => {
      if (side > 0) b.triangle(p, q, r);
      else b.triangle(p, r, q);
    };
    const vtx = (u: number, y: number): number => b.addVertex(u * len, y, 0, 0, 0, side, u, phase, color);
    const rows: [number, number, number][] = [];
    for (let i = 0; i <= N; i++) {
      const u = (i / N) * uCut;
      rows.push([vtx(u, half(u)), vtx(u, 0), vtx(u, -half(u))]);
    }
    for (let i = 0; i < N; i++) {
      const [t0, c0, b0] = rows[i];
      const [t1, c1, b1] = rows[i + 1];
      tri(t0, c0, c1);
      tri(t0, c1, t1);
      tri(c0, b0, b1);
      tri(c0, b1, c1);
    }
    // swallowtail: two prongs around a notch
    const [T, C, B] = rows[N];
    const tipH = half(1) * 0.95;
    const topTip = vtx(1, tipH);
    const botTip = vtx(1, -tipH);
    const notch = vtx(0.9, 0);
    tri(T, C, notch);
    tri(T, notch, topTip);
    tri(C, B, botTip);
    tri(C, botTip, notch);
  }
  return b;
}

/** World placement of each island (top surface centre), scale and yaw. */
export const CASTLE_SITES = [
  { x: -176, y: 28, z: -131, scale: 1.2, yaw: 0.65 },
  { x: -226, y: 52, z: -131, scale: 0.55, yaw: 1.9 },
] as const;

const smooth = (a: number, b: number, x: number): number => {
  const t = Math.min(1, Math.max(0, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
};

/** (vista-11) A lathe profile resampled every `step` along its length (room for the strata ledges). */
function resampleProfile(p: readonly [number, number][], step: number): [number, number][] {
  const out: [number, number][] = [p[0]];
  for (let i = 1; i < p.length; i++) {
    const [r0, y0] = p[i - 1];
    const [r1, y1] = p[i];
    const n = Math.max(1, Math.ceil(Math.hypot(r1 - r0, y1 - y0) / step));
    for (let k = 1; k <= n; k++) out.push([r0 + ((r1 - r0) * k) / n, y0 + ((y1 - y0) * k) / n]);
  }
  return out;
}

/** (vista-11) Stratum thickness (local m) and a 0..1 hash per stratum. */
const STRATUM = 1.55;
const stratumHash = (band: number, seed: number): number => {
  const s = Math.sin(band * 12.9898 + seed * 78.233) * 43758.5453;
  return s - Math.floor(s);
};

/** Floating rock: an inverted craggy cone with a grassy dome on top (local: top surface at y ~ 0.9). */
function floatingRock(seed: number): MeshBuilder {
  const profile: [number, number][] = [
    [0, -16],
    [1.6, -14.4],
    [3.2, -11.6],
    [5.2, -8.2],
    [7.4, -4.8],
    [9.2, -1.9],
    [10, -0.4],
    [9.5, 0.25],
    [6, 0.75],
    [0, 0.9],
  ];
  const rock = lathe(V11 ? resampleProfile(profile, 0.45) : profile, { segments: V11 ? 40 : 26, creaseAngle: 40 });
  // hanging lumps under the body break the single-cone silhouette
  for (const [lx, lz, lr, ll] of [
    [4.2, 1.5, 3.2, 7.5],
    [-3.6, -2.4, 2.6, 6],
    [0.8, -4.6, 2.2, 4.5],
  ] as const) {
    rock.append(lathe([[0, -ll], [lr * 0.45, -ll * 0.6], [lr, -ll * 0.22], [lr * 0.9, 0], [0, 0.2]], { segments: 10, creaseAngle: 40 }), {
      position: [lx, -4.2 - Math.hypot(lx, lz) * 0.35, lz],
    });
  }
  const n = createSimplexNoise3D(seed);
  deform(rock, (x, y, z) => {
    // craggy flanks: radial buttresses and gullies (two scales), stronger toward the tip; the top stays level
    const a = Math.atan2(z, x);
    const ca = Math.cos(a);
    const sa = Math.sin(a);
    const amp = (0.26 + 0.16 * smooth(0, -12, y)) * smooth(0.6, -0.6, y);
    let k = 1 + amp * (n(ca * 1.3, y * 0.14, sa * 1.3) + 0.45 * n(ca * 4.2, y * 0.5, sa * 4.2));
    const sag = n(x * 0.2, 3.1, z * 0.2) * 1.8 * smooth(-2, -15, y);
    if (V11) {
      // (vista-11) strata: each stratum bulges toward its top into an overhanging lip, then steps back in
      const yb = (y + 40) / STRATUM;
      const s = yb - Math.floor(yb);
      const lip = Math.pow(s, 4) - 0.2;
      const bandAmp = 0.05 + 0.07 * stratumHash(Math.floor(yb), seed);
      const tilt = 1 + 0.35 * n(ca * 0.8, Math.floor(yb) * 0.3, sa * 0.8);
      k *= 1 + bandAmp * tilt * lip * smooth(0.1, -1.2, y);
    }
    return [x * k, y + sag, z * k];
  });
  const grass = PALETTE.grassMid;
  const rockWarm = PALETTE.cliffRock;
  const rockCool = PALETTE.stoneCool;
  const earth = PALETTE.earth;
  const rockDark = SNOW.rockDark;
  const strataCols = [rockWarm, PALETTE.stoneMid, rockCool, rockWarm, PALETTE.stoneLight];
  rock.colorBy((v) => {
    if (v.y > 0.15 && v.ny > 0.45) return grass;
    if (v.y > -1.4) return earth;
    if (V11) {
      // (vista-11) strata colours: one tone per stratum, moss on the ledge tops, darker toward the tip
      const band = Math.floor((v.y + 40) / STRATUM);
      if (v.ny > 0.4 && v.y > -9) return PALETTE.mossStone;
      if (v.y < -10.5) return stratumHash(band, seed + 3) > 0.5 ? rockDark : rockCool;
      return strataCols[Math.floor(stratumHash(band, seed + 1) * strataCols.length) % strataCols.length];
    }
    // warm rock high, cool then dark rock toward the tip (a clear value step against the sky), strata bands
    const band = Math.sin(v.y * 1.7 + n(v.x * 0.3, v.y * 0.3, v.z * 0.3) * 2) > 0.6;
    if (band && v.y > -9) return PALETTE.stoneMid;
    if (v.y > -3.5) return rockWarm;
    return v.y > -6.5 ? rockCool : rockDark;
  });
  return rock;
}

/**
 * Warmer saturated red-orange roofs (roofRed pushed toward ember) so they stay warm through the castle's blue aerial
 * haze (0.38 toward the horizon) at 200 m.
 */
const ROOF_WARM = 0xe4632f;

/** Round tower with a corbelled top and a red cone roof; `ruined` breaks the top off instead. */
function tower(r: number, h: number, ruined: boolean, seed: number): MeshBuilder {
  const b = new MeshBuilder();
  if (ruined) {
    const shaft = lathe([[r, 0], [r, h], [0, h]], { segments: 12, creaseAngle: 50 });
    const n = createSimplexNoise3D(seed);
    deform(shaft, (x, y, z) => {
      const a = Math.atan2(z, x);
      const bite = (0.5 + 0.5 * Math.sin(a * 2 + seed)) * 0.45 * h + n(Math.cos(a), Math.sin(a), 0.5) * 0.12 * h;
      return [x, y > h * 0.5 ? y - bite * smooth(h * 0.5, h, y) : y, z];
    });
    shaft.setColor(PALETTE.stoneLight);
    b.append(shaft);
    return b;
  }
  const shaft = lathe(
    [
      [r, 0],
      [r, h],
      [r * 1.2, h + 0.15],
      [r * 1.2, h + 0.8],
      [0, h + 0.8],
    ],
    { segments: 12, creaseAngle: 50 },
  ).setColor(PALETTE.stoneLight);
  const roof = lathe(
    [
      [0, h + 0.8],
      [r * 1.35, h + 0.8],
      [0, h + 0.8 + r * 2.7],
    ],
    { segments: 12, creaseAngle: 50 },
  ).setColor(ROOF_WARM);
  b.append(shaft);
  b.append(roof);
  return b;
}

/** Castle on the big island (local: courtyard on the island top at y ~ 0.8). */
function castle(): MeshBuilder {
  const b = new MeshBuilder();
  const top = 0.7;
  const wallH = 3.6;
  const wall = PALETTE.stoneMid;
  // curtain wall around a 9 x 7 courtyard
  b.append(bevelBox(9.6, wallH, 0.8, { bevel: 0.12 }).setColor(wall), { position: [0, top + wallH / 2, 3.5] });
  b.append(bevelBox(9.6, wallH, 0.8, { bevel: 0.12 }).setColor(wall), { position: [0, top + wallH / 2, -3.5] });
  b.append(bevelBox(0.8, wallH, 7, { bevel: 0.12 }).setColor(wall), { position: [4.5, top + wallH / 2, 0] });
  b.append(bevelBox(0.8, wallH, 7, { bevel: 0.12 }).setColor(wall), { position: [-4.5, top + wallH / 2, 0] });
  // corner towers (the north-east one is broken)
  b.append(tower(1.25, 6.4, false, 1), { position: [4.5, top, 3.5] });
  b.append(tower(1.25, 7.2, false, 2), { position: [-4.5, top, 3.5] });
  b.append(tower(1.25, 5.6, true, 3), { position: [4.5, top, -3.5] });
  b.append(tower(1.25, 6.8, false, 4), { position: [-4.5, top, -3.5] });
  // keep with a pyramid roof
  b.append(bevelBox(4.4, 8, 4.2, { bevel: 0.15 }).setColor(PALETTE.stoneLight), { position: [1.2, top + 4, -0.6] });
  b.append(
    lathe([[0, 0], [3.3, 0], [0, 3.6]], { segments: 4, creaseAngle: 30 }).setColor(ROOF_WARM),
    { position: [1.2, top + 8, -0.6], rotation: [0, Math.PI / 4, 0] },
  );
  // the tall spire (the castle's silhouette mark)
  b.append(tower(0.95, 13.5, false, 5), { position: [-1.9, top, -1.2] });
  if (V11) castleDetailsV11(b, top, wallH);
  return b;
}

/**
 * (vista-11) Lit window slits: a warm linear colour above 1 (no emissive on the shared castle material), so the toon
 * light x 1.5 reads as lamplight in the sun and a warm ember in the shade; after the castle haze (0.38 toward the
 * horizon) the lit side stays near 1.3 max channel (bloom threshold 2.0, steady accents <= ~1.55).
 */
const WINDOW_COL: [number, number, number, number] = [1.5, 0.78, 0.26, 1];

/** A wedge buttress against a wall face (local: back face at z = 0, leaning out along +z, base at y = 0). */
function buttress(h: number, w: number, d: number): MeshBuilder {
  const bb = bevelBox(w, h, d, { bevel: 0.08 });
  // narrower toward the top: the outer face slopes back to the wall
  deform(bb, (x, y, z) => {
    const t = (y + h / 2) / h;
    const zz = z + d / 2;
    return [x, y + h / 2, zz * (1 - 0.7 * t)];
  });
  return bb.setColor(PALETTE.stoneMid);
}

/** (vista-11) Crenellations, buttresses, keep turrets and window slits on the castle (castle-local coordinates). */
function castleDetailsV11(b: MeshBuilder, top: number, wallH: number): void {
  const wallTop = top + wallH;
  const merlon = (): MeshBuilder => bevelBox(0.5, 0.55, 0.85, { bevel: 0.05 }).setColor(PALETTE.stoneLight);
  // merlons along the four curtain walls (clear of the corner towers)
  for (let x = -3; x <= 3.01; x += 1) {
    b.append(merlon(), { position: [x, wallTop + 0.27, 3.5] });
    b.append(merlon(), { position: [x, wallTop + 0.27, -3.5] });
  }
  for (let z = -2; z <= 2.01; z += 1) {
    b.append(merlon(), { position: [4.5, wallTop + 0.27, z], rotation: [0, Math.PI / 2, 0] });
    b.append(merlon(), { position: [-4.5, wallTop + 0.27, z], rotation: [0, Math.PI / 2, 0] });
  }
  // wedge buttresses on the outer faces (two per wall)
  for (const x of [-1.9, 1.9]) {
    b.append(buttress(wallH * 0.85, 0.6, 1.0), { position: [x, top, 3.9] });
    b.append(buttress(wallH * 0.85, 0.6, 1.0), { position: [x, top, -3.9], rotation: [0, Math.PI, 0] });
  }
  for (const z of [-1.2, 1.2]) {
    b.append(buttress(wallH * 0.85, 0.6, 1.0), { position: [4.9, top, z], rotation: [0, Math.PI / 2, 0] });
    b.append(buttress(wallH * 0.85, 0.6, 1.0), { position: [-4.9, top, z], rotation: [0, -Math.PI / 2, 0] });
  }
  // four slender turrets on the keep's corners (cone roofs flanking the pyramid)
  let s = 20;
  for (const dx of [-2.2, 2.2]) {
    for (const dz of [-2.1, 2.1]) {
      b.append(tower(0.42, 1.9, false, s++), { position: [1.2 + dx, top + 7.1, -0.6 + dz] });
    }
  }
  // window slits: two per keep face, one per round tower, three up the spire (dark recesses, slightly proud)
  // 1.5x the first size: at ~0.24 m per pixel a 0.6 x 1.35 m slit covers about 2.5 x 5.5 px, so it reads as a light
  const slit = (w: number, h: number): MeshBuilder => bevelBox(w * 1.5, h * 1.5, 0.12, { bevel: 0.02 }).setColor(WINDOW_COL);
  for (const dx of [-0.9, 0.9]) {
    b.append(slit(0.4, 0.9), { position: [1.2 + dx, top + 5.6, -0.6 + 2.12] });
    b.append(slit(0.4, 0.9), { position: [1.2 + dx, top + 5.6, -0.6 - 2.12] });
  }
  for (const dz of [-0.8, 0.8]) {
    b.append(slit(0.4, 0.9), { position: [1.2 + 2.22, top + 5.6, -0.6 + dz], rotation: [0, Math.PI / 2, 0] });
    b.append(slit(0.4, 0.9), { position: [1.2 - 2.22, top + 5.6, -0.6 + dz], rotation: [0, Math.PI / 2, 0] });
  }
  for (const [tx, tz, ty] of [
    [4.5, 3.5, 4.6],
    [-4.5, 3.5, 5.2],
    [-4.5, -3.5, 5.0],
  ] as const) {
    // on the outward side of each corner tower
    const a = Math.atan2(tx, tz);
    b.append(slit(0.32, 0.8), { position: [tx + Math.sin(a) * 1.27, top + ty, tz + Math.cos(a) * 1.27], rotation: [0, a, 0] });
  }
  for (const [i, ty] of [4.5, 8, 11.2].entries()) {
    const a = 0.6 + i * 2.1;
    b.append(slit(0.28, 0.75), { position: [-1.9 + Math.sin(a) * 0.97, top + ty, -1.2 + Math.cos(a) * 0.97], rotation: [0, a, 0] });
  }
}

/** (vista-11) The watchtower rock at the viaduct's far end (island-local) and its tower height. */
const WATCH = { x: 29.5, y: -0.3, z: -1, towerH: 5.5, rockScale: [0.34, 0.5, 0.34] as [number, number, number] };

/**
 * (vista-11) An arched viaduct from the island rim (local x 8.6) to the watchtower rock (x 27.6), deck top at y 0.5:
 * crenellated parapets, four open arches between three piers, each pier ending in a hanging rock drip.
 */
function viaductV11(): MeshBuilder {
  const b = new MeshBuilder();
  const z = WATCH.z;
  const x0 = 8.6;
  const x1 = 27.6;
  const deckY = 0.05;
  const deckH = 0.9;
  const deckBot = deckY - deckH / 2;
  b.append(bevelBox(x1 - x0, deckH, 2.4, { bevel: 0.08 }).setColor(PALETTE.stoneMid), { position: [(x0 + x1) / 2, deckY, z] });
  // parapet merlons on both edges
  for (let x = x0 + 0.6; x <= x1 - 0.5; x += 1.05) {
    for (const side of [-1, 1]) {
      b.append(bevelBox(0.45, 0.5, 0.3, { bevel: 0.04 }).setColor(PALETTE.stoneLight), { position: [x, deckY + deckH / 2 + 0.25, z + side * 1.05] });
    }
  }
  // piers and arches
  const piers = [13.35, 18.1, 22.85];
  const pierW = 1.1;
  const ends = [x0 + 0.3, ...piers, x1 - 0.3];
  let springLow = 0;
  for (let i = 0; i + 1 < ends.length; i++) {
    const a0 = ends[i] + (i === 0 ? 0 : pierW / 2);
    const a1 = ends[i + 1] - (i + 1 === ends.length - 1 ? 0 : pierW / 2);
    const span = a1 - a0;
    const th = 0.55;
    const spring = deckBot + 0.1 - span / 2 - th;
    springLow = Math.min(springLow, spring);
    b.append(arch({ span, thickness: th, depth: 2.2, stones: 9, bevel: 0.04 }).setColor(PALETTE.stoneLight), { position: [(a0 + a1) / 2, spring, z] });
  }
  for (const [i, px] of piers.entries()) {
    const base = springLow - 2.2 - (i === 1 ? 0.8 : 0);
    const h = deckBot - base;
    b.append(bevelBox(pierW, h, 2.2, { bevel: 0.08 }).setColor(PALETTE.stoneMid), { position: [px, base + h / 2, z] });
    // a hanging rock drip under each pier (the piers stand on nothing: the viaduct floats with the island)
    const drip = lathe([[0, -3.4 - i * 0.6], [0.45, -2.0], [0.8, -0.7], [0.95, 0], [0, 0.05]], { segments: 8, creaseAngle: 40 });
    b.append(drip.setColor(i === 1 ? SNOW.rockDark : PALETTE.stoneCool), { position: [px, base + 0.02, z] });
  }
  // the watchtower rock and its tower
  const [sx, sy, sz] = WATCH.rockScale;
  b.append(floatingRock(47), { position: [WATCH.x, WATCH.y, WATCH.z], scale: [sx, sy, sz] });
  b.append(tower(1.0, WATCH.towerH, false, 9), { position: [WATCH.x, WATCH.y + 0.9 * sy - 0.05, WATCH.z] });
  return b;
}

/** Ruin on the small islet: one broken tower and a stepped wall fragment. */
function ruin(): MeshBuilder {
  const b = new MeshBuilder();
  b.append(tower(1.5, 9, true, 7), { position: [1.6, 0.6, -0.8] });
  const frag = bevelBox(5.5, 3.4, 0.8, { bevel: 0.12 }).setColor(PALETTE.stoneMid);
  deform(frag, (x, y, z) => [x, y > 0 ? y - smooth(-1.5, 2.75, x) * 2.4 * (y / 1.7) : y, z]);
  b.append(frag, { position: [-1.6, 0.6 + 1.7, 0.8], rotation: [0, 0.35, 0] });
  return b;
}

/**
 * Sky islets (wave 4, creative round 2 "Missing 3"): the south and south-east skies were empty from the walking edge
 * and behind the island from the far N / W angles. Small mossy rock spires, each with a lone wind-bent tree, far out
 * (235-250 m from the sea centre) and soft: their colours are pre-mixed toward the sky horizon on top of the castle
 * haze, so they never compete with the island or the castle. Merged into the castle mesh (0 draws). Positions:
 * clear of the tower cumulus at 62 / 105 deg (cloudSea.ts) and inside the 360 m dome from the far cameras.
 */
export const ISLET_SITES = [
  // south-east (edge_se_out sky), the largest
  { x: 185, y: 34, z: 135, scale: 1.0, yaw: 0.4, tall: 15, seed: 41, tree: 1.0 },
  // south, low, between the two southern tower cumulus
  { x: 52, y: 22, z: 234, scale: 0.8, yaw: 2.1, tall: 12, seed: 53, tree: 0.85 },
  // south-west, high and smallest
  { x: -151, y: 46, z: 183, scale: 0.62, yaw: 4.0, tall: 17, seed: 67, tree: 0.75 },
] as const;

/** Extra softness for the islets: colours pre-mixed toward the horizon (the castle haze comes on top). */
const ISLET_SOFT = 0.22;

/** A narrow mossy rock spire (local: grass top at y ~ 0.7). ~400 tris. */
function isletRock(seed: number, tall: number): MeshBuilder {
  const rock = lathe(
    [
      [0, -tall],
      [0.6, -tall * 0.86],
      [1.3, -tall * 0.68],
      [2.2, -tall * 0.48],
      [3.2, -tall * 0.3],
      [3.9, -tall * 0.15],
      [4.3, -1.3],
      [4.6, -0.35],
      [4.4, 0.25],
      [2.8, 0.62],
      [0, 0.75],
    ],
    { segments: 14, creaseAngle: 40 },
  );
  for (const [lx, lz, lr, ll] of [
    [1.9, 0.8, 1.7, tall * 0.45],
    [-1.5, -1.4, 1.3, tall * 0.33],
    [0.3, -2.1, 1.0, tall * 0.22],
  ] as const) {
    rock.append(lathe([[0, -ll], [lr * 0.45, -ll * 0.6], [lr, -ll * 0.22], [lr * 0.9, 0], [0, 0.2]], { segments: 8, creaseAngle: 40 }), {
      position: [lx, -2.2 - Math.hypot(lx, lz) * 0.3, lz],
    });
  }
  const n = createSimplexNoise3D(seed);
  deform(rock, (x, y, z) => {
    const a = Math.atan2(z, x);
    const ca = Math.cos(a);
    const sa = Math.sin(a);
    const amp = (0.24 + 0.16 * smooth(0, -tall * 0.7, y)) * smooth(0.5, -0.5, y);
    const k = 1 + amp * (n(ca * 1.3, y * 0.16, sa * 1.3) + 0.45 * n(ca * 4.2, y * 0.55, sa * 4.2));
    // a slight lean of the lower spire, so it reads as hanging, not turned on a lathe
    const lean = n(1.7, y * 0.08, 2.3) * 0.9 * smooth(-1, -tall, y);
    return [x * k + lean, y, z * k];
  });
  const soft = (hex: number) => mixRGBA(hexToLinear(hex), hexToLinear(SKY.horizon), ISLET_SOFT);
  const grass = soft(PALETTE.grassMid);
  const moss = soft(PALETTE.mossStone);
  const earth = soft(PALETTE.earth);
  const warm = soft(PALETTE.cliffRock);
  const cool = soft(PALETTE.stoneCool);
  const dark = soft(SNOW.rockDark);
  rock.colorBy((v) => {
    if (v.y > 0.15 && v.ny > 0.45) return grass;
    if (v.y > -1.1) return earth;
    // moss streaks on the upper flanks, then warm -> cool -> dark toward the tip
    if (v.y > -tall * 0.3 && n(v.x * 0.5, v.y * 0.4, v.z * 0.5) > 0.35) return moss;
    if (v.y > -tall * 0.22) return warm;
    return v.y > -tall * 0.5 ? cool : dark;
  });
  // two low bushes on the rim, so the grass top has a soft edge instead of a disc
  for (const [bx, bz, br, c] of [
    [3.4, 1.2, 0.8, PALETTE.leafDeep],
    [-2.6, -2.4, 0.65, PALETTE.leafMid],
  ] as const) {
    rock.append(blob(br, { detail: 1, amount: 0.25, seed: seed + 3, scale: [1.2, 0.75, 1] }).setColor(soft(c)), { position: [bx, 0.55, bz] });
  }
  return rock;
}

/** A lone wind-bent tree for an islet (crown leans east, with the sky drift). ~280 tris. */
function isletTree(seed: number, h: number): MeshBuilder {
  const b = new MeshBuilder();
  const soft = (hex: number) => mixRGBA(hexToLinear(hex), hexToLinear(SKY.horizon), ISLET_SOFT);
  const trunk = lathe([[0.34, 0], [0.24, h * 0.5], [0.14, h], [0, h + 0.05]], { segments: 6, creaseAngle: 50 }).setColor(soft(PALETTE.bark));
  deform(trunk, (x, y, z) => [x + Math.pow(y / h, 1.6) * 0.9, y, z]);
  b.append(trunk);
  const crown: [number, number, number, number, number][] = [
    [0.8, h + 0.5, 0, 2.0, PALETTE.leafMid],
    [2.0, h + 0.1, 0.4, 1.45, PALETTE.leafLight],
    [-0.2, h + 0.05, -0.5, 1.35, PALETTE.leafDeep],
  ];
  crown.forEach(([x, y, z, r, c], i) => {
    b.append(blob(r, { detail: 1, amount: 0.22, seed: seed + i, scale: [1.15, 0.8, 1] }).setColor(soft(c)), { position: [x, y, z] });
  });
  return b;
}

export function buildCastleGeometry(): Geometry3D {
  const all = new MeshBuilder();
  const [a, b] = CASTLE_SITES;
  const island = floatingRock(11);
  island.append(castle());
  if (V11) island.append(viaductV11());
  all.append(island, { position: [a.x, a.y, a.z], rotation: [0, a.yaw, 0], scale: [a.scale, a.scale, a.scale] });
  const islet = floatingRock(29);
  islet.append(ruin(), { scale: [1 / 0.75, 1 / 0.75, 1 / 0.75] });
  all.append(islet, { position: [b.x, b.y, b.z], rotation: [0, b.yaw, 0], scale: [b.scale, b.scale * 0.9, b.scale] });
  // Sky islets (wave 4): appended before the uv reset, so the pennant flutter bit leaves them in place
  for (const it of ISLET_SITES) {
    const rock = isletRock(it.seed, it.tall);
    // the tree is turned back by -yaw, so every crown leans world +X (east, with the sky drift)
    rock.append(isletTree(it.seed + 7, 2.8 * it.tree), { position: [0.6, 0.55, -0.4], rotation: [0, -it.yaw, 0] });
    all.append(rock, { position: [it.x, it.y, it.z], rotation: [0, it.yaw, 0], scale: [it.scale, it.scale, it.scale] });
  }
  // Pennants (wave 3): every castle vertex gets uv 0, so pennantFlutterBit (uv.x = 0 at the pole) leaves it in place.
  // The merged mesh is in world space: each pennant streams toward +X (east, with the sky's cloud drift; the meadow
  // WIND points almost straight at the F2 camera, so pennants along it would vanish) and flaps along world Z.
  all.uvs.fill(0);
  const m = toMat4({ position: [a.x, a.y, a.z], rotation: [0, a.yaw, 0], scale: [a.scale, a.scale, a.scale] });
  // (vista-11) the watchtower at the viaduct's far end flies a red pennant too
  const watchPennant = {
    lx: WATCH.x,
    ly: WATCH.y + 0.9 * WATCH.rockScale[1] - 0.05 + WATCH.towerH + 0.8 + 1.0 * 2.7,
    lz: WATCH.z,
    len: 3.4,
    w: 0.95,
    color: PALETTE.clothRed,
    phase: 0.52,
  };
  const pennants: readonly { lx: number; ly: number; lz: number; len: number; w: number; color: number; phase: number }[] = V11
    ? [...CASTLE_PENNANTS, watchPennant]
    : CASTLE_PENNANTS;
  for (const p of pennants) {
    const [x, y, z] = transformPoint(m, p.lx, p.ly, p.lz);
    const poleH = 1.7;
    const pole = lathe([[0.13, 0], [0.13, poleH], [0.22, poleH + 0.05], [0, poleH + 0.3]], { segments: 6, creaseAngle: 50 }).setColor(PALETTE.iron);
    pole.uvs.fill(0);
    all.append(pole, { position: [x, y - 0.35, z] });
    all.append(pennant(p.len, p.w, p.phase, p.color), { position: [x + 0.1, y - 0.35 + poleH - 0.12 - p.w * 0.5, z] });
  }
  return all.toGeometry();
}
