import type { ShaderBit } from '@pixi/3d';
import { sampleMeadowHeight } from '../../Heightfield';
import { WIND } from '../wind';
// (wave 9, nature-9) natField: the far-tuft ring starts at 20 m (the shipped strings when off)
import { NAT_FIELD_FAR_KEEP, NAT_FIELD_GRASS_BINDINGS, NAT_FIELD_WIDE_LINE } from '../../../look/pbr/natField';

/**
 * (wave 5, nature 6) The swipe wind ring: the meadow answers an F swipe. A ring of wind starts `ahead` m in front of
 * the player, its front runs out to r0 + reach m (ease-out over `grow` s) and dies at `life` s; the blades bow away
 * from it (strongest ahead, a little swirl along the stroke) and show their pale side. driftLife throws flower petals
 * up in a spiral when the front reaches them. Shared by meadowGrassBit (mgSwipe) and driftLife.
 */
export const SWIPE_RING = { ahead: 0.6, r0: 0.4, reach: 7.2, grow: 0.75, life: 1.05, width: 1.4 } as const;

/** Front radius (m) of the swipe ring at `age` s. */
export function swipeRingRadius(age: number): number {
  const u = Math.min(Math.max(age / SWIPE_RING.grow, 0), 1);
  return SWIPE_RING.r0 + SWIPE_RING.reach * (1 - (1 - u) * (1 - u));
}

/** Age (s) at which the ring front reaches `d` m from its centre (Infinity past its reach). */
export function swipeRingArrival(d: number): number {
  const k = (d - SWIPE_RING.r0) / SWIPE_RING.reach;
  if (k >= 1) return Infinity;
  return SWIPE_RING.grow * (1 - Math.sqrt(1 - Math.max(k, 0)));
}

/** A swipe record as WIND.swipe holds it. */
export interface SwipeRecord {
  t: number;
  x: number;
  y: number;
  z: number;
  yaw: number;
}

/**
 * A swipe (default: the last one) as the meadow sees it: ring centre (x, z), scene-time age (s) and yaw, or null when
 * there is none, it is over, it was stamped in the future (a reset clock) or the player was not on the lawn (the
 * dungeon, the air).
 */
export function meadowSwipe(S: Readonly<SwipeRecord> = WIND.swipe): { x: number; z: number; age: number; yaw: number } | null {
  const age = WIND.time - S.t;
  if (!(age >= 0 && age < SWIPE_RING.life)) return null;
  if (Math.abs(S.y - 1.7 - sampleMeadowHeight(S.x, S.z)) > 3) return null;
  return { x: S.x - Math.sin(S.yaw) * SWIPE_RING.ahead, z: S.z - Math.cos(S.yaw) * SWIPE_RING.ahead, age, yaw: S.yaw };
}

/**
 * meadowGrassBit (owner: meadow). Wind, LOD and painted colour for the batched meadow ground cover
 * (grass clumps, golden drifts, path tufts, wildflowers). Runs BEFORE celToonBit (via makeToon).
 *
 * Geometry contract: uv.y = 0 at the root .. 1 at the tip of each blade/stem (bend weight); vertex
 * colours are the painted albedo (dark roots -> bright tips); normals are "clump normals" (up + a
 * little radial), identical on both faces, so a clump lights like a soft painted volume.
 *
 * Instance data (BatchedMesh3D instanceData):
 *  mgTint  (patch r, g, b, hueAmount)  linear patch colour from meadowPatches.meadowGreen; hueAmount pulls
 *                                      the clump toward the patch hue (keeps its own value structure)
 *  mgParam (rank, stiffness, value, kind)  rank 0..1 = LOD order (1 disappears first), kind 0 grass,
 *                                      1 tuft, 2 wheat, 3 flower (kinds >= 1.5 keep their colour far away),
 *                                      4 far tuft ((wave 5 M2) the grass ring: grows in 34-42 m, shrinks away 64-75 m,
 *                                      must match MeadowGroundCover FAR_IN / FAR_OUT; folds away in the ink picture)
 * Material data:
 *  mgWind   (dirX, dirZ, gustCoord, time)  from WIND (src/world/meadow/wind.ts), written every frame
 *  mgPlayer (x, y, z, radius)              player parting
 *  mgSnail0..3 (x, y, z, radius)           (wave 5, nature 6) snail parting (unused slot: y = -999)
 *  mgSwipe  (x, z, age, yaw)               (wave 5, nature 6) swipe wind ring (SWIPE_RING); age >= life = none
 *  mgSwipe2 (x, z, age, yaw)               the swipe before it, so a second F press does not cut the first ring off
 *  mgLod    (nearCut, farCut, farColStart, farColEnd)  instances shrink away between rank cuts; far colour
 *  mgLook   (gustSheen, waveSheen, widen, sway)
 *  mgTone   (midLum, valueAmount, rootDark, tipLift)  patch VALUE (patch luminance / midLum), darker roots,
 *                                      brighter tips
 *  mgSun    (sunX, sunY, sunZ, glow)   xz normalised toward the sun; tips glow warm when looking into the sun
 *  mgGust   (r, g, b, strength)        warm sheen on the blade tips inside the gust front (linear colour)
 *  mgInk    (paper r, g, b, strokeShare) ink picture (look-dev's inkMaskBit, per pixel): the grass turns to paper
 *                                      and `strokeShare` of the clumps keep light pen strokes on their blade edges
 */
export const meadowGrassBit: ShaderBit = {
  name: 'meadowGrassWind',
  bindings: {
    instance: {
      mgTint: 'vec4<f32>',
      mgParam: 'vec4<f32>',
    },
    material: {
      mgWind: 'vec4<f32>',
      mgPlayer: 'vec4<f32>',
      mgSnail0: 'vec4<f32>',
      mgSnail1: 'vec4<f32>',
      mgSnail2: 'vec4<f32>',
      mgSnail3: 'vec4<f32>',
      mgSwipe: 'vec4<f32>',
      mgSwipe2: 'vec4<f32>',
      mgLod: 'vec4<f32>',
      mgLook: 'vec4<f32>',
      mgTone: 'vec4<f32>',
      mgSun: 'vec4<f32>',
      mgInk: 'vec4<f32>',
      mgGust: 'vec4<f32>',
      ...NAT_FIELD_GRASS_BINDINGS,
    },
  },
  gpu: {
    header: /* wgsl */ `
fn mgHash(p: vec2<f32>) -> f32 {
  var p3 = fract(vec3<f32>(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}
fn mgNoise(p: vec2<f32>) -> f32 {
  let i = floor(p);
  let f = fract(p);
  let u = f * f * (3.0 - 2.0 * f);
  return mix(mix(mgHash(i), mgHash(i + vec2<f32>(1.0, 0.0)), u.x),
             mix(mgHash(i + vec2<f32>(0.0, 1.0)), mgHash(i + vec2<f32>(1.0, 1.0)), u.x), u.y);
}
// Rolling wind field 0..1: broad waves travelling downwind, broken up by drifting noise.
fn mgWindField(p: vec2<f32>, dir: vec2<f32>, t: f32) -> f32 {
  let along = dot(p, dir);
  let across = dot(p, vec2<f32>(-dir.y, dir.x));
  let warp = mgNoise(vec2<f32>(across * 0.06, along * 0.04)) * 3.2;
  let w = sin(along * 0.26 - t * 2.0 + warp) * 0.5 + 0.5;
  let n = mgNoise(p * 0.085 - dir * (t * 1.5));
  return w * (0.4 + 0.6 * n);
}
// The shared gust front (WIND.gustCoord), ~7 m wide.
fn mgGustAt(p: vec2<f32>, dir: vec2<f32>, coord: f32) -> f32 {
  let d = dot(p, dir) - coord;
  return exp(-(d * d) / 50.0);
}
// (wave 5, nature 6) A snail parts the grass: push away from s.xyz inside radius s.w (a softer bow than the player's).
fn mgPart(p: vec3<f32>, s: vec4<f32>) -> vec2<f32> {
  let to = p.xz - s.xz;
  let d = length(to);
  let k = (1.0 - smoothstep(s.w * 0.3, s.w, d)) * (1.0 - smoothstep(1.2, 2.2, abs(p.y - s.y)));
  return (to / max(d, 0.001)) * (k * k * 1.1);
}
// (wave 5, nature 6) The swipe wind ring at p (s = centre x, z, age, yaw): x = the front (0..1, hard zero off it),
// y = the spring-back just behind it (0..1), z = the envelope over the ring's life, w = toward-the-stroke bias.
fn mgSwipeRing(p: vec2<f32>, s: vec4<f32>) -> vec4<f32> {
  let u = clamp(s.z / ${SWIPE_RING.grow.toFixed(3)}, 0.0, 1.0);
  let r = ${SWIPE_RING.r0.toFixed(3)} + ${SWIPE_RING.reach.toFixed(3)} * (1.0 - (1.0 - u) * (1.0 - u));
  let d = distance(p, s.xy);
  let x = (d - r) / ${SWIPE_RING.width.toFixed(3)};
  let front = max(1.0 - x * x, 0.0);
  let back = smoothstep(0.6, 1.4, -x) * (1.0 - smoothstep(2.4, 4.2, -x));
  let env = smoothstep(0.0, 0.06, s.z) * (1.0 - smoothstep(0.35, ${SWIPE_RING.life.toFixed(3)}, s.z));
  let n = (p - s.xy) / max(d, 0.001);
  let fwd = vec2<f32>(-sin(s.w), -cos(s.w));
  let bias = 0.35 + 0.65 * smoothstep(-0.5, 0.7, dot(n, fwd));
  return vec4<f32>(front * front, back, env, bias);
}
// The clump bend (per m of bend weight) of one swipe ring: away from the front (a little along the right-to-left
// stroke: a turn about +Y), then back past upright for a moment.
fn mgSwipeOff(p: vec2<f32>, s: vec4<f32>) -> vec2<f32> {
  let r = mgSwipeRing(p, s);
  let n = normalize(p - s.xy + vec2<f32>(0.0001, 0.0));
  let k = (r.x * 1.35 - r.y * 0.3) * r.z * r.w;
  return (n + vec2<f32>(n.y, -n.x) * 0.3) * k;
}
`,
    vertex: {
      // Function-scope locals (prefixed mg*) are read again in afterTransform.
      beforeTransform: /* wgsl */ `
  let mgOrigin = modelMatrix[3].xyz;
  let mgCamD = distance(camera.uCameraPosition.xyz, mgOrigin);
  let mgCut = mix(material.mgLod.y, material.mgLod.x, instance.mgParam.x) * select(1.0, 2.2, instance.mgParam.w > 1.5);
  let mgIsFar = instance.mgParam.w > 3.5;
  let mgKeep = select(1.0 - smoothstep(mgCut * 0.78, mgCut, mgCamD),
    ${NAT_FIELD_FAR_KEEP}, mgIsFar);
  ${NAT_FIELD_WIDE_LINE}
  let mgFlat = mix(1.0, 0.5, smoothstep(10.0, 36.0, mgCamD) * step(instance.mgParam.w, 1.5));
  // Ink picture: only the stroke clumps (mgInk.w share) and the flowers stay; the rest fold away, so the ink
  // filter's depth contours draw a few clumps instead of a scribbled carpet. Per clump (its origin), so a clump
  // changes as a whole where the wipe frontier crosses it.
  var mgInkKeep = 1.0;
  if (material.inkMask.x > 0.0 || material.inkMask.y < 1.19) {
    let mgPickV = step(fract(instance.mgParam.x * 17.13 + instance.mgParam.y * 3.71), material.mgInk.w);
    mgInkKeep = mix(1.0, select(max(mgPickV, step(2.5, instance.mgParam.w)), 0.0, mgIsFar), inkMaskAt(mgOrigin));
  }
  let mgK = mgKeep * mgInkKeep;
  position = vec4<f32>(position.x * mgK * mgWide, position.y * mgK * mgFlat, position.z * mgK * mgWide, position.w);
`,
      afterTransform: /* wgsl */ `
  if (mgK <= 0.0001) {
    clipPosition = vec4<f32>(2.0, 2.0, 2.0, 1.0);
  } else {
    let mgHgt = max(worldPosition.y - mgOrigin.y, 0.0);
    let mgV = clamp(uv.y, 0.0, 1.0);
    let mgBendW = mgHgt * mgV;
    if (mgBendW > 0.0001) {
      let mgDir = material.mgWind.xy;
      let mgT = material.mgWind.w;
      let mgStiff = instance.mgParam.y;
      let mgField = mgWindField(mgOrigin.xz, mgDir, mgT);
      let mgG = mgGustAt(mgOrigin.xz, mgDir, material.mgWind.z);
      let mgPh = mgHash(mgOrigin.xz * 1.37) * 6.2831;
      let mgFlut = sin(mgT * 4.6 + mgPh + mgV * 1.4) * 0.6 + sin(mgT * 8.3 + mgPh * 1.9) * 0.4;
      let mgPush = (0.1 + 0.55 * mgField + 1.5 * mgG) * material.mgLook.w;
      var mgOff = mgDir * ((mgPush + mgFlut * 0.07) * mgStiff * mgBendW);
      mgOff += vec2<f32>(-mgDir.y, mgDir.x) * (mgFlut * 0.08 * mgStiff * mgBendW);
      let mgTo = worldPosition.xz - material.mgPlayer.xz;
      let mgPd = length(mgTo);
      let mgPy = 1.0 - smoothstep(2.6, 4.0, abs(worldPosition.y - material.mgPlayer.y));
      let mgPk = (1.0 - smoothstep(material.mgPlayer.w * 0.2, material.mgPlayer.w, mgPd)) * mgPy;
      mgOff += (mgTo / max(mgPd, 0.001)) * (mgPk * mgPk * 1.3 * mgBendW);
      // (wave 5, nature 6) the snails part it too; flowers only get a nudge (bent over, they read as crushed)
      let mgSnFl = select(1.0, 0.25, abs(instance.mgParam.w - 3.0) < 0.5);
      mgOff += (mgPart(worldPosition.xyz, material.mgSnail0) + mgPart(worldPosition.xyz, material.mgSnail1)
        + mgPart(worldPosition.xyz, material.mgSnail2) + mgPart(worldPosition.xyz, material.mgSnail3)) * (mgBendW * mgSnFl);
      // (wave 5, nature 6) the swipe's wind ring (and the one before it): each clump bows away from the front as it
      // passes, then springs back past upright for a moment
      if (material.mgSwipe.z < ${SWIPE_RING.life.toFixed(3)}) {
        mgOff += mgSwipeOff(mgOrigin.xz, material.mgSwipe) * mgBendW;
      }
      if (material.mgSwipe2.z < ${SWIPE_RING.life.toFixed(3)}) {
        mgOff += mgSwipeOff(mgOrigin.xz, material.mgSwipe2) * mgBendW;
      }
      let mgOL = length(mgOff);
      let mgDrop = min(mgOL * mgOL / max(2.0 * mgHgt, 0.04), mgHgt * 0.7);
      worldPosition = vec4<f32>(worldPosition.x + mgOff.x, worldPosition.y - mgDrop, worldPosition.z + mgOff.y, worldPosition.w);
      clipPosition = camera.uViewProjectionMatrix * worldPosition;
    }
  }
`,
    },
    fragment: {
      material: /* wgsl */ `
  {
    let mgLuma = vec3<f32>(0.2126, 0.7152, 0.0722);
    let mgPatch = instance.mgTint.rgb;
    let mgPL = max(dot(mgPatch, mgLuma), 0.0001);
    let mgLum = dot(albedo, mgLuma);
    let mgV = clamp(input.vUV.y, 0.0, 1.0);
    // pull the blade toward the patch hue; tips keep a little of their own sunny colour (at grazing angles the
    // tips are most of what the eye sees, so they must carry the cool/warm swathes too)
    albedo = mix(albedo, mgPatch * (mgLum / mgPL), instance.mgTint.w * (1.0 - 0.35 * mgV)) * instance.mgParam.z;
    // the patch VALUE too (not only its hue): dark cool hollows, bright warm swathes (same field as the terrain)
    let mgPV = clamp(mgPL / material.mgTone.x, 0.5, 1.5);
    albedo = albedo * mix(1.0, mgPV, material.mgTone.y);
    // dark roots, bright tips (on top of the painted blade ramp)
    albedo = albedo * mix(material.mgTone.z, 1.0, smoothstep(0.0, 0.55, mgV)) * (1.0 + material.mgTone.w * mgV * mgV);
    // tips toward the sun: looking into the sun the blade tips turn translucent and glow warm (wheat: gold)
    let mgVxz = input.vPosition.xz - camera.uCameraPosition.xz;
    let mgInto = pow(max(dot(mgVxz / max(length(mgVxz), 0.001), material.mgSun.xz), 0.0), 3.0);
    let mgGlow = mgInto * mgV * mgV * material.mgSun.w;
    albedo = albedo * (1.0 + mgGlow) + vec3<f32>(0.05, 0.045, 0.0) * mgGlow;
    let mgDir = material.mgWind.xy;
    let mgP = input.vPosition.xz;
    let mgF = mgWindField(mgP, mgDir, material.mgWind.w);
    let mgG = mgGustAt(mgP, mgDir, material.mgWind.z);
    let mgSheen = (mgG * material.mgLook.x + smoothstep(0.45, 0.95, mgF) * material.mgLook.y) * mgV;
    albedo = albedo * (1.0 + mgSheen * 0.45) + vec3<f32>(0.03, 0.04, 0.0) * mgSheen;
    // the gust you can see: as the front passes, the leaning blades show their pale warm side (like wind on a hay
    // field), strongest at the tips, a soft band ~15 m wide sweeping downwind
    let mgGd = dot(mgP, mgDir) - material.mgWind.z;
    let mgGw = exp(-(mgGd * mgGd) / 110.0);
    // flowers keep their colour; the far tufts (kind 4) take the sheen too: the gust rolls across the far lawn
    let mgGs = mgGw * smoothstep(0.15, 0.9, mgV) * material.mgGust.w * max(step(instance.mgParam.w, 2.5), step(3.5, instance.mgParam.w));
    albedo = mix(albedo, material.mgGust.rgb * (0.85 + 0.3 * mgV), mgGs * 0.72) * (1.0 + 0.2 * mgGs);
    // (wave 5, nature 6) the swipe rings show the same pale side on their fronts (not on the flowers)
    var mgSs = 0.0;
    if (material.mgSwipe.z < ${SWIPE_RING.life.toFixed(3)}) {
      let mgSr = mgSwipeRing(mgP, material.mgSwipe);
      mgSs = mgSr.x * mgSr.z * mgSr.w;
    }
    if (material.mgSwipe2.z < ${SWIPE_RING.life.toFixed(3)}) {
      let mgSr2 = mgSwipeRing(mgP, material.mgSwipe2);
      mgSs = max(mgSs, mgSr2.x * mgSr2.z * mgSr2.w);
    }
    if (mgSs > 0.0) {
      mgSs = mgSs * smoothstep(0.15, 0.9, mgV) * step(instance.mgParam.w, 2.5);
      albedo = mix(albedo, material.mgGust.rgb * (0.85 + 0.3 * mgV), mgSs * 0.6) * (1.0 + 0.15 * mgSs);
    }
    let mgD = distance(camera.uCameraPosition.xyz, input.vPosition);
    let mgFar = smoothstep(material.mgLod.z, material.mgLod.w, mgD) * step(instance.mgParam.w, 1.5);
    albedo = mix(albedo, mgPatch, mgFar * 0.85);
    // (wave 5 M2) far tufts: the patch colour, a little lighter toward the tip (light flecks on the darker ground)
    albedo = select(albedo, mix(albedo, mgPatch * (0.95 + 0.35 * mgV), 0.6), instance.mgParam.w > 3.5);
    // Ink picture: paper grass; about one clump in six keeps a few light pen strokes along its upper blade
    // edges (near field only; the ink filter adds its own thin-damped depth contours). Strokes are a dark tone:
    // the filter turns dark pixels into ink spots and hatching.
    let mgEdgeW = max(0.2, fwidth(input.vUV.x) * 1.5);
    if (material.inkMask.x > 0.0 || material.inkMask.y < 1.19) {
      let mgInkK = inkMaskAt(input.vPosition);
      let mgPick = step(fract(instance.mgParam.x * 17.13 + instance.mgParam.y * 3.71), material.mgInk.w);
      let mgEdge = 1.0 - smoothstep(mgEdgeW * 0.6, mgEdgeW, 0.5 - abs(input.vUV.x - 0.5));
      // fade by distance and at grazing view (stacked tips near crests must not merge into one band)
      let mgGraze = smoothstep(0.05, 0.14, abs(input.vPosition.y - camera.uCameraPosition.y) / max(mgD, 0.001));
      let mgStroke = mgPick * mgEdge * smoothstep(0.3, 0.55, mgV) * (1.0 - smoothstep(12.0, 22.0, mgD)) * mgGraze
        * step(instance.mgParam.w, 2.5);
      albedo = mix(albedo, material.mgInk.rgb * mix(1.0, 0.07, mgStroke), mgInkK);
    }
    // Double-sided blades: the engine flips back-face normals; clump normals always point up.
    normal = select(normal, -normal, normal.y < 0.0);
  }
`,
    },
  },
};
