import type { ShaderBit } from '@pixi/3d';

/**
 * Nave floor value shaping (owner: architecture, wave 2 M4/M5). A post bit after vestibuleLightBit on the nave
 * stone (shell flagstones and the bay GLB floors in the BatchedMesh3D): only floor faces near floor level change.
 * - darker toward the side walls and toward the camera (foreground falloff from any view), darks lean indigo;
 * - grime blotches, a lighter worn walking line;
 * - light pools where the west lancet shafts land (cool sun-white core, dappled edge, below white).
 * Uses ztNoise from celToonBit (always present in makeToon materials).
 * M5 note: the floor read flat because the additive ground mist (mist.ts) was a uniform veil over this shading;
 * the mist now gathers at the walls.
 *
 * nfOrigin (dungeon origin x, y, z, floor top y in dungeon-local metres)
 * nfBox    (wall x0, wall x1, walk line x, pool centre x)          dungeon-local
 * nfPool   (pool radius x, pool radius z, pool strength, unused)
 * nfPoolZ  (4 pool centres z)                                       dungeon-local
 * nfWet    (brazier rows |x - walk line|, brazier light height above the floor top, wet strength, glint strength)
 * nfBrzZ   (4 brazier z, both walls)                                 dungeon-local
 * nfCry    (crystal |x - walk line|, crystal glow height above the floor top, cyan glint strength, crystal pulse 0..1)
 * nfAbyss  (abyss centre x, centre z, dry radius, on 0/1)        dungeon-local. Wave 6 (5A): no wet film or damp
 *          margin on the abyss lattice (the glints made its carved stone read as glossy plastic); grime and wear stay.
 *
 * Wet stone (wave 3 M2, Neon Missing 8): dark, cooler, glossy patches by noise, gathered near the braziers, the beam
 * pools and the rune channel. The 8 braziers mirror in them as tight warm glints (Blinn, they stretch toward the
 * camera at grazing angles) and the channel lays a thin cyan sheen. The added light stays under 1.1 (no bloom).
 * Wave 4 M2 ("the left wet-stone puddle darker, tied to the crystal glint"): where a beam pool is wet, the pool's
 * sun-white add fades (wet stone read as a milky patch) and the wet tint goes deeper; the bay crystals (naveBays:
 * cluster at frame P(0.85, -, 1.55), cluster_m at P(0.7, -, -1.75)) mirror in the wet film as cyan streaks that
 * pulse with the crystal glint (naveBays dCrystal[2], the same 1.3 rad/s sine).
 */
export const naveFloorShadeBit: ShaderBit = {
  name: 'naveFloorShade',
  bindings: {
    material: { nfOrigin: 'vec4<f32>', nfBox: 'vec4<f32>', nfPool: 'vec4<f32>', nfPoolZ: 'vec4<f32>', nfWet: 'vec4<f32>', nfBrzZ: 'vec4<f32>', nfCry: 'vec4<f32>', nfAbyss: 'vec4<f32>' },
  },
  gpu: {
    header: /* wgsl */ `
// a light mirrored in a flat water film: an anisotropic lobe, narrow across and long toward the camera (wet-street
// streaks); n = the film normal (up), ta = the horizontal direction toward the camera, tc = across
fn nfGlint(p: vec3<f32>, v: vec3<f32>, ta: vec3<f32>, tc: vec3<f32>, l: vec3<f32>) -> f32 {
  let d = l - p;
  let dl = max(length(d), 1e-3);
  let h = normalize(v + d / dl);
  let a = dot(h, ta) / 0.11;
  let c = dot(h, tc) / 0.022;
  return exp(-(a * a + c * c)) / (1.0 + dl * dl * 0.012);
}
fn nfPoolAt(p: vec2<f32>, c: vec2<f32>, r: vec2<f32>, n: f32) -> f32 {
  let d = length((p - c) / r) + (n - 0.5) * 0.4;
  return (1.0 - smoothstep(0.5, 0.95, d)) * (0.75 + 0.25 * (1.0 - smoothstep(0.0, 0.7, d)));
}
`,
    fragment: {
      lobePostLighting: /* wgsl */ `
  {
    let nfP = input.vPosition - material.nfOrigin.xyz;
    let nfN = normalize(normal);
    let nfFloor = smoothstep(0.75, 0.95, nfN.y) * (1.0 - smoothstep(0.3, 0.8, nfP.y - material.nfOrigin.w));
    if (nfFloor > 0.0) {
      let nfWallD = min(nfP.x - material.nfBox.x, material.nfBox.y - nfP.x);
      let nfWallK = 1.0 - 0.5 * (1.0 - smoothstep(0.4, 5.0, nfWallD));
      let nfCam = distance(camera.uCameraPosition.xz, input.vPosition.xz);
      let nfNearK = 1.0 - 0.42 * (1.0 - smoothstep(2.5, 9.0, nfCam));
      let nfWalk = 1.0 - smoothstep(1.0, 3.5, abs(nfP.x - material.nfBox.z));
      let nfG = ztNoise(nfP.xz * 0.85) * 0.6 + ztNoise(nfP.xz * 2.6 + vec2<f32>(7.1, 3.3)) * 0.4;
      let nfGrime = 1.0 - 0.32 * smoothstep(0.45, 0.8, nfG);
      let nfWorn = 1.0 + 0.16 * smoothstep(0.5, 0.85, nfG);
      let nfWear = mix(nfGrime, nfWorn, nfWalk * 0.7);
      let nfK = nfWallK * nfNearK * nfWear * (1.0 + 0.12 * nfWalk);
      let nfCool = clamp((1.0 - nfK) * 1.8, 0.0, 1.0);
      var nfCol = finalColor * nfK * mix(vec3<f32>(1.0), vec3<f32>(0.82, 0.88, 1.12), nfCool);
      let nfPn = ztNoise(nfP.xz * 3.1 + vec2<f32>(2.3, 9.1));
      let nfR = material.nfPool.xy;
      let nfPx = material.nfBox.w;
      let nfPoolK = max(
        max(nfPoolAt(nfP.xz, vec2<f32>(nfPx, material.nfPoolZ.x), nfR, nfPn), nfPoolAt(nfP.xz, vec2<f32>(nfPx, material.nfPoolZ.y), nfR, nfPn)),
        max(nfPoolAt(nfP.xz, vec2<f32>(nfPx, material.nfPoolZ.z), nfR, nfPn), nfPoolAt(nfP.xz, vec2<f32>(nfPx, material.nfPoolZ.w), nfR, nfPn)));
      // sun-white: the albedo half-desaturates under the shaft, as under the lamps (vestibuleLightBit)
      let nfLuma = dot(albedo, vec3<f32>(0.2126, 0.7152, 0.0722));
      let nfPoolAlb = mix(albedo, vec3<f32>(nfLuma * 1.3), 0.45);

      // wet stone: where (noise, near braziers / pools / channel), then darken + glints
      let nfWn = ztNoise(nfP.xz * 0.38 + vec2<f32>(4.7, 1.9)) * 0.65 + ztNoise(nfP.xz * 1.3 + vec2<f32>(1.3, 8.2)) * 0.35;
      let nfRowD = abs(abs(nfP.x - material.nfBox.z) - material.nfWet.x);
      let nfBz = material.nfBrzZ;
      let nfZd = min(min(abs(nfP.z - nfBz.x), abs(nfP.z - nfBz.y)), min(abs(nfP.z - nfBz.z), abs(nfP.z - nfBz.w)));
      let nfZb = (1.0 - smoothstep(1.0, 3.5, nfRowD)) * (1.0 - smoothstep(1.5, 4.5, nfZd));
      let nfZc = 1.0 - smoothstep(0.3, 1.8, abs(nfP.x - material.nfBox.z));
      let nfZone = max(max(nfZb, nfPoolK), nfZc * 0.8);
      let nfAbD = length(nfP.xz - material.nfAbyss.xy);
      let nfAbDry = 1.0 - material.nfAbyss.w * (1.0 - smoothstep(material.nfAbyss.z, material.nfAbyss.z + 0.35, nfAbD));
      let nfWetIn = nfWn * 0.8 + nfZone * 0.38;
      let nfWetK = smoothstep(0.5, 0.62, nfWetIn) * material.nfWet.z * nfAbDry;
      // (wave 5, creative r4: "the nave puddle's pale chalky rim") a wider DAMP margin round every wet patch: the sun
      // pool fades there and loses its chalky desaturation, and the margin stone goes a little darker and cooler, so
      // a puddle sits in a dark damp ring (as real ones do), not in a pale lilac halo
      let nfDamp = smoothstep(0.34, 0.56, nfWetIn) * material.nfWet.z * nfAbDry;
      let nfMargin = nfDamp * (1.0 - nfWetK);
      nfCol = nfCol * mix(vec3<f32>(1.0), vec3<f32>(0.8, 0.84, 0.96), nfMargin * 0.85);
      let nfPoolLit = mix(nfPoolAlb, albedo, nfDamp);
      // the sun pool on dry stone only: a wet film mirrors the dark vault, not the shaft
      nfCol += nfPoolLit * vec3<f32>(0.8, 0.98, 1.08) * nfPoolK * material.nfPool.z * (1.0 - 0.8 * nfWetK) * (1.0 - 0.7 * nfDamp);
      if (nfWetK > 0.0) {
        let nfV = normalize(camera.uCameraPosition.xyz - input.vPosition);
        let nfLy = material.nfOrigin.w + material.nfWet.y;
        let nfX0 = material.nfBox.z - material.nfWet.x;
        let nfX1 = material.nfBox.z + material.nfWet.x;
        let nfTa = normalize(vec3<f32>(nfV.x, 0.0, nfV.z) + vec3<f32>(1e-4, 0.0, 0.0));
        let nfTc = vec3<f32>(-nfTa.z, 0.0, nfTa.x);
        var nfGl = 0.0;
        var nfCy = 0.0;
        let nfCy0 = material.nfBox.z - material.nfCry.x;
        let nfCy1 = material.nfBox.z + material.nfCry.x;
        let nfCyY = material.nfOrigin.w + material.nfCry.y;
        for (var nfI = 0; nfI < 4; nfI++) {
          let nfZ = nfBz[nfI];
          nfGl += nfGlint(nfP, nfV, nfTa, nfTc, vec3<f32>(nfX0, nfLy, nfZ)) + nfGlint(nfP, nfV, nfTa, nfTc, vec3<f32>(nfX1, nfLy, nfZ));
          nfCy += nfGlint(nfP, nfV, nfTa, nfTc, vec3<f32>(nfCy0, nfCyY, nfZ - 1.75)) + nfGlint(nfP, nfV, nfTa, nfTc, vec3<f32>(nfCy0, nfCyY, nfZ + 1.55))
                + nfGlint(nfP, nfV, nfTa, nfTc, vec3<f32>(nfCy1, nfCyY, nfZ + 1.75)) + nfGlint(nfP, nfV, nfTa, nfTc, vec3<f32>(nfCy1, nfCyY, nfZ - 1.55));
        }
        let nfFres = 0.15 + 0.85 * pow(1.0 - max(dot(nfN, nfV), 0.0), 4.0);
        let nfChan = exp(-abs(nfP.x - material.nfBox.z) / 0.55) * nfFres;
        let nfDry = nfCol;
        let nfWetTint = mix(vec3<f32>(0.52, 0.58, 0.82), vec3<f32>(0.36, 0.42, 0.7), nfPoolK);
        nfCol = nfCol * mix(vec3<f32>(1.0), nfWetTint, nfWetK);
        let nfCyK = material.nfCry.z * (0.55 + 0.45 * material.nfCry.w);
        let nfAdd = (vec3<f32>(1.0, 0.56, 0.22) * nfGl * material.nfWet.w + vec3<f32>(0.25, 0.85, 1.0) * nfChan * 0.32
                   + vec3<f32>(0.3, 0.88, 1.0) * nfCy * nfCyK) * nfWetK;
        nfCol = min(nfCol + nfAdd, max(nfDry, vec3<f32>(1.1)));
      }
      finalColor = mix(finalColor, nfCol, nfFloor);
    }
  }
`,
    },
  },
};
