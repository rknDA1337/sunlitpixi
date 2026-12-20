import { Geometry3D } from '@pixi/3d';
import { toLinear } from './color.ts';
import type { ColorLike, RGBA } from './color.ts';
import { mat4Det3, normalMatrix, toMat4 } from './math.ts';
import type { TransformLike, Vec2, Vec3 } from './math.ts';

/**
 * Normal modes for `computeNormals`:
 * - `smooth`: area-weighted average over every face that touches a position (vertices welded by
 *   position, so UV-seam duplicates get identical normals). OUTLINE-SAFE (OutlinePass pushes vertices
 *   along normals; split normals open cracks in the ink line).
 * - `angle`: like smooth, but faces whose normal differs by more than `angle` degrees don't blend,
 *   giving crisp creases. Splits vertices at creases -> outline gaps there unless the edge is beveled.
 * - `flat`: every triangle gets its own 3 vertices and face normal (faceted). Cracks outlines at every
 *   edge; prefer material `flatShading: true` on smooth geometry for a faceted LOOK.
 */
export type NormalMode = 'smooth' | 'flat' | 'angle';

export interface ComputeNormalsOptions {
  mode?: NormalMode;
  /** Crease angle in degrees for `angle` mode. Default 40. */
  angle?: number;
  /** Positions closer than this are welded when gathering faces. Default 1e-4. */
  weldEpsilon?: number;
}

/** Vertex/index span of one appended part (see `MeshBuilder.parts`). */
export interface PartRange {
  vertexStart: number;
  vertexCount: number;
  indexStart: number;
  indexCount: number;
}

/** Read-only view of a vertex handed to `colorBy` / `forEachVertex` callbacks. */
export interface VertexInfo {
  index: number;
  x: number;
  y: number;
  z: number;
  nx: number;
  ny: number;
  nz: number;
  u: number;
  v: number;
  /** Current linear RGBA (a copy). */
  color: RGBA;
  /** Index into `parts` (or -1 if the vertex was added outside any part). */
  part: number;
}

export interface ToGeometryOptions {
  /** Compute and upload tangents (only needed with normal maps; @pixi/3d derives them per pixel otherwise). */
  tangents?: boolean;
  /** Upload vertex colors (default true). Material needs `vertexColors: true` to use them. */
  colors?: boolean;
  /** Passed to Geometry3D (default true = 16-bit normals). */
  quantizeNormals?: boolean;
  /** Passed to Geometry3D. */
  dynamic?: boolean;
}

export interface MeshArrays {
  positions: Float32Array;
  normals: Float32Array;
  uvs: Float32Array;
  colors: Float32Array;
  indices: Uint16Array | Uint32Array;
  tangents?: Float32Array;
}

const WHITE: RGBA = [1, 1, 1, 1];

function grow<T extends Float32Array | Uint32Array>(arr: T, needed: number): T {
  if (needed <= arr.length) return arr;
  let cap = Math.max(arr.length * 2, 64);
  while (cap < needed) cap *= 2;
  const n = new (arr.constructor as { new (n: number): T })(cap);
  n.set(arr);
  return n;
}

/**
 * Accumulates an indexed triangle mesh: positions, normals, uvs, LINEAR RGBA colors, indices.
 * Front faces are counter-clockwise seen from the side the normal points to (what @pixi/3d culls by).
 *
 * ```ts
 * const b = new MeshBuilder();
 * const a = b.addVertex(0, 0, 0), c = b.addVertex(1, 0, 0), d = b.addVertex(0, 1, 0);
 * b.triangle(a, c, d).computeNormals().setColor(0xc8a27a);
 * const geometry = b.toGeometry();
 * ```
 */
export class MeshBuilder {
  private _pos = new Float32Array(192);
  private _nrm = new Float32Array(192);
  private _uv = new Float32Array(128);
  private _col = new Float32Array(256);
  private _idx = new Uint32Array(192);
  private _tan: Float32Array | null = null;
  private _vc = 0;
  private _ic = 0;
  /** One entry per `append`/`beginPart` call: lets per-part color or rotation jitter address each piece. */
  parts: PartRange[] = [];
  /** Last normal mode used; deformers that must recompute normals reuse it. */
  normalMode: ComputeNormalsOptions = { mode: 'smooth' };

  get vertexCount(): number {
    return this._vc;
  }
  get indexCount(): number {
    return this._ic;
  }
  get triangleCount(): number {
    return this._ic / 3;
  }
  /** Live views (valid until the next add); write to them to edit in place. */
  get positions(): Float32Array {
    return this._pos.subarray(0, this._vc * 3);
  }
  get normals(): Float32Array {
    return this._nrm.subarray(0, this._vc * 3);
  }
  get uvs(): Float32Array {
    return this._uv.subarray(0, this._vc * 2);
  }
  get colors(): Float32Array {
    return this._col.subarray(0, this._vc * 4);
  }
  get indices(): Uint32Array {
    return this._idx.subarray(0, this._ic);
  }
  get tangents(): Float32Array | null {
    return this._tan ? this._tan.subarray(0, this._vc * 4) : null;
  }

  /** Pre-allocates vertex and index storage for batched append loops. */
  reserve(verts: number, indices: number): this {
    if (verts > 0) this.ensureVerts(Math.max(0, verts - this._vc));
    if (indices > 0) this.ensureIdx(Math.max(0, indices - this._ic));
    return this;
  }

  private ensureVerts(n: number): void {
    const need = this._vc + n;
    this._pos = grow(this._pos, need * 3);
    this._nrm = grow(this._nrm, need * 3);
    this._uv = grow(this._uv, need * 2);
    this._col = grow(this._col, need * 4);
    if (this._tan) this._tan = grow(this._tan, need * 4);
  }
  private ensureIdx(n: number): void {
    this._idx = grow(this._idx, this._ic + n);
  }

  /** Adds a vertex and returns its index. Color is LINEAR RGBA (or sRGB hex); default white. */
  addVertex(
    x: number,
    y: number,
    z: number,
    nx = 0,
    ny = 1,
    nz = 0,
    u = 0,
    v = 0,
    color: ColorLike = WHITE,
  ): number {
    this.ensureVerts(1);
    const i = this._vc++;
    this._pos[i * 3] = x;
    this._pos[i * 3 + 1] = y;
    this._pos[i * 3 + 2] = z;
    this._nrm[i * 3] = nx;
    this._nrm[i * 3 + 1] = ny;
    this._nrm[i * 3 + 2] = nz;
    this._uv[i * 2] = u;
    this._uv[i * 2 + 1] = v;
    const c = typeof color === 'number' ? toLinear(color) : color;
    this._col[i * 4] = c[0];
    this._col[i * 4 + 1] = c[1];
    this._col[i * 4 + 2] = c[2];
    this._col[i * 4 + 3] = c.length > 3 ? (c[3] as number) : 1;
    if (this._tan) this._tan.fill(0, i * 4, i * 4 + 4);
    return i;
  }

  /** Tuple form of addVertex. */
  vertex(p: Vec3, n: Vec3 = [0, 1, 0], uv: Vec2 = [0, 0], color: ColorLike = WHITE): number {
    return this.addVertex(p[0], p[1], p[2], n[0], n[1], n[2], uv[0], uv[1], color);
  }

  /** Counter-clockwise triangle (front face). */
  triangle(a: number, b: number, c: number): this {
    this.ensureIdx(3);
    this._idx[this._ic++] = a;
    this._idx[this._ic++] = b;
    this._idx[this._ic++] = c;
    return this;
  }

  /** Counter-clockwise quad a-b-c-d (split along a-c). */
  quad(a: number, b: number, c: number, d: number): this {
    return this.triangle(a, b, c).triangle(a, c, d);
  }

  /**
   * Starts a named-less part: vertices/indices added until the next `beginPart`/`append`/`endPart` form one
   * entry in `parts`. Generators call this so later per-part jitter works.
   */
  beginPart(): this {
    this.endPart();
    this.parts.push({ vertexStart: this._vc, vertexCount: -1, indexStart: this._ic, indexCount: -1 });
    return this;
  }
  endPart(): this {
    const p = this.parts[this.parts.length - 1];
    if (p && p.vertexCount < 0) {
      p.vertexCount = this._vc - p.vertexStart;
      p.indexCount = this._ic - p.indexStart;
    }
    return this;
  }

  getPosition(i: number): Vec3 {
    return [this._pos[i * 3], this._pos[i * 3 + 1], this._pos[i * 3 + 2]];
  }
  setPosition(i: number, x: number, y: number, z: number): this {
    this._pos[i * 3] = x;
    this._pos[i * 3 + 1] = y;
    this._pos[i * 3 + 2] = z;
    return this;
  }
  getNormal(i: number): Vec3 {
    return [this._nrm[i * 3], this._nrm[i * 3 + 1], this._nrm[i * 3 + 2]];
  }
  setNormal(i: number, x: number, y: number, z: number): this {
    this._nrm[i * 3] = x;
    this._nrm[i * 3 + 1] = y;
    this._nrm[i * 3 + 2] = z;
    return this;
  }
  getColor(i: number): RGBA {
    return [this._col[i * 4], this._col[i * 4 + 1], this._col[i * 4 + 2], this._col[i * 4 + 3]];
  }
  setColorAt(i: number, c: ColorLike): this {
    const l = toLinear(c);
    this._col.set(l, i * 4);
    return this;
  }

  /**
   * Appends another builder, optionally placed by a TRS object / column-major matrix / Matrix4.
   * Normals use the inverse-transpose; mirrored transforms (negative determinant) flip winding.
   * Records one entry in `parts` per call (or copies `other.parts` with `keepParts`). `opts.color`
   * overrides the appended vertex colors.
   */
  append(other: MeshBuilder, transform?: TransformLike, opts: { color?: ColorLike; keepParts?: boolean } = {}): this {
    this.endPart();
    const base = this._vc;
    const n = other._vc;
    const part: PartRange = { vertexStart: base, vertexCount: n, indexStart: this._ic, indexCount: other._ic };
    this.ensureVerts(n);
    if (other._tan && !this._tan) {
      this._tan = new Float32Array(this._pos.length / 3 * 4);
    }
    const override = opts.color !== undefined ? toLinear(opts.color) : null;
    if (!transform) {
      this._pos.set(other._pos.subarray(0, n * 3), base * 3);
      this._nrm.set(other._nrm.subarray(0, n * 3), base * 3);
      if (this._tan) {
        if (other._tan) this._tan.set(other._tan.subarray(0, n * 4), base * 4);
        else this._tan.fill(0, base * 4, (base + n) * 4);
      }
      this._uv.set(other._uv.subarray(0, n * 2), base * 2);
      if (override) {
        const col = this._col;
        const r = override[0], g = override[1], bl = override[2], a = override[3];
        for (let i = 0; i < n; i++) {
          const o = (base + i) * 4;
          col[o] = r; col[o + 1] = g; col[o + 2] = bl; col[o + 3] = a;
        }
      } else this._col.set(other._col.subarray(0, n * 4), base * 4);
      this._vc += n;
      this.ensureIdx(other._ic);
      for (let i = 0; i < other._ic; i++) this._idx[this._ic++] = other._idx[i] + base;
      other.endPart();
      if (opts.keepParts && other.parts.length > 0) {
        for (const op2 of other.parts) {
          this.parts.push({
            vertexStart: op2.vertexStart + base,
            vertexCount: op2.vertexCount,
            indexStart: op2.indexStart + part.indexStart,
            indexCount: op2.indexCount,
          });
        }
      } else this.parts.push(part);
      return this;
    }
    const m = toMat4(transform);
    const nm = normalMatrix(m);
    const flip = mat4Det3(m) < 0;
    const pos = this._pos, nrm = this._nrm, tan = this._tan;
    const op = other._pos, on = other._nrm;
    for (let i = 0; i < n; i++) {
      const i3 = i * 3;
      const x = op[i3], y = op[i3 + 1], z = op[i3 + 2];
      const o = (base + i) * 3;
      pos[o] = m[0] * x + m[4] * y + m[8] * z + m[12];
      pos[o + 1] = m[1] * x + m[5] * y + m[9] * z + m[13];
      pos[o + 2] = m[2] * x + m[6] * y + m[10] * z + m[14];
      const a = on[i3], b = on[i3 + 1], c = on[i3 + 2];
      let tx = nm[0] * a + nm[3] * b + nm[6] * c;
      let ty = nm[1] * a + nm[4] * b + nm[7] * c;
      let tz = nm[2] * a + nm[5] * b + nm[8] * c;
      const l = Math.sqrt(tx * tx + ty * ty + tz * tz);
      if (l > 1e-12) {
        tx /= l;
        ty /= l;
        tz /= l;
      }
      nrm[o] = tx;
      nrm[o + 1] = ty;
      nrm[o + 2] = tz;
      if (tan) {
        const t4 = (base + i) * 4;
        if (other._tan) {
          const ot = other._tan;
          const o4 = i * 4;
          const ta = ot[o4], tb = ot[o4 + 1], tc = ot[o4 + 2];
          const rx = m[0] * ta + m[4] * tb + m[8] * tc;
          const ry = m[1] * ta + m[5] * tb + m[9] * tc;
          const rz = m[2] * ta + m[6] * tb + m[10] * tc;
          const tl = Math.sqrt(rx * rx + ry * ry + rz * rz) || 1;
          tan[t4] = rx / tl;
          tan[t4 + 1] = ry / tl;
          tan[t4 + 2] = rz / tl;
          tan[t4 + 3] = flip ? -ot[o4 + 3] : ot[o4 + 3];
        } else tan.fill(0, t4, t4 + 4);
      }
    }
    this._uv.set(other._uv.subarray(0, n * 2), base * 2);
    if (override) {
      for (let i = 0; i < n; i++) this._col.set(override, (base + i) * 4);
    } else this._col.set(other._col.subarray(0, n * 4), base * 4);
    this._vc += n;
    this.ensureIdx(other._ic);
    for (let i = 0; i < other._ic; i += 3) {
      const a = other._idx[i] + base, b = other._idx[i + 1] + base, c = other._idx[i + 2] + base;
      this._idx[this._ic++] = a;
      this._idx[this._ic++] = flip ? c : b;
      this._idx[this._ic++] = flip ? b : c;
    }
    other.endPart();
    if (opts.keepParts && other.parts.length > 0) {
      for (const op2 of other.parts) {
        this.parts.push({
          vertexStart: op2.vertexStart + base,
          vertexCount: op2.vertexCount,
          indexStart: op2.indexStart + part.indexStart,
          indexCount: op2.indexCount,
        });
      }
    } else this.parts.push(part);
    return this;
  }

  /** Transforms all (or one range of) vertices in place. */
  transform(transform: TransformLike, range?: { vertexStart: number; vertexCount: number }): this {
    const m = toMat4(transform);
    const nm = normalMatrix(m);
    const s = range ? range.vertexStart : 0;
    const e = range ? range.vertexStart + range.vertexCount : this._vc;
    for (let i = s; i < e; i++) {
      const o = i * 3;
      const x = this._pos[o], y = this._pos[o + 1], z = this._pos[o + 2];
      this._pos[o] = m[0] * x + m[4] * y + m[8] * z + m[12];
      this._pos[o + 1] = m[1] * x + m[5] * y + m[9] * z + m[13];
      this._pos[o + 2] = m[2] * x + m[6] * y + m[10] * z + m[14];
      const a = this._nrm[o], b = this._nrm[o + 1], c = this._nrm[o + 2];
      const tx = nm[0] * a + nm[3] * b + nm[6] * c;
      const ty = nm[1] * a + nm[4] * b + nm[7] * c;
      const tz = nm[2] * a + nm[5] * b + nm[8] * c;
      const l = Math.hypot(tx, ty, tz) || 1;
      this._nrm[o] = tx / l;
      this._nrm[o + 1] = ty / l;
      this._nrm[o + 2] = tz / l;
    }
    if (mat4Det3(m) < 0) {
      // flip triangles fully inside the range
      for (let i = 0; i < this._ic; i += 3) {
        const a = this._idx[i];
        if (a >= s && a < e) {
          const t = this._idx[i + 1];
          this._idx[i + 1] = this._idx[i + 2];
          this._idx[i + 2] = t;
        }
      }
    }
    return this;
  }

  /** Sets every vertex (or a part range) to one color (sRGB hex or linear RGBA). */
  setColor(color: ColorLike, range?: { vertexStart: number; vertexCount: number }): this {
    const c = toLinear(color);
    const r = c[0], g = c[1], bl = c[2], a = c[3];
    const col = this._col;
    const s = range ? range.vertexStart : 0;
    const e = range ? range.vertexStart + range.vertexCount : this._vc;
    for (let i = s; i < e; i++) {
      const o = i * 4;
      col[o] = r; col[o + 1] = g; col[o + 2] = bl; col[o + 3] = a;
    }
    return this;
  }

  /** Calls `fn` for every vertex; when it returns a color, that becomes the vertex color. */
  colorBy(fn: (v: VertexInfo) => ColorLike | void | undefined, range?: { vertexStart: number; vertexCount: number }): this {
    this.forEachVertex((info) => {
      const c = fn(info);
      if (c !== undefined) this._col.set(toLinear(c), info.index * 4);
    }, range);
    return this;
  }

  /** Iterates vertices with position/normal/uv/color/part info. */
  forEachVertex(fn: (v: VertexInfo) => void, range?: { vertexStart: number; vertexCount: number }): this {
    const partOf = this.partIndexPerVertex();
    const s = range ? range.vertexStart : 0;
    const e = range ? range.vertexStart + range.vertexCount : this._vc;
    for (let i = s; i < e; i++) {
      fn({
        index: i,
        x: this._pos[i * 3],
        y: this._pos[i * 3 + 1],
        z: this._pos[i * 3 + 2],
        nx: this._nrm[i * 3],
        ny: this._nrm[i * 3 + 1],
        nz: this._nrm[i * 3 + 2],
        u: this._uv[i * 2],
        v: this._uv[i * 2 + 1],
        color: [this._col[i * 4], this._col[i * 4 + 1], this._col[i * 4 + 2], this._col[i * 4 + 3]],
        part: partOf[i],
      });
    }
    return this;
  }

  /** Part index per vertex (-1 = none). */
  partIndexPerVertex(): Int32Array {
    this.endPart();
    const out = new Int32Array(this._vc).fill(-1);
    this.parts.forEach((p, pi) => out.fill(pi, p.vertexStart, p.vertexStart + p.vertexCount));
    return out;
  }

  /** Reverses every triangle (and normals if `normals` is true). */
  flipWinding(normals = true): this {
    for (let i = 0; i < this._ic; i += 3) {
      const t = this._idx[i + 1];
      this._idx[i + 1] = this._idx[i + 2];
      this._idx[i + 2] = t;
    }
    if (normals) for (let i = 0; i < this._vc * 3; i++) this._nrm[i] = -this._nrm[i];
    return this;
  }

  /** Axis-aligned bounds of the positions. */
  bounds(): { min: Vec3; max: Vec3 } {
    const min: Vec3 = [Infinity, Infinity, Infinity];
    const max: Vec3 = [-Infinity, -Infinity, -Infinity];
    for (let i = 0; i < this._vc; i++) {
      for (let k = 0; k < 3; k++) {
        const v = this._pos[i * 3 + k];
        if (v < min[k]) min[k] = v;
        if (v > max[k]) max[k] = v;
      }
    }
    return { min, max };
  }

  clone(): MeshBuilder {
    const b = new MeshBuilder();
    b.append(this);
    b.parts = this.parts.map((p) => ({ ...p }));
    b.normalMode = { ...this.normalMode };
    return b;
  }

  // ------------------------------------------------------------------ normals

  /**
   * Weld groups by quantized position: returns for every vertex the index of the first vertex
   * sharing its position (within `eps`).
   */
  weldMap(eps = 1e-4): Int32Array {
    const vc = this._vc;
    const out = new Int32Array(vc);
    let cap = 64;
    while (cap < vc * 2) cap <<= 1;
    const mask = cap - 1;
    const head = new Int32Array(cap).fill(-1);
    const next = new Int32Array(vc);
    const inv = 1 / eps;
    const q = new Int32Array(vc * 3);
    const pos = this._pos;
    for (let i = 0; i < vc; i++) {
      const i3 = i * 3;
      const qx = Math.round(pos[i3] * inv);
      const qy = Math.round(pos[i3 + 1] * inv);
      const qz = Math.round(pos[i3 + 2] * inv);
      q[i3] = qx;
      q[i3 + 1] = qy;
      q[i3 + 2] = qz;
      const b = (Math.imul(qx, 73856093) ^ Math.imul(qy, 19349663) ^ Math.imul(qz, 83492791)) & mask;
      let found = -1;
      for (let j = head[b]; j >= 0; j = next[j]) {
        const j3 = j * 3;
        if (q[j3] === qx && q[j3 + 1] === qy && q[j3 + 2] === qz) {
          found = j;
          break;
        }
      }
      if (found < 0) {
        next[i] = head[b];
        head[b] = i;
        out[i] = i;
      } else out[i] = found;
    }
    return out;
  }

  /** Raw (area-weighted, unnormalized) face normals, 3 per triangle. */
  faceNormals(): Float64Array {
    const tc = this._ic / 3;
    const fn = new Float64Array(tc * 3);
    const p = this._pos, idx = this._idx;
    for (let t = 0; t < tc; t++) {
      const a = idx[t * 3] * 3, b = idx[t * 3 + 1] * 3, c = idx[t * 3 + 2] * 3;
      const abx = p[b] - p[a], aby = p[b + 1] - p[a + 1], abz = p[b + 2] - p[a + 2];
      const acx = p[c] - p[a], acy = p[c + 1] - p[a + 1], acz = p[c + 2] - p[a + 2];
      fn[t * 3] = aby * acz - abz * acy;
      fn[t * 3 + 1] = abz * acx - abx * acz;
      fn[t * 3 + 2] = abx * acy - aby * acx;
    }
    return fn;
  }

  /** Recomputes normals. Default mode `smooth` (outline-safe). Returns this. */
  computeNormals(opts: ComputeNormalsOptions = {}): this {
    const mode = opts.mode ?? 'smooth';
    this.normalMode = { ...opts, mode };
    if (mode === 'flat') return this.computeFlat();
    const eps = opts.weldEpsilon ?? 1e-4;
    const weld = this.weldMap(eps);
    const fn = this.faceNormals();
    const tc = this._ic / 3;
    if (mode === 'smooth') {
      const acc = new Float64Array(this._vc * 3);
      for (let t = 0; t < tc; t++) {
        for (let k = 0; k < 3; k++) {
          const g = weld[this._idx[t * 3 + k]] * 3;
          acc[g] += fn[t * 3];
          acc[g + 1] += fn[t * 3 + 1];
          acc[g + 2] += fn[t * 3 + 2];
        }
      }
      for (let i = 0; i < this._vc; i++) {
        const g = weld[i] * 3;
        this.writeNormal(i, acc[g], acc[g + 1], acc[g + 2]);
      }
      return this;
    }
    // angle mode: per corner, blend only faces within the crease angle, then split vertices as needed
    const cosT = Math.cos(((opts.angle ?? 40) * Math.PI) / 180);
    // incident faces per weld group (CSR)
    const counts = new Int32Array(this._vc + 1);
    for (let i = 0; i < this._ic; i++) counts[weld[this._idx[i]] + 1]++;
    for (let i = 0; i < this._vc; i++) counts[i + 1] += counts[i];
    const fill = counts.slice(0, this._vc);
    const faces = new Int32Array(this._ic);
    for (let i = 0; i < this._ic; i++) faces[fill[weld[this._idx[i]]]++] = (i / 3) | 0;
    const unit = new Float64Array(tc * 3);
    const valid = new Uint8Array(tc);
    for (let t = 0; t < tc; t++) {
      const t3 = t * 3;
      const x = fn[t3], y = fn[t3 + 1], z = fn[t3 + 2];
      const l = Math.sqrt(x * x + y * y + z * z);
      if (l > 1e-14) {
        valid[t] = 1;
        unit[t3] = x / l;
        unit[t3 + 1] = y / l;
        unit[t3 + 2] = z / l;
      }
    }
    const cornerN = new Float64Array(this._ic * 3);
    for (let i = 0; i < this._ic; i++) {
      const t = (i / 3) | 0;
      const g = weld[this._idx[i]];
      let sx = 0, sy = 0, sz = 0;
      for (let j = counts[g]; j < counts[g + 1]; j++) {
        const f = faces[j];
        if (!valid[f]) continue;
        if (valid[t] && unit[f * 3] * unit[t * 3] + unit[f * 3 + 1] * unit[t * 3 + 1] + unit[f * 3 + 2] * unit[t * 3 + 2] < cosT) continue;
        sx += fn[f * 3];
        sy += fn[f * 3 + 1];
        sz += fn[f * 3 + 2];
      }
      const l = Math.sqrt(sx * sx + sy * sy + sz * sz);
      if (l > 1e-14) {
        cornerN[i * 3] = sx / l;
        cornerN[i * 3 + 1] = sy / l;
        cornerN[i * 3 + 2] = sz / l;
      } else {
        cornerN[i * 3 + 1] = 1;
      }
    }
    // dedupe corners per original vertex by normal
    this.rebuildFromCorners(cornerN, true);
    return this;
  }

  private writeNormal(i: number, x: number, y: number, z: number): void {
    const l = Math.sqrt(x * x + y * y + z * z);
    if (l > 1e-14) {
      this._nrm[i * 3] = x / l;
      this._nrm[i * 3 + 1] = y / l;
      this._nrm[i * 3 + 2] = z / l;
    } else {
      const ex = this._nrm[i * 3], ey = this._nrm[i * 3 + 1], ez = this._nrm[i * 3 + 2];
      const el = Math.sqrt(ex * ex + ey * ey + ez * ez);
      if (el > 1e-6) {
        this._nrm[i * 3] = ex / el;
        this._nrm[i * 3 + 1] = ey / el;
        this._nrm[i * 3 + 2] = ez / el;
      } else this.setNormal(i, 0, 1, 0);
    }
  }

  private computeFlat(): this {
    const fn = this.faceNormals();
    const ic = this._ic;
    const cornerN = new Float64Array(ic * 3);
    const tc = (ic / 3) | 0;
    for (let t = 0; t < tc; t++) {
      const fx = fn[t * 3], fy = fn[t * 3 + 1], fz = fn[t * 3 + 2];
      const l = Math.sqrt(fx * fx + fy * fy + fz * fz);
      const nx = l > 1e-14 ? fx / l : 0;
      const ny = l > 1e-14 ? fy / l : 1;
      const nz = l > 1e-14 ? fz / l : 0;
      const o = t * 9;
      cornerN[o] = nx; cornerN[o + 1] = ny; cornerN[o + 2] = nz;
      cornerN[o + 3] = nx; cornerN[o + 4] = ny; cornerN[o + 5] = nz;
      cornerN[o + 6] = nx; cornerN[o + 7] = ny; cornerN[o + 8] = nz;
    }
    this.rebuildFromCorners(cornerN, false);
    return this;
  }

  /**
   * Rebuilds the vertex buffer from triangle corners. `cornerN` gives each corner's normal. With `share`,
   * corners of the same original vertex with (nearly) equal normals share one new vertex; without it every
   * corner gets its own vertex. Unreferenced vertices are dropped. Parts are remapped.
   */
  private rebuildFromCorners(cornerN: Float64Array, share: boolean): void {
    this.endPart();
    const oldPos = this._pos, oldUv = this._uv, oldCol = this._col, oldTan = this._tan;
    const ic = this._ic;
    const nPos = new Float32Array(ic * 3);
    const nNrm = new Float32Array(ic * 3);
    const nUv = new Float32Array(ic * 2);
    const nCol = new Float32Array(ic * 4);
    const nTan = oldTan ? new Float32Array(ic * 4) : null;
    // per original vertex: linked list of new vertices created from it
    const head = new Int32Array(this._vc).fill(-1);
    const next = new Int32Array(ic).fill(-1);
    let vc = 0;
    const newIdx = new Uint32Array(ic);
    for (let i = 0; i < ic; i++) {
      const orig = this._idx[i];
      const nx = cornerN[i * 3], ny = cornerN[i * 3 + 1], nz = cornerN[i * 3 + 2];
      let id = -1;
      if (share) {
        for (let j = head[orig]; j >= 0; j = next[j]) {
          if (nNrm[j * 3] * nx + nNrm[j * 3 + 1] * ny + nNrm[j * 3 + 2] * nz > 0.99999) {
            id = j;
            break;
          }
        }
      }
      if (id < 0) {
        id = vc++;
        next[id] = head[orig];
        head[orig] = id;
        nPos.set(oldPos.subarray(orig * 3, orig * 3 + 3), id * 3);
        nNrm[id * 3] = nx;
        nNrm[id * 3 + 1] = ny;
        nNrm[id * 3 + 2] = nz;
        nUv.set(oldUv.subarray(orig * 2, orig * 2 + 2), id * 2);
        nCol.set(oldCol.subarray(orig * 4, orig * 4 + 4), id * 4);
        if (nTan && oldTan) nTan.set(oldTan.subarray(orig * 4, orig * 4 + 4), id * 4);
      }
      newIdx[i] = id;
    }
    // remap parts by their index ranges (new vertices are created in corner order)
    for (const p of this.parts) {
      let lo = Infinity, hi = -1;
      for (let i = p.indexStart; i < p.indexStart + p.indexCount; i++) {
        lo = Math.min(lo, newIdx[i]);
        hi = Math.max(hi, newIdx[i]);
      }
      p.vertexStart = hi < 0 ? vc : lo;
      p.vertexCount = hi < 0 ? 0 : hi - lo + 1;
    }
    this._pos = nPos;
    this._nrm = nNrm;
    this._uv = nUv;
    this._col = nCol;
    this._tan = nTan;
    this._idx = newIdx;
    this._vc = vc;
  }

  /**
   * Computes per-vertex tangents (xyz + handedness w) from UVs. Only needed for normal-mapped materials.
   */
  computeTangents(): this {
    const vc = this._vc;
    const tan1 = new Float64Array(vc * 3);
    const tan2 = new Float64Array(vc * 3);
    const p = this._pos, uv = this._uv, idx = this._idx;
    for (let i = 0; i < this._ic; i += 3) {
      const a = idx[i], b = idx[i + 1], c = idx[i + 2];
      const x1 = p[b * 3] - p[a * 3], y1 = p[b * 3 + 1] - p[a * 3 + 1], z1 = p[b * 3 + 2] - p[a * 3 + 2];
      const x2 = p[c * 3] - p[a * 3], y2 = p[c * 3 + 1] - p[a * 3 + 1], z2 = p[c * 3 + 2] - p[a * 3 + 2];
      const s1 = uv[b * 2] - uv[a * 2], t1 = uv[b * 2 + 1] - uv[a * 2 + 1];
      const s2 = uv[c * 2] - uv[a * 2], t2 = uv[c * 2 + 1] - uv[a * 2 + 1];
      const d = s1 * t2 - s2 * t1;
      if (Math.abs(d) < 1e-14) continue;
      const r = 1 / d;
      const sx = (t2 * x1 - t1 * x2) * r, sy = (t2 * y1 - t1 * y2) * r, sz = (t2 * z1 - t1 * z2) * r;
      const tx = (s1 * x2 - s2 * x1) * r, ty = (s1 * y2 - s2 * y1) * r, tz = (s1 * z2 - s2 * z1) * r;
      for (const v of [a, b, c]) {
        tan1[v * 3] += sx;
        tan1[v * 3 + 1] += sy;
        tan1[v * 3 + 2] += sz;
        tan2[v * 3] += tx;
        tan2[v * 3 + 1] += ty;
        tan2[v * 3 + 2] += tz;
      }
    }
    const out = new Float32Array(Math.max(this._pos.length / 3 * 4, vc * 4));
    for (let v = 0; v < vc; v++) {
      const nx = this._nrm[v * 3], ny = this._nrm[v * 3 + 1], nz = this._nrm[v * 3 + 2];
      const tx = tan1[v * 3], ty = tan1[v * 3 + 1], tz = tan1[v * 3 + 2];
      const d = nx * tx + ny * ty + nz * tz;
      let ox = tx - nx * d, oy = ty - ny * d, oz = tz - nz * d;
      let l = Math.hypot(ox, oy, oz);
      if (l < 1e-12) {
        // arbitrary perpendicular
        const ax = Math.abs(nx) < 0.9 ? 1 : 0, ay = ax ? 0 : 1;
        ox = ay * nz;
        oy = -ax * nz;
        oz = ax * ny - ay * nx;
        l = Math.hypot(ox, oy, oz) || 1;
      }
      ox /= l;
      oy /= l;
      oz /= l;
      // handedness
      const cx = ny * oz - nz * oy, cy = nz * ox - nx * oz, cz = nx * oy - ny * ox;
      const w = cx * tan2[v * 3] + cy * tan2[v * 3 + 1] + cz * tan2[v * 3 + 2] < 0 ? -1 : 1;
      out[v * 4] = ox;
      out[v * 4 + 1] = oy;
      out[v * 4 + 2] = oz;
      out[v * 4 + 3] = w;
    }
    this._tan = out;
    return this;
  }

  // ------------------------------------------------------------------ output

  /** Tight copies of the arrays. Indices are Uint16 when every index fits, else Uint32. */
  toArrays(opts: { tangents?: boolean } = {}): MeshArrays {
    this.endPart();
    if (opts.tangents && !this._tan) this.computeTangents();
    const vc = this._vc;
    const idx = this._idx.subarray(0, this._ic);
    const indices = vc <= 65535 ? Uint16Array.from(idx) : Uint32Array.from(idx);
    const out: MeshArrays = {
      positions: this._pos.slice(0, vc * 3),
      normals: this._nrm.slice(0, vc * 3),
      uvs: this._uv.slice(0, vc * 2),
      colors: this._col.slice(0, vc * 4),
      indices,
    };
    if (opts.tangents && this._tan) out.tangents = this._tan.slice(0, vc * 4);
    return out;
  }

  /** Builds a @pixi/3d Geometry3D (Uint32 indices past 65,535 vertices). */
  toGeometry(opts: ToGeometryOptions = {}): Geometry3D {
    if (this._vc === 0) throw new Error('kit: MeshBuilder.toGeometry() on an empty builder');
    const a = this.toArrays({ tangents: opts.tangents });
    return new Geometry3D({
      positions: a.positions,
      normals: a.normals,
      uvs: a.uvs,
      colors: opts.colors === false ? undefined : a.colors,
      tangents: a.tangents,
      indices: a.indices,
      quantizeNormals: opts.quantizeNormals,
      dynamic: opts.dynamic,
    });
  }
}

/**
 * Merges parts into one builder (one geometry -> one draw call per material family).
 * Each entry is a builder or `{ mesh, transform?, color? }`.
 */
export function merge(
  parts: ReadonlyArray<MeshBuilder | { mesh: MeshBuilder; transform?: TransformLike; color?: ColorLike }>,
): MeshBuilder {
  const out = new MeshBuilder();
  for (const p of parts) {
    if (p instanceof MeshBuilder) out.append(p);
    else out.append(p.mesh, p.transform, { color: p.color });
  }
  return out;
}

/** merge(...).toGeometry() in one call. */
export function mergeToGeometry(
  parts: ReadonlyArray<MeshBuilder | { mesh: MeshBuilder; transform?: TransformLike; color?: ColorLike }>,
  opts?: ToGeometryOptions,
): Geometry3D {
  return merge(parts).toGeometry(opts);
}
