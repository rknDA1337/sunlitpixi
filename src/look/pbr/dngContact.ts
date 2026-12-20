import type { Container3D, ShaderBit } from '@pixi/3d';
import type { ToonMaterial } from '@pixi/3d/extras';
import { NAVE } from '../../world/dungeon/nave/naveKit';
import { registerLookTicker } from '../lookClock';
import { SLICE } from './sliceFlag';

/** World y of the nave floor top (DUNGEON_ORIGIN y -80, as dngCircuits.ts): only roots standing on it cast a contact. */
const FLOOR_TOP_Y = -80 + NAVE.floorY + NAVE.floorTop;

/**
 * Nave skeleton floor contact (dng-8, wave 8, Neon j3 item 4; `?slice=1` only, `dngContact=0` = off).
 * The skeletons already carry pbr-8's soft disc (SkeletonEntity, a transparent quad), but in the slice the GI adds the
 * floor's light back after the transparent pass (the disc only turned the floor grey: (60,53,109) -> (44,40,74) under the
 * feet, around it (38,32,107)), so the feet read unseated. This bit darkens the nave stone's albedo itself under each
 * skeleton root, so the direct light and the GI both see it: radial falloff to CONTACT.r, x (1 - CONTACT.k) at the centre,
 * only within ~0.1 m of the root height (walls, the rose step faces do not take it). The roots come from SkeletonEntity
 * (addContactCaster) and are read per frame from their world matrix, so the contact follows the patrol. The line-key
 * floor lin (0.024, 0.026, 0.06) holds (r, g > 0.02).
 */
const N = 6;
const dq: URLSearchParams | null = typeof location === 'undefined' ? null : new URLSearchParams(location.search);
const dqNum = (k: string, d: number): number => {
  const v = Number(dq?.get(k) ?? NaN);
  return Number.isFinite(v) ? v : d;
};
export const DNG_CONTACT = {
  on: SLICE.on && dq?.get('dngContact') !== '0',
  /** radius (m) and centre darkening (Neon j3: radial r 0.42 m, alpha 0.48); knobs `dngContactR`, `dngContactK` */
  r: dqNum('dngContactR', 0.5),
  k: Math.min(1, Math.max(0, dqNum('dngContactK', 0.75))),
};
const roots: Container3D[] = [];
const mats: ToonMaterial[] = [];
const IDENT = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];

const slots = Array.from({ length: N }, (_, i) => i);
export const dngContactBit: ShaderBit = {
  name: 'dngContact',
  bindings: { material: Object.fromEntries([...slots.map((i) => [`dcC${i}`, 'vec4<f32>']), ['dcCk', 'vec4<f32>']]) },
  gpu: {
    header: /* wgsl */ `
fn dngContactAt(w: vec3<f32>, c: vec4<f32>, k: vec4<f32>) -> f32 {
  let d = w - c.xyz;
  let r = length(d.xz) / max(k.x, 1e-3);
  return 1.0 - c.w * k.y * (1.0 - smoothstep(0.15, 1.0, r)) * (1.0 - smoothstep(0.05, 0.12, abs(d.y)));
}
`,
    fragment: {
      material: /* wgsl */ `
  {
    var dcCs = 1.0;
${slots.map((i) => `    dcCs = min(dcCs, dngContactAt(input.vPosition, material.dcC${i}, material.dcCk));`).join('\n')}
    albedo = max(albedo * dcCs, min(albedo, vec3<f32>(0.024, 0.026, 0.06)));
  }
`,
    },
  },
};

/**
 * The lit-colour multiply (lobePostLighting; appended to the nave floor shade by dngStone.patchFloorShade, so it runs after
 * the rig lights and the floor shade). The nave floor albedo already sits near the line-key floor, so the albedo cut alone
 * barely shows (k 1: (44,40,74) -> (39,37,59) under the feet); scaling the lit colour keeps its hue ratios, so the ink
 * line key (r, g < 0.012 b) cannot newly trigger.
 */
export const CONTACT_POST_WGSL = /* wgsl */ `
  {
    var dcCm = 1.0;
${slots.map((i) => `    dcCm = min(dcCm, dngContactAt(input.vPosition, material.dcC${i}, material.dcCk));`).join('\n')}
    finalColor *= dcCm;
  }
`;

const visible = (n: Container3D | null): boolean => {
  for (let p: Container3D | null = n; p; p = p.parent as Container3D | null) if (p.visible === false || p.destroyed) return false;
  return true;
};

/** Writes the slots from the roots (unused / hidden slots off). */
function sync(): void {
  if (mats.length === 0) return;
  for (const m of mats) {
    for (let i = 0; i < N; i++) {
      const r = roots[i];
      if (r && visible(r)) {
        // the parent's world matrix (static nave containers) x the root's local position: world matrices update only
        // at render, so the root's own matrix lags a whole `__sunlit.advance()` in captures (one frame in play)
        const e = ((r.parent as Container3D | null)?.worldTransform.elements ?? IDENT) as ArrayLike<number>;
        const p = r.position;
        const wy = e[1] * p.x + e[5] * p.y + e[9] * p.z + e[13];
        // the snail rider (main.ts riderSkeleton, ~0.55 m up on its shell) and any root off the floor cast nothing
        m.data[`dcC${i}`] = [
          e[0] * p.x + e[4] * p.y + e[8] * p.z + e[12],
          wy,
          e[2] * p.x + e[6] * p.y + e[10] * p.z + e[14],
          Math.abs(wy - FLOOR_TOP_Y) < 0.15 ? 1 : 0,
        ];
      } else m.data[`dcC${i}`] = [0, -1e4, 0, 0];
    }
    m.update();
  }
}

/** Binds the nave stone material (called from dngStone('nave').bind). */
export function bindContact(m: ToonMaterial): void {
  if (!DNG_CONTACT.on) return;
  m.data.dcCk = [DNG_CONTACT.r, DNG_CONTACT.k, 0, 0];
  for (let i = 0; i < N; i++) m.data[`dcC${i}`] = [0, -1e4, 0, 0];
  m.update();
  if (mats.length === 0) registerLookTicker(sync);
  mats.push(m);
}

/** A skeleton root (SkeletonEntity, SLICE only): its floor contact follows it. */
export function addContactCaster(root: Container3D): void {
  if (DNG_CONTACT.on && roots.length < N) roots.push(root);
}
