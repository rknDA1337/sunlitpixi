import { Geometry3D, srgbToLinear } from '@pixi/3d';

function linearColor(hex: number, alpha = 1): [number, number, number, number] {
  const r = srgbToLinear(((hex >> 16) & 0xff) / 255);
  const g = srgbToLinear(((hex >> 8) & 0xff) / 255);
  const b = srgbToLinear((hex & 0xff) / 255);
  return [r, g, b, alpha];
}

/**
 * Computes smooth averaged vertex normals across shared positions so OutlinePass
 * never cracks apart at hard box edges.
 */
export function computeSmoothNormals(positions: Float32Array, indices: Uint16Array | Uint32Array): Float32Array {
  const normals = new Float32Array(positions.length);
  const accum = new Map<string, [number, number, number]>();

  for (let i = 0; i < indices.length; i += 3) {
    const ia = indices[i] * 3;
    const ib = indices[i + 1] * 3;
    const ic = indices[i + 2] * 3;

    const abx = positions[ib] - positions[ia];
    const aby = positions[ib + 1] - positions[ia + 1];
    const abz = positions[ib + 2] - positions[ia + 2];
    const acx = positions[ic] - positions[ia];
    const acy = positions[ic + 1] - positions[ia + 1];
    const acz = positions[ic + 2] - positions[ia + 2];

    const nx = aby * acz - abz * acy;
    const ny = abz * acx - abx * acz;
    const nz = abx * acy - aby * acx;

    for (const idx of [ia, ib, ic]) {
      const key = `${positions[idx].toFixed(4)},${positions[idx + 1].toFixed(4)},${positions[idx + 2].toFixed(4)}`;
      const prev = accum.get(key) ?? [0, 0, 0];
      prev[0] += nx;
      prev[1] += ny;
      prev[2] += nz;
      accum.set(key, prev);
    }
  }

  for (let v = 0; v < positions.length; v += 3) {
    const key = `${positions[v].toFixed(4)},${positions[v + 1].toFixed(4)},${positions[v + 2].toFixed(4)}`;
    const n = accum.get(key) ?? [0, 1, 0];
    const len = Math.hypot(n[0], n[1], n[2]) || 1;
    normals[v] = n[0] / len;
    normals[v + 1] = n[1] / len;
    normals[v + 2] = n[2] / len;
  }
  return normals;
}

/** Smooth-normal box geometry safe for OutlinePass inverted hulls. */
export function createSmoothBoxGeometry(width: number, height: number, depth: number): Geometry3D {
  const hw = width / 2;
  const hh = height / 2;
  const hd = depth / 2;

  const positions = new Float32Array([
    -hw, -hh,  hd,   hw, -hh,  hd,   hw,  hh,  hd,  -hw,  hh,  hd, // +Z
     hw, -hh, -hd,  -hw, -hh, -hd,  -hw,  hh, -hd,   hw,  hh, -hd, // -Z
    -hw,  hh,  hd,   hw,  hh,  hd,   hw,  hh, -hd,  -hw,  hh, -hd, // +Y
    -hw, -hh, -hd,   hw, -hh, -hd,   hw, -hh,  hd,  -hw, -hh,  hd, // -Y
     hw, -hh,  hd,   hw, -hh, -hd,   hw,  hh, -hd,   hw,  hh,  hd, // +X
    -hw, -hh, -hd,  -hw, -hh,  hd,  -hw,  hh,  hd,  -hw,  hh, -hd, // -X
  ]);
  const uvs = new Float32Array(24 * 2);
  for (let f = 0; f < 6; f++) {
    const o = f * 8;
    uvs.set([0, 0, 1, 0, 1, 1, 0, 1], o);
  }
  const indices = new Uint16Array([
    0, 1, 2, 0, 2, 3,
    4, 5, 6, 4, 6, 7,
    8, 9, 10, 8, 10, 11,
    12, 13, 14, 12, 14, 15,
    16, 17, 18, 16, 18, 19,
    20, 21, 22, 20, 22, 23,
  ]);
  const normals = computeSmoothNormals(positions, indices);
  return new Geometry3D({ positions, normals, uvs, indices });
}

/**
 * Tapered 3-blade opaque grass clump (9 triangles, zero alpha overdraw).
 * Baked linear vertex colors darken roots for instant lush meadow depth.
 */
export function createGrassClumpGeometry(): Geometry3D {
  const posList: number[] = [];
  const normList: number[] = [];
  const uvList: number[] = [];
  const colList: number[] = [];
  const idxList: number[] = [];

  const rootCol = linearColor(0x285e24);
  const midCol = linearColor(0x74c947);
  const tipCol = linearColor(0xcff26b);

  const blades = [
    { angle: 0.0, offsetX: 0.0, offsetZ: 0.04, h: 0.72, w: 0.085, lean: 0.14 },
    { angle: 2.1, offsetX: -0.05, offsetZ: -0.03, h: 0.60, w: 0.075, lean: 0.16 },
    { angle: 4.2, offsetX: 0.05, offsetZ: -0.03, h: 0.65, w: 0.08, lean: 0.13 },
  ];

  let baseVert = 0;
  for (const b of blades) {
    const ca = Math.cos(b.angle);
    const sa = Math.sin(b.angle);
    const rx = ca * b.w;
    const rz = sa * b.w;
    const lx = -sa * b.lean;
    const lz = ca * b.lean;

    // 5 vertices per blade: baseL, baseR, midL, midR, tip
    posList.push(
      b.offsetX - rx, 0, b.offsetZ - rz,
      b.offsetX + rx, 0, b.offsetZ + rz,
      b.offsetX - rx * 0.55 + lx * 0.35, b.h * 0.52, b.offsetZ - rz * 0.55 + lz * 0.35,
      b.offsetX + rx * 0.55 + lx * 0.35, b.h * 0.52, b.offsetZ + rz * 0.55 + lz * 0.35,
      b.offsetX + lx, b.h, b.offsetZ + lz,
    );
    const nx = -sa * 0.25;
    const nz = ca * 0.25;
    for (let i = 0; i < 5; i++) normList.push(nx, 0.96, nz);

    uvList.push(0, 0, 1, 0, 0.15, 0.52, 0.85, 0.52, 0.5, 1);
    colList.push(...rootCol, ...rootCol, ...midCol, ...midCol, ...tipCol);

    idxList.push(
      baseVert, baseVert + 1, baseVert + 2,
      baseVert + 1, baseVert + 3, baseVert + 2,
      baseVert + 2, baseVert + 3, baseVert + 4,
    );
    baseVert += 5;
  }

  return new Geometry3D({
    positions: new Float32Array(posList),
    normals: new Float32Array(normList),
    uvs: new Float32Array(uvList),
    colors: new Float32Array(colList),
    indices: new Uint16Array(idxList),
  });
}

/** Opaque stylized wildflower cluster (stem + colorful 5-petal blossom). */
export function createWildflowerGeometry(petalHex = 0xff6b6b): Geometry3D {
  const pos: number[] = [];
  const norm: number[] = [];
  const uv: number[] = [];
  const col: number[] = [];
  const idx: number[] = [];

  const stemCol = linearColor(0x3a8c32);
  const petalCol = linearColor(petalHex);
  const centerCol = linearColor(0xffe066);

  // Simple 2-quad crossed stem
  const w = 0.028;
  const h = 0.44;
  pos.push(-w, 0, 0, w, 0, 0, 0, h, 0);
  for (let i = 0; i < 3; i++) norm.push(0, 0.9, 0.4);
  uv.push(0, 0, 1, 0, 0.5, 0.6);
  col.push(...stemCol, ...stemCol, ...stemCol);
  idx.push(0, 1, 2);

  // 5 petals arranged as a cheerful cup around (0, h, 0)
  const centerIdx = 3;
  pos.push(0, h, 0);
  norm.push(0, 1, 0);
  uv.push(0.5, 0.85);
  col.push(...centerCol);

  let v = 4;
  for (let i = 0; i < 5; i++) {
    const a0 = (i / 5) * Math.PI * 2;
    const a1 = ((i + 0.72) / 5) * Math.PI * 2;
    const r = 0.14;
    pos.push(
      Math.cos(a0) * r, h + 0.06, Math.sin(a0) * r,
      Math.cos(a1) * r, h + 0.06, Math.sin(a1) * r,
    );
    norm.push(0, 1, 0, 0, 1, 0);
    uv.push(0.5, 1, 0.5, 1);
    col.push(...petalCol, ...petalCol);
    idx.push(centerIdx, v, v + 1);
    v += 2;
  }

  return new Geometry3D({
    positions: new Float32Array(pos),
    normals: new Float32Array(norm),
    uvs: new Float32Array(uv),
    colors: new Float32Array(col),
    indices: new Uint16Array(idx),
  });
}

/** Two-wing V-shaped butterfly silhouette. */
export function createButterflyGeometry(): Geometry3D {
  const positions = new Float32Array([
    0, 0, -0.06,  0, 0, 0.06,  -0.14, 0.06, 0.02,
    0, 0, -0.06,  0.14, 0.06, 0.02,  0, 0, 0.06,
  ]);
  const normals = new Float32Array([
    0, 1, 0, 0, 1, 0, 0, 1, 0,
    0, 1, 0, 0, 1, 0, 0, 1, 0,
  ]);
  const uvs = new Float32Array([0, 0, 0, 1, 1, 0.5, 0, 0, 1, 0.5, 0, 1]);
  const indices = new Uint16Array([0, 1, 2, 3, 4, 5]);
  return new Geometry3D({ positions, normals, uvs, indices });
}

/** Ribbed spiral snail shell with smooth normals for OutlinePass. */
export function createSnailShellGeometry(): Geometry3D {
  const turns = 2.6;
  const steps = 40;
  const rings = 10;
  const pos: number[] = [];
  const uv: number[] = [];
  const idx: number[] = [];

  for (let s = 0; s <= steps; s++) {
    const t = s / steps;
    const theta = t * turns * Math.PI * 2;
    const spiralR = 0.06 + t * 0.24;
    const tubeR = 0.04 + t * 0.16;
    const cx = Math.cos(theta) * spiralR;
    const cy = Math.sin(theta) * spiralR + 0.24;
    const cz = (1 - t) * 0.14;

    const tx = -Math.sin(theta);
    const ty = Math.cos(theta);

    for (let r = 0; r <= rings; r++) {
      const phi = (r / rings) * Math.PI * 2;
      const cosP = Math.cos(phi);
      const sinP = Math.sin(phi);
      const nx = Math.cos(theta) * cosP;
      const ny = Math.sin(theta) * cosP;
      const nz = sinP;
      // Slight rib modulation for stylized comic look
      const rib = 1 + 0.06 * Math.sin(theta * 5);
      pos.push(
        cx + (nx * tubeR * rib) + tx * 0.001,
        cy + (ny * tubeR * rib) + ty * 0.001,
        cz + nz * tubeR * rib,
      );
      uv.push(t, r / rings);
    }
  }

  for (let s = 0; s < steps; s++) {
    for (let r = 0; r < rings; r++) {
      const a = s * (rings + 1) + r;
      const b = a + rings + 1;
      idx.push(a, b, a + 1, a + 1, b, b + 1);
    }
  }

  const positions = new Float32Array(pos);
  const indices = new Uint16Array(idx);
  const normals = computeSmoothNormals(positions, indices);
  return new Geometry3D({ positions, normals, uvs: new Float32Array(uv), indices });
}

/** Faceted anime crystal cluster (3 angled hexagonal spires). */
export function createCrystalClusterGeometry(): Geometry3D {
  const pos: number[] = [];
  const uv: number[] = [];
  const idx: number[] = [];

  const spires = [
    { ox: 0, oz: 0, h: 1.8, r: 0.34, tiltX: 0.06, tiltZ: 0.04 },
    { ox: -0.3, oz: 0.18, h: 1.25, r: 0.24, tiltX: -0.25, tiltZ: 0.22 },
    { ox: 0.28, oz: -0.15, h: 1.05, r: 0.22, tiltX: 0.22, tiltZ: -0.26 },
  ];

  let vOffset = 0;
  for (const sp of spires) {
    const sides = 6;
    const baseStart = vOffset;
    for (let i = 0; i < sides; i++) {
      const a = (i / sides) * Math.PI * 2;
      pos.push(sp.ox + Math.cos(a) * sp.r, 0, sp.oz + Math.sin(a) * sp.r);
      uv.push(i / sides, 0);
      vOffset++;
    }
    const midStart = vOffset;
    for (let i = 0; i < sides; i++) {
      const a = (i / sides) * Math.PI * 2;
      pos.push(
        sp.ox + Math.cos(a) * sp.r * 0.85 + sp.tiltX * sp.h * 0.72,
        sp.h * 0.72,
        sp.oz + Math.sin(a) * sp.r * 0.85 + sp.tiltZ * sp.h * 0.72,
      );
      uv.push(i / sides, 0.72);
      vOffset++;
    }
    const tipIdx = vOffset++;
    pos.push(sp.ox + sp.tiltX * sp.h, sp.h, sp.oz + sp.tiltZ * sp.h);
    uv.push(0.5, 1);

    for (let i = 0; i < sides; i++) {
      const next = (i + 1) % sides;
      idx.push(baseStart + i, baseStart + next, midStart + i);
      idx.push(baseStart + next, midStart + next, midStart + i);
      idx.push(midStart + i, midStart + next, tipIdx);
    }
  }

  const positions = new Float32Array(pos);
  const indices = new Uint16Array(idx);
  const normals = computeSmoothNormals(positions, indices);
  return new Geometry3D({ positions, normals, uvs: new Float32Array(uv), indices });
}

/** Curved treasure chest lid (half-cylinder vault along X) with smooth normals. */
export function createChestLidGeometry(width = 1.8, radius = 0.62): Geometry3D {
  const segs = 12;
  const hw = width / 2;
  const pos: number[] = [];
  const uv: number[] = [];
  const idx: number[] = [];

  for (let i = 0; i <= segs; i++) {
    const a = (i / segs) * Math.PI;
    const y = Math.sin(a) * radius;
    const z = Math.cos(a) * radius;
    pos.push(-hw, y, z, hw, y, z);
    uv.push(0, i / segs, 1, i / segs);
  }
  for (let i = 0; i < segs; i++) {
    const a = i * 2;
    idx.push(a, a + 1, a + 2, a + 1, a + 3, a + 2);
  }

  // Left and right end caps
  const leftCenter = pos.length / 3;
  pos.push(-hw, 0, 0);
  uv.push(0.5, 0.5);
  const rightCenter = pos.length / 3;
  pos.push(hw, 0, 0);
  uv.push(0.5, 0.5);

  for (let i = 0; i < segs; i++) {
    idx.push(leftCenter, i * 2, (i + 1) * 2);
    idx.push(rightCenter, (i + 1) * 2 + 1, i * 2 + 1);
  }

  const positions = new Float32Array(pos);
  const indices = new Uint16Array(idx);
  const normals = computeSmoothNormals(positions, indices);
  return new Geometry3D({ positions, normals, uvs: new Float32Array(uv), indices });
}
