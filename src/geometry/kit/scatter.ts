import { mulberry32 } from '../../engine/mathUtils.ts';

export interface PoissonOptions {
  /** Area: [minX, minY, maxX, maxY] (use world X/Z for ground scatter). */
  bounds: [number, number, number, number];
  /** Minimum distance between points (at density 1). */
  radius: number;
  seed?: number;
  /**
   * Density/mask 0..1 at a point. 0 = never, 1 = full density. Values in between both thin out
   * (acceptance probability) and widen spacing (radius / sqrt(density) when `densityScalesRadius`).
   */
  density?: (x: number, y: number) => number;
  /** Let low density increase spacing instead of only rejecting. Default true. */
  densityScalesRadius?: boolean;
  /** Candidate attempts per active point (Bridson's k). Default 20. */
  attempts?: number;
  /** Hard cap on output points. Default 100000. */
  maxPoints?: number;
}

/**
 * Seeded Poisson-disk sampling in 2D (Bridson), with an optional density / mask callback.
 * Deterministic for a given seed. Returns `[x, y][]`.
 * ```ts
 * const pts = poissonDisk2D({ bounds: [-40, -40, 40, 40], radius: 3, seed: 5,
 *   density: (x, z) => (isPath(x, z) ? 0 : 1) });
 * ```
 */
export function poissonDisk2D(o: PoissonOptions): [number, number][] {
  const [x0, y0, x1, y1] = o.bounds;
  const w = x1 - x0, h = y1 - y0;
  const r = o.radius;
  if (!(r > 0) || !(w > 0) || !(h > 0)) return [];
  const rand = mulberry32(o.seed ?? 1);
  const k = o.attempts ?? 18;
  const maxPts = o.maxPoints ?? 100000;
  const dens = o.density;
  const scaleR = o.densityScalesRadius ?? true;
  const cell = r / Math.SQRT2;
  const invCell = 1 / cell;
  const gw = Math.ceil(w * invCell), gh = Math.ceil(h * invCell);
  // flat grid of linked lists using typed arrays
  const gStride = gw + 1;
  const head = new Int32Array(gStride * (gh + 1)).fill(-1);
  let cap = Math.min(maxPts, Math.max(256, Math.ceil((w / r) * (h / r) * 0.85)));
  let count = 0;
  let px = new Float64Array(cap);
  let py = new Float64Array(cap);
  let radii = new Float64Array(cap);
  let next = new Int32Array(cap);
  let active = new Int32Array(cap);
  let activeLen = 0;
  const grow = () => {
    const nCap = Math.min(maxPts, cap * 2);
    const npx = new Float64Array(nCap); npx.set(px); px = npx;
    const npy = new Float64Array(nCap); npy.set(py); py = npy;
    const nr = new Float64Array(nCap); nr.set(radii); radii = nr;
    const nn = new Int32Array(nCap); nn.set(next); next = nn;
    const na = new Int32Array(nCap); na.set(active); active = na;
    cap = nCap;
  };
  const rMax = r * 4;
  const r2 = r * r;
  const baseReach = Math.ceil(r * invCell);
  const sampleRadius = (x: number, y: number): number => {
    if (!dens) return r;
    const d = dens(x, y);
    if (d <= 0) return -1;
    if (!scaleR) return rand() < d ? r : -1;
    const clamped = d < 1e-3 ? 1e-3 : d > 1 ? 1 : d;
    const rr = r / Math.sqrt(clamped);
    return rr < rMax ? rr : rMax;
  };
  const insert = (x: number, y: number, rr: number) => {
    if (count >= cap) grow();
    const i = count++;
    px[i] = x;
    py[i] = y;
    radii[i] = rr;
    active[activeLen++] = i;
    const key = Math.floor((y - y0) * invCell) * gStride + Math.floor((x - x0) * invCell);
    next[i] = head[key];
    head[key] = i;
  };
  // seed points: try a few random starts so masked areas don't block everything
  for (let s = 0; s < 64 && count === 0; s++) {
    const x = x0 + rand() * w, y = y0 + rand() * h;
    const rr = sampleRadius(x, y);
    if (rr > 0) insert(x, y, rr);
  }
  const fits = (x: number, y: number, rr: number): boolean => {
    const cx = Math.floor((x - x0) * invCell), cy = Math.floor((y - y0) * invCell);
    const reach = Math.ceil(rr * invCell);
    const rr2 = rr * rr;
    const j0 = cy - reach < 0 ? 0 : cy - reach, j1 = cy + reach > gh ? gh : cy + reach;
    const i0 = cx - reach < 0 ? 0 : cx - reach, i1 = cx + reach > gw ? gw : cx + reach;
    for (let j = j0; j <= j1; j++) {
      const row = j * gStride;
      for (let i = i0; i <= i1; i++) {
        for (let pi = head[row + i]; pi >= 0; pi = next[pi]) {
          const dx = px[pi] - x, dy = py[pi] - y;
          if (dx * dx + dy * dy < rr2) return false;
        }
      }
    }
    return true;
  };
  const fitsBase = (x: number, y: number): boolean => {
    const cx = Math.floor((x - x0) * invCell), cy = Math.floor((y - y0) * invCell);
    const j0 = cy - baseReach < 0 ? 0 : cy - baseReach, j1 = cy + baseReach > gh ? gh : cy + baseReach;
    const i0 = cx - baseReach < 0 ? 0 : cx - baseReach, i1 = cx + baseReach > gw ? gw : cx + baseReach;
    for (let j = j0; j <= j1; j++) {
      const row = j * gStride;
      for (let i = i0; i <= i1; i++) {
        for (let pi = head[row + i]; pi >= 0; pi = next[pi]) {
          const dx = px[pi] - x, dy = py[pi] - y;
          if (dx * dx + dy * dy < r2) return false;
        }
      }
    }
    return true;
  };
  // also seed a coarse lattice of attempts so disjoint masked regions all get filled
  const lattice = Math.max(4, Math.ceil(Math.max(w, h) / (r * 8)));
  for (let j = 0; j < lattice && count < maxPts; j++) {
    for (let i = 0; i < lattice && count < maxPts; i++) {
      const x = x0 + ((i + rand()) / lattice) * w, y = y0 + ((j + rand()) / lattice) * h;
      if (scaleR && !fitsBase(x, y)) continue;
      const rr = sampleRadius(x, y);
      if (rr > 0 && fits(x, y, rr)) insert(x, y, rr);
    }
  }
  const TWO_PI = Math.PI * 2;
  while (activeLen > 0 && count < maxPts) {
    const ai = Math.floor(rand() * activeLen);
    const pi = active[ai];
    const ox = px[pi], oy = py[pi];
    const pr = radii[pi];
    let found = false;
    for (let t = 0; t < k; t++) {
      const a = rand() * TWO_PI;
      const d = pr * (1 + rand());
      const x = ox + Math.cos(a) * d, y = oy + Math.sin(a) * d;
      if (x < x0 || x > x1 || y < y0 || y > y1) continue;
      if (scaleR && !fitsBase(x, y)) continue;
      const rr = sampleRadius(x, y);
      if (rr <= 0) continue;
      // Inlined grid check to avoid closure overhead in hot loop
      const cx = Math.floor((x - x0) * invCell), cy = Math.floor((y - y0) * invCell);
      const reach = Math.ceil(rr * invCell);
      const rr2 = rr * rr;
      const j0 = cy - reach < 0 ? 0 : cy - reach, j1 = cy + reach > gh ? gh : cy + reach;
      const i0 = cx - reach < 0 ? 0 : cx - reach, i1 = cx + reach > gw ? gw : cx + reach;
      let ok = true;
      outer: for (let j = j0; j <= j1; j++) {
        const row = j * gStride;
        for (let i = i0; i <= i1; i++) {
          for (let q = head[row + i]; q >= 0; q = next[q]) {
            const dx = px[q] - x, dy = py[q] - y;
            if (dx * dx + dy * dy < rr2) { ok = false; break outer; }
          }
        }
      }
      if (ok) {
        insert(x, y, rr);
        found = true;
        break;
      }
    }
    if (!found) {
      active[ai] = active[--activeLen];
    }
  }
  const out: [number, number][] = new Array(count);
  for (let i = 0; i < count; i++) out[i] = [px[i], py[i]];
  return out;
}
