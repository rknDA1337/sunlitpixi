import { sampleMeadowHeight } from '../../Heightfield';
import { rimRadius } from '../foliage/islandRim';
import { SPRING_WATER_R } from '../foliage/springBasin';
import { SPRING_SITE, STREAM_COURSE } from '../layout';

/**
 * The stream course, resampled (owner: stream, wave 5). `STREAM_COURSE` (layout.ts) is a 2 m polyline of
 * {x, z, w}; this module turns it into a smooth centre line with a section every `STEP` metres: position, full width,
 * arc length and the tangent / left normal in the xz plane. The first section sits on the edge of the basin's water
 * disc (so the two waters meet without overlapping), the last sections run `TAIL` metres past the rim lip (the ribbon
 * clips them against the rim, see ribbon.ts).
 */

export const STEP = 0.5;
/** Metres the centre line is extended past the last point (the rim lip), straight on. */
const TAIL = 8;

export interface Section {
  x: number;
  z: number;
  /** Full water width, m. */
  w: number;
  /** Arc length from the basin, m. */
  s: number;
  /** Unit tangent (flow direction) in xz. */
  tx: number;
  tz: number;
  /** Unit left normal (-tz, tx). */
  nx: number;
  nz: number;
}

export interface Course {
  sections: Section[];
  /** Arc length of the unextended course, m. */
  length: number;
}

interface Ctrl {
  x: number;
  z: number;
  w: number;
}

function catmull(p0: number, p1: number, p2: number, p3: number, t: number): number {
  const t2 = t * t;
  const t3 = t2 * t;
  return 0.5 * (2 * p1 + (-p0 + p2) * t + (2 * p0 - 5 * p1 + 4 * p2 - p3) * t2 + (-p0 + 3 * p1 - 3 * p2 + p3) * t3);
}

export function buildCourse(): Course {
  const pts: Ctrl[] = STREAM_COURSE.map((p) => ({ x: p.x, z: p.z, w: p.w }));
  // start on the edge of the basin water disc, along the bearing of the first course point
  const dx0 = pts[0].x - SPRING_SITE.x;
  const dz0 = pts[0].z - SPRING_SITE.z;
  const l0 = Math.hypot(dx0, dz0) || 1;
  pts[0] = { x: SPRING_SITE.x + (dx0 / l0) * SPRING_WATER_R, z: SPRING_SITE.z + (dz0 / l0) * SPRING_WATER_R, w: pts[0].w };
  const n = pts.length;
  // straight tail past the lip
  const ex = pts[n - 1].x - pts[n - 2].x;
  const ez = pts[n - 1].z - pts[n - 2].z;
  const el = Math.hypot(ex, ez) || 1;
  const baseLen = polyLen(pts);
  for (let k = 1; k <= Math.ceil(TAIL / 2) + 1; k++) {
    pts.push({ x: pts[n - 1].x + (ex / el) * 2 * k, z: pts[n - 1].z + (ez / el) * 2 * k, w: pts[n - 1].w });
  }
  // dense Catmull-Rom
  const dense: Ctrl[] = [];
  const SUB = 12;
  for (let i = 0; i < pts.length - 1; i++) {
    const p0 = pts[Math.max(i - 1, 0)];
    const p1 = pts[i];
    const p2 = pts[i + 1];
    const p3 = pts[Math.min(i + 2, pts.length - 1)];
    for (let k = 0; k < SUB; k++) {
      const t = k / SUB;
      dense.push({ x: catmull(p0.x, p1.x, p2.x, p3.x, t), z: catmull(p0.z, p1.z, p2.z, p3.z, t), w: catmull(p0.w, p1.w, p2.w, p3.w, t) });
    }
  }
  dense.push(pts[pts.length - 1]);
  // arc length
  const cum: number[] = [0];
  for (let i = 1; i < dense.length; i++) cum.push(cum[i - 1] + Math.hypot(dense[i].x - dense[i - 1].x, dense[i].z - dense[i - 1].z));
  const total = cum[cum.length - 1];
  const sections: Section[] = [];
  let j = 0;
  for (let s = 0; s <= total + 1e-6; s += STEP) {
    while (j < dense.length - 2 && cum[j + 1] < s) j++;
    const seg = cum[j + 1] - cum[j] || 1;
    const t = Math.min(1, Math.max(0, (s - cum[j]) / seg));
    sections.push({
      x: dense[j].x + (dense[j + 1].x - dense[j].x) * t,
      z: dense[j].z + (dense[j + 1].z - dense[j].z) * t,
      w: dense[j].w + (dense[j + 1].w - dense[j].w) * t,
      s,
      tx: 0,
      tz: 0,
      nx: 0,
      nz: 0,
    });
  }
  for (let i = 0; i < sections.length; i++) {
    const a = sections[Math.max(0, i - 1)];
    const b = sections[Math.min(sections.length - 1, i + 1)];
    const tl = Math.hypot(b.x - a.x, b.z - a.z) || 1;
    sections[i].tx = (b.x - a.x) / tl;
    sections[i].tz = (b.z - a.z) / tl;
    sections[i].nx = -sections[i].tz;
    sections[i].nz = sections[i].tx;
  }
  return { sections, length: baseLen };
}

function polyLen(p: readonly Ctrl[]): number {
  let l = 0;
  for (let i = 1; i < p.length; i++) l += Math.hypot(p[i].x - p[i - 1].x, p[i].z - p[i - 1].z);
  return l;
}

/** True while (x, z) is on the island (inside the rim on the generated S/E arc; the course only uses that arc). */
export function insideRim(x: number, z: number): boolean {
  return Math.hypot(x, z) < rimRadius(Math.atan2(z, x));
}

/** Terrain surface height (the terrain mesh vertices sample the same function; cells are 0.6 m). */
export function groundY(x: number, z: number): number {
  return sampleMeadowHeight(x, z);
}
