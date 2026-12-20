import { FlatMaterial, Mesh3D, type Container3D, type ShaderBit } from '@pixi/3d';
import { MeshBuilder } from '../../../geometry/kit/index.ts';
import { registerLookTicker } from '../../../look/lookClock';
import { inkMaskBit, registerInkMaskMaterial } from '../../../look/inkMask';
import { FIRE13 } from '../particles/fireFlag';

/**
 * Beam-lit nave motes (owner: architecture, wave 5): dust that shows only where west-lancet light passes. It replaces the four lancet ParticleSystem3Ds (box-shaped emitters,
 * random every frame, many specks outside the shafts) and the nave-wide cyan/magenta dust: ONE mesh, ONE material,
 * ONE transparent draw.
 *
 * Everything is computed in the vertex stage from the look clock (the dungeonAir pattern), so frozen captures
 * reproduce. The geometry only carries parameters: position = the beam's bottom centre (nave-local), normal.x = seed,
 * uv = the quad corner (-1..1). The four beams share one shape (they are the same lancet moved along z), so the axis,
 * the radii and the cross-section basis are uniforms; the basis is the one `buildBeamBuilder` uses (a = horizontal
 * perpendicular, b = d x a), so a mote's ellipse matches the visible shaft.
 *
 * A mote drifts slowly along the shaft (some down, some up) and turns slowly around it. It is seeded a little wider than
 * the shaft and its brightness follows the shaft's own profile (the beam bit in dungeonFx.ts: brighter toward the
 * window, soft sides), so specks fade in and out at the edge of the light. Both ends fade to zero (that hides the wrap
 * and keeps specks off the bright window pane). A slow glint, a size floor in px at lower strength, a size cap in px
 * and a near-camera fade keep it calm. Additive (premultiplied output with a 1/256 alpha); the peak is 1.5 added (linear)
 * at a mote's core, x glint (0.6..1) x the profile, so only a speck on the bright upper beam reaches the bloom knee (2.0)
 * and then only as a pin-point. Ink picture: the motes leave it (as dungeonAir). Knobs: `BEAM_MOTES` (perBeam, peak).
 */

const beamMotesBit: ShaderBit = {
  name: 'naveBeamMotes',
  bindings: {
    material: {
      bmTime: 'vec4<f32>', // (look time, peak, size floor px, size cap px)
      bmAxis: 'vec4<f32>', // beam direction (unit, bottom -> top), length
      bmA: 'vec4<f32>', // cross-section axis a (horizontal), w = 0
      bmB: 'vec4<f32>', // cross-section axis b = d x a, w = 0
      bmR: 'vec4<f32>', // radii: bottom (a, b), top (a, b)
      bmC1: 'vec4<f32>', // colour 1 (linear)
      bmC2: 'vec4<f32>', // colour 2 (linear)
    },
  },
  interStage: { vBm: 'vec4<f32>' },
  gpu: {
    header: /* wgsl */ `
fn bmHash(n: f32) -> f32 {
  return fract(sin(n * 127.1 + 311.7) * 43758.5453);
}
`,
    vertex: {
      beforeTransform: /* wgsl */ `
  {
    let bmT = material.bmTime.x;
    let bmSeed = normal.x;
    let bmCamL = camera.uCameraPosition.xyz - modelMatrix[3].xyz; // the nave chain is a pure translation
    let bmView = camera.uViewMatrix;
    let bmRight = normalize(vec3<f32>(bmView[0][0], bmView[1][0], bmView[2][0]));
    let bmUp = normalize(vec3<f32>(bmView[0][1], bmView[1][1], bmView[2][1]));
    let bmP11 = camera.uProjectionMatrix[1][1];
    let h1 = bmHash(bmSeed);
    let h2 = bmHash(bmSeed + 1.71);
    let h3 = bmHash(bmSeed + 3.13);
    let h4 = bmHash(bmSeed + 5.37);
    let h5 = bmHash(bmSeed + 7.93);
    let len = material.bmAxis.w;
    // slow drift along the shaft: 1.5..4.5 cm/s, about a third of the motes rise
    let spd = mix(0.015, 0.045, h4) * select(-1.0, 1.0, h5 > 0.66);
    let t = fract(h1 + bmT * spd / len);
    // slow turn around the shaft and a slow breathing of the radius, so motes cross the edge of the light
    let ang = h2 * 6.2831853 + 0.35 * sin(bmT * 0.07 + h3 * 6.2831853);
    let rr = clamp(sqrt(h3) * 1.12 + 0.14 * sin(bmT * 0.05 + h4 * 6.2831853), 0.0, 1.25);
    let ra = mix(material.bmR.x, material.bmR.z, t);
    let rb = mix(material.bmR.y, material.bmR.w, t);
    let wob = vec3<f32>(sin(bmT * 0.23 + h4 * 9.0), 0.4 * sin(bmT * 0.19 + h5 * 7.0), cos(bmT * 0.17 + h1 * 7.0)) * 0.06;
    let c = position.xyz + material.bmAxis.xyz * (len * t)
      + (material.bmA.xyz * (cos(ang) * ra) + material.bmB.xyz * (sin(ang) * rb)) * rr + wob;
    let d = length(c - bmCamL);
    let pxW = d / bmP11 / 540.0; // world size of 1 px at 1080p (scales with the resolution like the outline)
    let sz0 = mix(0.028, 0.055, h4);
    let sz = clamp(sz0, material.bmTime.z * pxW, material.bmTime.w * pxW);
    let energy = sqrt(min(1.0, (sz0 * sz0) / (sz * sz)));
    // the shaft's own profile: soft sides, brighter toward the window, both ends faded
    let radial = 1.0 - smoothstep(0.55, 1.1, rr);
    let axial = smoothstep(0.02, 0.2, t) * (0.45 + 0.55 * t) * (1.0 - smoothstep(0.86, 0.96, t));
    let glint = 0.6 + 0.4 * pow(0.5 + 0.5 * sin(bmT * (0.4 + h2 * 0.5) + h1 * 40.0), 4.0);
    let nearF = smoothstep(0.8, 2.6, d);
    let bmLit = material.bmTime.y * radial * axial * glint * nearF * energy;
    output.vBm = vec4<f32>(bmLit, fract(h5 * 7.31), 0.0, 0.0);
    position = vec4<f32>(c + (bmRight * uv.x + bmUp * uv.y) * sz, 1.0);
  }
`,
    },
    fragment: {
      material: /* wgsl */ `
  {
    let bmInk = step(0.5, inkMaskAt(input.vPosition));
    let r = length(input.vUV);
    let k = exp(-r * r * 3.0) * (1.0 - smoothstep(0.75, 1.0, r));
    let col = mix(material.bmC1.rgb, material.bmC2.rgb, input.vBm.y);
    // additive through the premultiplied blend: output rgb = colour x k, alpha = 1/256
    albedo = col * (input.vBm.x * k * (1.0 - bmInk) * 256.0);
    alpha = 1.0 / 256.0;
  }
`,
    },
  },
};

export interface BeamMotesOptions {
  /** Beam bottom centres (parent space, the floor end). All beams share one shape. */
  bottoms: [number, number, number][];
  /** The shared bottom -> top vector. */
  axis: [number, number, number];
  /** Radii [along a, along b] at the bottom and at the top (as `buildBeamBuilder`). */
  rBottom: [number, number];
  rTop: [number, number];
  /** Motes per beam. */
  perBeam?: number;
  /** Peak added brightness (linear). */
  peak?: number;
}

const lin = (c: number): [number, number, number] =>
  [(c >> 16) & 255, (c >> 8) & 255, c & 255].map((v) => Math.pow(v / 255, 2.2)) as [number, number, number];

let fire13Promise: Promise<unknown> | null = null;

/** Awaits the dynamic fire13-particles module load triggered by buildBeamMotes. */
export async function awaitFire13Ready(): Promise<void> {
  if (fire13Promise) await fire13Promise;
}
export const BEAM_MOTES = { perBeam: 44, peak: 1.5, floorPx: 1.4, capPx: 6.0 } as const;

export function buildBeamMotes(parent: Container3D, opts: BeamMotesOptions): Mesh3D {
  const b = new MeshBuilder();
  const perBeam = opts.perBeam ?? BEAM_MOTES.perBeam;
  opts.bottoms.forEach((p, k) => {
    for (let i = 0; i < perBeam; i++) {
      const seed = 37.1 + (k * perBeam + i) * 1.913;
      const v = [
        b.vertex(p, [seed, 0, 0], [-1, -1]),
        b.vertex(p, [seed, 0, 0], [1, -1]),
        b.vertex(p, [seed, 0, 0], [1, 1]),
        b.vertex(p, [seed, 0, 0], [-1, 1]),
      ];
      b.quad(v[0], v[1], v[2], v[3]);
    }
  });

  // the shaft basis, exactly as buildBeamBuilder (dungeonFx.ts)
  const [ax, ay, az] = opts.axis;
  const len = Math.hypot(ax, ay, az);
  const d = [ax / len, ay / len, az / len];
  let a = [-d[2], 0, d[0]];
  const al = Math.hypot(a[0], a[1], a[2]);
  a = al > 1e-4 ? [a[0] / al, a[1] / al, a[2] / al] : [1, 0, 0];
  const bb = [d[1] * a[2] - d[2] * a[1], d[2] * a[0] - d[0] * a[2], d[0] * a[1] - d[1] * a[0]];

  // bounds: the motes fill the shafts from the bottoms to the tops (plus the radii and the wobble); two degenerate
  // corners keep the mesh unculled
  const lo = [Infinity, Infinity, Infinity];
  const hi = [-Infinity, -Infinity, -Infinity];
  const pad = Math.max(opts.rBottom[0], opts.rBottom[1]) * 1.3 + 0.2;
  for (const p of opts.bottoms) {
    for (const q of [p, [p[0] + ax, p[1] + ay, p[2] + az]]) {
      for (let j = 0; j < 3; j++) {
        lo[j] = Math.min(lo[j], q[j] - pad);
        hi[j] = Math.max(hi[j], q[j] + pad);
      }
    }
  }
  const vLo = b.vertex(lo as [number, number, number], [0, 0, 0], [0, 0]);
  const vHi = b.vertex(hi as [number, number, number], [0, 0, 0], [0, 0]);
  b.triangle(vLo, vLo, vHi);

  const mat = new FlatMaterial({
    alphaMode: 'blend',
    doubleSided: true,
    fog: false,
    extraBits: [inkMaskBit, beamMotesBit],
    label: 'nave-beam-motes',
  });
  mat.state.depthMask = false;
  const c1 = lin(0xe6fdff);
  const c2 = lin(0xa8ecff);
  mat.data.bmTime = [0, opts.peak ?? BEAM_MOTES.peak, BEAM_MOTES.floorPx, BEAM_MOTES.capPx];
  mat.data.bmAxis = [d[0], d[1], d[2], len];
  mat.data.bmA = [a[0], a[1], a[2], 0];
  mat.data.bmB = [bb[0], bb[1], bb[2], 0];
  mat.data.bmR = [opts.rBottom[0], opts.rBottom[1], opts.rTop[0], opts.rTop[1]];
  mat.data.bmC1 = [c1[0], c1[1], c1[2], 0];
  mat.data.bmC2 = [c2[0], c2[1], c2[2], 0];
  registerInkMaskMaterial(mat);

  // float normals: the seeds ride in normal.x and Geometry3D quantizes normals to [-1, 1] by default
  const mesh = new Mesh3D({
    geometry: b.toGeometry({ colors: false, quantizeNormals: false }),
    material: mat,
    castShadow: false,
    label: 'nave-beam-motes',
    parent,
  });
  const t = mat.data.bmTime as Float32Array;
  registerLookTicker((time) => {
    t[0] = time;
    mat.update();
  });
  // fire-13 (wave 13, default ON, `?fire13=0` off): the GPU dungeon particles start here, by a dynamic import (no static import
  // may close a cycle with the GPU sim scheduler)
  if (FIRE13.on && !fire13Promise) {
    fire13Promise = import('../particles/fireParticles').then((m) => m.startFire13(opts));
  }
  return mesh;
}
