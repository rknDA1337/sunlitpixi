import { FlatMaterial, Mesh3D, type Container3D, type ShaderBit } from '@pixi/3d';
import { MeshBuilder } from '../../geometry/kit/index.ts';
import { registerLookTicker } from '../../look/lookClock';
import { inkMaskBit, registerInkMaskMaterial } from '../../look/inkMask';

/**
 * Dungeon air (owner: architecture, wave 4 M1): the sanctum shaft motes and the curling ghost strokes over the nave
 * floor (they replace the wave-3 wisp particles, which read as blobs). ONE mesh, ONE material, ONE transparent draw.
 *
 * Everything is computed in the vertex stage from the look clock, so frozen captures reproduce (the old particle
 * emitters were random). The geometry only carries parameters:
 * - normal = (seed, kind, 0): kind 0 = mote (one quad), kind 1 = stroke (a ribbon of STROKE_SEGS quads);
 * - uv     = mote: the quad corner (-1..1, -1..1); stroke: (side -1 | 1, q = 0 tail .. 1 head of the visible part);
 * - position = the mote's shaft (unused) or the stroke's origin on the floor (dungeon-root space).
 *
 * Motes: soft warm dust drifting slowly inside the oculus shaft; brightness follows the shaft's own profile (core
 * bright, sides gone, top faded from far like `dBeamD`), a slow glint as a mote catches the light, a 1.1 px size floor
 * at lower strength (so a few specks read from the nave), a near-camera fade. Additive (premultiplied output with a
 * 1/256 alpha), peak far under the bloom threshold. Never reacts to the chest finale (TEAM section 8).
 * Strokes: a camera-facing tapered ribbon along a path that rises and ends in a tightening curl (the direction angle
 * grows faster and faster: a spiral). The head writes the stroke, it holds, then the tail erases it; dormant after.
 * Colour picture: pale cyan light. Ink picture (`inkMaskAt`): both leave it (the dungeon ink is light on navy).
 */

const STROKE_SEGS = 56;
const STEPS = 40; // path integration steps per vertex (a few hundred vertices: negligible)

const dungeonAirBit: ShaderBit = {
  name: 'dungeonAir',
  bindings: {
    material: {
      daTime: 'vec4<f32>', // (look time, 0, 0, 0)
      daShaftA: 'vec4<f32>', // shaft bottom centre (root space), bottom radius
      daShaftB: 'vec4<f32>', // shaft top centre, top radius
      daMote: 'vec4<f32>', // (axial sink per s, axial max, peak, size floor px)
      daMoteC: 'vec4<f32>', // mote colour (linear)
      daStroke: 'vec4<f32>', // stroke colour (linear), w = colour alpha
    },
  },
  interStage: { vDa: 'vec4<f32>' },
  gpu: {
    header: /* wgsl */ `
fn daHash(n: f32) -> f32 {
  return fract(sin(n * 127.1 + 311.7) * 43758.5453);
}

// direction angle of a stroke path at s (0 root .. 1 curl tip): rises with a soft sway, then curls ever tighter
fn daAngle(s: f32, sway: f32, ph: f32, lean: f32, turns: f32, dir: f32) -> f32 {
  let x = clamp((s - 0.38) / 0.62, 0.0, 1.0);
  return 1.5707963 + lean + (sway * sin(s * 5.5 + ph) + sway * 0.45 * sin(s * 11.0 + ph * 1.7)) * (1.0 - x)
    + dir * turns * 6.2831853 * pow(x, 2.3);
}
`,
    vertex: {
      beforeTransform: /* wgsl */ `
  {
    let daT = material.daTime.x;
    let daSeed = normal.x;
    let daCamL = camera.uCameraPosition.xyz - modelMatrix[3].xyz; // the dungeon root is a pure translation
    let daView = camera.uViewMatrix;
    let daRight = normalize(vec3<f32>(daView[0][0], daView[1][0], daView[2][0]));
    let daUp = normalize(vec3<f32>(daView[0][1], daView[1][1], daView[2][1]));
    let daP11 = camera.uProjectionMatrix[1][1];
    let h1 = daHash(daSeed);
    let h2 = daHash(daSeed + 1.71);
    let h3 = daHash(daSeed + 3.13);
    let h4 = daHash(daSeed + 5.37);
    let h5 = daHash(daSeed + 7.93);
    var daPos = position.xyz;
    var daB = 0.0;
    if (normal.y < 0.5) {
      // ---- mote ----
      let ax = fract(h1 - daT * material.daMote.x) * material.daMote.y;
      let ang = h2 * 6.2831853 + 0.4 * sin(daT * 0.09 + h3 * 6.2831853);
      let rr = sqrt(h3) * 0.92;
      let axT = ax; // 0 at the dais, 1 at the oculus
      let rad = mix(material.daShaftA.w, material.daShaftB.w, axT) * rr;
      let wob = vec3<f32>(sin(daT * 0.21 + h4 * 9.0), 0.35 * sin(daT * 0.17 + h5 * 7.0), cos(daT * 0.19 + h1 * 7.0)) * 0.1;
      let c = mix(material.daShaftA.xyz, material.daShaftB.xyz, axT) + vec3<f32>(cos(ang), 0.0, sin(ang)) * rad + wob;
      let d = length(c - daCamL);
      let pxW = d / daP11 / 540.0; // world size of 1 px at 1080p (scales with the resolution like the outline)
      let sz0 = mix(0.024, 0.042, h4);
      let sz = clamp(sz0, material.daMote.w * pxW, 7.0 * pxW);
      let energy = sqrt(min(1.0, (sz0 * sz0) / (sz * sz)));
      let radial = 1.0 - smoothstep(0.6, 1.0, rr);
      let axial = smoothstep(0.0, 0.06, ax / material.daMote.y) * (1.0 - smoothstep(0.8, 1.0, ax / material.daMote.y));
      let far = clamp((d - 14.0) / 12.0, 0.0, 1.0);
      let topF = 1.0 - far * smoothstep(0.15, 0.5, axT);
      let glint = 0.55 + 0.45 * pow(0.5 + 0.5 * sin(daT * (0.45 + h2 * 0.6) + h1 * 40.0), 4.0);
      let nearF = smoothstep(0.7, 2.2, d);
      daB = material.daMote.z * radial * axial * topF * glint * nearF * energy;
      daPos = c + (daRight * uv.x + daUp * uv.y) * sz;
    } else {
      // ---- stroke ----
      let period = mix(9.0, 13.0, h1);
      let life = fract(daT / period + h2) * 1.45; // > 1: dormant
      let head = smoothstep(0.0, 0.42, life);
      let tail = smoothstep(0.52, 1.0, life);
      let s = mix(tail, head, uv.y);
      let len = mix(2.1, 2.9, h3);
      let sway = mix(0.3, 0.6, h4);
      let ph = h5 * 6.2831853;
      let lean = (h4 - 0.5) * 0.5;
      let turns = mix(1.05, 1.4, h3);
      let dir = select(-1.0, 1.0, h5 > 0.5);
      var p = vec2<f32>(0.0);
      let ds = s / f32(${STEPS});
      for (var i = 0; i < ${STEPS}; i++) {
        let a = daAngle((f32(i) + 0.5) * ds, sway, ph, lean, turns, dir);
        p += vec2<f32>(cos(a), sin(a)) * ds * len;
      }
      let aT = daAngle(s, sway, ph, lean, turns, dir);
      // the stroke's plane faces the camera (so the curl always reads), turned by a seeded offset
      let rf = normalize(vec3<f32>(daRight.x, 0.0, daRight.z) + vec3<f32>(0.0001, 0.0, 0.0));
      let fw = vec3<f32>(-rf.z, 0.0, rf.x);
      let off = (h1 - 0.5) * 0.9;
      let hx = normalize(rf * cos(off) + fw * sin(off));
      let base = position.xyz + vec3<f32>(0.0, life * 0.45, 0.0) + hx * (h2 - 0.5) * 0.3 * life;
      let wp = base + hx * p.x + vec3<f32>(0.0, p.y, 0.0);
      let tw = hx * cos(aT) + vec3<f32>(0.0, sin(aT), 0.0);
      let toCam = daCamL - wp;
      let d = length(toCam);
      let side = normalize(cross(tw, toCam / max(d, 0.001)) + vec3<f32>(0.0, 0.00001, 0.0));
      let pxW = d / daP11 / 540.0;
      let q = uv.y;
      let taper = smoothstep(0.0, 0.3, q) * (1.0 - smoothstep(0.75, 1.0, q)) * mix(1.0, 0.5, s);
      let wNom = 0.024 * taper;
      let w = clamp(wNom, 0.45 * pxW * taper, 2.1 * pxW);
      let fade = smoothstep(0.0, 0.12, life) * (1.0 - smoothstep(0.9, 1.0, life));
      let nearF = smoothstep(0.8, 2.5, d) * (1.0 - smoothstep(30.0, 42.0, d));
      daB = fade * nearF;
      daPos = wp + side * uv.x * w;
    }
    output.vDa = vec4<f32>(normal.y, daB, 0.0, 0.0);
    position = vec4<f32>(daPos, 1.0);
  }
`,
    },
    fragment: {
      material: /* wgsl */ `
  {
    let daInk = step(0.5, inkMaskAt(input.vPosition));
    if (input.vDa.x < 0.5) {
      let r = length(input.vUV);
      let k = exp(-r * r * 3.0) * (1.0 - smoothstep(0.75, 1.0, r));
      // additive through the premultiplied blend: output rgb = colour x k, alpha = 1/256
      albedo = material.daMoteC.rgb * (input.vDa.y * k * (1.0 - daInk) * 256.0);
      alpha = 1.0 / 256.0;
    } else {
      let e = abs(input.vUV.x);
      let cov = 1.0 - smoothstep(0.3, 1.0, e);
      let b = clamp(input.vDa.y, 0.0, 1.0) * cov;
      // pale light, partly additive (rgb above alpha). The dungeon ink picture is light ink on navy paper and the
      // filter has no 'spotted light' rule, so a stroke cannot draw itself there: it leaves the ink picture
      alpha = material.daStroke.w * b * (1.0 - daInk);
      albedo = material.daStroke.rgb / max(material.daStroke.w, 0.001);
    }
  }
`,
    },
  },
};

export interface DungeonAirOptions {
  /** Oculus shaft in root space: bottom centre, top centre and radii. */
  shaft: { bottom: [number, number, number]; top: [number, number, number]; rBottom: number; rTop: number };
  /** Stroke origins on the floor (root space). */
  strokes: [number, number, number][];
  moteCount?: number;
}

const lin = (c: number): [number, number, number] =>
  [(c >> 16) & 255, (c >> 8) & 255, c & 255].map((v) => Math.pow(v / 255, 2.2)) as [number, number, number];

export function buildDungeonAir(root: Container3D, opts: DungeonAirOptions): Mesh3D {
  const b = new MeshBuilder();
  const { shaft } = opts;
  const mid: [number, number, number] = [
    (shaft.bottom[0] + shaft.top[0]) / 2,
    (shaft.bottom[1] + shaft.top[1]) / 2,
    (shaft.bottom[2] + shaft.top[2]) / 2,
  ];
  const moteCount = opts.moteCount ?? 64;
  for (let i = 0; i < moteCount; i++) {
    const seed = 0.5 + i * 1.37;
    const v = [
      b.vertex(mid, [seed, 0, 0], [-1, -1]),
      b.vertex(mid, [seed, 0, 0], [1, -1]),
      b.vertex(mid, [seed, 0, 0], [1, 1]),
      b.vertex(mid, [seed, 0, 0], [-1, 1]),
    ];
    b.quad(v[0], v[1], v[2], v[3]);
  }
  opts.strokes.forEach((o, j) => {
    const seed = 101.3 + j * 2.91;
    let prevL = -1;
    let prevR = -1;
    for (let k = 0; k <= STROKE_SEGS; k++) {
      const q = k / STROKE_SEGS;
      const l = b.vertex(o, [seed, 1, 0], [-1, q]);
      const r = b.vertex(o, [seed, 1, 0], [1, q]);
      if (k > 0) b.quad(prevL, prevR, r, l);
      prevL = l;
      prevR = r;
    }
  });
  // bounds: the strokes rise ~3 m and the shaft reaches the oculus; two degenerate corners keep the mesh unculled
  const lo = b.vertex([8, -4.6, shaft.top[2] - 2], [0, 0, 0], [0, 0]);
  const hi = b.vertex([24, shaft.top[1] + 0.5, -8], [0, 0, 0], [0, 0]);
  b.triangle(lo, lo, hi);

  const mat = new FlatMaterial({
    alphaMode: 'blend',
    doubleSided: true,
    fog: false,
    extraBits: [inkMaskBit, dungeonAirBit],
    label: 'dungeon-air',
  });
  mat.state.depthMask = false;
  const mc = lin(0xfff0d0);
  const sc = lin(0xc8f4ff);
  mat.data.daTime = [0, 0, 0, 0];
  mat.data.daShaftA = [...shaft.bottom, shaft.rBottom];
  mat.data.daShaftB = [...shaft.top, shaft.rTop];
  // sink 0.045 m/s over the lower 60 % of the shaft; peak 0.8 added (with the shaft and the gold chest < 2.0, the
  // bloom threshold); 1.1 px floor
  const shaftLen = Math.hypot(shaft.top[0] - shaft.bottom[0], shaft.top[1] - shaft.bottom[1], shaft.top[2] - shaft.bottom[2]);
  mat.data.daMote = [0.045 / shaftLen, 0.6, 0.8, 1.1];
  mat.data.daMoteC = [mc[0], mc[1], mc[2], 0];
  mat.data.daStroke = [sc[0] * 0.55, sc[1] * 0.55, sc[2] * 0.55, 0.42];
  registerInkMaskMaterial(mat);

  // float normals: the seeds ride in normal.x and Geometry3D quantizes normals to [-1, 1] by default
  const mesh = new Mesh3D({ geometry: b.toGeometry({ colors: false, quantizeNormals: false }), material: mat, castShadow: false, label: 'dungeon-air', parent: root });
  const t = mat.data.daTime as Float32Array;
  registerLookTicker((time) => {
    t[0] = time;
    mat.update();
  });
  return mesh;
}
