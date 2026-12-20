/**
 * Wave 14 (perf14) runtime switches. Zero-import module so any subsystem can read flags at load time.
 * Default ON (`?perf14=0` reverts Tier-1 post/pass optimizations for clean A/B comparison against Wave 13).
 */
const q: URLSearchParams | null = typeof location === 'undefined' ? null : new URLSearchParams(location.search);
const on = q ? q.get('perf14') !== '0' : true;
const ssaoMode = q?.get('perf14Ssao');

export const PERF14 = {
  on,
  /** Fold contact-scale AO into SunlitGiEffect at half-res r8unorm (default ON; `?perf14Ssao=half` uses stock SsaoEffect at 0.5x). */
  foldSsao: on && ssaoMode !== 'half' && ssaoMode !== '0',
  halfSsao: on && ssaoMode === 'half',
  /** Cap MipChainSystemGpu levels for giPrep/refl10Prep/opaqueColorCopy (default ON; `?perf14MipCap=0` disables). */
  mipCap: on && q?.get('perf14MipCap') !== '0',
  /** Opt-in experiment: 32bpp rg11b10ufloat for sceneColor/effectChain (`?perf14Hdr11=1`). */
  hdr11: on && q?.get('perf14Hdr11') === '1',
  /** Tier-2: carved-conforming simplified outline proxies for HD GLBs (`?perf14OutlineProxy=0` disables). */
  outlineProxy: on && q?.get('perf14OutlineProxy') !== '0',
  /** Tier-2: shared Hi-Z depth pyramid + half-res water SSR (`?perf14Hiz=0` disables). */
  hiz: on && q?.get('perf14Hiz') !== '0',
  /** Tier-2: Uber-Composite + Fused Bloom-in-Ink (`?uberPost=0` disables). */
  uberPost: on && q?.get('uberPost') !== '0',
  /** Tier-2: enable WGSL `f16` ALU on supported post passes (`?perf14F16=0` disables). */
  f16: on && q?.get('perf14F16') !== '0',
} as const;
