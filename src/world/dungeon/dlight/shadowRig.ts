import { BatchedMesh3D, Container3D, Matrix4, Mesh3D, RenderPassBit, SpotLight } from '@pixi/3d';
import type { ToonMaterial } from '@pixi/3d/extras';
import { CAMERA_BUS } from '../../../director/cameraBus';
import { getBootPrecompileTier, registerBootPrecompileHook } from '../../../engine/bootCompile';
import { registerLookTicker } from '../../../look/lookClock';
import { brazierFlicker } from './fireRig';
import { DLIGHT_RT, onDlightToggle } from './dlightDebug';

/**
 * dlight-13 (wave 13, opt-in `dlight13=1&dshadow13=1`): shadow-casting dungeon lights.
 *
 * The nave walls and floor are lit by the custom rig (vestibuleLight.ts), not by the engine's light loop. So each hero
 * brazier gets a SpotLight with castShadow and intensity 0: a shadow camera only (the engine renders its depth into a
 * shadow-array slot). The rig bit then multiplies that rig light by `calculateShadow(slot, ...)` (vestibuleLight.ts,
 * `vlShadowK`). The slot (`_shadowDataIndex`) is claimed by the engine each frame in light order: read back here each
 * look tick (one frame late, stable while the light set is stable) and written to the rig uniforms.
 * The spot position jitters a few cm in phase with the rig's fire flicker, so the shadows breathe with the flame.
 * Engine notes: the spot's shadow near plane is 1 m (the brazier's own bowl does not cast), far = range.
 */
export const SHADOW_SPOTS_MAX = 4;

export interface ShadowRigHost {
  /** rig light i uses shadow descriptor k (0..3), or -1 = none */
  setShadowLight(i: number, k: number): void;
  forEachMaterial(cb: (m: ToonMaterial) => void): void;
}

interface Spot {
  light: SpotLight;
  rigIndex: number;
  base: { x: number; y: number; z: number };
  aim: { x: number; y: number; z: number };
}

const tmpM = new Matrix4();
const tmpP = new Matrix4();

/** `lookAt` takes a WORLD-space target: map a parent-space point through the parent's world transform. */
function toWorld(parent: Container3D, p: { x: number; y: number; z: number }): { x: number; y: number; z: number } {
  const e = parent.getGlobalTransform(tmpP, false).elements;
  return {
    x: e[0] * p.x + e[4] * p.y + e[8] * p.z + e[12],
    y: e[1] * p.x + e[5] * p.y + e[9] * p.z + e[13],
    z: e[2] * p.x + e[6] * p.y + e[10] * p.z + e[14],
  };
}

/**
 * @param parent   container in the space of `lights` (dungeon-local for the nave rig)
 * @param lights   rig light positions (parent space), rig order
 * @param heroes   rig indices that cast (<= 4)
 * @param aimAt    per hero: the parent-space point the cone axis passes through
 */
export function installShadowSpots(
  host: ShadowRigHost,
  parent: Container3D,
  lights: { x: number; y: number; z: number }[],
  heroes: number[],
  aimAt: (i: number) => { x: number; y: number; z: number },
  opts: { cone?: number; range?: number; bias?: number; normalBias?: number } = {},
): SpotLight[] {
  const cone = opts.cone ?? 68;
  const cosOuter = Math.cos(((cone - 4) * Math.PI) / 180);
  const spots: Spot[] = heroes.slice(0, SHADOW_SPOTS_MAX).map((i, k) => {
    const p = lights[i];
    const light = new SpotLight({
      color: 0xff9a3c,
      intensity: 0,
      range: opts.range ?? 13,
      coneAngle: cone,
      penumbra: 0,
      castShadow: true,
      shadow: { bias: opts.bias ?? 0.0006, normalBias: opts.normalBias ?? 0.045, update: 'manual' },
      position: { x: p.x, y: p.y, z: p.z },
      label: `dlight-shadow-spot-${k}`,
    });
    parent.addChild(light);
    const aim = aimAt(i);
    light.lookAt(toWorld(parent, aim));
    host.setShadowLight(i, k);
    return { light, rigIndex: i, base: { ...p }, aim };
  });
  // dev: `__dlight13Spots[k].aim` / `.light.coneAngle` can be changed live (A/B steps)
  (globalThis as { __dlight13Spots?: unknown }).__dlight13Spots = spots;

  const slots = new Float32Array([-1, -1, -1, -1]);
  const dirs: Float32Array[] = [
    new Float32Array([0, -1, 0, 2]),
    new Float32Array([0, -1, 0, 2]),
    new Float32Array([0, -1, 0, 2]),
    new Float32Array([0, -1, 0, 2]),
  ];
  const wanted = (): boolean => DLIGHT_RT.shadows && CAMERA_BUS.zone === 'dungeon';
  const writeMaterials = () =>
    host.forEachMaterial((m) => {
      const shI = m.data.vlShI as Float32Array | undefined;
      if (shI) shI.set(slots);
      else m.data.vlShI = slots;
      for (let k = 0; k < 4; k++) {
        const key = `vlSh${k}`;
        const dst = m.data[key] as Float32Array | undefined;
        if (dst) dst.set(dirs[k]);
        else m.data[key] = dirs[k];
      }
      m.update();
    });
  const setVisible = (vis: boolean) => {
    for (const s of spots) {
      // (MeadowLighting workaround) a hidden casting light leaves a stale map bound: the cast flag follows visibility
      if (s.light.visible !== vis) s.light.visible = vis;
      if (s.light.castShadow !== vis) s.light.castShadow = vis;
    }
  };
  let lastTime = 0;
  const updateSpot = (s: Spot, k: number, time: number, vis: boolean) => {
    const L = s.light;
    const f = brazierFlicker(s.rigIndex, time);
    const j = s.rigIndex * 1.7;
    L.position.set(
      s.base.x + 0.035 * Math.sin(time * 7.3 + j) * Math.sin(time * 3.1 + j * 0.5),
      s.base.y + (0.05 * (f - 1)) / 0.14,
      s.base.z + 0.035 * Math.sin(time * 9.1 + j * 1.3),
    );
    L.lookAt(toWorld(parent, s.aim));
    const idx = (L as unknown as { _shadowDataIndex?: number })._shadowDataIndex;
    slots[k] = vis && typeof idx === 'number' ? idx : -1;
    const w = L.getGlobalTransform(tmpM, false).elements;
    // the spot shines along its local -Z
    const dx = -w[8];
    const dy = -w[9];
    const dz = -w[10];
    const dl = Math.hypot(dx, dy, dz) || 1;
    const dk = dirs[k];
    dk[0] = dx / dl;
    dk[1] = dy / dl;
    dk[2] = dz / dl;
    dk[3] = cosOuter;
    L.refreshShadows();
  };
  // runtime A/B (`__dlight13.shadows(false)`): off at once (no shadow pass, the rig skips the lookups)
  onDlightToggle('shadows', (on) => {
    const vis = on && wanted();
    setVisible(vis);
    if (!vis) {
      slots.fill(-1);
      writeMaterials();
    } else {
      for (let k = 0; k < spots.length; k++) updateSpot(spots[k], k, lastTime, true);
      writeMaterials();
    }
  });
  // The engine claims the slots inside render: re-read them at every render's prerender too, so frozen captures
  // (look time does not move, so no look tick runs) pick up the claim one render later.
  let hooked = false;
  const readSlots = (): boolean => {
    const vis = wanted();
    let changed = false;
    for (let k = 0; k < spots.length; k++) {
      const idx = (spots[k].light as unknown as { _shadowDataIndex?: number })._shadowDataIndex;
      const v = vis && typeof idx === 'number' ? idx : -1;
      if (slots[k] !== v) changed = true;
      slots[k] = v;
    }
    return changed;
  };
  const hook = {
    prerender: (): void => {
      if (CAMERA_BUS.zone !== 'dungeon' && slots[0] === -1 && slots[1] === -1 && slots[2] === -1 && slots[3] === -1) return;
      if (readSlots()) writeMaterials();
    },
  };
  const attach = () => {
    if (hooked) return;
    const r = (globalThis as { __sunlit?: { engine?: { app?: { renderer?: { runners?: { prerender?: { add(h: unknown): void } } } } } } })
      .__sunlit?.engine?.app?.renderer;
    if (!r?.runners?.prerender) return;
    r.runners.prerender.add(hook);
    hooked = true;
  };
  registerBootPrecompileHook((active) => {
    if (active && DLIGHT_RT.shadows && getBootPrecompileTier() !== 1) {
      setVisible(true);
      for (const s of spots) s.light.refreshShadows();
    } else {
      setVisible(wanted());
    }
  });
  let wasActive = false;
  let stagger = 0;
  registerLookTicker((time, dt) => {
    lastTime = time;
    attach();
    if (CAMERA_BUS.zone !== 'dungeon' && dt !== 0) {
      if (wasActive) {
        wasActive = false;
        setVisible(false);
        slots.fill(-1);
        writeMaterials();
      }
      return;
    }
    const vis = wanted();
    setVisible(vis);
    if (!vis && dt !== 0) {
      if (wasActive) {
        wasActive = false;
        slots.fill(-1);
        writeMaterials();
      }
      return;
    }
    const engine = (globalThis as { __sunlit?: { engine?: { isFrozen?: boolean } } }).__sunlit?.engine;
    const refreshAll = !wasActive || dt === 0 || !!engine?.isFrozen;
    wasActive = vis;
    if (refreshAll) {
      for (let k = 0; k < spots.length; k++) updateSpot(spots[k], k, time, vis);
    } else if (spots.length > 0) {
      const k0 = stagger;
      const k1 = (stagger + 1) % spots.length;
      stagger = (stagger + 2) % spots.length;
      updateSpot(spots[k0], k0, time, vis);
      if (k1 !== k0) updateSpot(spots[k1], k1, time, vis);
    }
    writeMaterials();
  });
  return spots.map((s) => s.light);
}

/**
 * The nave meshes are built with `receiveShadow: false` (they had no shadow light): turn it on for every mesh or
 * batch slot under `roots` whose material is a rig material, so its shader gets the real `calculateShadow`
 * (else the engine's no-shadow variant returns 1). Meshes labelled in `casters` also cast (pillars, bowls).
 */
export function enableRigShadowReceivers(roots: Container3D[], host: ShadowRigHost, casters: string[] = []): { recv: number; cast: number } {
  const mats = new Set<unknown>();
  host.forEachMaterial((m) => mats.add(m));
  const out = { recv: 0, cast: 0 };
  const visit = (n: Container3D) => {
    const cast = casters.includes(n.label ?? '');
    if (n instanceof BatchedMesh3D) {
      n.items.forEach((it, i) => {
        if (!it) return;
        // the runtime slot carries its material (the public type does not list it)
        if (mats.has((it as unknown as { material?: unknown }).material) && !it.receiveShadow) {
          it.receiveShadow = true;
          n.invalidate(i);
          out.recv++;
        }
        if (cast) {
          n.setPassesAt(i, RenderPassBit.OPAQUE | RenderPassBit.SHADOW);
          out.cast++;
        }
      });
    } else if (n instanceof Mesh3D) {
      if (mats.has(n.material) && !n.receiveShadow) {
        n.receiveShadow = true;
        n.invalidate();
        out.recv++;
      }
      if (cast && !n.castShadow) {
        n.castShadow = true;
        out.cast++;
      }
    }
    for (const c of n.children) if (c instanceof Container3D) visit(c);
  };
  roots.forEach(visit);
  return out;
}

/**
 * Let slots of a BatchedMesh3D found by label cast shadows too (the bay batches are OPAQUE-only).
 * `slots`: a count (slots 0..n-1) or the slot indices.
 */
export function enableBatchShadows(root: Container3D, label: string, slots: number | number[]): boolean {
  const found = findByLabel(root, label);
  if (!(found instanceof BatchedMesh3D)) return false;
  const list = typeof slots === 'number' ? Array.from({ length: slots }, (_, i) => i) : slots;
  for (const i of list) found.setPassesAt(i, RenderPassBit.OPAQUE | RenderPassBit.SHADOW);
  return true;
}

function findByLabel(n: Container3D, label: string): Container3D | null {
  if (n.label === label) return n;
  for (const c of n.children) {
    if (c instanceof Container3D) {
      const r = findByLabel(c, label);
      if (r) return r;
    }
  }
  return null;
}
