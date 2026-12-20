import type { ShaderBit } from '@pixi/3d';
import type { ToonMaterial } from '@pixi/3d/extras';
import { inkMaskBit, registerInkMaskMaterial } from '../inkMask';
import { makeToon } from '../materials';
import { registerLookTicker } from '../lookClock';
import { runePulseBit } from '../runePulse';
import { linScaled } from '../palette';
import { magicCoreBit } from './core';
import { MAGIC_HEX } from './magicPalette';
import { registerMagicKind } from './registry';
import { SLICE } from '../pbr/sliceFlag';
import { sliceGeodePostBits, writeSliceCrystal } from '../pbr/sliceCrystal';

/**
 * 1A, geode-heart prism gems (owner: magic-6; geometry: architecture-6, `tools/blender/dungeon/crystal_geode.py`,
 * model `dungeon/crystal_geode`, meshes `cluster` / `cluster_m`). Seam: docs/board/magic.md "2A + 1A".
 *
 * SPIKE STAGE 2: per-shard frame (vertex stage), refraction at the facet, a jade heart polytope behind the facets,
 * body depth bands, 3 view-angle bands. Debug colours via `mgdDebug` (frame probe).
 *
 * Geometry inputs (per vertex; constant per shard except the local position):
 *  - aColor1 = (x_l + 0.5, y_l + 0.5, (h + 0.2) / 3, (top + 0.2) / 3): shard-local position in metres (x_l, y_l across
 *    the axis, h along it from the shard root) and the tip height `top`;
 *  - uv0 = (axis.x + 2 n, axis.z) in object space, n = round(apothem / 0.005) (apothem at the base ring h = 0);
 *  - local x = normalize(cross(objUp, axis)) (object +X if the axis is vertical), y = cross(axis, x); a FLAT facet
 *    faces local +x;
 *  - COLOR_0 = albedo ramp (amethyst / tourmaline), alpha 1.
 */

const bindings: Record<string, 'vec4<f32>'> = {
  mgdDebug: 'vec4<f32>', // (mode: 0 off | 1 world axis | 2 local position | 3 apothem + height | 4 raw albedo, -, -, -)
  mgdHeart: 'vec4<f32>', // (heart apothem / shard apothem, heart base / shoulder, heart shoulder / shoulder, apex 0..1 to the tip)
  mgdOptics: 'vec4<f32>', // (eta air -> crystal, rim band N.V below, core band N.V above, lit weight)
  mgdGlow: 'vec4<f32>', // (body glow, rim glow, heart glow, see-through in the core band)
  mgdJade: 'vec4<f32>', // heart colour (linear)
  mgdDeep: 'vec4<f32>', // deep body colour (linear)
  mgdLife: 'vec4<f32>', // (glint 0..1, look time s, light band strength, rune pulse weight)
  mgdBandP: 'vec4<f32>', // light band: (period s, rise s, half width (of the shard height), -)
  mgdFar: 'vec4<f32>', // far read: (camera distance start m, full m, body mix to mgdFarCol, far heart value)
  mgdFarB: 'vec4<f32>', // far read: (heart stripe half width / heart apothem, -, -, -)
  mgdFarCol: 'vec4<f32>', // far body colour (linear): darker saturated violet
  mgdRimCol: 'vec4<f32>', // rim tint (linear rgb; w = weight 0..1: 0 = the albedo-derived rim)
  mgdFire: 'vec4<f32>', // opal fire on the most grazing rim facets (linear rgb; w = weight, 0 = off)
  mgdThread: 'vec4<f32>', // heart thread colour (linear rgb; w = weight, 0 = off); width = mgdFarB.z x heart apothem
};

const GEODE_HEADER = /* wgsl */ `
// Clip a ray (p + d t) against the half-space dot(n, q) <= c. s = (t enter, t exit, id of the entry plane, -).
fn mgdClip(n: vec3<f32>, c: f32, p: vec3<f32>, d: vec3<f32>, s: vec4<f32>, id: f32) -> vec4<f32> {
  let nd = dot(n, d);
  let t = (c - dot(n, p)) / select(nd, 0.000001, abs(nd) < 0.000001);
  var r = s;
  if (nd < 0.0) {
    if (t > r.x) {
      r.x = t;
      r.z = id;
    }
  } else {
    r.y = min(r.y, t);
  }
  return r;
}
`;

export const geodeBit: ShaderBit = {
  name: 'sunlitMagicGeode',
  requires: [magicCoreBit, runePulseBit],
  attributes: { aColor1: 'float32x4' },
  interStage: { mgdLoc: 'vec4<f32>', mgdAxis: 'vec4<f32>', mgdX: 'vec4<f32>' },
  bindings: { material: bindings },
  gpu: {
    header: GEODE_HEADER,
    vertex: {
      end: /* wgsl */ `
  {
    let mgdN = round(uv.x * 0.5);
    let mgdAx = uv.x - 2.0 * mgdN;
    let mgdAz = uv.y;
    let mgdAxisO = vec3<f32>(mgdAx, sqrt(max(1.0 - mgdAx * mgdAx - mgdAz * mgdAz, 0.0)), mgdAz);
    let mgdC = vec3<f32>(mgdAz, 0.0, -mgdAx); // cross(+Y, axis)
    let mgdCl = length(mgdC);
    let mgdXO = select(vec3<f32>(1.0, 0.0, 0.0), mgdC / max(mgdCl, 1e-6), mgdCl > 1e-4);
    let mgdS = length(modelMatrix3[0]);
    output.mgdLoc = input.aColor1;
    output.mgdAxis = vec4<f32>(normalize(modelMatrix3 * mgdAxisO), mgdN * 0.005);
    output.mgdX = vec4<f32>(normalize(modelMatrix3 * mgdXO), mgdS);
  }
`,
    },
    fragment: {
      lobePostLighting: /* wgsl */ `
  {
    // --- shard frame (world): A = axis, X = the facet +x direction, Y = A x X; local position in object metres ---
    let mgdA = normalize(input.mgdAxis.xyz);
    let mgdX0 = input.mgdX.xyz - mgdA * dot(input.mgdX.xyz, mgdA);
    let mgdXw = mgdX0 / max(length(mgdX0), 1e-6);
    let mgdYw = cross(mgdA, mgdXw);
    let mgdApo = max(input.mgdAxis.w, 0.02);
    let mgdP = vec3<f32>(input.mgdLoc.x - 0.5, input.mgdLoc.y - 0.5, input.mgdLoc.z * 3.0 - 0.2);
    let mgdTop = max(input.mgdLoc.w * 3.0 - 0.2, 0.1);
    // flat facet normal from the local position (affine per shard: exact per triangle), outward
    let mgdPdx = dpdx(mgdP);
    let mgdPdy = dpdy(mgdP);
    let mgdNg0 = normalize(cross(mgdPdx, mgdPdy));
    let mgdNs = vec3<f32>(dot(normal, mgdXw), dot(normal, mgdYw), dot(normal, mgdA));
    let mgdNg = select(-mgdNg0, mgdNg0, dot(mgdNg0, mgdNs) >= 0.0);
    // the refracting facet: side sector by position (a clean line along each bevel), side vs tip by the slope; the
    // bevels take the normal of their facet (their own normals would show 1 px slivers of another interior)
    let mgdSec = MG_PI / 3.0;
    let mgdTh = round(atan2(mgdP.y, mgdP.x) / mgdSec) * mgdSec;
    let mgdC = vec2<f32>(cos(mgdTh), sin(mgdTh));
    let mgdTip = mgdNg.z > 0.25;
    let mgdTipLen = 2.1 * mgdApo;
    let mgdHs = max(mgdTop - mgdTipLen, 0.15);
    let mgdSideS = 0.15 * mgdApo / mgdHs;
    let mgdTipS = 0.85 * mgdApo / mgdTipLen;
    let mgdNf = normalize(vec3<f32>(mgdC, select(mgdSideS, mgdTipS, mgdTip)));
    // a pixel quad that straddles a sector seam (its helper lanes fall in the next facet) has a jump in every
    // derivative below: there the AA width goes to zero (a clean hard step), else a dashed 0.5 line runs along the seam
    let mgdAw = select(1.0, 0.0, fwidth(mgdC.x) + fwidth(mgdC.y) > 0.001);

    // --- view ray, refracted into the shard ---
    let mgdIw = normalize(input.vPosition - camera.uCameraPosition.xyz);
    let mgdI = vec3<f32>(dot(mgdIw, mgdXw), dot(mgdIw, mgdYw), dot(mgdIw, mgdA));
    let mgdNdV = clamp(-dot(mgdI, mgdNf), 0.0, 1.0);
    let mgdR = refract(mgdI, mgdNf, material.mgdOptics.x);
    let mgdT = normalize(mgdR - mgdNf * max(dot(mgdR, mgdNf) + 0.05, 0.0));

    // --- the heart: a smaller hex prism + pyramid on the same axis, turned 30 deg (its edges face the facets) ---
    let mgdHa = material.mgdHeart.x * mgdApo;
    let mgdH0 = material.mgdHeart.y * mgdHs;
    let mgdH1 = material.mgdHeart.z * mgdHs;
    let mgdHx = mgdH1 + (mgdTop - mgdH1) * material.mgdHeart.w;
    let mgdHts = mgdHa / max(mgdHx - mgdH1, 0.02);
    var mgdS = vec4<f32>(0.0, 1000000.0, -1.0, 0.0);
    mgdS = mgdClip(vec3<f32>(0.0, 0.0, -1.0), -mgdH0, mgdP, mgdT, mgdS, 12.0);
    for (var i = 0; i < 6; i++) {
      let th = (f32(i) + 0.5) * mgdSec;
      let c2 = vec2<f32>(cos(th), sin(th));
      mgdS = mgdClip(vec3<f32>(c2, 0.0), mgdHa, mgdP, mgdT, mgdS, f32(i));
      mgdS = mgdClip(vec3<f32>(c2, mgdHts), mgdHa + mgdHts * mgdH1, mgdP, mgdT, mgdS, f32(i) + 6.0);
    }
    let mgdThick = mgdS.y - mgdS.x;
    let mgdCover = mgAA(-mgdThick, fwidth(mgdThick) * mgdAw);
    // heart facet bands: the facet normal against the ray inside (3 flat levels; the pyramid faces one step up)
    let mgdFid = mgdS.z;
    let mgdFi = select(mgdFid, mgdFid - 6.0, mgdFid >= 6.0);
    let mgdFth = (mgdFi + 0.5) * mgdSec;
    let mgdFn = select(normalize(vec3<f32>(cos(mgdFth), sin(mgdFth), select(0.0, mgdHts, mgdFid >= 6.0))), vec3<f32>(0.0, 0.0, -1.0), mgdFid > 11.5);
    let mgdFf = clamp(-dot(mgdFn, mgdT), 0.0, 1.0) + select(0.0, 0.25, mgdFid >= 5.5 && mgdFid < 11.5);
    let mgdBand = select(select(0.5, 0.78, mgdFf > 0.4), 1.0, mgdFf > 0.78);
    let mgdHeartCol = material.mgdJade.rgb * material.mgdGlow.z * mgdBand;

    // --- the body behind the facet: path to the far side of the outer shell, 2 flat depth levels ---
    var mgdE = vec4<f32>(0.0, 1000000.0, -1.0, 0.0);
    mgdE = mgdClip(vec3<f32>(0.0, 0.0, -1.0), 0.05, mgdP, mgdT, mgdE, 12.0);
    for (var i = 0; i < 6; i++) {
      let th = f32(i) * mgdSec;
      let c2 = vec2<f32>(cos(th), sin(th));
      mgdE = mgdClip(vec3<f32>(c2, mgdSideS), mgdApo, mgdP, mgdT, mgdE, f32(i));
      mgdE = mgdClip(vec3<f32>(c2, mgdTipS), 0.85 * mgdApo + mgdTipS * mgdHs, mgdP, mgdT, mgdE, f32(i) + 6.0);
    }
    let mgdL = max(mgdE.y, 0.0) / (2.0 * mgdApo);
    let mgdDeepK = mgAA(0.75 - mgdL, fwidth(mgdL) * mgdAw);
    let mgdBody = mix(albedo, material.mgdDeep.rgb, 0.35 + 0.4 * mgdDeepK) * material.mgdGlow.x;

    // far: the heart turns into a flat inner band once it is under a few pixels (no sub-pixel facets)
    let mgdFw = max(length(fwidth(mgdP)), 1e-5);
    let mgdNear = smoothstep(3.0, 6.0, mgdHa / mgdFw);
    let mgdHeartFar = material.mgdJade.rgb * material.mgdGlow.z * 0.62;
    let mgdHeartK = mix(material.mgdHeart.x * 0.5, mgdCover, mgdNear);
    let mgdInner0 = mix(mgdBody, mix(mgdHeartFar, mgdHeartCol, mgdNear), mgdHeartK);

    // thread: a thin core line on the shard axis inside the heart, refracted (the point of the inner ray closest to
    // the axis), tapering to the heart tip; off under ~1.5 px wide (no sub-pixel line). Vestibule: the jade accent;
    // meadow: the cream inner light. Weight 0 in the nave set.
    let mgdTxy = mgdT.xy;
    let mgdTc = max(-dot(mgdP.xy, mgdTxy) / max(dot(mgdTxy, mgdTxy), 1e-6), 0.0);
    let mgdQ = mgdP + mgdT * mgdTc;
    let mgdTw = material.mgdFarB.z * mgdHa * clamp((mgdHx - mgdQ.z) / max(mgdHx - mgdH1, 0.02), 0.0, 1.0);
    let mgdTd = max(length(mgdQ.xy) - mgdTw, mgdH0 - mgdQ.z);
    let mgdTpx = smoothstep(1.5, 3.0, 2.0 * material.mgdFarB.z * mgdHa / mgdFw);
    let mgdThreadK = mgAA(mgdTd, fwidth(mgdTd) * mgdAw) * mgdCover * mgdTpx * material.mgdThread.w;
    let mgdInner0t = mix(mgdInner0, material.mgdThread.rgb, mgdThreadK);

    // far read (lead C1): past ~4.5 m the body steps to a darker saturated violet (the pale rim then draws the
    // silhouette on the lighter wall) and the heart shows as a flat jade core on every facet (seen from afar the
    // refracted heart misses on most facets). Facet space: lateral offset from the facet centre line, height.
    let mgdFarK = smoothstep(material.mgdFar.x, material.mgdFar.y, length(input.vPosition - camera.uCameraPosition.xyz));
    let mgdLat = dot(mgdP.xy, vec2<f32>(-mgdC.y, mgdC.x));
    let mgdSw = material.mgdFarB.x * mgdHa * clamp((mgdHx - mgdP.z) / max(mgdHx - mgdH1, 0.02), 0.0, 1.0);
    let mgdSd = max(abs(mgdLat) - mgdSw, mgdH0 - mgdP.z);
    let mgdStripe = mgAA(mgdSd, fwidth(mgdSd) * mgdAw);
    let mgdBodyF = mix(mgdBody, material.mgdFarCol.rgb, material.mgdFar.z);
    let mgdInnerF = mix(mgdBodyF, material.mgdJade.rgb * material.mgdGlow.z * material.mgdFar.w, mgdStripe);
    let mgdInner = mix(mgdInner0t, mgdInnerF, mgdFarK);

    // --- 3 view bands: rim (grazing: pale, bright), mid, core (most see-through) ---
    let mgdFwV = max(fwidth(mgdNdV) * mgdAw, 1e-5);
    let mgdCoreK = mgAA(material.mgdOptics.z - mgdNdV, mgdFwV);
    let mgdRimK = mgAA(mgdNdV - material.mgdOptics.y, mgdFwV);
    let mgdSee = mix(mix(material.mgdGlow.w * 0.55, material.mgdGlow.w, mgdCoreK), 1.0, mgdFarK) * (1.0 - mgdRimK);
    let mgdMax = max(albedo.r, max(albedo.g, albedo.b));
    let mgdSurf = finalColor * material.mgdOptics.w + albedo * material.mgdGlow.x * 0.55;
    // opal fire: a flat tint on the facets seen most edge-on (NdV under rimBand * fire fraction), off when far
    let mgdFireK = mgAA(mgdNdV - material.mgdOptics.y * material.mgdFarB.y, mgdFwV) * (1.0 - mgdFarK) * material.mgdFire.w;
    let mgdRim = mix(mix(mix(albedo, vec3<f32>(mgdMax), 0.45), material.mgdRimCol.rgb, material.mgdRimCol.w), material.mgdFire.rgb, mgdFireK) * material.mgdGlow.y;
    // the nave glint (the old crystals' dCrystal.z: 0.5 + 0.5 sin(1.3 t)) breathes the body and the heart +-4 %
    let mgdGl = 0.92 + 0.08 * material.mgdLife.x;
    finalColor = mix(mix(mgdSurf, mgdInner, mgdSee) * mgdGl, mgdRim, mgdRimK);

    // calm light band (replaces the old flickering sparks): one flat pale band rises root -> tip on each shard, then
    // rests; per-shard phase. Height is position based, so its AA has no seam jump.
    let mgdHz = mgdP.z / mgdTop;
    // per-shard phase: a smooth hash of the shard constants (a sin-fract hash amplifies their interpolation noise into speckle)
    let mgdHash = fract(dot(input.mgdAxis.xyz, vec3<f32>(12.9898, 78.233, 37.719)) + mgdTop * 3.7 + mgdApo * 17.0);
    let mgdPh = fract(material.mgdLife.y / material.mgdBandP.x + mgdHash) * material.mgdBandP.x;
    let mgdBc = mix(-0.3, 1.3, clamp(mgdPh / material.mgdBandP.y, 0.0, 1.0));
    let mgdBandK = mgAA(abs(mgdHz - mgdBc) - material.mgdBandP.z, fwidth(mgdHz)) * step(mgdPh, material.mgdBandP.y);
    finalColor += mix(albedo, vec3<f32>(mgdMax), 0.5) * material.mgdLife.z * mgdBandK;

    // item-9 rune pulse (look-dev's shared ring, src/look/runePulse.ts; celToonBit's own add is overwritten above):
    // gold crest, amethyst afterglow, aqua lead; already x pulse.z and 0 when the pulse is off. The shards catch it.
    finalColor += ztRunePulseCol(input.vPosition.xyz, material.runePulse, material.runeOrigin) * material.mgdLife.w;
  }
`,
      end: /* wgsl */ `
  {
    let mgdMode = material.mgdDebug.x;
    if (mgdMode > 0.5) {
      let mgdL = vec3<f32>(input.mgdLoc.x - 0.5, input.mgdLoc.y - 0.5, input.mgdLoc.z * 3.0 - 0.2);
      let mgdTop = input.mgdLoc.w * 3.0 - 0.2;
      var mgdCol = 0.5 + 0.5 * normalize(input.mgdAxis.xyz);
      if (mgdMode > 1.5) {
        mgdCol = vec3<f32>(0.5 + mgdL.x / max(input.mgdAxis.w * 2.0, 0.01), 0.5 + mgdL.y / max(input.mgdAxis.w * 2.0, 0.01), clamp(mgdL.z / max(mgdTop, 0.05), 0.0, 1.0));
      }
      if (mgdMode > 2.5) {
        mgdCol = vec3<f32>(input.mgdAxis.w / 0.26, mgdTop / 2.3, 0.5 + 0.5 * input.mgdX.x);
      }
      if (mgdMode > 3.5) {
        mgdCol = albedo; // raw vertex colour (COLOR_0 ramp), unlit
      }
      if (mgdMode > 4.5) {
        // grass key (look-dev's filter folK, inkFilterEffect.ts) on this lit colour before fog: red = keyed (creases
        // fade in p2/p4); else grey, brighter = closer to the key start (margin -0.3 dark .. 0.08 white)
        let mgdGm = (finalColor.g - max(finalColor.r, finalColor.b)) / max(finalColor.g, 1e-4);
        let mgdGk = smoothstep(0.08, 0.2, mgdGm);
        mgdCol = mix(vec3<f32>(clamp((mgdGm + 0.3) / 0.38, 0.0, 1.0)), vec3<f32>(1.0, 0.0, 0.0), mgdGk);
      }
      if (mgdMode > 5.5) {
        // bloom heat (stock bright pass: MAX channel, threshold 2.0, soft knee from 1.0) on this lit colour before fog:
        // grey < 1.0 (no bloom; brighter = closer), orange 1.0-1.6 (soft knee, <= ~6 %), red 1.6-2.0, white >= 2.0
        let mgdBm = max(finalColor.r, max(finalColor.g, finalColor.b));
        let mgdBh = select(vec3<f32>(0.5 * clamp(mgdBm, 0.0, 1.0)), vec3<f32>(1.0, 0.55, 0.0), mgdBm >= 1.0);
        mgdCol = select(select(mgdBh, vec3<f32>(1.0, 0.0, 0.0), mgdBm >= 1.6), vec3<f32>(1.0), mgdBm >= 2.0);
      }
      finalColor = mgdCol;
    }
  }
`,
    },
  },
};

export const GEODE_POST_BITS: ShaderBit[] = [inkMaskBit, geodeBit];

export interface GeodeTuning {
  /**
   * 0 off; 1 shard axis; 2 shard-local position; 3 frame size; 4 raw albedo; 5 grass-key margin (red = keyed);
   * 6 bloom heat (max channel: grey < 1.0, orange soft knee, red >= 1.6, white >= 2.0).
   */
  debug: number;
  heart: [number, number, number, number];
  eta: number;
  rimBand: number;
  coreBand: number;
  lit: number;
  bodyGlow: number;
  rimGlow: number;
  heartGlow: number;
  see: number;
  jade: [number, number];
  deep: [number, number];
  /** Light band: strength (pale add), period s, rise s (root -> tip), half width (fraction of the shard height). */
  band: [number, number, number, number];
  /** Far read: camera distance start / full (m), body mix to farCol, far heart value; heart stripe width; far body. */
  far: [number, number, number, number];
  farStripe: number;
  farCol: [number, number];
  /** Rim tint: colour, value, weight (0 = the albedo-derived rim). */
  rimCol: [number, number, number];
  /** Opal fire on the most grazing rim facets: colour, value, weight (0 = off), fraction of rimBand. */
  fire: [number, number, number, number];
  /** Heart thread (thin refracted core line): colour, value, weight (0 = off), width as a fraction of the heart apothem. */
  thread: [number, number, number, number];
  /** Rune pulse weight on the shards (item 9 ring; 0 = off). */
  pulse: number;
}

// CROWN KEY (look-dev C3, TEAM.md s8): far heart lit red/green >= ~0.018 (crown-key gate 0.012; keys at 0.023); never
// light the heart cooler; the pulse only adds red. Jade's blue/green (0.53) sits inside the key window, so red/green is
// the only guard on the far hearts: do not push them toward a red-free green.
/** Dungeon set (nave bays). */
export const GEODE_TUNING: GeodeTuning = {
  debug: 0,
  heart: [0.28, 0.15, 0.6, 0.35],
  eta: 1 / 1.55,
  rimBand: 0.3,
  coreBand: 0.62,
  lit: 0,
  bodyGlow: 1.0,
  rimGlow: 1.15,
  heartGlow: 1.0,
  see: 0.8,
  jade: [MAGIC_HEX.jade, 1.0],
  deep: [MAGIC_HEX.amethystDeep, 0.6],
  band: [0.5, 4.5, 1.6, 0.08],
  far: [4.5, 8.0, 0.75, 1.4],
  farStripe: 0.75,
  farCol: [MAGIC_HEX.amethystDeep, 0.5],
  rimCol: [MAGIC_HEX.cream, 1.0, 0],
  fire: [MAGIC_HEX.jade, 1.0, 0, 0.5],
  thread: [MAGIC_HEX.jade, 1.0, 0, 0.1],
  pulse: 0.6,
};

/**
 * Meadow set (sunstone shards by the portal arch; COLOR_0 = the sunstone ramp, root rust -> emberOrange -> emberGold ->
 * cream tip). Lead / brief s2: sunstone body, cream moon-opal rim, liquid-gold heart, jade only as a small accent. The
 * sun shapes the facets (lit); the far read starts closer (the shards are smaller than the nave's).
 */
export const GEODE_MEADOW_TUNING: GeodeTuning = {
  ...GEODE_TUNING,
  // value + glow, not hue (lead): amber has no hue contrast on the yellow-green meadow. Saturated emberOrange shadow
  // body, hot emberGold heart + a cream thread = the inner light, a clear cream rim on the silhouette; the far set
  // glows at 7 m+ (1a-23 / 1a-24 sweeps, pick n3). Bloom: the bright pass is MAX channel (threshold 2.0, soft knee
  // from 1.0): hot accents (heart, thread, rim, far stripe = heart x far[3]) stay at max channel <= ~1.6. No jade:
  // from ~1.6 down (opal fire disabled: weight 0).
  heart: [0.3, 0.15, 0.6, 0.35],
  lit: 0.5,
  bodyGlow: 1.0,
  rimGlow: 1.3,
  heartGlow: 1.0,
  jade: [MAGIC_HEX.emberGold, 1.6],
  deep: [MAGIC_HEX.emberOrange, 0.55],
  band: [0.5, 4.5, 1.6, 0.08],
  far: [3.5, 6.5, 0.35, 1.0],
  farStripe: 0.95,
  farCol: [MAGIC_HEX.emberOrange, 0.75],
  rimCol: [MAGIC_HEX.cream, 1.25, 0.85],
  fire: [MAGIC_HEX.jade, 1.0, 0, 0.45],
  thread: [MAGIC_HEX.cream, 1.6, 1, 0.2],
  pulse: 0,
};


/**
 * Vestibule set (architecture's TS shards in the grotto and along the walls: big and close, apothem up to 0.37 m, seen
 * from ~3.5 m). Heart reads amethyst with a thin jade core thread; body is saturated
 * amethyst with inner glow, under the bloom knee under dungeon lighting.
 */
export const GEODE_VESTIBULE_TUNING: GeodeTuning = {
  ...GEODE_TUNING,
  // 1a-25 pick y2, bloom-capped: darker violet body (the silhouette reads on the lit alcove) with inner glow, a
  // luminous amethyst heart, a thin jade thread, a pale moonBeam rim. Hot accents at max channel <= ~1.6 (bright pass
  // = max channel, soft knee from 1.0); the far stripe = heart x far[3]. Light band calm (0.3 / 0.05): the pale add
  // at 0.5 / 0.08 read as a whitish slab on these big shards (1a-27bloom). Heart 2.4 with a darker, less see-through body (see 0.6, deep 0.7) keeps the heart
  // at 1.6-2.0: no pixel >= 2.0 at the grotto close view (the old cyan has none there either); ff 24.25 glow under it.
  jade: [MAGIC_HEX.amethyst, 2.4],
  deep: [MAGIC_HEX.amethystDeep, 0.7],
  bodyGlow: 1.45,
  rimGlow: 1.15,
  see: 0.6,
  rimCol: [MAGIC_HEX.moonBeam, 1.45, 0.7],
  band: [0.3, 4.5, 1.6, 0.05],
  far: [6.0, 11.0, 0.6, 1.0],
  farCol: [MAGIC_HEX.amethystDeep, 0.7],
  thread: [MAGIC_HEX.jade, 1.4, 1, 0.12],
};

/**
 * Wave 7 r2 (pbr-7b, creative-7 r4 note 1), slice on only: the nave set without its flat bands (cream light band
 * 0.5 -> 0.12, mint far stripe 0.75 -> 0.3) and with a violet-cyan heart (red/green 0.54: crown-key guard kept); the
 * slice crystal bit adds the tanzanite glass (sliceCrystal.ts 'dungeon'). Flag off: GEODE_TUNING, unchanged.
 */
const GEODE_SLICE_DUNGEON_TUNING: GeodeTuning = {
  ...GEODE_TUNING,
  band: [0.12, 4.5, 1.6, 0.08],
  farStripe: 0.3,
  jade: [0x86a6ff, 1.0],
};

/** Vault of the Solar Wyrm set: blazing sunstone ember-gold crystals with white-gold hearts (`lit = 0` for dungeon lights). */
export const GEODE_VAULT_TUNING: GeodeTuning = {
  ...GEODE_MEADOW_TUNING,
  lit: 0,
  bodyGlow: 1.1,
  rimGlow: 1.35,
  heartGlow: 1.25,
  see: 0.72,
  jade: [MAGIC_HEX.emberGold, 1.9],
  deep: [0xa82010, 0.72],
  far: [6.0, 12.0, 0.45, 1.15],
  farCol: [MAGIC_HEX.emberOrange, 0.82],
  rimCol: [MAGIC_HEX.cream, 1.32, 0.85],
  thread: [MAGIC_HEX.cream, 1.75, 1, 0.18],
  pulse: 0.7,
};

export type GeodeZone = 'dungeon' | 'meadow' | 'vestibule' | 'vault';
const TUNING: Record<GeodeZone, GeodeTuning> = {
  dungeon: SLICE.on ? GEODE_SLICE_DUNGEON_TUNING : GEODE_TUNING,
  meadow: GEODE_MEADOW_TUNING,
  vestibule: GEODE_VESTIBULE_TUNING,
  vault: GEODE_VAULT_TUNING,
};

const live = new Map<ToonMaterial, GeodeZone>();

function write(m: ToonMaterial): void {
  const t = TUNING[live.get(m) ?? 'dungeon'];
  m.data.mgdDebug = [t.debug, 0, 0, 0];
  m.data.mgdHeart = [...t.heart];
  m.data.mgdOptics = [t.eta, t.rimBand, t.coreBand, t.lit];
  m.data.mgdGlow = [t.bodyGlow, t.rimGlow, t.heartGlow, t.see];
  m.data.mgdJade = linScaled(t.jade[0], t.jade[1]);
  m.data.mgdDeep = linScaled(t.deep[0], t.deep[1]);
  m.data.mgdBandP = [t.band[1], t.band[2], t.band[3], 0];
  m.data.mgdFar = [...t.far];
  m.data.mgdFarB = [t.farStripe, t.fire[3], t.thread[3], 0];
  m.data.mgdFarCol = linScaled(t.farCol[0], t.farCol[1]);
  m.data.mgdRimCol = linScaled(t.rimCol[0], t.rimCol[1], t.rimCol[2]);
  m.data.mgdFire = linScaled(t.fire[0], t.fire[1], t.fire[2]);
  m.data.mgdThread = linScaled(t.thread[0], t.thread[1], t.thread[2]);
  life(m, lastTime);
}

let lastTime = 0;
function life(m: ToonMaterial, time: number): void {
  const t = TUNING[live.get(m) ?? 'dungeon'];
  m.data.mgdLife = [0.5 + 0.5 * Math.sin(time * 1.3), time, t.band[0], t.pulse];
}

registerLookTicker((time) => {
  lastTime = time;
  for (const m of live.keys()) {
    if (!m.data) {
      live.delete(m);
      continue;
    }
    life(m, time);
    // upload now: no other ticker updates this material (it is not in the light rig)
    m.update();
  }
});

for (const [kind, zone] of [['geode', 'dungeon'], ['geodeMeadow', 'meadow'], ['geodeVest', 'vestibule']] as const) {
  registerMagicKind(kind, {
    count: () => [...live.values()].filter((z) => z === zone).length,
    tune: (p) => {
      if (p) {
        Object.assign(TUNING[zone], p as Partial<GeodeTuning>);
        for (const m of live.keys()) {
          if (m.data) write(m);
          else live.delete(m);
        }
      }
      return JSON.parse(JSON.stringify(TUNING[zone]));
    },
  });
}

/** Writes the geode uniforms and registers the material with the ink mask and the dev hook. Returns the material. */
export function setupGeode(m: ToonMaterial, zone: GeodeZone = 'dungeon'): ToonMaterial {
  live.set(m, zone);
  write(m);
  registerInkMaskMaterial(m);
  return m;
}

export interface GeodeMaterialOptions {
  /** Pass `deps.pulseMaterials`: the shards then take the item-9 rune pulse (gold crest, amethyst afterglow). */
  collect?: ToonMaterial[];
  /**
   * 'dungeon' (default: the nave set, GEODE_TUNING), 'vestibule' (big close shards: amethyst heart + jade thread,
   * GEODE_VESTIBULE_TUNING; dungeon light) or 'meadow' (sunstone set, GEODE_MEADOW_TUNING; meadow light).
   */
  zone?: GeodeZone;
}

/**
 * The geode crystal material (dungeon zone; vertex colours = the albedo ramp; COLOR_1 = aColor1 frame data). The
 * glint and the light band run on the look clock in this module: no caller ticker writes to it (no dCrystal / dSpark).
 */
export function makeGeodeMaterial(label = 'geode-crystals', opts: GeodeMaterialOptions = {}): ToonMaterial {
  const zone = opts.zone ?? 'dungeon';
  const m = makeToon('crystal', {
    zone: zone === 'meadow' ? 'meadow' : 'dungeon',
    vertexColors: true,
    color: 0xffffff,
    emissive: { color: 0xffffff, strength: 0 },
    // wave 7 slice (pbr-7): + the slice crystal bit (facet glint, Fresnel sky rim, transmission) after geodeBit
    postBits: sliceGeodePostBits(GEODE_POST_BITS, zone),
    collect: opts.collect,
    label,
  });
  setupGeode(m, zone);
  // (pbr-7b: after setupGeode, so the slice may override the zone's rim tuning; creative-7 r2 'crystals as glass';
  // wave 7 r2 R4: the nave geodes too)
  if (SLICE.on) writeSliceCrystal(m as never, zone);
  return m;
}
