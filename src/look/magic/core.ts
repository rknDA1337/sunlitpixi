import type { ShaderBit } from '@pixi/3d';

/**
 * Shared interior-mapping core (owner: magic-6, wave 6). Header-only WGSL helpers that every magic bit pulls in with
 * `requires: [magicCoreBit]`. A header function cannot read `material`, so element bits pass their uniforms in.
 *
 * Model: a flat (or gently curved) OPAQUE surface; the bit casts the view ray into a virtual volume behind it
 * (local -Y = into the surface), intersects analytic shapes (planes, a cylinder wall, boxes), shades them with 2-4 flat
 * bands and composites front to back with `mix` (no branches before derivatives). No extra pass, no depth write.
 *
 * Frame: (origin, axis x, axis y = out of the surface, axis z), orthonormal, metres. Sources: uniforms (5A, 7A),
 * per-pixel cotangent frame from uv metres (2A), per-instance varying from the model matrix (1A).
 *
 * AA rule: take `fwidth` of a CONTINUOUS coordinate or SDF in the fragment `material` slot (uniform control flow) and
 * turn SDFs into coverage with `mgAA(d, fwidth(d))`; a wide footprint fades to the mean (no shimmer at grazing views).
 */
export const MAGIC_CORE_WGSL = /* wgsl */ `
const MG_PI: f32 = 3.14159265;
const MG_TAU: f32 = 6.28318531;

// SDF (negative inside) -> pixel coverage, fw = fwidth(d) taken at the call site.
fn mgAA(d: f32, fw: f32) -> f32 {
  return clamp(0.5 - d / max(fw, 0.00001), 0.0, 1.0);
}
// Soft coverage (penumbra half width w, metres): shadows.
fn mgSoft(d: f32, w: f32) -> f32 {
  return 1.0 - smoothstep(-w, w, d);
}
// Coordinates in a frame turned by +a (rotate the point by -a).
fn mgRot(p: vec2<f32>, a: f32) -> vec2<f32> {
  let c = cos(a);
  let s = sin(a);
  return vec2<f32>(c * p.x + s * p.y, -s * p.x + c * p.y);
}
// Polar fold into one of n sectors (sector axis = +x, first axis at angle phase). Continuous across the atan2 seam.
fn mgFold(p: vec2<f32>, n: f32, phase: f32) -> vec2<f32> {
  let w = MG_TAU / max(n, 1.0);
  let a = atan2(p.y, p.x) - phase;
  let af = a - w * round(a / w);
  let r = length(p);
  return vec2<f32>(r * cos(af), r * sin(af));
}
fn mgRing(r: f32, c: f32, hw: f32) -> f32 {
  return abs(r - c) - hw;
}
// A radial bar in folded coordinates q (q.x = radius along the bar).
fn mgSpoke(q: vec2<f32>, hw: f32, r0: f32, r1: f32) -> f32 {
  return max(abs(q.y) - hw, max(r0 - q.x, q.x - r1));
}
// A tapered spire in folded coordinates: half width hw at r0, a point at r1.
fn mgSpire(q: vec2<f32>, hw: f32, r0: f32, r1: f32) -> f32 {
  let u = clamp((q.x - r0) / max(r1 - r0, 0.0001), 0.0, 1.0);
  return max(abs(q.y) - hw * (1.0 - u), max(r0 - q.x, q.x - r1));
}
// Rhombus SDF (half diagonals b), after Inigo Quilez.
fn mgRhombus(p0: vec2<f32>, b: vec2<f32>) -> f32 {
  let p = abs(p0);
  let q = b - 2.0 * p;
  let h = clamp((q.x * b.x - q.y * b.y) / dot(b, b), -1.0, 1.0);
  let d = length(p - 0.5 * b * vec2<f32>(1.0 - h, 1.0 + h));
  return d * sign(p.x * b.y + p.y * b.x - b.x * b.y);
}
// Ray (p + d t, 2D) leaving a circle of radius r from inside: the far root (0 if p is outside and moving away).
fn mgDiscExit(p: vec2<f32>, d: vec2<f32>, r: f32) -> f32 {
  let a = max(dot(d, d), 0.00000001);
  let b = dot(p, d);
  let c = dot(p, p) - r * r;
  return max((-b + sqrt(max(b * b - a * c, 0.0))) / a, 0.0);
}
// Ray reaching a circle of radius r from outside (the near root), or 1e6 when it never does.
fn mgDiscEnter(p: vec2<f32>, d: vec2<f32>, r: f32) -> f32 {
  let a = max(dot(d, d), 0.00000001);
  let b = dot(p, d);
  let c = dot(p, p) - r * r;
  let disc = b * b - a * c;
  return select(1000000.0, (-b - sqrt(max(disc, 0.0))) / a, b < 0.0 && disc > 0.0 && c > 0.0);
}
// Point in an orthonormal frame (origin o, axes ax, ay, az).
fn mgToLocal(p: vec3<f32>, o: vec3<f32>, ax: vec3<f32>, ay: vec3<f32>, az: vec3<f32>) -> vec3<f32> {
  let d = p - o;
  return vec3<f32>(dot(d, ax), dot(d, ay), dot(d, az));
}
fn mgDirToLocal(v: vec3<f32>, ax: vec3<f32>, ay: vec3<f32>, az: vec3<f32>) -> vec3<f32> {
  return vec3<f32>(dot(v, ax), dot(v, ay), dot(v, az));
}
// View ray into the volume: refracted at the surface (eta < 1 bends it toward -Y), kept going down.
fn mgIntoVolume(i: vec3<f32>, eta: f32) -> vec3<f32> {
  let r = refract(i, vec3<f32>(0.0, 1.0, 0.0), eta);
  return normalize(vec3<f32>(r.x, min(r.y, -0.05), r.z));
}
// Travelling rune pulse at a distance (m) from its origin: (gold crest, amethyst tail behind it, thin aqua lead ahead).
// Same shape as celToonBit's pulse (look-dev 5): tail x (1 - crest), lead at x = 1.3. rp = (radius, width,
// intensity, enabled); no pow: squared by hand. Mode 1 (runeOrigin.w, chest finale) uses the crest only.
fn mgPulse(dist: f32, rp: vec4<f32>, tailLen: f32) -> vec3<f32> {
  let x = (dist - rp.x) / max(rp.y * 0.55, 0.2);
  let crest = exp(-x * x);
  let behind = rp.x - dist;
  let tail = select(0.0, exp(-behind / max(tailLen, 0.1)), behind > 0.0) * (1.0 - crest);
  let xl = (x - 1.3) * 3.2;
  let lead = exp(-xl * xl);
  return vec3<f32>(crest, tail, lead);
}
// Hue-preserving soft cap (celToonBit numbers: knee 0.92, ceiling 1.12) for lit-looking interior colour.
fn mgCap(c: vec3<f32>) -> vec3<f32> {
  let pk = max(c.r, max(c.g, c.b));
  let x = max(pk - 0.92, 0.0) / 0.2;
  let m = select(pk, 0.92 + 0.2 * x / (1.0 + x), pk > 0.92);
  return c * (m / max(pk, 0.00001));
}
// Ink-picture line along the zero contour of d: coverage of a line halfPx pixels each side (fw = fwidth(d)).
fn mgInkLine(d: f32, fw: f32, halfPx: f32) -> f32 {
  return mgAA(abs(d) - halfPx * fw, fw);
}
`;

/** Header-only bit (no material fields): element bits list it in `requires`. */
export const magicCoreBit: ShaderBit = {
  name: 'sunlitMagicCore',
  gpu: { header: MAGIC_CORE_WGSL },
};
