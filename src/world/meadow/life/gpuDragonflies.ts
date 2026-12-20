import { Mesh3D, type Container3D, type ShaderBit } from '@pixi/3d';
import { Texture, Ticker } from 'pixi.js';
import { MeshBuilder, hexToLinear, type RGBA } from '../../../geometry/kit/index.ts';
import { inkMaskBit, registerInkMaskMaterial } from '../../../look/inkMask';
import { makeToon } from '../../../look/materials';
import { SUN_DIR } from '../../../look/palette';
import { WIND } from '../wind';
import { LIFE_BOUNDS } from './insectGeometry';
import { LIFE_BUTTERFLIES, LIFE_DRAGONFLIES } from './lifeHabitats';
import type { LifeSimPass } from './lifeSimPass';
import { LIFE_DISP } from './lifeSimWgsl';

/**
 * sim2-b step 2 (`?sim2b=1`, loaded by a dynamic import from index.ts): the render half of the GPU dragonflies
 * (species 1, ids LIFE_BUTTERFLIES ..; the sim is lfDragonfly in lifeSimWgsl.ts). One merged mesh on the same display
 * textures as the butterflies: a jewel body (big eyes, a stout thorax, a long ringed abdomen) and two pairs of glassy
 * wings with a dark stigma near the tip. Rest shape: body along +Z (head forward), span along +-X, up +Y, about 0.21 m
 * long before the size factor. uv.x = agent id + part (0.05 body, 0.2 / 0.4 right / left forewing, 0.6 / 0.8 right /
 * left hindwing); uv.y = -1 body, 0 .. 1 from the wing's centre line to its outline (the ink edge). The vertex stage
 * beats the pairs out of phase (the hindwings lead), holds them flat on a perch (aux.x 1 .. 2), banks the body into a
 * turn (aux.x below 1), pitches it with the climb and turns it to the heading. When the mesh shows, the 5 CPU stream
 * dragonflies hide (`__dragonflies.root`; they come back if the pass fails). No backtick in WGSL.
 */

const f4 = (v: number): string => v.toFixed(4);
const L = (hex: number): RGBA => hexToLinear(hex);
const mixC = (a: RGBA, b: RGBA, t: number): RGBA => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t, 1];

/** Emperor azure, scarlet darter, emerald, golden-ringed, violet dropwing. */
const DF_STYLES = [
  { thorax: L(0x3fa34a), abd: L(0x2a8cff), ring: L(0x10203a), eye: L(0x2fb4ff), tint: L(0xd8eef8) },
  { thorax: L(0xc8341c), abd: L(0xff3a1e), ring: L(0x7a1408), eye: L(0xb02810), tint: L(0xffb04a) },
  { thorax: L(0x1f9a5a), abd: L(0x22c06a), ring: L(0x0c3a24), eye: L(0x46e08a), tint: L(0xd8f2e4) },
  { thorax: L(0x2a2016), abd: L(0x231a12), ring: L(0xffd21c), eye: L(0x3fd06a), tint: L(0xfff0b0) },
  { thorax: L(0x7a3a8c), abd: L(0xd45ab4), ring: L(0x3a1440), eye: L(0xc04a9a), tint: L(0xf0c0e8) },
] as const;
const GLASS = L(0xe6f2f7);
const VEIN = L(0x9fb4bd);
const STIGMA = L(0x2a1d14);

/** A closed tube round the Z axis through (cx, cy): profile (z, r) from front to back, 6 sides, body uv.y = -1. */
function lathe(b: MeshBuilder, cx: number, cy: number, prof: [number, number][], col: (k: number) => RGBA, u: number): void {
  const sides = 6;
  const start = b.vertexCount;
  for (let k = 0; k < prof.length; k++) {
    const [z, r] = prof[k];
    const p0 = prof[Math.max(0, k - 1)];
    const p1 = prof[Math.min(prof.length - 1, k + 1)];
    // outward normal in the (radial, z) plane: perpendicular to the profile tangent (dr, dz)
    let nr = -(p1[0] - p0[0]);
    let nz = p1[1] - p0[1];
    const nl = Math.hypot(nr, nz) || 1;
    nr /= nl;
    nz /= nl;
    for (let s = 0; s < sides; s++) {
      const a = (s / sides) * Math.PI * 2;
      const ca = Math.cos(a);
      const sa = Math.sin(a);
      b.addVertex(cx + ca * r, cy + sa * r, z, ca * nr, sa * nr, nz, u, -1, col(k));
    }
  }
  for (let k = 0; k < prof.length - 1; k++) {
    for (let s = 0; s < sides; s++) {
      const a0 = start + k * sides + s;
      const a1 = start + k * sides + ((s + 1) % sides);
      b.quad(a0, a0 + sides, a1 + sides, a1);
    }
  }
}

/** One wing (strip of leading / centre / trailing rows along the span), y up, on side +1 (right) or -1 (left). */
function wing(b: MeshBuilder, side: 1 | -1, hind: boolean, tint: RGBA, u: number): void {
  const ts = [0, 0.12, 0.25, 0.38, 0.5, 0.62, 0.74, 0.84, 0.93, 1];
  const rootZ = hind ? 0.058 : 0.074;
  const span = hind ? 0.103 : 0.109;
  const chord0 = hind ? 0.027 : 0.02;
  const start = b.vertexCount;
  for (const t of ts) {
    const x = (0.007 + t * span) * side;
    const y = 0.011 + 0.004 * t;
    const zl = hind ? rootZ - 0.004 * t - 0.01 * t * t * t : rootZ + 0.005 * Math.sin(Math.PI * t * 0.9) - 0.012 * t * t * t;
    const chord = chord0 * Math.pow(Math.sin(Math.PI * (0.1 + 0.9 * t)), hind ? 0.5 : 0.6);
    const zt = zl - chord;
    const glass = mixC(tint, GLASS, Math.min(1, Math.max(0, (t - 0.08) / 0.32)));
    const stig = t > 0.8 && t < 0.97 ? 1 : 0;
    const lead = stig ? STIGMA : mixC(VEIN, glass, 0.35);
    const mid = stig ? mixC(glass, STIGMA, 0.35) : glass;
    const cu = Math.min(1, Math.max(0, (t - 0.72) / 0.28));
    b.addVertex(x, y, zl, 0, 1, 0, u, 1, lead);
    b.addVertex(x, y, (zl + zt) * 0.5, 0, 1, 0, u, cu * cu, mid);
    b.addVertex(x, y, zt, 0, 1, 0, u, 1, glass);
  }
  for (let i = 0; i < ts.length - 1; i++) {
    const l0 = start + i * 3;
    const l1 = l0 + 3;
    // front faces look up (+Y): counter-clockwise seen from above
    if (side > 0) {
      b.quad(l0, l1, l1 + 1, l0 + 1);
      b.quad(l0 + 1, l1 + 1, l1 + 2, l0 + 2);
    } else {
      b.quad(l0 + 1, l1 + 1, l1, l0);
      b.quad(l0 + 2, l1 + 2, l1 + 1, l0 + 1);
    }
  }
}

function buildDragonflySwarm(): MeshBuilder {
  const b = new MeshBuilder();
  // a bold storybook body (thicker than life, so it reads at 4 .. 10 m)
  const body: [number, number][] = [
    [0.1, 0], [0.097, 0.0075], [0.09, 0.0105], [0.084, 0.008], [0.076, 0.0145], [0.064, 0.016], [0.05, 0.0138],
    [0.042, 0.0078], [0.028, 0.007], [0.014, 0.0066], [0, 0.0063], [-0.014, 0.006], [-0.028, 0.0058], [-0.042, 0.0056],
    [-0.056, 0.0054], [-0.07, 0.0053], [-0.084, 0.0052], [-0.096, 0.0054], [-0.105, 0.0038], [-0.11, 0],
  ];
  const eye: [number, number][] = [[0.1015, 0], [0.0985, 0.0072], [0.092, 0.0102], [0.0855, 0.0072], [0.0825, 0]];
  for (let n = 0; n < LIFE_DRAGONFLIES; n++) {
    const id = LIFE_BUTTERFLIES + n;
    const st = DF_STYLES[n % DF_STYLES.length];
    lathe(b, 0, 0, body, (k) => (k < 4 ? st.thorax : k < 7 ? st.thorax : k % 2 === 0 ? st.ring : st.abd), id + 0.05);
    lathe(b, 0.009, 0.0035, eye, () => st.eye, id + 0.05);
    lathe(b, -0.009, 0.0035, eye, () => st.eye, id + 0.05);
    wing(b, 1, false, st.tint, id + 0.2);
    wing(b, -1, false, st.tint, id + 0.4);
    wing(b, 1, true, st.tint, id + 0.6);
    wing(b, -1, true, st.tint, id + 0.8);
  }
  // bounds padding (degenerate), as the butterflies: the vertex stage places everything
  const p0 = b.addVertex(LIFE_BOUNDS.min[0], LIFE_BOUNDS.min[1], LIFE_BOUNDS.min[2], 0, 1, 0, LIFE_BUTTERFLIES + 0.05, -1, [1, 1, 1, 1]);
  const p1 = b.addVertex(LIFE_BOUNDS.max[0], LIFE_BOUNDS.max[1], LIFE_BOUNDS.max[2], 0, 1, 0, LIFE_BUTTERFLIES + 0.05, -1, [1, 1, 1, 1]);
  b.triangle(p0, p0, p1);
  return b;
}

const dragonflyBit: ShaderBit = {
  name: 'sim2bDragonfly',
  textures: ['lfPos', 'lfVel', 'lfAux'],
  interStage: { vDfMeta: 'vec4<f32>' },
  bindings: {
    material: {
      dfTime: 'vec4<f32>',
      dfOrigin: 'vec4<f32>',
    },
  },
  gpu: {
    header: /* wgsl */ `
fn dfgTexel(id: f32) -> vec2<f32> {
  let iu = u32(max(id, 0.0));
  return vec2<f32>((f32(iu % ${LIFE_DISP.w}u) + 0.5) / ${LIFE_DISP.w}.0, (f32(iu / ${LIFE_DISP.w}u) + 0.5) / ${LIFE_DISP.h}.0);
}
fn dfgRotZ(v: vec3<f32>, a: f32) -> vec3<f32> {
  let c = cos(a);
  let s = sin(a);
  return vec3<f32>(v.x * c - v.y * s, v.x * s + v.y * c, v.z);
}
fn dfgRotP(v: vec3<f32>, a: f32) -> vec3<f32> {
  let c = cos(a);
  let s = sin(a);
  return vec3<f32>(v.x, v.y * c + v.z * s, v.z * c - v.y * s);
}
fn dfgRotY(v: vec3<f32>, a: f32) -> vec3<f32> {
  let c = cos(a);
  let s = sin(a);
  return vec3<f32>(v.x * c + v.z * s, v.y, v.z * c - v.x * s);
}
`,
    vertex: {
      beforeTransform: /* wgsl */ `
      var dfgMeta = vec4<f32>(0.0);
      {
        let dfId = floor(uv.x);
        let dfPart = fract(uv.x);
        let dfIsBody = select(0.0, 1.0, uv.y < -0.5);
        let dfHind = step(0.5, dfPart);
        let dfLeft = select(step(0.3, dfPart), step(0.7, dfPart), dfHind > 0.5);
        let dfSide = 1.0 - 2.0 * dfLeft;
        let dfT = dfgTexel(dfId);
        let d0 = sampleLfPosDirect(dfT);
        let d1 = sampleLfVelDirect(dfT);
        let d2 = sampleLfAuxDirect(dfT);
        // species 1 only (lfVel.w = 8 + style + 0.5); anything else collapses
        let dfAlive = step(8.0, d1.w) * step(d1.w, 15.9);
        let dfP0 = material.dfOrigin.xyz + d0.xyz + d1.xyz * material.dfTime.y;
        let dfCamRel = dfP0 - camera.uCameraPosition.xyz;
        let dfDist = length(dfCamRel);
        // the butterflies' two lens guards: the near-field cut follows the focus (dfTime.w; 1.05 m without a lens),
        // and while the hero weight is up (dfOrigin.w) the ones inside the inner hero cone fade out
        let dfCut = max(1.05, material.dfTime.w);
        let dfNear = smoothstep(max(0.75, dfCut * 0.65), dfCut, dfDist);
        let dfHw = clamp(material.dfOrigin.w, 0.0, 1.0);
        var dfHeroKeep = 1.0;
        if (dfHw > 0.0 && dfDist > 0.5 && dfDist < 22.0) {
          let dfVm = camera.uViewMatrix;
          let dfFwd = -vec3<f32>(dfVm[0].z, dfVm[1].z, dfVm[2].z);
          let dfSf = dot(dfCamRel, dfFwd);
          if (dfSf > 0.5) {
            dfHeroKeep = mix(1.0, smoothstep(0.12, 0.17, length(dfCamRel - dfFwd * dfSf) / dfSf), dfHw);
          }
        }
        let dfPerch = clamp(d2.x - 1.0, 0.0, 1.0);
        let dfRoll = select(d2.x, 0.0, d2.x > 0.95);
        // the hindwings lead the forewings by about a third of a beat
        let dfBeat = sin(d0.w * 6.2831853 + dfHind * 1.9);
        // perched: the wings held out and drooped (a flat pair read as a hairline at eye level)
        let dfLift = mix(0.62 * dfBeat + 0.12, -0.24, dfPerch);
        let dfAng = dfSide * (1.0 - dfIsBody) * dfLift + dfRoll;
        let dfHs = length(d1.xz);
        let dfPitch = clamp(d1.y / max(dfHs, 0.6), -1.0, 1.0) * 0.35 * (1.0 - dfPerch);
        // wide shots: up to 1.45x from 5 m to 14 m, so the silhouette still reads
        let dfFar = mix(1.0, 1.45, smoothstep(5.0, 14.0, dfDist));
        let dfS = d2.z * dfFar * dfAlive * dfNear * dfHeroKeep * max(1.0, material.dfTime.z);
        // perched: the thorax (rest z 0.064) sits on the spike tip, a little above it
        let dfRest = position.xyz - vec3<f32>(0.0, -0.012, 0.064) * dfPerch;
        position = vec4<f32>(dfP0 + dfgRotY(dfgRotP(dfgRotZ(dfRest * dfS, dfAng), dfPitch), d2.w), position.w);
        normal = dfgRotY(dfgRotP(dfgRotZ(normal, dfAng), dfPitch), d2.w);
        dfgMeta = vec4<f32>(abs(dfBeat) * (1.0 - dfPerch), clamp(d2.y, 0.0, 1.0), d1.w - 8.5, dfIsBody);
      }`,
      end: /* wgsl */ `output.vDfMeta = dfgMeta;`,
    },
  },
};

/**
 * Post-toon fragment bit: glassy wings (a thin-film rainbow toward grazing angles, a sun glint on the stroke, the sun
 * through them from behind), a jewel body whose hue shifts with the view, a crisp ink outline on the wings, the peak cap
 * 1.42, the red floor and the ink picture (paper wings, ink edge and body), as the butterflies.
 */
const dragonflyPostBit: ShaderBit = {
  name: 'sim2bDragonflyPost',
  gpu: {
    header: /* wgsl */ `
const DFG_SUN: vec3<f32> = vec3<f32>(${f4(SUN_DIR[0])}, ${f4(SUN_DIR[1])}, ${f4(SUN_DIR[2])});
`,
    fragment: {
      material: /* wgsl */ `
  let dfgFw = max(fwidth(input.vUV.y), 0.0005);
  let dfgEdgeK = smoothstep(0.86 - dfgFw * 1.4, 0.94 + dfgFw * 0.6, input.vUV.y) * (1.0 - input.vDfMeta.w);
`,
      lobePostLighting: /* wgsl */ `{
        let dfgM = input.vDfMeta;
        let dfgWing = 1.0 - dfgM.w;
        let dfgN = normalize(normal);
        let dfgV = normalize(viewDir);
        let dfgNdV = abs(dot(dfgN, dfgV));
        let dfgBack = pow(clamp(dot(-dfgV, DFG_SUN), 0.0, 1.0), 1.6);
        let dfgH = normalize(dfgV + DFG_SUN);
        let dfgSpec = pow(abs(dot(dfgN, dfgH)), 24.0);
        let dfgPh = vec3<f32>(0.0, 0.33, 0.67);
        let dfgFilmW = 0.5 + 0.5 * cos(6.2831853 * (dfgPh + (1.0 - dfgNdV) * 1.6 + dfgM.z * 0.13));
        let dfgFilmB = 0.5 + 0.5 * cos(6.2831853 * (dfgPh + dfgNdV * 0.9 + dfgM.z * 0.21));
        var dfgCol = finalColor;
        dfgCol += dfgWing * (dfgFilmW * (1.0 - dfgNdV) * 0.3 + vec3<f32>(1.0, 0.97, 0.9) * dfgSpec * (0.35 + 0.65 * dfgM.x) * 0.9 + albedo * dfgBack * 0.35);
        dfgCol += dfgM.w * (albedo * dfgFilmB * 0.55 * (0.4 + 0.6 * pow(1.0 - dfgNdV, 1.5)) + vec3<f32>(1.0, 0.98, 0.92) * dfgSpec * 0.6);
        dfgCol = mix(dfgCol, vec3<f32>(0.022, 0.014, 0.008), dfgEdgeK * 0.8);
        let dfgPk = max(dfgCol.r, max(dfgCol.g, dfgCol.b));
        if (dfgPk > 1.42) {
          dfgCol = dfgCol * (1.42 / dfgPk);
        }
        dfgCol.r = max(dfgCol.r, max(0.035, dfgCol.g * 0.06));
        if (material.inkMask.x > 0.0 || material.inkMask.y < 1.19) {
          let dfgInkW = inkMaskAt(input.vPosition.xyz);
          let dfgPaper = mix(vec3<f32>(0.92, 0.87, 0.72), vec3<f32>(0.0), max(dfgEdgeK, dfgM.w));
          dfgCol = mix(dfgCol, dfgPaper, dfgInkW);
        }
        finalColor = dfgCol;
      }`,
    },
  },
};

interface CpuDragonflies {
  root: { visible: boolean };
}
const cpuDragonflies = (): CpuDragonflies | undefined => (globalThis as { __dragonflies?: CpuDragonflies }).__dragonflies;

/** Builds the dragonfly mesh on the life pass (chains its frame / hide hooks after the butterflies'). */
export function buildDragonflyMesh(root: Container3D, pass: LifeSimPass): Mesh3D | null {
  if (LIFE_DRAGONFLIES <= 0) return null;
  const mat = makeToon('creature', {
    vertexColors: true,
    doubleSided: true,
    outline: false,
    extraBits: [dragonflyBit, inkMaskBit],
    postBits: [dragonflyPostBit],
    label: 'sim2b-dragonflies',
  });
  registerInkMaskMaterial(mat);
  // written through mat.data (the material copies an assigned array; see index.ts)
  mat.data.dfTime = new Float32Array(4);
  mat.data.dfOrigin = new Float32Array(4);
  const textures = mat.textures as Record<string, Texture>;
  textures.lfPos = new Texture({ source: pass.disp[0], label: 'sim2bDfPos' });
  textures.lfVel = new Texture({ source: pass.disp[1], label: 'sim2bDfVel' });
  textures.lfAux = new Texture({ source: pass.disp[2], label: 'sim2bDfAux' });
  const mesh = new Mesh3D({ geometry: buildDragonflySwarm().toGeometry(), material: mat, castShadow: false, receiveShadow: true, label: 'sim2b-dragonflies', parent: root });
  mesh.visible = false;
  let lastTs = 0;
  const sync = (): void => {
    const time = mat.data.dfTime as Float32Array;
    time[0] = WIND.time;
    time[1] = Math.min(Math.max(WIND.time - lastTs, 0), 1 / 30);
    mat.update();
  };
  let failed = false;
  const prevFrame = pass.frameFn;
  pass.frameFn = (ox, oy, oz, ts, heroW, nearCut) => {
    prevFrame?.(ox, oy, oz, ts, heroW, nearCut);
    const origin = mat.data.dfOrigin as Float32Array;
    origin[0] = ox;
    origin[1] = oy;
    origin[2] = oz;
    origin[3] = heroW;
    (mat.data.dfTime as Float32Array)[3] = nearCut;
    lastTs = ts;
    sync();
    if (!failed && pass.stats.status === 'ready' && !mesh.visible) {
      mesh.visible = true;
      const cpu = cpuDragonflies();
      if (cpu) cpu.root.visible = false;
    }
  };
  Ticker.shared.add(sync);
  const prevHide = pass.hideFn;
  pass.hideFn = () => {
    prevHide?.();
    failed = true;
    mesh.visible = false;
    const cpu = cpuDragonflies();
    if (cpu) cpu.root.visible = true;
  };
  return mesh;
}
