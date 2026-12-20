import { Texture } from 'pixi.js';
import { registerLookTicker } from '../../lookClock';
import { SUN_DIR } from '../../palette';
import { PROBE_CTRL_ROW, PROBE_LOOKUP_WGSL, PROBE_ZONE_Y } from './probeGrid';
import { giProbeAtlas, probeGpu } from './SunlitProbeBakery';

/**
 * M2 probe grid in the toon shader (owner: lighting). celToonBit declares the texture slot giProbe and the
 * material field `zGi`, includes PROBE_TOON_WGSL in its header and calls `giProbeToon` in lobePostLighting;
 * applyToonLook (materials.ts) calls `probeMaterial(m, zone)`. Everything the probes do to a toon surface is here.
 *
 * zGi = (strength, bounce gain, fill floor, visibility contrast). strength 0 = off (a material that never went
 * through applyToonLook keeps the zero default and renders as before). x also marks the class: strength x 1 (zone),
 * x 2 (leaves: backlit glow, a quarter of the cool tint), x 3 (bark: `barkCool` of the cool tint),
 * x 4 (stone: `stoneCool` of the cool tint; wave 5, neutral grey stone in tree shade read royal blue).
 *   fill  x= mix(1, mix(floor, 1, vis^contrast), strength)   vis = sky visibility (meadow) / openness (dungeon) for
 *            the surface normal, relative to open flat ground (1 = as open as a lawn)
 *   + shadow albedo x bounce(n) x gain x strength (half on the lit side)
 * Console / captures: `__sunlitLook.probes(0 | 1)`.
 */

/** The material texture slot celToonBit declares (`textures: ['giProbe']`). */
export const PROBE_TEXTURES = { giProbe: new Texture({ source: giProbeAtlas, label: 'giProbeAtlas' }) };

/**
 * Per class: bounce gain, fill floor (fully closed in), visibility contrast. A class is the zone, except the leaf
 * cards and bushes (toon family `foliage`): leaf-to-leaf bounce is green light that flattens the dark gaps of a
 * crown, so leaves take little bounce and deep occlusion (the crown cores end darker than with M1 alone).
 */
export const PROBE_LOOK = {
  meadow: { bounce: 1.0, floor: 0.4, contrast: 1.6 },
  dungeon: { bounce: 0.9, floor: 0.6, contrast: 1.0 },
  leaves: { bounce: 0.15, floor: 0.2, contrast: 2.6 },
  // toon family `bark` (meadow): meadow values with reduced cool tint so pale birch bark stays natural
  bark: { bounce: 1.0, floor: 0.4, contrast: 1.6 },
  // toon families stone / mossStone / cliff / path (meadow): the meadow values, less cool tint (F2 tor, wave 5)
  stone: { bounce: 1.0, floor: 0.4, contrast: 1.6 },
};

type ProbeZone = keyof typeof PROBE_LOOK;
/** The toon families that use the `leaves` / `bark` class (meadow only). */
const LEAF_FAMILIES = new Set(['foliage']);
const BARK_FAMILIES = new Set(['bark']);
const STONE_FAMILIES = new Set(['stone', 'mossStone', 'cliff', 'path']);
const CLASS_MARK: Record<ProbeZone, number> = { meadow: 1, dungeon: 1, leaves: 2, bark: 3, stone: 4 };
interface ProbeTarget {
  data: Record<string, unknown>;
  textures: unknown;
  update(): void;
}

const targets = new Map<ProbeTarget, ProbeZone>();
let strength = 1;

/**
 * Look values the toon shader reads from the atlas control row (written each look tick; zero = neutral):
 *  - cool: meadow sky-occlusion tint, added x the fill a surface loses (blue-violet under crowns, arches and
 *    overhangs). Keep it luma-neutral (-red, +blue): negative green/red darkened crown cores to navy (w5-fx3)
 *  - warm: gain of the bounce from below (turf, cloud sea) on down-facing surfaces, warmer (1 = red x2 at most)
 *  - backlit: leaf glow where the viewer looks toward the sun through a crown (0 = off; its own toggle; 1.5 = neon)
 *  - barkCool: the share of `cool` the bark class takes (the shader cannot see the albedo, and pale birch bark showed
 *    the tint as clearly blue; the bark of every tree shares one vertex-coloured material)
 *  - stoneCool: the share of `cool` the stone class takes (neutral grey stone in tree shade read royal blue; wave 5)
 *  - breath / flicker: dungeon bounce gain, cool channels with the crystals' 0.25 Hz breath, warm channels with the
 *    brazier flicker (look clock: frozen captures repeat)
 * Console: `__sunlitLook.probeFx({ ... })`.
 */
export const PROBE_FX = {
  cool: [-0.16, -0.02, 0.6] as [number, number, number],
  warm: 1.0,
  backlit: 0.5,
  barkCool: 0.25,
  stoneCool: 0.4,
  breath: 0.15,
  flicker: 0.12,
};

const CTRL_TEXELS = 3;
const ctrl = new Float32Array(CTRL_TEXELS * 4);
const ctrlLast = new Float32Array(CTRL_TEXELS * 4).fill(NaN);
const ctrlHalf = new Uint16Array(CTRL_TEXELS * 4);
const _f32 = new Float32Array(1);
const _u32 = new Uint32Array(_f32.buffer);
function toHalf(v: number): number {
  _f32[0] = v;
  const x = _u32[0];
  const sign = (x >>> 16) & 0x8000;
  const e = ((x >>> 23) & 0xff) - 112;
  if (e <= 0) return sign;
  if (e >= 31) return sign | 0x7c00;
  return sign | (e << 10) | ((x >>> 13) & 0x3ff);
}
let lookT = 0;
function fillCtrl(t: number): void {
  const fx = PROBE_FX;
  const f = 0.5 + 0.5 * Math.sin(t * 11.3) * Math.sin(t * 6.7 + 1.3);
  const f2 = 0.5 + 0.5 * Math.sin(t * 17.9 + 0.4);
  const warmD = fx.flicker * ((f - 0.5) * 1.6 + (f2 - 0.5) * 0.6);
  const coolD = fx.breath * Math.sin(t * Math.PI * 0.5);
  ctrl.set([warmD, 0.5 * (warmD + coolD), coolD, 0], 0);
  ctrl.set([fx.cool[0], fx.cool[1], fx.cool[2], fx.warm], 4);
  ctrl.set([fx.backlit, fx.barkCool, fx.stoneCool, 0], 8);
}
/** Writes the control row when it changed (a few texels; no state carries over from frame to frame). */
export function writeProbeCtrl(t = lookT): void {
  lookT = t;
  fillCtrl(t);
  const g = probeGpu();
  if (!g) return;
  let same = true;
  for (let i = 0; i < ctrl.length; i++) if (ctrl[i] !== ctrlLast[i]) same = false;
  if (same) return;
  ctrlLast.set(ctrl);
  for (let i = 0; i < ctrl.length; i++) ctrlHalf[i] = toHalf(ctrl[i]);
  g.device.queue.writeTexture({ texture: g.atlas, origin: { x: 0, y: PROBE_CTRL_ROW } }, ctrlHalf, { bytesPerRow: CTRL_TEXELS * 8 }, { width: CTRL_TEXELS, height: 1 });
}
registerLookTicker((t) => writeProbeCtrl(t));

function write(m: ProbeTarget, zone: ProbeZone): void {
  // a destroyed material has data = null: forget it (rebuilt look-dev objects create new materials)
  if (!m.data) {
    targets.delete(m);
    return;
  }
  const L = PROBE_LOOK[zone];
  // zGi.x = strength x CLASS_MARK (giProbeToon: leaves 2 = backlit glow, bark 3 / stone 4 = less cool tint)
  const v = [strength * CLASS_MARK[zone], L.bounce, L.floor, L.contrast];
  const cur = m.data.zGi as Float32Array | number[] | undefined;
  if (cur && cur.length === 4 && 'set' in cur) (cur as Float32Array).set(v);
  else m.data.zGi = v;
  m.update();
}

/** applyToonLook: binds the probe atlases and writes zGi (only on materials whose shader has celToonBit). */
export function probeMaterial(m: ProbeTarget, zone: 'meadow' | 'dungeon', family?: string): void {
  if (!('zGi' in m.data)) return;
  Object.assign(m.textures as Record<string, Texture>, PROBE_TEXTURES);
  const fam = zone === 'meadow' && family ? family : '';
  const cls: ProbeZone = LEAF_FAMILIES.has(fam)
    ? 'leaves'
    : BARK_FAMILIES.has(fam)
      ? 'bark'
      : STONE_FAMILIES.has(fam)
        ? 'stone'
        : zone;
  targets.set(m, cls);
  write(m, cls);
}

export function setProbeStrength(k: number): number {
  strength = k ? 1 : 0;
  for (const [m, zone] of targets) write(m, zone);
  return strength;
}
export function getProbeStrength(): number {
  return strength;
}
/** Re-writes every target after a PROBE_LOOK change (tuning from the console). */
export function refreshProbeLook(): void {
  for (const [m, zone] of targets) write(m, zone);
}

/**
 * WGSL for celToonBit's header: `giProbeToon(worldPos, worldNormal, zGi)` -> (bounce rgb, fill scale).
 * Uses the material's texture helper sampleGiProbeDirect (WGSL declarations are order-free).
 */
export const PROBE_TOON_WGSL = /* wgsl */ `
${PROBE_LOOKUP_WGSL}
fn giProbeToon(p: vec3<f32>, n: vec3<f32>, k: vec4<f32>) -> vec4<f32> {
  if (k.x <= 0.0) { return vec4<f32>(0.0, 0.0, 0.0, 1.0); }
  let leaf = k.x > 1.5 && k.x < 2.5;
  let bark = k.x > 2.5 && k.x < 3.5;
  let stone = k.x > 3.5;
  let loc = giProbeLocate(p + n * 0.5);
  let b1 = GI_PROBE_BAND;
  let b2 = GI_PROBE_BAND * 2.0;
  let l0 = mix(sampleGiProbeDirect(loc.uv0), sampleGiProbeDirect(loc.uv1), loc.t);
  let l1 = mix(sampleGiProbeDirect(loc.uv0 + b1), sampleGiProbeDirect(loc.uv1 + b1), loc.t);
  let l2 = mix(sampleGiProbeDirect(loc.uv0 + b2), sampleGiProbeDirect(loc.uv1 + b2), loc.t);
  let s = min(k.x, 1.0) * loc.w;
  let vis = pow(giProbeVis(l0, l2, n), max(k.w, 0.01));
  let fillK = mix(1.0, mix(k.z, 1.0, vis), s);
  var rgb = giProbeEval(l0, l1, n).rgb * k.y * s;
  if (p.y < ${PROBE_ZONE_Y.toFixed(1)}) {
    // dungeon: warm channels flicker with the braziers, cool channels breathe with the crystals (control texel 0)
    rgb *= max(vec3<f32>(0.0), vec3<f32>(1.0) + sampleGiProbeDirect(giProbeCtrlUv(0.0)).rgb);
  } else {
    let c1 = sampleGiProbeDirect(giProbeCtrlUv(1.0));
    let c2 = sampleGiProbeDirect(giProbeCtrlUv(2.0));
    // cool sky occlusion: the fill this surface loses leans blue-violet. Luma-neutral (-red, +blue): a hue shift that
    // shows on stone, bark and the hull; leaves take a quarter (blue crown cores read as ink stains, w5-fx3), bark
    // takes barkCool (pale birch bark read clearly blue), stone takes stoneCool (grey stone read royal blue)
    let coolK = select(select(select(1.0, 0.25, leaf), c2.y, bark), c2.z, stone);
    rgb += c1.rgb * ((1.0 - fillK) * s * coolK);
    // warm bounce from below (turf, cloud sea): down-facing surfaces take more of it, and warmer
    let down = smoothstep(0.1, -0.7, n.y) * c1.w;
    rgb *= vec3<f32>(1.0) + down * vec3<f32>(1.0, 0.7, 0.3);
    if (leaf) {
      let bl = c2.x;
      if (bl > 0.0) {
        // backlit leaves: looking toward the sun through the crown; open (outer) leaves glow most
        let v = normalize(p - camera.uCameraPosition.xyz);
        let back = pow(max(dot(v, ${`vec3<f32>(${SUN_DIR[0]}, ${SUN_DIR[1]}, ${SUN_DIR[2]})`}), 0.0), 4.0);
        rgb += vec3<f32>(1.0, 0.92, 0.55) * (bl * back * vis * s);
      }
    }
  }
  return vec4<f32>(rgb, fillK);
}
`;
