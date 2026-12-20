/**
 * Probe grid layout (owner: lighting, wave 5 M2). Two world-aligned probe blocks, baked once at boot
 * (SunlitProbeBakery.ts) into ONE rgba16float 2D atlas of three row bands (L0, L1, L2), so a material needs one slot:
 *   giL0 = (rgb = mean radiance of the bounce light, a = t0 = mean visibility: sky (meadow), openness (dungeon))
 *   giL1 = (xyz = bounce tilt k, so bounce(n) = L0.rgb * max(0, 1 + dot(k, n)); w = escape fraction)
 *   giL2 = (xyz = visibility tilt kv, so V(n) = t0 * (1 + dot(kv, n)); w = 1 where the probe was traced)
 * Atlas layout: the y slices of a block lie side by side along u (texel u = i + Nx * j), z along v from the block's
 * row0. A lookup is two bilinear taps (the two nearest y slices) per atlas and a lerp; bilinear never crosses into
 * the next slice because the clamped coordinates stay on texel centres at the slice edges.
 */

export interface ProbeBlock {
  /** World position of probe (0, 0, 0). */
  origin: readonly [number, number, number];
  /** Probe spacing in metres (all axes). */
  spacing: number;
  dims: readonly [number, number, number];
  /** First atlas row of this block. */
  row0: number;
}

/** Meadow: x, z -64..66 m, y -20..22 m, 2 m. */
export const PROBE_MEADOW: ProbeBlock = { origin: [-64, -20, -64], spacing: 2, dims: [66, 22, 66], row0: 0 };
/** Dungeon (vestibule, nave, sanctum): x -6..26.5, y -87..-62, z -363..-295.5, 1.25 m. */
export const PROBE_DUNGEON: ProbeBlock = { origin: [-6, -87, -363], spacing: 1.25, dims: [27, 21, 55], row0: 66 };
/** World y below which a point uses the dungeon block. */
export const PROBE_ZONE_Y = -40;

/** Rows of one band (both blocks); the atlas stacks L0, L1, L2 bands. */
export const PROBE_BAND_ROWS = PROBE_DUNGEON.row0 + PROBE_DUNGEON.dims[2];
/** The control row under the three bands: per-frame look values (probeLook.ts writes them; zero = neutral). */
export const PROBE_CTRL_ROW = PROBE_BAND_ROWS * 3;
export const PROBE_ATLAS = {
  width: Math.max(PROBE_MEADOW.dims[0] * PROBE_MEADOW.dims[1], PROBE_DUNGEON.dims[0] * PROBE_DUNGEON.dims[1]),
  height: PROBE_BAND_ROWS * 3 + 1,
};

const f = (v: number): string => (Number.isInteger(v) ? `${v}.0` : `${v}`);
const v3 = (a: readonly number[]): string => `vec3<f32>(${f(a[0])}, ${f(a[1])}, ${f(a[2])})`;

/**
 * WGSL: `giProbeLocate(p)` -> the two atlas uvs, the slice lerp and a weight that fades the probes out within 4 m
 * outside a block. `giProbeEval(l0, l1, n)` -> vec4(bounce rgb for normal n, vis). Pure math: the caller taps the
 * atlases (its own sampling helpers) at `uv0` / `uv1` and mixes by `t`.
 */
export const PROBE_LOOKUP_WGSL = /* wgsl */ `
const GI_PROBE_BAND = vec2<f32>(0.0, ${f(PROBE_BAND_ROWS / PROBE_ATLAS.height)});
// control texel i (probeLook.ts PROBE_CTRL): its uv in the atlas
fn giProbeCtrlUv(i: f32) -> vec2<f32> {
  return vec2<f32>((i + 0.5) * ${f(1 / PROBE_ATLAS.width)}, ${f((PROBE_CTRL_ROW + 0.5) / PROBE_ATLAS.height)});
}
struct GiProbeLoc {
  uv0: vec2<f32>,
  uv1: vec2<f32>,
  t: f32,
  w: f32,
}
fn giProbeLocate(p: vec3<f32>) -> GiProbeLoc {
  let dun = p.y < ${f(PROBE_ZONE_Y)};
  let o = select(${v3(PROBE_MEADOW.origin)}, ${v3(PROBE_DUNGEON.origin)}, dun);
  let s = select(${f(PROBE_MEADOW.spacing)}, ${f(PROBE_DUNGEON.spacing)}, dun);
  let n = select(${v3(PROBE_MEADOW.dims)}, ${v3(PROBE_DUNGEON.dims)}, dun);
  let row0 = select(${f(PROBE_MEADOW.row0)}, ${f(PROBE_DUNGEON.row0)}, dun);
  let g = (p - o) / s;
  let gc = clamp(g, vec3<f32>(0.0), n - 1.0);
  let j0 = floor(gc.y);
  let j1 = min(j0 + 1.0, n.y - 1.0);
  let inv = vec2<f32>(${f(1 / PROBE_ATLAS.width)}, ${f(1 / PROBE_ATLAS.height)});
  // (band offsets: + GI_PROBE_BAND for L1, + 2 GI_PROBE_BAND for L2)
  let v = (gc.z + 0.5 + row0) * inv.y;
  var r: GiProbeLoc;
  r.uv0 = vec2<f32>((gc.x + 0.5 + n.x * j0) * inv.x, v);
  r.uv1 = vec2<f32>((gc.x + 0.5 + n.x * j1) * inv.x, v);
  r.t = gc.y - j0;
  r.w = 1.0 - smoothstep(0.0, 4.0, length(g - gc) * s);
  return r;
}
fn giProbeEval(l0: vec4<f32>, l1: vec4<f32>, n: vec3<f32>) -> vec4<f32> {
  return vec4<f32>(l0.rgb * max(0.0, 1.0 + dot(l1.xyz, n)), l0.a);
}
// sky visibility (meadow) / openness (dungeon) of the hemisphere around n, relative to open flat ground
// (V = 1 up, 0.5 sideways, 0 down there): 1 = as open as a lawn, 0 = closed in
fn giProbeVis(l0: vec4<f32>, l2: vec4<f32>, n: vec3<f32>) -> f32 {
  let v = clamp(l0.a * (1.0 + dot(l2.xyz, n)), 0.0, 1.0);
  return clamp((v + 0.1) / (0.6 + 0.5 * n.y), 0.0, 1.0);
}
`;
