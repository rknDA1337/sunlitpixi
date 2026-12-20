import type { ShaderBit } from '@pixi/3d';
import type { ToonMaterial } from '@pixi/3d/extras';
import type { Texture } from 'pixi.js';
import { dngCircuitLipBit } from './dngCircuits';
import { CONTACT_POST_WGSL, DNG_CONTACT, bindContact, dngContactBit } from './dngContact';
import { sliceTex, type SliceTexName } from './texLoad';
import { pomAdaptive, pomHeightTex, triplanarBit, writePbrTriplanar, type PbrTriplanarOptions } from './triplanar';
import { POM12, POM12_LOOK } from './pom12Flag';
import { REFL10 } from '../refl/refl10Flag';
import { bindCaustics, causticsBit, withCaustics } from '../refl/reflCaustics';
import { reflTag } from '../refl/reflOutput';

/**
 * Dungeon stone PBR (owner: dng-7, wave 7 round 2, R6). `?slice=1` only: every call site is behind `SLICE.on`.
 *
 * The dungeon stone stays a ToonMaterial (the vestibule light rig, the rune pulse list, naveFloorShade and the GI probe
 * bake keep working). pbr-7b's triplanar bit (host 'toon') goes into its extraBits, before celToonBit:
 *   - albedo ('tone'): the toon COLOR_0 (hue, level, baked AO) x the texture luminance / its mean ^ detail
 *   - a reoriented triplanar normal (relief that reacts to every light), grooves + AO folded into the albedo
 *   - POM (variant, default OFF; `dngPom` option) on the dominant plane
 * The geometric normal is saved first (dngSaveBit) and restored right after the light bit (dngRestoreBit), so
 * naveFloorShade's masks, the wet film and the rune pulse see the flat floor: the relief lives in the diffuse light only.
 * Order in a vestibule-rig material: [kit bit] ... celToonBit, vestibuleLightBit, dngRestoreBit, naveFloorShadeBit, ...
 */
export type DngKind = 'nave' | 'vest' | 'sanctum' | 'granite' | 'vault';

export const dngSaveBit: ShaderBit = {
  name: 'dngNormalSave',
  gpu: { fragment: { material: /* wgsl */ `let dngN0 = normalize(normal);
  let dngVcL = dot(albedo, vec3<f32>(0.2126, 0.7152, 0.0722));` } },
};
export const dngRestoreBit: ShaderBit = {
  name: 'dngNormalRestore',
  gpu: { fragment: { lobePostLighting: /* wgsl */ `normal = dngN0;` } },
};

/** Dev knobs (docs/pbr/flags.md, light-8 22:5x): `dngPom=1` POM on (lead FPS run), `dngVd=<0..1>` vestibule detail A/B. */
const dq: URLSearchParams | null = typeof location === 'undefined' ? null : new URLSearchParams(location.search);
const dqNum = (k: string, d: number): number => {
  const v = Number(dq?.get(k));
  return dq?.get(k) != null && Number.isFinite(v) ? v : d;
};

type Rest = Omit<PbrTriplanarOptions, 'label' | 'texA' | 'texB'>;
interface Kind {
  set: [SliceTexName, SliceTexName];
  o: Rest;
  /** albedo gain after the kit bit: the tone rule (texture ^ detail, grooves, AO) darkens the mean a little */
  gain: number;
}

/** Per-room texture set + grade (tuned in docs/board/dng7.md; grading is final only after the R3 dungeon light freezes). */
const KINDS: Record<DngKind, Kind> = {
  nave: {
    set: ['flagA', 'flagB'],
    o: {
      // (Neon j1: the stair tunnel read flat at distance in the blue spill: coarser grain carries further)
      scale: 0.85,
      sharpness: 5,
      normalStrength: 1.0,
      aoStrength: 1,
      grade: { sat: 0.4, contrast: 0.9 },
      detail: { freq: 4, strength: 0.25, fadeNear: 3, fadeFar: 10 },
      vc: { mode: 'tone', ref: 0.2, detail: 0.7, hueK: 0 },
      wear: { weather: 0.15, weatherFreq: 0.5, groove: 0.5, edge: 0.2 },
    },
    gain: 1.05,
  },
  vest: {
    set: ['stoneA', 'stoneB'],
    o: {
      scale: 0.9,
      sharpness: 5,
      normalStrength: 1.0,
      aoStrength: 1,
      grade: { sat: 0.4, contrast: 0.8 },
      detail: { freq: 4.7, strength: 0.25, fadeNear: 3, fadeFar: 9 },
      // (lead + Neon j1: 0.75 read busy on the near pillars; `dngVd` A/B)
      vc: { mode: 'tone', ref: 0.3, detail: dqNum('dngVd', 0.65), hueK: 0 },
      wear: { weather: 0.2, weatherFreq: 0.6, groove: 0.45, edge: 0.25 },
    },
    gain: 1.06,
  },
  sanctum: {
    set: ['stoneA', 'stoneB'],
    o: {
      scale: 0.9,
      sharpness: 5,
      normalStrength: 1.0,
      aoStrength: 1,
      grade: { sat: 0.4, contrast: 0.8 },
      detail: { freq: 4.7, strength: 0.25, fadeNear: 3, fadeFar: 9 },
      vc: { mode: 'tone', ref: 0.2, detail: 0.75, hueK: 0 },
      wear: { weather: 0.2, weatherFreq: 0.6, groove: 0.45, edge: 0.25 },
    },
    // (lead 00:52: 1.03 -> 1.05, so the sanctum stays within ~3 luma of flag off after the oculus trim; 1.05 moved the
    // sanctum views only +0.1..0.4 luma, the gap is the stone's own -5 (vest1 has no shaft and reads -5 too): 1.18)
    gain: 1.18,
  },
  // wave 8 rune wall alcove (dng-8): the meadow granite set, graded cool and deep for the violet dungeon (Neon §A.2)
  granite: {
    set: ['graniteA', 'graniteB'],
    o: {
      // S1 review 03:0x: the first grade read as an even lavender carpet; calmer grain, softer relief. Scale 2.6 -> 1.5
      // and detail 5.2 -> 3.0 fading out by 5 m: the 13.5 / m detail normal aliased into a regular lattice on far walls
      scale: 1.5,
      sharpness: 6,
      normalStrength: 0.6,
      aoStrength: 0.9,
      grade: { sat: 0.35, contrast: 0.55 },
      detail: { freq: 3.0, strength: 0.18, fadeNear: 1.5, fadeFar: 5 },
      vc: { mode: 'tone', ref: 0.25, detail: 0.45, hueK: 0 },
      wear: { weather: 0.2, weatherFreq: 0.6, groove: 0.4, edge: 0.3 },
    },
    gain: 1.0,
  },
  // Wave 16 Vault of the Solar Wyrm: deep obsidian-indigo ashlar stone + Cycles-AO contrast + glossy honed floor SSR
  vault: {
    set: ['stoneA', 'stoneB'],
    o: {
      scale: 0.92,
      sharpness: 5,
      normalStrength: 1.08,
      aoStrength: 1.0,
      grade: { sat: 0.45, contrast: 0.88 },
      detail: { freq: 4.5, strength: 0.24, fadeNear: 2.5, fadeFar: 10 },
      vc: { mode: 'tone', ref: 0.24, detail: 0.72, hueK: 0 },
      wear: { weather: 0.18, weatherFreq: 0.55, groove: 0.48, edge: 0.28 },
    },
    gain: 1.15,
  },
};

/**
 * Stair tunnel contrast lift (lead 1b, 00:57): the tunnel west of the nave wall (world x < 6.3; DUNGEON_ORIGIN.x = 0) sits
 * in the cyan doorway spill near the soft cap, so its texture read flat. There the textured / vertex luma ratio is
 * raised to the power (1 + lift): detail 0.7 -> ~1.0. Nave material only. Dev knob `dngTun=<lift>` (0 = off).
 */
// the fade (x 5.9..6.7) ends before the junction arch ring (x 6.7..7.3) and the nave's west wall
// (0.45 changed only the near doorway surfaces by a few levels, shots/dng7/_dbg/tunnel-liftdiff.png: 1.0)
const TUNNEL = { lift: dqNum('dngTun', 1.0), x: 6.3 };

/**
 * POM (adaptive when pom12=1 unless dngPom=0 disables it; `dngPom=1` without pom12 runs the fixed 10-step march).
 * Configured before materials are built.
 */
export const DNG_POM = POM12.on && dq?.get('dngPom') !== '0'
  ? { on: true, depth: POM12_LOOK.dngDepth, fadeNear: POM12_LOOK.dngNear, fadeFar: POM12_LOOK.dngFar, cavity: POM12_LOOK.dngCav }
  : { on: dq?.get('dngPom') === '1', depth: 0.014, fadeNear: 6, fadeFar: 13, cavity: undefined as number | undefined };

/**
 * albedo x gain (dngK.x), right after the kit bit (before the wet bit, so dngFlat sees the final level); then the
 * tunnel lift: x < dngK.z (0.4 m soft edge), ratio ^ (1 + dngK.y)
 */
const dngGainBit: ShaderBit = {
  name: 'dngGain',
  bindings: { material: { dngK: 'vec4<f32>' } },
  gpu: {
    fragment: {
      material: /* wgsl */ `
  albedo *= material.dngK.x;
  if (material.dngK.y > 0.0) {
    let dngTun = 1.0 - smoothstep(material.dngK.z - 0.4, material.dngK.z + 0.4, input.vPosition.x);
    let dngR = clamp(dot(albedo, vec3<f32>(0.2126, 0.7152, 0.0722)) / max(dngVcL * material.dngK.x, 1e-4), 0.25, 4.0);
    albedo *= pow(dngR, material.dngK.y * dngTun);
  }
`,
    },
  },
};

/**
 * Nave floor only: texture-driven wet breakup (lead condition 2, 22:1x). Runs after the kit bit (material slot): samples
 * the same packed set on the floor plane (world xz, the kit's Y-plane uv) for height (ptA.a) + roughness (ptB.z).
 * High or rough grain = a worn top: the film thins there (duller); low + smooth = grooves and joints: wet.
 * dngFlat = vertex level / textured level: under the film the grain flattens (a water film fills the micro-relief).
 */
const dngWetTexBit: ShaderBit = {
  name: 'dngWetTex',
  gpu: {
    fragment: {
      material: /* wgsl */ `
  let dngTop = smoothstep(0.25, 0.75, ptFloorA.a * 0.55 + ptFloorB.z * 0.45);
  let dngWetBias = (0.5 - dngTop) * 0.16;
  let dngWetAmt = mix(1.0, 0.45, dngTop);
  let dngFlat = clamp(dngVcL / max(dot(albedo, vec3<f32>(0.2126, 0.7152, 0.0722)), 1e-3), 0.6, 1.7);
`,
    },
  },
};

/**
 * refl-10 (wave 10, `refl10=1` only; Neon r1 surfaces table): tags the stone's upward faces in the 'refl' scene output
 * (look/refl/reflOutput.ts) for the reflection post effect. rfK = (dry roughness lo, hi, dry weight, nave 0/1); the
 * texture roughness channel (ptB.z on the floor plane) picks within lo..hi. Nave: the wet film (nfWetK) and its damp
 * margin (nfDamp), read from the patched floor shade, lower the roughness (wet 0.07-0.16, damp 0.26-0.36) and raise the
 * weight (0.85 / 0.48). Walls and risers: 0.
 */
const dngReflBit: ShaderBit = {
  name: 'dngRefl10',
  outputs: { refl: 'vec4<f32>' },
  bindings: { material: { rfK: 'vec4<f32>', rfK2: 'vec4<f32>' } },
  gpu: {
    fragment: {
      material: /* wgsl */ `
  var rfWet: f32 = 0.0;
  var rfDamp: f32 = 0.0;
  let rfTexR = smoothstep(0.25, 0.8, ptFloorB.z);
`,
      end: /* wgsl */ `
  {
    // (Neon r2) floors only: an upward face below the zone's floor top + rfK2.y..z m (the wall bricks' bevel tops
    // traced 1 px dashes); rfK2.w > 0: faces higher than that above the floor (the sanctum dais tiers) are polished (0.14..0.25, weight 0.72)
    let rfH = input.vPosition.y - material.rfK2.x;
    let rfFloor = smoothstep(0.85, 0.95, dngN0.y) * (1.0 - smoothstep(material.rfK2.y, material.rfK2.z, rfH));
    var rfR = mix(material.rfK.x, material.rfK.y, rfTexR);
    var rfW = material.rfK.z;
    if (material.rfK2.w > 0.0 && rfH > material.rfK2.w) {
      // (Neon r3: 0.12..0.22 / 0.8 washed the outer dais arcs under the coin burst)
      rfR = mix(0.14, 0.25, rfTexR);
      rfW = 0.72;
    }
    if (material.rfK.w > 0.5) {
      rfR = mix(rfR, mix(0.22, 0.34, rfTexR), rfDamp);
      rfR = mix(rfR, mix(0.04, 0.12, rfTexR), rfWet);
      rfW = mix(mix(rfW, 0.52, rfDamp), 0.92, rfWet);
    }
    ${reflTag('dielectric', 'rfR', 'rfW * rfFloor')}
  }
`,
    },
  },
};

/**
 * refl-10 (dng-7 / refl-10): configures nave abyss glass ('nave-abyss-glass', NaveHall.ts) as a dark glass mirror: the glass band (pure Fresnel F0 0.06, no gloss floor, no darken), roughness 0.05, weight 0.95, damped
 * on the abyss's own hot glow (luma 0.65..1.0: the shaft, the bar reveal, the rune pulse). Appended after the abyss bit
 * (it reads its finalColor).
 */
const dngAbyssReflBit: ShaderBit = {
  name: 'dngAbyssRefl10',
  outputs: { refl: 'vec4<f32>' },
  gpu: {
    fragment: {
      lobePostLighting: /* wgsl */ `
  {
    let rfL = dot(finalColor, vec3<f32>(0.2126, 0.7152, 0.0722));
    let rfW = 0.95 * (1.0 - smoothstep(0.65, 1.0, rfL));
    ${reflTag('glass', '0.05', 'rfW')}
  }
`,
    },
  },
};
/** The abyss glass's post bits: the same array when `refl10` is off (the material stays byte-for-byte the same). */
export const dngAbyssRefl = (bits: ShaderBit[]): ShaderBit[] => (REFL10.on ? [...bits, dngAbyssReflBit] : bits);

/** refl-10 dry-stone tag per kind (Neon r2): (roughness lo, hi, weight, nave). Granite (the rune alcove walls): none. */
const REFL_K: Record<DngKind, [number, number, number, number]> = {
  nave: [0.44, 0.62, 0.24, 1],
  vest: [0.22, 0.38, 0.6, 0],
  sanctum: [0.22, 0.34, 0.62, 0],
  granite: [0, 0, 0, 0],
  vault: [0.14, 0.28, 0.74, 0],
};
/** refl-10 floor gate per kind: (floor top world y, gate start m above it, gate end, dais split m (0 = none)). World
 *  y = DUNGEON_ORIGIN.y (-80) + the local floor: nave and sanctum NAVE.floorY + floorTop (-4.5 + 0.065; the sanctum
 *  sits at naveY, dais tops 0.445 / 0.88 above it), vestibule 0 (its stairs run below and stay tagged). */
const REFL_K2: Record<DngKind, [number, number, number, number]> = {
  nave: [-84.435, 0.3, 0.8, 0],
  vest: [-80, 0.35, 0.8, 0],
  sanctum: [-84.435, 1.0, 1.3, 0.2],
  granite: [0, 0, 0, 0],
  vault: [-84.435, 0.95, 1.25, 0.25],
};
/** refl-10: the fake wet glints (amber brazier / cyan crystal streaks, channel sheen) under the reflections; Neon r1:
 *  replaced (0). `refl10Glint=<k>` keeps a share for an A/B. */
const REFL_GLINT = dqNum('refl10Glint', 0);

const NF_WET_OLD = 'let nfWetK = smoothstep(0.5, 0.62, nfWetIn) * material.nfWet.z * nfAbDry;';
const NF_WET_NEW = 'let nfWetK = smoothstep(0.5, 0.62, nfWetIn + dngWetBias) * material.nfWet.z * nfAbDry * dngWetAmt;';
const NF_MARGIN = 'let nfMargin = nfDamp * (1.0 - nfWetK);';
const NF_ADD = 'nfCol = min(nfCol + nfAdd, max(nfDry, vec3<f32>(1.1)));';
const NF_TINT_OLD = 'nfCol = nfCol * mix(vec3<f32>(1.0), nfWetTint, nfWetK);';
const NF_TINT_NEW = `${NF_TINT_OLD}
        nfCol *= mix(1.0, dngFlat, nfWetK * 0.6);`;

/** naveFloorShade with the texture-driven wet breakup (derived at build time; the shipped bit is not changed). */
function patchFloorShade(bit: ShaderBit): ShaderBit {
  const src = bit.gpu?.fragment?.lobePostLighting;
  if (typeof src !== 'string' || !src.includes(NF_WET_OLD) || !src.includes(NF_TINT_OLD)) {
    throw new Error('[dng] naveFloorShade changed: the wet breakup patch no longer matches (look/pbr/dngStone.ts)');
  }
  let out = src;
  let header = bit.gpu?.header;
  if (REFL10.on && REFL_GLINT <= 0) {
    // Strip the 24-tap nfGlint block when real reflections replace fake wet glints.
    const wetBlockRe = /if\s*\(nfWetK\s*>\s*0\.0\)\s*\{[\s\S]*?nfCol = min\(nfCol \+ nfAdd, max\(nfDry, vec3<f32>\(1\.1\)\)\);\s*\}/;
    if (!wetBlockRe.test(out)) throw new Error('[dng] naveFloorShade changed: the refl-10 wet block patch no longer matches (look/pbr/dngStone.ts)');
    out = out.replace(
      wetBlockRe,
      `if (nfWetK > 0.0) {
        let nfWetTint = mix(vec3<f32>(0.52, 0.58, 0.82), vec3<f32>(0.36, 0.42, 0.7), nfPoolK);
        nfCol = nfCol * mix(vec3<f32>(1.0), nfWetTint, nfWetK);
        nfCol *= mix(1.0, dngFlat, nfWetK * 0.6);
      }`,
    );
    if (typeof header === 'string') {
      header = header.replace(/\/\/ a light mirrored[\s\S]*?fn nfGlint\([\s\S]*?\r?\n\}\r?\n?/, '');
    }
    out = out.replace(NF_WET_OLD, NF_WET_NEW) + (DNG_CONTACT.on ? CONTACT_POST_WGSL : '');
    if (!out.includes(NF_MARGIN)) throw new Error('[dng] naveFloorShade changed: the refl-10 margin patch no longer matches (look/pbr/dngStone.ts)');
    out = out.replace(NF_MARGIN, `${NF_MARGIN}
      rfWet = nfWetK * nfFloor;
      rfDamp = nfDamp * nfFloor;`);
  } else {
    out = out.replace(NF_WET_OLD, NF_WET_NEW).replace(NF_TINT_OLD, NF_TINT_NEW) + (DNG_CONTACT.on ? CONTACT_POST_WGSL : '');
    if (REFL10.on) {
      if (!out.includes(NF_MARGIN) || !out.includes(NF_ADD)) throw new Error('[dng] naveFloorShade changed: the refl-10 patch no longer matches (look/pbr/dngStone.ts)');
      out = out.replace(NF_MARGIN, `${NF_MARGIN}
      rfWet = nfWetK * nfFloor;
      rfDamp = nfDamp * nfFloor;`)
        .replace(NF_ADD, `nfCol = min(nfCol + nfAdd * ${REFL_GLINT.toFixed(3)}, max(nfDry, vec3<f32>(1.1)));`);
    }
  }
  return {
    ...bit,
    name: `${bit.name}Dng${REFL10.on ? 'R10' : ''}`,
    gpu: { ...bit.gpu, ...(header !== undefined ? { header } : {}), fragment: { ...bit.gpu!.fragment, lobePostLighting: out } },
  };
}

export interface DngStone {
  /** `extraBits` for makeToon / makeVestibuleToon (the kit bit, preceded by the normal save) */
  extraBits: ShaderBit[];
  /** the normal restore: the FIRST of the caller's `postBits` (before naveFloorShadeBit) */
  postBits: ShaderBit[];
  /** call right after the material is built: binds the texture set, writes the grade */
  bind(m: ToonMaterial): void;
  /** nave only: naveFloorShadeBit with the texture-driven wet breakup (pass it in place of the shipped bit) */
  floorShade(bit: ShaderBit): ShaderBit;
}

/**
 * Usage (always behind `SLICE.on`):
 *   const dng = SLICE.on ? dngStone('nave') : null;
 *   makeVestibuleToon(..., { extraBits: dng?.extraBits, postBits: [...(dng?.postBits ?? []), naveFloorShadeBit] });
 *   if (dng) dng.bind(m);
 */
export function dngStone(kind: DngKind): DngStone {
  const k = KINDS[kind];
  return {
    // nave: the wet breakup + the bay circuits' dark lip (dngCircuits.ts, after the gain so the lip floor holds)
    // (Neon j3 item 4) + the skeletons' floor contact (dngContact.ts, `dngContact=0` off)
    extraBits: [
      dngSaveBit,
      triplanarBit(DNG_POM.on, false, true, 'toon'),
      dngGainBit,
      ...(kind === 'nave' ? [dngWetTexBit, dngCircuitLipBit, ...(DNG_CONTACT.on ? [dngContactBit] : [])] : []),
      ...(REFL10.on && kind !== 'granite' ? [dngReflBit] : []),
    ],
    // refl-10 step 5B (refl10=1 only): the crystal base caustics, after the normal restore (reflCaustics.ts)
    // (the nave's ride on its patched floor shade, after the floor darkening: floorShade below)
    postBits: [dngRestoreBit, ...(REFL10.on && kind === 'vest' ? [causticsBit(kind)] : [])],
    bind(m) {
      const slots = (m as unknown as { _slotByName?: Record<string, number> })._slotByName;
      if (slots && (slots.ptA !== 1 || slots.ptB !== 2)) {
        throw new Error(`[dng] expected ptA=1, ptB=2, got ptA=${slots.ptA}, ptB=${slots.ptB}`);
      }
      const a = sliceTex(k.set[0]);
      const b = sliceTex(k.set[1]);
      Object.assign(m.textures as Record<string, Texture>, { ptA: a, ptB: b });
      // (pom-12: the adaptive variant reads the 256 px height copy)
      if (pomAdaptive(DNG_POM.on, false)) (m.textures as Record<string, Texture>).ptH = pomHeightTex(a);
      const pom = DNG_POM.on ? { pom: { depth: DNG_POM.depth, fadeNear: DNG_POM.fadeNear, fadeFar: DNG_POM.fadeFar, sun: [0.25, 1, 0.35] as const, cavity: DNG_POM.cavity } } : {};
      writePbrTriplanar(m as never, { label: `dng-${kind}`, texA: a, texB: b, ...k.o, ...pom });
      m.data.dngK = kind === 'nave' ? [k.gain, TUNNEL.lift, TUNNEL.x, 0] : [k.gain, 0, 0, 0];
      m.update();
      if (kind === 'nave') bindContact(m);
      if (REFL10.on && kind !== 'granite') {
        m.data.rfK = REFL_K[kind];
        m.data.rfK2 = REFL_K2[kind];
        m.update();
        if (kind === 'nave' || kind === 'vest') bindCaustics(m, kind);
      }
    },
    floorShade: (bit) => (kind === 'nave' ? (REFL10.on ? withCaustics(patchFloorShade(bit), 'nave') : patchFloorShade(bit)) : bit),
  };
}
