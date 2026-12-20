import type { ShaderBit } from '@pixi/3d';

/**
 * WGSL ShaderBit for GPU-instanced meadow grass, wildflowers, and tree canopies.
 *
 * - Reads per-instance `windParams: vec4<f32>` (x: phase, y: amplitude, z: paletteIdx, w: seed)
 * - Drives unified wind wave + rolling gust front + radial player grass-parting on GPU
 * - Adds vibrant painterly palette variation, golden tip rim, and scrolling cloud shadows
 */
export const windFoliageBit: ShaderBit = {
  name: 'sunlitWindFoliage',
  bindings: {
    instance: {
      windParams: 'vec4<f32>',
    },
    material: {
      windConfig: 'vec4<f32>', // (dirX, dirZ, baseStrength, gustStrength)
      gustState: 'vec4<f32>',  // (gustCoord, gustWidth, tipGlowStrength, isCanopy)
      playerPos: 'vec4<f32>',  // (px, py, pz, partRadius)
      cloudParams: 'vec4<f32>', // (scrollX, scrollZ, cloudScale, shadowStrength)
    },
  },
  gpu: {
    vertex: {
      beforeTransform: /* wgsl */ `{
        let h = clamp(position.y, 0.0, 1.8);
        let bend = h * h;
        let phase = instance.windParams.x;
        let amp = instance.windParams.y;
        let t = global.uTime;
        let sway = sin(t * 2.1 + phase) * 0.65 + sin(t * 4.3 + phase * 1.7) * 0.35;
        let windPush = sway * material.windConfig.z * amp * bend;
        position = vec4<f32>(
          position.x + material.windConfig.x * windPush,
          position.y - abs(windPush) * 0.14,
          position.z + material.windConfig.y * windPush,
          1.0
        );
      }`,
      afterTransform: /* wgsl */ `{
        let hWorld = clamp(position.y, 0.0, 1.5);
        let bendW = hWorld * hWorld;
        let dir = normalize(vec2<f32>(material.windConfig.x, material.windConfig.y) + vec2<f32>(0.0001, 0.0));
        let proj = dot(worldPosition.xz, dir);
        let gustDist = abs(proj - material.gustState.x);
        let gustFactor = exp(-(gustDist * gustDist) / max(material.gustState.y * material.gustState.y, 1.0));
        let gustPush = gustFactor * material.windConfig.w * instance.windParams.y * bendW;

        var offsetXZ = dir * gustPush;

        // Radial player grass-parting (disabled on tree canopies where partRadius <= 0)
        if (material.playerPos.w > 0.01 && material.gustState.w < 0.5) {
          let toVert = worldPosition.xz - material.playerPos.xz;
          let dist = length(toVert);
          if (dist < material.playerPos.w && dist > 0.001) {
            let push = (1.0 - dist / material.playerPos.w);
            let radial = toVert / dist;
            offsetXZ += radial * (push * push * 0.65 * clamp(position.y, 0.0, 1.0));
          }
        }

        worldPosition = vec4<f32>(
          worldPosition.x + offsetXZ.x,
          worldPosition.y - length(offsetXZ) * 0.18,
          worldPosition.z + offsetXZ.y,
          worldPosition.w
        );
        clipPosition = camera.uViewProjectionMatrix * worldPosition;
      }`,
    },
    fragment: {
      material: /* wgsl */ `{
        let pal = instance.windParams.z;
        let hFrac = clamp(input.vUV.y, 0.0, 1.0);

        // Vibrant sunlit meadow greens (linear-ish bright values)
        let richGreen = vec3<f32>(0.09, 0.42, 0.10);
        let warmLime  = vec3<f32>(0.24, 0.64, 0.12);
        let sunTip    = vec3<f32>(0.55, 0.78, 0.18);

        let baseTint = mix(richGreen, warmLime, clamp(pal, 0.0, 1.0));
        let grassCol = mix(baseTint, sunTip, smoothstep(0.45, 1.0, hFrac) * 0.65);

        // Gust highlight: expose bright golden-lime undersides as wind sweeps past
        let dir = normalize(vec2<f32>(material.windConfig.x, material.windConfig.y) + vec2<f32>(0.0001, 0.0));
        let proj = dot(input.vPosition.xz, dir);
        let gDist = abs(proj - material.gustState.x);
        let gust = exp(-(gDist * gDist) / max(material.gustState.y * material.gustState.y, 1.0));
        albedo = mix(albedo * grassCol * 2.2, albedo * (grassCol * 2.2 + vec3<f32>(0.22, 0.25, 0.04)), gust * material.gustState.z);

        // Scrolling soft cloud shadows across the meadow
        let cUV = (input.vPosition.xz + material.cloudParams.xy) * material.cloudParams.z;
        let cloudWave = sin(cUV.x) * cos(cUV.y * 0.85) + 0.5 * sin(cUV.x * 1.9 + cUV.y * 1.3);
        let cloudShadow = mix(1.0, 0.78, smoothstep(0.25, 0.95, cloudWave) * material.cloudParams.w);
        albedo *= cloudShadow;
      }`,
    },
  },
};
