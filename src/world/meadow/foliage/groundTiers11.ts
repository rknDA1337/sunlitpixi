import { BatchedMesh3D, Matrix4, RenderPassBit, type Container3D, type Geometry3D, type ShaderBit } from '@pixi/3d';
import type { ToonMaterial } from '@pixi/3d/extras';
import { MeshBuilder, makeRng, type RGBA, type Rng } from '../../../geometry/kit/index.ts';
import { CAMERA_BUS } from '../../../director/cameraBus';
import { MF_BINDINGS, meadowFieldSampleBit } from '../../../fx/gpuSim/meadowFieldWgsl';
import { inkMaskBit, registerInkMaskMaterial } from '../../../look/inkMask';
import { registerLookTicker } from '../../../look/lookClock';
import { makeToon } from '../../../look/materials';
import { PERF15 } from '../../../look/perf15Flag';
import { SLICE } from '../../../look/pbr/sliceFlag';
import { sliceGrassBits, writeSliceGrass } from '../../../look/pbr/sliceGrass';
import { registerFoliageSync } from './foliageLodSync';
import {
  G11_HERO_CELL,
  G11_HERO_N,
  G11_MAP_ORIGIN,
  computeGroundTiers11Buffers,
  type GroundTiers11Buffers,
} from './groundCoverBuffers';
import { addBlade, buildFlowerTuft, ramp } from './groundCoverGeometry';
import { meadowGrassBit } from './meadowGrassBit';
import { GREEN } from './meadowPatches';
import { G11_MID_FADE, SIM2A, SIM2A_BAND, SIM2A_FILL, SIM2A_MID_FADE, SIM2A_NEAR, SIM2A_TINT, SIM2A_WAVE, sim2aFillBit, sim2aWaveBit } from './sim2aMeadow';

/**
 * ground-11 (Team A.2, WP-2B step 2): tiered meadow ground cover (`?ground11=0` restores legacy ground cover).
 * Built once from MeadowGroundCover (one hook): zero CPU per frame except one uniform copy.
 *
 * - Lawn map: the old far tufts (MeadowGroundCover section 12: a jittered 0.72 m grid over every lawn cell that passed
 *   all the site masks: stream, crags, walls, clearings, curbs, rim rocks) splat into a 0.5 m grid (cover + patch
 *   tint), blurred. The tiers place from it, so they inherit every mask without re-running the masks.
 * - Tier 1 mid (12-50 m): full clumps on a 0.66 m jittered grid, fading in under the old clumps.
 * - Tier 2 far carpet (40-175 m): broad 1.4 m tuft strips on a 1.15 m grid, full height (the old clumps flatten to
 *   half height past 36 m), growing with distance so the aerial hills read as a grass carpet, not a bald dome.
 *   Under the flag the old far tufts (34-75 m) are hidden: the mid and far tiers own the lawn past ~15 m.
 * - The field (sim-10's MeadowFieldSim, frozen contract v1): ground11FieldBit adds the field bend f.xy (snails, the
 *   camera wake, swipes) and the field gust beyond today's front (max(today, f.z)) to every ground-cover clump, the old
 *   batch included, plus a pale sheen where the field gust cells and the disturbance pass.
 * One material for the tiers (makeToon 'grass' + ground11PlaceBit + meadowGrassBit + the slice bits), one geometry
 * per tier (one draw each), no shadow pass, culled on the GPU.
 */
const q: URLSearchParams | null = typeof location === 'undefined' ? null : new URLSearchParams(location.search);
export const GROUND11 = {
  /** Default ON with the slice (`?ground11=0` = legacy ground cover). */
  on: SLICE.on && q?.get('ground11') !== '0',
};

/**
 * MeadowFieldSim is loaded with a dynamic import, never a static one: GpuSimScheduler imports groundCoverLodEye from
 * MeadowGroundCover, so a static MeadowGroundCover -> ... -> MeadowFieldSim edge closes a cycle and MeadowFieldSim
 * reads GPU_SIM before it exists (boot break 15:09). The module is already loaded by the world build in practice.
 */
type FieldApi = { bindMeadowField(m: never): void; FIELD_ON: boolean };
let fieldApi: FieldApi | null = null;
const fieldReady: Promise<void> | null = GROUND11.on
  ? import('../../../fx/gpuSim/MeadowFieldSim').then((m) => {
      fieldApi = m as unknown as FieldApi;
    })
  : null;

/** The meadow field runs (MeadowFieldSim FIELD_ON). */
export function g11FieldOn(): boolean {
  return fieldApi ? fieldApi.FIELD_ON : (globalThis as { __sunlitField?: { on?: boolean } }).__sunlitField?.on === true;
}

/** bindMeadowField(material), now or as soon as the field module has loaded. */
export function g11BindField(material: unknown): void {
  if (fieldApi) fieldApi.bindMeadowField(material as never);
  else void fieldReady?.then(() => fieldApi?.bindMeadowField(material as never));
}

/** Per-instance fade and look (vertex, BEFORE meadowGrassBit: it scales the local position about the clump origin). */
export const ground11PlaceBit: ShaderBit = {
  name: 'ground11Place',
  bindings: { instance: { g11Fade: 'vec4<f32>', g11Look: 'vec4<f32>' }, material: { g11Hero: 'vec4<f32>' } },
  gpu: {
    vertex: {
      beforeTransform: /* wgsl */ `
  var g11Dead = false;
  {
    let g11O = modelMatrix[3].xyz;
    let g11D = distance(camera.uCameraPosition.xyz, g11O);
    let g11F = instance.g11Fade;
    var g11K = smoothstep(g11F.x, g11F.y, g11D) * (1.0 - smoothstep(g11F.z, g11F.w, g11D));
    // hero slots (g11Look.w = 1) shrink away as the eye rises over them (g11Hero.x, set on the CPU per frame)
    g11K = g11K * mix(1.0, material.g11Hero.x, instance.g11Look.w);
    if (material.inkMask.x > 0.0 || material.inkMask.y < 1.19) {
      g11K = g11K * mix(1.0, instance.g11Look.z, inkMaskAt(g11O));
    }
    if (g11K <= 0.0001) {
      g11Dead = true;
      position = vec4<f32>(0.0, 0.0, 0.0, position.w);
    } else {
      // meadowGrassBit halves grass height 10-36 m (mgFlat); g11Look.x undoes that share
      let g11Flat = mix(1.0, 0.5, smoothstep(10.0, 36.0, g11D) * step(instance.mgParam.w, 1.5));
      let g11Grow = 1.0 + instance.g11Look.y * max(g11D - 40.0, 0.0) * 0.01;
      let g11Kx = g11K * g11Grow;
      let g11Ky = g11K * g11Grow * mix(1.0, 1.0 / g11Flat, instance.g11Look.x);
      position = vec4<f32>(position.x * g11Kx, position.y * g11Ky, position.z * g11Kx, position.w);
    }
  }
`,
      afterTransform: /* wgsl */ `
  if (g11Dead) {
    clipPosition = vec4<f32>(2.0, 2.0, 2.0, 1.0);
  }
`,
    },
  },
};

/**
 * The meadow field on a ground-cover material (AFTER meadowGrassBit: reads its mgOrigin local and its uniforms).
 * g11Fld = (bend gain, gust gain, gust sheen, disturbance sheen); all 0 = off.
 */
export const ground11FieldBit: ShaderBit = {
  name: 'ground11Field',
  requires: [meadowFieldSampleBit],
  textures: ['meadowField'],
  bindings: { material: { ...MF_BINDINGS, g11Fld: 'vec4<f32>' } },
  gpu: {
    vertex: {
      afterTransform: /* wgsl */ `
  if (mgK > 0.0001) {
    let g11Hgt = max(worldPosition.y - mgOrigin.y, 0.0);
    let g11W = g11Hgt * clamp(uv.y, 0.0, 1.0);
    if (g11W > 0.0001) {
      let g11Fv = mfSample(mgOrigin.xz);
      let g11Dir = material.mgWind.xy;
      let g11Today = mgGustAt(mgOrigin.xz, g11Dir, material.mgWind.z);
      var g11Off = g11Dir * (max(g11Fv.z - g11Today, 0.0) * material.g11Fld.y * material.mgLook.w * instance.mgParam.y * g11W);
      g11Off += g11Fv.xy * (material.g11Fld.x * g11W);
      let g11L = length(g11Off);
      let g11Drop = min(g11L * g11L / max(2.0 * g11Hgt, 0.04), g11Hgt * 0.7);
      worldPosition = vec4<f32>(worldPosition.x + g11Off.x, worldPosition.y - g11Drop, worldPosition.z + g11Off.y, worldPosition.w);
      clipPosition = camera.uViewProjectionMatrix * worldPosition;
    }
  }
`,
    },
    fragment: {
      material: /* wgsl */ `
  {
    let g11Fq = mfSample(input.vPosition.xz);
    let g11V = clamp(input.vUV.y, 0.0, 1.0);
    let g11Gd = dot(input.vPosition.xz, material.mgWind.xy) - material.mgWind.z;
    let g11Today = exp(-(g11Gd * g11Gd) / 110.0);
    var g11S = clamp(max(g11Fq.z - g11Today, 0.0) * material.g11Fld.z + g11Fq.w * material.g11Fld.w, 0.0, 1.0);
    g11S = g11S * smoothstep(0.15, 0.9, g11V) * step(instance.mgParam.w, 2.5);
    if (material.inkMask.x > 0.0 || material.inkMask.y < 1.19) {
      g11S = g11S * (1.0 - inkMaskAt(input.vPosition));
    }
    albedo = mix(albedo, material.mgGust.rgb * (0.85 + 0.3 * g11V), g11S * 0.6) * (1.0 + 0.15 * g11S);
  }
`,
    },
  },
};

/** Field gains for ground11FieldBit (bend, gust, gust sheen, disturbance sheen). */
export const G11_FIELD = [1.3, 1.5, 0.45, 0.35];

/** Visible old far tufts (x, z, linear tint r, g, b), collected by MeadowGroundCover before it hides them. */
export interface LawnSamples {
  x: ArrayLike<number>;
  z: ArrayLike<number>;
  r: ArrayLike<number>;
  g: ArrayLike<number>;
  b: ArrayLike<number>;
}

// ---------------------------------------------------------------------------------------------------------------
// Geometry (meadowGrassBit contract: uv.y 0 root .. 1 tip, linear vertex colours, clump normals)

const mix4 = (a: readonly number[], b: readonly number[], t: number): RGBA => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t, 1];
const sc4 = (a: readonly number[], s: number): RGBA => [a[0] * s, a[1] * s, a[2] * s, 1];

/**
 * The lush blade ramp (groundCoverGeometry buildLushClump): dark roots, sunny tips. `lift` 0..1 lightens the root and
 * body (mid / far tiers: they cover the bright painted terrain, so a dark ramp darkens the whole lawn).
 */
function bladeRamp(r: Rng, out: number, lift = 0): (t: number) => RGBA {
  const value = r.range(0.86, 1.1) * (0.9 + 0.12 * out);
  const sunny = r.chance(0.5 + 0.3 * out + 0.2 * lift);
  const top = sunny ? mix4(GREEN.light, GREEN.tip, r.range(0.5, 0.95)) : mix4(GREEN.mid, GREEN.light, r.range(0.6, 1));
  return ramp([
    [0, sc4(mix4(GREEN.deep, GREEN.mid, 0.6 * lift), 0.34 + 0.4 * lift)],
    [0.2, sc4(mix4(GREEN.deep, GREEN.mid, 0.7 * lift), (0.8 + 0.15 * lift) * value)],
    [0.5, sc4(mix4(GREEN.deep, GREEN.mid, 0.8 + 0.2 * lift), value)],
    [0.8, sc4(mix4(GREEN.mid, top, 0.65 + 0.2 * lift), value)],
    [1, sc4(top, value * 1.04)],
  ]);
}

/** Mid clump: buildLushClump's fountain with the lifted ramp. */
function buildMidClump(seed: number): MeshBuilder {
  const r = makeRng(seed);
  const b = new MeshBuilder();
  const n = 13, H = 0.5, spread = 0.22;
  for (let i = 0; i < n; i++) {
    const a = (i / n) * Math.PI * 2 + r.spread(0.35);
    const rr = spread * Math.sqrt(r.range(0.04, 1));
    const out = rr / spread;
    addBlade(b, {
      x: Math.cos(a) * rr,
      z: Math.sin(a) * rr,
      h: H * (1.05 - 0.38 * out) * r.range(0.72, 1.12),
      w: r.range(0.036, 0.058),
      lean: 0.18 + 0.55 * out + r.range(0, 0.22),
      dir: a + r.spread(0.5),
      twist: r.spread(0.5),
      segs: 3,
      color: bladeRamp(r, out, 0.6),
    });
  }
  return b;
}

/** Far carpet strip: 11 broad blades along a 1.4 m x 0.55 m patch (one draw for the whole tier). */
function buildCarpetStrip(seed: number): MeshBuilder {
  const r = makeRng(seed);
  const b = new MeshBuilder();
  const n = 11;
  for (let i = 0; i < n; i++) {
    const u = (i + r.range(0.15, 0.85)) / n;
    const out = Math.min(1, Math.abs(u - 0.5) * 2);
    addBlade(b, {
      x: (u - 0.5) * 1.4,
      z: r.spread(0.27),
      h: 0.5 * (1 - 0.3 * out) * r.range(0.7, 1.1),
      w: r.range(0.055, 0.09),
      lean: 0.2 + r.range(0, 0.45),
      dir: r.range(0, Math.PI * 2),
      twist: r.spread(0.5),
      segs: 2,
      color: bladeRamp(r, out, 0.85),
      radial: 0.4,
    });
  }
  return b;
}

/** Hero blade clump: 8 slim, strongly curved blades (4 segments) for the near ring. */
function buildHeroClump(seed: number): MeshBuilder {
  const r = makeRng(seed);
  const b = new MeshBuilder();
  const n = 8;
  for (let i = 0; i < n; i++) {
    const a = (i / n) * Math.PI * 2 + r.spread(0.4);
    const rr = 0.09 * Math.sqrt(r.range(0.05, 1));
    const out = rr / 0.09;
    addBlade(b, {
      x: Math.cos(a) * rr,
      z: Math.sin(a) * rr,
      h: 0.62 * (1.05 - 0.3 * out) * r.range(0.6, 1.15),
      w: r.range(0.02, 0.034),
      lean: 0.3 + 0.5 * out + r.range(0, 0.25),
      dir: a + r.spread(0.6),
      twist: r.spread(0.6),
      segs: 4,
      color: bladeRamp(r, out),
    });
  }
  return b;
}

/** Hero wildflowers: a poppy tuft and a buttercup tuft side by side (one geometry: one draw). */
function buildHeroFlowers(seed: number): MeshBuilder {
  const b = new MeshBuilder();
  b.append(buildFlowerTuft(seed, 'poppy'), { position: [0.09, 0, 0.02] });
  b.append(buildFlowerTuft(seed + 7, 'buttercup'), { position: [-0.1, 0, -0.05], rotation: [0, 1.9, 0] });
  return b;
}

// ---------------------------------------------------------------------------------------------------------------

export interface GroundTiers11 {
  material: ToonMaterial;
  /** Mid + far tiers. */
  batch: BatchedMesh3D;
  /** Hero tier (its own batch: hidden once the eye is ~9 m over the hero grass, so aerial views skip its vertices). */
  heroBatch: BatchedMesh3D | null;
  /** Debug: hero shrink factor, eye height over the hero grass in reach (Infinity = none in reach), batch visible. */
  heroState(): { k: number; h: number; visible: boolean };
  counts: Record<string, number>;
  /** Copy the per-frame wind / parting uniforms from the old ground-cover material (after it wrote them). */
  sync(main: ToonMaterial): void;
  set(on: boolean): void;
  /** (sim2-a) in-page A/B of the pass-2 fill + waves (no-op without `?sim2a=1`). */
  setSim2a(on: boolean): void;
}

/** Dynamic material data meadowGrassBit reads (written by MeadowGroundCover every frame). */
const DYNAMIC = ['mgWind', 'mgPlayer', 'mgSnail0', 'mgSnail1', 'mgSnail2', 'mgSnail3', 'mgSwipe', 'mgSwipe2'];

export function buildGroundTiers11(
  root: Container3D,
  main: ToonMaterial,
  lawn: LawnSamples,
  lodEye: { eye: { x: number; y: number; z: number } | null },
  /** MeadowGroundCover flowerNear (index of a placed flower within r m, or -1) */
  flowerNear?: (x: number, z: number, r: number) => number,
  precomputed?: GroundTiers11Buffers | null,
): GroundTiers11 {
  const t0 = performance.now();
  const data = precomputed ?? computeGroundTiers11Buffers(lawn, flowerNear, SIM2A.on, PERF15.foliageLod);
  const counts: Record<string, number> = { ...data.counts };

  const carpet = buildCarpetStrip(11071).toGeometry();
  const midClump = buildMidClump(11031).toGeometry();
  const hasHero = (data.counts.hero ?? 0) > 0 || (data.counts.heroFlower ?? 0) > 0;
  const heroGeo = hasHero ? buildHeroClump(11011).toGeometry() : midClump;
  const flowerGeo = hasHero ? buildHeroFlowers(11021).toGeometry() : midClump;
  const geos: readonly Geometry3D[] = [midClump, carpet, heroGeo, flowerGeo];

  const heroTop = data.heroTop;
  const HERO_REACH = 18.5;
  const heroEyeHeight = (ex: number, ey: number, ez: number): number => {
    const r = Math.ceil(HERO_REACH / G11_HERO_CELL) + 1;
    const cx = Math.floor((ex - G11_MAP_ORIGIN) / G11_HERO_CELL);
    const cz = Math.floor((ez - G11_MAP_ORIGIN) / G11_HERO_CELL);
    const lim = (HERO_REACH + G11_HERO_CELL * 1.5) * (HERO_REACH + G11_HERO_CELL * 1.5);
    let top = -1e9;
    for (let dz = -r; dz <= r; dz++) {
      const z = cz + dz;
      if (z < 0 || z >= G11_HERO_N) continue;
      for (let dx = -r; dx <= r; dx++) {
        const x = cx + dx;
        if (x < 0 || x >= G11_HERO_N || (dx * dx + dz * dz) * G11_HERO_CELL * G11_HERO_CELL > lim) continue;
        const t = heroTop[z * G11_HERO_N + x];
        if (t > top) top = t;
      }
    }
    return top > -1e8 ? ey - top : Infinity;
  };

  // --- Material: the old ground-cover look (same bits), its own LOD and fade ---
  const sliceGrass = sliceGrassBits();
  const material = makeToon('grass', {
    vertexColors: true,
    doubleSided: true,
    // (sim2-a) the fill and wave bits only with `?sim2a=1` (without it the shader string is ground-11's)
    extraBits: SIM2A.on
      ? [ground11PlaceBit, sim2aFillBit, meadowGrassBit, inkMaskBit, ...sliceGrass.extra, ground11FieldBit, ...(SIM2A.wave ? [sim2aWaveBit] : [])]
      : [ground11PlaceBit, meadowGrassBit, inkMaskBit, ...sliceGrass.extra, ground11FieldBit],
    postBits: sliceGrass.post,
    rimIntensity: 0,
    cloudShadows: 0.6,
    label: 'ground11-tiers',
  });
  const md = material.data as Record<string, unknown>;
  const sd = main.data as Record<string, unknown>;
  // copy only the uniforms the shared bits declare (the data object's own keys are its internal buffers)
  const names = new Set<string>();
  for (const b of [meadowGrassBit, ...sliceGrass.extra, ...sliceGrass.post]) for (const k of Object.keys(b.bindings?.material ?? {})) names.add(k);
  names.delete('mgLod');
  for (const k of names) {
    const v = sd[k] as ArrayLike<number> | undefined;
    if (v && typeof v.length === 'number') md[k] = Array.from(v);
  }
  if (SLICE.on) {
    const prev = (globalThis as { __sliceGrassMat?: unknown }).__sliceGrassMat;
    writeSliceGrass(material as never);
    (globalThis as { __sliceGrassMat?: unknown }).__sliceGrassMat = prev;
  }
  // meadowGrassBit never fades these slots (ground11PlaceBit does). The far colour mix starts a little later than
  // the old clumps (22-55 m) so the mid tier keeps its blade ramp; past ~70 m the carpet takes the bright painted
  // patch colour (the swathes the aerial view reads by), not the dark root ramp.
  md.mgLod = [10000, 10000, 26, 72];
  md.g11Fld = [...G11_FIELD];
  if (SIM2A.on) {
    md.s2Fill = [...SIM2A_FILL];
    if (SIM2A.wave) {
      md.s2Wave = [...SIM2A_WAVE];
      md.s2Band = [...SIM2A_BAND];
      md.s2Tint = [...SIM2A_TINT];
      md.s2Near = [...SIM2A_NEAR];
    }
  }
  g11BindField(material);
  registerInkMaskMaterial(material);

  md.g11Hero = [1, 0, 0, 0];

  const m = new Matrix4();
  let currentMidFade: readonly [number, number, number, number] = SIM2A.on ? SIM2A_MID_FADE : G11_MID_FADE;
  interface TierChunk {
    batch: BatchedMesh3D | null;
    start: number;
    end: number;
    label: string;
    isMid: boolean;
    count: number;
    minX: number;
    maxX: number;
    minY: number;
    maxY: number;
    minZ: number;
    maxZ: number;
  }
  const ensureBatch = (c: TierChunk): BatchedMesh3D => {
    if (c.batch) return c.batch;
    const b = new BatchedMesh3D({
      size: Math.max(1, c.count),
      cull: 'gpu',
      instanceData: {
        mgTint: { value: [0.1, 0.45, 0.06, 0], type: 'vec4<f32>' },
        mgParam: { value: [0.5, 1, 1, 0], type: 'vec4<f32>' },
        g11Fade: { value: [-2, -1, 1e4, 2e4], type: 'vec4<f32>' },
        g11Look: { value: [0, 0, 1, 0], type: 'vec4<f32>' },
      },
      label: c.label,
      parent: root,
    });
    const dX = data.x, dY = data.y, dZ = data.z;
    const dGeo = data.geoKind, dSc = data.scale, dSy = data.sy, dRot = data.rot;
    const dTint = data.tint, dParam = data.param, dFade = data.fade, dLook = data.look;
    for (let i = 0, src = c.start; src < c.end; i++, src++) {
      const sc = dSc[src];
      b.setGeometryAt(i, geos[dGeo[src]]);
      b.setMaterialAt(i, material);
      m.makeRotationY(dRot[src]);
      m.scale({ x: sc, y: sc * dSy[src], z: sc });
      m.setPosition({ x: dX[src], y: dY[src], z: dZ[src] });
      b.setMatrixAt(i, m);
      const s4 = src * 4;
      b.setInstanceDataAt(i, 'mgTint', dTint[s4], dTint[s4 + 1], dTint[s4 + 2], dTint[s4 + 3]);
      b.setInstanceDataAt(i, 'mgParam', dParam[s4], dParam[s4 + 1], dParam[s4 + 2], dParam[s4 + 3]);
      if (c.isMid) b.setInstanceDataAt(i, 'g11Fade', ...currentMidFade);
      else b.setInstanceDataAt(i, 'g11Fade', dFade[s4], dFade[s4 + 1], dFade[s4 + 2], dFade[s4 + 3]);
      b.setInstanceDataAt(i, 'g11Look', dLook[s4], dLook[s4 + 1], dLook[s4 + 2], dLook[s4 + 3]);
      b.setPassesAt(i, RenderPassBit.OPAQUE);
    }
    b.instanceData.update();
    c.batch = b;
    return b;
  };
  const midChunks: TierChunk[] = [];
  const farChunks: TierChunk[] = [];
  const heroChunks: TierChunk[] = [];
  for (let i = 0; i < data.chunks.length; i++) {
    const d = data.chunks[i];
    const chunk: TierChunk = {
      batch: null,
      start: d.start,
      end: d.end,
      label: d.label,
      isMid: d.isMid,
      count: d.end - d.start,
      minX: d.minX,
      maxX: d.maxX,
      minY: d.minY,
      maxY: d.maxY,
      minZ: d.minZ,
      maxZ: d.maxZ,
    };
    if (d.tier === 0) midChunks.push(chunk);
    else if (d.tier === 1) farChunks.push(chunk);
    else heroChunks.push(chunk);
  }
  counts.fieldOn = g11FieldOn() ? 1 : 0;

  const dist2ToBoxXZ = (x: number, z: number, c: TierChunk): number => {
    const dx = x < c.minX ? c.minX - x : x > c.maxX ? x - c.maxX : 0;
    const dz = z < c.minZ ? c.minZ - z : z > c.maxZ ? z - c.maxZ : 0;
    return dx * dx + dz * dz;
  };
  const maxDist2ToBoxXZ = (x: number, z: number, c: TierChunk): number => {
    const dx = Math.max(Math.abs(x - c.minX), Math.abs(x - c.maxX));
    const dz = Math.max(Math.abs(z - c.minZ), Math.abs(z - c.maxZ));
    return dx * dx + dz * dz;
  };

  // the meadow draws every frame; hide while the camera is in the dungeon unless the exit portal shows the meadow.
  // The hero batch: shrink 6.5-9 m eye height over the hero grass in reach (smooth, with its 13-18 m distance fade),
  // hidden past 9 m. The eye is the exit-portal feed camera while the portal shows the meadow.
  const HERO_H0 = 6.5;
  const HERO_H1 = 9;
  const HERO_R2 = 19 * 19;
  const MID_R2 = 51.5 * 51.5;
  const FAR_IN2 = 38.5 * 38.5;
  const FAR_OUT2 = 177 * 177;

  counts.buildMs = Math.round(performance.now() - t0);

  let enabled = true;
  let heroK = 1;
  let heroH = 0;
  let heroAnyVisible = heroChunks.length > 0;
  const apply = () => {
    const meadow = enabled && (CAMERA_BUS.pos[1] > -40 || lodEye.eye !== null);
    const e = lodEye.eye;
    const ex = e ? e.x : CAMERA_BUS.pos[0];
    const ey = e ? e.y : CAMERA_BUS.pos[1];
    const ez = e ? e.z : CAMERA_BUS.pos[2];
    const fx = CAMERA_BUS.fwd[0];
    const fy = CAMERA_BUS.fwd[1];
    const fz = CAMERA_BUS.fwd[2];
    const frustumCull = PERF15.foliageLod && e === null;
    // Conservative half-cone angle covering 16:9 horizontal + vertical diagonal corners plus a safety margin.
    const halfCone = Math.min(Math.PI * 0.48, Math.atan(2.2 * Math.tan((Math.max(CAMERA_BUS.fovDeg, 62) * 0.5 * Math.PI) / 180)));
    const cosCone = Math.cos(halfCone);
    const chunkInCone = (c: TierChunk): boolean => {
      if (!frustumCull) return true;
      const cx = (c.minX + c.maxX) * 0.5 - ex;
      const cy = (c.minY + c.maxY) * 0.5 + 0.5 - ey;
      const cz = (c.minZ + c.maxZ) * 0.5 - ez;
      const hx = (c.maxX - c.minX) * 0.5;
      const hy = (c.maxY - c.minY) * 0.5 + 1.0;
      const hz = (c.maxZ - c.minZ) * 0.5;
      const r = Math.hypot(hx, hy, hz) + 2.0;
      const d2 = cx * cx + cy * cy + cz * cz;
      if (d2 <= r * r) return true;
      const proj = cx * fx + cy * fy + cz * fz;
      return proj >= Math.sqrt(d2) * cosCone - r;
    };
    for (let i = 0; i < midChunks.length; i++) {
      const c = midChunks[i];
      const vis = meadow && dist2ToBoxXZ(ex, ez, c) < MID_R2 && chunkInCone(c);
      if (vis) {
        const b = c.batch ?? ensureBatch(c);
        b.visible = true;
      } else if (c.batch) {
        c.batch.visible = false;
      }
    }
    for (let i = 0; i < farChunks.length; i++) {
      const c = farChunks[i];
      const dyMin = ey < c.minY ? c.minY - ey : ey > c.maxY ? ey - c.maxY : 0;
      const vis = meadow && dist2ToBoxXZ(ex, ez, c) < FAR_OUT2 && maxDist2ToBoxXZ(ex, ez, c) + dyMin * dyMin > FAR_IN2 && chunkInCone(c);
      if (vis) {
        const b = c.batch ?? ensureBatch(c);
        b.visible = true;
      } else if (c.batch) {
        c.batch.visible = false;
      }
    }
    if (!heroChunks.length) return;
    heroH = heroEyeHeight(ex, ey, ez);
    const t = Math.min(1, Math.max(0, (heroH - HERO_H0) / (HERO_H1 - HERO_H0)));
    const k = 1 - t * t * (3 - 2 * t);
    if (k !== heroK) {
      heroK = k;
      (md.g11Hero as Float32Array)[0] = k;
      material.update();
    }
    const heroOn = meadow && k > 0;
    let anyVis = false;
    for (let i = 0; i < heroChunks.length; i++) {
      const c = heroChunks[i];
      const v = heroOn && dist2ToBoxXZ(ex, ez, c) < HERO_R2 && chunkInCone(c);
      if (v) {
        const b = c.batch ?? ensureBatch(c);
        b.visible = true;
        anyVis = true;
      } else if (c.batch) {
        c.batch.visible = false;
      }
    }
    heroAnyVisible = anyVis;
  };
  registerLookTicker(apply);
  const allChunks = [...midChunks, ...heroChunks, ...farChunks];
  let hydrateCursor = 0;
  registerFoliageSync(apply, (budget: number) => {
    let built = 0;
    while (hydrateCursor < allChunks.length && built < budget) {
      const c = allChunks[hydrateCursor++];
      if (!c.batch) {
        ensureBatch(c).visible = false;
        built++;
      }
    }
    return allChunks.length - hydrateCursor;
  });

  return {
    material,
    get batch() {
      const c = midChunks[0] ?? farChunks[0];
      return ensureBatch(c);
    },
    get heroBatch() {
      return heroChunks[0] ? ensureBatch(heroChunks[0]) : null;
    },
    heroState: () => ({ k: heroK, h: heroH, visible: heroAnyVisible }),
    counts,
    sync(mainMat: ToonMaterial) {
      const src = mainMat.data as Record<string, unknown>;
      for (const k of DYNAMIC) {
        const s = src[k] as ArrayLike<number> | undefined;
        const d = md[k] as number[] | Float32Array | undefined;
        if (!s || !d) continue;
        for (let j = 0; j < s.length; j++) d[j] = s[j];
      }
      material.update();
    },
    set(on: boolean) {
      enabled = on;
      apply();
    },
    setSim2a(on: boolean) {
      if (!SIM2A.on) return;
      const f = md.s2Fill as Float32Array;
      const w = md.s2Wave as Float32Array | undefined;
      for (let k = 0; k < 4; k++) {
        f[k] = on ? SIM2A_FILL[k] : k < 2 ? 0 : SIM2A_FILL[k];
        if (w) w[k] = on ? SIM2A_WAVE[k] : 0;
      }
      material.update();
      currentMidFade = on ? SIM2A_MID_FADE : G11_MID_FADE;
      for (const c of midChunks) {
        if (!c.batch) continue;
        for (let i = 0; i < c.count; i++) c.batch.setInstanceDataAt(i, 'g11Fade', ...currentMidFade);
        c.batch.instanceData.update();
      }
    },
  };
}
