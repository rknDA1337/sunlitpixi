import { Geometry3D } from '@pixi/3d';

/**
 * Rounded box (owner: pbr-7, wave 7 slice rune slab): a box w x h x d (centred) whose edges and corners are rounded
 * with radius r (worn, hewn stone). Each face is a grid whose lines crowd into the edge band (inner + r sin(theta)),
 * then every vertex is pushed onto the rounded shape: q = clamp(p, -inner, inner), pos = q + normalize(p - q) r, with
 * normal = normalize(p - q). The faces share positions and normals on the edges, so the shading is smooth.
 * `wobble` (m) adds a low-frequency bulge along the normal on the flat parts (hand-cut, not machined).
 * uvs: planar per face (the slice materials are triplanar and do not read them; the shader layout wants them).
 */
export interface BoxArrays {
  pos: number[];
  nrm: number[];
  uv: number[];
  idx: number[];
}

export interface RoundedBoxSpec {
  w: number;
  h: number;
  d: number;
  r: number;
  at?: [number, number, number];
  arcSteps?: number;
  wobble?: number;
  seed?: number;
}

export function roundedBoxGeometry(w: number, h: number, d: number, r: number, arcSteps = 4, wobble = 0, seed = 1): Geometry3D {
  return mergeRoundedBoxes([{ w, h, d, r, arcSteps, wobble, seed }]);
}

/** Several rounded boxes in one geometry (one draw); `at` = the box centre. */
export function mergeRoundedBoxes(list: RoundedBoxSpec[]): Geometry3D {
  const out: BoxArrays = { pos: [], nrm: [], uv: [], idx: [] };
  for (const b of list) roundedBoxArrays(b, out);
  const vc = out.pos.length / 3;
  return new Geometry3D({
    positions: new Float32Array(out.pos),
    normals: new Float32Array(out.nrm),
    uvs: new Float32Array(out.uv),
    indices: vc > 65535 ? new Uint32Array(out.idx) : new Uint16Array(out.idx),
  });
}

function roundedBoxArrays(spec: RoundedBoxSpec, out: BoxArrays): void {
  const { w, h, d, r } = spec;
  const arcSteps = spec.arcSteps ?? 4;
  const wobble = spec.wobble ?? 0;
  const seed = spec.seed ?? 1;
  const at = spec.at ?? [0, 0, 0];
  const half = [w / 2, h / 2, d / 2];
  const inner = half.map((v) => Math.max(v - r, 0));
  const axis = (a: number): number[] => {
    const out: number[] = [];
    for (let k = arcSteps; k >= 1; k--) out.push(-(inner[a] + r * Math.sin((k / arcSteps) * Math.PI * 0.5)));
    const mid = Math.max(1, Math.round((inner[a] * 2) / 0.12));
    for (let k = 0; k <= mid; k++) out.push(-inner[a] + (2 * inner[a] * k) / mid);
    for (let k = 1; k <= arcSteps; k++) out.push(inner[a] + r * Math.sin((k / arcSteps) * Math.PI * 0.5));
    return out;
  };
  const ax = [axis(0), axis(1), axis(2)];
  const { pos, nrm, uv, idx } = out;
  const t0 = idx.length;
  const bump = (x: number, y: number, z: number): number =>
    Math.sin(x * 3.1 + seed * 1.7) * Math.sin(z * 2.7 + seed * 0.6) * 0.6 + Math.sin(y * 4.3 + x * 1.9 + seed * 2.3) * 0.4;
  // face: n axis, sign, u axis, v axis (u x v = +n for the winding)
  const faces: [number, number, number, number][] = [
    [0, 1, 2, 1],
    [0, -1, 1, 2],
    [1, 1, 0, 2],
    [1, -1, 2, 0],
    [2, 1, 1, 0],
    [2, -1, 0, 1],
  ];
  for (const [n, sgn, ua, va] of faces) {
    const us = ax[ua];
    const vs = ax[va];
    // keep the winding counter-clockwise from outside: flip u on the negative faces
    const uList = sgn > 0 ? us : us.slice().reverse();
    const base = pos.length / 3;
    for (let j = 0; j < vs.length; j++) {
      for (let i = 0; i < uList.length; i++) {
        const p = [0, 0, 0];
        p[n] = sgn * half[n];
        p[ua] = uList[i];
        p[va] = vs[j];
        const q = p.map((v, a) => Math.min(Math.max(v, -inner[a]), inner[a]));
        let dx = p[0] - q[0];
        let dy = p[1] - q[1];
        let dz = p[2] - q[2];
        const l = Math.hypot(dx, dy, dz);
        if (l < 1e-6) {
          dx = n === 0 ? sgn : 0;
          dy = n === 1 ? sgn : 0;
          dz = n === 2 ? sgn : 0;
        } else {
          dx /= l;
          dy /= l;
          dz /= l;
        }
        // wobble only where the face is flat (fades to 0 on the rounded band, so the edges stay closed)
        const flat = l < 1e-6 ? 1 : 0;
        const b = wobble * flat * bump(q[0], q[1], q[2]);
        pos.push(at[0] + q[0] + dx * (r + b), at[1] + q[1] + dy * (r + b), at[2] + q[2] + dz * (r + b));
        nrm.push(dx, dy, dz);
        uv.push(i / (uList.length - 1), j / (vs.length - 1));
      }
    }
    const cols = uList.length;
    for (let j = 0; j < vs.length - 1; j++) {
      for (let i = 0; i < cols - 1; i++) {
        const a0 = base + j * cols + i;
        const a1 = a0 + 1;
        const b0 = a0 + cols;
        const b1 = b0 + 1;
        idx.push(a0, a1, b1, a0, b1, b0);
      }
    }
  }
  // winding check: flip a face's triangles if its geometric normal points inward
  for (let t = t0; t < idx.length; t += 3) {
    const [i0, i1, i2] = [idx[t] * 3, idx[t + 1] * 3, idx[t + 2] * 3];
    const e1 = [pos[i1] - pos[i0], pos[i1 + 1] - pos[i0 + 1], pos[i1 + 2] - pos[i0 + 2]];
    const e2 = [pos[i2] - pos[i0], pos[i2 + 1] - pos[i0 + 1], pos[i2 + 2] - pos[i0 + 2]];
    const c = [e1[1] * e2[2] - e1[2] * e2[1], e1[2] * e2[0] - e1[0] * e2[2], e1[0] * e2[1] - e1[1] * e2[0]];
    const dn = c[0] * nrm[i0] + c[1] * nrm[i0 + 1] + c[2] * nrm[i0 + 2];
    if (dn < 0) {
      const tmp = idx[t + 1];
      idx[t + 1] = idx[t + 2];
      idx[t + 2] = tmp;
    }
  }
}
