import { Container3D, Geometry3D, Mesh3D, type ShaderBit } from '@pixi/3d';
import { MeshBuilder, icosphere } from '../../../geometry/kit/index.ts';
import { makeToon } from '../../../look/materials';
import { inkMaskBit, registerInkMaskMaterial } from '../../../look/inkMask';
import { POST, lin } from '../../../look/palette';
import { FORD_STONES } from '../foliage/pathStones';
import { LIFE_ON, onLifeFallback } from '../life/lifeFlag';
import { SIM2B } from '../life/sim2bFlag';
import { groundY, STEP, type Course } from './course';
import { reedPerches } from './reeds';

/**
 * Dragonflies (owner: stream, wave 5 round 4). Five of them hover and dart around the stream bends and the ford, each a
 * pure function of the look clock (a frozen capture always shows the same pose).
 *
 * - ONE dynamic toon mesh for all five (bodies and wings), one draw, no outline pass, no shadow. The CPU rewrites 2 100
 *   vertices and their normals each frame. A dynamic geometry is never frustum-culled.
 * - The pen line is drawn in the shader (`streamFlyBit`), in colour and in the ink pictures: a view-angle silhouette line on
 *   the body, and the dark ring of each wing in the ink colour. (An inverted-hull outline pass would cost a second draw.)
 *   The vertex `uv.x` is the part class: 0 body, 1 wing ring, 2 wing membrane.
 * - Motion: hover-and-dart. A fly hovers near a waypoint (small wobble, turns to face the next one), then darts to it in
 *   the last 0.35-3 s of its segment (set by the distance, about 5 m/s). Waypoints are a hash of (fly, k) in COURSE
 *   coordinates: a few metres along the stream and across the water plus 0.4 m of bank, 0.5-1.4 m over the ground, so a
 *   fly stays over the water and never meets a wall or a trunk. The wing beat is 7 Hz, fore and hind pairs in antiphase.
 */

const FLIES = 5;
/** Scale of the whole fly (template is about 0.6 m long before it). */
const SCALE = 0.85;
/** Hover time of one segment, s (min + hash * span). */
const SEG_MIN = 2.2;
const SEG_SPAN = 1.3;
/** The dart to the next waypoint flies at about this speed (m/s, mean), but takes at least DART_MIN seconds and at most 60 % of a segment. */
const DART_SPEED = 5;
const DART_MIN = 0.35;
/** Wing beat, Hz, and half the stroke, rad. */
const BEAT = 7;
const STROKE = 0.6;
/** Waypoint range along the stream (+-, m) and the bank margin beside the water (m). */
const ALONG = 3.2;
const MARGIN = 0.4;
/** Chance that a waypoint is a perch (a flies with a reed head or a ford stone within PERCH_R metres of its anchor), and the
 * sitting time factor. A perching fly sits with its wings out and still, then darts away. */
const PERCH_P = 0.4;
const PERCH_R = 7;
const PERCH_SIT = 1.6;
/** The thorax sits 0.17 (template) * SCALE metres ahead of the body origin; a perched fly puts it over the perch point. */
const THORAX = 0.17 * SCALE;

interface Palette {
  body: number;
  band: number;
  eye: number;
}
const PALETTES: Palette[] = [
  { body: 0x2f8fd8, band: 0x16467c, eye: 0x6fe0ff }, // azure
  { body: 0x2fbf6e, band: 0x12603a, eye: 0xd2ff5e }, // emerald
  { body: 0xdc3f3a, band: 0x7a1a1c, eye: 0xffb25a }, // ruby
  { body: 0xeaa828, band: 0x8a5614, eye: 0xfff2a8 }, // amber
  { body: 0x8c5cdc, band: 0x432884, eye: 0xe8bcff }, // violet
];
const RING = 0x2a2740;
const MEMBRANE = 0xeaf7ff;

/** Integer hash to [0, 1). */
function hash(a: number, b: number, c = 0): number {
  let h = (Math.imul(a + 1, 0x9e3779b1) ^ Math.imul(b + 7, 0x85ebca6b) ^ Math.imul(c + 13, 0xc2b2ae35)) >>> 0;
  h = Math.imul(h ^ (h >>> 15), 0x2c1b3c6d) >>> 0;
  h = Math.imul(h ^ (h >>> 12), 0x297a2d39) >>> 0;
  return ((h ^ (h >>> 15)) >>> 0) / 4294967296;
}

const sstep = (e0: number, e1: number, x: number) => {
  const t = Math.min(1, Math.max(0, (x - e0) / (e1 - e0)));
  return t * t * (3 - 2 * t);
};

/**
 * Pen line and membrane for the fly mesh (all in the fragment). `input.vUV.x`: 0 body, 1 wing ring, 2 wing membrane.
 * The body gets a silhouette line from the view angle (width from fwidth, so it stays ~2 px), the ring is written in the ink
 * colour, the membrane is kept pale.
 */
const streamFlyBit: ShaderBit = {
  name: 'streamFly',
  bindings: { material: { fyInk: 'vec4<f32>' } },
  gpu: {
    fragment: {
      material: /* wgsl */ `
  var fyLine: f32 = 0.0;
  var fyRing: f32 = 0.0;
  var fyFill: f32 = 0.0;
  var fyInkW: f32 = 0.0;
  {
    let fyV = normalize(camera.uCameraPosition.xyz - input.vPosition);
    let fyN = normalize(input.vNormal);
    let fyE = 1.0 - abs(dot(fyN, fyV));
    // fwidth before any branch
    let fyW = max(fwidth(fyE), 0.00001);
    let fyK = input.vUV.x;
    fyRing = step(0.5, fyK) * (1.0 - step(1.5, fyK));
    fyFill = step(1.5, fyK);
    // 0 in a colour picture, 1 in an ink picture (presets 2 and 3)
    fyInkW = inkMaskAt(input.vPosition);
    fyLine = (1.0 - step(0.5, fyK)) * (1.0 - smoothstep(0.0, 1.0, (0.84 - fyE) / (fyW * 2.4)));
  }
`,
      end: /* wgsl */ `
  finalColor = mix(finalColor, max(finalColor, vec3<f32>(0.72, 0.84, 0.88)), fyFill);
  // the pen is the project's espresso ink; the wing ring is softer in a colour picture and pure black in an ink picture
  let fyCol = mix(material.fyInk.rgb, vec3<f32>(0.0), fyInkW);
  finalColor = mix(finalColor, fyCol, max(fyLine, fyRing * mix(0.7, 0.96, fyInkW)));
`,
    },
  },
};

/** A tube along +z: rings of (z, radius), `sides` vertices each; each band gets its own rings so the colour edge is hard. */
function tube(b: MeshBuilder, bands: { z0: number; r0: number; z1: number; r1: number; color: number }[], sides: number): void {
  for (let k = 0; k < bands.length; k++) {
    const { z0, r0, z1, r1, color } = bands[k];
    const a0 = b.vertexCount;
    for (let i = 0; i < sides; i++) {
      const a = (i / sides) * Math.PI * 2;
      const c = Math.cos(a);
      const s = Math.sin(a);
      b.addVertex(c * r0, s * r0, z0, c, s, 0, 0, 0, color);
    }
    const a1 = b.vertexCount;
    for (let i = 0; i < sides; i++) {
      const a = (i / sides) * Math.PI * 2;
      const c = Math.cos(a);
      const s = Math.sin(a);
      b.addVertex(c * r1, s * r1, z1, c, s, 0, 0, 0, color);
    }
    for (let i = 0; i < sides; i++) {
      const j = (i + 1) % sides;
      // outward-facing for a tube whose z shrinks toward the tail (z0 > z1)
      b.quad(a0 + i, a1 + i, a1 + j, a0 + j);
    }
  }
}

/** One fly's body, local frame: x right, y up, z forward (the nose). Returns the builder. */
function bodyTemplate(p: Palette): MeshBuilder {
  const b = new MeshBuilder();
  const ball = (x: number, y: number, z: number, rx: number, ry: number, rz: number, color: number, detail = 1) => {
    b.append(icosphere(1, detail), { position: [x, y, z], scale: [rx, ry, rz] }, { color });
  };
  ball(0, 0.0, 0.3, 0.056, 0.05, 0.052, p.body); // head
  ball(0.038, 0.014, 0.318, 0.036, 0.036, 0.036, p.eye); // eyes
  ball(-0.038, 0.014, 0.318, 0.036, 0.036, 0.036, p.eye);
  ball(0, 0.02, 0.17, 0.06, 0.064, 0.088, p.body); // thorax
  // abdomen: five bands from the thorax to the tail tip, alternating body / band colour, tapering
  const z = [0.11, 0.03, -0.05, -0.13, -0.21, -0.29];
  const r = [0.036, 0.032, 0.028, 0.025, 0.022, 0.015];
  const bands = [];
  for (let k = 0; k < 5; k++) bands.push({ z0: z[k], r0: r[k], z1: z[k + 1], r1: r[k + 1], color: k % 2 === 0 ? p.body : p.band });
  tube(b, bands, 8);
  return b;
}

/** Wing outline in wing-local (u outward, v forward), a right wing; the fore wing is a little narrower than the hind. */
const WING_FORE: [number, number][] = [
  [0.0, 0.012], [0.07, 0.034], [0.18, 0.03], [0.255, 0.014], [0.25, -0.006], [0.18, -0.024], [0.08, -0.04], [0.0, -0.03],
];
const WING_HIND: [number, number][] = [
  [0.0, 0.01], [0.06, 0.03], [0.16, 0.034], [0.24, 0.016], [0.235, -0.01], [0.17, -0.034], [0.08, -0.058], [0.0, -0.04],
];

/** Vertices per wing: 8 outer + 8 inner (the dark ring), 1 centre + 8 fill (the membrane). The first 16 are the ring. */
const WING_VERTS = 8 + 8 + 1 + 8;
const WING_RING = 16;
/** Wing size over the templates above: a long, broad wing reads at ten metres and in the ink pictures. */
const WU = 1.6;
const WV = 1.4;
/** Where the inner outline of the ring sits (1 = the outer outline): a thin pen line, not a thick frame. */
const RING_IN = 0.9;

interface Wing {
  /** First vertex in the mesh. */
  v0: number;
  /** Local points (u, v) of each of the wing's vertices, hinge at the origin. */
  pts: Float32Array;
  /** +1 right, -1 left. */
  side: number;
  /** Hinge (x, y, z) in the body frame. */
  hx: number;
  hy: number;
  hz: number;
  /** Beat phase offset (0 fore, pi hind). */
  ph: number;
}

function addWing(b: MeshBuilder, poly0: [number, number][], side: number, hx: number, hy: number, hz: number): Float32Array {
  const poly = poly0.map(([u, v]) => [u * WU, v * WV] as [number, number]);
  const n = poly.length;
  let cu = 0;
  let cv = 0;
  for (const [u, v] of poly) {
    cu += u;
    cv += v;
  }
  cu /= n;
  cv /= n;
  const pts = new Float32Array(WING_VERTS * 2);
  let q = 0;
  const put = (u: number, v: number, color: number) => {
    pts[q * 2] = u;
    pts[q * 2 + 1] = v;
    q++;
    return b.addVertex(hx + side * u, hy, hz + v, 0, 1, 0, 0, 0, color);
  };
  const outer: number[] = [];
  const inner: number[] = [];
  for (const [u, v] of poly) outer.push(put(u, v, RING));
  for (const [u, v] of poly) inner.push(put(cu + (u - cu) * RING_IN, cv + (v - cv) * RING_IN, RING));
  const centre = put(cu, cv, MEMBRANE);
  const fill: number[] = [];
  for (const [u, v] of poly) fill.push(put(cu + (u - cu) * RING_IN, cv + (v - cv) * RING_IN, MEMBRANE));
  for (let i = 0; i < n; i++) {
    const j = (i + 1) % n;
    b.quad(outer[i], outer[j], inner[j], inner[i]);
    b.triangle(centre, fill[i], fill[j]);
  }
  return pts;
}

export interface DragonfliesHandles {
  root: Container3D;
  update(time: number): void;
  /** After the last update, per fly: x, y, z, yaw, tau (0..1 in its segment), k (segment index), dart (0..1), perched (0..1). For the harness. */
  centres: number[][];
  /** Waypoint k of fly i (x, y, z). For the harness. */
  waypoint(i: number, k: number): number[];
}

interface Fly {
  /** Arc length of the fly's anchor on the course, m. */
  s0: number;
  /** Perch sites near the anchor (x, y, z): cattail tips and the tops of the ford stones. */
  sites: number[][];
  /** Cached segment (index and start time) for the waypoint walk. */
  k: number;
  t0: number;
  bodyV0: number;
  bodyVerts: number;
  wings: Wing[];
}

export function buildDragonflies(parent: Container3D, course: Course): DragonfliesHandles {
  const root = new Container3D({ label: 'meadow-stream-dragonflies', parent });
  if (LIFE_ON && SIM2B.on) {
    root.visible = false;
    onLifeFallback(() => {
      root.visible = true;
    });
  }

  // anchors (arc lengths): four bends along the course (clear of the basin and of the lip run-out) and the ford
  const secs = course.sections;
  const sMax = course.length - 14;
  const anchors: number[] = [14, 27, 41, 56].map((s) => Math.min(s, sMax));
  if (FORD_STONES.length > 0) {
    let fx = 0;
    let fz = 0;
    for (const st of FORD_STONES) {
      fx += st.x;
      fz += st.z;
    }
    fx /= FORD_STONES.length;
    fz /= FORD_STONES.length;
    let best = secs[0];
    for (const c of secs) if (Math.hypot(c.x - fx, c.z - fz) < Math.hypot(best.x - fx, best.z - fz)) best = c;
    anchors.push(Math.min(best.s, sMax));
  } else anchors.push(Math.min(34, sMax));

  const mb = new MeshBuilder();
  const flies: Fly[] = [];
  const templates: Float32Array[] = []; // per fly: the body template positions and normals (local)
  const templateN: Float32Array[] = [];
  for (let i = 0; i < FLIES; i++) {
    const tpl = bodyTemplate(PALETTES[i % PALETTES.length]);
    const arr = tpl.toArrays();
    templates.push(arr.positions);
    templateN.push(arr.normals);
    const bodyV0 = mb.vertexCount;
    mb.append(tpl);
    const wings: Wing[] = [];
    // hinges: fore pair at z 0.2, hind pair at z 0.12 (slightly lower)
    for (const [poly, hz, hy, ph] of [
      [WING_FORE, 0.2, 0.07, 0],
      [WING_HIND, 0.12, 0.064, Math.PI],
    ] as [[number, number][], number, number, number][]) {
      for (const side of [1, -1]) {
        const v0 = mb.vertexCount;
        const pts = addWing(mb, poly, side, side * 0.03, hy, hz);
        wings.push({ v0, pts, side, hx: side * 0.03, hy, hz, ph });
      }
    }
    flies.push({ s0: anchors[i % anchors.length], sites: [], k: 0, t0: 0, bodyV0, bodyVerts: arr.positions.length / 3, wings });
  }

  // perch sites per fly: the cattail tips and the ford stone tops within PERCH_R of the fly's anchor
  for (const f of flies) {
    const c = secs[Math.min(secs.length - 1, Math.max(0, Math.round((f.s0 - secs[0].s) / STEP)))];
    for (const r of reedPerches) if (Math.hypot(r[0] - c.x, r[2] - c.z) < PERCH_R) f.sites.push(r);
    for (const st of FORD_STONES) if (Math.hypot(st.x - c.x, st.z - c.z) < PERCH_R) f.sites.push([st.x, st.topY, st.z]);
  }

  // geometry: dynamic, float normals (they are rewritten every frame). uv.x = part class (see streamFlyBit)
  const arr = mb.toArrays();
  arr.uvs.fill(0);
  for (const f of flies) {
    for (const w of f.wings) {
      for (let q = 0; q < WING_VERTS; q++) arr.uvs[(w.v0 + q) * 2] = q < WING_RING ? 1 : 2;
    }
  }
  const geo = new Geometry3D({
    positions: arr.positions,
    normals: arr.normals,
    uvs: arr.uvs,
    colors: arr.colors,
    indices: arr.indices,
    dynamic: true,
    quantizeNormals: false,
  });
  const pos = geo.attributes.aPosition.buffer.data as Float32Array;
  const nrm = geo.attributes.aNormal.buffer.data as Float32Array;

  const mat = makeToon('creature', {
    vertexColors: true,
    doubleSided: true,
    outline: false,
    extraBits: [streamFlyBit, inkMaskBit],
    label: 'meadow-stream-dragonflies',
  });
  registerInkMaskMaterial(mat);
  const ink = lin(POST.outlineColor);
  mat.data.fyInk = new Float32Array([ink[0], ink[1], ink[2], 0]);
  mat.update();
  new Mesh3D({ geometry: geo, material: mat, castShadow: false, receiveShadow: false, label: 'meadow-stream-dragonflies', parent: root });

  /** Waypoint k of fly i, in course coordinates: along the stream, across the water plus the bank margin, over the ground. */
  /** Is waypoint k of fly i a perch? With one site only, a second perch in a row would be the same spot, so it is a hover. */
  const isPerch = (i: number, k: number): boolean => {
    const n = flies[i].sites.length;
    if (n === 0 || k < 1 || hash(i, k, 7) >= PERCH_P) return false;
    return n > 1 || !isPerch(i, k - 1);
  };
  /** The site of perch k: never the site of perch k - 1 (a fly that sat on a tip moves to another one). */
  const siteIdx = (i: number, k: number): number => {
    const n = flies[i].sites.length;
    const s = Math.min(n - 1, Math.floor(hash(i, k, 8) * n));
    return n > 1 && isPerch(i, k - 1) && s === siteIdx(i, k - 1) ? (s + 1) % n : s;
  };
  const way = (i: number, k: number, out: number[]) => {
    const f = flies[i];
    out[3] = 0;
    if (isPerch(i, k)) {
      // a perch: the fly sits on the site (body centre 0.07 m above the surface)
      const site = f.sites[siteIdx(i, k)];
      out[0] = site[0];
      out[1] = site[1] + 0.07;
      out[2] = site[2];
      out[3] = 1;
      return;
    }
    const s = Math.min(sMax, Math.max(3, f.s0 + (hash(i, k, 1) * 2 - 1) * ALONG));
    const c = secs[Math.min(secs.length - 1, Math.max(0, Math.round((s - secs[0].s) / STEP)))];
    const across = (hash(i, k, 2) * 2 - 1) * (c.w * 0.5 + MARGIN);
    const x = c.x + c.nx * across;
    const z = c.z + c.nz * across;
    out[0] = x;
    out[1] = groundY(x, z) + 0.5 + 0.9 * hash(i, k, 3);
    out[2] = z;
  };
  const dur = (i: number, k: number) => (SEG_MIN + SEG_SPAN * hash(i, k, 4)) * (isPerch(i, k) ? PERCH_SIT : 1);

  const pa: number[] = [0, 0, 0, 0];
  const pb: number[] = [0, 0, 0, 0];
  const wa: number[] = [0, 0, 0, 0];
  const wb: number[] = [0, 0, 0, 0];
  /** Heading of the fly in segment k (from waypoint k to k + 1); a fixed hash heading if the two points coincide. */
  const head = (i: number, k: number): number => {
    way(i, k, wa);
    way(i, k + 1, wb);
    const dx = wb[0] - wa[0];
    const dz = wb[2] - wa[2];
    return dx * dx + dz * dz < 0.0025 ? (hash(i, k, 9) * 2 - 1) * Math.PI : Math.atan2(dx, dz);
  };

  function pose(i: number, time: number) {
    const f = flies[i];
    // walk to the segment that holds `time` (the cache restarts when the clock jumps back)
    if (time < f.t0) {
      f.k = 0;
      f.t0 = 0;
    }
    let guard = 0;
    while (time >= f.t0 + dur(i, f.k) && guard++ < 4000) {
      f.t0 += dur(i, f.k);
      f.k++;
    }
    const T = dur(i, f.k);
    const tau = (time - f.t0) / T;
    way(i, f.k, pa);
    way(i, f.k + 1, pb);
    // the dart takes a distance-based part of the segment (a long dart is not faster than DART_SPEED on average)
    const DART = Math.min(0.6, Math.max(DART_MIN, Math.hypot(pb[0] - pa[0], pb[2] - pa[2], pb[1] - pa[1]) / DART_SPEED) / T);
    // heading toward the next waypoint (turns over the first 55 % of the segment from the previous heading)
    const yawCur = head(i, f.k);
    const yawPrev = head(i, f.k - 1);
    let dy = yawCur - yawPrev;
    dy -= Math.PI * 2 * Math.round(dy / (Math.PI * 2));
    // a fly that sits keeps the heading it landed with and turns to its next heading from 0.9 s before it lifts off to the end
    // of the dart (the largest turn, 180 deg, then stays near 0.063 rad per frame at 60 Hz)
    const turn = pa[3] === 1 ? sstep(1 - DART - 0.9 / T, 1, tau) : sstep(0.0, 0.55, tau);
    const yaw = yawPrev + dy * turn;
    // dart: eased glide to the next waypoint in the last DART of the segment
    const u = sstep(1 - DART, 1, tau);
    // the hover wobble is full at both ends of the dart and fades out in its middle, so it is continuous at a waypoint
    const dp = Math.min(1, Math.max(0, (tau - (1 - DART)) / DART));
    const dart = Math.sin(Math.PI * dp);
    // perching: pr = 1 while the fly sits (start waypoint perched until the dart, end waypoint perched at its end); the wobble
    // and the wing beat die away into a perch and start again when it leaves
    const pr = (1 - u) * pa[3] + u * pb[3];
    const wob = (1 - dart) * (1 - pr);
    const flap = Math.max(1 - pr, dart);
    const sp = time * 6.28318;
    // a perched fly sits with its thorax (0.145 m ahead of the body origin) over the perch point, so the origin moves back
    const back = THORAX * pr;
    const x = pa[0] + (pb[0] - pa[0]) * u + 0.07 * wob * Math.sin(sp * 0.9 + i) - Math.sin(yaw) * back;
    const y = pa[1] + (pb[1] - pa[1]) * u + 0.06 * wob * Math.sin(sp * 1.3 + i * 2.1);
    const z = pa[2] + (pb[2] - pa[2]) * u + 0.07 * wob * Math.cos(sp * 0.8 + i * 1.7) - Math.cos(yaw) * back;
    // pitch: nose down in the dart (and a little in the hover), roll into the turn
    const pitch = -0.1 - 0.32 * dart + 0.22 * pr;
    const roll = 0.18 * dy * (sstep(0, 0.18, tau) * (1 - sstep(0.18, 0.55, tau))) * (1 - pr) + 0.05 * Math.sin(sp * 0.7 + i) * (1 - pr);
    return { x, y, z, yaw, pitch, roll, dart, tau, k: f.k, pr, flap };
  }

  const centres: number[][] = [];

  function isChainVisible(): boolean {
    let cur: Container3D | null = root;
    while (cur) {
      if (!cur.visible) return false;
      cur = cur.parent;
    }
    return true;
  }

  function update(time: number): void {
    if (!root.visible || !isChainVisible()) return;
    for (let i = 0; i < FLIES; i++) {
      const f = flies[i];
      const { x, y, z, yaw, pitch, roll, dart, tau, k, pr, flap } = pose(i, time);
      centres[i] = [x, y, z, yaw, tau, k, dart, pr];
      // body frame: R = Ry(yaw) * Rx(pitch) * Rz(roll); local z is the nose, a negative pitch is nose down
      const cy = Math.cos(yaw);
      const sy = Math.sin(yaw);
      const cp = Math.cos(pitch);
      const sp = Math.sin(pitch);
      const cr = Math.cos(roll);
      const sr = Math.sin(roll);
      // Rz(roll): (lx cr - ly sr, lx sr + ly cr, lz)
      // Rx(pitch): (x, y cp + z sp, -y sp + z cp)   (positive pitch raises the nose: z toward +y)
      // Ry(yaw): (x cy + z sy, y, -x sy + z cy)
      const xf = (lx: number, ly: number, lz: number, out: Float32Array, o: number, atPos: boolean) => {
        const ax = lx * cr - ly * sr;
        const ay = lx * sr + ly * cr;
        const az = lz;
        const by = ay * cp + az * sp;
        const bz = -ay * sp + az * cp;
        const rx = ax * cy + bz * sy;
        const rz = -ax * sy + bz * cy;
        if (atPos) {
          out[o] = x + rx * SCALE;
          out[o + 1] = y + by * SCALE;
          out[o + 2] = z + rz * SCALE;
        } else {
          out[o] = rx;
          out[o + 1] = by;
          out[o + 2] = rz;
        }
      };
      // body
      const tp = templates[i];
      const tn = templateN[i];
      for (let v = 0; v < f.bodyVerts; v++) {
        const o = (f.bodyV0 + v) * 3;
        xf(tp[v * 3], tp[v * 3 + 1], tp[v * 3 + 2], pos, o, true);
        xf(tn[v * 3], tn[v * 3 + 1], tn[v * 3 + 2], nrm, o, false);
      }
      // wings: rotate about the body z axis through the hinge; the beat is 7 Hz, the hind pair in antiphase, a little wider
      // in the dart
      for (const w of f.wings) {
        const amp = STROKE * (1 + 0.25 * dart) * flap;
        const phi = 0.12 - 0.09 * pr + amp * Math.sin(time * BEAT * 6.28318 + w.ph + i * 1.3);
        const cph = Math.cos(phi);
        const sph = Math.sin(phi);
        for (let q = 0; q < WING_VERTS; q++) {
          const u = w.pts[q * 2];
          const v = w.pts[q * 2 + 1];
          // the wing plane lies along x (outward = side * u) and z; raise the tip by phi about the z axis
          const lx = w.hx + w.side * u * cph;
          const ly = w.hy + u * sph;
          const lz = w.hz + v;
          const o = (w.v0 + q) * 3;
          xf(lx, ly, lz, pos, o, true);
          // normal: the up axis tilted by the same rotation
          xf(-w.side * sph, cph, 0, nrm, o, false);
        }
      }
    }
    geo.attributes.aPosition.buffer.update();
    geo.attributes.aNormal.buffer.update();
  }

  update(0);
  const handles: DragonfliesHandles = {
    root,
    update,
    centres,
    waypoint(i, k) {
      const o = [0, 0, 0, 0];
      way(i, k, o);
      return o;
    },
  };
  // harness hook (the captures place the camera next to a fly)
  (globalThis as { __dragonflies?: DragonfliesHandles }).__dragonflies = handles;
  return handles;
}
