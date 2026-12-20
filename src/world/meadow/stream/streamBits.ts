import type { ShaderBit } from '@pixi/3d';
import { SUN_DIR } from '../../../look/palette';

/**
 * Stream ShaderBits (owner: stream, wave 5). Both run before the toon light (they only change `albedo`), like the
 * spring basin's `springWaterBit`; both want `inkMaskBit` in `extraBits` (the ink picture turns the water to paper).
 *
 * Vertex data (ToonMaterial `vertexColors: true`):
 *  - ribbon:  uv = (metres across the water, negative = left bank | arc length along the flow, m),
 *             colour = painted depth tint (linear rgb), colour.a = edge factor 0 (centre) .. 1 (bank)
 *  - fall:    uv = (metres across | metres of drop below the lip), colour.a = edge factor 0 (centre) .. 1 (side)
 * Material data (Float32Array):
 *  - stTime = (look time s, flow speed m/s, fall length m, unused)
 *  - stSky  = (horizon r, g, b linear, grazing reflection strength)
 *  - stInk  = (paper r, g, b, amount)
 * All patterns are anchored to the course (across, along), so they bend with the stream, and fade to calm tones with
 * distance (no shimmer in the far views).
 */

const ST_NOISE_WGSL = /* wgsl */ `
fn stHash(p: vec2<f32>) -> f32 {
  var p3 = fract(vec3<f32>(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}

fn stNoise(p: vec2<f32>) -> f32 {
  let i = floor(p);
  let f = fract(p);
  let u = f * f * (3.0 - 2.0 * f);
  return mix(mix(stHash(i), stHash(i + vec2<f32>(1.0, 0.0)), u.x),
             mix(stHash(i + vec2<f32>(0.0, 1.0)), stHash(i + vec2<f32>(1.0, 1.0)), u.x), u.y);
}
`;

const INK_PAPER_WGSL = /* wgsl */ `
    if (material.inkMask.x > 0.0 || material.inkMask.y < 1.19) {
      albedo = mix(albedo, material.stInk.rgb, inkMaskAt(input.vPosition) * material.stInk.w);
    }
`;

/** The flowing water of the ribbon: pale sky streaks and white foam dashes that travel along the course. */
export const streamWaterBit: ShaderBit = {
  name: 'streamWater',
  bindings: { material: { stTime: 'vec4<f32>', stSky: 'vec4<f32>', stInk: 'vec4<f32>' } },
  gpu: {
    header: ST_NOISE_WGSL,
    fragment: {
      material: /* wgsl */ `
  var stInkOut: f32 = 0.0;
  var stStartK = vec3<f32>(1.0);
  var stRipOut: f32 = 0.0;
  var stCrest: f32 = 0.0;
  var stSpark: f32 = 0.0;
  var stSparkCore: f32 = 0.0;
  var stWetCut: bool = false;
  var stWet: f32 = 0.0;
  {
    let stU = input.vUV.x;
    let stS = input.vUV.y;
    let stE = clamp(input.vColor.a, 0.0, 1.0);
    // outer columns of the ribbon (the wet bank strip) carry colour.a 1 .. 2
    let stOut = clamp(input.vColor.a - 1.0, 0.0, 1.0);
    let stT = material.stTime.x;
    let stSp = material.stTime.y;
    let stSkyC = material.stSky.rgb;
    let stDist = length(camera.uCameraPosition.xyz - input.vPosition);
    // fine detail calms down with distance: the far read is the painted tint, the bright banks and a few streaks
    let stFar = smoothstep(26.0, 100.0, stDist);
    // the first metres match the basin's darker, bluer water (the basin sits in the oak's shade), then open up to turquoise
    stStartK = mix(vec3<f32>(0.4, 0.5, 0.63), vec3<f32>(1.0), smoothstep(0.5, 7.0, stS));
    // slow broken streaks of pale sky, stretched along the flow
    let stQ = vec2<f32>(stU * 2.1, (stS - stT * stSp) * 0.38);
    let stN1 = stNoise(stQ) * 0.62 + stNoise(stQ * 2.3 + vec2<f32>(5.2, 1.7)) * 0.38;
    let stA1 = smoothstep(0.56, 0.8, stN1) * (1.0 - stE * 0.45);
    albedo = mix(albedo, stSkyC * 0.95, mix(stA1 * 0.38, 0.1, stFar));
    // thin bright foam dashes, stronger toward the banks
    let stN2 = stNoise(vec2<f32>(stU * 3.3 + 11.0, (stS - stT * stSp * 1.3) * 0.8));
    let stW2 = max(fwidth(stN2) * 1.4, 0.03);
    // the water turns to foam as it nears the lip (stTime.w = arc length of the lip): more dashes, across the whole width
    let stLip = smoothstep(material.stTime.w - 7.0, material.stTime.w, stS) * step(1.0, material.stTime.w);
    let stTh = 0.68 - 0.24 * stLip;
    let stFoam = smoothstep(stTh - stW2, stTh + stW2, stN2) * mix(smoothstep(0.12, 0.8, stE), 1.0, stLip * 0.75);
    albedo = mix(albedo, vec3<f32>(0.9, 0.94, 0.9), mix(stFoam * 0.95, 0.16 * stE, stFar));
    // a white lip line where the sheet bends over the rim
    let stLipLine = smoothstep(material.stTime.w - 1.0, material.stTime.w - 0.15, stS) * step(1.0, material.stTime.w);
    albedo = mix(albedo, vec3<f32>(0.93, 0.97, 0.94), stLipLine * 0.8);
    // the white crest: a solid white band over the last 1-3 m before the lip and broken white patches over the last 7 m.
    // Low-frequency noise in metres and no fwidth, so it keeps its size at 60-90 m (it is lifted to white in the end slot)
    let stDL = material.stTime.w - stS;
    let stCn = stNoise(vec2<f32>(stU * 0.9 + 3.0, (stS - stT * stSp * 0.5) * 0.45));
    let stBand = 1.0 - smoothstep(1.5 + 2.2 * stCn - 0.35, 1.5 + 2.2 * stCn + 0.35, stDL);
    let stPatch = smoothstep(0.42, 0.58, stNoise(vec2<f32>(stU * 0.65 + 7.0, (stS - stT * stSp * 0.4) * 0.32))) * (1.0 - smoothstep(2.0, 8.0, stDL));
    stCrest = max(stBand, stPatch * 0.8) * step(1.0, material.stTime.w);
    // a ribbon of foam hugging each bank, broken along the flow
    let stBk = stNoise(vec2<f32>(sign(stU) * 3.0 + 1.0, (stS - stT * stSp * 0.8) * 1.5));
    let stBank = smoothstep(0.8, 0.95, stE) * smoothstep(0.3, 0.6, stBk);
    albedo = mix(albedo, vec3<f32>(0.92, 0.96, 0.92), stBank * mix(0.75, 0.5, stFar));
    // a continuous pale line right at the waterline (at least 2.5 px wide, so the water sits IN the ground, not on it)
    let stEw = max(0.1, fwidth(stE) * 2.5);
    let stEdge = smoothstep(1.0 - stEw, 1.0 - stEw * 0.5, stE);
    albedo = mix(albedo, vec3<f32>(0.93, 0.98, 0.94), stEdge * mix(0.85, 0.6, stFar));
    // thin flow lines along the stream that stay about 1.5 px wide at 5-40 m (contours of stretched noise, sparse)
    let stR = stNoise(vec2<f32>(stU * 1.7 + 21.0, (stS - stT * stSp * 0.9) * 0.22)) * 0.6
      + stNoise(vec2<f32>(stU * 2.9 + 3.0, (stS - stT * stSp * 1.1) * 0.4)) * 0.4;
    let stRw = abs(stR - 0.5) / max(fwidth(stR), 0.00001);
    let stRs = smoothstep(0.3, 0.5, stNoise(vec2<f32>(stU * 0.7 + 8.0, (stS - stT * stSp * 0.5) * 0.09)));
    let stRip = (1.0 - smoothstep(0.5, 1.2, stRw)) * stRs * (1.0 - smoothstep(35.0, 70.0, stDist)) * (1.0 - stE * 0.6);
    albedo = mix(albedo, vec3<f32>(0.86, 0.97, 0.95), stRip * 0.5);
    stRipOut = stRip;
    // small bright glints on the open water (below the bloom knee)
    let stGl = stNoise(vec2<f32>(stU * 8.0 + 5.0, (stS - stT * stSp * 1.1) * 2.4));
    let stGlint = smoothstep(0.84 - stW2, 0.84 + stW2, stGl) * (1.0 - smoothstep(0.55, 0.8, stE));
    albedo = mix(albedo, vec3<f32>(0.88, 0.97, 0.97), stGlint * 0.75 * (1.0 - stFar));
    // sun glints (round 4): small bright 4-point stars on the open water. One candidate per cell of 1.4 x 2.0 m (across x
    // along) on the course's own grid; a cell flashes for under half a loop (loops of 1.4-3 s, own phase) and the glints
    // never move, so nothing crawls at 2560x1440. Sized in metres (at least about 4 px) so they hold at 60-90 m, and
    // stretched along the flow at grazing views (where the flow axis is foreshortened). Faded in from 8 m (the near water
    // keeps the small glints above) and out past 110 m. Not in the ink pictures (the water is paper there).
    {
      let gId = vec2<f32>(floor(stU / 1.4 + 0.5), floor(stS / 2.0));
      let gH1 = stHash(gId + vec2<f32>(3.1, 7.7));
      let gH2 = stHash(gId + vec2<f32>(19.3, 1.9));
      let gH3 = stHash(gId + vec2<f32>(41.7, 23.1));
      let gH4 = stHash(gId + vec2<f32>(5.5, 59.9));
      let gC = vec2<f32>(gId.x * 1.4 + (gH2 - 0.5) * 0.4, (gId.y + 0.5) * 2.0 + (gH3 - 0.5) * 0.6);
      let gD = vec2<f32>(stU, stS) - gC;
      let gEl = clamp(normalize(camera.uCameraPosition.xyz - input.vPosition).y, 0.2, 1.0);
      let gRu = clamp(max(0.24, 4.0 * fwidth(stU)), 0.24, 0.5);
      let gRs = clamp(max(0.24 / gEl, 4.0 * fwidth(stS)), 0.24, 0.7);
      let gX = abs(gD.x) / gRu;
      let gY = abs(gD.y) / gRs;
      let gCore = 1.0 - smoothstep(0.5, 0.9, gX + gY);
      let gArmH = (1.0 - smoothstep(0.0, 0.3, gY)) * (1.0 - smoothstep(0.7, 1.0, gX));
      let gArmV = (1.0 - smoothstep(0.0, 0.3, gX)) * (1.0 - smoothstep(0.7, 1.0, gY));
      let gShape = max(gCore, max(gArmH, gArmV) * 0.8);
      let gPer = 1.4 + 1.6 * gH1;
      let gK = fract((stT + gH2 * gPer * 7.0) / gPer);
      let gFlash = smoothstep(0.0, 0.1, gK) * (1.0 - smoothstep(0.16, 0.52, gK));
      let gOpen = (1.0 - smoothstep(0.55, 0.8, stE)) * smoothstep(1.5, 3.0, stS) * (1.0 - stLip);
      let gDist = smoothstep(8.0, 25.0, stDist) * (1.0 - smoothstep(110.0, 170.0, stDist));
      stSpark = gShape * gFlash * step(0.25, gH4) * gOpen * gDist;
      stSparkCore = gCore * gFlash * step(0.25, gH4) * gOpen * gDist;
      albedo = mix(albedo, vec3<f32>(0.96, 1.0, 1.0), stSpark);
    }
    // sky reflection at grazing views (pale horizon, kept below the bloom knee)
    let stV = normalize(camera.uCameraPosition.xyz - input.vPosition);
    let stFr = pow(1.0 - clamp(stV.y, 0.0, 1.0), 3.0);
    albedo = mix(albedo, stSkyC * 0.9, stFr * material.stSky.w);
    // the wet bank strip (round 4): wet earth along both banks, darker at the water and dissolving into the grass in a
    // ragged line, so the water edge is not a ruler line at grazing angles. Not in the ink pictures (cut below), not at the
    // basin join and not near the lip (the strip would hang over the rim there).
    if (stOut > 0.0) {
      let wN = stNoise(vec2<f32>(stS * 2.3 + 4.0, stU * 1.6)) * 0.6 + stNoise(vec2<f32>(stS * 6.0 + 1.0, stU * 3.0)) * 0.4;
      let wLip = mix(1.0, 1.0 - smoothstep(material.stTime.w - 4.0, material.stTime.w - 1.5, stS), step(1.0, material.stTime.w));
      let wKeep = (0.22 + 0.78 * wN) * smoothstep(5.0, 11.0, stS) * wLip;
      stWetCut = stOut > wKeep;
      albedo = mix(vec3<f32>(0.06, 0.09, 0.05), vec3<f32>(0.15, 0.18, 0.08), smoothstep(0.0, 0.9, stOut));
      stWet = 1.0;
      stCrest = 0.0;
      stRipOut = 0.0;
      stSpark = 0.0;
      stSparkCore = 0.0;
    }
${INK_PAPER_WGSL}
    // ink picture: the water is paper, so the banks and some flow lines become near-black pen (the ink filter keeps only
    // near-black pixels as lines, so these are written at the end of the shader, like the ink edges of the models)
    if (material.inkMask.x > 0.0 || material.inkMask.y < 1.19) {
      let stPxB = (1.0 - stE) / max(fwidth(stE), 0.00001);
      let stLine = 1.0 - smoothstep(1.7, 2.2, stPxB);
      let stPxC = abs(stN2 - 0.7) / max(fwidth(stN2), 0.00001);
      let stSparse = smoothstep(0.2, 0.4, stNoise(vec2<f32>(stU * 1.1 + 2.0, (stS - stT * stSp * 0.6) * 0.15)));
      let stCont = (1.0 - smoothstep(0.7, 1.3, stPxC)) * stSparse * (1.0 - smoothstep(30.0, 55.0, stDist));
      stInkOut = max(stLine, stCont) * inkMaskAt(input.vPosition);
      stSpark = stSpark * (1.0 - inkMaskAt(input.vPosition));
      stSparkCore = stSparkCore * (1.0 - inkMaskAt(input.vPosition));
      if (stOut > 0.0 && inkMaskAt(input.vPosition) > 0.5) {
        stWetCut = true;
      }
    }
  }
`,
      end: /* wgsl */ `
  // (all derivatives are taken in the material slot, so this discard is safe)
  if (stWetCut) {
    discard;
  }
  finalColor = mix(finalColor, finalColor * vec3<f32>(0.5, 0.52, 0.3), stWet);
  finalColor = finalColor * stStartK;
  // sun glints: near-white arms, and a core a little above white so the bloom gives it a small halo
  finalColor = mix(finalColor, vec3<f32>(0.95, 0.99, 0.98), stSpark * 0.9);
  finalColor = mix(finalColor, vec3<f32>(1.3, 1.36, 1.32), stSparkCore * stSparkCore * 0.85);
  // the lip crest is clearly white (the toon light and the own light tint it cyan otherwise); below the bloom knee
  finalColor = mix(finalColor, vec3<f32>(0.9, 0.95, 0.93), stCrest * 0.92);
  // the flow lines keep a floor of light in shade (dimmer than in sun, not plainer)
  finalColor = mix(finalColor, max(finalColor, vec3<f32>(0.62, 0.86, 0.85)), stRipOut * 0.55);
  finalColor = mix(finalColor, vec3<f32>(0.0), stInkOut);
`,
    },
  },
};

/** The fall: a sheet of water that is solid at the lip, then breaks into falling streaks with ragged, narrowing sides. */
export const streamFallBit: ShaderBit = {
  name: 'streamFall',
  bindings: { material: { stTime: 'vec4<f32>', stSky: 'vec4<f32>', stInk: 'vec4<f32>' } },
  gpu: {
    header: ST_NOISE_WGSL,
    fragment: {
      material: /* wgsl */ `
  var sfInkOut: f32 = 0.0;
  var sfCrest: f32 = 0.0;
  {
    let fU = input.vUV.x;
    let fD = input.vUV.y;
    let fE = clamp(input.vColor.a, 0.0, 1.0);
    let fT = material.stTime.x;
    let fL = max(material.stTime.z, 1.0);
    let fDrop = clamp(fD / fL, 0.0, 1.0);
    let fN1 = stNoise(vec2<f32>(fU * 2.4 + 3.0, fD * 0.28 - fT * 2.4));
    let fN2 = stNoise(vec2<f32>(fU * 6.5 + 9.0, fD * 0.7 - fT * 3.6));
    let fStreak = fN1 * 0.58 + fN2 * 0.42;
    // 3 wide bright falling columns (about 0.5 m across, so they read from far away) that sway a little and break into
    // long dashes; they stay clear of the side edges and start a little below the lip crest
    var fBand = 0.0;
    for (var fk = 0; fk < 3; fk = fk + 1) {
      let fKf = f32(fk);
      let fCx = (fKf - 1.0) * 0.95 + 0.1 + 0.14 * sin(fD * 0.33 + fKf * 2.1 + fT * 0.4);
      let fW = 0.21 + 0.08 * stNoise(vec2<f32>(fD * 0.2 + fKf * 5.0, fT * 0.3));
      let fOn = 1.0 - smoothstep(fW, fW + 0.12, abs(fU - fCx));
      let fDs = smoothstep(0.14, 0.34, stNoise(vec2<f32>(fKf * 4.1 + 1.0, fD * 0.32 - fT * 2.6)));
      fBand = max(fBand, fOn * fDs);
    }
    fBand = fBand * smoothstep(0.5, 1.8, fD) * (1.0 - smoothstep(0.62, 0.85, fE));
    // ragged side edges that narrow toward the bottom
    let fSide = sign(fU);
    // a slow wander of each side edge (metres-scale) on top of the fine ragged edge: the sheet narrows and swells as it falls
    let fWob = (0.4 - stNoise(vec2<f32>(fD * 0.17 - fT * 0.35, 7.0 + fSide * 5.0))) * 0.5;
    let fRag = (stNoise(vec2<f32>(fD * 0.9 - fT * 1.4, 2.0 + fSide * 3.0)) - 0.5) * 0.3 + fWob * smoothstep(0.0, 1.5, fD);
    // derivatives before any discard (they need uniform control flow)
    let fPxS = ((1.0 - fDrop * 0.3) - (fE + fRag)) / max(fwidth(fE), 0.00001);
    let fPxC = abs(fStreak - 0.62) / max(fwidth(fStreak), 0.00001);
    if (fE + fRag > 1.0 - fDrop * 0.3) {
      discard;
    }
    // solid sheet near the lip, then more and more broken into separate streaks
    let fThr = mix(-0.3, 0.6, smoothstep(0.1, 0.95, fDrop));
    if (fStreak < fThr) {
      discard;
    }
    // white crest at the lip, then more white in the lower half (the water breaks up into foam as it falls)
    let fBright = clamp(smoothstep(0.58, 0.8, fStreak) * (0.55 + 0.35 * smoothstep(0.4, 1.0, fDrop)) + (1.0 - smoothstep(0.0, 2.0, fD)) * 0.85 + smoothstep(0.6, 1.0, fDrop) * 0.25, 0.0, 1.0);
    albedo = mix(albedo, vec3<f32>(0.93, 0.97, 0.95), fBright);
    // wide columns (about 1.4 m) that are a deeper blue-cyan or a lighter aqua, slowly sliding down: the sheet is not one
    // blue from far away. The columns are steady in height (they run the whole fall), the lower sheet gets lighter.
    {
      let fTn = stNoise(vec2<f32>(fU * 0.72 + 21.0, fD * 0.045 - fT * 0.5)) * 0.62 + stNoise(vec2<f32>(fU * 1.25 + 5.0, fD * 0.11 - fT * 0.9)) * 0.38;
      let fDeep = (1.0 - smoothstep(0.3, 0.52, fTn)) * (1.0 - fBright);
      let fAqua = smoothstep(0.5, 0.72, fTn) * (1.0 - fBright);
      albedo = mix(albedo, albedo * vec3<f32>(0.62, 0.8, 1.0), fDeep * 0.75);
      albedo = mix(albedo, vec3<f32>(0.45, 0.88, 0.86), fAqua * (0.35 + 0.35 * fDrop));
    }
    // white crest (broken by the streaks) and more white in the lower sheet, lifted to white in the end slot
    sfCrest = max(max(1.0 - smoothstep(0.5 + 1.2 * fStreak, 1.2 + 1.8 * fStreak, fD), smoothstep(0.55, 1.0, fDrop) * smoothstep(0.5, 0.75, fStreak) * 0.7), fBand * 0.95);
${INK_PAPER_WGSL}
    // ink picture: near-black pen along the ragged sides and along the streaks (see the ribbon)
    if (material.inkMask.x > 0.0 || material.inkMask.y < 1.19) {
      let fLine = 1.0 - smoothstep(1.7, 2.2, fPxS);
      let fCont = (1.0 - smoothstep(0.7, 1.3, fPxC)) * smoothstep(0.03, 0.3, fDrop);
      sfInkOut = max(fLine, fCont) * inkMaskAt(input.vPosition);
    }
  }
`,
      end: /* wgsl */ `
  finalColor = mix(finalColor, vec3<f32>(0.9, 0.95, 0.93), sfCrest * 0.9);
  finalColor = mix(finalColor, vec3<f32>(0.0), sfInkOut);
`,
    },
  },
};

/**
 * Foam around the ford stones (owner: stream): rings and downstream tails of white foam with ragged edges that drift.
 * Vertex data: uv = (metres along the ring or tail, metres across / out from the stone), colour.a = edge factor
 * 0 (at the stone / tail axis) .. 1 (outer rim). Opaque: the ragged rim is discarded. Same uniforms as the ribbon.
 */
export const streamFoamBit: ShaderBit = {
  name: 'streamFoam',
  bindings: { material: { stTime: 'vec4<f32>', stSky: 'vec4<f32>', stInk: 'vec4<f32>' } },
  gpu: {
    header: ST_NOISE_WGSL,
    fragment: {
      material: /* wgsl */ `
  var sfoInkOut: f32 = 0.0;
  {
    let ffE = clamp(input.vColor.a, 0.0, 1.0);
    let ffT = material.stTime.x;
    let ffN = stNoise(vec2<f32>(input.vUV.x * 2.6 + 4.0, input.vUV.y * 3.0 - ffT * 1.1));
    let ffN2 = stNoise(vec2<f32>(input.vUV.x * 7.0 + 1.0, input.vUV.y * 6.0 - ffT * 1.6));
    let ffRag = (ffN * 0.65 + ffN2 * 0.35 - 0.5) * 0.5;
    // broken into 2-3 ragged pieces along the ring or the tail (low-frequency noise in metres)
    let ffB = stNoise(vec2<f32>(input.vUV.x * 1.7 + 13.0, input.vUV.y * 1.2 - ffT * 0.4));
    let ffEdge = min(0.8 - (ffE + ffRag), (ffB - 0.38) * 1.4);
    // thin turquoise contour lines inside the foam (the foam is a drifting sheet, not a flat white blob)
    let ffLine = 1.0 - smoothstep(0.7, 1.5, abs(ffN - 0.5) / max(fwidth(ffN), 0.00001));
    // derivative before the discard (uniform control flow)
    let ffPx = ffEdge / max(fwidth(ffEdge), 0.00001);
    if (ffEdge < 0.0) {
      discard;
    }
    var ffCol = mix(vec3<f32>(0.8, 0.9, 0.87), vec3<f32>(0.58, 0.88, 0.86), smoothstep(0.35, 0.8, ffE + ffRag) * 0.6);
    ffCol = mix(ffCol, vec3<f32>(0.55, 0.86, 0.85), ffLine * 0.5);
    albedo = ffCol;
${INK_PAPER_WGSL}
    if (material.inkMask.x > 0.0 || material.inkMask.y < 1.19) {
      sfoInkOut = (1.0 - smoothstep(1.4, 1.9, ffPx)) * inkMaskAt(input.vPosition);
    }
  }
`,
      end: /* wgsl */ `
  finalColor = mix(finalColor, vec3<f32>(0.0), sfoInkOut);
`,
    },
  },
};

/**
 * The churn pool where the fall lands (owner: stream): a ragged turquoise pad draped over the cloud sea, with white
 * foam at the rim and ripple rings that travel outward. Vertex data: uv = (arc length, metres from the centre),
 * colour.a = 0 (centre) .. 1 (rim). The turquoise is the contrast against the white sea. Same uniforms as the ribbon.
 */
export const streamPoolBit: ShaderBit = {
  name: 'streamPool',
  bindings: { material: { stTime: 'vec4<f32>', stSky: 'vec4<f32>', stInk: 'vec4<f32>' } },
  gpu: {
    header: ST_NOISE_WGSL,
    fragment: {
      material: /* wgsl */ `
  var spInkOut: f32 = 0.0;
  var spLift: f32 = 0.0;
  {
    let pE = clamp(input.vColor.a, 0.0, 1.25);
    let pT = material.stTime.x;
    // uv.x = the angle around the pad (0..2 pi, repeated at the seam), uv.y = distance from the centre in pad units.
    // The noise runs on the plane position, so it has no seam and no wrapping wedge.
    let pA = input.vUV.x;
    let pR = input.vUV.y;
    let pP = vec2<f32>(cos(pA), sin(pA)) * pR;
    let pW = vec2<f32>(sin(pT * 0.31), cos(pT * 0.27)) * 0.9;
    // three octaves: the third one (cells of about 0.25 m) frays the rim so no stretch of it stays a smooth curve
    let pN = stNoise(pP * 0.75 + pW + vec2<f32>(2.0, 0.0)) * 0.5 + stNoise(pP * 1.7 - pW * 1.3) * 0.3 + stNoise(pP * 5.2 + pW * 0.7 + vec2<f32>(5.0, 9.0)) * 0.2;
    // the second term cuts the pad off before the mesh's own outer ring, so a low noise value never shows the polygon edge
    // where a billow rises toward the pad (vColor.r < 0) the pad is cut back in a ragged line before the sea cuts it in a
    // straight one, and the water turns to foam there
    let pC = input.vColor.r;
    let pCn = stNoise(pP * 3.4 + vec2<f32>(11.0, 3.0) + pW * 1.5);
    let pCut = (pC + 0.05 + 0.3 * (1.0 - pCn)) * 2.0;
    let pRim = min(min(0.97 - (pE + (pN - 0.5) * 1.0), (1.19 - pE) * 10.0), pCut);
    // derivative before the discard (uniform control flow)
    let pPx = pRim / max(fwidth(pRim), 0.00001);
    if (pRim < 0.0) {
      discard;
    }
    // turquoise core, lighter toward the rim
    var pCol = mix(vec3<f32>(0.08, 0.6, 0.72), vec3<f32>(0.3, 0.82, 0.86), smoothstep(0.1, 0.75, pE));
    // ripple rings travel outward (bands of pale turquoise)
    let pPh = fract(pR * 0.42 - pT * 0.45);
    let pBand = (1.0 - smoothstep(0.06, 0.2, abs(pPh - 0.5))) * (1.0 - smoothstep(0.5, 0.95, pE));
    pCol = mix(pCol, vec3<f32>(0.62, 0.92, 0.93), pBand * 0.8);
    // broken white foam toward the rim and scattered flecks in the middle
    let pFl = stNoise(pP * 2.4 + vec2<f32>(7.0, 0.0) + pW * 2.0);
    // white only in broken patches along the outer quarter and as small flecks inside: the rest of the pool stays turquoise
    let pBrk = smoothstep(0.36, 0.6, stNoise(pP * 0.55 + vec2<f32>(4.0, 0.0) + pW * 0.5));
    var pFoam = max(smoothstep(0.72, 0.9, pE + (pN - 0.5) * 0.45) * pBrk, smoothstep(0.78, 0.86, pFl) * (1.0 - pE * 0.6));
    // foam gathers where the pad meets a billow
    let pWall = 1.0 - smoothstep(-0.12, 0.2, pC);
    pFoam = max(pFoam, pWall * 0.9);
    pCol = mix(pCol, vec3<f32>(0.9, 0.96, 0.94), pFoam);
    albedo = pCol;
    spLift = pFoam;
${INK_PAPER_WGSL}
    if (material.inkMask.x > 0.0 || material.inkMask.y < 1.19) {
      spInkOut = (1.0 - smoothstep(1.4, 1.9, pPx)) * inkMaskAt(input.vPosition);
    }
  }
`,
      end: /* wgsl */ `
  finalColor = mix(finalColor, vec3<f32>(0.9, 0.95, 0.93), spLift * 0.85);
  finalColor = mix(finalColor, vec3<f32>(0.0), spInkOut);
`,
    },
  },
};

/**
 * Soft spray at the foot of the fall (owner: stream): camera-facing puffs with a noisy, broken alpha edge, cyan-white,
 * that rise, grow and fade out over 2.4 s in a loop (look clock, per-cycle hashes, so it never repeats in lockstep).
 * One transparent draw (FlatMaterial, blend, no depth write), same pattern as the camp smoke.
 * Vertex layout: uv.x = puff index + corner x * 0.5, uv.y = corner y. Rest positions span the real volume (culling).
 * Rainbow trial (lead, 2026-12-04): the same mesh also holds a thin pastel arch ribbon (uv.x = SPRAY_ARC_U + s, s = 0..1 along
 * the arch, uv.y = 0 inner (violet) .. 1 outer (red); rest position = centre + (0, b, a) of the arch in its own plane). The
 * vertex shader turns the arch to face the camera (a billboard about its centre, so it also reads from above). It fades out at both
 * ends, across the band and in broken patches, and it fades with the camera's angle to the anti-solar point (opposite
 * SUN_DIR): full when the camera looks away from the sun (within 60 deg), gone beyond 81 deg, so it never shows from every
 * angle. No extra draw: the arch is 56 triangles in the spray mesh.
 * Droplets (idea 3, 2026-12-04): 28 small beads in the same mesh, 20 shed from the two edges of the falling sheet (they leave
 * on the sheet's own arc, drift outward and fall with it) and 8 flung up from the foam heap (a short arc, back into the pool).
 * A sheet bead lives 0.4-1.1 s (until the sheet it left reaches the sea, the sea is spDir.w m down) and a heap bead 0.8-1.3 s; each repeats every 1.4-3 s (own phase and hashes per cycle), so about 10 are alive at once. Vertex layout:
 * uv.x = SPRAY_DROP.u + bead index + corner x * 0.5, uv.y = corner y; all four corners rest at one point (culling needs the
 * bounds only). The vertex shader places the bead on its arc, turns the quad to the camera, stretches it along its screen
 * velocity (a teardrop with a trailing point), grows it with the camera distance (up to 3.4x at 75 m, so it stays a speck in
 * the trailer's opening) and scales it from 0 at both ends of its life.
 * Uniforms: spBase = (x, y, z of the spawn centre, rise height m), spT = (look time, rainbow strength 0..1 (0 = off),
 * droplets 0..1 (0 = off), -), spArc = (x, y, z of the arch centre, -), spFall = (x, y, z of the lip centre, half lip width),
 * spDir = (outward dx, dz, lip speed V0, depth of the sheet at the sea, m).
 */
export const SPRAY_PUFFS = 24;
/** The droplets: how many leave the sheet and how many leave the heap, and the uv.x offset that marks a droplet vertex. */
export const SPRAY_DROP = { sheet: 20, heap: 8, u: 128 } as const;
/** The arch's size (m): radius at the band centre and band width; and the uv.x offset that marks an arch vertex. */
export const SPRAY_ARC = { radius: 5.0, width: 0.85, segments: 28, u: 64 } as const;
const SPRAY_RATE = 0.42;
export const streamSprayBit: ShaderBit = {
  name: 'streamSpray',
  bindings: { material: { spBase: 'vec4<f32>', spT: 'vec4<f32>', spArc: 'vec4<f32>', spFall: 'vec4<f32>', spDir: 'vec4<f32>' } },
  gpu: {
    header: ST_NOISE_WGSL,
    vertex: {
      beforeTransform: /* wgsl */ `{
        if (uv.x >= ${(SPRAY_DROP.u - 0.5).toFixed(1)}) {
          // a droplet: its own cycle (phase and period per bead), hashes per cycle
          let dK = floor(uv.x - ${SPRAY_DROP.u.toFixed(1)});
          let dQx = fract(uv.x) * 4.0 - 1.0;
          let dQy = uv.y * 2.0 - 1.0;
          let dH0 = fract(sin(dK * 12.9898 + 1.7) * 43758.5453);
          let dH1 = fract(sin(dK * 78.233 + 4.1) * 24634.6345);
          let dP = 1.4 + 1.6 * dH1;
          let dTt = material.spT.x + dH0 * dP;
          let dCyc = floor(dTt / dP);
          let dAge = dTt - dCyc * dP;
          let dSeed = dK * 7.31 + dCyc * 3.17;
          let dR1 = fract(sin(dSeed) * 43758.5453);
          let dR2 = fract(sin(dSeed * 1.7 + 4.1) * 24634.6345);
          let dR3 = fract(sin(dSeed * 2.3 + 9.7) * 35731.1357);
          let dR4 = fract(sin(dSeed * 3.1 + 2.9) * 19283.4721);
          let dSide = select(-1.0, 1.0, fract(dK * 0.5) < 0.25);
          let dDir = vec3<f32>(material.spDir.x, 0.0, material.spDir.y);
          let dLat = vec3<f32>(-material.spDir.y, 0.0, material.spDir.x);
          var dPos = material.spBase.xyz;
          var dVel = vec3<f32>(0.0);
          var dLife = 1.0;
          var dSz = 0.15;
          if (dK < ${SPRAY_DROP.sheet.toFixed(1)}) {
            // shed from a sheet edge at depth dD0: it starts on the sheet's own arc and speed, then drifts outward
            let dD0 = 0.8 + 4.7 * dR1;
            let dT0 = sqrt(2.0 * dD0 / 9.81);
            let dWid = material.spFall.w * (1.0 + 0.035 * dD0) * (0.8 + 0.3 * dR2);
            let dVl = (0.3 + 0.9 * dR3) * dSide;
            let dVo = 0.2 + 0.5 * dR4;
            let dVu = 0.3 + 0.9 * dR2;
            dLife = (sqrt(2.0 * material.spDir.w / 9.81) - dT0) * 0.92;
            dPos = material.spFall.xyz
              + dDir * (material.spDir.z * dT0 + (material.spDir.z + dVo) * dAge)
              + dLat * (dSide * dWid + dVl * dAge)
              + vec3<f32>(0.0, -dD0 - 9.81 * dT0 * dAge - 4.905 * dAge * dAge + dVu * dAge, 0.0);
            dVel = dDir * (material.spDir.z + dVo) + dLat * dVl + vec3<f32>(0.0, -9.81 * (dT0 + dAge) + dVu, 0.0);
            dSz = 0.12 + 0.10 * dR2;
          } else {
            // flung up from the heap: a short arc, softer gravity, back into the pool
            let dX0 = (dR1 * 2.0 - 1.0) * 2.0;
            let dO0 = 0.2 + 0.9 * dR2;
            let dVy = 2.4 + 2.0 * dR3;
            let dVl = (dR4 * 2.0 - 1.0) * 1.2;
            let dVo = 0.3 + 1.0 * dR2;
            let dY0 = material.spBase.y + 0.5 * dR4;
            dLife = (dVy + sqrt(dVy * dVy + 2.0 * 7.0 * 0.4)) / 7.0;
            dPos = vec3<f32>(material.spBase.x, dY0 + dVy * dAge - 3.5 * dAge * dAge, material.spBase.z)
              + dDir * (dO0 + dVo * dAge) + dLat * (dX0 + dVl * dAge);
            dVel = dDir * dVo + dLat * dVl + vec3<f32>(0.0, dVy - 7.0 * dAge, 0.0);
            dSz = 0.16 + 0.10 * dR2;
          }
          let dEnv = smoothstep(0.0, 0.1, dAge) * (1.0 - smoothstep(dLife - 0.2, dLife, dAge)) * material.spT.z;
          let dToCam = normalize(camera.uCameraPosition - dPos);
          let dRight = normalize(cross(vec3<f32>(0.0, 1.0, 0.0), dToCam) + vec3<f32>(1e-4, 0.0, 0.0));
          let dUp = cross(dToCam, dRight);
          let dSp = vec2<f32>(dot(dVel, dRight), dot(dVel, dUp));
          let dSpL = max(length(dSp), 1e-4);
          let dEx = dSp / dSpL;
          let dEy = vec2<f32>(-dEx.y, dEx.x);
          let dStr = 1.0 + clamp(dSpL * 0.05, 0.0, 1.0);
          let dS = dSz * clamp(length(camera.uCameraPosition - dPos) / 22.0, 1.0, 3.4) * dEnv;
          let dA = dQx * 0.5 * dS * dStr;
          let dB = dQy * 0.5 * dS;
          position = vec4<f32>(dPos + dRight * (dEx.x * dA + dEy.x * dB) + dUp * (dEx.y * dA + dEy.y * dB), position.w);
        } else if (uv.x >= ${(SPRAY_ARC.u - 0.5).toFixed(1)}) {
          // the rainbow arch: a = along the camera's right axis, b = along its up axis (both baked in the rest position)
          let arA = position.z - material.spArc.z;
          let arB = position.y - material.spArc.y;
          let arC = material.spArc.xyz;
          let arToCam = normalize(camera.uCameraPosition - arC);
          // from far away the band widens (up to 2.2x at 66 m), so the arch stays a fine line in the trailer's opening frames
          let arK = clamp(length(camera.uCameraPosition - arC) / 30.0, 1.0, 2.2);
          let arR0 = max(length(vec2<f32>(arA, arB)), 1e-4);
          let arSc = (${SPRAY_ARC.radius.toFixed(2)} + (arR0 - ${SPRAY_ARC.radius.toFixed(2)}) * arK) / arR0;
          let arRight = normalize(cross(vec3<f32>(0.0, 1.0, 0.0), arToCam) + vec3<f32>(1e-4, 0.0, 0.0));
          let arUp = cross(arToCam, arRight);
          position = vec4<f32>(arC + (arRight * arA + arUp * arB) * arSc, position.w);
        } else {
        let spI = floor(uv.x);
        let spCx = fract(uv.x) * 2.0;
        let spA = material.spT.x * ${SPRAY_RATE.toFixed(3)} + spI / ${SPRAY_PUFFS.toFixed(1)};
        let spAge = fract(spA);
        let spSeed = spI * 7.31 + floor(spA) * 3.17;
        let spR1 = fract(sin(spSeed) * 43758.5453);
        let spR2 = fract(sin(spSeed * 1.7 + 4.1) * 24634.6345);
        let spAng = spI * 2.399963 + spR1 * 1.4;
        let spRad = (1.2 + 1.5 * spR2) + 0.9 * spAge;
        let spRise = material.spBase.w * (1.0 - pow(1.0 - spAge, 1.6));
        let spC = material.spBase.xyz + vec3<f32>(cos(spAng) * spRad, spRise, sin(spAng) * spRad);
        let spS = mix(0.9, 2.7, pow(spAge, 0.8)) * (0.8 + 0.4 * spR2);
        let spToCam = normalize(camera.uCameraPosition - spC);
        let spRight = normalize(cross(vec3<f32>(0.0, 1.0, 0.0), spToCam) + vec3<f32>(1e-4, 0.0, 0.0));
        let spUp = cross(spToCam, spRight);
        let spP = spC + spRight * (spCx - 0.5) * spS + spUp * (uv.y - 0.5) * spS;
        position = vec4<f32>(spP, position.w);
        }
      }`,
    },
    fragment: {
      material: /* wgsl */ `
  {
    let spI = floor(input.vUV.x);
    let spA = material.spT.x * ${SPRAY_RATE.toFixed(3)} + spI / ${SPRAY_PUFFS.toFixed(1)};
    let spAge = fract(spA);
    let spSeed = spI * 7.31 + floor(spA) * 3.17;
    let spQ = vec2<f32>(fract(input.vUV.x) * 4.0 - 1.0, input.vUV.y * 2.0 - 1.0);
    let spR = length(spQ);
    // a lumpy body with a noisy, broken edge (two noise octaves), softer as it ages
    let spN1 = stNoise(spQ * 2.6 + vec2<f32>(spSeed, spAge * 1.5));
    let spN2 = stNoise(spQ * 6.5 + vec2<f32>(spI * 3.1, spSeed * 0.7));
    let spEdgeR = 0.74 + (spN1 - 0.5) * 0.5 + (spN2 - 0.5) * 0.25;
    let spBody = 1.0 - smoothstep(spEdgeR - mix(0.08, 0.4, spAge), spEdgeR, spR);
    // holes open up as the puff ages
    let spHole = mix(1.0, smoothstep(0.22, 0.5, spN2), 0.65 * spAge);
    let spLit = smoothstep(-0.45, 0.5, spQ.y + 0.12);
    albedo = mix(vec3<f32>(0.6, 0.9, 0.93), vec3<f32>(0.95, 0.99, 0.97), spLit);
    let spFade = smoothstep(0.0, 0.1, spAge) * (1.0 - smoothstep(0.5, 1.0, spAge));
    alpha = clamp(spBody * spHole * spFade * mix(0.8, 0.45, spAge), 0.0, 1.0);
    // rainbow arch (trial, mist.ts RAINBOW): along s it is soft at both ends, across the band it is soft at both edges,
    // and slow noise breaks it into patches; it follows the camera's angle to the anti-solar point (see the header).
    if (input.vUV.x >= ${(SPRAY_DROP.u - 0.5).toFixed(1)}) {
      // a droplet: a teardrop in the quad's own axes (head at +x, the direction of travel, tail tapering to -x), pale cyan
      // body, a darker cyan rim and one white glint on the head side
      let dQ = vec2<f32>(fract(input.vUV.x) * 4.0 - 1.0, input.vUV.y * 2.0 - 1.0);
      let dTaper = mix(0.42, 1.0, smoothstep(-1.0, 0.3, dQ.x));
      let dR = length(vec2<f32>(dQ.x, dQ.y / dTaper));
      let dBody = 1.0 - smoothstep(0.74, 0.9, dR);
      let dRim = smoothstep(0.5, 0.78, dR);
      let dGlint = 1.0 - smoothstep(0.0, 0.3, length(dQ - vec2<f32>(0.25, 0.28)));
      var dCol = mix(vec3<f32>(0.6, 0.88, 0.95), vec3<f32>(0.2, 0.56, 0.74), dRim);
      dCol = mix(dCol, vec3<f32>(1.0), dGlint * 0.9);
      albedo = dCol;
      alpha = dBody * 0.92;
    } else if (input.vUV.x >= ${(SPRAY_ARC.u - 0.5).toFixed(1)}) {
      let arS = clamp(input.vUV.x - ${SPRAY_ARC.u.toFixed(1)}, 0.0, 1.0);
      let arV = input.vUV.y;
      let arEnd = pow(sin(3.14159 * arS), 0.8);
      let arAcross = 1.0 - smoothstep(0.2, 1.0, abs(arV * 2.0 - 1.0));
      let arN = stNoise(vec2<f32>(arS * 9.0 + material.spT.x * 0.12, 3.7));
      let arBreak = mix(0.5, 1.0, smoothstep(0.25, 0.7, arN));
      let arView = normalize(material.spArc.xyz - camera.uCameraPosition.xyz);
      let arFace = smoothstep(0.15, 0.5, dot(arView, -vec3<f32>(${SUN_DIR[0].toFixed(4)}, ${SUN_DIR[1].toFixed(4)}, ${SUN_DIR[2].toFixed(4)})));
      // pastel spectrum across the band: violet (inner) -> blue -> green -> yellow -> orange -> red (outer)
      let arT = clamp(arV, 0.0, 1.0) * 5.0;
      var arCol = mix(vec3<f32>(0.62, 0.5, 0.95), vec3<f32>(0.45, 0.65, 1.0), clamp(arT, 0.0, 1.0));
      arCol = mix(arCol, vec3<f32>(0.55, 0.95, 0.7), clamp(arT - 1.0, 0.0, 1.0));
      arCol = mix(arCol, vec3<f32>(1.0, 0.95, 0.6), clamp(arT - 2.0, 0.0, 1.0));
      arCol = mix(arCol, vec3<f32>(1.0, 0.72, 0.5), clamp(arT - 3.0, 0.0, 1.0));
      arCol = mix(arCol, vec3<f32>(1.0, 0.55, 0.55), clamp(arT - 4.0, 0.0, 1.0));
      albedo = mix(arCol, vec3<f32>(1.0), 0.2);
      alpha = clamp(arEnd * arAcross * arBreak * arFace * material.spT.y, 0.0, 1.0);
    }
  }
`,
    },
  },
};

