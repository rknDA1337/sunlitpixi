import { type Container3D, FlatMaterial, Geometry3D, Mesh3D, type ShaderBit } from '@pixi/3d';
import { Texture, TextureSource } from 'pixi.js';
import { GPU_SIM } from '../../../fx/gpuSim/GpuSimScheduler';
import { BoidFlockPass, type BoidStats } from '../../../fx/gpuSim/boids';
import { BOID_FLOOR_N, BOID_MAX_FLOCKS, BOID_MAX_OBST, BOID_P, BOID_PARAM_FLOATS, BOID_W } from '../../../fx/gpuSim/boidsWgsl';
import { MEADOW_WIND_CONSTS } from '../../../fx/gpuSim/meadowGust';
import { tickOf } from '../../../fx/gpuSim/types';
import { PALETTE, lin } from '../../../look/palette';
import { SLICE } from '../../../look/pbr/sliceFlag';
import { PORTAL_POS, sampleMeadowHeight } from '../../Heightfield';
import { WINDMILL_SITE } from '../layout';
import { insideRim } from '../stream/course';
import { WIND } from '../wind';
import { CASTLE_SITES } from './castles';

/**
 * vista-11 (WP-2C): GPU boid flocks over the meadow and the vista, default ON with the slice;
 * `?gpuBoids=0` disables. Killed by `?gpuSim=0` and `?slice=0` (the scheduler is off there; the 8 shipped birds
 * of birds.ts stay). `?gpuBoidsN=140..256` (192 default), `?gpuBoidsDbg=1` (closed-form circles: the read path).
 *
 * Four flocks (192 birds): a thermal kettle over the west cliff drop, framed between the cliff linger and the
 * floating castle; a swarm circling the castle towers; a loose flock roaming the cloud-sea gap; a flock wheeling high
 * over the windmill. ONE compute pass on sim-10's scheduler (phase 1, scene clock; src/fx/gpuSim/boids.ts) and ONE
 * FlatMaterial draw of gull silhouettes (the shipped mesh, oriented along the velocity, banked, wings flapped in
 * bursts or held swept in a glide). The shipped near-camera shrink stays (a point at 6 m, full size from 10 m), and
 * the sim keeps every bird out of a 14 m ball around the lens and the hero-window centre cone. Fails closed: a compile
 * or validation error logs one warning, hides the draw and gives the 8 shipped birds back.
 * The builder owns the display textures (live for the page), the draw and the per-frame uniforms (its own prerender
 * hook); the pass owns the compute side.
 */

const get = (name: string): string | null => (typeof location !== 'undefined' ? new URLSearchParams(location.search).get(name) : null);

/** (sim2-a) pass 2, DEFAULT ON since 2026-12-07 (`?sim2a=0` = 192): the 256-bird tier (vista-11 open idea 1). */
const BOID_DEFAULT_N = get('sim2a') !== '0' ? 256 : 192;

export const BOID_FLAG = {
  on: get('gpuBoids') !== '0' && get('gpuSim') !== '0' && SLICE.on,
  count: Math.min(256, Math.max(64, Number(get('gpuBoidsN') ?? String(BOID_DEFAULT_N)) | 0 || BOID_DEFAULT_N)),
  dbg: Number(get('gpuBoidsDbg') ?? '0') | 0,
} as const;

interface FlockDef {
  label: string;
  /** Home centre (m). */
  c: [number, number, number];
  /** Radius (m): the kettle ring, or the roam home zone. */
  r: number;
  /** 0 kettle, 1 roam. */
  kind: 0 | 1;
  /** Cruise speed (m/s). */
  cruise: number;
  /** Home wander amplitude (m) and the altitude swing (m). */
  wander: [number, number, number];
  alt: number;
  /** Share of the birds. */
  share: number;
}

const CASTLE = CASTLE_SITES[0];
const ISLET = CASTLE_SITES[1];

/**
 * The flocks, placed from the trailer views (tools/vista11/scanVis.js): the firefly aerial (0-9 s) sees the whole
 * island and the castle sky; the cliff linger (13-16.5 s) looks at the castle across the cloud-sea gap; the crest
 * (16.5-19 s) rises past the windmill; classic 0-3 s and 7.75-11 s see the same sky.
 */
const FLOCKS: FlockDef[] = [
  // centre sky of the cliff linger (13-16.5 s), between the castle and the range
  { label: 'cliff kettle', c: [-62, 15, -32], r: 20, kind: 0, cruise: 8, wander: [6, 2, 6], alt: 6, share: 0.25 },
  { label: 'castle swarm', c: [CASTLE.x, CASTLE.y + 18, CASTLE.z], r: 32, kind: 0, cruise: 10, wander: [4, 3, 4], alt: 7, share: 0.19 },
  { label: 'cloud-sea roamers', c: [-100, 26, -70], r: 22, kind: 1, cruise: 10.5, wander: [34, 5, 26], alt: 5, share: 0.29 },
  // a slow wheel in the sky behind the windmill (the crest at 16.5-19 s looks at it; the aerial sees it over the mill)
  { label: 'windmill wheel', c: [-2, 25, -46], r: 14, kind: 0, cruise: 8.5, wander: [8, 2, 6], alt: 4, share: 0.27 },
];

/** Keep-out spheres (centre, radius m; the sim adds a 6 m margin). */
const OBSTACLES: [number, number, number, number][] = [
  [WINDMILL_SITE.x, 9, WINDMILL_SITE.z, 10],
  [PORTAL_POS.x, 4, PORTAL_POS.z, 6],
  [CASTLE.x, CASTLE.y + 10 * CASTLE.scale, CASTLE.z, 12],
  [CASTLE.x, CASTLE.y - 8, CASTLE.z, 12],
  [ISLET.x, ISLET.y + 4, ISLET.z, 7],
];

/** The floor grid: the meadow field footprint, terrain max per cell + clearance over the tree crowns. */
const FLOOR = { x0: -70, z0: -70, span: 140, clear: 17 } as const;

/** Near-camera shrink (as birds.ts): a point nearer than [0] m, full size from [1] m. */
const BIRD_NEAR: [number, number] = [6, 10];
/** Draw bounds (the bounds-only vertices): every flock's reach, castle islet included. */
const BOUNDS: [[number, number, number], [number, number, number]] = [
  [-280, -30, -200],
  [60, 110, 80],
];

function buildParams(count: number): Float32Array {
  const p = new Float32Array(BOID_PARAM_FLOATS);
  const nF = Math.min(FLOCKS.length, BOID_MAX_FLOCKS);
  const nO = Math.min(OBSTACLES.length, BOID_MAX_OBST);
  p.set([count, nF, nO, 0], BOID_P.info);
  p.set([FLOOR.x0, FLOOR.z0, BOID_FLOOR_N / FLOOR.span, BOID_FLOOR_N], BOID_P.floorB);
  p.set([MEADOW_WIND_CONSTS.dirX, MEADOW_WIND_CONSTS.dirZ, 1.2, 0.5], BOID_P.wind);
  // id ranges by share (the last flock takes the rest)
  const total = FLOCKS.slice(0, nF).reduce((s, fl) => s + fl.share, 0);
  let start = 0;
  for (let k = 0; k < nF; k++) {
    const fl = FLOCKS[k];
    const end = k === nF - 1 ? count : Math.min(count, start + Math.round((count * fl.share) / total));
    p.set([fl.c[0], fl.c[1], fl.c[2], fl.r], BOID_P.flockA + k * 4);
    p.set([start, end, fl.kind, fl.cruise], BOID_P.flockB + k * 4);
    p.set([fl.wander[0], fl.wander[1], fl.wander[2], fl.alt], BOID_P.flockC + k * 4);
    start = end;
  }
  for (let o = 0; o < nO; o++) p.set(OBSTACLES[o], BOID_P.obst + o * 4);
  // floor: per cell the max terrain over 5 x 5 samples inside the island rim, + clearance; -1000 off the island
  const cell = FLOOR.span / BOID_FLOOR_N;
  for (let j = 0; j < BOID_FLOOR_N; j++) {
    for (let i = 0; i < BOID_FLOOR_N; i++) {
      let h = -1000;
      for (let b = 0; b < 5; b++) {
        for (let a = 0; a < 5; a++) {
          const x = FLOOR.x0 + (i + a / 4) * cell;
          const z = FLOOR.z0 + (j + b / 4) * cell;
          if (insideRim(x, z)) h = Math.max(h, sampleMeadowHeight(x, z) + FLOOR.clear);
        }
      }
      p[BOID_P.floor + j * BOID_FLOOR_N + i] = h;
    }
  }
  return p;
}

/** The castle swarm's id range (the vertex stage draws those birds larger: they are read at ~200 m). */
function castleRange(p: Float32Array): [number, number] {
  return [p[BOID_P.flockB + 4], p[BOID_P.flockB + 5]];
}

const display = (label: string, h: number): TextureSource =>
  new TextureSource({
    width: BOID_W,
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

const fx = (v: number): string => {
  const s = v.toFixed(5);
  return s.includes('.') ? s : `${s}.0`;
};

function boidBirdsBit(h: number): ShaderBit {
  return {
    name: 'vista11Boids',
    attributes: { aColor: 'float32x4' },
    textures: ['bdPos', 'bdVel'],
    bindings: {
      material: {
        bdTime: 'vec4<f32>', // x scene time (s), y fraction of a tick past the last step (s), zw near shrink (to a point at z m, full at w m)
        bdAnchor: 'vec4<f32>', // display anchor xyz
        bdInk: 'vec4<f32>', // ink rgb
        bdSize: 'vec4<f32>', // castle swarm ids [x, y), its size factor z, base size w
        bdHaze: 'vec4<f32>', // haze start m, scale m, max, 0
      },
    },
    interStage: { vBdHz: 'f32' },
    gpu: {
      vertex: {
        beforeTransform: /* wgsl */ `{
  let bd = input.aColor;
  if (bd.x < 0.0) {
    position = vec4<f32>(position.xyz, 1.0);
    output.vBdHz = 0.0;
  } else {
    let iu = u32(bd.x + 0.5);
    let bT = vec2<f32>((f32(iu % ${BOID_W}u) + 0.5) / ${fx(BOID_W)}, (f32(iu / ${BOID_W}u) + 0.5) / ${fx(h)});
    let d0 = sampleBdPosDirect(bT);
    let d1 = sampleBdVelDirect(bT);
    let sp = length(d1.xyz);
    let bpos = material.bdAnchor.xyz + d0.xyz + d1.xyz * material.bdTime.y;
    let fwd = select(vec3<f32>(0.0, 0.0, 1.0), d1.xyz / max(sp, 1e-3), sp > 1e-3);
    let rh = vec3<f32>(-fwd.z, 0.0, fwd.x);
    let rl = length(rh);
    let rgt0 = select(vec3<f32>(1.0, 0.0, 0.0), rh / max(rl, 1e-3), rl > 1e-3);
    let up0 = cross(rgt0, fwd);
    // bank (positive = turning right: the right wing dips)
    let cb = cos(d1.w);
    let sb = sin(d1.w);
    let rgt = rgt0 * cb - up0 * sb;
    let upv = up0 * cb + rgt0 * sb;
    // wings: inner panel up and outer panel down (the gull M); a flap swings both, a glide sweeps the tips back
    let flap = d0.w;
    let sweep = clamp(-d1.y * 0.12 + abs(d1.w) * 0.25, 0.0, 0.45) * (1.0 - abs(flap));
    var lp = position.xyz;
    if (bd.w > 0.5) {
      let s = bd.z * 0.85;
      let th1 = 0.16 + 0.62 * flap;
      let th2 = th1 - 0.5 + 0.3 * flap;
      let s1 = min(s, 0.36);
      let s2 = max(s - 0.36, 0.0);
      lp = vec3<f32>(bd.y * (s1 * cos(th1) + s2 * cos(th2)), s1 * sin(th1) + s2 * sin(th2), position.z - sweep * s);
    }
    let hs = fract(sin(bd.x * 12.9898 + 1.3) * 43758.5453);
    let inCastle = step(material.bdSize.x, bd.x) * (1.0 - step(material.bdSize.y, bd.x));
    let dist = distance(bpos, camera.uCameraPosition.xyz);
    // the shipped near-camera shrink: a point at 6 m, full size from 10 m (never a lens-filling wedge)
    let bnear = smoothstep(material.bdTime.z, material.bdTime.w, dist);
    let alive = step(0.5, sp);
    let sc = material.bdSize.w * (0.85 + 0.3 * hs) * mix(1.0, material.bdSize.z, inCastle) * bnear * alive;
    position = vec4<f32>(bpos + (rgt * lp.x + upv * lp.y + fwd * lp.z) * sc, 1.0);
    // aerial haze toward the horizon colour (the material runs with fog off: the meadow fog would erase the far flocks)
    let hz = (1.0 - exp(-max(dist - material.bdHaze.x, 0.0) / max(material.bdHaze.y, 1.0))) * material.bdHaze.z;
    output.vBdHz = hz;
  }
}`,
      },
      fragment: {
        material: /* wgsl */ `{
  albedo = mix(material.bdInk.rgb, global.uFogColor, clamp(input.vBdHz, 0.0, 1.0));
}`,
      },
    },
  };
}

/** The shipped gull silhouette, `count` times (aColor = id, side, span, kind) + two bounds-only vertices. */
function buildGeometry(count: number): Geometry3D {
  const pos: number[] = [];
  const col: number[] = [];
  const idx: number[] = [];
  const v = (x: number, y: number, z: number, id: number, side: number, span: number, kind: number): number => {
    pos.push(x, y, z);
    col.push(id, side, span, kind);
    return pos.length / 3 - 1;
  };
  for (let id = 0; id < count; id++) {
    const nose = v(0, 0, 0.3, id, 0, 0, 0);
    const tail = v(0, 0.01, -0.32, id, 0, 0, 0);
    const l = v(-0.05, 0, 0.02, id, 0, 0, 0);
    const r = v(0.05, 0, 0.02, id, 0, 0, 0);
    const t = v(0, 0.05, 0.03, id, 0, 0, 0);
    const b = v(0, -0.045, 0.03, id, 0, 0, 0);
    idx.push(nose, l, t, nose, t, r, nose, r, b, nose, b, l, tail, t, l, tail, r, t, tail, b, r, tail, l, b);
    for (const side of [-1, 1]) {
      const rf = v(0, 0, 0.12, id, side, 0, 1);
      const rb = v(0, 0, -0.14, id, side, 0, 1);
      const jf = v(0, 0, 0.07, id, side, 0.42, 1);
      const jb = v(0, 0, -0.17, id, side, 0.42, 1);
      const tip = v(0, 0, -0.26, id, side, 1, 1);
      idx.push(rf, jf, rb, rb, jf, jb, jf, tip, jb);
    }
  }
  v(BOUNDS[0][0], BOUNDS[0][1], BOUNDS[0][2], -1, 0, 0, 0);
  v(BOUNDS[1][0], BOUNDS[1][1], BOUNDS[1][2], -1, 0, 0, 0);
  return new Geometry3D({
    positions: new Float32Array(pos),
    normals: new Float32Array(pos.length).map((_, i) => (i % 3 === 1 ? 1 : 0)),
    colors: new Float32Array(col),
    indices: new Uint32Array(idx),
  });
}

type PixiRenderer = { name?: string; runners?: Record<string, { add(o: object): void; remove(o: object): void }> };
type SunlitG = { __sunlit?: { engine?: { app?: { renderer?: PixiRenderer } } }; __sunlitBoids?: unknown };

export interface BoidFlockHandle {
  readonly pass: BoidFlockPass;
  readonly mesh: Mesh3D;
  status(): 'pending' | 'ready' | 'failed';
}

/**
 * Builds the GPU flocks under `parent` (null when the switch is off or the scheduler cannot run). The shipped birds
 * (`shipped`) stay visible until the flock draws, and come back on a failure.
 */
export function buildBoidFlock(parent: Container3D, shipped: Mesh3D): BoidFlockHandle | null {
  if (!BOID_FLAG.on || !GPU_SIM.isEnabled()) return null;
  const n = BOID_FLAG.count;
  const h = Math.ceil(n / BOID_W);
  const disp: [TextureSource, TextureSource] = [display('vista11BoidPos', h), display('vista11BoidVel', h)];
  const params = buildParams(n);
  const g = globalThis as SunlitG;

  const mat = new FlatMaterial({ doubleSided: true, fog: false, extraBits: [boidBirdsBit(h)], label: 'vista11-boids' });
  mat.data.bdTime = new Float32Array([0, 0, BIRD_NEAR[0], BIRD_NEAR[1]]);
  mat.data.bdAnchor = new Float32Array([0, 0, 0, 0]);
  mat.data.bdInk = new Float32Array(lin(PALETTE.inkEspresso));
  const cr = castleRange(params);
  mat.data.bdSize = new Float32Array([cr[0], cr[1], 1.35, 1.3]);
  mat.data.bdHaze = new Float32Array([40, 180, 0.45, 0]);
  const textures = mat.textures as Record<string, Texture>;
  textures.bdPos = new Texture({ source: disp[0], label: 'vista11BoidPos' });
  textures.bdVel = new Texture({ source: disp[1], label: 'vista11BoidVel' });
  const mesh = new Mesh3D({ geometry: buildGeometry(n), material: mat, castShadow: false, receiveShadow: false, label: 'vista11-boids', parent });
  mesh.visible = false;

  const pass = new BoidFlockPass(disp, { count: n, dbg: BOID_FLAG.dbg, params });
  let status: 'pending' | 'ready' | 'failed' = 'pending';
  // zone gate (as the drift): the vista root chain visible, or the exit portal feed drawing it
  const portal = (): { feedOn?: () => boolean } | undefined => (globalThis as { __sunlitPortal?: { feedOn?: () => boolean } }).__sunlitPortal;
  pass.activeFn = () => {
    for (let c: { visible: boolean; parent: unknown } | null = parent; c; c = c.parent as typeof c) {
      if (!c.visible) return portal()?.feedOn?.() === true;
    }
    return true;
  };
  let hook: { prerender: () => void } | null = null;
  let hookOn: PixiRenderer | null = null;
  const fail = (): void => {
    if (status === 'failed') return;
    status = 'failed';
    mesh.visible = false;
    shipped.visible = true;
    pass.dispose();
    if (hook && hookOn?.runners?.prerender) hookOn.runners.prerender.remove(hook);
  };
  pass.disabledFn = fail;
  pass.readyFn = () => {
    if (status !== 'failed') status = 'ready';
  };
  pass.anchorFn = (x, y, z) => {
    const a = mat.data.bdAnchor as Float32Array;
    a[0] = x;
    a[1] = y;
    a[2] = z;
    mat.update();
  };
  // per frame: scene time + the fraction of a tick past the last step; the flock draws once the pass has encoded
  const frame = (): void => {
    if (status === 'failed') return;
    const t = WIND.time;
    const bt = mat.data.bdTime as Float32Array;
    bt[0] = t;
    bt[1] = Math.max(0, Math.min(1 / 60, t - tickOf(t) / 60));
    mat.update();
    const on = status === 'ready' && pass.created && pass.stats.encodes > 0;
    mesh.visible = on;
    shipped.visible = !on;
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
    if (!GPU_SIM.register(pass)) fail();
  };
  setTimeout(attach, 0);

  const handle: BoidFlockHandle = { pass, mesh, status: () => status };
  g.__sunlitBoids = {
    ...handle,
    n,
    flocks: FLOCKS.map((fl) => fl.label),
    stats: (): BoidStats & { status: string; n: number; visible: boolean } => ({ ...pass.stats, status, n, visible: mesh.visible }),
  };
  return handle;
}
