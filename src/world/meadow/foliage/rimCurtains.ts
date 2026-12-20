import { Container3D, Mesh3D, type ShaderBit } from '@pixi/3d';
import type { ToonMaterial } from '@pixi/3d/extras';
import { getModelGeometry, hasModel } from '../../../engine/ModelLibrary';
import { inkMaskBit, registerInkMaskMaterial } from '../../../look/inkMask';
import { makeToon } from '../../../look/materials';
import { PALETTE, lin } from '../../../look/palette';
import { WIND } from '../wind';

/**
 * Vine and root curtains under the S/E island lip (owner: nature, wave 5 M1, rim breakers). The strands are built by
 * tools/blender/meadow/islandHull.py in world coordinates (they follow the hull face 0.12-0.35 m off it) and exported
 * to `meadow/rimCurtains` (object `RimCurtains`). uv.x = strand hash, uv.y = hang fraction (0 at the lip, 1 at the tip).
 * Draws: one opaque (toon 'foliage', vertex colours, double-sided). No shadow, no outline.
 *
 * Wind: the strands sway with WIND (one gust moves the grass, the crowns and the curtains): the swing grows with the
 * square of the hang fraction, so the tops stay pinned under the turf; a slow pendulum plus a smaller flutter, mostly
 * along the rim and a little out from the face (never into it), stronger inside the gust front.
 */
const rimCurtainBit: ShaderBit = {
  name: 'natureRimCurtain',
  bindings: {
    material: {
      rcWind: 'vec4<f32>', // (dirX, dirZ, time, gustCoord)
      rcSway: 'vec4<f32>', // (pendulum m, gust push m, flutter m, gust width m)
      rcInk: 'vec4<f32>', // (paper r, g, b, amount)
    },
  },
  gpu: {
    vertex: {
      afterTransform: /* wgsl */ `{
        let rcRest = worldPosition.xyz;
        let rcHang = clamp(uv.y, 0.0, 1.0);
        let rcBend = rcHang * rcHang;
        let rcDir = vec2<f32>(material.rcWind.x, material.rcWind.y);
        let rcT = material.rcWind.z;
        let rcPh = uv.x * 6.2831853 + dot(rcRest.xz, vec2<f32>(0.11, 0.07));
        let rcGd = dot(rcRest.xz, rcDir) - material.rcWind.w;
        let rcGw = max(material.rcSway.w, 1.0);
        let rcGust = exp(-(rcGd * rcGd) / (rcGw * rcGw));
        let rcSw = sin(rcT * 0.9 + rcPh) * 0.65 + sin(rcT * 1.7 + rcPh * 1.4) * 0.35;
        let rcFl = sin(rcT * 5.1 + rcPh * 2.3 + rcHang * 4.0) * material.rcSway.z * rcHang;
        // outward = horizontal world normal of the strand (the strips face out from the hull)
        let rcN = normalize(vec3<f32>(worldNormal.x, 0.0, worldNormal.z) + vec3<f32>(0.0001, 0.0, 0.0));
        let rcSide = normalize(vec3<f32>(-rcN.z, 0.0, rcN.x));
        let rcPush = (rcSw * material.rcSway.x + rcGust * material.rcSway.y) * rcBend;
        let rcAlong = dot(vec3<f32>(rcDir.x, 0.0, rcDir.y), rcSide);
        let rcOut = abs(rcSw) * 0.35 + rcGust * 0.6;
        let rcOff = rcSide * (rcPush * (0.55 + 0.45 * rcAlong) + rcFl) + rcN * (rcOut * material.rcSway.x * rcBend);
        worldPosition = vec4<f32>(rcRest + rcOff - vec3<f32>(0.0, abs(rcPush) * 0.08, 0.0), worldPosition.w);
        clipPosition = camera.uViewProjectionMatrix * worldPosition;
      }`,
    },
    fragment: {
      material: /* wgsl */ `{
        albedo = mix(albedo, material.rcInk.rgb, inkMaskAt(input.vPosition) * material.rcInk.w);
      }`,
    },
  },
};

export interface RimCurtains {
  mesh: Mesh3D;
  material: ToonMaterial;
  update(): void;
}

export function buildRimCurtains(root: Container3D): RimCurtains | null {
  if (!hasModel('meadow/rimCurtains')) return null;
  const material = makeToon('foliage', {
    vertexColors: true,
    doubleSided: true,
    outline: false,
    extraBits: [rimCurtainBit, inkMaskBit],
    label: 'meadow-rim-curtains',
  });
  material.data.rcWind = new Float32Array([WIND.dirX, WIND.dirZ, WIND.time, WIND.gustCoord]);
  material.data.rcSway = new Float32Array([0.16, 0.35, 0.035, 9]);
  const paper = lin(PALETTE.paperMeadow);
  material.data.rcInk = new Float32Array([paper[0], paper[1], paper[2], 0.75]);
  registerInkMaskMaterial(material);
  const mesh = new Mesh3D({
    geometry: getModelGeometry('meadow/rimCurtains', 'RimCurtains'),
    material,
    castShadow: false,
    receiveShadow: true,
    label: 'meadow-rim-curtains',
    parent: root,
  });
  return {
    mesh,
    material,
    update() {
      const w = material.data.rcWind as Float32Array;
      w[0] = WIND.dirX;
      w[1] = WIND.dirZ;
      w[2] = WIND.time;
      w[3] = WIND.gustCoord;
      material.update();
    },
  };
}
