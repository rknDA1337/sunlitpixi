import { Assets, ImageSource, Texture } from 'pixi.js';
import graniteAUrl from '../../assets/pbr/tex/granite_a.webp?url';
import graniteBUrl from '../../assets/pbr/tex/granite_b.webp?url';
import flagAUrl from '../../assets/pbr/tex/flag_a.webp?url';
import flagBUrl from '../../assets/pbr/tex/flag_b.webp?url';
import barkAUrl from '../../assets/pbr/tex/bark_a.webp?url';
import barkBUrl from '../../assets/pbr/tex/bark_b.webp?url';
import stoneAUrl from '../../assets/pbr/tex/stone_a.webp?url';
import stoneBUrl from '../../assets/pbr/tex/stone_b.webp?url';
import soilAUrl from '../../assets/pbr/tex/soil_a.webp?url';
import soilBUrl from '../../assets/pbr/tex/soil_b.webp?url';
import dirtAUrl from '../../assets/pbr/tex/dirt_a.webp?url';
import dirtBUrl from '../../assets/pbr/tex/dirt_b.webp?url';
import crystalIncUrl from '../../assets/pbr/tex/crystal_inc.webp?url';
import runeAtlasUrl from '../../assets/pbr/tex/rune_atlas.webp?url';

/**
 * Wave 7 slice texture sets (owner: pbr-7). Packed by tools/pbr/texPack.py (docs/pbr/assets.md):
 *   <set>A: rgb = albedo (display sRGB; the shader does pow 2.2), a = height
 *   <set>B: rg = OpenGL normal xy, b = roughness, a = AO
 * Height and AO live in the alpha channels, so the decode must not premultiply: createImageBitmap with
 * premultiplyAlpha 'none' + an ImageSource with alphaMode 'no-premultiply-alpha' (the WebGPU upload then copies the
 * texels as they are; checked with a GPU readback, src/look/pbr/dev/texCheck.ts). Mipmaps on, repeat, anisotropy 8.
 * Loaded once at boot (sliceEnv.ts, before the world is built) when `?slice=1`; never loaded otherwise.
 */
export type SliceTexName =
  | 'graniteA'
  | 'graniteB'
  | 'flagA'
  | 'flagB'
  | 'barkA'
  | 'barkB'
  | 'stoneA'
  | 'stoneB'
  | 'soilA'
  | 'soilB'
  | 'dirtA'
  | 'dirtB'
  | 'crystalInc'
  | 'runeAtlas';

const URLS: Record<SliceTexName, string> = {
  graniteA: graniteAUrl,
  graniteB: graniteBUrl,
  flagA: flagAUrl,
  flagB: flagBUrl,
  barkA: barkAUrl,
  barkB: barkBUrl,
  stoneA: stoneAUrl,
  stoneB: stoneBUrl,
  // pbr-7b: slice ground detail (Poly Haven dry_ground_01 = soil, stony_dirt_path = dirt; docs/pbr/assets.md)
  soilA: soilAUrl,
  soilB: soilBUrl,
  dirtA: dirtAUrl,
  dirtB: dirtBUrl,
  // pbr-7b: crystal inclusion map (1 channel, 512 px; docs/pbr/assets.md)
  crystalInc: crystalIncUrl,
  // pbr-7b: rune glyph atlas (tools/pbr/runeAtlas.py; R = V groove, G = halo)
  runeAtlas: runeAtlasUrl,
};

const KTX2_URLS = import.meta.glob('../../assets/pbr/tex/*.ktx2', { query: '?url', import: 'default', eager: true }) as Record<string, string>;
const KTX2_STEMS: Record<SliceTexName, string> = {
  graniteA: 'granite_a',
  graniteB: 'granite_b',
  flagA: 'flag_a',
  flagB: 'flag_b',
  barkA: 'bark_a',
  barkB: 'bark_b',
  stoneA: 'stone_a',
  stoneB: 'stone_b',
  soilA: 'soil_a',
  soilB: 'soil_b',
  dirtA: 'dirt_a',
  dirtB: 'dirt_b',
  crystalInc: 'crystal_inc',
  runeAtlas: 'rune_atlas',
};

export interface DataTexOptions {
  mipmaps?: boolean;
  maxAnisotropy?: number;
  thumb?: boolean;
}

const loaded = new Map<SliceTexName, Texture>();

/** Point samples (64 x 64, display rgb) of each albedo map: the graded mean (texMeanLin) normalises the vertex rule. */
const THUMB = 64;
const thumbs = new WeakMap<Texture, Float32Array>();
const meanLinCache = new WeakMap<Texture, Map<string, number>>();
const POW22_LUT = new Float32Array(256);
for (let i = 0; i < 256; i++) POW22_LUT[i] = Math.pow(i / 255, 2.2);

function sampleThumb(bmp: ImageBitmap): Float32Array {
  const c = new OffscreenCanvas(THUMB, THUMB);
  const g = c.getContext('2d', { willReadFrequently: true })!;
  g.imageSmoothingEnabled = false;
  g.drawImage(bmp, 0, 0, THUMB, THUMB);
  const img = g.getImageData(0, 0, THUMB, THUMB).data;
  const out = new Float32Array(THUMB * THUMB * 4);
  for (let o = 0; o < out.length; o += 4) {
    // the canvas keeps premultiplied texels: rgb is lost where height (alpha) is ~0; w = 0 drops those samples
    out[o] = img[o];
    out[o + 1] = img[o + 1];
    out[o + 2] = img[o + 2];
    out[o + 3] = img[o + 3] >= 8 ? 1 : 0;
  }
  return out;
}

export interface TexGrade {
  sat?: number;
  value?: number;
  contrast?: number;
  tint?: [number, number, number];
}

/** Mean linear luminance of an albedo map after the triplanar grade (sat, contrast, value, tint); 0 when unknown. */
export function texMeanLin(tex: Texture, g: TexGrade = {}): number {
  const t = thumbs.get(tex);
  if (!t) return 0;
  const sat = g.sat ?? 1;
  const con = g.contrast ?? 1;
  const val = g.value ?? 1;
  const tint = g.tint ?? [1, 1, 1];
  const key = `${sat}|${con}|${val}|${tint[0]},${tint[1]},${tint[2]}`;
  let texCache = meanLinCache.get(tex);
  const hit = texCache?.get(key);
  if (hit !== undefined) return hit;

  const identity = sat === 1 && con === 1 && val === 1 && tint[0] === 1 && tint[1] === 1 && tint[2] === 1;
  const W0 = 0.2126, W1 = 0.7152, W2 = 0.0722;
  let sum = 0;
  let n = 0;
  if (identity) {
    for (let o = 0; o < t.length; o += 4) {
      if (t[o + 3] === 0) continue;
      sum += W0 * POW22_LUT[t[o]] + W1 * POW22_LUT[t[o + 1]] + W2 * POW22_LUT[t[o + 2]];
      n++;
    }
  } else {
    const t0 = tint[0], t1 = tint[1], t2 = tint[2];
    for (let o = 0; o < t.length; o += 4) {
      if (t[o + 3] === 0) continue;
      const r0 = t[o] / 255, g0 = t[o + 1] / 255, b0 = t[o + 2] / 255;
      const lum = W0 * r0 + W1 * g0 + W2 * b0;
      const c0 = Math.max(0.45 + (lum + (r0 - lum) * sat - 0.45) * con, 0) * val * t0;
      const c1 = Math.max(0.45 + (lum + (g0 - lum) * sat - 0.45) * con, 0) * val * t1;
      const c2 = Math.max(0.45 + (lum + (b0 - lum) * sat - 0.45) * con, 0) * val * t2;
      sum += W0 * Math.pow(c0, 2.2) + W1 * Math.pow(c1, 2.2) + W2 * Math.pow(c2, 2.2);
      n++;
    }
  }
  const result = n ? sum / n : 0;
  if (!texCache) {
    texCache = new Map();
    meanLinCache.set(tex, texCache);
  }
  texCache.set(key, result);
  return result;
}

/** Decodes a packed data WebP without premultiplying or colour-managing it. */
export async function loadDataTexture(url: string, label: string, opts?: DataTexOptions): Promise<Texture> {
  const blob = await (await fetch(url)).blob();
  const bmp = await createImageBitmap(blob, { premultiplyAlpha: 'none', colorSpaceConversion: 'none' });
  const wantThumb = opts?.thumb ?? /^(slice|arch)-.*A$/.test(label);
  const thumb = wantThumb ? sampleThumb(bmp) : null;
  const tex = dataTexture(bmp, label, opts);
  if (thumb) thumbs.set(tex, thumb);
  return tex;
}

/** Wraps an ImageBitmap or canvas as a straight-alpha, mipmapped, repeating texture. */
export function dataTexture(resource: ImageBitmap | HTMLCanvasElement | OffscreenCanvas, label: string, opts?: DataTexOptions): Texture {
  const mipmaps = opts?.mipmaps ?? true;
  const source = new ImageSource({ resource, alphaMode: 'no-premultiply-alpha', autoGenerateMipmaps: mipmaps, label });
  source.style.addressMode = 'repeat';
  source.style.magFilter = 'linear';
  source.style.minFilter = 'linear';
  source.style.mipmapFilter = mipmaps ? 'linear' : 'nearest';
  source.style.maxAnisotropy = opts?.maxAnisotropy ?? 4;
  source.style.update();
  return new Texture({ source });
}

const SLICE_OPTS: Partial<Record<SliceTexName, DataTexOptions>> = {
  crystalInc: { maxAnisotropy: 1, thumb: false },
  runeAtlas: { mipmaps: false, maxAnisotropy: 1, thumb: false },
};

let sliceTexPromise: Promise<void> | null = null;

/** Loads every slice set (parallel, idempotent). Boot only. */
export function loadSliceTextures(): Promise<void> {
  sliceTexPromise ??= Promise.all(
    (Object.keys(URLS) as SliceTexName[]).map(async (k) => {
      const ktx = KTX2_URLS[`../../assets/pbr/tex/${KTX2_STEMS[k]}.ktx2`];
      if (ktx) {
        loaded.set(k, await Assets.load<Texture>(ktx));
        return;
      }
      const opts: DataTexOptions = SLICE_OPTS[k] ?? { thumb: k.endsWith('A') };
      loaded.set(k, await loadDataTexture(URLS[k], `slice-${k}`, opts));
    }),
  ).then(() => undefined);
  return sliceTexPromise;
}

/** A loaded slice texture (throws when loadSliceTextures did not run: a slice-only code path ran with the flag off). */
export function sliceTex(name: SliceTexName): Texture {
  const t = loaded.get(name);
  if (!t) throw new Error(`[pbr] slice texture ${name} not loaded`);
  return t;
}
