import { Container3D, Mesh3D } from '@pixi/3d';
import type { ToonMaterial } from '@pixi/3d/extras';
import { Texture } from 'pixi.js';
import { MeshBuilder, bevelBox } from '../../../geometry/kit/index.ts';
import { makeToon } from '../../../look/materials';
import { pathCenterX, sampleMeadowHeight } from '../../Heightfield';
import { CAMP_SITE, WINDMILL_SITE } from '../layout';
import { SLICE } from '../../../look/pbr/sliceFlag';
import { archHas } from '../../../look/pbr/archTex';
import { archTry, grainUv, makeArchSignLabels, makeArchSignpostWood } from '../../../look/pbr/archProps';

// wave 8 (arch-8): ?slice=1 -> PBR rough_wood timber (src/look/pbr/archProps.ts), grain along each piece;
// `sliceArch=0` keeps the toon post with the rest of the slice
const sliceWood = (): boolean => SLICE.on && archHas('woodA');
const gu = (b: MeshBuilder, seed: number): MeshBuilder => (sliceWood() ? grainUv(b, seed) : b);

/**
 * Wayfinder signpost (owner: architecture, wave 5 M2; creative round 2 "Wayfinder signpost at the path fork (Cliff /
 * Mill / Camp)"). A weathered timber post on the west verge of the path, between the camp and the mill turn, with
 * three arrow boards pointing at the cliff, the mill and the camp: cream painted planks with ink lettering and a dark
 * ink border, a little out of true. Two draws: the timber (wood toon, vertex colours, outlined) and the painted label
 * faces (one canvas atlas on a toon material, no outline). Footprint r 0.12.
 */
const SIGN_Z = 6.2;
const POST_H = 2.15;

const TARGETS: readonly { label: string; x: number; z: number; y: number; tilt: number }[] = [
  { label: 'CLIFF', x: -25, z: -12, y: 1.92, tilt: 0.04 },
  { label: 'MILL', x: WINDMILL_SITE.x, z: WINDMILL_SITE.z, y: 1.62, tilt: -0.05 },
  { label: 'CAMP', x: CAMP_SITE.x, z: CAMP_SITE.z, y: 1.32, tilt: 0.07 },
];

/** Atlas: one row per label (256 px high), cream paint, ink letters, a darker painted border. */
function labelAtlas(): Texture {
  const W = 1024;
  const H = 256;
  const canvas = document.createElement('canvas');
  canvas.width = W;
  canvas.height = H * TARGETS.length;
  const g = canvas.getContext('2d')!;
  TARGETS.forEach((t, i) => {
    const y0 = i * H;
    g.fillStyle = '#efe2bf';
    g.fillRect(0, y0, W, H);
    // weathered paint: a few warm streaks along the grain
    for (let k = 0; k < 14; k++) {
      g.fillStyle = k % 2 ? 'rgba(160,120,70,0.10)' : 'rgba(255,250,235,0.18)';
      g.fillRect(0, y0 + 12 + k * 17 + (k % 3) * 3, W, 5 + (k % 4));
    }
    g.strokeStyle = '#2a2118';
    g.lineWidth = 14;
    g.strokeRect(14, y0 + 14, W - 28, H - 28);
    g.fillStyle = '#2a2118';
    g.font = 'bold 150px "Trebuchet MS", "Arial Rounded MT Bold", Verdana, sans-serif';
    g.textAlign = 'center';
    g.textBaseline = 'middle';
    g.fillText(t.label, W * 0.5, y0 + H * 0.54);
  });
  return Texture.from(canvas);
}

/**
 * Watertight, smoothly beveled pentagonal arrow plank in XY, extruded along Z [-d/2, +d/2].
 * Rooted at `xStart` (embedded inside the post) with a flat shoulder at `xShoulder` and pointed tip at `xTip`.
 */
function buildArrowPlank(
  xStart: number,
  xShoulder: number,
  xTip: number,
  h: number,
  d: number,
  bevel: number,
): MeshBuilder {
  const hh = h * 0.5;
  const outer: [number, number][] = [
    [xStart, -hh],
    [xShoulder, -hh],
    [xTip, 0],
    [xShoulder, hh],
    [xStart, hh],
  ];
  const n = outer.length;
  // Inward-offset lines for each CCW edge, intersected at adjacent edges to form the flat face polygon Q
  const lines = outer.map((p0, i) => {
    const p1 = outer[(i + 1) % n];
    const ex = p1[0] - p0[0];
    const ey = p1[1] - p0[1];
    const len = Math.hypot(ex, ey) || 1;
    const nx = -ey / len;
    const ny = ex / len;
    return { nx, ny, c: nx * p0[0] + ny * p0[1] + bevel };
  });
  const inner: [number, number][] = outer.map((_, i) => {
    const a = lines[(i + n - 1) % n];
    const b = lines[i];
    const det = a.nx * b.ny - a.ny * b.nx;
    return [
      (a.c * b.ny - a.ny * b.c) / det,
      (a.nx * b.c - a.c * b.nx) / det,
    ];
  });

  const b = new MeshBuilder();
  const hz = d * 0.5;
  const zRings = [-hz, -hz + bevel, hz - bevel, hz];
  const polys = [inner, outer, outer, inner];
  const rings: number[][] = [];
  for (let r = 0; r < 4; r++) {
    const z = zRings[r];
    const poly = polys[r];
    const ring: number[] = [];
    for (let i = 0; i < n; i++) {
      ring.push(b.addVertex(poly[i][0], poly[i][1], z, 0, 0, 1, 0, 0));
    }
    rings.push(ring);
  }
  // Back cap (-Z) and front cap (+Z)
  for (let i = 1; i < n - 1; i++) {
    b.triangle(rings[0][0], rings[0][i + 1], rings[0][i]);
    b.triangle(rings[3][0], rings[3][i], rings[3][i + 1]);
  }
  // Bevel & perimeter side walls
  for (let r = 0; r < 3; r++) {
    for (let i = 0; i < n; i++) {
      const next = (i + 1) % n;
      b.quad(rings[r][i], rings[r][next], rings[r + 1][next], rings[r + 1][i]);
    }
  }
  b.computeNormals({ mode: 'smooth' });
  return b;
}

/** An arrow board with mortised mounting cleat & pegs, rooted inside the post (xStart = -0.02 .. xTip). */
function arrowBoard(xStart: number, xShoulder: number, xTip: number, h: number, d: number, seed: number): MeshBuilder {
  const plank = gu(buildArrowPlank(xStart, xShoulder, xTip, h, d, 0.01).setColor(0x8a6a48), seed);
  const out = new MeshBuilder().append(plank);
  // Handcrafted timber cleat & peg bolts at the post-to-plank joint (x 0.055 .. 0.105)
  const cleat = gu(bevelBox(0.055, h * 0.72, 0.012, { bevel: 0.004, segments: 1 }).setColor(0x4c3320), seed + 30);
  out.append(cleat, { position: [0.082, 0, d * 0.5 + 0.004] });
  out.append(cleat, { position: [0.082, 0, -(d * 0.5 + 0.004)] });
  const peg = gu(bevelBox(0.018, 0.018, d + 0.024, { bevel: 0.005, segments: 1 }).setColor(0x362417), seed + 60);
  out.append(peg, { position: [0.082, h * 0.22, 0] });
  out.append(peg, { position: [0.082, -h * 0.22, 0] });
  return out;
}

export function buildSignpost(parent: Container3D, collect: ToonMaterial[]): Container3D {
  const x = pathCenterX(SIGN_Z) - 1.65;
  const y = sampleMeadowHeight(x, SIGN_Z);
  const root = new Container3D({ label: 'signpost', position: { x, y, z: SIGN_Z }, parent });
  // Unified post-lean frame: every timber piece and label shares the post's local (0, y, 0) axis
  const postGroup = new Container3D({ label: 'signpost-post', rotation: { x: 0.02, y: 0, z: -0.025 }, parent: root });

  const wood = new MeshBuilder();
  // Main upright timber post (extends -0.35 m into ground)
  wood.append(gu(bevelBox(0.14, POST_H + 0.35, 0.14, { bevel: 0.02, segments: 1, jitter: 0.004, seed: 3 }).setColor(0x6e4a2f), 3), {
    position: [0, (POST_H + 0.35) / 2 - 0.35, 0],
  });
  // Grounded plinth collar & stepped chamfer at the post foot
  wood.append(gu(bevelBox(0.23, 0.22, 0.23, { bevel: 0.02, segments: 1 }).setColor(0x4a311e), 5), {
    position: [0, 0.01, 0],
  });
  wood.append(gu(bevelBox(0.18, 0.08, 0.18, { bevel: 0.015, segments: 1 }).setColor(0x5a3c26), 6), {
    position: [0, 0.14, 0],
  });
  // Centered two-tier weathered timber cap on top of the post
  wood.append(gu(bevelBox(0.205, 0.055, 0.205, { bevel: 0.015, segments: 1 }).setColor(0x5a3c26), 7), {
    position: [0, POST_H + 0.02, 0],
  });
  wood.append(gu(bevelBox(0.145, 0.028, 0.145, { bevel: 0.01, segments: 1 }).setColor(0x4c3320), 8), {
    position: [0, POST_H + 0.055, 0],
  });

  const labels = new MeshBuilder();
  const X_START = -0.02;
  const X_SHOULDER = 0.82;
  const X_TIP = 1.0;
  const BOARD_H = 0.2;
  const BOARD_D = 0.048;

  TARGETS.forEach((t, i) => {
    const yaw = Math.atan2(-(t.z - SIGN_Z), t.x - x); // +x of the board -> the target
    const tf = { position: [0, t.y, 0] as [number, number, number], rotation: [0, yaw, t.tilt] as [number, number, number] };
    wood.append(arrowBoard(X_START, X_SHOULDER, X_TIP, BOARD_H, BOARD_D, 20 + i), tf);

    // Flush painted label faces on both sides inside the flat beveled face (u 0..1 along the plank, v = atlas row)
    const v0 = i / TARGETS.length;
    const v1 = (i + 1) / TARGETS.length;
    const face = new MeshBuilder();
    const x0 = 0.118;
    const x1 = X_SHOULDER - 0.018;
    const hh = BOARD_H * 0.4;
    for (const side of [1, -1]) {
      const zf = side * (BOARD_D / 2 + 0.0015);
      const n: [number, number, number] = [0, 0, side];
      // the back face reads mirrored: flip u so its letters read right from that side
      const uA = side > 0 ? 0 : 1;
      const uB = side > 0 ? 1 : 0;
      const a = face.vertex([x0, -hh, zf], n, [uA, v1 - 0.004]);
      const b = face.vertex([x1, -hh, zf], n, [uB, v1 - 0.004]);
      const c = face.vertex([x1, hh, zf], n, [uB, v0 + 0.004]);
      const d = face.vertex([x0, hh, zf], n, [uA, v0 + 0.004]);
      if (side > 0) face.triangle(a, b, c).triangle(a, c, d);
      else face.triangle(a, c, b).triangle(a, d, c);
    }
    labels.append(face, tf);
  });

  const useSliceWood = sliceWood();
  const woodMat = (useSliceWood ? archTry('signpost', makeArchSignpostWood) : null) ?? makeToon('wood', { vertexColors: true, collect, label: 'signpost-wood' });
  new Mesh3D({ geometry: wood.toGeometry(), material: woodMat, castShadow: true, label: 'signpost-wood', parent: postGroup });
  const atlas = labelAtlas();
  // slice (r2): the painted faces on PBR with a faint grain bump (archProps.ts); toon otherwise or on failure
  const labelMat =
    (useSliceWood ? archTry('signpost labels', () => makeArchSignLabels(atlas)) : null) ??
    makeToon('wood', { texture: atlas, color: 0xffffff, outline: false, collect, label: 'signpost-labels' });
  new Mesh3D({ geometry: labels.toGeometry(), material: labelMat, castShadow: false, label: 'signpost-labels', parent: postGroup });
  return root;
}
