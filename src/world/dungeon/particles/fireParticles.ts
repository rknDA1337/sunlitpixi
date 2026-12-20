import { FlatMaterial, Geometry3D, Mesh3D, type Container3D } from '@pixi/3d';
import { Texture, TextureSource } from 'pixi.js';
import { CAMERA_BUS } from '../../../director/cameraBus';
import { GPU_SIM } from '../../../fx/gpuSim/GpuSimScheduler';
import { FireParticlesPass, type FireStats } from '../../../fx/gpuSim/dungeonParticles';
import { FIRE_PARAM_FLOATS, FIRE_W, fireBounds } from '../../../fx/gpuSim/dungeonParticlesWgsl';
import { getBootPrecompileTier, isBootPrecompiling, isBootWarmupActive, registerBootPrecompileHook } from '../../../engine/bootCompile';
import { tickOf } from '../../../fx/gpuSim/types';
import { inkMaskBit, registerInkMaskMaterial } from '../../../look/inkMask';
import { DUNGEON_ORIGIN } from '../../DungeonWorld';
import { PORTAL_POS, sampleMeadowHeight } from '../../Heightfield';
import { PORTAL_ARCH, portalArchShape } from '../../meadow/landmarks/portalArchSpec';
import { WIND } from '../../meadow/wind';
import { NAVE_CENTER } from '../nave/NaveHall';
import { BAY_CENTERS, BAY_WALL_X } from '../nave/naveBays';
import { makeFireBit } from './fireBit';
import { DLIGHT13 } from '../dlight/dlightFlag';
import { FIRE13 } from './fireFlag';

/**
 * fire-13 (wave 13, owner plan WP-2D.3): the GPU dungeon particles, default ON, `?fire13=0` off (see fireFlag.ts). Embers and
 * rare bloom sparks from the 8 nave braziers, violet / cyan arcane dust through the vestibule, the stair, the nave and
 * the sanctum (it swirls on the portal beat and gathers to the chest, then the burst's shockwave rings through it),
 * and sparks round the meadow arch and the dungeon exit portal (a gush into the hall on the portal beat).
 * ONE compute pass on sim-10's scheduler (src/fx/gpuSim/dungeonParticles.ts) and one FlatMaterial in three draws on the world
 * root. Started by a flag-gated dynamic import() in beamMotes.ts (no static import can close a cycle with the
 * scheduler). Fails closed: a compile or validation error logs one warning and hides the draw.
 * Dev: `__sunlitFire13.stats()`.
 */

/** Nave flame bases (naveBays.ts: the flame emitter f.P(BOWL_X, BRAZIER_Y + 0.1, 0), BOWL_X = 0.62 x 1.25), west first. */
const FLAME = { bowlX: 0.62 * 1.25, y: 2.35 + 0.1 } as const;
/** Dust rooms (dungeon-local boxes) and their shares of the dust ids: vestibule, stair top, nave, sanctum. */
const DUST_ROOMS: { lo: [number, number, number]; hi: [number, number, number]; share: number }[] = [
  { lo: [-2.7, 0.25, -11.6], hi: [2.7, 4.4, -0.2], share: 0.2 },
  { lo: [3.2, -1.0, -11.3], hi: [7.4, 3.2, -5.7], share: 0.06 },
  { lo: [7.4, -4.3, -41.6], hi: [24.6, 5.5, -5.7], share: 0.5 },
  { lo: [8.4, -4.3, -59.6], hi: [23.6, 6.0, -44.3], share: 0.24 },
];
/** The chest burst centre (dungeon-local): sanctum (16, -4.5, -52) + dais centre (0, -1.5), top tier 0.88, + 1.1 m. */
const CHEST = [16, -4.5 + 0.88 + 1.1, -53.5] as const;

/** World flame bases of the 8 nave braziers and the side the room lies on (+1: toward +x). */
export function fireBraziers(): { p: [number, number, number]; room: number }[] {
  const o = DUNGEON_ORIGIN;
  const c = NAVE_CENTER;
  const out: { p: [number, number, number]; room: number }[] = [];
  for (const side of [-1, 1] as const) {
    for (const cz of BAY_CENTERS) {
      const x = side * BAY_WALL_X - side * FLAME.bowlX;
      out.push({ p: [o.x + c.x + x, o.y + c.y + FLAME.y, o.z + c.z + cz], room: -side });
    }
  }
  return out;
}

type Engine = {
  app?: { renderer?: { name?: string; runners?: Record<string, { add(o: object): void; remove(o: object): void }> } };
  worldRoot?: Container3D;
  telemetry?: { zone?: string };
};
type Renderer = NonNullable<NonNullable<Engine['app']>['renderer']>;
type SunlitG = { __sunlit?: { engine?: Engine; inkFilter?: { activePresetId?: number } }; __sunlitFire13?: unknown };

const display = (label: string, h: number): TextureSource =>
  new TextureSource({
    width: FIRE_W,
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

/** One quad per particle id0..id0+n-1: uv.x = id + 0.25 + qx x 0.5, uv.y = qy; positions = corners of the (local) bounds box. */
function quadGeometry(id0: number, n: number, lo: number[], hi: number[]): Geometry3D {
  const nv = n * 4;
  const pos = new Float32Array(nv * 3);
  const nrm = new Float32Array(nv * 3);
  const uv = new Float32Array(nv * 2);
  const idx = new Uint32Array(n * 6);
  for (let k = 0; k < n; k++) {
    for (let j = 0; j < 4; j++) {
      const v = k * 4 + j;
      const c = v % 8;
      pos[v * 3] = c & 1 ? hi[0] : lo[0];
      pos[v * 3 + 1] = (c >> 1) & 1 ? hi[1] : lo[1];
      pos[v * 3 + 2] = (c >> 2) & 1 ? hi[2] : lo[2];
      nrm[v * 3 + 2] = 1;
      uv[v * 2] = id0 + k + 0.25 + (j === 1 || j === 2 ? 0.5 : 0);
      uv[v * 2 + 1] = j >= 2 ? 1 : 0;
    }
    const v0 = k * 4;
    idx.set([v0, v0 + 1, v0 + 2, v0, v0 + 2, v0 + 3], k * 6);
  }
  return new Geometry3D({ positions: pos, normals: nrm, uvs: uv, indices: idx });
}

let started = false;

/** The nave window shafts (beamMotes.ts options, nave-local: bottoms, the shared bottom -> top axis, radii). */
export type FireShafts = { bottoms: readonly (readonly number[])[]; axis: readonly number[]; rBottom: readonly number[]; rTop: readonly number[] };

/** World shafts: bottoms (max 4), unit axis + length, mean radius at the bottom and the top. */
function worldShafts(sh: FireShafts | undefined): { bottoms: [number, number, number][]; axis: [number, number, number, number]; r: [number, number] } | null {
  if (!sh || sh.bottoms.length === 0) return null;
  const len = Math.hypot(sh.axis[0], sh.axis[1], sh.axis[2]);
  if (len < 1e-3) return null;
  const o = DUNGEON_ORIGIN;
  const c = NAVE_CENTER;
  return {
    bottoms: sh.bottoms.slice(0, 4).map((b) => [o.x + c.x + b[0], o.y + c.y + b[1], o.z + c.z + b[2]] as [number, number, number]),
    axis: [sh.axis[0] / len, sh.axis[1] / len, sh.axis[2] / len, len],
    r: [(sh.rBottom[0] + sh.rBottom[1]) / 2, (sh.rTop[0] + sh.rTop[1]) / 2],
  };
}

/** Builds the pass and the draw once the engine exists (called by beamMotes.ts when FIRE13.on: default ON, `?fire13=0` off). */
export function startFire13(shafts?: FireShafts): void {
  if (started || !FIRE13.on || !GPU_SIM.isEnabled()) return;
  started = true;
  const g = globalThis as SunlitG;
  const n = Math.ceil(FIRE13.count / FIRE_W) * FIRE_W;
  const h = n / FIRE_W;
  const bounds = fireBounds(n);
  const o = DUNGEON_ORIGIN;
  // dlight-13's shader flame cards (`dlight13=1`) stand ~1.6 m over the coals: embers are born 0.75 m higher, in the
  // flame's upper half (agreed with dlight-13 17:0x); the old particle flames keep the coal-bed birth
  const lift = DLIGHT13.flames ? 0.75 : 0;
  const brz = fireBraziers().map((b) => ({ p: [b.p[0], b.p[1] + lift, b.p[2]] as [number, number, number], room: b.room }));
  const archY = sampleMeadowHeight(PORTAL_POS.x, PORTAL_POS.z);
  const archO: [number, number, number] = [PORTAL_POS.x, archY, PORTAL_POS.z + PORTAL_ARCH.quadZ];
  const exitO: [number, number, number] = [o.x, o.y, o.z - 0.05];
  const shape = portalArchShape();

  // static params (FParams, 24 vec4)
  const prm = new Float32Array(FIRE_PARAM_FLOATS);
  prm.set([bounds[0], bounds[1], bounds[2], bounds[3]], 0);
  prm.set([FIRE13.dbg, o.y + 6.6, o.y - 4.5, 0], 4);
  brz.forEach((b, i) => prm.set([b.p[0], b.p[1], b.p[2], b.room], 8 + i * 4));
  let cum = 0;
  DUST_ROOMS.forEach((r, i) => {
    cum += r.share;
    prm.set([o.x + r.lo[0], o.y + r.lo[1], o.z + r.lo[2], i === DUST_ROOMS.length - 1 ? 1.01 : cum], 40 + i * 4);
    prm.set([o.x + r.hi[0], o.y + r.hi[1], o.z + r.hi[2], 0], 56 + i * 4);
  });
  prm.set([...exitO, 0], 72);
  prm.set([0, 0, -1, 0], 76);
  prm.set([...archO, 0], 80);
  prm.set([0, 0, 1, 0], 84);
  prm.set(shape, 88);
  prm.set([o.x + CHEST[0], o.y + CHEST[1], o.z + CHEST[2], 0], 92);
  // the window shafts (lead 17:3x: nave dust catches the light); none = the old uniform nave dust
  const shw = worldShafts(shafts);
  if (shw) {
    shw.bottoms.forEach((b, i) => prm.set([...b, 1], 96 + i * 4));
    prm.set(shw.axis, 112);
    prm.set([shw.r[0], shw.r[1], 0, 0], 116);
  }

  // three draws on one material: dungeon embers + dust (ids [0, nD)) at the origin, exit sparks [nD, nX) and arch
  // sparks [nX, n) at their portals: the transparent pass sorts by mesh position, so each spark mesh sorts nearer
  // than its portal quad and draws over it (fireBit subtracts the position again)
  const [, nD, nX] = bounds;
  const offX = [exitO[0], exitO[1] + 1.6, exitO[2] - 1.2];
  const offM = [archO[0], archY + 1.8, archO[2] + 1.0];
  const sub = (p: number[], q: number[]): number[] => p.map((v, i) => v - q[i]);
  const parts: { id0: number; n: number; lo: number[]; hi: number[]; at: number[]; label: string }[] = [
    { id0: 0, n: nD, lo: [o.x - 8, o.y - 8, o.z - 62], hi: [o.x + 28, o.y + 14, o.z + 6], at: [0, 0, 0], label: 'fire13-dungeon' },
    { id0: nD, n: nX - nD, lo: sub([o.x - 7, o.y - 2, o.z - 18], offX), hi: sub([o.x + 7, o.y + 9, o.z + 3], offX), at: offX, label: 'fire13-exit' },
    { id0: nX, n: n - nX, lo: sub([archO[0] - 6, archY - 1, archO[2] - 3], offM), hi: sub([archO[0] + 6, archY + 8, archO[2] + 6], offM), at: offM, label: 'fire13-arch' },
  ];
  const disp: [TextureSource, TextureSource] = [display('fire13Pos', h), display('fire13Vel', h)];
  const mat = new FlatMaterial({
    alphaMode: 'blend',
    doubleSided: true,
    fog: false,
    extraBits: [inkMaskBit, makeFireBit(n, brz.map((b) => b.p), { nD, nX, exit: offX, arch: offM }, shw)],
    label: 'fire13-particles',
  });
  mat.state.depthMask = false;
  mat.data.frTime = new Float32Array([0, 0, FIRE13.dbg, FIRE13.only]);
  mat.data.frAncD = new Float32Array([0, 0, 0, 0]);
  mat.data.frAncM = new Float32Array([0, 0, 0, 0]);
  mat.data.frCam = new Float32Array([0, 0, -1, 0]);
  const textures = mat.textures as Record<string, Texture>;
  textures.frPos = new Texture({ source: disp[0], label: 'fire13Pos' });
  textures.frVel = new Texture({ source: disp[1], label: 'fire13Vel' });
  registerInkMaskMaterial(mat as never);
  const meshes = parts.map((pt) => {
    const m = new Mesh3D({ geometry: quadGeometry(pt.id0, pt.n, pt.lo, pt.hi), material: mat, castShadow: false, receiveShadow: false, label: pt.label });
    m.position.set(pt.at[0], pt.at[1], pt.at[2]);
    m.visible = false;
    return m;
  });
  const show = (on: boolean): void => {
    for (const m of meshes) m.visible = on;
  };

  const bus = CAMERA_BUS;
  const inDungeon = (): boolean => g.__sunlit?.engine?.telemetry?.zone === 'dungeon';
  // the meadow side of the arch, within 42 m: the portal feed shows the vestibule, so the dungeon steps too
  const nearArch = (): boolean => {
    const dz = bus.pos[2] - archO[2];
    return dz > -1.5 && Math.hypot(bus.pos[0] - archO[0], bus.pos[1] - archY, dz) < 42;
  };
  const live = (): boolean => isBootWarmupActive() || inDungeon() || nearArch();
  const anchors = (): { d: [number, number, number]; m: [number, number, number] } => {
    const cam: [number, number, number] = [bus.pos[0], bus.pos[1], bus.pos[2]];
    if (inDungeon()) return { d: cam, m: [archO[0], archY + 2.2, archO[2]] };
    return { d: [exitO[0], exitO[1] + 2.2, exitO[2] - 5], m: cam };
  };
  const beatAt = (b: { since: number }, tick: number, sceneTick: number): number => b.since - (sceneTick - tick) / 60;
  const pass = new FireParticlesPass(disp, {
    count: n,
    params: prm,
    anchors,
    stepIn: (tick, sceneTick) => {
      const sp = beatAt(bus.beats.portal, tick, sceneTick);
      const archBoost = Number.isFinite(sp) && sp > -3.5 && sp < 0.3;
      return {
        beats: [sp, beatAt(bus.beats.chest, tick, sceneTick), beatAt(bus.beats.burst, tick, sceneTick)],
        rate: [archBoost ? 1 : 0.5, 0.45, 1, 1],
      };
    },
  });
  let status: 'pending' | 'ready' | 'failed' = 'pending';
  pass.activeFn = live;
  let hook: { prerender: () => void } | null = null;
  let hookOn: Renderer | null = null;
  const fail = (): void => {
    if (status === 'failed') return;
    status = 'failed';
    show(false);
    pass.dispose();
    if (hook && hookOn?.runners?.prerender) hookOn.runners.prerender.remove(hook);
  };
  pass.disabledFn = fail;
  pass.readyFn = () => {
    if (status !== 'failed') status = 'ready';
  };
  pass.anchorFn = (d, m) => {
    const ad = mat.data.frAncD as Float32Array;
    const am = mat.data.frAncM as Float32Array;
    ad[0] = d[0];
    ad[1] = d[1];
    ad[2] = d[2];
    am[0] = m[0];
    am[1] = m[1];
    am[2] = m[2];
  };
  const frame = (): void => {
    if (status === 'failed') return;
    const t = WIND.time;
    const ft = mat.data.frTime as Float32Array;
    ft[0] = t;
    ft[1] = Math.max(0, Math.min(1 / 60, t - tickOf(t) / 60));
    const cam = mat.data.frCam as Float32Array;
    cam[0] = bus.fwd[0];
    cam[1] = bus.fwd[1];
    cam[2] = bus.fwd[2];
    cam[3] = Math.max(bus.hero, bus.read);
    (mat.data.frAncD as Float32Array)[3] = (g.__sunlit?.inkFilter?.activePresetId ?? 1) === 3 ? 1 : 0;
    mat.update();
    show((isBootPrecompiling() && getBootPrecompileTier() !== 1) || (!forceHide && status === 'ready' && pass.created && pass.stats.steps > 0 && live()));
  };
  let forceHide = false;

  registerBootPrecompileHook((active) => {
    if (active && getBootPrecompileTier() !== 1) show(true);
    else show(!forceHide && status === 'ready' && pass.created && pass.stats.steps > 0 && live());
  });

  let attached = false;
  let tries = 0;
  const attach = (): void => {
    if (attached || status === 'failed') return;
    const eng = g.__sunlit?.engine;
    const r = eng?.app?.renderer;
    if (!eng || !r || !eng.worldRoot) {
      if (++tries < 2400) setTimeout(attach, 50);
      return;
    }
    if (r.name !== 'webgpu' || !r.runners?.prerender) {
      fail();
      return;
    }
    attached = true;
    eng.worldRoot.addChild(...meshes);
    hook = { prerender: frame };
    hookOn = r;
    r.runners.prerender.add(hook);
    if (!GPU_SIM.register(pass)) fail();
  };
  setTimeout(attach, 0);

  g.__sunlitFire13 = {
    pass,
    meshes,
    attachNow: attach,
    n,
    bounds,
    braziers: brz,
    /** Timing / A-B aid: hide the draw (the compute still runs). */
    hide: (on = true): boolean => (forceHide = on),
    stats: (): FireStats & { status: string; n: number; visible: boolean; live: boolean } => ({ ...pass.stats, status, n, visible: meshes[0].visible, live: live() }),
  };
}
