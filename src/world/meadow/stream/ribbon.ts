import { Container3D, Material3D, Mesh3D } from '@pixi/3d';
import type { ToonMaterial } from '@pixi/3d/extras';
import { MeshBuilder, hexToLinear, mixRGBA, type RGBA } from '../../../geometry/kit/index.ts';
import { inkMaskBit, registerInkMaskMaterial } from '../../../look/inkMask';
import { makeToon } from '../../../look/materials';
import { PALETTE } from '../../../look/palette';
import { PERF14 } from '../../../look/perf14Flag';
import { SLICE } from '../../../look/pbr/sliceFlag';
import { SPRING_SEAM_ARC, springWaterY } from '../foliage/springBasin';
import { rimRadius } from '../foliage/islandRim';
import { type Course, groundY, insideRim } from './course';
import { createPbrWaterMaterial } from './pbrWaterBit';
import { initRippleUniforms, streamRippleBit } from './ripples';
import { type StreamProfile } from './riverbed';
import { registerRefractiveMesh } from './refractiveRegistry';
import { streamWaterBit } from './streamBits';
import { getWaterSsrTexture, registerWaterSsrMesh } from './waterSsrPass';

/**
 * Stream ribbon (owner: stream, wave 5): one merged opaque toon mesh that follows STREAM_COURSE from the basin to the
 * rim lip. The water is a painted sheet lying `LIFT` metres over the terrain (the Heightfield is frozen, so it never
 * carves a bed): it hugs the ground, so the ground never hides it and it never floats. The last row is cut along the
 * rim (the course meets the rim at an angle), where the fall sheet (fall.ts) takes over.
 * Vertex colour = painted depth tint (deep teal centre -> mint shallows -> cream foam line at the bank), brighter and
 * more saturated downstream; colour.a = edge factor for streamWaterBit; uv = (metres across, arc length).
 */

export const LIFT = 0.06;
/** Width of the wet bank strip on each side of the water, m. */
export const STRIP = 0.45;
/** Visual flow speed of the painted foam, m/s. */
export const FLOW_SPEED = 1.5;

/** Cross-section stations (0 = left bank .. 1 = right bank): dense near the banks so the painted bands stay crisp. */
export const ACROSS = [0, 0.035, 0.1, 0.22, 0.38, 0.5, 0.62, 0.78, 0.9, 0.965, 1] as const;

const sstep = (e0: number, e1: number, x: number): number => {
  const t = Math.min(1, Math.max(0, (x - e0) / (e1 - e0)));
  return t * t * (3 - 2 * t);
};

// basin tones at the outflow, then lighter and more saturated turquoise downstream
const START = { centre: hexToLinear(0x2f9a8e), mid: hexToLinear(0x62c3b0), shallow: hexToLinear(0xb8e6cc) };
// greener than a plain cyan: in shade the ambient light is blue, so the albedo has to lean toward turquoise-green
const END = { centre: hexToLinear(0x0b9aa8), mid: hexToLinear(0x44d6c6), shallow: hexToLinear(0xa8f4dc) };
const FOAM = hexToLinear(0xeafaf4);

function tint(e: number, f: number): RGBA {
  const centre = mixRGBA(START.centre, END.centre, f);
  const mid = mixRGBA(START.mid, END.mid, f);
  const shallow = mixRGBA(START.shallow, END.shallow, f);
  // the teal centre holds wider, so the width has a shape (dark centre, pale shallows)
  let c = mixRGBA(centre, mid, sstep(0.18, 0.78, e));
  c = mixRGBA(c, shallow, sstep(0.45, 0.85, e));
  c = mixRGBA(c, FOAM, sstep(0.88, 0.97, e) * (0.45 + 0.4 * f));
  return [c[0], c[1], c[2], e];
}

/** One column of the lip row, for the fall sheet. */
export interface LipColumn {
  x: number;
  y: number;
  z: number;
  /** 0..1 across (left bank to right bank). */
  u: number;
}

export interface RibbonResult {
  mesh: Mesh3D;
  material: ToonMaterial | Material3D;
  lip: LipColumn[];
  /** Unit flow direction (xz) at the lip. */
  flow: [number, number];
  /** Water width at the lip, m. */
  lipWidth: number;
}

interface EdgePoint {
  x: number;
  z: number;
  s: number;
}

function quadUp(b: MeshBuilder, a: number, bb: number, c: number, d: number): void {
  const pa = b.getPosition(a);
  const pb = b.getPosition(bb);
  const pc = b.getPosition(c);
  const e1x = pb[0] - pa[0];
  const e1z = pb[2] - pa[2];
  const e2x = pc[0] - pa[0];
  const e2z = pc[2] - pa[2];
  const ny = e1z * e2x - e1x * e2z;
  if (ny >= 0) b.quad(a, bb, c, d);
  else b.quad(a, d, c, bb);
}

export function buildRibbon(parent: Container3D, course: Course, profile?: StreamProfile): RibbonResult {
  const secs = course.sections;
  const K = secs.length;
  const L: EdgePoint[] = [];
  const R: EdgePoint[] = [];
  for (const s of secs) {
    const h = s.w / 2;
    L.push({ x: s.x + s.nx * h, z: s.z + s.nz * h, s: s.s });
    R.push({ x: s.x - s.nx * h, z: s.z - s.nz * h, s: s.s });
  }
  const firstOutside = (E: EdgePoint[]): number => {
    for (let k = 1; k < K; k++) if (!insideRim(E[k].x, E[k].z)) return k;
    return K - 1;
  };
  const crossing = (E: EdgePoint[], j: number): EdgePoint => {
    const a = E[j - 1];
    const b = E[j];
    let lo = 0;
    let hi = 1;
    for (let i = 0; i < 28; i++) {
      const m = (lo + hi) / 2;
      if (insideRim(a.x + (b.x - a.x) * m, a.z + (b.z - a.z) * m)) lo = m;
      else hi = m;
    }
    return { x: a.x + (b.x - a.x) * lo, z: a.z + (b.z - a.z) * lo, s: a.s + (b.s - a.s) * lo };
  };
  const jL = firstOutside(L);
  const jR = firstOutside(R);
  const pL = crossing(L, jL);
  const pR = crossing(R, jR);
  const kEnd = Math.max(jL, jR);

  if (SLICE.on && profile) {
    const b = new MeshBuilder();
    const rowStart: number[] = [];
    const nC = ACROSS.length;
    const lip: LipColumn[] = [];
    const hasSeam = SPRING_SEAM_ARC.length === nC;

    const rimClampedGroundY = (x: number, z: number): number => {
      const th = Math.atan2(z, x);
      const rr = rimRadius(th);
      const r = Math.hypot(x, z);
      if (r > rr && r > 1e-4) {
        const sc = rr / r;
        return groundY(x * sc, z * sc);
      }
      return groundY(x, z);
    };

    const posAt = (kf: number, u: number) => {
      const k0 = Math.max(0, Math.min(K - 2, Math.floor(kf)));
      const t = kf - k0;
      const lx = L[k0].x + (L[k0 + 1].x - L[k0].x) * t;
      const lz = L[k0].z + (L[k0 + 1].z - L[k0].z) * t;
      const ls = L[k0].s + (L[k0 + 1].s - L[k0].s) * t;
      const rx = R[k0].x + (R[k0 + 1].x - R[k0].x) * t;
      const rz = R[k0].z + (R[k0 + 1].z - R[k0].z) * t;
      const rs = R[k0].s + (R[k0 + 1].s - R[k0].s) * t;
      return {
        x: lx + (rx - lx) * u,
        z: lz + (rz - lz) * u,
        s: ls + (rs - ls) * u,
        width: Math.hypot(rx - lx, rz - lz),
      };
    };

    const waterYAt = (kf: number): number => {
      const maxI = profile.waterY.length - 1;
      const c = Math.max(0, Math.min(maxI, kf));
      const i0 = Math.floor(c);
      const i1 = Math.min(maxI, i0 + 1);
      const t = c - i0;
      return profile.waterY[i0] * (1 - t) + profile.waterY[i1] * t;
    };

    // Each column crosses the curved rim independently (+6 cm past rimRadius so the lip clears the terrain edge)
    const kCross: number[] = [];
    const lipSCol: number[] = [];
    for (let ci = 0; ci < nC; ci++) {
      const u = ACROSS[ci];
      let kHit = K - 1;
      for (let k = 1; k < K; k++) {
        const p = posAt(k, u);
        if (Math.hypot(p.x, p.z) >= rimRadius(Math.atan2(p.z, p.x)) + 0.06) {
          let lo = k - 1;
          let hi = k;
          for (let it = 0; it < 28; it++) {
            const mid = (lo + hi) * 0.5;
            const pm = posAt(mid, u);
            if (Math.hypot(pm.x, pm.z) < rimRadius(Math.atan2(pm.z, pm.x)) + 0.06) lo = mid;
            else hi = mid;
          }
          kHit = lo;
          break;
        }
      }
      kCross.push(kHit);
      lipSCol.push(posAt(kHit, u).s);
    }

    const kClean = Math.max(4, Math.min(...kCross.map(Math.floor)) - 8);
    const N_TAIL = 10;
    const totalRows = kClean + N_TAIL;

    for (let row = 0; row <= totalRows; row++) {
      const tailK = row > kClean ? (row - kClean) / N_TAIL : 0;
      rowStart.push(b.vertexCount);

      for (let ci = 0; ci < nC; ci++) {
        const u = ACROSS[ci];
        const kf = row <= kClean ? row : kClean + tailK * (kCross[ci] - kClean);
        const p = posAt(kf, u);
        let x = p.x;
        let z = p.z;
        const s = p.s;
        const width = p.width;
        let y = waterYAt(kf);

        const ki = Math.max(0, Math.min(K - 1, Math.round(kf)));
        const sec = secs[ki];
        const a0 = secs[Math.max(0, Math.min(K - 1, ki - 3))];
        const a1 = secs[Math.min(K - 1, ki + 3)];
        const bend = Math.min(1, Math.hypot(a1.tx - a0.tx, a1.tz - a0.tz) * 2.5);
        let fx = sec.tx;
        let fz = sec.tz;

        // Snap row 0 vertex-for-vertex onto SPRING_SEAM_ARC, blending smoothly over rows 0..3
        if (hasSeam && row <= 3) {
          const sv = SPRING_SEAM_ARC[ci];
          const wSeam = row === 0 ? 1 : 1 - sstep(0, 3, row);
          x = x * (1 - wSeam) + sv.x * wSeam;
          z = z * (1 - wSeam) + sv.z * wSeam;
          y = y * (1 - wSeam) + sv.y * wSeam;
          fx = fx * (1 - wSeam) + sv.fx * wSeam;
          fz = fz * (1 - wSeam) + sv.fz * wSeam;
          const fl = Math.hypot(fx, fz) || 1;
          fx /= fl;
          fz /= fl;
        }

        const e = Math.abs(2 * u - 1);
        if (row > 3) {
          const g = rimClampedGroundY(x, z);
          const filmLift = 0.024 + 0.056 * (1 - e * e);
          const lift = 0.04 * (1 - tailK) + filmLift * tailK;
          if (g + lift > y) y = g + lift;
          // Outer shore columns stay tucked flush to the bank all the way to the curved lip
          if (ci === 0 || ci === nC - 1) {
            const gEdge = g + 0.024;
            if (y > gEdge) y = gEdge;
          }
        }

        const spillway = (1 - sstep(0.0, 2.8, s)) * 0.25;
        const lipRapids = sstep(lipSCol[ci] - 7.5, lipSCol[ci], s);
        const rapids = Math.min(1, Math.max(spillway, bend * 0.22 * (1 - e * 0.5), lipRapids));
        const vDepth = (0.6 + 0.24 * sstep(0, 25, s)) * (1 - e * e);

        b.addVertex(x, y, z, 0, 1, 0, (u - 0.5) * width, s, [
          fx * 0.5 + 0.5,
          fz * 0.5 + 0.5,
          vDepth,
          rapids,
        ]);
        if (row === totalRows) lip.push({ x, y, z, u });
      }
    }
    for (let r = 0; r < totalRows; r++) {
      for (let c = 0; c < nC - 1; c++) {
        quadUp(b, rowStart[r] + c, rowStart[r] + c + 1, rowStart[r + 1] + c + 1, rowStart[r + 1] + c);
      }
    }
    const material = createPbrWaterMaterial('meadow-stream-water');
    if (PERF14.hiz) {
      material.textures.wfSsr = getWaterSsrTexture();
      (material.data.wfSsr as Float32Array)[0] = 1;
      material.update();
    }
    const mesh = new Mesh3D({
      geometry: b.toGeometry(),
      material,
      castShadow: false,
      receiveShadow: true,
      label: 'meadow-stream-water',
      parent,
    });
    registerRefractiveMesh(mesh);
    if (PERF14.hiz) registerWaterSsrMesh(mesh);
    const last = secs[Math.max(0, Math.min(K - 1, Math.round(kCross[Math.floor(nC / 2)])))];
    const lipWidth = Math.hypot(lip[nC - 1].x - lip[0].x, lip[nC - 1].z - lip[0].z);
    return { mesh, material, lip, flow: [last.tx, last.tz], lipWidth };
  }

  const basinY = springWaterY();
  const b = new MeshBuilder();
  const rowStart: number[] = [];
  const nC = ACROSS.length;
  let lip: LipColumn[] = [];
  // the wet bank strip (round 4): two outer columns on each side, STRIP metres beyond the waterline. colour.a runs 1 (at
  // the waterline) to 2 (outer edge): streamWaterBit paints it as wet earth and breaks it up in a ragged line
  const OUTER = [1, 0.5];
  const cols: { u: number; outer: number }[] = [];
  const colsFor = (width: number): { u: number; outer: number }[] => {
    const uo = STRIP / Math.max(width, 0.3);
    const out: { u: number; outer: number }[] = [];
    for (const f of OUTER) out.push({ u: -uo * f, outer: f });
    for (const u of ACROSS) out.push({ u, outer: 0 });
    for (const f of [...OUTER].reverse()) out.push({ u: 1 + uo * f, outer: f });
    return out;
  };
  const nCols = nC + OUTER.length * 2;
  for (let k = 0; k <= kEnd; k++) {
    const lp = k < jL ? L[k] : pL;
    const rp = k < jR ? R[k] : pR;
    const width = Math.hypot(rp.x - lp.x, rp.z - lp.z);
    rowStart.push(b.vertexCount);
    cols.length = 0;
    cols.push(...colsFor(width));
    for (const col of cols) {
      const u = col.u;
      const x = lp.x + (rp.x - lp.x) * u;
      const z = lp.z + (rp.z - lp.z) * u;
      const s = lp.s + (rp.s - lp.s) * u;
      const g = groundY(x, z) + LIFT;
      // the first metres rise to the basin's water level, so the two waters meet
      const y = g + Math.max(0, basinY - g) * (1 - sstep(0, 1.8, s));
      const e = col.outer > 0 ? 1 : Math.abs(2 * u - 1);
      const c = tint(e, sstep(0, 22, s));
      c[3] = col.outer > 0 ? 1 + col.outer : e;
      b.addVertex(x, y, z, 0, 1, 0, (u - 0.5) * width, s, c);
      if (k === kEnd && col.outer === 0) lip.push({ x, y, z, u });
    }
  }
  for (let k = 0; k < kEnd; k++) {
    for (let c = 0; c < nCols - 1; c++) {
      quadUp(b, rowStart[k] + c, rowStart[k] + c + 1, rowStart[k + 1] + c + 1, rowStart[k + 1] + c);
    }
  }
  lip = lip.slice(0, nC);

  const material = makeToon('stone', {
    vertexColors: true,
    outline: false,
    specularSize: 0.5,
    rimIntensity: 0,
    cloudShadows: 0.6,
    // a little own light: under the oak's shadow the stream stays clear water, not a blue ditch
    emissive: { color: 0x6fe6cf, strength: 0.3 },
    extraBits: [streamWaterBit, streamRippleBit, inkMaskBit],
    label: 'meadow-stream-water',
  });
  initRippleUniforms(material);
  // the reflection is a pale cyan-white horizon, not the blue of the sky (the stream must stay turquoise)
  const sky = hexToLinear(0xd6f4f2);
  const paper = hexToLinear(PALETTE.paperMeadow);
  // stTime.w = arc length of the lip: the water turns to foam over the last metres
  material.data.stTime = new Float32Array([0, FLOW_SPEED, 0, (pL.s + pR.s) / 2]);
  material.data.stSky = new Float32Array([sky[0], sky[1], sky[2], 0.3]);
  material.data.stInk = new Float32Array([paper[0], paper[1], paper[2], 0.85]);
  registerInkMaskMaterial(material);

  const mesh = new Mesh3D({
    geometry: b.toGeometry(),
    material,
    castShadow: false,
    receiveShadow: true,
    label: 'meadow-stream-water',
    parent,
  });
  const last = secs[Math.max(0, Math.min(K - 1, Math.min(jL, jR) - 1))];
  return { mesh, material, lip, flow: [last.tx, last.tz], lipWidth: Math.hypot(pR.x - pL.x, pR.z - pL.z) };
}
