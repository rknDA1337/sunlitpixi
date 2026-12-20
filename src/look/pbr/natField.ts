import type { ShaderBit } from '@pixi/3d';
import { lin } from '../palette';
import { SLICE } from './sliceFlag';
import { NAT_GROUND_ON } from './natGround';

/**
 * natField (nature-9, wave 9 task 2): the bald, smooth sage hill domes at mid range (firefly 17.8-20.0 s, classic
 * 2.4-3.4 s). Past ~10 m the grass clumps thin out (rank LOD 8-40 m), the far tufts only start at 34 m and
 * terrainLawnBit lifts the ground +45 % toward the lawn colour, so the lawn at 15-60 m was one flat light green.
 * Summer slice only (autumn keeps b15; `natField=1` there = A/B only), `natField=0` = the shipped picture.
 *  1. Terrain (after natGroundBits; reuses its mask and noise): a slow hue drift (warm yellow-green / cool
 *     blue-green swathes, ~9 m and ~4 m, luma kept) and a turf stipple (~0.5 m dark tuft shadows and light tips)
 *     that fades in from the near field and fades out by the pixel footprint (no shimmer far away). Green flat
 *     ground only; not on the far fields / stream banks (mask b) and not on the ink paper.
 *  2. Grass (meadowGrassBit + MeadowGroundCover): the far tufts start at farIn (20 m, grow to full by 27 m) instead
 *     of 34-42 m and are a little wider from above, so the 20-34 m gap between the thinned clumps and the far ring
 *     fills (3-tri tufts: a few thousand more instances in view, no new draw).
 * Dev: `__natField({...})` (terrain + far-tuft ring).
 */
export const NAT_FIELD_ON = (() => {
  if (!NAT_GROUND_ON) return false;
  const q = typeof location !== 'undefined' ? new URLSearchParams(location.search).get('natField') : null;
  if (q === '0') return false;
  return q === '1' || SLICE.season !== 'autumn';
})();

export interface NatFieldLook {
  /** hue drift: amount (0..1 of the way to the tint at full noise), base frequency (per m) */
  hue: number;
  hueFreq: number;
  warm: number;
  cool: number;
  /** turf stipple: dark tuft amount, light tip amount, frequency (per m), footprint fade (cells per pixel) */
  stipDark: number;
  stipLight: number;
  stipFreq: number;
  stipFw: number;
  /** fade-in (m from the camera): hue start / full, stipple start / full */
  near: [number, number, number, number];
  /** far tufts: grow-in start / full (m), widen from above (x) */
  farIn: [number, number];
  farWide: number;
}

export const NAT_FIELD: NatFieldLook = {
  hue: 0.35,
  hueFreq: 0.11,
  warm: 0xa9b043,
  cool: 0x5d8a58,
  // (sweeps sw1 / sw2: 0.42 / 0.18 read muddy; 0.3 / 0.12 a little dark; 0.22 / 0.14 keeps the sunny lawn)
  stipDark: 0.22,
  stipLight: 0.14,
  stipFreq: 1.9,
  stipFw: 0.55,
  near: [6, 18, 5, 12],
  farIn: [20, 27],
  farWide: 1.3,
};

/** Shipped far-tuft ring (meadowGrassBit, MeadowGroundCover FAR_IN): used when natField is off. */
export const FAR_RING_SHIPPED: [number, number] = [34, 42];

/** The far-tuft grow-in start (m) the CPU slot cut uses. */
export const natFieldFarIn = (shipped: number): number => (NAT_FIELD_ON ? NAT_FIELD.farIn[0] : shipped);

const natFieldBit: ShaderBit = {
  name: 'natField',
  bindings: { material: { nfHue: 'vec4<f32>', nfWarm: 'vec4<f32>', nfCool: 'vec4<f32>', nfStip: 'vec4<f32>', nfNear: 'vec4<f32>' } },
  gpu: {
    fragment: {
      material: /* wgsl */ `
  {
    let nfGreen = smoothstep(0.02, 0.1, albedo.g - max(albedo.r, albedo.b));
    let nfFlat = smoothstep(0.55, 0.8, normalize(input.vNormal).y);
    let nfBase = nfGreen * nfFlat * ngM.b * (1.0 - sdInk);
    // pixel footprint (m per pixel), outside any branch (WGSL derivatives want uniform control flow)
    let nfFw = max(length(fwidth(sdP)), 1e-4);
    if (nfBase > 0.0) {
      // 1. hue drift, luma kept
      let nfL = dot(albedo, vec3<f32>(0.2126, 0.7152, 0.0722));
      let nfH = ngNoise(sdP * material.nfHue.y + vec2<f32>(17.1, 3.3)) * 0.65
              + ngNoise(sdP * material.nfHue.y * 2.4 + vec2<f32>(6.2, 12.8)) * 0.35;
      let nfW = clamp((nfH - 0.5) * 2.6, -1.0, 1.0);
      let nfTgt = mix(material.nfCool.rgb, material.nfWarm.rgb, nfW * 0.5 + 0.5) * nfL;
      let nfHk = smoothstep(material.nfNear.x, material.nfNear.y, sdDist) * nfBase;
      albedo = mix(albedo, nfTgt, material.nfHue.x * abs(nfW) * nfHk);
      // 2. turf stipple: dark tuft shadows + light tips, faded by the footprint (cells per pixel)
      let nfS = ngNoise(sdP * material.nfStip.z + vec2<f32>(3.7, 9.2)) * 0.62
              + ngNoise(sdP * material.nfStip.z * 2.3 + vec2<f32>(12.4, 1.6)) * 0.38;
      let nfCells = nfFw * material.nfStip.z;
      let nfSk = smoothstep(material.nfNear.z, material.nfNear.w, sdDist)
               * (1.0 - smoothstep(material.nfStip.w * 0.5, material.nfStip.w, nfCells)) * nfBase;
      let nfDark = smoothstep(0.5, 0.7, nfS);
      let nfLight = 1.0 - smoothstep(0.3, 0.42, nfS);
      albedo *= 1.0 - material.nfHue.z * nfDark * nfSk;
      albedo *= 1.0 + material.nfHue.w * nfLight * nfSk;
    }
  }
`,
    },
  },
};

/** Terrain bits, after natGroundBits() (it needs that bit's mask and noise). Empty when off. */
export function natFieldBits(): ShaderBit[] {
  return NAT_FIELD_ON ? [natFieldBit] : [];
}

/** meadowGrassBit's far-tuft keep: the shipped constants when off, the nfFar uniform when on. */
export const NAT_FIELD_FAR_KEEP = NAT_FIELD_ON
  ? 'smoothstep(material.nfFar.x, material.nfFar.y, mgCamD) * (1.0 - smoothstep(64.0, 75.0, mgCamD))'
  : 'smoothstep(34.0, 42.0, mgCamD) * (1.0 - smoothstep(64.0, 75.0, mgCamD))';
/** meadowGrassBit's mgWide line: the shipped line when off; the far tufts widen by nfFar.z when on. */
export const NAT_FIELD_WIDE_LINE = NAT_FIELD_ON
  ? 'let mgWide = (1.0 + material.mgLook.z * smoothstep(10.0, 50.0, mgCamD)) * select(1.0, material.nfFar.z, mgIsFar);'
  : 'let mgWide = 1.0 + material.mgLook.z * smoothstep(10.0, 50.0, mgCamD);';
export const NAT_FIELD_GRASS_BINDINGS: Record<string, string> = NAT_FIELD_ON ? { nfFar: 'vec4<f32>' } : {};

interface Mat {
  data: Record<string, unknown>;
  update?(): void;
}

let terrainMat: Mat | null = null;
let grassMat: Mat | null = null;
let setFarIn: ((d: number) => void) | null = null;

function write(): void {
  const L = NAT_FIELD;
  const c3 = (hex: number) => {
    const c = lin(hex);
    const l = 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
    return [c[0] / l, c[1] / l, c[2] / l, 0];
  };
  if (terrainMat) {
    terrainMat.data.nfHue = [L.hue, L.hueFreq, L.stipDark, L.stipLight];
    terrainMat.data.nfWarm = c3(L.warm);
    terrainMat.data.nfCool = c3(L.cool);
    terrainMat.data.nfStip = [0, 0, L.stipFreq, L.stipFw];
    terrainMat.data.nfNear = [...L.near];
    terrainMat.update?.();
  }
  if (grassMat) {
    grassMat.data.nfFar = [L.farIn[0], L.farIn[1], L.farWide, 0];
    grassMat.update?.();
  }
  setFarIn?.(L.farIn[0]);
}

function handle(): void {
  const g = globalThis as unknown as Record<string, unknown>;
  g.__natField = (o: Partial<NatFieldLook> = {}) => {
    Object.assign(NAT_FIELD, o);
    write();
    return { ...NAT_FIELD };
  };
}

/** MeadowTerrain, after natGroundSetup. */
export function natFieldTerrainSetup(m: Mat): void {
  if (!NAT_FIELD_ON) return;
  terrainMat = m;
  write();
  handle();
}

/** MeadowGroundCover: the grass material and a callback that moves the CPU far-tuft inner cut. */
export function natFieldGrassSetup(m: Mat, farInCut: (d: number) => void): void {
  if (!NAT_FIELD_ON) return;
  grassMat = m;
  setFarIn = farInCut;
  write();
  handle();
}
