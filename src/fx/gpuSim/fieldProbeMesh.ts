import { Container3D, FlatMaterial, Mesh3D, PlaneGeometry, type ShaderBit } from '@pixi/3d';
import { CAMERA_BUS } from '../../director/cameraBus';
import { sampleMeadowHeight } from '../../world/Heightfield';
import { MF_BINDINGS, meadowFieldSampleBit } from './meadowFieldWgsl';
import { bindMeadowField } from './MeadowFieldSim';

/**
 * sim-10 dev check (`?gpuSimProbe=1`, loaded by MeadowFieldSim only then): the first render consumer of the meadow
 * field (contract section 6). A magenta 8 m plane rides 12 m ahead of the camera, 1 m over the ground, and rises with
 * mfSample in the vertex stage (y += 3 x gust + 4 x |bend|), so a frame proves that MF_SAMPLE_WGSL compiles in a
 * render material, that bindMeadowField binds, and that the field (or the zero texture with the field off) samples.
 */
const fieldProbeBit: ShaderBit = {
  name: 'sim10FieldProbe',
  requires: [meadowFieldSampleBit],
  textures: ['meadowField'],
  bindings: { material: { ...MF_BINDINGS } },
  gpu: {
    vertex: {
      afterTransform: /* wgsl */ `
  {
    let fpF = mfSample(worldPosition.xz);
    worldPosition = vec4<f32>(worldPosition.x, worldPosition.y + fpF.z * 3.0 + length(fpF.xy) * 4.0, worldPosition.z, worldPosition.w);
    clipPosition = camera.uViewProjectionMatrix * worldPosition;
  }
`,
    },
  },
};

function attach(): void {
  const engine = (globalThis as { __sunlit?: { engine?: { overworldRoot?: Container3D } } }).__sunlit?.engine;
  const root = engine?.overworldRoot;
  if (!root) {
    setTimeout(attach, 250);
    return;
  }
  const material = new FlatMaterial({ baseColor: 0xff00ff, doubleSided: true, fog: false, extraBits: [fieldProbeBit], label: 'sim10-field-probe' });
  bindMeadowField(material as unknown as Parameters<typeof bindMeadowField>[0]);
  const mesh = new Mesh3D({
    geometry: new PlaneGeometry({ width: 8, height: 8, widthSegments: 48, heightSegments: 48 }),
    material,
    castShadow: false,
    label: 'sim10-field-probe',
    parent: root,
  });
  mesh.rotation.x = -Math.PI / 2;
  const follow = (): void => {
    const [px, , pz] = CAMERA_BUS.pos;
    const [fx, , fz] = CAMERA_BUS.fwd;
    const l = Math.hypot(fx, fz) || 1;
    const x = px + (fx / l) * 12;
    const z = pz + (fz / l) * 12;
    mesh.position.set(x, sampleMeadowHeight(x, z) + 1, z);
    requestAnimationFrame(follow);
  };
  follow();
  (globalThis as { __sunlitFieldProbe?: unknown }).__sunlitFieldProbe = { mesh, material };
}

attach();
