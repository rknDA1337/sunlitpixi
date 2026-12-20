import type { Geometry3D } from '@pixi/3d';

/**
 * Vertex-colour reference (owner: pbr-7, M2 vertex-colour rule, docs/pbr/README.md): the `pct` percentile of the
 * COLOR_0 luminance of a geometry (the "unshadowed" colour level). The PBR bits divide COLOR_0 by it, so a vertex at
 * the reference keeps the texture's own albedo and darker vertices (baked AO, darker authored slabs) scale it down.
 * Reads float32 or unorm8 / unorm16 colour attributes; returns `fallback` when the geometry has none.
 */
/** In-place iterative 3-way Quickselect for Float32Array (O(n) average, immune to duplicate plateaus). */
function selectKth(arr: Float32Array, k: number): number {
  let lo = 0;
  let hi = arr.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    const a = arr[lo], b = arr[mid], c = arr[hi];
    const pivot = (a <= b ? (b <= c ? b : a <= c ? c : a) : (a <= c ? a : b <= c ? c : b));
    let lt = lo;
    let i = lo;
    let gt = hi;
    while (i <= gt) {
      const v = arr[i];
      if (v < pivot) {
        arr[i] = arr[lt];
        arr[lt] = v;
        lt++;
        i++;
      } else if (v > pivot) {
        arr[i] = arr[gt];
        arr[gt] = v;
        gt--;
      } else {
        i++;
      }
    }
    if (k < lt) hi = lt - 1;
    else if (k > gt) lo = gt + 1;
    else return pivot;
  }
  return arr[k];
}

export function vcLumaPct(geo: Geometry3D, pct = 0.9, fallback = 1): number {
  const attrs = (geo as unknown as { attributes?: Record<string, { buffer?: { data?: unknown }; format?: string; stride?: number; offset?: number }> }).attributes ?? {};
  for (const [name, a] of Object.entries(attrs)) {
    if (!/colou?r/i.test(name) || /1$/.test(name)) continue;
    const data = a.buffer?.data;
    if (!data || !ArrayBuffer.isView(data)) continue;
    const fmt = a.format ?? 'float32x4';
    const comps = Number(fmt.slice(-1)) || 4;
    const norm = data instanceof Uint8Array ? 255 : data instanceof Uint16Array ? 65535 : 1;
    const arr = data as unknown as ArrayLike<number>;
    const n = Math.floor(arr.length / comps);
    if (n === 0) continue;
    const lum = new Float32Array(n);
    const invNorm = 1 / norm;
    const w0 = 0.2126 * invNorm, w1 = 0.7152 * invNorm, w2 = 0.0722 * invNorm;
    for (let i = 0; i < n; i++) {
      const o = i * comps;
      lum[i] = w0 * arr[o] + w1 * arr[o + 1] + w2 * arr[o + 2];
    }
    return selectKth(lum, Math.min(n - 1, Math.floor(n * pct)));
  }
  return fallback;
}
