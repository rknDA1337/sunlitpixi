import { Container3D, FlatMaterial, Geometry3D, Mesh3D } from '@pixi/3d';
import { Texture, TextureSource } from 'pixi.js';
import { CAMERA_BUS } from '../../../director/cameraBus';
import { GPU_SIM } from '../../../fx/gpuSim/GpuSimScheduler';
import { DriftParticlesPass, type DriftStats, type DriftWorld } from '../../../fx/gpuSim/particlesDrift';
import { DRIFT_CLOCKS, DRIFT_PATCHES, DRIFT_SURF_RES, DRIFT_TREES, DRIFT_W, driftBounds } from '../../../fx/gpuSim/particlesDriftWgsl';
import { tickOf } from '../../../fx/gpuSim/types';
import { findSun, sunShadowSlot } from '../../../look/gi/giSun';
import { inkMaskBit, registerInkMaskMaterial } from '../../../look/inkMask';
import { DOF_STATE } from '../../../look/post/dofFocus';
import { getLookTime } from '../../../look/lookClock';
import { CLOUD_DRIFT } from '../../../look/materials';
import { SLICE } from '../../../look/pbr/sliceFlag';
import { sampleCliffDrop, sampleMeadowHeight, samplePathFactor } from '../../Heightfield';
import { dandelionClockSites, setDandelionAmbientCap } from '../foliage/dandelionSeeds';
import { flowerClassAt, flowerNear } from '../foliage/MeadowGroundCover';
import { TREE_SITES } from '../layout';
import { buildCourse, insideRim } from '../stream/course';
import { getForestTrees, siteGroundY } from '../trees/forest';
import { WIND } from '../wind';
import { DRIFT_FLAG } from './driftFlag';
import { gpuDriftBit } from './gpuDriftBit';

/**
 * drift-10 (WP-2D.1, Neon r1): the GPU drift particles of the meadow, default ON in the slice (`?gpuDrift=0` off).
 * Sunlit pollen, falling leaves and flower petals (fluff = step 2) in ONE compute pass on sim-10's scheduler (phase 2,
 * scene clock) and ONE FlatMaterial draw. Tiers `?gpuDriftTier=10|16|24` (k particles, 16 default). Dev:
 * `?gpuDriftDbg=1` (class colours, fixed size), `?gpuDriftOnly=k` (class k only: 0 pollen, 1 leaves, 2 petals,
 * 3 fluff). `?gpuSim=0` or `?slice=0` = off. Fails closed: a compile or validation error logs one warning, hides the
 * draw and gives the CPU pollen back. Preset 3 (Ink Sketchbook): no dispatch, no draw.
 *
 * The builder owns the display textures, the draw and the per-frame uniforms (its own prerender hook); the pass
 * (src/fx/gpuSim/particlesDrift.ts) owns the compute side. The surface map, the crowns and the flower patches are
 * baked once at the pass's init (the world is built by then: the flower spots come from the ground cover).
 */

export interface GpuDriftHandle {
  readonly pass: DriftParticlesPass;
  readonly mesh: Mesh3D;
  status(): 'pending' | 'ready' | 'failed';
}

/** The meadow field footprint (MeadowFieldSim: origin (-70, -70), 140 m); the surface map shares it. */
const FIELD = { x0: -70, z0: -70, span: 140 } as const;
/** Draw bounds: the rest positions are the corners of this box (the vertex stage places every quad). */
const BOX = { x: [-75, 75], y: [-20, 32], z: [-75, 75] } as const;

type PixiRenderer = { name?: string; runners?: Record<string, { add(o: object): void; remove(o: object): void }> };
type SunlitG = {
  __sunlit?: { engine?: { app?: { renderer?: PixiRenderer } }; inkFilter?: { activePresetId?: number } };
  __sunlitSlice?: { air?: AirLive };
  __sunlitDrift?: unknown;
};
/** The live fields of light-10's AIR_LOOK this file reads (meadowAir.ts; not imported, so no module coupling). */
type AirLive = {
  cloud?: number;
  dapple?: number;
  dappleFreq?: number;
  dappleSway?: number;
  dappleCliff?: number;
  pockets?: { c: number[]; r: number[] }[];
};
/** CPU ambient dandelion seeds kept while the GPU fluff runs (Neon r1 E step 2: 16 -> 6; bursts untouched). */
const CPU_SEEDS_WITH_FLUFF = 6;

const display = (label: string, h: number): TextureSource =>
  new TextureSource({
    width: DRIFT_W,
    height: h,
    resolution: 1,
    format: 'rgba16float',
    storage: true,
    scaleMode: 'nearest',
    addressMode: 'clamp-to-edge',
    autoGenerateMipmaps: false,
    autoGarbageCollect: false,
    label,
  } as ConstructorParameters<typeof TextureSource>[0]);

/** One quad per particle: uv.x = id + 0.25 + qx x 0.5, uv.y = qy; positions = box corners (bounds only). */
function quadGeometry(n: number): Geometry3D {
  const nv = n * 4;
  const pos = new Float32Array(nv * 3);
  const nrm = new Float32Array(nv * 3);
  const uv = new Float32Array(nv * 2);
  const idx = new Uint32Array(n * 6);
  for (let k = 0; k < n; k++) {
    for (let j = 0; j < 4; j++) {
      const v = k * 4 + j;
      const c = v % 8;
      pos[v * 3] = BOX.x[c & 1];
      pos[v * 3 + 1] = BOX.y[(c >> 1) & 1];
      pos[v * 3 + 2] = BOX.z[(c >> 2) & 1];
      nrm[v * 3 + 2] = 1;
      const qx = j === 1 || j === 2 ? 1 : 0;
      const qy = j >= 2 ? 1 : 0;
      uv[v * 2] = k + 0.25 + qx * 0.5;
      uv[v * 2 + 1] = qy;
    }
    const v0 = k * 4;
    idx.set([v0, v0 + 1, v0 + 2, v0, v0 + 2, v0 + 3], k * 6);
  }
  return new Geometry3D({ positions: pos, normals: nrm, uvs: uv, indices: idx });
}

/** The baked world facts (pass init): surface map, crowns, flower patches, dandelion clocks. */
function prepareWorld(): DriftWorld {
  const R = DRIFT_SURF_RES;
  const surf = new Float32Array(R * R * 4);
  const step = FIELD.span / (R - 1);
  // R surface y, A meadow mask (on the island, off the cliff drop); G B = 0 (no stream). With the fluff on, the path
  // reads 0.6 (turf-only fluff births ask > 0.7); off, the map is the step-1 map (a path texel by a mask-0 texel would
  // move the bilinear 0.05 / 0.1 / 0.2 tests at the island edge)
  const pathMark = DRIFT_FLAG.fluff;
  for (let j = 0; j < R; j++) {
    const z = FIELD.z0 + j * step;
    for (let i = 0; i < R; i++) {
      const x = FIELD.x0 + i * step;
      const o = (j * R + i) * 4;
      surf[o] = sampleMeadowHeight(x, z);
      const m = insideRim(x, z) && sampleCliffDrop(x, z) < 0.3 ? 1 : 0;
      surf[o + 3] = pathMark && m > 0 && samplePathFactor(x, z) > 0.2 ? 0.6 : m;
    }
  }
  // the stream: the water surface (ground + 0.05 m at the section centre) and its flow (tangent x 1.05 m/s)
  const course = buildCourse();
  for (const s of course.sections) {
    const half = s.w * 0.5;
    const wy = sampleMeadowHeight(s.x, s.z) + 0.05;
    const i0 = Math.max(0, Math.floor((s.x - half - FIELD.x0) / step));
    const i1 = Math.min(R - 1, Math.ceil((s.x + half - FIELD.x0) / step));
    const j0 = Math.max(0, Math.floor((s.z - half - FIELD.z0) / step));
    const j1 = Math.min(R - 1, Math.ceil((s.z + half - FIELD.z0) / step));
    for (let j = j0; j <= j1; j++) {
      const z = FIELD.z0 + j * step;
      for (let i = i0; i <= i1; i++) {
        const x = FIELD.x0 + i * step;
        if (Math.hypot(x - s.x, z - s.z) > half) continue;
        const o = (j * R + i) * 4;
        surf[o] = Math.max(surf[o], wy);
        surf[o + 1] = s.tx * 1.05;
        surf[o + 2] = s.tz * 1.05;
      }
    }
  }
  // crowns: (crown x, crown y, crown z, crown radius scale)
  const trees = new Float32Array(DRIFT_TREES * 4);
  const forestTrees = getForestTrees();
  const nTrees = Math.min(forestTrees.length > 0 ? forestTrees.length : TREE_SITES.length, DRIFT_TREES);
  if (forestTrees.length > 0) {
    for (let t = 0; t < nTrees; t++) {
      const tr = forestTrees[t];
      trees.set([tr.crownX, tr.crownY, tr.crownZ, Math.max(0.5, tr.crownRadiusXZ / 2.6)], t * 4);
    }
  } else {
    for (let t = 0; t < nTrees; t++) {
      const s = TREE_SITES[t];
      trees.set([s.x, siteGroundY(s) + 4.0 * s.scale, s.z, s.scale], t * 4);
    }
  }
  // flower patches: placed flowers on a 1 m grid, clustered into 6 m cells, the 64 densest (x, z, radius, species)
  const cells = new Map<number, { n: number; sx: number; sz: number; cls: number[] }>();
  for (let z = -62; z <= 62; z += 1) {
    for (let x = -62; x <= 62; x += 1) {
      const f = flowerNear(x, z, 0.71);
      if (f < 0) continue;
      const key = (Math.floor(x / 6) + 64) * 256 + (Math.floor(z / 6) + 64);
      let c = cells.get(key);
      if (!c) {
        c = { n: 0, sx: 0, sz: 0, cls: [0, 0, 0, 0] };
        cells.set(key, c);
      }
      c.n++;
      c.sx += x;
      c.sz += z;
      const k = flowerClassAt(f);
      if (k >= 0 && k < 4) c.cls[k]++;
    }
  }
  const top = [...cells.values()].filter((c) => c.n >= 3).sort((a, b) => b.n - a.n).slice(0, DRIFT_PATCHES);
  const patches = new Float32Array(DRIFT_PATCHES * 4);
  top.forEach((c, i) => {
    const sp = c.cls.indexOf(Math.max(...c.cls));
    patches.set([c.sx / c.n, c.sz / c.n, 4.5, sp], i * 4); // radius 4.5 m (Neon r2: no tight single-colour clumps)
  });
  // dandelion clocks (step 2 fluff): the clock centres FoliageBuilder gave the CPU seeds
  const sites = dandelionClockSites();
  const nClocks = Math.min(sites.length, DRIFT_CLOCKS);
  const clocks = new Float32Array(DRIFT_CLOCKS * 4);
  for (let i = 0; i < nClocks; i++) clocks.set([sites[i].x, sites[i].y, sites[i].z, 1], i * 4);
  return { surf, trees, nTrees, patches, nPatches: top.length, clocks, nClocks };
}

/**
 * Builds the GPU drift (null when the switch is off or the scheduler cannot run). `cpuShow(false)` hides the CPU
 * pollen once the pass exists; `cpuShow(true)` gives it back on a failure.
 */
export function buildGpuDrift(root: Container3D, cpuShow: (on: boolean) => void): GpuDriftHandle | null {
  if (!DRIFT_FLAG.on || !GPU_SIM.isEnabled()) return null;
  const n = Math.ceil(DRIFT_FLAG.count / DRIFT_W) * DRIFT_W;
  const h = n / DRIFT_W;
  const disp: [TextureSource, TextureSource] = [display('drift10Pos', h), display('drift10Vel', h)];
  const bounds = driftBounds(n);
  const g = globalThis as SunlitG;

  const mat = new FlatMaterial({
    alphaMode: 'blend',
    doubleSided: true,
    fog: false,
    extraBits: [gpuDriftBit, inkMaskBit],
    label: 'meadow-drift10',
  });
  mat.state.depthMask = false;
  mat.data.drTime = new Float32Array([0, 0, DRIFT_FLAG.dbg, DRIFT_FLAG.only]);
  mat.data.drAnchor = new Float32Array([0, 0, 0, 0]);
  mat.data.drCam = new Float32Array([0, 0, -1, 0]);
  mat.data.drSun = new Float32Array([-1, 1, 0, 0]);
  mat.data.drCl = new Float32Array([0, 0, CLOUD_DRIFT.scale, 0]);
  // step 2: light-10's canopy dapple (gain, frequency, sway, cliff-oak weight), the WIND it sways in (gust front,
  // breeze, wind dir x, z) and its pockets 0 and 3 (centre, radii)
  mat.data.drDp = new Float32Array([0, 0.7, 1, 0.5]);
  mat.data.drGw = new Float32Array([0, 0, WIND.dirX, WIND.dirZ]);
  mat.data.drP0c = new Float32Array([0, 0, 0, 0]);
  mat.data.drP0r = new Float32Array([0, 0, 0, 0]);
  mat.data.drP3c = new Float32Array([0, 0, 0, 0]);
  mat.data.drP3r = new Float32Array([0, 0, 0, 0]);
  // the lens (focus m, amount) and the debug shaft floor (z)
  mat.data.drDof = new Float32Array([10, 0, DRIFT_FLAG.shaftFloor, 0]);
  const textures = mat.textures as Record<string, Texture>;
  textures.drPos = new Texture({ source: disp[0], label: 'drift10Pos' });
  textures.drVel = new Texture({ source: disp[1], label: 'drift10Vel' });
  registerInkMaskMaterial(mat as never);
  const mesh = new Mesh3D({ geometry: quadGeometry(n), material: mat, castShadow: false, receiveShadow: false, label: 'meadow-drift10', parent: root });
  mesh.visible = false;

  const pass = new DriftParticlesPass(disp, {
    count: n,
    bounds,
    dbg: DRIFT_FLAG.dbg,
    fluff: DRIFT_FLAG.fluff,
    wake: DRIFT_FLAG.wake,
    crownR: DRIFT_FLAG.crownR,
    fieldBounds: new Float32Array([FIELD.x0, FIELD.z0, 1 / FIELD.span, 1 / FIELD.span]),
    prepare: prepareWorld,
  });
  let status: 'pending' | 'ready' | 'failed' = 'pending';
  const preset = (): number => g.__sunlit?.inkFilter?.activePresetId ?? 1;
  // zone gate (as the mist): the meadow root chain visible, or the exit portal feed drawing it; never in preset 3
  const portal = (): { feedOn?: () => boolean } | undefined => (globalThis as { __sunlitPortal?: { feedOn?: () => boolean } }).__sunlitPortal;
  const meadowActive = (): boolean => {
    for (let c: { visible: boolean; parent: unknown } | null = root; c; c = c.parent as typeof c) {
      if (!c.visible) return portal()?.feedOn?.() === true;
    }
    return true;
  };
  pass.activeFn = () => preset() !== 3 && meadowActive();
  let hook: { prerender: () => void } | null = null;
  let hookOn: PixiRenderer | null = null;
  const fail = (): void => {
    if (status === 'failed') return;
    status = 'failed';
    mesh.visible = false;
    pass.dispose();
    cpuShow(true);
    setDandelionAmbientCap(16);
    if (hook && hookOn?.runners?.prerender) hookOn.runners.prerender.remove(hook);
  };
  pass.disabledFn = fail;
  // shown once the pass exists: zero display texels draw as dead (collapsed) quads; the scheduler encodes the reset +
  // warm-up in its prerender before the first draw
  pass.readyFn = () => {
    if (status === 'failed') return;
    status = 'ready';
    // the CPU pollen and the CPU dandelion seed cap follow the draw's visibility each frame (frame(): preset 3 draws
    // no GPU drift, so the CPU ones stay as without gpuDrift)
  };
  pass.anchorFn = (x, y, z) => {
    const a = mat.data.drAnchor as Float32Array;
    a[0] = x;
    a[1] = y;
    a[2] = z;
    mat.update();
  };

  // per-frame uniforms: scene time (+ the fraction of a tick past the last step), camera forward + hero weight, the
  // sun's shadow slot, the drifting cloud shadow; the draw shows only while the pass is live
  const sun = findSun(root);
  const frame = (): void => {
    if (status === 'failed') return;
    const t = WIND.time;
    const dt = mat.data.drTime as Float32Array;
    dt[0] = t;
    dt[1] = Math.max(0, Math.min(1 / 60, t - tickOf(t) / 60));
    const cam = mat.data.drCam as Float32Array;
    const bus = CAMERA_BUS;
    cam[0] = bus.fwd[0];
    cam[1] = bus.fwd[1];
    cam[2] = bus.fwd[2];
    cam[3] = Math.max(bus.hero, bus.read);
    const ss = mat.data.drSun as Float32Array;
    ss[0] = sunShadowSlot(sun);
    ss[1] = SLICE.shadow ? 2 : 1;
    const lt = getLookTime();
    const cl = mat.data.drCl as Float32Array;
    cl[0] = lt * CLOUD_DRIFT.x;
    cl[1] = lt * CLOUD_DRIFT.z;
    cl[2] = CLOUD_DRIFT.scale;
    const air = g.__sunlitSlice?.air;
    cl[3] = air?.cloud ?? (SLICE.season === 'autumn' ? 0.52 : 0.58);
    // step 2: the canopy dapple, read live from light-10's air (gain 0 without light10Live=1: a no-op there)
    const dp = mat.data.drDp as Float32Array;
    dp[0] = DRIFT_FLAG.dapple ? (air?.dapple ?? 0) : 0;
    dp[1] = air?.dappleFreq ?? 0.7;
    dp[2] = air?.dappleSway ?? 1;
    dp[3] = air?.dappleCliff ?? 0.5;
    if (dp[0] > 0) {
      // meadowAir.ts sets its breeze from the look clock (the same t)
      const gw = mat.data.drGw as Float32Array;
      gw[0] = WIND.gustCoord;
      gw[1] = 0.25 * Math.sin(lt * 0.83) + 0.15 * Math.sin(lt * 1.91 + 1.3);
      gw[2] = WIND.dirX;
      gw[3] = WIND.dirZ;
    }
    // light-10's pockets 0 and 3 (the canopy shafts), bound every frame (Neon r3: step 1's sky gate and open-sun
    // throttle keep pollen in the shafts); a missing pocket: radii 0 (clamped to 1 cm in the shader) leave it out
    const pk = air?.pockets ?? [];
    const put = (key: string, v: number[] | undefined): void => {
      const a = mat.data[key] as Float32Array;
      if (v && v.length >= 3) a.set([v[0], v[1], v[2], 0]);
      else a.set([0, 0, 0, 0]);
    };
    put('drP0c', pk[0]?.c);
    put('drP0r', pk[0]?.r);
    put('drP3c', pk[3]?.c);
    put('drP3r', pk[3]?.r);
    // the lens (Neon r3): near pollen and fluff thin out inside the DoF's near blur (focus distance m, amount 0-1)
    const dof = mat.data.drDof as Float32Array;
    dof[0] = DOF_STATE.zf;
    dof[1] = DOF_STATE.amount;
    // the far CoC radius per diopter as a fraction of the screen height (dofEffect.ts: A / (4 tan(fovY / 2)) x the far
    // scale), times the amount: the shader fades motes that the far blur spreads into wide pale discs
    const tanH = Math.tan((Math.max(bus.fovDeg, 1) * Math.PI) / 360);
    dof[3] = DRIFT_FLAG.bokehFade ? ((DOF_STATE.aperture / (4 * tanH)) * DOF_STATE.farScale * DOF_STATE.amount) : 0;
    mat.update();
    mesh.visible = status === 'ready' && pass.created && preset() !== 3;
    // the CPU pollen gives way to the GPU drift only while it draws (cpuShow is a no-op when unchanged); so do 10 of
    // the 16 CPU ambient dandelion seeds while the GPU fluff draws
    cpuShow(!mesh.visible);
    setDandelionAmbientCap(mesh.visible && DRIFT_FLAG.fluff ? CPU_SEEDS_WITH_FLUFF : 16);
  };
  let tries = 0;
  const attach = (): void => {
    if (status === 'failed') return;
    const r = g.__sunlit?.engine?.app?.renderer;
    if (!r) {
      if (++tries < 1200) setTimeout(attach, 50);
      return;
    }
    if (r.name !== 'webgpu' || !r.runners?.prerender) {
      fail();
      return;
    }
    hook = { prerender: frame };
    hookOn = r;
    r.runners.prerender.add(hook);
    // register only now: the bake needs the whole world (the flower spots come from FoliageBuilder, built after the
    // meadow). The scheduler inits the pass (synchronous part) at once when its device is attached, else on attach.
    if (!GPU_SIM.register(pass)) fail();
  };
  setTimeout(attach, 0);

  const handle: GpuDriftHandle = { pass, mesh, status: () => status };
  g.__sunlitDrift = {
    ...handle,
    n,
    bounds,
    stats: (): DriftStats & { status: string; n: number; visible: boolean } => ({ ...pass.stats, status, n, visible: mesh.visible }),
  };
  return handle;
}
