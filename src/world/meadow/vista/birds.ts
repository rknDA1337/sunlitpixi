import { type Container3D, FlatMaterial, Geometry3D, Mesh3D, type ShaderBit } from '@pixi/3d';
import { registerLookTicker } from '../../../look/lookClock';
import { PALETTE, lin } from '../../../look/palette';
import { buildBoidFlock } from './BoidFlock';

/**
 * Soaring birds (owner: look-dev, wave 2): one merged mesh, one draw. Each bird is a gull silhouette (small
 * diamond body, two wings with an inner panel that rises and an outer panel that droops: the "M"), built at
 * the origin; the vertex stage flies it on its own circle (look clock), banks it into the turn and flaps the
 * wings in bursts between long glides. Seen edge-on a bird is a thin bent wing line, never a box.
 * Five birds circle over the cliff overlook, three wider over the cloud sea.
 *
 * aColor = (bird id, side -1 | 0 | +1, span 0..1 along the wing, kind 0 body | 1 wing). Two unindexed vertices
 * (id -1) only widen the bounds to the flight area, so the mesh is never frustum-culled by its tiny model.
 */
export const BIRD_COUNT = 8;

const birdsBit: ShaderBit = {
  name: 'sunlitBirds',
  attributes: { aColor: 'float32x4' },
  bindings: {
    material: {
      birdTime: 'vec4<f32>', // x = look-clock time (s), y = size scale, zw = near-camera shrink (to a point at z m, full at w m)
      birdInk: 'vec4<f32>',
    },
  },
  gpu: {
    vertex: {
      beforeTransform: /* wgsl */ `{
  let bd = input.aColor;
  if (bd.x < 0.0) {
    position = vec4<f32>(position.xyz, 1.0);
  } else {
    let bt = material.birdTime.x;
    let id = bd.x;
    let h1 = fract(sin(id * 12.9898 + 1.3) * 43758.5453);
    let h2 = fract(sin(id * 78.233 + 4.1) * 43758.5453);
    let h3 = fract(sin(id * 39.425 + 7.7) * 43758.5453);
    let far = step(4.5, id);
    let ctr = mix(vec3<f32>(-36.0, 13.0, -20.0), vec3<f32>(-95.0, 22.0, -72.0), far);
    let rad = mix(12.0 + h1 * 18.0, 34.0 + h1 * 30.0, far);
    let spd = mix(5.0 + h2 * 2.5, 7.0 + h2 * 2.0, far);
    let ang = h3 * 6.2831853 + bt * spd / rad;
    let alt = ctr.y + (h2 - 0.5) * 6.0 + sin(bt * 0.4 + h1 * 6.2831853) * 1.2;
    let bpos = vec3<f32>(ctr.x + cos(ang) * rad, alt, ctr.z + sin(ang) * rad);
    let fwd = vec3<f32>(-sin(ang), 0.0, cos(ang));
    let rgt = vec3<f32>(-fwd.z, 0.0, fwd.x);
    // flap in bursts, glide in between
    let burst = smoothstep(0.55, 0.8, sin(bt * 0.7 + h1 * 6.2831853) * 0.5 + 0.5);
    let flap = sin(bt * 9.0 + h2 * 6.2831853) * burst;
    var lp = position.xyz;
    if (bd.w > 0.5) {
      let s = bd.z * 0.85;
      let th1 = 0.22 + 0.55 * flap;
      let th2 = th1 - 0.55 + 0.25 * flap;
      let s1 = min(s, 0.36);
      let s2 = max(s - 0.36, 0.0);
      lp = vec3<f32>(bd.y * (s1 * cos(th1) + s2 * cos(th2)), s1 * sin(th1) + s2 * sin(th2), position.z);
    }
    // bank into the turn (+x points to the circle centre), then place: x = right, y = up, z = forward
    let cb = cos(0.35);
    let sb = sin(0.35);
    // wave 5 sweep: a bird that flies close to the camera (firefly trailer over the overlook) shrinks smoothly to a
    // point between 10 and 6 m, so it never fills the frame as a flat ink wedge (pure function of time and camera)
    let bnear = smoothstep(material.birdTime.z, material.birdTime.w, distance(bpos, camera.uCameraPosition.xyz));
    let lb = vec3<f32>(lp.x * cb + lp.y * sb, -lp.x * sb + lp.y * cb, lp.z) * (material.birdTime.y * bnear);
    position = vec4<f32>(bpos + rgt * lb.x + vec3<f32>(0.0, lb.y, 0.0) + fwd * lb.z, 1.0);
  }
}`,
    },
    fragment: {
      material: /* wgsl */ `{
  albedo = material.birdInk.rgb;
}`,
    },
  },
};

function buildBirdGeometry(): Geometry3D {
  const pos: number[] = [];
  const col: number[] = [];
  const idx: number[] = [];
  const v = (x: number, y: number, z: number, id: number, side: number, span: number, kind: number): number => {
    pos.push(x, y, z);
    col.push(id, side, span, kind);
    return pos.length / 3 - 1;
  };
  for (let id = 0; id < BIRD_COUNT; id++) {
    // body: a small diamond (nose, tail, left, right, top, bottom)
    const nose = v(0, 0, 0.3, id, 0, 0, 0);
    const tail = v(0, 0.01, -0.32, id, 0, 0, 0);
    const l = v(-0.05, 0, 0.02, id, 0, 0, 0);
    const r = v(0.05, 0, 0.02, id, 0, 0, 0);
    const t = v(0, 0.05, 0.03, id, 0, 0, 0);
    const b = v(0, -0.045, 0.03, id, 0, 0, 0);
    idx.push(nose, l, t, nose, t, r, nose, r, b, nose, b, l, tail, t, l, tail, r, t, tail, b, r, tail, l, b);
    // wings: root (front, back), joint (front, back), swept-back tip
    for (const side of [-1, 1]) {
      const rf = v(0, 0, 0.12, id, side, 0, 1);
      const rb = v(0, 0, -0.14, id, side, 0, 1);
      const jf = v(0, 0, 0.07, id, side, 0.42, 1);
      const jb = v(0, 0, -0.17, id, side, 0.42, 1);
      const tip = v(0, 0, -0.26, id, side, 1, 1);
      idx.push(rf, jf, rb, rb, jf, jb, jf, tip, jb);
    }
  }
  // bounds-only vertices (unindexed): the whole flight area
  v(-170, -10, -150, -1, 0, 0, 0);
  v(10, 45, 20, -1, 0, 0, 0);
  return new Geometry3D({
    positions: new Float32Array(pos),
    normals: new Float32Array(pos.length).map((_, i) => (i % 3 === 1 ? 1 : 0)),
    colors: new Float32Array(col),
    indices: new Uint32Array(idx),
  });
}

/** Near-camera shrink (wave 5 sweep): a bird is a point nearer than [0] m and full size from [1] m. */
const BIRD_NEAR: [number, number] = [6, 10];

/** Builds the flock under `parent` (one draw). */
export function buildBirds(parent: Container3D): Mesh3D {
  const material = new FlatMaterial({ doubleSided: true, extraBits: [birdsBit], label: 'vista-birds' });
  material.data.birdTime = [0, 1.3, BIRD_NEAR[0], BIRD_NEAR[1]];
  material.data.birdInk = lin(PALETTE.inkEspresso);
  const mesh = new Mesh3D({ geometry: buildBirdGeometry(), material, castShadow: false, receiveShadow: false, label: 'vista-birds', parent });
  // dev A/B: __sunlitLook.birdNear(false) = the old birds (no shrink); writes and uploads at once (frozen keeps)
  const g = globalThis as unknown as { __sunlitLook?: Record<string, unknown> };
  g.__sunlitLook = {
    ...(g.__sunlitLook ?? {}),
    birdNear: (on = true) => {
      const b = material.data.birdTime as Float32Array;
      b[2] = on ? BIRD_NEAR[0] : -2;
      b[3] = on ? BIRD_NEAR[1] : -1;
      material.update();
    },
  };
  registerLookTicker((time) => {
    (material.data.birdTime as Float32Array)[0] = time;
    material.update();
  });
  // vista-11 (WP-2C, default ON with the slice, `?gpuBoids=0` off): the GPU boid flocks; these 8 birds stay until the flock draws (and on a failure)
  buildBoidFlock(parent, mesh);
  return mesh;
}
