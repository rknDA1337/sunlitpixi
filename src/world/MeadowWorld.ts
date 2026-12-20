import { AmbientLight, Container3D, DirectionalLight, FlatMaterial, Geometry3D, Mesh3D } from '@pixi/3d';
import { ToonMaterial } from '@pixi/3d/extras';
import { Buffer, BufferUsage, getAttributeInfoFromFormat } from 'pixi.js';
import { getHdModel, hasHdModel } from '../engine/hdModels';
import { getModelGeometry, hasModel } from '../engine/ModelLibrary';
import { enableZPrepass } from '../engine/depthPrepass';
import { makeToon } from '../look/materials';
import { NAT_CLIFF_ON, makeNatCliffMaterial } from '../look/pbr/natCliff';
import { archHas } from '../look/pbr/archTex';
import { archTry, makeArchFieldStone } from '../look/pbr/archProps';
import { SLICE } from '../look/pbr/sliceFlag';
import { cliffMistBit } from './meadow/foliage/cliffMist';
import { shardDriftBit } from './meadow/foliage/islandHull';
import { PORTAL_POS, sampleMeadowHeight } from './Heightfield';
import { buildMeadowLighting } from './meadow/MeadowLighting';
import { buildMeadowTerrain } from './meadow/MeadowTerrain';
import { buildMeadowSky } from './meadow/MeadowSky';
import { buildMeadowVista } from './meadow/MeadowVista';
import { buildMeadowLandmarks } from './meadow/MeadowLandmarks';
import { buildMeadowAmbientLife } from './meadow/MeadowAmbientLife';
import { buildTrees } from './meadow/Trees';
import { buildStream } from './meadow/stream';
import { buildOverlook, buildOverlookAsync } from './meadow/overlook';

export interface MeadowPortalInit {
  root: Container3D;
  sun: DirectionalLight;
  portalArchAnchor: { x: number; y: number; z: number };
  landmarkMaterials: ToonMaterial[];
}

export interface MeadowWorldHandles {
  root: Container3D;
  sun: DirectionalLight;
  ambient: AmbientLight;
  terrainMaterial: ToonMaterial;
  landmarkMaterials: ToonMaterial[];
  portalArchAnchor: { x: number; y: number; z: number };
  refreshShadows(): void;
  update(time: number, dt: number): void;
}

function isChainVisible(n: Container3D): boolean {
  let cur: Container3D | null = n;
  while (cur) {
    if (!cur.visible) return false;
    cur = cur.parent;
  }
  return true;
}

/** Thin composer: each part of the meadow lives in src/world/meadow/. */
export function buildMeadowWorld(overworldRoot: Container3D): MeadowWorldHandles {
  const root = new Container3D({ label: 'meadow-world', parent: overworldRoot });

  // Collected in build order: vista (peaks) first, then landmarks.
  const landmarkMaterials: ToonMaterial[] = [];

  const { sun, ambient } = buildMeadowLighting(root);
  const terrain = buildMeadowTerrain(root);
  buildMeadowSky(root);
  const vista = buildMeadowVista(root, landmarkMaterials);
  const landmarks = buildMeadowLandmarks(root, landmarkMaterials);
  buildMeadowAmbientLife(root);
  const trees = buildTrees(root);
  const stream = buildStream(root); // wave 5, area `stream`
  const overlook = buildOverlook(root, landmarkMaterials); // wave 5, area `overlook`

  return assembleMeadowHandles(root, sun, ambient, terrain, vista, landmarks, trees, stream, overlook, landmarkMaterials);
}

/** Async variant yielding between heavy sections and awaiting CloudSea worker right before building vista. */
export async function buildMeadowWorldAsync(
  overworldRoot: Container3D,
  cloudSeaReady?: Promise<void>,
): Promise<MeadowWorldHandles> {
  const root = new Container3D({ label: 'meadow-world', parent: overworldRoot });
  const yieldTick = () => new Promise<void>((r) => setTimeout(r, 0));

  const landmarkMaterials: ToonMaterial[] = [];
  const { sun, ambient } = buildMeadowLighting(root);
  const terrain = buildMeadowTerrain(root);
  buildMeadowSky(root);
  await yieldTick();
  const landmarks = buildMeadowLandmarks(root, landmarkMaterials);
  buildMeadowAmbientLife(root);
  const trees = buildTrees(root);
  await yieldTick();
  const stream = buildStream(root);
  const overlook = buildOverlook(root, landmarkMaterials);
  if (cloudSeaReady) await cloudSeaReady;
  const vista = buildMeadowVista(root, landmarkMaterials);

  return assembleMeadowHandles(root, sun, ambient, terrain, vista, landmarks, trees, stream, overlook, landmarkMaterials);
}

/**
 * Overlapped Stage-1 Meadow build: skips IslandHull and Overlook (~17 MB of GLBs) so Wave A launches ASAP,
 * then attaches them into `deferredRoot` during Stage 2 alongside async shader compilation.
 */
export async function buildMeadowWorldOverlapped(
  overworldRoot: Container3D,
  cloudSeaReady?: Promise<void>,
): Promise<{
  handles: MeadowWorldHandles;
  deferredRoot: Container3D;
  attachDeferred(prepack?: (geo: Geometry3D) => void): Promise<void>;
}> {
  const root = new Container3D({ label: 'meadow-world', parent: overworldRoot });
  const yieldTick = () => new Promise<void>((r) => setTimeout(r, 0));
  const nextFrame = () =>
    new Promise<void>((r) =>
      typeof requestAnimationFrame === 'function' ? requestAnimationFrame(() => r()) : setTimeout(r, 0),
    );

  const landmarkMaterials: ToonMaterial[] = [];
  const { sun, ambient } = buildMeadowLighting(root);
  const terrain = buildMeadowTerrain(root, { deferIslandHull: true });
  buildMeadowSky(root);
  await yieldTick();
  const landmarks = buildMeadowLandmarks(root, landmarkMaterials);
  buildMeadowAmbientLife(root);
  const trees = buildTrees(root);
  await yieldTick();
  const stream = buildStream(root);
  if (cloudSeaReady) await cloudSeaReady;
  const vista = buildMeadowVista(root, landmarkMaterials);

  const deferredRoot = new Container3D({ label: 'meadow-deferred', parent: root });
  deferredRoot.visible = false;
  let overlook: { update(time: number, dt: number): void } | null = null;
  let attachedPromise: Promise<void> | null = null;
  const attachDeferred = (prepack?: (geo: Geometry3D) => void): Promise<void> => {
    if (attachedPromise) return attachedPromise;
    attachedPromise = (async () => {
      if (terrain.attachIslandHullAsync) await terrain.attachIslandHullAsync(deferredRoot);
      else terrain.attachIslandHull(deferredRoot);
      overlook = await buildOverlookAsync(deferredRoot, landmarkMaterials);
      if (prepack) {
        const seen = new Set<Geometry3D>();
        const queue: Geometry3D[] = [];
        const collect = (node: Container3D) => {
          const geo = (node as unknown as { geometry?: Geometry3D }).geometry;
          if (geo && !seen.has(geo)) {
            seen.add(geo);
            queue.push(geo);
          }
          for (const ch of node.children as Container3D[]) collect(ch);
        };
        collect(deferredRoot);
        const MAX_BYTES_PER_FRAME = 4 * 1024 * 1024;
        let frameBytes = 0;
        for (const geo of queue) {
          const estBytes = geo.vertexCount * 28 + (geo.indexBuffer?.data?.length ?? 0) * 4;
          if (frameBytes > 0 && (frameBytes + estBytes > MAX_BYTES_PER_FRAME || estBytes >= MAX_BYTES_PER_FRAME)) {
            await nextFrame();
            frameBytes = 0;
          }
          prepack(geo);
          frameBytes += estBytes;
          if (estBytes >= MAX_BYTES_PER_FRAME) {
            await nextFrame();
            frameBytes = 0;
          }
        }
      }
    })();
    return attachedPromise;
  };

  const handles = assembleMeadowHandles(
    root,
    sun,
    ambient,
    terrain,
    vista,
    landmarks,
    trees,
    stream,
    {
      root: deferredRoot,
      update(time: number, dt: number) {
        overlook?.update(time, dt);
      },
    },
    landmarkMaterials,
  );
  return { handles, deferredRoot, attachDeferred };
}

function makeTypedAttributeArray(format: string, name: string): Float32Array | Uint16Array | Int16Array | Uint8Array | Int8Array {
  if (format === 'unorm16x4') return new Uint16Array([32768, 32768, 32768, 65535, 32768, 32768, 32768, 65535, 32768, 32768, 32768, 65535]);
  if (format === 'snorm16x4') return new Int16Array([0, 32767, 0, 0, 0, 32767, 0, 0, 0, 32767, 0, 0]);
  if (format === 'snorm8x4') return new Int8Array([0, 127, 0, 0, 0, 127, 0, 0, 0, 127, 0, 0]);
  if (format === 'unorm8x4') return new Uint8Array([128, 128, 128, 255, 128, 128, 128, 255, 128, 128, 128, 255]);
  if (format === 'float32x2') return new Float32Array([0, 0, 1, 0, 0, 1]);
  if (format === 'float32x4') return new Float32Array([0.5, 0.5, 0.5, 1, 0.5, 0.5, 0.5, 1, 0.5, 0.5, 0.5, 1]);
  if (name === 'aNormal') return new Float32Array([0, 1, 0, 0, 1, 0, 0, 1, 0]);
  return new Float32Array([0, 0, 0, 0.02, 0, 0, 0, 0.02, 0]);
}

function buildRockPrewarmGeometry(): Geometry3D {
  const template = hasHdModel('meadow/cliffLip_hd')
    ? Object.values(getHdModel('meadow/cliffLip_hd').geometry).find(Boolean)
    : hasModel('meadow/cliffLip')
      ? getModelGeometry('meadow/cliffLip')
      : null;
  if (template) {
    const attrs: Record<string, { buffer: Buffer; format: string; stride: number; offset: number }> = {};
    for (const [name, src] of Object.entries(template.attributes)) {
      if (src.instance) continue;
      const format = src.format as string;
      const stride = getAttributeInfoFromFormat(format as never).stride;
      const data = makeTypedAttributeArray(format, name);
      attrs[name] = {
        buffer: new Buffer({ data, usage: BufferUsage.VERTEX | BufferUsage.COPY_DST, label: `prewarm-${name}` }),
        format,
        stride,
        offset: 0,
      };
    }
    return new Geometry3D({ attributes: attrs as never, indices: new Uint16Array([0, 1, 2]) });
  }
  return new Geometry3D({
    positions: new Float32Array([0, 0, 0, 0.02, 0, 0, 0, 0.02, 0]),
    normals: new Float32Array([0, 1, 0, 0, 1, 0, 0, 1, 0]),
    colors: new Float32Array([0.5, 0.5, 0.5, 1, 0.5, 0.5, 0.5, 1, 0.5, 0.5, 0.5, 1]),
    indices: new Uint16Array([0, 1, 2]),
  });
}

/**
 * Attaches tiny transient Tier-2 prewarm proxies under `parent` so deferred Meadow shaders
 * (`islandHull`, `islandRocks`, `overlook`, `cliffMist`) compile asynchronously during Tier-2 instead
 * of stalling main playback when Stage-3 GLBs attach. Returns a disposer to remove them cleanly.
 */
export function attachDeferredMeadowPrewarm(
  parent: Container3D,
  pos: { x: number; y: number; z: number },
): () => void {
  const group = new Container3D({
    label: 'deferred-meadow-prewarm',
    position: { x: pos.x, y: pos.y, z: pos.z },
    parent,
  });
  const rockGeo = buildRockPrewarmGeometry();
  const mistGeo = new Geometry3D({
    positions: new Float32Array([0, 0, 0, 0.02, 0, 0, 0, 0.02, 0]),
    normals: new Float32Array([0, 1, 0, 0, 1, 0, 0, 1, 0]),
    uvs: new Float32Array([0, 0, 0.5, 0, 0.5, 1]),
    indices: new Uint16Array([0, 1, 2]),
  });
  const scratchMats: ToonMaterial[] = [];
  const mats: Array<{ destroy(): void }> = [];
  const meshes: Mesh3D[] = [];

  const hullMat = NAT_CLIFF_ON
    ? makeNatCliffMaterial(rockGeo, { label: 'prewarm-hull', outline: false, extraBits: [shardDriftBit], register: false })
    : makeToon('cliff', { vertexColors: true, outline: false, extraBits: [shardDriftBit], label: 'prewarm-hull' });
  hullMat.data.sdClock = new Float32Array([0, 0, 0, 0]);
  mats.push(hullMat);
  meshes.push(new Mesh3D({ geometry: rockGeo, material: hullMat, castShadow: false, receiveShadow: true, label: 'prewarm-hull', parent: group }));

  const rocksMat = NAT_CLIFF_ON
    ? makeNatCliffMaterial(rockGeo, { label: 'prewarm-rocks', outline: true, extraBits: [shardDriftBit], register: false })
    : makeToon('cliff', { vertexColors: true, outline: true, extraBits: [shardDriftBit], label: 'prewarm-rocks' });
  rocksMat.data.sdClock = new Float32Array([0, 0, 0, 0]);
  mats.push(rocksMat);
  meshes.push(new Mesh3D({ geometry: rockGeo, material: rocksMat, castShadow: false, receiveShadow: true, label: 'prewarm-rocks', parent: group }));

  const useSliceStone = SLICE.on && archHas('woodA');
  const pierMat =
    (useSliceStone ? archTry('prewarm pier', () => makeArchFieldStone('prewarm-overlook-stone', rockGeo, false)) : null) ??
    makeToon('stone', { vertexColors: true, collect: scratchMats, label: 'prewarm-overlook-stone' });
  enableZPrepass(pierMat);
  mats.push(pierMat);
  meshes.push(new Mesh3D({ geometry: rockGeo, material: pierMat, castShadow: false, label: 'prewarm-overlook-stone', parent: group }));

  const wallMat =
    (useSliceStone ? archTry('prewarm walls', () => makeArchFieldStone('prewarm-overlook-walls', rockGeo, true)) : null) ??
    makeToon('stone', { vertexColors: true, collect: scratchMats, label: 'prewarm-overlook-walls' });
  mats.push(wallMat);
  meshes.push(new Mesh3D({ geometry: rockGeo, material: wallMat, castShadow: false, label: 'prewarm-overlook-walls', parent: group }));

  const mistMat = new FlatMaterial({ alphaMode: 'blend', doubleSided: true, extraBits: [cliffMistBit], label: 'prewarm-cliff-mist' });
  mistMat.state.depthMask = false;
  mistMat.data.cmT = new Float32Array([0, 1, 0, 0]);
  mats.push(mistMat);
  meshes.push(new Mesh3D({ geometry: mistGeo, material: mistMat, castShadow: false, receiveShadow: false, label: 'prewarm-cliff-mist', parent: group }));

  return () => {
    for (const mesh of meshes) {
      mesh.removeFromParent();
      mesh.destroy({ geometry: false, material: false });
    }
    for (const mat of mats) mat.destroy();
    rockGeo.destroy(true);
    mistGeo.destroy(true);
    group.removeFromParent();
    group.destroy();
  };
}

export interface MeadowWorldBuilder extends MeadowPortalInit {
  ambient: AmbientLight;
  buildCore(): void;
  buildRest(cloudSeaReady?: Promise<void>): Promise<void>;
  finalize(): MeadowWorldHandles;
}

/**
 * Streaming Meadow builder: creates sky, sun, and portal anchor immediately (zero external assets)
 * so Wave-0 post/sky/portal compilation can run before terrain, textures, or landmarks are ready.
 */
export function createMeadowWorldBuilder(overworldRoot: Container3D): MeadowWorldBuilder {
  const root = new Container3D({ label: 'meadow-world', parent: overworldRoot });
  const landmarkMaterials: ToonMaterial[] = [];
  const { sun, ambient } = buildMeadowLighting(root);
  buildMeadowSky(root);
  const portalArchAnchor = {
    x: PORTAL_POS.x,
    y: sampleMeadowHeight(PORTAL_POS.x, PORTAL_POS.z),
    z: PORTAL_POS.z,
  };

  let terrain: ReturnType<typeof buildMeadowTerrain> | null = null;
  let stream: ReturnType<typeof buildStream> | null = null;
  let trees: ReturnType<typeof buildTrees> | null = null;
  let landmarks: ReturnType<typeof buildMeadowLandmarks> | null = null;
  let overlook: ReturnType<typeof buildOverlook> | null = null;
  let vista: ReturnType<typeof buildMeadowVista> | null = null;

  return {
    root,
    sun,
    ambient,
    landmarkMaterials,
    portalArchAnchor,
    buildCore() {
      terrain ??= buildMeadowTerrain(root);
      stream ??= buildStream(root);
      trees ??= buildTrees(root);
    },
    async buildRest(cloudSeaReady?: Promise<void>) {
      landmarks ??= buildMeadowLandmarks(root, landmarkMaterials);
      buildMeadowAmbientLife(root);
      overlook ??= buildOverlook(root, landmarkMaterials);
      if (cloudSeaReady) await cloudSeaReady;
      vista ??= buildMeadowVista(root, landmarkMaterials);
    },
    finalize(): MeadowWorldHandles {
      if (!terrain || !stream || !trees || !landmarks || !overlook || !vista) {
        throw new Error('[MeadowWorld] finalize() called before buildCore() and buildRest()');
      }
      return assembleMeadowHandles(root, sun, ambient, terrain, vista, landmarks, trees, stream, overlook, landmarkMaterials);
    },
  };
}

/** Stage-1 build omitting distant Vista (`buildMeadowVista`), which can then be attached while Stage-1 shaders compile. */
export async function buildMeadowWorldStage1Async(
  overworldRoot: Container3D,
): Promise<{ handles: MeadowWorldHandles; attachVista(): void }> {
  const root = new Container3D({ label: 'meadow-world', parent: overworldRoot });
  const yieldTick = () => new Promise<void>((r) => setTimeout(r, 0));

  const landmarkMaterials: ToonMaterial[] = [];
  const { sun, ambient } = buildMeadowLighting(root);
  const terrain = buildMeadowTerrain(root);
  buildMeadowSky(root);
  await yieldTick();
  const landmarks = buildMeadowLandmarks(root, landmarkMaterials);
  buildMeadowAmbientLife(root);
  const trees = buildTrees(root);
  await yieldTick();
  const stream = buildStream(root);
  const overlook = buildOverlook(root, landmarkMaterials);

  let vista: ReturnType<typeof buildMeadowVista> | null = null;
  const handles = assembleMeadowHandles(
    root,
    sun,
    ambient,
    terrain,
    {
      update(time: number, dt: number) {
        vista?.update(time, dt);
      },
    },
    landmarks,
    trees,
    stream,
    overlook,
    landmarkMaterials,
  );
  return {
    handles,
    attachVista() {
      if (!vista) vista = buildMeadowVista(root, landmarkMaterials);
    },
  };
}

function assembleMeadowHandles(
  root: Container3D,
  sun: DirectionalLight,
  ambient: AmbientLight,
  terrain: ReturnType<typeof buildMeadowTerrain>,
  vista: { update(time: number, dt: number): void },
  landmarks: ReturnType<typeof buildMeadowLandmarks>,
  trees: ReturnType<typeof buildTrees>,
  stream: ReturnType<typeof buildStream>,
  overlook: ReturnType<typeof buildOverlook>,
  landmarkMaterials: ToonMaterial[],
): MeadowWorldHandles {
  return {
    root,
    sun,
    ambient,
    terrainMaterial: terrain.terrainMaterial,
    landmarkMaterials,
    portalArchAnchor: landmarks.portalArchAnchor,
    refreshShadows() {
      sun.refreshShadows();
    },
    update(time: number, dt: number) {
      if (!isChainVisible(root)) return;
      landmarks.update(time, dt); // windmill sails
      trees.update(time, dt); // canopy wind (reads WIND)
      terrain.update(time, dt); // cloud shadow scroll
      vista.update(time, dt); // cloud sea drift, birds
      stream.update(time, dt);
      overlook.update(time, dt);
    },
  };
}
