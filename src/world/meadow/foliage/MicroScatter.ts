import { BatchedMesh3D, type Container3D, type Geometry3D, type Material3D, Matrix4, Quaternion, RenderPassBit, type ShaderBit, Vector3 } from '@pixi/3d';
import { createSimplexNoise3D, fbm3, icosphere, makeRng, MeshBuilder } from '../../../geometry/kit/index.ts';
import { CAMERA_BUS } from '../../../director/cameraBus';
import { inkMaskBit, registerInkMaskMaterial } from '../../../look/inkMask';
import { registerLookTicker } from '../../../look/lookClock';
import { makeToon } from '../../../look/materials';
import { SLICE } from '../../../look/pbr/sliceFlag';
import { sliceTex } from '../../../look/pbr/texLoad';
import { PERF15 } from '../../../look/perf15Flag';
import { makePbrTriplanar } from '../../../look/pbr/triplanar';
import { pathCenterX, sampleMeadowHeight, sampleMeadowNormal } from '../../Heightfield';
import { CAMP_SITE, PORTAL_SITE, SPRING_SITE, SWORD_RUIN_SITE, WINDMILL_SITE } from '../layout';
import { f4CurbSites } from '../landmarks/thresholdCurbs';
import { edgeLip, rimRockSites } from './edgeLip';
import { insideIsland } from './islandRim';
import { COVER_TREES_W3, lateTreeSites, pathDistance, plazaArchDistance, plazaBlocked, windmillDistance } from './meadowPatches';
import { FORD_STONES, pathStoneGaps, pathStoneJoints } from './pathStones';
import { inCrag, isRimTree, onWall, streamEdgeDist, wallDist } from './seamsW5';
import { registerFoliageSync } from './foliageLodSync';
import { BOULDER_SITES } from './sites';

/**
 * Micro-scatter (owner: ground-10, Team A.2 WP-2B step 1). Static micro-props that ground the meadow: pebbles, rubble
 * chips, twigs, fallen leaves, scree. One GPU-culled BatchedMesh3D, one draw per material (<= 2), no shadow pass, no ink
 * outline, zero CPU per frame. Each slot shrinks away with camera distance (msFade.xy) and folds away in the ink picture
 * (msFade.z = the share kept there), both per instance in the vertex stage (microFadeBit).
 *
 * Switch: DEFAULT ON in the slice (`?ground10=0` or `?ground10Micro=0` turns it off; `?slice=0` never builds it). Dev handle: `__ground10.set(on)`,
 * `__ground10.counts`. Backup of the opt-in version: `.backup/ground-10/MicroScatter.pre-default-on.ts`.
 */
const q: URLSearchParams | null = typeof location === 'undefined' ? null : new URLSearchParams(location.search);
export const GROUND10 = {
  micro: SLICE.on && q?.get('ground10') !== '0' && q?.get('ground10Micro') !== '0',
};

/**
 * Per-slot shape + fade (vertex). One geometry per material keeps the draw count at one per material, so the variety
 * comes from the shader:
 * - msShape = (seed 0..1, squashY, angular 0..1, lump 0..1). squashY > 0 turns the stone generator on (the geometry is a
 *   unit icosphere): a lumpy sphere (3 hashed sine lobes x lump), cut by 5 hashed planes (angular = 1: sharp chip,
 *   0: round pebble), squashed in y, lifted so ~25 % sits under the ground. Normals follow the cut planes and the squash.
 *   squashY = 0: the geometry is used as authored. squashY < 0: the organic strip (a 3 x 6 vertex grid, uv.x across,
 *   uv.y along) morphs by kind = -squashY - 1: 0 lobed oak leaf (z = cup, w = arch), 1 twig ridge prism (z = S-bend in
 *   thickness units), 2 woodchip wedge.
 * - msFade = (fadeNear m, fadeFar m, ink keep 0..1, glow: read only by DungeonScatter's glow bit). The slot scales about its origin to 0 between fadeNear and
 *   fadeFar from the camera (the live portal's feed camera when it draws the meadow, so the doorway keeps its props),
 *   and to `ink keep` (0 or 1, hashed per slot) in the ink picture (needs inkMaskBit).
 * - msAo (inter-stage): 0 at the buried base .. 1 at the crown; microTintBit darkens the albedo toward the ground.
 */
export const microFadeBit: ShaderBit = {
  name: 'ground10MicroFade',
  bindings: { instance: { msFade: 'vec4<f32>', msShape: 'vec4<f32>' } },
  interStage: { msAo: 'f32' },
  gpu: {
    header: /* wgsl */ `
fn msHash1(n: f32) -> f32 {
  return fract(sin(n) * 43758.5453);
}
fn msDir(s: f32, k: f32) -> vec3<f32> {
  let u = msHash1(s * 91.7 + k * 17.3) * 2.0 - 1.0;
  let a = msHash1(s * 37.1 + k * 53.9) * 6.2831853;
  let r = sqrt(max(1.0 - u * u, 0.0));
  return vec3<f32>(r * cos(a), u, r * sin(a));
}
`,
    vertex: {
      beforeTransform: /* wgsl */ `
  var msAoV = 1.0;
  {
    let msOrigin = modelMatrix[3].xyz;
    let msCamD = distance(camera.uCameraPosition.xyz, msOrigin);
    var msK = 1.0 - smoothstep(instance.msFade.x, instance.msFade.y, msCamD);
    if (material.inkMask.x > 0.0 || material.inkMask.y < 1.19) {
      msK = msK * mix(1.0, instance.msFade.z, inkMaskAt(msOrigin));
    }
    if (msK <= 0.0001) {
      position = vec4<f32>(0.0, 0.0, 0.0, position.w);
    } else {
      let msS = instance.msShape;
      if (msS.y > 0.0) {
        let msSd = msS.x * 97.0 + 1.0;
        let msD = normalize(position.xyz);
        let msL = 0.10 * sin(dot(msD, msDir(msSd, 1.0)) * 3.0 + msSd)
          + 0.06 * sin(dot(msD, msDir(msSd, 2.0)) * 5.0 + msSd * 1.7)
          + 0.04 * sin(dot(msD, msDir(msSd, 3.0)) * 8.0 + msSd * 2.3);
        var msP = msD * (1.0 + msL * msS.w);
        var msN = msD;
        for (var msI = 0; msI < 5; msI = msI + 1) {
          let msPn = msDir(msSd, 10.0 + f32(msI));
          let msPd = mix(1.25, 0.5 + 0.32 * msHash1(msSd + f32(msI) * 7.7), msS.z);
          let msOver = dot(msP, msPn) - msPd;
          if (msOver > 0.0) {
            msP = msP - msPn * msOver;
            msN = msPn;
          }
        }
        msAoV = clamp(msP.y * 0.5 + 0.5, 0.0, 1.0);
        position = vec4<f32>(msP.x, (msP.y + 0.5) * msS.y, msP.z, 1.0);
        normal = normalize(vec3<f32>(msN.x, msN.y / max(msS.y, 0.08), msN.z));
      } else if (msS.y < 0.0) {
        let msKind = -msS.y - 1.0;
        let msU = uv.x - 0.5;
        let msV = uv.y;
        let msSd = msS.x * 97.0 + 1.0;
        var msP = vec3<f32>(0.0);
        var msN = vec3<f32>(0.0, 1.0, 0.0);
        if (msKind < 0.5) {
          let msW = pow(max(sin(3.14159 * msV), 0.0), 0.75) * (1.0 + 0.16 * sin(msV * 25.0 + msSd));
          let msX = msU * msW;
          msP = vec3<f32>(msX, msS.z * 1.4 * msX * msX + msS.w * 0.12 * sin(3.14159 * msV), msV - 0.5);
          msN = normalize(vec3<f32>(-msS.z * 2.8 * msX, 1.0, 0.0));
        } else if (msKind < 1.5) {
          let msA = abs(msU);
          msP = vec3<f32>(msU * 0.9 + msS.z * sin(msV * 6.2831 + msSd), (0.5 - msA) * 0.9, msV - 0.5);
          msN = normalize(vec3<f32>(sign(msU), 1.0, 0.0));
        } else {
          let msW = mix(1.0, 0.45, msV);
          msP = vec3<f32>(msU * msW, ((0.5 - abs(msU)) * 0.35 + 0.05) * msW, msV - 0.5);
          msN = normalize(vec3<f32>(sign(msU) * 0.35, 1.0, 0.0));
        }
        position = vec4<f32>(msP, 1.0);
        normal = msN;
      }
      position = vec4<f32>(position.xyz * msK, position.w);
    }
  }
`,
      end: /* wgsl */ `output.msAo = msAoV;`,
    },
  },
};

/**
 * Per-slot albedo tint (fragment, material slot; BEFORE the triplanar bit so it reads the tinted colour):
 * msTint = (r, g, b linear multipliers, AO strength 0..1 toward the buried base, from microFadeBit's msAo).
 */
export const microTintBit: ShaderBit = {
  name: 'ground10MicroTint',
  bindings: { instance: { msTint: 'vec4<f32>' } },
  gpu: { fragment: { material: /* wgsl */ `albedo *= instance.msTint.rgb * mix(1.0, 0.45 + 0.55 * smoothstep(0.0, 0.7, input.msAo), instance.msTint.w);` } },
};

export type MicroMat = 'stone' | 'organic';

export interface MicroItem {
  geo: Geometry3D;
  mat: MicroMat;
  x: number;
  y: number;
  z: number;
  yaw: number;
  /** tilt (rad) about x and z (a chip leaning on the slope) */
  rx?: number;
  rz?: number;
  sx: number;
  sy: number;
  sz: number;
  /** linear albedo multiplier */
  tint: [number, number, number];
  fadeNear: number;
  fadeFar: number;
  inkKeep: number;
  /** msShape (seed 0..1, squashY, angular 0..1, lump 0..1); squashY 0 = geometry as authored */
  shape?: [number, number, number, number];
  /** AO strength toward the buried base (msTint.w) */
  ao?: number;
  /** msFade.w: additive glow (albedo x glow) for materials with a glow bit (DungeonScatter); 0 elsewhere */
  glow?: number;
  family: string;
}

// ---------------------------------------------------------------------------------------------------------------
// Geometry kit (unit size; the slot matrix scales it)

/** A river pebble: a squashed, noise-displaced icosphere with a flat-ish base; COLOR_0 = AO (dark underside). */
export function pebbleGeo(seed: number, detail = PERF15.foliageLod ? 0 : 1): MeshBuilder {
  const b = icosphere(1, detail);
  const n = createSimplexNoise3D(seed);
  const rng = makeRng(seed * 7 + 1);
  const ax = 0.8 + rng() * 0.4, az = 0.8 + rng() * 0.4;
  const pos = b.positions;
  for (let i = 0; i < b.vertexCount; i++) {
    let x = pos[i * 3], y = pos[i * 3 + 1], z = pos[i * 3 + 2];
    const k = 1 + 0.12 * fbm3(n, x * 1.3, y * 1.3, z * 1.3, { octaves: 2 });
    x *= k * ax;
    z *= k * az;
    y *= k * (y < 0 ? 0.35 : 0.55);
    pos[i * 3] = x;
    pos[i * 3 + 1] = y + 0.18;
    pos[i * 3 + 2] = z;
  }
  b.computeNormals();
  b.colorBy((v) => {
    const ao = 0.55 + 0.45 * Math.min(1, Math.max(0, (v.y + 0.05) / 0.5));
    return [ao, ao, ao, 1];
  });
  return b;
}

// ---------------------------------------------------------------------------------------------------------------
// Materials

function stoneMaterial(): Material3D {
  return makePbrTriplanar({
    label: 'ground10-micro-stone',
    texA: sliceTex('graniteA'),
    texB: sliceTex('graniteB'),
    scale: 3.4,
    sharpness: 6,
    normalStrength: 0.9,
    aoStrength: 0.8,
    grade: { sat: 0.45, value: 0.97, contrast: 0.5, tint: [1.04, 1.0, 0.92] },
    // (with the normals fixed the tops face up, and moss 0.5 turned every pebble crown dark green: s4, 09:5x)
    moss: { amount: 0.2, color: 0x5f7a2e, upStart: 0.75, upEnd: 0.97, heightBias: 1.2, noiseScale: 3.0, roughness: 0.95 },
    // 'tone': the per-instance tint (microTintBit, a pre-bit: ptVc reads albedo) is the albedo; granite adds detail
    vc: { mode: 'tone', ref: 0.35, detail: 0.6, hueK: 0.2 },
    vertexColors: true,
    family: 'stone',
    outline: false,
    // (Neon r3: no bakeColor. 'tone' takes the tint as the albedo, so bakeColor 0x8c8780 multiplied every stone by
    // linear ~0.25: pale #D8D1C2 rendered #746A5B. Summer shade fill warm-neutral, like meadow-flagstones but gentler.)
    light: SLICE.season === 'summer' ? { tint: [1.14, 0.97, 0.84] } : undefined,
    preBits: [microTintBit],
    extraBits: [inkMaskBit, microFadeBit],
  });
}

function organicMaterial(): Material3D {
  // Neon r1: toon 'wood', double-sided, cloud shadows 0.6
  return makeToon('wood', {
    color: 0xffffff,
    cloudShadows: 0.6,
    vertexColors: true,
    doubleSided: true,
    outline: false,
    rimIntensity: 0,
    extraBits: [microTintBit, inkMaskBit, microFadeBit],
    label: 'ground10-micro-organic',
  }) as unknown as Material3D;
}

// ---------------------------------------------------------------------------------------------------------------
// Families (placement; Neon r1, shots/ground10/neon/r1/answer.md section 2)

const hash2 = (x: number, z: number, s = 0) => {
  const h = Math.sin(x * 127.1 + z * 311.7 + s * 74.7) * 43758.5453;
  return h - Math.floor(h);
};
/** display hex -> linear rgb */
export const lin3 = (hex: number): [number, number, number] => {
  const c = [(hex >> 16) & 255, (hex >> 8) & 255, hex & 255].map((v) => {
    const s = v / 255;
    return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  });
  return [Math.max(c[0], 0.026), c[1], c[2]];
};
const AUTUMN = SLICE.season === 'autumn';

/** Camp props (camp.py, game space: x = camp x + bx, z = camp z - by). */
const CAMP = { x: CAMP_SITE.x, z: CAMP_SITE.z };
const STUMP = { x: CAMP.x + 1.3, z: CAMP.z - 0.62 };
const BED = { x: CAMP.x - 1.62, z: CAMP.z + 1.18, yaw: 0.42 };
const KETTLE = { x: CAMP.x + 0.66, z: CAMP.z + 0.52 };
const LOGS = [
  { x: CAMP.x - 1.3, z: CAMP.z - 0.2, len: 1.6, yaw: 1.38 },
  { x: CAMP.x + 0.25, z: CAMP.z - 1.3, len: 1.45, yaw: 0.1 },
];
const FIREWOOD = { x: CAMP.x + 1.5, z: CAMP.z - 1.38 };
/** True on a camp prop footprint (bedroll rectangle ~2.1 x 0.9 m, logs, stump, kettle, firewood). */
function onCampProp(x: number, z: number, pad = 0.05): boolean {
  const bx = x - BED.x, bz = z - BED.z;
  const c = Math.cos(BED.yaw), s = Math.sin(BED.yaw);
  const u = bx * c - bz * s, v = bx * s + bz * c;
  if (Math.abs(u) < 1.1 + pad && Math.abs(v) < 0.5 + pad) return true;
  for (const L of LOGS) {
    const dx = x - L.x, dz = z - L.z;
    const a = Math.cos(L.yaw), b = Math.sin(L.yaw);
    const along = dx * a - dz * b, across = dx * b + dz * a;
    if (Math.abs(along) < L.len / 2 + pad && Math.abs(across) < 0.2 + pad) return true;
  }
  if (Math.hypot(x - STUMP.x, z - STUMP.z) < 0.3 + pad) return true;
  if (Math.hypot(x - KETTLE.x, z - KETTLE.z) < 0.2 + pad) return true;
  if (Math.abs(x - FIREWOOD.x) < 0.35 + pad && Math.abs(z - FIREWOOD.z) < 0.32 + pad) return true;
  return false;
}

interface Kit {
  stone: Geometry3D;
  organic: Geometry3D;
}

type Rng = () => number;

const tmpN = new Vector3();
/** Small tilt (rx, rz) that turns the slot's up toward the terrain normal at (x, z). */
function slopeTilt(x: number, z: number): [number, number] {
  const n = sampleMeadowNormal(x, z, tmpN);
  return [Math.atan2(n.z, n.y), -Math.atan2(n.x, n.y)];
}

/**
 * Slot scale and shader squash `k` (msShape.y) for a stone (the unit icosphere) of footprint w and height h (m). The
 * engine scales normals by 1 / scale per axis (inverse transpose) and the shader divides normal.y by k, so the y scale
 * is split as sy * k = h / 2 with sy near the footprint radius. (sy = 1 with k = h / 2 tipped every stone normal
 * sideways: dark specks, Neon r2.) sy >= 0.75 h keeps the GPU cull sphere (unit radius x the largest slot scale)
 * round tall shards (top at 0.75 h).
 */
export function stoneScale(w: number, h: number, rng: () => number): { sx: number; sy: number; sz: number; k: number } {
  const r = w * 0.5;
  const sx = r * (0.8 + rng() * 0.4);
  const sz = r * (0.8 + rng() * 0.4);
  const sy = Math.max(r * 1.25, h * 0.75);
  return { sx, sy, sz, k: h / (2 * sy) };
}

function mineral(
  out: MicroItem[], kit: Kit, rng: Rng, family: string, x: number, z: number, w: number, h: number,
  angular: number, palette: readonly number[], fade: [number, number], inkShare: number, sink = 0.28,
): void {
  const tint = lin3(palette[(rng() * palette.length) | 0]);
  const g = 0.9 + rng() * 0.2;
  const big = w > 0.14;
  const yaw = rng() * Math.PI * 2;
  const rx = (rng() - 0.5) * (0.2 + angular * 0.6);
  const rz = (rng() - 0.5) * (0.2 + angular * 0.6);
  const s = stoneScale(w, h, rng);
  out.push({
    geo: kit.stone,
    mat: 'stone',
    x,
    // `sink` = the buried share of the height; the shader already puts 25 % below the slot origin
    y: sampleMeadowHeight(x, z) + h * (0.25 - sink),
    z,
    yaw,
    rx,
    rz,
    sx: s.sx,
    sy: s.sy,
    sz: s.sz,
    tint: [tint[0] * g, tint[1] * g, tint[2] * g],
    fadeNear: fade[0],
    fadeFar: fade[1],
    inkKeep: big && rng() < inkShare ? 1 : 0,
    shape: [rng(), s.k, angular, 0.6 + rng() * 0.4],
    // (Neon r2: 0.85 stacked on the triplanar AO and SSAO; 0.45 keeps a darker foot)
    ao: 0.45,
    family,
  });
}

function organic(
  out: MicroItem[], rng: Rng, kit: Kit, family: string, kind: 0 | 1 | 2, x: number, z: number, len: number, wid: number,
  palette: readonly number[], fade: [number, number], lift: number, bend = 0,
): void {
  const tint = lin3(palette[(rng() * palette.length) | 0]);
  const g = 0.88 + rng() * 0.24;
  const [rx, rz] = slopeTilt(x, z);
  out.push({
    geo: kit.organic,
    mat: 'organic',
    x,
    y: sampleMeadowHeight(x, z) + lift,
    z,
    yaw: rng() * Math.PI * 2,
    rx: rx + (rng() - 0.5) * 0.25,
    rz: rz + (rng() - 0.5) * 0.25,
    sx: wid,
    sy: kind === 0 ? wid : wid,
    sz: len,
    tint: [tint[0] * g, tint[1] * g, tint[2] * g],
    fadeNear: fade[0],
    fadeFar: fade[1],
    inkKeep: 0,
    shape: [rng(), -(kind + 1), kind === 0 ? 0.25 + rng() * 0.5 : bend, kind === 0 ? 0.3 + rng() * 0.7 : 0],
    ao: 0,
    family,
  });
}

/** Rejection-sample `n` points in a disc ring (r0..r1) around (cx, cz) that pass `ok`. */
function ringPoints(rng: Rng, cx: number, cz: number, r0: number, r1: number, n: number, ok: (x: number, z: number, r: number) => boolean, tries = 8): [number, number, number][] {
  const pts: [number, number, number][] = [];
  for (let i = 0; i < n * tries && pts.length < n; i++) {
    const a = rng() * Math.PI * 2;
    const r = Math.sqrt(r0 * r0 + rng() * (r1 * r1 - r0 * r0));
    const x = cx + Math.cos(a) * r, z = cz + Math.sin(a) * r;
    if (ok(x, z, r)) pts.push([x, z, r]);
  }
  return pts;
}

const groundOk = (x: number, z: number) =>
  insideIsland(x, z, 0.4) && !inCrag(x, z, 0.1) && !onWall(x, z, 0.1) && !plazaBlocked(x, z, 0.05) && streamEdgeDist(x, z) > 0.05;

// Neon r2 palettes (stones read darker than the ground they sat on: 72 vs 89 luma at ff 24.55, 60 vs 78 at the ford)
const PAL = {
  // (Neon r3: re-centred after the bakeColor removal, so the stones match the flagstones / ruin-stone / natRock)
  lime: AUTUMN ? [0xa89d86, 0x968a75, 0x847a68] : [0xb0a896, 0x9c9484, 0x8a8376],
  riverDry: AUTUMN ? [0x948c7e, 0x827b6e] : [0x9a968c, 0x86847c, 0xa8a296],
  riverWet: AUTUMN ? [0x62676b, 0x52575c] : [0x646c72, 0x545d64],
  rubble: [0xb8b0a0, 0xa49e90, 0x908b80],
  scorched: [0x4c443e, 0x3e3833],
  scree: [0xa0998e, 0x8c867c, 0xb0a99c],
  leaf: AUTUMN ? [0xd46426, 0xe69e36, 0xac3b22, 0xc8782e] : [0x8fa03e, 0xb69648, 0x9a703a, 0x6e8036],
  twig: [0x8f7458, 0x7a6046, 0xa68d70, AUTUMN ? 0x8a8644 : 0x6e843c],
  // split oak (check2: #C9975E / #B57C44 read as orange confetti; r1 pale set read as post-it confetti: Neon r2)
  chipFresh: [0xb4946c, 0x9b7b54, 0x846442, 0x5d4734],
  charcoal: [0x38302b, 0x4a3b31],
};

/** M1: path-shoulder and joint limestone pebbles (4,200). */
function famPath(out: MicroItem[], kit: Kit): void {
  const rng = makeRng(20101);
  let n = 0;
  // Neon r2: a narrow shoulder band (no specks out in the lawn), bigger joint pebbles, 3,200 in all
  for (let i = 0; i < 60000 && n < 2300; i++) {
    const z = -22 + rng() * 59.5;
    const x = pathCenterX(z) + (rng() - 0.5) * 5.2;
    const pd = pathDistance(x, z);
    if (pd < 0.95 || pd > 1.75) continue;
    const w8 = pd < 1.45 ? 1 : 0.45;
    if (rng() > w8 || !groundOk(x, z)) continue;
    const w = 0.04 + rng() ** 1.8 * 0.09;
    mineral(out, kit, rng, 'M1 path', x, z, w, w * (0.4 + rng() * 0.25), rng() * 0.25, PAL.lime, [16, 26], 0, 0.3);
    n++;
  }
  // 2-3 tiny pebbles per joint and gap
  for (const [jx, jz] of [...pathStoneJoints(), ...pathStoneGaps()]) {
    if (streamEdgeDist(jx, jz) < 0.15) continue;
    const k = 2 + (rng() < 0.5 ? 1 : 0);
    for (let j = 0; j < k && n < 3200; j++) {
      const x = jx + (rng() - 0.5) * 0.16, z = jz + (rng() - 0.5) * 0.16;
      const w = 0.045 + rng() * 0.05;
      mineral(out, kit, rng, 'M1 path', x, z, w, w * 0.45, rng() * 0.2, PAL.lime, [16, 26], 0, 0.35);
      n++;
    }
  }
}

/** M2: stream-bank and ford river cobbles (2,600). */
function famStream(out: MicroItem[], kit: Kit): void {
  const rng = makeRng(20202);
  let n = 0;
  for (let i = 0; i < 400000 && n < 2600; i++) {
    const x = -60 + rng() * 120, z = -60 + rng() * 120;
    const e = streamEdgeDist(x, z);
    if (e < -0.04 || e > 0.55) continue;
    // Neon r2: none on the pale path / ford slabs (cl 6.00 showed cobbles sitting on them)
    if (pathDistance(x, z) < 1.35 && e >= 0.08) continue;
    const ford = x > 0.5 && x < 6.5 && z > 18.5 && z < 23 ? 1 : 0;
    const want = e < 0.32 ? 1 : 0.4;
    if (rng() > want * (ford ? 1 : 0.55)) continue;
    if (!insideIsland(x, z, 0.3) || plazaBlocked(x, z)) continue;
    if (FORD_STONES.some((f) => Math.hypot(x - f.x, z - f.z) < f.r + 0.08)) continue;
    const w = 0.08 + rng() ** 1.6 * 0.16;
    const wet = e < 0.22;
    mineral(out, kit, rng, 'M2 stream', x, z, w, w * (0.42 + rng() * 0.2), rng() * 0.15, wet ? PAL.riverWet : PAL.riverDry, [16, 28], 0, 0.32);
    n++;
  }
  // spring curb collar
  for (const [x, z] of ringPoints(rng, SPRING_SITE.x, SPRING_SITE.z, 1.7, 2.6, 140, (x, z) => groundOk(x, z))) {
    const w = 0.05 + rng() ** 1.6 * 0.12;
    mineral(out, kit, rng, 'M2 stream', x, z, w, w * 0.5, rng() * 0.2, PAL.riverDry, [16, 28], 0, 0.3);
  }
}

/** M3: landmark, ruin, wall and fire-ring rubble chips (2,800). */
function famRubble(out: MicroItem[], kit: Kit): void {
  const rng = makeRng(20303);
  const chip = (x: number, z: number, wMin: number, wMax: number, pal: readonly number[], fade: [number, number] = [22, 38]) => {
    const w = wMin + rng() ** 1.5 * (wMax - wMin);
    mineral(out, kit, rng, 'M3 rubble', x, z, w, w * (0.4 + rng() * 0.25), 0.75 + rng() * 0.25, pal, fade, 0.12, 0.25);
  };
  // sword ruin (dense at the plinth)
  // (Neon r2: hero chunks that stand proud of the turf)
  for (const [x, z] of ringPoints(rng, SWORD_RUIN_SITE.x, SWORD_RUIN_SITE.z, 0.7, 3.2, 520, (x, z, r) => groundOk(x, z) && rng() < 1.25 - r / 3.2)) chip(x, z, 0.1, 0.32, PAL.rubble);
  // portal pier bases (not the open doorway)
  let k = 0;
  for (let i = 0; i < 20000 && k < 520; i++) {
    const x = PORTAL_SITE.x + (rng() - 0.5) * 8, z = PORTAL_SITE.z + (rng() - 0.5) * 5;
    const d = plazaArchDistance(x, z);
    if (d < 0.02 || d > 1.35 || (Math.abs(x - PORTAL_SITE.x) < 1.55 && z > PORTAL_SITE.z - 0.2)) continue;
    if (rng() > 1.15 - d / 1.35) continue;
    if (!insideIsland(x, z, 0.3) || streamEdgeDist(x, z) < 0.1) continue;
    chip(x, z, 0.07, 0.22, PAL.rubble);
    k++;
  }
  for (const c of f4CurbSites()) for (const [x, z] of ringPoints(rng, c.x, c.z, 0.65, 1.55, 70, (x, z) => groundOk(x, z))) chip(x, z, 0.06, 0.18, PAL.rubble);
  // windmill ruin ring
  k = 0;
  for (let i = 0; i < 30000 && k < 480; i++) {
    const x = WINDMILL_SITE.x + (rng() - 0.5) * 13, z = WINDMILL_SITE.z + (rng() - 0.5) * 13;
    const d = windmillDistance(x, z);
    if (d < 3.2 || d > 6.0 || !groundOk(x, z)) continue;
    if (rng() > 1.2 - (d - 3.2) / 2.8) continue;
    chip(x, z, 0.07, 0.22, PAL.rubble);
    k++;
  }
  // boulder collars
  for (const b of BOULDER_SITES) for (const [x, z] of ringPoints(rng, b.x, b.z, 0.92 * b.r, 1.55 * b.r, Math.round(18 * b.r), (x, z) => groundOk(x, z))) chip(x, z, 0.05, 0.16, PAL.rubble);
  // dry-stone walls
  k = 0;
  for (let i = 0; i < 200000 && k < 420; i++) {
    const x = -60 + rng() * 120, z = -60 + rng() * 120;
    const d = wallDist(x, z);
    if (d < 0.28 || d > 1.05 || !groundOk(x, z)) continue;
    chip(x, z, 0.07, 0.2, PAL.rubble);
    k++;
  }
  // fire-ring grit (scorched)
  for (const [x, z] of ringPoints(rng, CAMP.x, CAMP.z, 0.48, 0.92, 100, (x, z) => !onCampProp(x, z))) {
    const w = 0.03 + rng() * 0.07;
    mineral(out, kit, rng, 'M3 rubble', x, z, w, w * 0.45, 0.8, PAL.scorched, [22, 38], 0, 0.3);
  }
}

/** M4: cliff-rim and overlook scree (1,400). */
function famScree(out: MicroItem[], kit: Kit): void {
  const rng = makeRng(20404);
  const lip = edgeLip();
  let n = 0;
  for (let i = 0; i < 20000 && n < 1100; i++) {
    const p = lip[(rng() * lip.length) | 0];
    const inl = 0.15 + rng() ** 1.4 * 2.05;
    const x = p.x - p.nx * inl, z = p.z - (p as unknown as { nz: number }).nz * inl;
    if (!insideIsland(x, z, 0.25) || inCrag(x, z, 0.05) || plazaBlocked(x, z) || streamEdgeDist(x, z) < 0.3) continue;
    const w = 0.07 + rng() ** 1.5 * 0.15;
    mineral(out, kit, rng, 'M4 scree', x, z, w, w * (0.35 + rng() * 0.2), 0.85, PAL.scree, [24, 42], 0.1, 0.22);
    n++;
  }
  for (const r of rimRockSites()) {
    for (const [x, z] of ringPoints(rng, r.x, r.z, 1.0 * r.r, 1.7 * r.r, 12, (x, z) => insideIsland(x, z, 0.2) && !inCrag(x, z, 0.05))) {
      const w = 0.06 + rng() * 0.12;
      mineral(out, kit, rng, 'M4 scree', x, z, w, w * 0.4, 0.85, PAL.scree, [24, 42], 0.1, 0.22);
    }
  }
}

/** Woodland trees (no rim trees). */
function woodTrees(): { x: number; z: number; scale: number }[] {
  return [...COVER_TREES_W3, ...lateTreeSites()].filter((t) => !isRimTree(t));
}

/** M5: fallen oak leaves under the crowns (5,200). */
function famLeaves(out: MicroItem[], kit: Kit): void {
  const rng = makeRng(20505);
  const trees = woodTrees();
  const per = Math.round(5200 / trees.length);
  const leafOk = (x: number, z: number) => {
    if (pathDistance(x, z) < 1.35 || !groundOk(x, z) || streamEdgeDist(x, z) < 0.08) return false;
    return rng() < 0.55 + 0.45 * hash2(Math.floor(x * 0.7), Math.floor(z * 0.7), 3);
  };
  for (const t of trees) {
    // Neon r2: 65 % packed in the root collar (0.55-2.2 x scale), the rest thinning out to 4.6 x scale
    const near = ringPoints(rng, t.x, t.z, 0.55 * t.scale, 2.2 * t.scale, Math.round(per * 0.65), leafOk);
    const far = ringPoints(rng, t.x, t.z, 2.2 * t.scale, 4.6 * t.scale, Math.round(per * 0.35), (x, z, r) => leafOk(x, z) && rng() < 1.15 - (r / t.scale - 2.2) / 2.4);
    for (const [x, z] of [...near, ...far]) {
      const len = 0.1 + rng() * 0.07;
      organic(out, rng, kit, 'M5 leaves', 0, x, z, len, len * (0.6 + rng() * 0.2), PAL.leaf, [14, 22], 0.02 + rng() * 0.01);
    }
  }
  // Neon r3: a leaf drift on the bare camp soil under the overhanging oaks
  for (const [x, z] of ringPoints(rng, CAMP.x, CAMP.z, 1.9, 3.9, 140, (x, z) => !onCampProp(x, z, 0.05) && groundOk(x, z))) {
    const len = 0.11 + rng() * 0.07;
    organic(out, rng, kit, 'M5 leaves', 0, x, z, len, len * (0.6 + rng() * 0.2), PAL.leaf, [14, 22], 0.014 + rng() * 0.008);
  }
}

/** M6: mossy twigs and fallen branches (1,600). */
function famTwigs(out: MicroItem[], kit: Kit): void {
  const rng = makeRng(20606);
  const trees = woodTrees();
  const ok = (x: number, z: number) => pathDistance(x, z) > 1.5 && groundOk(x, z) && streamEdgeDist(x, z) > 0.25;
  const per = Math.round(1250 / trees.length);
  const twig = (x: number, z: number) => {
    const len = 0.24 + rng() ** 1.5 * 0.34;
    const th = 0.024 + rng() * 0.02;
    organic(out, rng, kit, 'M6 twigs', 1, x, z, len, th, PAL.twig, [12, 20], th * 0.45, 0.6 + rng() * 0.9);
  };
  for (const t of trees) for (const [x, z] of ringPoints(rng, t.x, t.z, 0.7 * t.scale, 4.2 * t.scale, per, ok)) twig(x, z);
  for (const b of BOULDER_SITES) for (const [x, z] of ringPoints(rng, b.x, b.z, 1.0 * b.r, 2.2 * b.r, 6, ok)) twig(x, z);
  for (const [x, z] of ringPoints(rng, CAMP.x, CAMP.z, 1.6, 3.4, 110, (x, z) => ok(x, z) && !onCampProp(x, z))) twig(x, z);
}

/** M7: camp woodchips, bark scraps and charcoal (650). */
function famCamp(out: MicroItem[], kit: Kit): void {
  const rng = makeRng(20707);
  // Neon r2: fewer, smaller chips in a tighter fan; charcoal held to the fire ring (clears the walkway by the pot)
  for (const [x, z] of ringPoints(rng, STUMP.x, STUMP.z, 0.18, 0.95, 200, (x, z, r) => !onCampProp(x, z, 0.02) && Math.hypot(x - CAMP.x, z - CAMP.z) > 0.7 && rng() < 1.15 - r / 0.95)) {
    const len = 0.035 + rng() * 0.05;
    organic(out, rng, kit, 'M7 camp', 2, x, z, len, len * (0.25 + rng() * 0.17), PAL.chipFresh, [14, 22], 0.004);
  }
  for (const [x, z] of ringPoints(rng, CAMP.x, CAMP.z, 0.48, 0.92, 110, (x, z) => !onCampProp(x, z, 0.02))) {
    const len = 0.04 + rng() * 0.08;
    organic(out, rng, kit, 'M7 camp', 2, x, z, len, len * 0.5, PAL.charcoal, [14, 22], 0.004);
  }
}

/** The organic strip: 3 x 6 vertices (uv.x across 0..1, uv.y along 0..1), 20 tris; the shader morphs it per kind. */
function organicStrip(): MeshBuilder {
  const b = new MeshBuilder();
  const idx: number[][] = [];
  for (let j = 0; j < 6; j++) {
    const v = j / 5;
    const row: number[] = [];
    for (let i = 0; i < 3; i++) {
      const u = i / 2;
      // bounds: x +-0.5 (twig S-bend up to +-1.5 thickness units: wide), y 0..0.5, z +-0.5
      row.push(b.vertex([(u - 0.5) * 3, i === 1 ? 0.5 : 0, v - 0.5], [0, 1, 0], [u, v]));
    }
    idx.push(row);
  }
  for (let j = 0; j < 5; j++) for (let i = 0; i < 2; i++) b.quad(idx[j][i], idx[j][i + 1], idx[j + 1][i + 1], idx[j + 1][i]);
  return b;
}

// ---------------------------------------------------------------------------------------------------------------

export interface MicroScatterHandles {
  batch: BatchedMesh3D;
  batches: BatchedMesh3D[];
  counts: Record<string, number>;
  set(on: boolean): void;
}

const MICRO_CHUNK_CELL = 24;

interface MicroChunk {
  batch: BatchedMesh3D | null;
  items: MicroItem[] | null;
  label: string;
  minX: number;
  maxX: number;
  minZ: number;
  maxZ: number;
  limit2: number;
}

function dist2ToBoxXZ(x: number, z: number, box: { minX: number; maxX: number; minZ: number; maxZ: number }): number {
  const dx = x < box.minX ? box.minX - x : x > box.maxX ? x - box.maxX : 0;
  const dz = z < box.minZ ? box.minZ - z : z > box.maxZ ? z - box.maxZ : 0;
  return dx * dx + dz * dz;
}

const tmpM = new Matrix4();
const tmpQ = new Quaternion();
const tmpQ2 = new Quaternion();

/** Fill one batch from items (one draw per distinct material). */
export function buildScatterBatch(parent: Container3D, label: string, items: MicroItem[], mats: Record<MicroMat, Material3D>): BatchedMesh3D {
  const batch = new BatchedMesh3D({
    size: Math.max(1, items.length),
    cull: 'gpu',
    instanceData: {
      msFade: { value: [12, 20, 0, 0], type: 'vec4<f32>' },
      msTint: { value: [1, 1, 1, 1], type: 'vec4<f32>' },
      msShape: { value: [0, 0, 0, 0], type: 'vec4<f32>' },
    },
    label,
    parent,
  });
  items.forEach((it, i) => {
    batch.setGeometryAt(i, it.geo);
    batch.setMaterialAt(i, mats[it.mat]);
    tmpQ.setFromAxisAngle({ x: 0, y: 1, z: 0 }, it.yaw);
    if (it.rx || it.rz) {
      tmpQ2.setFromEuler({ x: it.rx ?? 0, y: 0, z: it.rz ?? 0 } as never);
      tmpQ.premultiply(tmpQ2);
    }
    tmpM.compose({ x: it.x, y: it.y, z: it.z }, tmpQ, { x: it.sx, y: it.sy, z: it.sz });
    batch.setMatrixAt(i, tmpM);
    batch.setInstanceDataAt(i, 'msFade', it.fadeNear, it.fadeFar, it.inkKeep, it.glow ?? 0);
    batch.setInstanceDataAt(i, 'msTint', it.tint[0], it.tint[1], it.tint[2], it.ao ?? 0.8);
    const sh = it.shape ?? [0, 0, 0, 0];
    batch.setInstanceDataAt(i, 'msShape', sh[0], sh[1], sh[2], sh[3]);
    batch.setPassesAt(i, RenderPassBit.OPAQUE);
  });
  batch.instanceData.update();
  return batch;
}

let cachedMicroMats: Record<MicroMat, Material3D> | null = null;
let cachedMicroKit: Kit | null = null;

function getMicroMats(): Record<MicroMat, Material3D> {
  if (!cachedMicroMats) {
    cachedMicroMats = { stone: stoneMaterial(), organic: organicMaterial() };
    registerInkMaskMaterial(cachedMicroMats.stone as never);
    registerInkMaskMaterial(cachedMicroMats.organic as never);
  }
  return cachedMicroMats;
}

function getMicroKit(): Kit {
  cachedMicroKit ??= { stone: icosphere(1, 1).toGeometry(), organic: organicStrip().toGeometry() };
  return cachedMicroKit;
}

/**
 * Tiny 2-slot seed batch reusing the exact shared MicroScatter materials so Wave A compiles both shaders
 * before full meadow item scattering runs.
 */
export function createMicroScatterSeed(parent: Container3D): { dispose(): void } {
  if (!GROUND10.micro) return { dispose() {} };
  const mats = getMicroMats();
  const kit = getMicroKit();
  const y = sampleMeadowHeight(0, 28) - 2;
  const seedItems: MicroItem[] = [
    {
      geo: kit.stone, mat: 'stone',
      x: 0, y, z: 28, sx: 0.001, sy: 0.001, sz: 0.001, yaw: 0,
      tint: [0.5, 0.5, 0.5], fadeNear: 50, fadeFar: 60, inkKeep: 1,
      shape: [0.25, 0.65, 0.5, 0.5], ao: 0.8, family: 'seed',
    },
    {
      geo: kit.organic, mat: 'organic',
      x: 0.05, y, z: 28, sx: 0.001, sy: 0.001, sz: 0.001, yaw: 0,
      tint: [0.4, 0.3, 0.2], fadeNear: 50, fadeFar: 60, inkKeep: 1,
      shape: [0.35, -1, 0.5, 0.3], ao: 0.8, family: 'seed',
    },
  ];
  const batch = buildScatterBatch(parent, 'ground10-micro-seed', seedItems, mats);
  return {
    dispose() {
      batch.removeFromParent();
      batch.destroy({ geometry: false, material: false });
    },
  };
}

export function buildMicroScatter(
  root: Container3D,
  lodEye?: { eye: { x: number; y: number; z: number } | null },
): MicroScatterHandles | null {
  if (!GROUND10.micro) return null;
  const mats = getMicroMats();
  const kit = getMicroKit();
  const items: MicroItem[] = [];
  const t0 = performance.now();
  famPath(items, kit);
  famStream(items, kit);
  famRubble(items, kit);
  famScree(items, kit);
  famLeaves(items, kit);
  famTwigs(items, kit);
  famCamp(items, kit);

  const buckets = new Map<string, { items: MicroItem[]; minX: number; maxX: number; minZ: number; maxZ: number; maxFadeFar: number }>();
  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    const cx = Math.floor(it.x / MICRO_CHUNK_CELL);
    const cz = Math.floor(it.z / MICRO_CHUNK_CELL);
    const key = `${cx},${cz}`;
    let b = buckets.get(key);
    if (!b) {
      b = { items: [], minX: it.x, maxX: it.x, minZ: it.z, maxZ: it.z, maxFadeFar: it.fadeFar };
      buckets.set(key, b);
    } else {
      if (it.x < b.minX) b.minX = it.x;
      if (it.x > b.maxX) b.maxX = it.x;
      if (it.z < b.minZ) b.minZ = it.z;
      if (it.z > b.maxZ) b.maxZ = it.z;
      if (it.fadeFar > b.maxFadeFar) b.maxFadeFar = it.fadeFar;
    }
    b.items.push(it);
  }
  const chunks: MicroChunk[] = [];
  let hasStoneRep = false;
  let hasOrganicRep = false;
  const ensureChunk = (c: MicroChunk): BatchedMesh3D => {
    if (c.batch) return c.batch;
    const list = c.items ?? [];
    c.items = null;
    c.batch = buildScatterBatch(root, c.label, list, mats);
    return c.batch;
  };
  for (const [key, b] of buckets) {
    const r = b.maxFadeFar + 1.5;
    chunks.push({
      batch: null,
      items: b.items,
      label: `ground10-micro-${key}`,
      minX: b.minX,
      maxX: b.maxX,
      minZ: b.minZ,
      maxZ: b.maxZ,
      limit2: r * r,
    });
  }
  // Eagerly materialize 1 stone and 1 organic representative chunk so Wave A captures both shaders with minimal upload.
  for (let pass = 0; pass < 2 && (!hasStoneRep || !hasOrganicRep); pass++) {
    for (let i = 0; i < chunks.length && (!hasStoneRep || !hasOrganicRep); i++) {
      const c = chunks[i];
      if (!c.items) continue;
      if (pass === 0 && dist2ToBoxXZ(0, 34, c) >= c.limit2) continue;
      let hasS = false;
      let hasO = false;
      for (let k = 0; k < c.items.length; k++) {
        if (c.items[k].mat === 'stone') hasS = true;
        else hasO = true;
      }
      if ((hasS && !hasStoneRep) || (hasO && !hasOrganicRep)) {
        if (hasS) hasStoneRep = true;
        if (hasO) hasOrganicRep = true;
        ensureChunk(c);
      }
    }
  }
  const buildMs = performance.now() - t0;

  const counts: Record<string, number> = { total: items.length, chunks: chunks.length, buildMs: Math.round(buildMs) };
  for (const it of items) counts[it.family] = (counts[it.family] ?? 0) + 1;
  // zone culling (Neon r1 gate: <= +2 draws per view): hide all chunks past the vestibule bend; in the meadow
  // (or exit portal view), cull chunks beyond maxFadeFar + 1.5 m from the active eye.
  let enabled = true;
  const apply = () => {
    const eye = lodEye?.eye ?? null;
    const meadow = enabled && (CAMERA_BUS.pos[1] > -40 || eye !== null);
    const ex = eye ? eye.x : CAMERA_BUS.pos[0];
    const ez = eye ? eye.z : CAMERA_BUS.pos[2];
    for (let i = 0; i < chunks.length; i++) {
      const c = chunks[i];
      const vis = meadow && dist2ToBoxXZ(ex, ez, c) < c.limit2;
      if (vis) {
        ensureChunk(c).visible = true;
      } else if (c.batch) {
        c.batch.visible = false;
      }
    }
  };
  registerLookTicker(apply);
  let hydrateIdx = 0;
  registerFoliageSync(apply, (budget: number) => {
    let built = 0;
    while (hydrateIdx < chunks.length && built < budget) {
      const c = chunks[hydrateIdx++];
      if (!c.batch) {
        ensureChunk(c).visible = false;
        built++;
      }
    }
    return chunks.length - hydrateIdx;
  });
  const firstBatch = chunks.find((c) => c.batch)?.batch ?? ensureChunk(chunks[0]);
  const handles: MicroScatterHandles = {
    batch: firstBatch,
    get batches() {
      return chunks.map((c) => c.batch).filter((b): b is BatchedMesh3D => b !== null);
    },
    counts,
    set(on: boolean) {
      enabled = on;
      apply();
    },
  };
  const g = globalThis as unknown as Record<string, unknown>;
  const prev = (g.__ground10 as Record<string, unknown> | undefined) ?? {};
  g.__ground10 = {
    ...prev,
    meadow: handles,
    counts,
    set(on: boolean) {
      handles.set(on);
      (prev as { dungeon?: { set(on: boolean): void } }).dungeon?.set(on);
      ((g.__ground10 as { dungeon?: { set(on: boolean): void } }).dungeon)?.set(on);
    },
  };
  return handles;
}

/** For a unit check: the MeshBuilder type stays referenced (geometry helpers return builders). */
export type { MeshBuilder };
