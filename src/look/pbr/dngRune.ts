import type { ShaderBit } from '@pixi/3d';
import type { ToonMaterial } from '@pixi/3d/extras';
import type { Texture } from 'pixi.js';
import { dataTexture, sliceTex } from './texLoad';

/**
 * Carved Draconic Word-of-Power rune carving shader & mask (Wave 16 Solar-Wyrm Vault).
 *
 * High-res (PPM = 320) carved V-groove + soft face halo atlas mapping:
 *   - Centre curved monolith tablet: double concentric Solar-Wyrm Seal rings with 16 sunburst teeth,
 *     radial tick band, 3 stacked central sacred glyphs, and branching carved energy veins.
 *   - Canting left/right wing tablets: ornate carved border brackets, 3 stacked runic script symbols,
 *     and branching energy veins toward the central dragon crest.
 *   - Clue plaque & floor sill inlay.
 *
 * Supports breathing heartbeat (`drK2.w`, driven by `setRunePulse`) and bloom-safe surge cap up to 2.45
 * during the Dragon-Power climax (settling back to 1.48).
 */

export type RuneTileKey = 'centre' | 'left' | 'right' | 'clue' | 'line';
export const RUNE_TILE_KEYS: RuneTileKey[] = ['centre', 'left', 'right', 'clue', 'line'];

export interface RuneTile {
  /** face size (m): u along the face's local +x, v up its local +y */
  w: number;
  h: number;
  /** canvas rect (px), y down */
  x0: number;
  y0: number;
}

const PPM = 320;
const PAD = 18;

/** Face sizes (m) matched to the HD Wyrm Monolith tablet recesses & doorway clue/line. */
export const RUNE_FACES: Record<RuneTileKey, { w: number; h: number }> = {
  centre: { w: 3.1, h: 3.45 },
  left: { w: 1.5, h: 3.25 },
  right: { w: 1.5, h: 3.25 },
  clue: { w: 0.55, h: 0.9 },
  line: { w: 0.16, h: 1.55 },
};

const ATLAS_CELL = 384;
const ATLAS_GH = 256;

function layout(): { W: number; H: number; tiles: Record<RuneTileKey, RuneTile> } {
  const tiles = {} as Record<RuneTileKey, RuneTile>;
  let x = PAD;
  let hMax = 0;
  for (const k of RUNE_TILE_KEYS) {
    const f = RUNE_FACES[k];
    const wp = Math.ceil(f.w * PPM);
    const hp = Math.ceil(f.h * PPM);
    tiles[k] = { w: f.w, h: f.h, x0: x, y0: PAD };
    x += wp + PAD;
    hMax = Math.max(hMax, hp);
  }
  return { W: x, H: hMax + 2 * PAD, tiles };
}

export const RUNE_LAYOUT = layout();

export function runeUv(k: RuneTileKey, x: number, y: number): [number, number] {
  const t = RUNE_LAYOUT.tiles[k];
  const px = t.x0 + (x + t.w / 2) * PPM;
  const py = t.y0 + (t.h - y) * PPM;
  return [px / RUNE_LAYOUT.W, py / RUNE_LAYOUT.H];
}

export const RUNE_UV_BLACK: [number, number] = [2 / RUNE_LAYOUT.W, 2 / RUNE_LAYOUT.H];

function tileUvRect(k: RuneTileKey): [number, number, number, number] {
  const t = RUNE_LAYOUT.tiles[k];
  return [
    t.x0 / RUNE_LAYOUT.W,
    t.y0 / RUNE_LAYOUT.H,
    (t.x0 + t.w * PPM) / RUNE_LAYOUT.W,
    (t.y0 + t.h * PPM) / RUNE_LAYOUT.H,
  ];
}

/** Stacked ancient script placements per tile: [atlas cell, centre y on face (m), glyph height (m)]. */
const GLYPHS: Partial<Record<RuneTileKey, [number, number, number][]>> = {
  centre: [
    [0, 2.55, 0.72],
    [6, 1.72, 0.78],
    [3, 0.90, 0.70],
  ],
  left: [
    [1, 2.52, 0.56],
    [2, 1.66, 0.56],
    [7, 0.80, 0.56],
  ],
  right: [
    [4, 2.52, 0.56],
    [5, 1.66, 0.56],
    [8, 0.80, 0.56],
  ],
  clue: [[0, 0.45, 0.56]],
};

let maskTex: Texture | null = null;

export function runeMaskTexture(): Texture {
  if (maskTex) return maskTex;
  const { W, H, tiles } = RUNE_LAYOUT;
  const c = document.createElement('canvas');
  c.width = W;
  c.height = H;
  const g = c.getContext('2d')!;
  g.fillStyle = '#000';
  g.fillRect(0, 0, W, H);
  g.globalCompositeOperation = 'lighten';

  let atlas: CanvasImageSource | null = null;
  try {
    atlas = sliceTex('runeAtlas').source.resource as CanvasImageSource;
  } catch {
    atlas = null;
  }

  const facePx = (k: RuneTileKey, x: number, y: number): [number, number] => {
    const t = tiles[k];
    return [t.x0 + (x + t.w / 2) * PPM, t.y0 + (t.h - y) * PPM];
  };

  const drawGroovePath = (drawFn: (g: CanvasRenderingContext2D) => void, swPx: number, haloMult = 2.3): void => {
    for (const [col, lw, blur] of [
      ['rgb(0,255,0)', swPx * haloMult, swPx * 1.4],
      ['rgb(190,0,0)', swPx * 1.35, swPx * 0.25],
      ['rgb(255,0,0)', swPx * 0.62, 0],
    ] as const) {
      g.save();
      g.filter = blur > 0 ? `blur(${blur}px)` : 'none';
      g.strokeStyle = col;
      g.lineWidth = lw;
      g.lineCap = 'round';
      g.lineJoin = 'round';
      drawFn(g);
      g.stroke();
      g.restore();
    }
  };

  for (const k of RUNE_TILE_KEYS) {
    for (const [cell, cy, gh] of GLYPHS[k] ?? []) {
      if (!atlas) continue;
      const s = (gh * PPM) / ATLAS_GH;
      const cw = ATLAS_CELL * s;
      const [px, py] = facePx(k, 0, cy);
      g.drawImage(
        atlas,
        (cell % 3) * ATLAS_CELL,
        Math.floor(cell / 3) * ATLAS_CELL,
        ATLAS_CELL,
        ATLAS_CELL,
        px - cw / 2,
        py - cw / 2,
        cw,
        cw,
      );
    }
  }

  // Grand double concentric Solar-Wyrm Seal on Centre Tablet
  {
    const [cx, cy] = facePx('centre', 0, 1.72);
    const rOuter = 1.24 * PPM;
    const rInner = 0.88 * PPM;
    const sw = 0.044 * PPM;

    drawGroovePath((ctx) => {
      ctx.beginPath();
      ctx.arc(cx, cy, rOuter, 0, Math.PI * 2);
    }, sw);
    drawGroovePath((ctx) => {
      ctx.beginPath();
      ctx.arc(cx, cy, rInner, 0, Math.PI * 2);
    }, sw * 0.72);

    // 16 angular sunburst teeth + radial tick notches
    for (const [col, grow, blur] of [
      ['rgb(0,255,0)', sw * 0.75, sw * 1.15],
      ['rgb(255,0,0)', 0, 0],
    ] as const) {
      g.save();
      g.filter = blur > 0 ? `blur(${blur}px)` : 'none';
      g.fillStyle = col;
      for (let i = 0; i < 16; i++) {
        const a = ((i + 0.5) * Math.PI) / 8;
        const major = i % 2 === 0;
        const ca = Math.cos(a);
        const sa = Math.sin(a);
        const r0 = rOuter + sw * 0.18;
        const r1 = rOuter + (major ? 0.18 : 0.11) * PPM + grow;
        const hw = (major ? 0.04 : 0.025) * PPM + grow * 0.45;
        g.beginPath();
        g.moveTo(cx + ca * r0 - sa * hw, cy + sa * r0 + ca * hw);
        g.lineTo(cx + ca * r1, cy + sa * r1);
        g.lineTo(cx + ca * r0 + sa * hw, cy + sa * r0 - ca * hw);
        g.closePath();
        g.fill();
      }
      g.restore();
    }

    // Radiating molten energy fracture-veins fanning diagonally out of the Solar Seal
    drawGroovePath((ctx) => {
      ctx.beginPath();
      for (const sx of [-1, 1]) {
        const [x0, y0] = facePx('centre', sx * 0.96, 2.3);
        const [x1, y1] = facePx('centre', sx * 1.44, 2.95);
        ctx.moveTo(x0, y0);
        ctx.lineTo(x1, y1);
        const [bx0, by0] = facePx('centre', sx * 0.96, 1.14);
        const [bx1, by1] = facePx('centre', sx * 1.44, 0.42);
        ctx.moveTo(bx0, by0);
        ctx.lineTo(bx1, by1);
      }
    }, 0.028 * PPM, 2.0);
  }

  // Carved ornamental border chevrons on left & right canted wing tablets
  for (const wk of ['left', 'right'] as const) {
    const s = wk === 'left' ? 1 : -1;
    drawGroovePath((ctx) => {
      ctx.beginPath();
      const [a0x, a0y] = facePx(wk, -0.58, 3.05);
      const [a1x, a1y] = facePx(wk, 0, 3.16);
      const [a2x, a2y] = facePx(wk, 0.58, 3.05);
      ctx.moveTo(a0x, a0y);
      ctx.lineTo(a1x, a1y);
      ctx.lineTo(a2x, a2y);
      const [b0x, b0y] = facePx(wk, -0.58, 0.25);
      const [b1x, b1y] = facePx(wk, 0, 0.14);
      const [b2x, b2y] = facePx(wk, 0.58, 0.25);
      ctx.moveTo(b0x, b0y);
      ctx.lineTo(b1x, b1y);
      ctx.lineTo(b2x, b2y);
      // Side vein reaching inward toward centre seal
      const [vx0, vy0] = facePx(wk, s * 0.38, 1.66);
      const [vx1, vy1] = facePx(wk, s * 0.70, 2.15);
      ctx.moveTo(vx0, vy0);
      ctx.lineTo(vx1, vy1);
    }, 0.028 * PPM, 2.0);
  }

  // Floor line groove
  {
    const t = tiles.line;
    g.fillStyle = 'rgb(255,0,0)';
    g.fillRect(t.x0 + t.w * PPM * 0.2, t.y0, t.w * PPM * 0.6, t.h * PPM);
  }

  g.globalCompositeOperation = 'source-over';
  maskTex = dataTexture(c, 'dng-rune-mask', { maxAnisotropy: 1 });
  return maskTex;
}

const dq: URLSearchParams | null = typeof location === 'undefined' ? null : new URLSearchParams(location.search);

export const RUNE_GLOW = { floor: 1.48, wall: 0.68, halo: 0.34, cap: 1.48, depth: 0.032, settled: 0.88 };

const tileBindings: Record<string, string> = {};
for (let i = 0; i < RUNE_TILE_KEYS.length; i++) {
  tileBindings[`drT${i}`] = 'vec4<f32>';
  tileBindings[`drV${i}`] = 'vec4<f32>';
}
let tileWgsl = '';
for (let i = 0; i < RUNE_TILE_KEYS.length; i++) {
  tileWgsl += `    drLit = max(drLit, drTileLit(drUv, material.drT${i}, material.drV${i}));\n`;
}

export const dngRuneBit: ShaderBit = {
  name: 'dngRune',
  textures: ['dngRuneTex'],
  bindings: { material: { ...tileBindings, drK: 'vec4<f32>', drK2: 'vec4<f32>', drW0: 'vec4<f32>', drW1: 'vec4<f32>' } },
  gpu: {
    header: /* wgsl */ `
fn drTileLit(uv: vec2<f32>, r: vec4<f32>, v: vec4<f32>) -> vec2<f32> {
  let inside = step(r.x, uv.x) * step(uv.x, r.z) * step(r.y, uv.y) * step(uv.y, r.w);
  let t = clamp((r.w - uv.y) / max(r.w - r.y, 1e-5), 0.0, 1.0);
  let lit = clamp((v.x - t) / 0.05, 0.0, 1.0) * v.z;
  let e = (t - v.x) / 0.035;
  let hot = exp(-e * e) * v.y * step(0.001, v.x) * step(v.x, 1.02);
  return vec2<f32>(lit, hot) * inside;
}
`,
    fragment: {
      material: /* wgsl */ `
  let drUv = input.vUV;
  let drM = sampleDngRuneTex(drUv);
  let drR = drM.r;
  let drPos = input.vPosition;
  let drH = -drR * material.drK2.y;
  let drDpx = dpdx(drPos);
  let drDpy = dpdy(drPos);
  let drDhx = dpdx(drH);
  let drDhy = dpdy(drH);
  let drNb = normalize(normal);
  let drR1 = cross(drDpy, drNb);
  let drR2 = cross(drNb, drDpx);
  let drDet = dot(drDpx, drR1);
  let drGrad = sign(drDet) * (drDhx * drR1 + drDhy * drR2);
  normal = normalize(abs(drDet) * drNb - drGrad * material.drK2.z);
  albedo = mix(albedo, albedo * 0.28, smoothstep(0.01, 0.1, drR));
  albedo = mix(albedo, albedo * 0.12, smoothstep(0.25, 0.45, drR));
  var drLit = vec2<f32>(0.0);
${tileWgsl}
  let drFloor = smoothstep(0.45, 0.7, drR);
  let drWall = smoothstep(0.22, 0.42, drR) * (1.0 - drFloor);
  let drHalo = drM.g * (1.0 - smoothstep(0.05, 0.3, drR));
  let drGold = vec3<f32>(1.0, 0.56, 0.045);
  let drOrange = vec3<f32>(0.85, 0.19, 0.008);
  let drPulseBreath = 1.0 + 0.16 * material.drK2.w;
  var drGlow = ((drGold * material.drK.x * (drFloor + material.drK.z * drHalo) + drOrange * material.drK.y * drWall) * drLit.x
             + vec3<f32>(1.0, 0.80, 0.30) * material.drK.x * drLit.y * (drFloor + drWall)) * drPulseBreath;
  let drPk = max(drGlow.r, max(drGlow.g, drGlow.b));
  drGlow *= min(1.0, material.drK2.x / max(drPk, 1e-5));
  let drWd = distance(drPos, material.drW0.xyz);
  let drWe = (drWd - material.drW0.w) / max(material.drW1.z, 1e-3);
  let drShell = exp(-drWe * drWe) * material.drW1.x;
  let drWp = material.drW0.xyz + vec3<f32>(0.0, -0.9, 1.4);
  let drWl = drWp - drPos;
  let drShade = 0.4 + 0.6 * clamp(dot(normalize(normal), normalize(drWl)), 0.0, 1.0);
  let drRes = material.drW1.y * (1.0 - smoothstep(0.6, 8.5, length(drWl))) * drShade;
  let drLum = dot(albedo, vec3<f32>(0.2126, 0.7152, 0.0722));
  let drFace = (1.0 - 0.3 * max(drNb.z, 0.0)) * (1.0 - smoothstep(0.15, 0.4, drR));
  let drSide = smoothstep(0.8, 0.95, abs(drNb.x)) * material.drW1.w;
  let drGrain = clamp(drLum / max(dngVcL * material.dngK.x, 1e-4), 0.4, 2.5);
  let drShadeS = 0.1 + 0.9 * clamp(dot(normalize(normal), normalize(drWl)), 0.0, 1.0);
  let drRel = mix(1.0, drGrain * sqrt(drGrain) * drShadeS / drShade * 1.2, drSide);
  drGlow += vec3<f32>(1.0, 0.62, 0.1) * drLum * (drShell * 4.0 + drRes * drFace * drRel) + drGold * (0.22 * drShell + 0.08 * drRes * drFace * drRel);
`,
    },
  },
};

export const dngRuneGlowBit: ShaderBit = {
  name: 'dngRuneGlow',
  gpu: {
    fragment: {
      lobePostLighting: /* wgsl */ `
  finalColor += drGlow;
  if (material.drK.w > 0.5) {
    let drF = max(finalColor.r, max(finalColor.g, finalColor.b));
    finalColor = select(vec3<f32>(dot(finalColor, vec3<f32>(0.2126, 0.7152, 0.0722)) * 0.5), vec3<f32>(1.0, 0.0, 0.0), drF > 1.48);
  }
`,
    },
  },
};

export interface RuneReveal {
  fill: number;
  hot: number;
  level: number;
}

export function bindRune(m: ToonMaterial): void {
  (m.textures as Record<string, Texture>).dngRuneTex = runeMaskTexture();
  RUNE_TILE_KEYS.forEach((k, i) => {
    m.data[`drT${i}`] = tileUvRect(k);
    m.data[`drV${i}`] = [0, 0, 0, 0];
  });
  m.data.drK = [RUNE_GLOW.floor, RUNE_GLOW.wall, RUNE_GLOW.halo, dq?.get('runeDbg') === '1' ? 1 : 0];
  m.data.drK2 = [RUNE_GLOW.cap, RUNE_GLOW.depth, 1, 0];
  m.data.drW0 = [0, -1000, 0, 0];
  m.data.drW1 = [0, 0, 0.35, RUNE_RELIEF.k];
  m.update();
}

export function setRuneWash(m: ToonMaterial, centre: readonly number[], r: number, shell: number, residual: number): void {
  m.data.drW0 = [centre[0], centre[1], centre[2], r];
  m.data.drW1 = [shell, residual, 0.35, RUNE_RELIEF.k];
}

const RUNE_RELIEF = { k: dq?.get('runeRelief') === '0' ? 0 : Number(dq?.get('runeReliefK') ?? 0.6) || 0 };

export function setRuneReveal(m: ToonMaterial, k: RuneTileKey, r: RuneReveal): void {
  const i = RUNE_TILE_KEYS.indexOf(k);
  m.data[`drV${i}`] = [r.fill, r.hot, r.level, 0];
}

/** Glow cap (1.48 steady; surges up to 2.45 for crisp golden climax bloom). */
export function setRuneCap(m: ToonMaterial, cap: number): void {
  const k2 = m.data.drK2 as ArrayLike<number>;
  m.data.drK2 = [Math.min(cap, 2.45), k2[1], k2[2], k2[3]];
}

/** Breathing solar pulse modulation (0..1) on awakened dragon glyphs. */
export function setRunePulse(m: ToonMaterial, pulse: number): void {
  const k2 = m.data.drK2 as Float32Array;
  k2[3] = Math.max(0, Math.min(1.5, pulse));
}
