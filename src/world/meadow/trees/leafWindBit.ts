import type { ShaderBit } from '@pixi/3d';

/**
 * Tree canopy billboards + wind + leaf-card alpha keeper (owner: trees). Runs BEFORE celToonBit (pass it in
 * makeToon's extraBits). Used on BatchedMesh3D canopies: one slot per tree.
 *
 * Geometry contract (see canopy.ts): every leaf card is 4 vertices AT THE CARD CENTRE with the atlas cell's
 * corner uvs. This bit expands them into a camera-facing quad: the corner sign comes from the uv position inside
 * its atlas cell (grid tlAlpha.zw), size and roll from a hash of the centre. So no card is ever edge-on and the
 * canopy silhouette stays a fluffy scalloped cloud from every side. The radiating normal is untouched.
 *
 * instance.tlTree   (baseX, baseY, baseZ, height)  tree base in world space and canopy height (m)
 * instance.tlCard   (minSize, maxSize, 0, 0)       card edge length range in world metres
 * material.tlWind   (dirX, dirZ, time, gustCoord)  copied from WIND every frame (deterministic, no uTime)
 * material.tlSway   (swayAmp, gustAmp, flutterAmp, gustWidth)  metres at the crown top
 * material.tlSun    (toSunX, toSunY, toSunZ, translucency)  looking toward the sun, leaves facing away from it
 *                   glow warm yellow-green (painted sun-through-leaves), only where the view looks into the sun
 * material.tlAlpha  (atlasPx, mipBoost, atlasCols, atlasRows)
 *                   alpha *= 1 + mipLevel * mipBoost keeps minified clusters fat (mipmapped alpha otherwise
 *                   erodes under the fixed cutoff and distant canopies go thin and shimmery)
 *
 * Gust: same front as the grass (projection of the world position on WIND.dir minus gustCoord, gaussian
 * falloff), so one gust rolls through the meadow and then through each canopy, front side first.
 * Flutter: a smooth low-frequency world-space field along the normal plus a small per-card spin.
 */
export const leafWindBit: ShaderBit = {
  name: 'treesLeafWind',
  bindings: {
    instance: {
      tlTree: 'vec4<f32>',
      tlCard: 'vec4<f32>',
    },
    material: {
      tlWind: 'vec4<f32>',
      tlSway: 'vec4<f32>',
      tlAlpha: 'vec4<f32>',
      tlSun: 'vec4<f32>',
    },
  },
  gpu: {
    vertex: {
      afterTransform: /* wgsl */ `{
        let tlRest = worldPosition.xyz;
        let tlDir = vec2<f32>(material.tlWind.x, material.tlWind.y);
        let tlT = material.tlWind.z;
        let tlBase = instance.tlTree.xyz;
        let tlH = max(instance.tlTree.w, 1.0);
        let tlRel = clamp((tlRest.y - tlBase.y) / tlH, 0.0, 1.3);
        let tlBend = tlRel * tlRel;
        let tlGd = dot(tlRest.xz, tlDir) - material.tlWind.w;
        let tlGw = max(material.tlSway.w, 1.0);
        let tlGust = exp(-(tlGd * tlGd) / (tlGw * tlGw));
        let tlPh = dot(tlBase.xz, vec2<f32>(0.37, 0.61));
        let tlSwayK = sin(tlT * 0.85 + tlPh) * 0.6 + sin(tlT * 1.63 + tlPh * 1.3) * 0.4;
        let tlPush = (tlSwayK * material.tlSway.x + tlGust * material.tlSway.y) * tlBend;
        let tlQ = tlRest * 0.9;
        let tlF = sin(tlT * 4.7 + dot(tlQ, vec3<f32>(1.7, 2.3, 1.9))) * 0.55
                + sin(tlT * 7.3 + dot(tlQ, vec3<f32>(-2.9, 1.1, 2.6))) * 0.45;
        let tlGustK = 0.45 + tlGust * 1.4;
        let tlFl = tlF * material.tlSway.z * tlGustK * clamp(tlRel, 0.0, 1.0);
        let tlN = normalize(worldNormal);

        // billboard corner from the atlas uv, size + roll from a hash of the card centre
        let tlFu = fract(uv.x * material.tlAlpha.z);
        let tlFv = fract(uv.y * material.tlAlpha.w);
        let tlSx = select(-1.0, 1.0, tlFu > 0.5);
        let tlSy = select(1.0, -1.0, tlFv > 0.5);
        let tlHash = fract(sin(dot(tlRest, vec3<f32>(12.9898, 78.233, 37.719))) * 43758.5453);
        let tlHash2 = fract(tlHash * 17.137 + 0.31);
        let tlHalf = mix(instance.tlCard.x, instance.tlCard.y, tlHash) * 0.5;
        let tlAng = tlHash2 * 6.2831853 + tlF * 0.12 * tlGustK;
        let tlCs = cos(tlAng);
        let tlSn = sin(tlAng);
        let tlOx = (tlSx * tlCs - tlSy * tlSn) * tlHalf;
        let tlOy = (tlSx * tlSn + tlSy * tlCs) * tlHalf;
        let tlFwd = normalize(tlRest - camera.uCameraPosition.xyz);
        let tlRx = cross(tlFwd, vec3<f32>(0.0, 1.0, 0.0));
        let tlRight = select(vec3<f32>(1.0, 0.0, 0.0), normalize(tlRx), length(tlRx) > 0.001);
        let tlUp = cross(tlRight, tlFwd);

        let tlWindOff = vec3<f32>(tlDir.x * tlPush, -abs(tlPush) * 0.1, tlDir.y * tlPush) + tlN * tlFl;
        worldPosition = vec4<f32>(tlRest + tlRight * tlOx + tlUp * tlOy + tlWindOff, worldPosition.w);
        clipPosition = camera.uViewProjectionMatrix * worldPosition;
      }`,
    },
    fragment: {
      material: /* wgsl */ `{
        let tlUvd = max(length(dpdx(input.vUV)), length(dpdy(input.vUV))) * material.tlAlpha.x;
        let tlLod = max(log2(max(tlUvd, 0.00001)), 0.0);
        alpha = alpha * (1.0 + tlLod * material.tlAlpha.y);
        let tlView = normalize(input.vPosition.xyz - camera.uCameraPosition.xyz);
        let tlInto = pow(max(dot(tlView, material.tlSun.xyz), 0.0), 5.0);
        let tlAway = clamp(0.35 - dot(normal, material.tlSun.xyz), 0.0, 1.0);
        let tlTr = tlInto * tlAway * material.tlSun.w;
        albedo = albedo * (vec3<f32>(1.0) + tlTr * vec3<f32>(1.05, 1.3, 0.35));
      }`,
    },
  },
};
