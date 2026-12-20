import type { ShaderBit } from '@pixi/3d';

/**
 * Portal energy (landmarks). Two bits that share the arch opening contract (src/world/meadow/landmarks/portalArchSpec.ts):
 *
 * - `portalEnergyBit`: extra bit on the entry quad's PortalMaterial (runs after the stock portal bit). It re-samples the
 *   live feed through a swirling distortion near the stone edge plus a slow breathing ripple over the membrane, then
 *   layers the energy rim INSIDE the opening, hugging the arched intrados: a thin hot filament (blooms), flame tongues
 *   that rise up both jambs and meet at the crown (cyan -> magenta tips), a soft aura, and twinkling motes.
 *   The quad's corners outside the arch are buried in masonry, so no geometry or alpha is needed for the shape.
 * - `archGlowBit`: extra bit on the arch stone ToonMaterial: the portal's light tints the soffit and jambs near the
 *   quad plane (a soft cyan bounce, multiplied by albedo and held under the 1.12 lit cap, so it never blooms). It must run AFTER
 *   celToonBit (which rewrites finalColor), so the arch stone is a hand-built ToonMaterial (see portalArch.ts
 *   `makeArchGlowStone`). `agPool` adds a side glow for stones in front of the gate (the F4 curbs; 0 on the arch).
 *
 * Uniforms (all vec4, linear colours):
 *   spFrame  world position of the opening's base centre on the quad plane (x, y, z, flame reach: 0 = 1, the entry;
 *            the exit's calmer rim uses < 1, wave 5)
 *   spShape  (halfWidth, spring, radius, outline length)            see portalArchShape()
 *   spParams (time scale, aura strength, distortion scale, look-clock seconds)
 *   spColA   cyan rgb, filament strength (2.4..3.2 blooms; ceiling 5)
 *   spColB   magenta rgb, flame strength (keep ~1.0: the ink filter burns > 1.3 toward white)
 *   spShim   refraction shimmer (wave 5): haze amplitude m, red/blue split m, rise rate, unused; all 0 = off
 *            (PORTAL_SHIMMER below; PortalSystem.ts and exitPortal.ts set it on both portals)
 *   agFrame / agShape as spFrame / spShape (agFrame.w = look-clock seconds); agColor rgb, strength
 *   Time comes from the look clock (src/look/lookClock.ts), never global.uTime, so frozen captures reproduce.
 */

/** Refraction shimmer for both portals (wave 5): (haze m, red/blue split m, rise rate, unused). */
export const PORTAL_SHIMMER: readonly [number, number, number, number] = [0.06, 0.024, 1, 0];

const openingFn = (name: string) => /* wgsl */ `
fn ${name}(p: vec2<f32>, shape: vec4<f32>) -> vec4<f32> {
  // (signed distance, negative inside; s = arc length from the left foot; outward normal xy)
  if (p.y > shape.y) {
    let q = vec2<f32>(p.x, p.y - shape.y);
    let lq = max(length(q), 1e-4);
    let ang = atan2(q.y, q.x);
    return vec4<f32>(lq - shape.z, shape.y + (3.14159265 - ang) * shape.z, q.x / lq, q.y / lq);
  }
  let right = p.x >= 0.0;
  return vec4<f32>(abs(p.x) - shape.x, select(p.y, shape.w - p.y, right), select(-1.0, 1.0, right), 0.0);
}
`;

export const portalEnergyBit: ShaderBit = {
  name: 'sunlitPortalEnergy',
  bindings: {
    material: {
      spFrame: 'vec4<f32>',
      spShape: 'vec4<f32>',
      spParams: 'vec4<f32>',
      spColA: 'vec4<f32>',
      spColB: 'vec4<f32>',
      spShim: 'vec4<f32>',
    },
  },
  gpu: {
    header: /* wgsl */ `
${openingFn('spOpening')}
fn spHash(p: vec2<f32>) -> f32 {
  return fract(sin(dot(p, vec2<f32>(127.1, 311.7))) * 43758.5453);
}
`,
    fragment: {
      material: /* wgsl */ `{
        let spL = input.vPosition - material.spFrame.xyz;
        let spO = spOpening(spL.xy, material.spShape);
        let spSigned = -spO.x;
        let spE = max(spSigned, 0.0);
        let spT = material.spParams.w * material.spParams.x;
        let spU = min(spO.y, material.spShape.w - spO.y);
        let spNrm = vec2<f32>(spO.z, spO.w);
        let spTan = vec2<f32>(-spO.w, spO.z);

        // vortex frame: centred a little below the crown
        let spC = spL.xy - vec2<f32>(0.0, material.spShape.y * 0.92);
        let spCl = max(length(spC), 1e-3);
        let spAng = atan2(spC.y, spC.x);
        let spSpiral = 0.5 + 0.5 * sin(spAng * 3.0 + log(spCl + 0.25) * 5.5 - spT * 1.5);
        let spVortBody = smoothstep(0.55, 1.0, spSpiral) * smoothstep(0.25, 1.1, spCl) * smoothstep(0.04, 0.45, spE);
        let spVort = smoothstep(0.93, 0.99, spSpiral) * smoothstep(0.08, 0.3, spE) * smoothstep(1.0, 0.35, spE);

        // distortion: swirl along the rim, the vortex arms drag the far side around, breathing ripple
        // (wave 6, magic-6, lead-approved tear fix) the edge frame (spNrm / spTan) is the nearest jamb's, so it flips
        // sign on the opening's medial axis (x = 0 below the springline): the edge swirl, haze and red/blue split
        // pushed the two halves of the feed apart (a vertical seam at close range, a kinked feed at 4 m). spMidK fades
        // those three terms out before the axis; the rim look within ~0.95 m of the stone is unchanged.
        let spMidK = 1.0 - smoothstep(0.6, 0.88, spE / max(material.spShape.x, 0.01));
        let spEdgeK = exp(-spE / 0.34) * spMidK;
        let spWave = sin(spU * 6.0 - spT * 3.6) * 0.6 + sin(spU * 13.0 + spT * 2.1) * 0.4;
        let spRip = sin(spCl * 8.0 - spT * 2.4) * 0.012 * smoothstep(0.0, 0.6, spE);
        let spSwirlDir = vec2<f32>(-spC.y, spC.x) / spCl;
        let spOff = ((spTan * spWave * 0.055 + spNrm * (0.5 + 0.5 * spWave) * 0.045) * spEdgeK
                  + (spC / spCl) * spRip + spSwirlDir * spVortBody * 0.06) * material.spParams.z;
        // (wave 5, creative r4) refraction shimmer: a heat-haze band just inside the rim warps the feed in fine waves that
        // rise up both jambs to the crown, and splits red / blue a little along the rim normal (a prism fringe), so
        // the energy bends the world behind it. spShim = (haze m, chroma m, rise rate, unused); 0 = off.
        let spHazeK = smoothstep(0.02, 0.12, spE) * exp(-spE / 0.5) * material.spShim.x * spMidK;
        let spRise = spU - spT * 0.55 * material.spShim.z;
        let spH1 = sin(spRise * 9.0 + spE * 6.0 + sin(spE * 11.0 - spT * 2.3) * 1.2);
        let spH2 = sin(spRise * 15.5 - spE * 9.0 + spT * 1.7 + 0.8);
        let spHaze = (spTan * (spH1 * 0.6 + spH2 * 0.4) + spNrm * (spH2 * 0.5 - spH1 * 0.3)) * spHazeK;
        let spChK = smoothstep(0.02, 0.1, spE) * exp(-spE / 0.35) * material.spShim.y * (0.75 + 0.25 * spH1) * spMidK;
        let spP = input.vPosition + vec3<f32>(spOff + spHaze, 0.0);
        let spUV = portalScreenUV(spP);
        let spCh = vec3<f32>(spNrm * spChK, 0.0);
        let spRaw = vec3<f32>(samplePortal(portalScreenUV(spP + spCh)).r, samplePortal(spUV).g,
                              samplePortal(portalScreenUV(spP - spCh)).b);
        let spFeed = decodeFrame(spRaw) * inputTint(material.baseColor, material.displayBaseColor).rgb;

        // flame tongues rising up both jambs to the crown, cel-banded: hot core / cyan body / magenta fringe
        let spN1 = 0.5 + 0.5 * sin(spU * 4.1 - spT * 3.0 + sin(spU * 1.6 + spT * 0.7) * 2.2);
        let spN2 = 0.5 + 0.5 * sin(spU * 10.3 - spT * 5.1 + 1.3);
        let spReach = select(1.0, material.spFrame.w, material.spFrame.w > 0.0);
        let spTongue = (0.07 + 0.34 * spN1 * spN1 + 0.08 * spN2) * spReach;
        let spFF = spE / max(spTongue, 0.02);
        // second, shorter tongue layer out of phase: layered, licking flames instead of one wavy line
        let spN3 = 0.5 + 0.5 * sin(spU * 7.3 - spT * 4.2 + 2.1 + sin(spU * 2.9 - spT) * 1.4);
        let spTongue2 = (0.04 + 0.16 * spN3 * spN3) * spReach;
        let spBandA = max(1.0 - smoothstep(0.2, 0.27, spFF), 1.0 - smoothstep(0.75, 0.85, spE / spTongue2));
        let spBandB = max(1.0 - smoothstep(0.58, 0.66, spFF), spBandA);
        let spBandC = smoothstep(1.25, 0.55, spFF);
        let spCyan = material.spColA.rgb;
        let spMag = material.spColB.rgb;
        let spHot = mix(spCyan, vec3<f32>(1.0, 1.0, 1.0), 0.45);
        let spFlame = spHot * spBandA * 1.25
                    + spCyan * (spBandB - spBandA) * material.spColB.w
                    + spMag * max(spBandC - spBandB, 0.0) * material.spColB.w * 0.55;
        // the filament sits 5.5 cm inside the stone edge: the strip between is the reveal's indigo shadow (wave 3)
        let spCore = exp(-abs(spSigned - 0.055) / 0.018);
        let spShade = mix(vec3<f32>(0.12, 0.14, 0.36), vec3<f32>(1.0), smoothstep(0.0, 0.075, spE));
        let spAura = exp(-spE / 0.6);

        // round motes drifting inward from the rim
        let spCellSz = vec2<f32>(0.17, 0.15);
        let spG = vec2<f32>(spU, spE - spT * 0.16) / spCellSz;
        let spId = floor(spG);
        let spH = spHash(spId);
        let spJ = vec2<f32>(spHash(spId + vec2<f32>(7.1, 1.3)), spHash(spId + vec2<f32>(3.7, 9.2))) - 0.5;
        let spDist = length((fract(spG) - 0.5 - spJ * 0.6) * spCellSz);
        let spMote = smoothstep(0.028, 0.008, spDist) * step(0.8, spH) * (0.55 + 0.45 * sin(spT * 3.0 + spH * 40.0))
                   * smoothstep(1.2, 0.2, spE) * smoothstep(0.0, 0.08, spE);

        // the filament is the only blooming core; never above the art-bible ceiling (5.0)
        let spGlow = min(max(spFlame, spHot * spCore * material.spColA.w)
                   + spCyan * spAura * material.spParams.y
                   + spHot * spVort * 0.3
                   + spHot * spMote * 2.6, vec3<f32>(5.0));
        let spInside = (spFeed * (1.0 - 0.75 * spBandB - 0.25 * spBandC) + spGlow) * spShade;
        // outside the arch (only visible if the masonry is missing): dark, with the filament's outer falloff
        albedo = select(spHot * spCore * material.spColA.w, spInside, spSigned >= 0.0);
      }`,
    },
  },
};

export const archGlowBit: ShaderBit = {
  name: 'sunlitArchGlow',
  bindings: {
    material: {
      agFrame: 'vec4<f32>',
      agShape: 'vec4<f32>',
      agColor: 'vec4<f32>',
      agPool: 'vec4<f32>', // side glow (strength, falloff m, -, -): 0 on the arch; the F4 curbs catch the opening's light
    },
  },
  gpu: {
    header: openingFn('agOpening'),
    fragment: {
      lobePostLighting: /* wgsl */ `{
        let agL = input.vPosition - material.agFrame.xyz;
        let agO = agOpening(agL.xy, material.agShape);
        let agD = max(agO.x, 0.0);
        let agIn = normalize(vec3<f32>(-agO.z, -agO.w, -sign(agL.z) * 0.5));
        let agLam = 0.3 + 0.7 * max(dot(normal, agIn), 0.0);
        // Recessed indigo reveal (wave 3, Neon "Do next 11"): the faces and bevels that look into the opening
        // fall into a deep indigo shadow, darkest at the quad plane, so the energy sits inside the stone.
        // agFacing: 1 on the reveal (normal points into the opening), ~0.7 on the front bevels, 0 on the front face.
        let agFacing = max(dot(normal.xy, -vec2<f32>(agO.z, agO.w)), 0.0);
        let agDepth = smoothstep(0.6, 0.02, abs(agL.z));
        let agBand = exp(-agD / 0.08) * smoothstep(-0.4, 0.05, agL.y);
        let agRecess = clamp(agBand * smoothstep(0.15, 0.7, agFacing) * (0.7 + 0.3 * agDepth), 0.0, 1.0);
        // mix toward a deep indigo (palette dungeon indigo #2B3470, linear ~ (0.024, 0.034, 0.16)), keeping a trace of
        // the stone value so the joints still read; a multiply alone turned the tan stone a neutral grey
        let agIndigo = vec3<f32>(0.03, 0.042, 0.19) + finalColor * vec3<f32>(0.1, 0.1, 0.16);
        finalColor = mix(finalColor, agIndigo, agRecess * 0.9);
        // the energy's own light: a thin cyan lip right at the quad plane, a faint wash on the front face
        let agLip = exp(-agD / 0.05) * exp(-abs(agL.z) / 0.07) * agFacing;
        let agWash = exp(-agD / 0.24) * smoothstep(0.35, 0.55, agL.z) * (1.0 - agFacing) * 0.35;
        let agWall = (agLip * 1.6 + agWash) * smoothstep(-0.35, 0.1, agL.y) * agLam;
        // light pool on the threshold and flagstones in front of the opening
        let agFloor = max(normal.y, 0.0) * smoothstep(0.6, -0.1, agL.y) * exp(-max(agL.z, 0.0) / 0.9)
                    * smoothstep(material.agShape.x + 0.6, material.agShape.x - 0.4, abs(agL.x)) * step(0.0, agL.z) * 0.8;
        // side glow: faces that look toward the opening (1.3 m up) catch its cyan with a soft distance falloff;
        // soft distance falloff; front side only. agPool.x = 0 switches it off (the arch stone).
        let agTo = material.agFrame.xyz + vec3<f32>(0.0, 1.3, 0.0) - input.vPosition;
        let agDist = max(length(agTo), 1e-3);
        let agSide = material.agPool.x * max(dot(normal, agTo / agDist), 0.0) * exp(-agDist / max(material.agPool.y, 1e-3))
                   * step(0.0, agL.z);
        let agK = max(max(agWall, agFloor), agSide);
        let agFlick = 0.85 + 0.15 * sin(material.agFrame.w * 2.2 + agO.y * 2.5);
        // runs after celToonBit: keep the lit-surface cap (1.12) so the bounce tints but never blooms
        let agAdd = material.agColor.rgb * material.agColor.w * agK * agFlick * albedo;
        finalColor = min(finalColor + agAdd, max(finalColor, vec3<f32>(1.12)));
      }`,
    },
  },
};
