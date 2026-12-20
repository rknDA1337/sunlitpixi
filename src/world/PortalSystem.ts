import {
  FlatMaterial,
  Frustum,
  Matrix4,
  Mesh3D,
  PlaneGeometry,
  Vector3,
} from '@pixi/3d';
import { PortalMaterial, PortalPass } from '@pixi/3d/extras';
import { RenderTexture } from 'pixi.js';
import type { DemoEngine } from '../engine/DemoEngine';
import { AA } from '../engine/aaFlag';
import { boostTier2Compile, getBootPrecompileTier, isBootPrecompiling, isBootWarmupActive, isDungeonReady, registerBootPrecompileHook } from '../engine/bootCompile';
import { lerp, lerpHexColor } from '../engine/mathUtils';
import { registerLookTicker } from '../look/lookClock';
import { PERF14 } from '../look/perf14Flag';
import { PERF15 } from '../look/perf15Flag';
import { applyZoneAtmosphere } from '../look/zoneAtmosphere';
import { ENTRY_RIM, applyEntryRim, irisPortalBit, setIrisOpen, setupIrisPortal, type EntryRimPick } from '../look/magic';
import { PORTAL_SHIMMER, portalEnergyBit } from '../shaders/portalRimBit';
import { createEntryPaintingTexture } from './dungeon/vestibule/entryPainting';
import { createExitPaintingTexture } from './dungeon/vestibule/exitPainting';
import { LivePortalPass, createExitPortalMaterial, type ExitRimStyle } from './dungeon/vestibule/exitPortal';
import { groundCoverLodEye } from './meadow/foliage/MeadowGroundCover';
import { DUNGEON_FOG, MEADOW_FOG } from '../look/palette';
import { PORTAL_ARCH, portalArchShape } from './meadow/landmarks/portalArchSpec';
import { applyArchGlowRim } from './meadow/landmarks/portalArch';
import { PORTAL_IRIS, buildPortalIris, irisOpenFor } from './meadow/landmarks/portalIris';
import type { InkFilterEffect } from '../shaders/inkFilterEffect';
import { DUNGEON_ORIGIN, type DungeonHandles } from './DungeonWorld';
import type { MeadowPortalInit } from './MeadowWorld';

/**
 * Wave 5: the exit shows the LIVE meadow (a second PortalPass, src/world/dungeon/vestibule/exitPortal.ts);
 * `false` falls back to the static painted doorway (exitPainting.ts).
 */
const LIVE_EXIT = true;

let portalEntryVisible = false;
export function isPortalEntryVisible(): boolean {
  return portalEntryVisible;
}

const _camWorld = new Matrix4();
const _entryWorld = new Matrix4();
const _camView = new Matrix4();
const _camProj = new Matrix4();
const _camVp = new Matrix4();
const _camFrustum = new Frustum();
const _entryCorners = new Float32Array(24);
const ENTRY_HALF_X = 1.7;
const ENTRY_HALF_Y = 2.2;
const ENTRY_WELL_DEPTH = 0.3;

function isEntryOutsideFrustum(planes: ArrayLike<number>, e: ArrayLike<number>): boolean {
  const c = _entryCorners;
  for (let i = 0; i < 8; i++) {
    const cx = i & 1 ? ENTRY_HALF_X : -ENTRY_HALF_X;
    const cy = i & 2 ? ENTRY_HALF_Y : -ENTRY_HALF_Y;
    const cz = i & 4 ? -ENTRY_WELL_DEPTH : 0;
    c[i * 3] = e[0] * cx + e[4] * cy + e[8] * cz + e[12];
    c[i * 3 + 1] = e[1] * cx + e[5] * cy + e[9] * cz + e[13];
    c[i * 3 + 2] = e[2] * cx + e[6] * cy + e[10] * cz + e[14];
  }
  for (let p = 0; p < 24; p += 4) {
    let outside = true;
    for (let i = 0; i < 24 && outside; i += 3) {
      if (planes[p] * c[i] + planes[p + 1] * c[i + 1] + planes[p + 2] * c[i + 2] + planes[p + 3] >= 0) {
        outside = false;
      }
    }
    if (outside) return true;
  }
  return false;
}

export interface PortalSystemHandles {
  portalPass: PortalPass;
  /**
   * Wave 5 (additive): the view back, meadow seen through the hall's exit quad. List it in the view's passes right
   * after `portalPass`. It draws only while the player is in the dungeon before the vestibule bend and the exit is
   * in view (no cost anywhere else).
   */
  exitPass: PortalPass;
  entry: Mesh3D;
  exit: Mesh3D;
  bindDungeon(dungeon: DungeonHandles): void;
  resize(width: number, height: number): void;
  checkCrossing(prevPos: Vector3, nextPos: Vector3, yawRef: { yaw: number }): boolean;
  updateZoneAtmosphere(playerPos: Vector3, dt: number): void;
}

export function buildPortalSystem(
  engine: DemoEngine,
  meadow: MeadowPortalInit,
  dungeon: DungeonHandles | null,
  inkFilter: InkFilterEffect,
): PortalSystemHandles {
  let dungeonRef: DungeonHandles | null = dungeon;
  const exitAnchor = dungeon?.exitAnchor ?? DUNGEON_ORIGIN;
  const q = typeof location === 'undefined' ? null : new URLSearchParams(location.search);
  const scaleParam = Number(q?.get('portalScale'));
  const hasExplicitScale = Number.isFinite(scaleParam) && scaleParam > 0;
  const FEED_SCALE = hasExplicitScale ? scaleParam : (PERF14.on ? 0.5 : 1.0);
  let activeFeedScale = FEED_SCALE;

  const makeScaledFeed = (scale: number): RenderTexture =>
    RenderTexture.create({
      width: Math.max(128, Math.round(engine.app.screen.width * scale)),
      height: Math.max(128, Math.round(engine.app.screen.height * scale)),
      format: 'rgba16float',
      antialias: AA.mode === 'msaa',
      resolution: engine.app.renderer.resolution,
    });
  const portalFeed = makeScaledFeed(FEED_SCALE);
  const tierFeeds = new Map<number, RenderTexture>([[Math.round(FEED_SCALE * 1000), portalFeed]]);
  // Share ONE portalFeed RenderTexture between entry and exit (mutually exclusive by zone) when PERF14.on.
  const exitFeed = LIVE_EXIT ? (PERF14.on ? portalFeed : makeScaledFeed(FEED_SCALE)) : null;
  const tierExitFeeds = LIVE_EXIT
    ? PERF14.on
      ? tierFeeds
      : new Map<number, RenderTexture>([[Math.round(FEED_SCALE * 1000), exitFeed!]])
    : null;

  const resizeFeedTo = (scale: number) => {
    if (hasExplicitScale || !PERF15.portalOpt) return;
    if (Math.abs(scale - activeFeedScale) < 1e-4) return;
    activeFeedScale = scale;
    const key = Math.round(scale * 1000);
    let nextEntry = tierFeeds.get(key);
    if (!nextEntry) {
      nextEntry = makeScaledFeed(scale);
      tierFeeds.set(key, nextEntry);
    }
    activeEntryFeed = nextEntry;
    portalPass.camera.renderTexture = nextEntry;
    if (entryLive) entryMaterial.textures.portal = nextEntry;
    if (tierExitFeeds) {
      let nextExit = tierExitFeeds.get(key);
      if (!nextExit) {
        nextExit = makeScaledFeed(scale);
        tierExitFeeds.set(key, nextExit);
      }
      exitPass.camera.renderTexture = nextExit;
      if (exitRim) exitRim.material.textures.portal = nextExit;
    }
  };

  const portalQuadGeo = new PlaneGeometry({ width: 3.4, height: 4.4 });
  const entryPainting = createEntryPaintingTexture();
  let activeEntryFeed = portalFeed;
  let entryLive = false;

  // Entry: starts on the stylized vestibule painting while Stage-2 dungeon assets/pipelines finish loading,
  // then swaps to the live feed once drawn, plus the energy rim (portalEnergyBit, irisPortalBit).
  const entryMaterial = new PortalMaterial({ texture: entryPainting, extraBits: [portalEnergyBit, irisPortalBit] });
  const anchor = meadow.portalArchAnchor;
  entryMaterial.data.spFrame = [anchor.x, anchor.y, anchor.z + PORTAL_ARCH.quadZ, 0];
  entryMaterial.data.spShape = portalArchShape();
  entryMaterial.data.spParams = [1, 0.22, 1, 0];
  entryMaterial.data.spShim = [...PORTAL_SHIMMER];
  // rim palette (wave 6, magic-6's ENTRY_RIM, default 'C' = ember gold / amethyst; 'today' = the wave-5 cyan / magenta):
  // written at creation so the GI bake reads it. Lead-approved call site.
  let rimPick: EntryRimPick = ENTRY_RIM.pick;
  applyEntryRim(entryMaterial, rimPick);
  // Rim animation runs on the look clock (spParams.w), so frozen captures reproduce exactly.
  registerLookTicker((time) => {
    const p = entryMaterial.data.spParams as Float32Array;
    p[3] = time;
    entryMaterial.update();
  });

  // 3B kinetic iris (wave 6): stone blades with brass tips in the arch head (portalIris.ts, architecture) and the
  // edge they cut on this quad (irisPortalBit, magic-6). `open` follows the nearer portal (updateZoneAtmosphere).
  // OFF until the 3B gate (PORTAL_IRIS.on): blades hidden, edge inert; `__sunlitPortal.iris(true)` turns both on.
  const iris = buildPortalIris(meadow.root, anchor, meadow.landmarkMaterials);
  let irisOn = false;
  let irisForce = -1;
  const setIris = (on: boolean) => {
    if (on === irisOn) return;
    irisOn = on;
    iris.setOn(on);
    if (on) {
      setupIrisPortal(entryMaterial, {
        frame: [anchor.x, anchor.y, anchor.z + PORTAL_ARCH.quadZ],
        shape: portalArchShape(),
        blades: PORTAL_IRIS.blades,
        layout: 'head',
        seamStart: 0,
        insetRest: PORTAL_IRIS.insetRest,
        // option 1: the blades stand at the front of the reveal; the edge reprojects the tips from their mid-plane
        tipDz: PORTAL_IRIS.tipZ - PORTAL_ARCH.quadZ,
        rim: rimPick,
      });
      setIrisOpen(entryMaterial, iris.open);
    } else {
      // edge off (magic-6's tune() writes it back on: turn the iris on before tuning it)
      (entryMaterial.data.mgiFrame as Float32Array)[3] = 0;
      entryMaterial.update();
    }
  };
  setIris(PORTAL_IRIS.on);

  const entry = new Mesh3D({
    geometry: portalQuadGeo,
    material: entryMaterial,
    position: {
      x: meadow.portalArchAnchor.x,
      y: meadow.portalArchAnchor.y + 2.2,
      z: meadow.portalArchAnchor.z + 0.05,
    },
    label: 'portal-entry',
    parent: engine.worldRoot,
  });

  // Exit: the live meadow through the same arch-shaped energy rim (dungeon-side colours), or the wave-1 painting.
  const exitRim = exitFeed
    ? createExitPortalMaterial(exitFeed, { x: exitAnchor.x, y: exitAnchor.y, z: exitAnchor.z + 0.05 })
    : null;
  // the painting is also the runtime fallback: until `exitPass` is in the view's pass list (main.ts), nothing renders
  // the feed, so the exit shows the painting instead of an empty feed
  const paintingMaterial = new FlatMaterial({ baseColorTexture: createExitPaintingTexture() });
  let exitLive = false;
  const exit = new Mesh3D({
    geometry: portalQuadGeo,
    // seen from inside the vestibule only (the entry feed clips it)
    material: paintingMaterial,
    position: {
      x: exitAnchor.x,
      y: exitAnchor.y + 2.2,
      z: exitAnchor.z + 0.05,
    },
    // PortalPass keeps the exit's local +Z side (mirrorCameraThroughPortal / portalExitClipPlane): the hall lies
    // at world -Z, so the exit must face it. Unrotated, the feed showed the empty space behind the threshold.
    rotation: { x: 0, y: Math.PI, z: 0 },
    label: 'portal-exit',
    parent: engine.worldRoot,
  });

  // Portal wells (wave 5): in the last frame before a crossing the camera stands < 0.1 m from the quad, its near
  // plane clips the quad, and that frame showed what lies behind it (the meadow past the arch, the hall's dark wall
  // backing). A second plane 0.3 m behind each quad, inside the arch's own stone depth, uses the same material: the
  // feed is sampled by screen position, so it shows the same view. Single-sided, hidden with its quad.
  const WELL = 0.3;
  const entryWell = new Mesh3D({
    geometry: portalQuadGeo,
    material: entryMaterial,
    position: { x: entry.position.x, y: entry.position.y, z: entry.position.z - WELL },
    castShadow: false,
    receiveShadow: false,
    label: 'portal-entry-well',
    parent: engine.worldRoot,
  });
  const exitWell = exitRim
    ? new Mesh3D({
        geometry: portalQuadGeo,
        material: exitRim.material,
        position: { x: exit.position.x, y: exit.position.y, z: exit.position.z + WELL },
        rotation: { x: 0, y: Math.PI, z: 0 },
        castShadow: false,
        receiveShadow: false,
        label: 'portal-exit-well',
        parent: engine.worldRoot,
      })
    : null;

  const portalPass: PortalPass = PERF14.on
    ? new LivePortalPass({
        entry,
        exit,
        texture: portalFeed,
        maxDistance: 70,
        outline: false,
        adaptive: PERF15.portalOpt && !hasExplicitScale,
        onAdaptiveScale: resizeFeedTo,
        gate: () => entry.visible && (isDungeonReady() || getBootPrecompileTier() === 2),
      })
    : new PortalPass({
        entry,
        exit,
        texture: portalFeed,
      });

  // The view back: the quads swapped. The exit quad faces the hall (its +Z), the entry quad faces the meadow (its +Z),
  // so the pass stands its camera just behind the meadow arch, as far as the viewer stands in front of the exit.
  let exitFeedOn = false;
  const exitPass: PortalPass = new LivePortalPass({
    entry: exit,
    exit: entry,
    texture: exitFeed ?? portalFeed,
    outline: true,
    adaptive: PERF15.portalOpt && !hasExplicitScale,
    onAdaptiveScale: resizeFeedTo,
    gate: () => exitFeedOn,
  });

  // capture/debug hook (architecture): `__sunlitPortal.exitRim('sun' | 'goldCyan' | 'cyan')`, and the passes, so a
  // capture job can list exitPass before main.ts does
  const portalDebug = {
    portalPass,
    exitPass,
    exitRim: (style: ExitRimStyle) => exitRim?.setRimStyle(style),
    feedOn: () => exitFeedOn,
    feedFrames: () => (exitPass as LivePortalPass).drawnFrames,
    /** Which portal feeds can draw this frame (the entry feed needs the entry quad visible). */
    feeds: () => ({ entry: entry.visible, exit: exitFeedOn, exitLive }),
    /** Capture A/B: false = no fog hold (the wave-4 fog). */
    fogHold: true,
    /** Capture A/B: refraction shimmer on both portals (haze m, red/blue split m); shimmer(0, 0) = off. */
    shimmer: (haze: number = PORTAL_SHIMMER[0], chroma: number = PORTAL_SHIMMER[1]) => {
      for (const m of [entryMaterial, exitRim?.material]) {
        if (!m) continue;
        const v = m.data.spShim as Float32Array;
        v[0] = haze;
        v[1] = chroma;
        m.update();
      }
    },
    /** 3B switch at runtime (captures, the 3B gate): blades + edge; no argument = read. */
    iris: (on?: boolean) => {
      if (on !== undefined) setIris(on);
      return irisOn;
    },
    /** 3B: the blades' open value (0 = rest, 1 = open). */
    irisOpen: () => iris.open,
    /** Entry rim palette at runtime ('C' | 'today') plus the arch stone bounce, then a probe rebake so the GI follows. */
    rim: (pick: EntryRimPick = ENTRY_RIM.pick) => {
      rimPick = pick;
      applyEntryRim(entryMaterial, pick);
      applyArchGlowRim(pick);
      (globalThis as { __sunlitLook?: { probeRebake?: () => unknown } }).__sunlitLook?.probeRebake?.();
      return rimPick;
    },
    /** 3B capture override: 0..1 forces the blades and the edge; -1 (default) = from the camera distance. */
    irisForce: (v: number = -1) => {
      irisForce = v;
    },
  };
  (globalThis as unknown as { __sunlitPortal?: unknown }).__sunlitPortal = portalDebug;

  let rearmCooldown = 0;
  let zoneBlend = 0; // 0 = meadow, 1 = dungeon
  // Fog hold (wave 5): the fog is one uniform per frame for every camera, so while the view back can be seen the fog
  // stays at meadow values; it eases to the dungeon fog past the bend. fogEase follows zoneBlend's rate and is set
  // to it on a jump (bookmark, trailer cut, capture camera), so the dungeon views keep their exact fog.
  let fogEase = 0;
  const lastPos = new Vector3();
  let hasLast = false;
  const feedEye = { x: 0, y: 0, z: 0 };

  registerBootPrecompileHook((active) => {
    const tier = getBootPrecompileTier();
    if (active && tier === 1) {
      if (exitWell) {
        exitWell.position.set(exit.position.x, exit.position.y, exit.position.z + WELL);
        exitWell.visible = false;
      }
      entry.visible = true;
      entryWell.visible = true;
      exitFeedOn = false;
      engine.dungeonRoot.visible = true;
      (dungeonRef as { setRoomVisibility?: (inDng: boolean, portalVis: boolean, camDist: number) => void } | null)?.setRoomVisibility?.(
        false,
        true,
        50,
      );
    } else if (active) {
      if (exitWell) {
        exitWell.position.set(0, 1.8, -5);
        exitWell.visible = true;
      }
      engine.dungeonRoot.visible = true;
      (dungeonRef as { setRoomVisibility?: (inDng: boolean, portalVis: boolean, camDist: number) => void } | null)?.setRoomVisibility?.(
        true,
        true,
        0,
      );
    } else {
      if (exitWell) {
        exitWell.position.set(exit.position.x, exit.position.y, exit.position.z + WELL);
        exitWell.visible = exitFeedOn;
      }
      const inDng = engine.telemetry.zone === 'dungeon';
      (dungeonRef as { setRoomVisibility?: (inDng: boolean, portalVis: boolean, camDist: number) => void } | null)?.setRoomVisibility?.(
        inDng,
        entry.visible,
        0,
      );
    }
  });

  const prevOnRender = engine.view3d.onRender;
  engine.view3d.onRender = (renderer) => {
    prevOnRender?.(renderer);
    if (!PERF14.on) return;
    if (isBootWarmupActive()) {
      const tier = getBootPrecompileTier();
      if (tier === 1) {
        entry.visible = true;
        entryWell.visible = true;
        exit.visible = false;
        exitFeedOn = false;
        if (exitWell) exitWell.visible = false;
        engine.dungeonRoot.visible = false;
        return;
      }
      const inDng = engine.telemetry.zone === 'dungeon';
      const live = exitRim !== null && engine.view3d.passes.includes(exitPass);
      if (live !== exitLive) {
        exitLive = live;
        exit.material = live && exitRim ? exitRim.material : paintingMaterial;
      }
      entry.visible = !inDng;
      entryWell.visible = entry.visible;
      exit.visible = true;
      exitFeedOn = live && inDng;
      if (exitWell && !isBootPrecompiling()) exitWell.visible = exitFeedOn;
      engine.dungeonRoot.visible = true;
      (dungeonRef as { setRoomVisibility?: (inDng: boolean, portalVis: boolean, camDist: number) => void } | null)?.setRoomVisibility?.(
        true,
        true,
        0,
      );
      return;
    }
    const dngReady = isDungeonReady();
    if (dngReady) engine.ensureDungeonAttached();
    if (!entryLive && dngReady && (portalPass as LivePortalPass).drawnFrames > 0) {
      entryMaterial.textures.portal = activeEntryFeed;
      entryMaterial.update();
      entryLive = true;
    }
    const inDungeon = engine.telemetry.zone === 'dungeon';
    exit.visible = inDungeon || dngReady;
    const cam = engine.view3d.camera;
    cam.getGlobalTransform(_camWorld);
    entry.getGlobalTransform(_entryWorld);
    const cp = _camWorld.elements;
    const ep = _entryWorld.elements;
    const camDist = Math.hypot(cp[12] - ep[12], cp[13] - ep[13], cp[14] - ep[14]);
    if (!dngReady && !inDungeon && camDist < 22) {
      boostTier2Compile();
    }
    if (!dngReady || inDungeon || !entry.visible || camDist > 70) {
      portalEntryVisible = false;
    } else {
      _camView.getInverse(_camWorld);
      const w = Math.max(1, engine.view3d.width || engine.app.screen.width);
      const h = Math.max(1, engine.view3d.height || engine.app.screen.height);
      cam.computeProjection(w / h, _camProj);
      _camVp.multiplyMatrices(_camProj, _camView);
      _camFrustum.setFromProjectionMatrix(_camVp);
      portalEntryVisible = !isEntryOutsideFrustum(_camFrustum.planesData, ep);
    }
    engine.dungeonRoot.visible = inDungeon || portalEntryVisible;
    (dungeonRef as { setRoomVisibility?: (inDng: boolean, portalVis: boolean, camDist: number) => void } | null)?.setRoomVisibility?.(
      inDungeon,
      portalEntryVisible,
      camDist,
    );
  };

  return {
    portalPass,
    exitPass,
    entry,
    exit,
    bindDungeon(d: DungeonHandles) {
      dungeonRef = d;
    },
    resize(width: number, height: number) {
      const res = engine.app.renderer.resolution;
      for (const [key, tex] of tierFeeds) {
        const sc = key / 1000;
        tex.resize(Math.max(128, Math.round(width * sc)), Math.max(128, Math.round(height * sc)), res);
      }
      if (tierExitFeeds && tierExitFeeds !== tierFeeds) {
        for (const [key, tex] of tierExitFeeds) {
          const sc = key / 1000;
          tex.resize(Math.max(128, Math.round(width * sc)), Math.max(128, Math.round(height * sc)), res);
        }
      }
      if (portalPass instanceof LivePortalPass) portalPass.invalidate();
      if (exitPass instanceof LivePortalPass) exitPass.invalidate();
    },
    checkCrossing(prevPos: Vector3, nextPos: Vector3, yawRef: { yaw: number }): boolean {
      if (rearmCooldown > 0) {
        const distEntry = Math.abs(nextPos.z - entry.position.z);
        const distExit = Math.abs(nextPos.z - exit.position.z);
        if (distEntry > 0.55 && distExit > 0.55) {
          rearmCooldown = 0;
        }
        return false;
      }

      // 1. Meadow -> Dungeon crossing (walking -Z across entry.position.z)
      if (
        engine.telemetry.zone === 'meadow' &&
        prevPos.z >= entry.position.z &&
        nextPos.z < entry.position.z &&
        Math.abs(nextPos.x - entry.position.x) < 1.45 &&
        nextPos.y >= meadow.portalArchAnchor.y &&
        nextPos.y <= meadow.portalArchAnchor.y + 4.3
      ) {
        const dx = nextPos.x - entry.position.x;
        const dy = nextPos.y - meadow.portalArchAnchor.y;
        const dz = nextPos.z - entry.position.z;
        const anchorExit = dungeonRef?.exitAnchor ?? exitAnchor;
        nextPos.set(exit.position.x + dx, anchorExit.y + dy, exit.position.z + dz - 0.15);
        prevPos.copyFrom(nextPos);
        rearmCooldown = 1;
        engine.setZone('dungeon');
        engine.taa.reset();
        if (portalPass instanceof LivePortalPass) portalPass.invalidate();
        if (exitPass instanceof LivePortalPass) exitPass.invalidate();
        engine.audio.emit('portal_cross', { direction: 'enter' });
        dungeonRef?.triggerRunePulse(new Vector3(anchorExit.x, anchorExit.y, anchorExit.z - 2), 0);
        return true;
      }

      // 2. Dungeon -> Meadow crossing (walking +Z back through exit.position.z)
      const anchorExit = dungeonRef?.exitAnchor ?? exitAnchor;
      if (
        engine.telemetry.zone === 'dungeon' &&
        prevPos.z <= exit.position.z &&
        nextPos.z > exit.position.z &&
        Math.abs(nextPos.x - exit.position.x) < 1.45 &&
        nextPos.y >= anchorExit.y &&
        nextPos.y <= anchorExit.y + 4.3
      ) {
        const dx = nextPos.x - exit.position.x;
        const dy = nextPos.y - anchorExit.y;
        const dz = nextPos.z - exit.position.z;
        nextPos.set(entry.position.x + dx, meadow.portalArchAnchor.y + dy, entry.position.z + dz + 0.15);
        prevPos.copyFrom(nextPos);
        rearmCooldown = 1;
        engine.setZone('meadow');
        engine.taa.reset();
        if (portalPass instanceof LivePortalPass) portalPass.invalidate();
        if (exitPass instanceof LivePortalPass) exitPass.invalidate();
        (meadow as { sun?: { refreshShadows?: () => void } }).sun?.refreshShadows?.();
        engine.audio.emit('portal_cross', { direction: 'exit' });
        void yawRef;
        return true;
      }

      return false;
    },
    updateZoneAtmosphere(playerPos: Vector3, dt: number) {
      const inDungeon = engine.telemetry.zone === 'dungeon';
      const pastBend = inDungeon && (dungeonRef?.isPastVestibuleBend(playerPos) ?? false);

      // Hide meadow once safely past the 90-deg vestibule bend (zero portal occlusion issues)
      engine.overworldRoot.visible = !pastBend;
      meadow.sun.visible = !pastBend;
      entry.visible = !inDungeon;
      // the view back renders only where it can be seen: in the hall, before the bend (the pass adds its own
      // facing and frustum test)
      // live only while the view renders the exit pass (main.ts lists it); else the painting
      const live = exitRim !== null && engine.view3d.passes.includes(exitPass);
      if (live !== exitLive) {
        exitLive = live;
        exit.material = live && exitRim ? exitRim.material : paintingMaterial;
      }
      exitFeedOn = live && inDungeon && !pastBend;
      entryWell.visible = entry.visible;
      if (exitWell) exitWell.visible = exitFeedOn;
      // the meadow ground cover cuts its LOD slots on the CPU from one eye: while the view back can draw, that eye
      // is the feed camera (the quads differ by a pure translation, so feed eye = view eye + entry - exit). Set
      // after this frame's foliage update: it applies from the next frame (the LOD re-cuts every 0.75 m anyway).
      if (exitFeedOn) {
        const cam = engine.view3d.camera.position;
        feedEye.x = cam.x + entry.position.x - exit.position.x;
        feedEye.y = cam.y + entry.position.y - exit.position.y;
        feedEye.z = cam.z + entry.position.z - exit.position.z;
        groundCoverLodEye.eye = feedEye;
      } else {
        groundCoverLodEye.eye = null;
      }

      const targetBlend = inDungeon ? 1 : 0;
      const ease = 1 - Math.exp(-4.5 * dt);
      zoneBlend += (targetBlend - zoneBlend) * ease;

      // Fog / hemisphere / paper-ink palette for this blend (src/look/zoneAtmosphere.ts)
      applyZoneAtmosphere(engine, inkFilter, zoneBlend);

      // 3B: the blades open as the camera nears either portal (entry, or the exit with its view back); the edge on
      // the entry quad follows the same value. Measured to the springline centre of each opening.
      if (irisOn) {
        const eye = engine.view3d.camera.position;
        const ex = dungeonRef?.exitAnchor ?? exitAnchor;
        const dEntry = Math.hypot(eye.x - anchor.x, eye.y - anchor.y - PORTAL_ARCH.spring, eye.z - anchor.z - PORTAL_ARCH.quadZ);
        const dExit = Math.hypot(eye.x - ex.x, eye.y - ex.y - PORTAL_ARCH.spring, eye.z - ex.z - 0.05);
        const open = irisForce >= 0 ? irisForce : irisOpenFor(Math.min(dEntry, dExit));
        iris.setOpen(open);
        setIrisOpen(entryMaterial, open);
      }

      if (!exitLive || !portalDebug.fogHold) return;
      // a jump (> 2 m in one frame: a cut, a bookmark, or a portal crossing teleport): restart the fog ease from
      // zoneBlend (dungeon views keep their exact fog; after a crossing either way the target is 0 = meadow fog)
      const jumped =
        hasLast && Math.hypot(lastPos.x - playerPos.x, lastPos.y - playerPos.y, lastPos.z - playerPos.z) > 2.0;
      if (jumped) {
        if (portalPass instanceof LivePortalPass) portalPass.invalidate();
        if (exitPass instanceof LivePortalPass) exitPass.invalidate();
      }
      lastPos.copyFrom(playerPos);
      hasLast = true;
      const fogTarget = pastBend ? 1 : 0;
      if (jumped) fogEase = fogTarget > 0 ? zoneBlend : 0;
      else fogEase += (fogTarget - fogEase) * ease;
      const fogK = Math.min(zoneBlend, fogEase);
      if (fogK < zoneBlend - 1e-4) {
        engine.fog.color = lerpHexColor(MEADOW_FOG.color, DUNGEON_FOG.color, fogK);
        engine.fog.near = lerp(MEADOW_FOG.near, DUNGEON_FOG.near, fogK);
        engine.fog.far = lerp(MEADOW_FOG.far, DUNGEON_FOG.far, fogK);
        engine.view3d.background = engine.fog.color;
      }
    },
  };
}
