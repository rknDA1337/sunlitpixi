import { FlatMaterial, Mesh3D, type Container3D, type ShaderBit } from '@pixi/3d';
import { MeshBuilder } from '../../geometry/kit/index.ts';
import { FINALE } from '../../look/palette';

/**
 * End-card gold motes: warm gold specks rise from the dais round the open chest and drift in toward the relic column while the trailer's end
 * card holds. ONE mesh, ONE transparent draw, no texture.
 *
 * Everything is placed in the vertex stage from per-mote seeds (normal.x) and the finale clock, so frozen captures
 * reproduce (same pattern as the sanctum shaft motes in `src/world/dungeon/dungeonAir.ts`). Each mote rises on its own
 * period, fades in and out, twinkles, and keeps a ~1.4 px size floor. Additive through the premultiplied blend
 * (alpha 1/256, albedo x 256). The output is colour (<= 1) x gaussian x fade x twinkle x weight x peak, so the peak
 * bounds the HDR value: 3.5, under the 5.0 ceiling. Colour 60 % FINALE.amber + 40 % gold, no cream.
 * In the end card's warm grade the old cream mix read pale (mote core RGB 249/217/157); this reads
 * amber-gold (249/200/125), with the specks a little larger instead of hotter (shots/architecture/w5m2-02-motes).
 * NOT the ambient shaft motes: those belong to the sanctum and never react to the finale (TEAM section 8).
 */

const MOTES = 72;

const endCardMoteBit: ShaderBit = {
  name: 'creaturesEndCardMotes',
  bindings: {
    material: {
      ecTime: 'vec4<f32>', // (clock s, weight 0..1, peak, size floor px)
      ecArea: 'vec4<f32>', // (inner radius, outer radius, start y, rise m) in chest-root space
      ecCol: 'vec4<f32>', // colour (linear)
    },
  },
  interStage: { vEc: 'vec4<f32>' },
  gpu: {
    header: /* wgsl */ `
fn ecHash(n: f32) -> f32 {
  return fract(sin(n * 127.1 + 311.7) * 43758.5453);
}
`,
    vertex: {
      beforeTransform: /* wgsl */ `
  {
    let ecT = material.ecTime.x;
    let ecSeed = normal.x;
    let ecView = camera.uViewMatrix;
    let ecRight = normalize(vec3<f32>(ecView[0][0], ecView[1][0], ecView[2][0]));
    let ecUp = normalize(vec3<f32>(ecView[0][1], ecView[1][1], ecView[2][1]));
    let ecP11 = camera.uProjectionMatrix[1][1];
    let h1 = ecHash(ecSeed);
    let h2 = ecHash(ecSeed + 1.71);
    let h3 = ecHash(ecSeed + 3.13);
    let h4 = ecHash(ecSeed + 5.37);
    let h5 = ecHash(ecSeed + 7.93);
    let period = mix(3.4, 5.6, h1);
    let life = fract(ecT / period + h2);
    // start on a ring round the chest, rise, and drift in toward the relic column as it climbs
    let r0 = mix(material.ecArea.x, material.ecArea.y, sqrt(h3));
    let r = r0 * (1.0 - 0.45 * life);
    let ang = h4 * 6.2831853 + 0.35 * life * select(-1.0, 1.0, h5 > 0.5) + 0.2 * sin(ecT * 0.4 + h5 * 6.2831853);
    let sway = vec3<f32>(sin(ecT * 1.3 + h1 * 9.0), 0.0, cos(ecT * 1.1 + h2 * 7.0)) * 0.05;
    let c = vec3<f32>(cos(ang) * r, material.ecArea.z + life * material.ecArea.w * mix(0.75, 1.2, h5), sin(ang) * r * 0.85) + sway;
    let wc = (modelMatrix * vec4<f32>(c, 1.0)).xyz;
    let d = length(camera.uCameraPosition.xyz - wc);
    let pxW = d / ecP11 / 540.0; // world size of 1 px at 1080p
    let sz0 = mix(0.035, 0.06, h4);
    let sz = clamp(sz0, material.ecTime.w * pxW, 10.0 * pxW);
    let energy = sqrt(min(1.0, (sz0 * sz0) / (sz * sz)));
    let fade = smoothstep(0.0, 0.18, life) * (1.0 - smoothstep(0.62, 1.0, life));
    let tw = 0.55 + 0.45 * pow(0.5 + 0.5 * sin(ecT * mix(2.6, 5.2, h2) + h3 * 40.0), 3.0);
    let nearF = smoothstep(0.5, 1.4, d);
    let b = material.ecTime.y * material.ecTime.z * fade * tw * energy * nearF;
    // the quad corners in chest-root space (the chest root is not scaled)
    let cl = c + (ecRight * uv.x + ecUp * uv.y) * sz;
    output.vEc = vec4<f32>(b, 0.0, 0.0, 0.0);
    position = vec4<f32>(cl, 1.0);
  }
`,
    },
    fragment: {
      material: /* wgsl */ `
  {
    let r = length(input.vUV);
    let k = exp(-r * r * 3.2) * (1.0 - smoothstep(0.75, 1.0, r));
    // additive through the premultiplied blend: output rgb = colour x k, alpha = 1/256
    albedo = material.ecCol.rgb * (input.vEc.x * k * 256.0);
    alpha = 1.0 / 256.0;
  }
`,
    },
  },
};

const lin = (c: number): [number, number, number] =>
  [(c >> 16) & 255, (c >> 8) & 255, c & 255].map((v) => Math.pow(v / 255, 2.2)) as [number, number, number];

export interface EndCardMotes {
  mesh: Mesh3D;
  /** weight 0..1 (0 hides the mesh), time = the finale clock (s). */
  set(weight: number, time: number): void;
}

/** Builds the motes under the chest root (chest-root space: the dais top under the chest is y ~0). */
export function buildEndCardMotes(parent: Container3D): EndCardMotes {
  const b = new MeshBuilder();
  for (let i = 0; i < MOTES; i++) {
    const seed = 0.37 + i * 1.613;
    const v = [
      b.vertex([0, 1, 0], [seed, 0, 0], [-1, -1]),
      b.vertex([0, 1, 0], [seed, 0, 0], [1, -1]),
      b.vertex([0, 1, 0], [seed, 0, 0], [1, 1]),
      b.vertex([0, 1, 0], [seed, 0, 0], [-1, 1]),
    ];
    b.quad(v[0], v[1], v[2], v[3]);
  }
  // bounds: two degenerate corners span the volume the motes fly in, so the mesh is never culled
  const lo = b.vertex([-2.2, -0.2, -2.2], [0, 0, 0], [0, 0]);
  const hi = b.vertex([2.2, 3.6, 2.2], [0, 0, 0], [0, 0]);
  b.triangle(lo, lo, hi);

  const mat = new FlatMaterial({
    alphaMode: 'blend',
    doubleSided: true,
    fog: false,
    extraBits: [endCardMoteBit],
    label: 'end-card-motes',
  });
  mat.state.depthMask = false;
  const amber = lin(FINALE.amber);
  const gold = lin(0xffc24a);
  mat.data.ecTime = [0, 0, 3.5, 1.4];
  mat.data.ecArea = [0.7, 1.9, 0.15, 2.4];
  // warm gold: 60 % FINALE.amber + 40 % gold, no cream
  mat.data.ecCol = [amber[0] * 0.6 + gold[0] * 0.4, amber[1] * 0.6 + gold[1] * 0.4, amber[2] * 0.6 + gold[2] * 0.4, 0];

  // float normals: the seeds ride in normal.x and Geometry3D quantizes normals to [-1, 1] by default
  const mesh = new Mesh3D({
    geometry: b.toGeometry({ colors: false, quantizeNormals: false }),
    material: mat,
    castShadow: false,
    visible: false,
    label: 'end-card-motes',
    parent,
  });
  const t = mat.data.ecTime as Float32Array;
  return {
    mesh,
    set(weight: number, time: number) {
      const w = Math.min(1, Math.max(0, weight));
      mesh.visible = w > 0.001;
      if (!mesh.visible) return;
      t[0] = time;
      t[1] = w;
      mat.update();
    },
  };
}
