import { Container3D, Mesh3D, type ShaderBit } from '@pixi/3d';
import type { ToonMaterial } from '@pixi/3d/extras';
import { MeshBuilder, hexToLinear, icosphere, makeRng, mixRGBA, type RGBA } from '../../../geometry/kit/index.ts';
import { inkMaskBit, registerInkMaskMaterial } from '../../../look/inkMask';
import { makeToon } from '../../../look/materials';
import { PALETTE } from '../../../look/palette';
import { SLICE } from '../../../look/pbr/sliceFlag';

/**
 * The foam heap at the foot of the fall (owner: stream, wave 5 M2 round 3). A pile of 60-80 round bubbles of very
 * different sizes (big ones at the base, small ones on top and at the rim), dropped into a heap on the cloud sea at the
 * impact line. Bubbles read as foam in a toon world, where flat torn cut-outs read as a melting mask and equal puffs read
 * as eggs. One merged opaque toon mesh (`meadow-stream-foam`); the vertex stage makes the heap boil (every vertex breathes
 * along its normal with a phase from its position), so it moves on the look clock without a per-bubble system. In the
 * ink pictures a pen line runs along each bubble's silhouette (view-angle edge), so the heap keeps its lumps.
 */

export interface FoamOptions {
  /** Impact point (world): where the sheet meets the sea. */
  hit: { x: number; z: number };
  /** Unit outward direction (xz) of the jet. */
  dir: [number, number];
  /** Sea surface height at (x, z). */
  seaTop: (x: number, z: number) => number;
  /** Half width of the sheet at the foot, m. */
  halfWidth: number;
}

const WHITE = hexToLinear(SLICE.on && SLICE.season === 'autumn' ? 0xfff5e6 : 0xf6fffb);
// water-9 (slice only): white spray with blue-grey shade at the fall foot (the mint / cyan heap read as green ice)
const MINT = hexToLinear(SLICE.on ? (SLICE.season === 'autumn' ? 0xece9e2 : 0xe6f0f2) : 0xcdf3ee);
const CYAN = hexToLinear(SLICE.on ? (SLICE.season === 'autumn' ? 0xb4bcbc : 0xa9c4cc) : 0x7fd6d6);

interface Bubble {
  a: number;
  b: number;
  y: number;
  r: number;
}

export const streamFoamHeapBit: ShaderBit = {
  name: 'streamFoamHeap',
  bindings: { material: { stTime: 'vec4<f32>', stInk: 'vec4<f32>' } },
  gpu: {
    vertex: {
      beforeTransform: /* wgsl */ `{
        let fhT = material.stTime.x;
        let fhPh = dot(position.xyz, vec3<f32>(2.9, 3.7, 2.3));
        let fhK = 0.05 * sin(fhT * 2.3 + fhPh) + 0.03 * sin(fhT * 3.9 + fhPh * 1.7);
        position = vec4<f32>(position.xyz + normal * fhK, position.w);
      }`,
    },
    fragment: {
      material: /* wgsl */ `
  var fhInk: f32 = 0.0;
  var fhGl: f32 = 0.0;
  var fhCore: f32 = 0.0;
  var fhOn: f32 = 0.0;
  var fhSpark: f32 = 0.0;
  {
    // bubbles get a cyan tint toward their bottom and their shaded side (the vertex colour already carries the height tint)
    let fhV = normalize(camera.uCameraPosition.xyz - input.vPosition);
    let fhN = normalize(input.vNormal);
    let fhEdge = 1.0 - abs(dot(fhN, fhV));
    // fwidth before any branch
    let fhW = max(fwidth(fhEdge), 0.00001);
    // glossy bubbles (round 4): a hard-edged highlight on the upper left of each bubble as the eye sees it (a fixed
    // direction relative to the view, so it reads from every side, also against the sun), and a mint cap around it so the
    // highlight stays readable on white
    // per bubble (vertex colour alpha = a hash): about 45 % of the bubbles carry a dot, each with its own size and place,
    // and about one in five of those sparks (a core above white for the bloom); the rest stay plain white
    let fhH = input.vColor.a;
    fhOn = step(fhH, 0.45);
    fhSpark = step(fract(fhH * 17.3), 0.22);
    let fhA = fract(fhH * 13.7);
    let fhB = fract(fhH * 29.3);
    let fhR = normalize(cross(vec3<f32>(0.0, 1.0, 0.0), fhV) + vec3<f32>(0.0001, 0.0, 0.0001));
    let fhNH = dot(fhN, normalize(fhV - fhR * (0.1 + 0.4 * fhA) + vec3<f32>(0.0, 0.24 + 0.34 * fhB, 0.0)));
    let fhGw = max(fwidth(fhNH), 0.00001);
    if (material.inkMask.x > 0.0 || material.inkMask.y < 1.19) {
      albedo = mix(albedo, material.stInk.rgb, inkMaskAt(input.vPosition) * material.stInk.w);
      fhInk = (1.0 - smoothstep(0.0, 1.0, (0.86 - fhEdge) / (fhW * 2.6))) * inkMaskAt(input.vPosition);
    } else {
      let fhCap = smoothstep(0.7, 0.93, fhNH);
      albedo = mix(albedo, vec3<f32>(0.62, 0.88, 0.86), fhCap * 0.4 * fhOn);
      fhGl = 1.0 - smoothstep(0.0, 1.0, ((0.95 + 0.026 * fhA) - fhNH) / (fhGw * 1.6));
      fhCore = 1.0 - smoothstep(0.0, 1.0, (0.985 - fhNH) / (fhGw * 1.6));
    }
  }
`,
      end: /* wgsl */ `
  finalColor = mix(finalColor, vec3<f32>(0.0), fhInk);
  finalColor = mix(finalColor, mix(vec3<f32>(0.9, 0.96, 0.94), vec3<f32>(0.97, 1.0, 0.99), fhSpark), fhGl * 0.95 * fhOn);
  finalColor = mix(finalColor, vec3<f32>(1.3, 1.36, 1.32), fhCore * 0.8 * fhOn * fhSpark);
`,
    },
  },
};

export interface FoamHandles {
  mesh: Mesh3D;
  material: ToonMaterial;
}

export function buildFoam(parent: Container3D, o: FoamOptions): FoamHandles {
  const [dx, dz] = o.dir;
  const sx = -dz;
  const sz = dx;
  const rng = makeRng(40117);
  const bubbles: Bubble[] = [];
  const W = o.halfWidth;
  const DEPTH = 3.1;
  const HMAX = 1.7;

  // sizes: a few big, many medium, many small; placed big first so the small ones sit on and between them
  const sizes: number[] = [];
  for (let i = 0; i < 5; i++) sizes.push(rng.range(0.45, 0.65));
  for (let i = 0; i < 26; i++) sizes.push(rng.range(0.22, 0.4));
  for (let i = 0; i < 78; i++) sizes.push(rng.range(0.08, 0.2));
  for (const r of sizes) {
    for (let tries = 0; tries < 24; tries++) {
      // across: denser in the middle; outward: denser at the sheet
      const bn = (rng.range(-1, 1) + rng.range(-1, 1)) * 0.5;
      const an = rng.range(0, 1) ** 1.6;
      const b = bn * (W + 0.25);
      const a = -0.35 + an * DEPTH;
      // the heap is lower toward its outer edge and toward the ends of the sheet
      const profile = (1 - an) ** 0.9 * (1 - Math.abs(bn) ** 2.2);
      const sea = o.seaTop(o.hit.x + dx * a + sx * b, o.hit.z + dz * a + sz * b);
      // rest on the highest bubble under (a, b), partly sunk into it
      let y = sea - 0.2 + r * 0.55;
      for (const q of bubbles) {
        const d2 = (q.a - a) ** 2 + (q.b - b) ** 2;
        const rr = (q.r + r * 0.55) ** 2;
        if (d2 < rr) y = Math.max(y, q.y + Math.sqrt(rr - d2) * 0.82);
      }
      if (y - sea > HMAX * (0.25 + 0.75 * profile) + 0.2) continue;
      bubbles.push({ a, b, y, r });
      break;
    }
  }

  const mb = new MeshBuilder();
  // a separate stream: the highlight hash must not shift the jitter of the main stream
  const hrng = makeRng(8123);
  const big = icosphere(1, 2);
  const small = icosphere(1, 1);
  for (const q of bubbles) {
    const x = o.hit.x + dx * q.a + sx * q.b;
    const z = o.hit.z + dz * q.a + sz * q.b;
    // tint by height above the sea: white on top, mint in the middle, cyan at the base, with a little jitter
    const sea = o.seaTop(x, z);
    const h = Math.min(1, Math.max(0, (q.y + q.r * 0.4 - sea) / (HMAX + 0.4)));
    let col: RGBA = mixRGBA(CYAN, MINT, Math.min(1, h * 2.2));
    col = mixRGBA(col, WHITE, Math.min(1, Math.max(0, h * 1.6 - 0.35)) + rng.range(-0.08, 0.08));
    col = [col[0], col[1], col[2], hrng.range(0, 1)] as RGBA;
    mb.append(q.r > 0.34 ? big : small, { position: [x, q.y, z], scale: [q.r, q.r * rng.range(0.8, 1.0), q.r], rotation: [0, rng.range(0, 6.28), 0] }, { color: col });
  }

  const material = makeToon('cloud', {
    vertexColors: true,
    emissive: { color: 0xe4f6f6, strength: 0.46 },
    extraBits: [streamFoamHeapBit, inkMaskBit],
    label: 'meadow-stream-foam',
  });
  const paper = hexToLinear(PALETTE.paperMeadow);
  material.data.stTime = new Float32Array([0, 0, 0, 0]);
  material.data.stInk = new Float32Array([paper[0], paper[1], paper[2], 0.85]);
  registerInkMaskMaterial(material);
  const mesh = new Mesh3D({ geometry: mb.toGeometry(), material, castShadow: false, receiveShadow: false, label: 'meadow-stream-foam', parent });
  return { mesh, material };
}
