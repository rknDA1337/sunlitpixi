import { FlatMaterial, type Geometry3D, type ShaderBit } from '@pixi/3d';
import type { ToonMaterial } from '@pixi/3d/extras';
import type { Texture } from 'pixi.js';
import { MeshBuilder, makeCanvasTexture } from '../../geometry/kit/index.ts';
import { applyToonLook, makeToon, type ToonZone } from '../../look/materials';
import { inkMaskBit, registerInkMaskMaterial, type InkMaskTarget } from '../../look/inkMask';

/**
 * Dungeon materials and shader bits (owner: dungeon).
 *
 * The toon materials start in the look-dev factory (`makeToon`) and are then cloned with one extra bit.
 * `clone({ extraBits })` APPENDS the bit, so it runs after celToonBit and can add to its `finalColor`
 * (bits passed to `makeToon` run before celToonBit, whose `finalColor = ...` would overwrite them).
 * Emissive strengths follow docs/art-bible.md section 5 (bloom threshold 2.0, ceiling 5.0).
 */

// ---------------------------------------------------------------------------------------------
// Glow inlays (runes, channels, lancet glass, coals, flame core): vertex colour = glow colour.
// ---------------------------------------------------------------------------------------------
const dungeonGlowBit: ShaderBit = {
  name: 'dungeonGlow',
  bindings: { material: { dGlow: 'vec4<f32>' } },
  gpu: {
    fragment: {
      // dGlow: (strength, shimmer amount, time, unused)
      lobePostLighting: /* wgsl */ `
  {
    let dgP = input.vPosition;
    let dgWave = sin(dot(dgP, vec3<f32>(0.83, 0.31, 0.67)) * 1.7 - material.dGlow.z * 1.9)
               * sin(dot(dgP, vec3<f32>(-0.42, 0.9, 0.55)) * 0.9 + material.dGlow.z * 0.7);
    let dgK = material.dGlow.x * (1.0 + material.dGlow.y * dgWave);
    finalColor += albedo * dgK;
  }
`,
    },
  },
};

/** Emissive inlay material (toon-lit + glow). Registered for the rune pulse when `collect` is given. */
export function makeDungeonGlow(strength: number, shimmer: number, collect?: ToonMaterial[], label = 'dungeon-glow'): ToonMaterial {
  const base = makeToon('ember', {
    zone: 'dungeon',
    vertexColors: true,
    color: 0xffffff,
    emissive: { color: 0xffffff, strength: 0 },
    rimIntensity: 0,
    label,
  });
  const m = base.clone({ extraBits: [dungeonGlowBit] }) as ToonMaterial;
  base.destroy();
  applyToonLook(m, 'ember', 'dungeon', { emissive: { color: 0xffffff, strength: 0 } });
  m.data.dGlow = [strength, shimmer, 0, 0];
  collect?.push(m);
  return m;
}

// ---------------------------------------------------------------------------------------------
// Crystals: faceted, inner glow brightest on facets facing the eye, Fresnel rim, colour ramp
// from vertex colours (deep root -> saturated body -> pale hot tip).
// ---------------------------------------------------------------------------------------------
const crystalGlowBit: ShaderBit = {
  name: 'dungeonCrystal',
  bindings: { material: { dCrystal: 'vec4<f32>' } },
  gpu: {
    fragment: {
      // dCrystal: (body glow, rim + tip glow, pulse 0..1, lit weight)
      // Body stays under the ink filter's burn knee (1.3) so it reads as saturated cyan/magenta; only the
      // pale tips and the Fresnel rim go above the bloom threshold (2.0), peaking near 3 (< ceiling 5).
      lobePostLighting: /* wgsl */ `
  {
    let dcNdV = clamp(dot(normal, viewDir), 0.0, 1.0);
    let dcFres = pow(1.0 - dcNdV, 2.4);
    let dcMax = max(albedo.r, max(albedo.g, albedo.b));
    let dcMin = min(albedo.r, min(albedo.g, albedo.b));
    let dcPale = smoothstep(0.35, 0.8, dcMin / max(dcMax, 0.001)) * smoothstep(0.4, 0.8, dcMax);
    let dcFacing = 0.35 + 0.65 * dcNdV * dcNdV;
    let dcPulse = 0.92 + 0.08 * material.dCrystal.z;
    let dcCore = albedo * material.dCrystal.x * dcFacing * dcPulse;
    let dcTip = albedo * dcPale * material.dCrystal.y * dcPulse;
    let dcRim = mix(albedo, vec3<f32>(dcMax), 0.3) * dcFres * material.dCrystal.y * 0.8;
    finalColor = finalColor * material.dCrystal.w + dcCore + dcTip + dcRim;
  }
`,
    },
  },
};

// Electric sparks (optional, after crystalGlowBit): thin bright bands race up each crystal and flicker,
// strongest on pale tips. dSpark: (time, strength, band frequency, speed). The caller drives time (look clock).
const crystalSparkBit: ShaderBit = {
  name: 'dungeonCrystalSpark',
  bindings: { material: { dSpark: 'vec4<f32>' } },
  gpu: {
    fragment: {
      lobePostLighting: /* wgsl */ `
  {
    let dsP = input.vPosition;
    let dsCell = floor(dsP.xz * 1.7);
    let dsH = fract(sin(dot(dsCell, vec2<f32>(127.1, 311.7))) * 43758.5453);
    let dsT = material.dSpark.x * material.dSpark.w;
    let dsBand = pow(max(0.0, sin(dsP.y * material.dSpark.z - dsT * (1.0 + dsH) + dsH * 6.2831853)), 28.0);
    let dsFlick = step(0.55, fract(sin(floor(material.dSpark.x * 9.0 + dsH * 17.0) * 91.7) * 4317.3));
    let dsMax = max(albedo.r, max(albedo.g, albedo.b));
    let dsCol = mix(albedo, vec3<f32>(dsMax), 0.55);
    finalColor += dsCol * dsBand * (0.4 + 0.6 * dsFlick) * material.dSpark.y;
  }
`,
    },
  },
};

/**
 * Crystal material. `spark` > 0 adds the electric spark bit (set `data.dSpark[0]` = time on the look clock).
 * `zone` 'meadow' (wave 3, the arch crystals) lights the facets with the sun; raise `data.dCrystal[3]` (lit weight).
 */
export function makeCrystalMaterial(inner = 0.95, rim = 1.7, label = 'dungeon-crystal', spark = 0, zone: ToonZone = 'dungeon'): ToonMaterial {
  const base = makeToon('crystal', {
    zone,
    vertexColors: true,
    color: 0xffffff,
    emissive: { color: 0xffffff, strength: 0 },
    label,
  });
  const m = base.clone({ extraBits: spark > 0 ? [crystalGlowBit, crystalSparkBit] : [crystalGlowBit], flatShading: true }) as ToonMaterial;
  base.destroy();
  applyToonLook(m, 'crystal', zone, { emissive: { color: 0xffffff, strength: 0 } });
  m.data.dCrystal = [inner, rim, 0, 0.35];
  if (spark > 0) m.data.dSpark = [0, spark, 7.0, 2.6];
  return m;
}

// ---------------------------------------------------------------------------------------------
// Light beam: unlit, additive. Alpha = axial gradient (uv.y: 0 floor -> 1 window) x soft edges
// (|N.V|^k, so the silhouette dissolves) x slow streaks. Stays well under the bloom threshold.
// ---------------------------------------------------------------------------------------------
const lightBeamBit: ShaderBit = {
  name: 'dungeonLightBeam',
  bindings: { material: { dBeam: 'vec4<f32>', dBeamP: 'vec4<f32>', dBeamD: 'vec4<f32>' } },
  gpu: {
    fragment: {
      // dBeam: (r, g, b, intensity) as authored; dBeamP: (edge power, time, streak amount, floor fade)
      // dBeamD (wave 3, distance look; w = 0 off): seen from beyond x..y metres the sides soften (edge power + 2.5)
      // and the upper beam fades out from t 0.25 to t z, so a far view through a doorway shows no hard cut top
      material: /* wgsl */ `
  {
    let dbV = normalize(camera.uCameraPosition.xyz - input.vPosition);
    let dbDist = length(camera.uCameraPosition.xyz - input.vPosition);
    let dbFar = clamp((dbDist - material.dBeamD.x) / max(material.dBeamD.y - material.dBeamD.x, 1e-3), 0.0, 1.0) * material.dBeamD.w;
    let dbEdge = pow(abs(dot(normalize(normal), dbV)), material.dBeamP.x + 2.5 * dbFar);
    let dbT = clamp(input.vUV.y, 0.0, 1.0);
    let dbAxial = smoothstep(0.0, material.dBeamP.w, dbT) * (0.3 + 0.7 * dbT) * smoothstep(1.0, 0.94, dbT);
    let dbU = input.vUV.x * 6.2831853;
    let dbS = 1.0 - material.dBeamP.z * (0.5 + 0.5 * sin(dbU * 5.0 + dbT * 2.0 + material.dBeamP.y * 0.35) * sin(dbU * 3.0 - material.dBeamP.y * 0.21));
    albedo = decodeColor(material.dBeam.rgb) * material.dBeam.w;
    let dbTop = 1.0 - dbFar * smoothstep(0.25, max(material.dBeamD.z, 0.3), dbT);
    alpha = clamp(dbEdge * dbAxial * dbS * dbTop, 0.0, 1.0);
  }
`,
    },
  },
};

/** Wave 6 (magic-6, preset 3): the beam adds no light in the ink picture, so look-dev's abyss line key (red = green = 0)
 * survives under it. The same step as nave/beamMotes.ts (`bmInk`). */
const beamInkOutBit: ShaderBit = {
  name: 'dungeonBeamInkOut',
  gpu: { fragment: { material: /* wgsl */ `
  alpha = alpha * (1.0 - step(0.5, inkMaskAt(input.vPosition)));
` } },
};

export function makeBeamMaterial(color: number, intensity: number, label = 'dungeon-beam', opts: { inkOut?: boolean } = {}): FlatMaterial {
  const m = new FlatMaterial({
    alphaMode: 'blend',
    doubleSided: true,
    fog: false,
    extraBits: opts.inkOut ? [inkMaskBit, lightBeamBit, beamInkOutBit] : [lightBeamBit],
    label,
  });
  if (opts.inkOut) registerInkMaskMaterial(m as unknown as InkMaskTarget);
  m.state.blendMode = 'add';
  m.state.depthMask = false;
  const r = ((color >> 16) & 255) / 255;
  const g = ((color >> 8) & 255) / 255;
  const b = (color & 255) / 255;
  m.data.dBeam = [r, g, b, intensity];
  m.data.dBeamP = [1.6, 0, 0.35, 0.22];
  m.data.dBeamD = [0, 0, 0, 0];
  return m;
}

// ---------------------------------------------------------------------------------------------
// Light pool: unlit, additive, soft radial falloff computed in the shader (uv centre = brightest).
// A FlatMaterial with the pool TEXTURE draws a hot ring at the alpha edge; this bit does not.
// ---------------------------------------------------------------------------------------------
const lightPoolBit: ShaderBit = {
  name: 'dungeonLightPool',
  bindings: { material: { dPool: 'vec4<f32>' } },
  gpu: {
    fragment: {
      // dPool: (r, g, b, intensity) as authored
      material: /* wgsl */ `
  {
    let dpR = clamp(length(input.vUV - vec2<f32>(0.5, 0.5)) * 2.0, 0.0, 1.0);
    let dpK = 1.0 - smoothstep(0.0, 1.0, dpR);
    albedo = decodeColor(material.dPool.rgb) * material.dPool.w * dpK * dpK;
    alpha = 1.0;
  }
`,
    },
  },
};

/** Wave 6 (magic-6 / look-dev, preset 3): the pool adds no light in the ink picture, so the abyss line key
 * (red = green = 0) survives under it. The same step as `beamInkOutBit`. */
const poolInkOutBit: ShaderBit = {
  name: 'dungeonPoolInkOut',
  gpu: { fragment: { material: /* wgsl */ `
  {
    let dpInk = 1.0 - step(0.5, inkMaskAt(input.vPosition));
    albedo = albedo * dpInk;
    alpha = alpha * dpInk;
  }
` } },
};

/** Soft additive light pool for a flat quad (PlaneGeometry); stays far below the bloom threshold.
 * `inkOut`: the pool drops out of the ink picture (preset 3); the colour presets are unchanged. */
export function makePoolMaterial(color: number, intensity: number, label = 'dungeon-pool', opts: { inkOut?: boolean } = {}): FlatMaterial {
  const m = new FlatMaterial({ alphaMode: 'blend', fog: false, extraBits: opts.inkOut ? [inkMaskBit, lightPoolBit, poolInkOutBit] : [lightPoolBit], label });
  if (opts.inkOut) registerInkMaskMaterial(m as unknown as InkMaskTarget);
  m.state.blendMode = 'add';
  m.state.depthMask = false;
  m.data.dPool = [((color >> 16) & 255) / 255, ((color >> 8) & 255) / 255, (color & 255) / 255, intensity];
  return m;
}

/**
 * Elliptic beam frustum from the floor (uv.y = 0) to the window (uv.y = 1), in world/parent space.
 * `bottom`/`top` are centres; radii are [along a, along b] where a = horizontal axis across the beam.
 */
export function buildBeamGeometry(
  bottom: [number, number, number],
  top: [number, number, number],
  rBottom: [number, number],
  rTop: [number, number],
  segments = 20,
  rings = 6,
): Geometry3D {
  return buildBeamBuilder(bottom, top, rBottom, rTop, segments, rings).toGeometry({ colors: false });
}

/** Same frustum as `buildBeamGeometry`, as a MeshBuilder (merge several beams into one draw). */
export function buildBeamBuilder(
  bottom: [number, number, number],
  top: [number, number, number],
  rBottom: [number, number],
  rTop: [number, number],
  segments = 20,
  rings = 6,
): MeshBuilder {
  const ax = [top[0] - bottom[0], top[1] - bottom[1], top[2] - bottom[2]];
  const len = Math.hypot(ax[0], ax[1], ax[2]);
  const d = [ax[0] / len, ax[1] / len, ax[2] / len];
  // a: horizontal, perpendicular to the beam; b = d x a
  let a = [-d[2], 0, d[0]];
  const al = Math.hypot(a[0], a[1], a[2]);
  // a vertical beam has no horizontal perpendicular from (-dz, 0, dx): fall back to +X
  a = al > 1e-4 ? [a[0] / al, a[1] / al, a[2] / al] : [1, 0, 0];
  const b = [d[1] * a[2] - d[2] * a[1], d[2] * a[0] - d[0] * a[2], d[0] * a[1] - d[1] * a[0]];
  const mb = new MeshBuilder();
  for (let r = 0; r <= rings; r++) {
    const t = r / rings;
    const ra = rBottom[0] + (rTop[0] - rBottom[0]) * t;
    const rb = rBottom[1] + (rTop[1] - rBottom[1]) * t;
    const c = [bottom[0] + ax[0] * t, bottom[1] + ax[1] * t, bottom[2] + ax[2] * t];
    for (let s = 0; s <= segments; s++) {
      const th = (s / segments) * Math.PI * 2;
      const ca = Math.cos(th);
      const sb = Math.sin(th);
      const px = c[0] + a[0] * ca * ra + b[0] * sb * rb;
      const py = c[1] + a[1] * ca * ra + b[1] * sb * rb;
      const pz = c[2] + a[2] * ca * ra + b[2] * sb * rb;
      // ellipse normal (approx.): gradient of the ellipse equation
      let nx = a[0] * ca / ra + b[0] * sb / rb;
      let ny = a[1] * ca / ra + b[1] * sb / rb;
      let nz = a[2] * ca / ra + b[2] * sb / rb;
      const nl = Math.hypot(nx, ny, nz) || 1;
      nx /= nl; ny /= nl; nz /= nl;
      mb.addVertex(px, py, pz, nx, ny, nz, s / segments, t);
    }
  }
  const row = segments + 1;
  for (let r = 0; r < rings; r++) {
    for (let s = 0; s < segments; s++) {
      const i0 = r * row + s;
      mb.quad(i0, i0 + 1, i0 + 1 + row, i0 + row);
    }
  }
  return mb;
}

// ---------------------------------------------------------------------------------------------
// dlight-13 (wave 13, `dlight13=1`): shader flame card. Unlit, additive, camera-facing (cylindrical) quad; the colour
// is computed per pixel, so tongues never stack like the 90 additive sprites did (white blob). Two noise layers rising
// at different speeds: red outer tongues, an orange -> gold body (max channel <= 1.55), and a hot core low in the
// flame (> 2.0, the only part that blooms). uv.y = 0 at the coal bed.
// ---------------------------------------------------------------------------------------------
const flameCardBit: ShaderBit = {
  name: 'dlightFlameCard',
  bindings: { material: { dFlame: 'vec4<f32>', dFlameB: 'vec4<f32>' } },
  gpu: {
    header: /* wgsl */ `
fn dflHash(p: vec2<f32>) -> f32 {
  return fract(sin(dot(p, vec2<f32>(127.1, 311.7))) * 43758.5453);
}
fn dflNoise(p: vec2<f32>) -> f32 {
  let i = floor(p);
  let f = fract(p);
  let u = f * f * (3.0 - 2.0 * f);
  let a = dflHash(i);
  let b = dflHash(i + vec2<f32>(1.0, 0.0));
  let c = dflHash(i + vec2<f32>(0.0, 1.0));
  let d = dflHash(i + vec2<f32>(1.0, 1.0));
  return mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
}
fn dflFbm(p0: vec2<f32>) -> f32 {
  var p = p0;
  var s = 0.0;
  var a = 0.5;
  for (var i = 0; i < 4; i = i + 1) {
    s = s + a * dflNoise(p);
    p = p * 2.03 + vec2<f32>(1.7, 9.2);
    a = a * 0.5;
  }
  return s / 0.9375;
}
`,
    fragment: {
      // dFlame: (look time, seed, gain = intensity x flicker, lean); dFlameB: (base radius m, core gain, card half-width m,
      // card height m). Layers (nested, cel-like soft bands): red-orange outer tongue, orange, gold inner body (<= 1.5),
      // white-hot core low in the flame (2.5, the only part over the bloom threshold). Tuned in tools/dlight13/flame_proto.py.
      material: /* wgsl */ `
  {
    let flT = material.dFlame.x;
    let flS = material.dFlame.y;
    let flY = clamp(input.vUV.y, 0.0, 1.0);
    let flX0 = (input.vUV.x - 0.5) * 2.0;
    let flSway = (0.08 * sin(flT * 2.1 + flS * 5.3) + 0.05 * sin(flT * 4.7 + flS * 2.1 + flY * 3.5) + material.dFlame.w) * flY * flY;
    let flMx = (flX0 - flSway) * material.dFlameB.z;
    let flMy = flY * material.dFlameB.w;
    let flN1 = dflFbm(vec2<f32>(flMx * 5.0 + flS * 7.1, flMy * 3.2 - flT * 3.4));
    let flN2 = dflFbm(vec2<f32>(flMx * 9.0 - flS * 3.7, flMy * 6.0 - flT * 5.6));
    let flN = flN1 * 0.7 + flN2 * 0.3;
    let flTaper = pow(clamp(1.0 - flMy / 1.25, 0.0, 1.0), 0.9);
    let flRad = material.dFlameB.x * flTaper * smoothstep(-0.05, 0.12, flMy) + 0.01;
    let flTong = 0.5 + 0.5 * sin(flMx * 18.0 + flS * 3.0 + sin(flMy * 3.0 - flT * 4.0) * 1.5 - flT * 1.3);
    let flEro = (flN - 0.5) * (0.9 + 2.2 * flMy) + (flTong - 0.5) * 0.5 * flMy;
    let flBody = 1.0 - abs(flMx) / flRad + flEro - 0.35 * flMy - smoothstep(0.9, 1.3, flMy) * 2.0;
    let flD2 = abs(flMx + 0.03 * sin(flT * 5.3 + flS)) / (flRad * 0.72 + 0.005);
    let flBody2 = 1.0 - flD2 + (flN2 - 0.5) * (0.8 + 2.4 * flMy) - 0.9 * flMy;
    let flEdge = smoothstep(1.0, 0.82, abs(flX0)) * smoothstep(1.0, 0.9, flY) * smoothstep(0.0, 0.03, flY);
    let flL0 = smoothstep(0.0, 0.144, flBody) * flEdge;
    let flL1 = smoothstep(0.12, 0.21, flBody) * smoothstep(0.0, 0.09, flBody2) * flL0;
    let flL2 = smoothstep(0.35, 0.44, flBody2) * flL1;
    let flL3 = smoothstep(0.55, 0.64, flBody2) * smoothstep(0.7, 0.25, flMy) * flL2 * material.dFlameB.y;
    let flCO = vec3<f32>(1.0, 0.24, 0.02);
    let flCM = vec3<f32>(1.38, 0.55, 0.07);
    let flCI = vec3<f32>(1.5, 1.08, 0.36);
    let flCC = vec3<f32>(2.5, 2.2, 1.5);
    var flCol = flCO * flL0 + (flCM - flCO) * flL1 + (flCI - flCM) * flL2 + (flCC - flCI) * flL3;
    // soft glow around the flame (additive on the stone; the bloom does the rest from the core)
    let flHy = flY - 0.24;
    flCol += vec3<f32>(1.0, 0.36, 0.07) * exp(-flX0 * flX0 * 2.2 - flHy * flHy * 4.5) * 0.16 * flEdge * (1.0 - flL0 * 0.6);
    albedo = flCol * material.dFlame.z;
    alpha = 1.0;
  }
`,
    },
  },
};

/** dlight-13: one flame card material (one per brazier, so each has its own seed and flicker). */
export function makeFlameCardMaterial(seed: number, size: { w: number; h: number; radius: number; scale?: number }, label = 'dlight-flame'): FlatMaterial {
  const m = new FlatMaterial({ alphaMode: 'blend', doubleSided: true, fog: false, extraBits: [flameCardBit], label });
  m.state.blendMode = 'add';
  m.state.depthMask = false;
  m.data.dFlame = [0, seed, 1, 0];
  // the shader works in flame units (tuned for a ~1.25 unit tall flame); `scale` = metres per unit
  const s = size.scale ?? 1;
  m.data.dFlameB = [size.radius, 1, (size.w * 0.5) / s, size.h / s];
  return m;
}

// ---------------------------------------------------------------------------------------------
// dlight-13 (wave 13, `dlight13=1`, `glow13=0` off): warm light pool on the stone behind a brazier. Unlit, additive
// quad 20 cm off the wall (clear of the brick relief); a soft elliptic falloff that reaches higher than it reaches down (fire light rises), a faint
// slow noise ripple and the brazier's flicker. The old particle flame lit the bricks orange; the shader card alone did not.
// ---------------------------------------------------------------------------------------------
const wallGlowBit: ShaderBit = {
  name: 'dlightWallGlow',
  bindings: { material: { dGlow: 'vec4<f32>', dGlowB: 'vec4<f32>' } },
  gpu: {
    fragment: {
      // dGlow: (look time, seed, gain = strength x flicker, unused); dGlowB: (quad width m, quad height m, centre height
      // over the quad bottom m, radius m). uv (0, 0) = bottom-left (PlaneGeometry).
      material: /* wgsl */ `
  {
    let gB = material.dGlowB;
    let gT = material.dGlow.x;
    let gS = material.dGlow.y;
    let gP = vec2<f32>((input.vUV.x - 0.5) * gB.x, input.vUV.y * gB.y - gB.z);
    // taller above the centre than below it
    let gQ = vec2<f32>(gP.x, gP.y * select(1.35, 0.72, gP.y > 0.0)) / gB.w;
    let gR2 = dot(gQ, gQ);
    let gRip = 1.0 + 0.08 * sin(gP.y * 3.1 - gT * 2.3 + gS) * sin(gP.x * 2.3 + gT * 1.7 + gS * 2.0);
    let gCore = exp(-gR2 * 2.6) * gRip;
    let gEdge = smoothstep(1.0, 0.8, abs(input.vUV.x - 0.5) * 2.0) * smoothstep(1.0, 0.85, abs(input.vUV.y - 0.5) * 2.0);
    let gCol = mix(vec3<f32>(0.95, 0.28, 0.06), vec3<f32>(1.0, 0.55, 0.18), exp(-gR2 * 7.0));
    albedo = gCol * gCore * gEdge * material.dGlow.z;
    alpha = 1.0;
  }
`,
    },
  },
};

/** dlight-13: one wall glow material per brazier (own seed and flicker). */
export function makeWallGlowMaterial(seed: number, size: { w: number; h: number; cy: number; radius: number }, label = 'dlight-wall-glow'): FlatMaterial {
  const m = new FlatMaterial({ alphaMode: 'blend', doubleSided: true, fog: false, extraBits: [wallGlowBit], label });
  m.state.blendMode = 'add';
  m.state.depthMask = false;
  m.data.dGlow = [0, seed, 1, 0];
  m.data.dGlowB = [size.w, size.h, size.cy, size.radius];
  return m;
}

// ---------------------------------------------------------------------------------------------
// Textures
// ---------------------------------------------------------------------------------------------
let flameTex: Texture | null = null;
/** Stylised flame tongue (white-hot core, soft edge), for additive particle flames. */
export function getFlameTexture(): Texture {
  if (flameTex) return flameTex;
  // Square canvas (particles are square): a narrow tongue in the middle column, tip at the top.
  flameTex = makeCanvasTexture(128, 128, (ctx, w, h) => {
    ctx.clearRect(0, 0, w, h);
    const cx = w * 0.5;
    const hw = w * 0.2;
    ctx.beginPath();
    ctx.moveTo(cx, h * 0.03);
    ctx.bezierCurveTo(cx + hw * 0.35, h * 0.3, cx + hw * 1.1, h * 0.52, cx + hw, h * 0.74);
    ctx.bezierCurveTo(cx + hw * 0.9, h * 0.95, cx - hw * 0.9, h * 0.95, cx - hw, h * 0.74);
    ctx.bezierCurveTo(cx - hw * 1.1, h * 0.52, cx - hw * 0.35, h * 0.3, cx, h * 0.03);
    ctx.closePath();
    const g = ctx.createRadialGradient(cx, h * 0.74, 1, cx, h * 0.66, h * 0.5);
    g.addColorStop(0, 'rgba(255,255,255,1)');
    g.addColorStop(0.5, 'rgba(255,255,255,0.7)');
    g.addColorStop(1, 'rgba(255,255,255,0.05)');
    ctx.filter = 'blur(2px)';
    ctx.fillStyle = g;
    ctx.fill();
    ctx.filter = 'none';
  }, { mipmaps: true, label: 'dungeon-flame' });
  return flameTex;
}

let poolTex: Texture | null = null;
/** Soft elliptic light pool (where a beam lands on the floor). */
export function getLightPoolTexture(): Texture {
  if (poolTex) return poolTex;
  poolTex = makeCanvasTexture(128, 128, (ctx, w, h) => {
    const g = ctx.createRadialGradient(w / 2, h / 2, 0, w / 2, h / 2, w / 2);
    g.addColorStop(0, 'rgba(255,255,255,0.9)');
    g.addColorStop(0.4, 'rgba(255,255,255,0.45)');
    g.addColorStop(0.75, 'rgba(255,255,255,0.12)');
    g.addColorStop(1, 'rgba(255,255,255,0)');
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, w, h);
  }, { mipmaps: true, label: 'dungeon-light-pool' });
  return poolTex;
}

let moteTex: Texture | null = null;
/** Tiny crisp dust mote (bright pin with a soft halo). */
export function getMoteTexture(): Texture {
  if (moteTex) return moteTex;
  moteTex = makeCanvasTexture(32, 32, (ctx, w, h) => {
    const g = ctx.createRadialGradient(w / 2, h / 2, 0, w / 2, h / 2, w / 2);
    g.addColorStop(0, 'rgba(255,255,255,1)');
    g.addColorStop(0.25, 'rgba(255,255,255,0.8)');
    g.addColorStop(0.5, 'rgba(255,255,255,0.18)');
    g.addColorStop(1, 'rgba(255,255,255,0)');
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, w, h);
  }, { mipmaps: true, label: 'dungeon-mote' });
  return moteTex;
}
