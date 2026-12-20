import type { ShaderBit } from '@pixi/3d';

/**
 * terrainLawnBit (owner: meadow). The terrain's green is painted root-dark (the shade under the grass
 * clumps). Grass instances shrink away with distance (meadowGrassBit LOD), so far away the same ground
 * must read as the sunlit lawn: lift green albedo with camera distance so near = dark roots between the
 * clumps, far = grass colour. Non-green ground (path, mortar, rock) is left alone.
 *  mtLift (startDist, endDist, lift, unused)
 *  mtInk  (paper r, g, b, groundTone) ink picture (look-dev's inkMaskBit, per pixel): the lawn turns to paper;
 *         non-green ground (path, earth, rock) to a lighter-than-hatch tone of it
 */
export const terrainLawnBit: ShaderBit = {
  name: 'meadowTerrainLawn',
  bindings: {
    material: {
      mtLift: 'vec4<f32>',
      mtInk: 'vec4<f32>',
    },
  },
  gpu: {
    fragment: {
      material: /* wgsl */ `
  {
    let mtD = distance(camera.uCameraPosition.xyz, input.vPosition);
    let mtGreen = smoothstep(0.02, 0.1, albedo.g - max(albedo.r, albedo.b));
    let mtLift = smoothstep(material.mtLift.x, material.mtLift.y, mtD) * material.mtLift.z * mtGreen;
    albedo = albedo * (1.0 + mtLift);
    if (material.inkMask.x > 0.0 || material.inkMask.y < 1.19) {
      let mtInkK = inkMaskAt(input.vPosition);
      albedo = mix(albedo, material.mtInk.rgb * mix(material.mtInk.w, 1.0, mtGreen), mtInkK);
    }
  }
`,
    },
  },
};
