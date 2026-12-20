import {
  Container3D,
  FlatMaterial,
  type Geometry3D,
  Mesh3D,
  PlaneGeometry,
  PointLight,
  Quaternion,
  type ShaderBit,
} from '@pixi/3d';
import type { ToonMaterial } from '@pixi/3d/extras';
import { MeshBuilder, bevelBox, lathe } from '../../../geometry/kit/index.ts';
import { getHdModel, hasHdModel, hdOutlineGeometry } from '../../../engine/hdModels';
import { getBootPrecompileTier, registerBootPrecompileHook } from '../../../engine/bootCompile';
import { enableZPrepass } from '../../../engine/depthPrepass';
import { inkMaskBit, registerInkMaskMaterial } from '../../../look/inkMask';
import { registerLookTicker } from '../../../look/lookClock';
import { makeConduitMaterial } from '../../../look/magic/conduit';
import { makeGeodeMaterial } from '../../../look/magic/geode';
import { setDngMetalVl, dngMetalVlBits } from '../../../look/pbr/dngMetalVl';
import { dngRuneBit, dngRuneGlowBit, RUNE_FACES, RUNE_GLOW, RUNE_UV_BLACK, bindRune, runeUv, setRuneCap, setRunePulse, setRuneReveal, setRuneWash, type RuneReveal, type RuneTileKey } from '../../../look/pbr/dngRune';
import { dngStone } from '../../../look/pbr/dngStone';
import { SLICE } from '../../../look/pbr/sliceFlag';
import { registerDynamicShaft, setShaftWeight } from '../../../look/pbr/sliceShafts';
import { HAZE_SOURCES } from '../../../look/post/heatHazeSources';
import { REFL10 } from '../../../look/refl/refl10Flag';
import { reflTag } from '../../../look/refl/reflOutput';
import { makeFlameCardMaterial, makePoolMaterial, makeWallGlowMaterial } from '../dungeonFx';
import { buildGeodeShards, type GeodeShardSpec } from '../geodeKit';
import { VestibuleLightRig, makeVestibuleToon, type VestLight } from '../vestibule/vestibuleLight';
import { buildRuneRibbons, buildVaultAmbientMotes } from './runeRibbons';

/**
 * The Vault of the Solar Wyrm (Wave 16 Endgame Final Reveal, `?slice=1`, `runeWall=0` off).
 *
 * Replaces the old greybox concrete chamber behind the Treasure Sanctum with a monumental sculpted
 * octagonal dragon cathedral:
 *   - 6-tier Gothic stone tunnel + heavy coffered dragon-crest doors sliding cleanly into wall pockets
 *   - Sculpted Blender HD octagonal rotunda with fluted clustered piers, crocket capitals, sweeping
 *     ceiling ribs converging on a 10.9 m Celestial Oculus + pouring golden volumetric shaft
 *   - Colossal curved 5-facet Dragon Word-Wall with high-relief sculpted Horned Solar Wyrm, sweeping
 *     wings, gilded sunburst halo, Cycles AO, triplanar + POM stone, and high-res V-cut glowing runes
 *   - Sunken obsidian Mirror-Well (glass SSR + parallax depth solar rings) beneath a levitating,
 *     gyroscopically spinning Solar-Wyrm Heart + blazing amber-gold crystal geode clusters
 *   - Liquid-gold floor conduits & 4 blazing dragon-claw braziers (cel flames + heat haze + SSR!)
 *   - Clip-free overhead Celestial Halo transform for the Sanctum's spinning orrery rings
 *
 * Closed-state preservation: when `door === 0`, zero closed Sanctum pixels change!
 */
const dq: URLSearchParams | null = typeof location === 'undefined' ? null : new URLSearchParams(location.search);
export const RUNE_WALL = {
  on: SLICE.on && dq?.get('runeWall') !== '0',
  openAtBoot: dq?.get('runeWallOpen') === '1',
};

const HD_KEY = 'dungeon/wyrm_vault_hd';
const FT = 0.065;
const ROT_CZ = -16.8;
const BRAZIER_SITES: readonly [number, number][] = [
  [-3.6, -13.0],
  [3.6, -13.0],
  [-4.4, -17.4],
  [4.4, -17.4],
];

const Q_X = new Quaternion();
const Q_Z = new Quaternion();
const Q_RES = new Quaternion();
const AXIS_X = { x: 1, y: 0, z: 0 };
const AXIS_Z = { x: 0, y: 0, z: 1 };

export interface RuneAlcoveDeps {
  root: Container3D;
  sanctum: Container3D;
  stoneMat: ToonMaterial;
  hierarchy: (b: MeshBuilder) => void;
  panel: Mesh3D;
  disc: Mesh3D;
  brackets?: Mesh3D;
  ringHolders: Container3D[];
  niche: { span: number; pointed: number; spring: number; depth: number };
  floorTop: number;
}

export interface RuneAlcove {
  material: ToonMaterial;
  /** World-space position of the levitating Solar-Wyrm Heart center (climax burst origin). */
  readonly heartWorldPos: [number, number, number];
  /** World-space audio anchors for the Vault sequence (lock, doors, front/rear braziers, word wall). */
  readonly audioAnchors: {
    lock: [number, number, number];
    doors: [number, number, number];
    frontBraziers: [number, number, number];
    rearBraziers: [number, number, number];
    wordWall: [number, number, number];
  };
  setDoor(k: number): void;
  setIris(k: number): void;
  /** Transforms the Sanctum's 3 orrery rings cleanly into an overhead spinning horizontal Celestial Halo (zero stone clipping). */
  setOrreryHalo(lock: number, halo: number): void;
  setReveal(k: RuneTileKey, r: RuneReveal): void;
  setCap(cap: number): void;
  setPulse(pulse: number): void;
  setWarm(k: number): void;
  setClue(on: boolean): void;
  setVaultLights(litK: number, conduitK: number, frontFlameK: number, rearFlameK: number, shaftK: number, sceneKeyK: number): void;
  setHeart(riseK: number, time: number): void;
  setRibbons(tau: number, feed: number): void;
  setWash(r: number, shell: number, residual: number): void;
  commit(): void;
}

function plate(b: MeshBuilder, k: RuneTileKey, at: (x: number, y: number) => [number, number, number], n: [number, number, number], color: number): void {
  const f = RUNE_FACES[k];
  const nx = 6;
  const ny = Math.max(2, Math.round((f.h / f.w) * nx));
  const idx: number[][] = [];
  for (let j = 0; j <= ny; j++) {
    idx.push([]);
    for (let i = 0; i <= nx; i++) {
      const x = -f.w / 2 + (f.w * i) / nx;
      const y = (f.h * j) / ny;
      idx[j].push(b.vertex(at(x, y), n, runeUv(k, x, y), color));
    }
  }
  for (let j = 0; j < ny; j++) {
    for (let i = 0; i < nx; i++) b.quad(idx[j][i], idx[j][i + 1], idx[j + 1][i + 1], idx[j + 1][i]);
  }
}

function black(b: MeshBuilder): MeshBuilder {
  for (let i = 0; i < b.vertexCount; i++) {
    b.uvs[i * 2] = RUNE_UV_BLACK[0];
    b.uvs[i * 2 + 1] = RUNE_UV_BLACK[1];
  }
  return b;
}

/** Builds a liquid-gold conduit quad strip along XZ points `pts` of half-width `hw`, continuous arc UV0. */
function appendConduitRibbon(b: MeshBuilder, pts: readonly [number, number][], y: number, hw: number): void {
  let s = 0;
  const rows: [number, number][] = [];
  for (let i = 0; i < pts.length; i++) {
    const p = pts[i];
    if (i > 0) s += Math.hypot(p[0] - pts[i - 1][0], p[1] - pts[i - 1][1]);
    const prev = pts[Math.max(0, i - 1)];
    const next = pts[Math.min(pts.length - 1, i + 1)];
    let dx = next[0] - prev[0];
    let dz = next[1] - prev[1];
    const l = Math.hypot(dx, dz) || 1;
    dx /= l;
    dz /= l;
    // Right perpendicular in XZ
    const rx = -dz * hw;
    const rz = dx * hw;
    const i0 = b.vertex([p[0] - rx, y, p[1] - rz], [0, 1, 0], [s, 0]);
    const i1 = b.vertex([p[0] + rx, y, p[1] + rz], [0, 1, 0], [s, 1]);
    rows.push([i0, i1]);
  }
  for (let i = 0; i + 1 < rows.length; i++) {
    b.quad(rows[i][0], rows[i][1], rows[i + 1][1], rows[i + 1][0]);
  }
}

/** Mirror-Well shader: dark reflective obsidian glass with parallax golden-wyrm celestial depth rings (zero cyan). */
const mirrorWellBit: ShaderBit = {
  name: 'wyrmMirrorWell',
  ...(REFL10.on ? { outputs: { refl: 'vec4<f32>' } } : {}),
  bindings: { material: { mwP: 'vec4<f32>' } }, // (lookTime, activeGlow 0..1.5, centreX, centreZ)
  gpu: {
    fragment: {
      material: /* wgsl */ `
  let mwP = input.vPosition;
  let mwC = vec2<f32>(material.mwP.z, material.mwP.w);
  let mwRel = mwP.xz - mwC;
  let mwView = normalize(mwP - camera.uCameraPosition.xyz);
  let mwSteep = max(-mwView.y, 0.25);
  let mwLayer1 = mwRel + mwView.xz * (0.65 / mwSteep);
  let mwLayer2 = mwRel + mwView.xz * (1.45 / mwSteep);
`,
      lobePostLighting: /* wgsl */ `
  {
    let mwT = material.mwP.x;
    let mwG = material.mwP.y;
    let r1 = length(mwLayer1);
    let r2 = length(mwLayer2);
    let a1 = atan2(mwLayer1.y, mwLayer1.x) + mwT * 0.22;
    let a2 = atan2(mwLayer2.y, mwLayer2.x) - mwT * 0.35;
    let ring1 = smoothstep(0.035, 0.01, abs(r1 - 0.92)) * (0.65 + 0.35 * sin(a1 * 8.0));
    let ring2 = smoothstep(0.032, 0.008, abs(r2 - 0.54)) * (0.65 + 0.35 * sin(a2 * 6.0));
    let heartDot = exp(-r2 * r2 * 16.0);
    let radialEdge = 1.0 - smoothstep(1.18, 1.42, length(mwRel));
    let obs = vec3<f32>(0.028, 0.026, 0.068);
    let gold = vec3<f32>(1.0, 0.70, 0.14) * mwG * (ring1 * 0.95 + ring2 * 1.15);
    let ember = vec3<f32>(1.0, 0.42, 0.06) * mwG * heartDot * 0.85;
    var wellC = (obs + gold + ember) * radialEdge + obs * (1.0 - radialEdge);
    finalColor = min(wellC, vec3<f32>(1.45));
    ${REFL10.on ? `let rfW = 0.96 * (1.0 - smoothstep(0.75, 1.15, max(finalColor.r, max(finalColor.g, finalColor.b)))); ${reflTag('glass', '0.04', 'rfW')}` : ''}
  }
`,
    },
  },
};

export function buildRuneAlcove(d: RuneAlcoveDeps): RuneAlcove {
  const { sanctum } = d;
  const origin = {
    x: d.root.position.x + sanctum.position.x,
    y: d.root.position.y + sanctum.position.y,
    z: d.root.position.z + sanctum.position.z,
  };
  const heartLocal: [number, number, number] = [0, 2.75, ROT_CZ];
  const heartWorldPos: [number, number, number] = [
    origin.x + heartLocal[0],
    origin.y + heartLocal[1],
    origin.z + heartLocal[2],
  ];

  // --- Materials ---
  // 8-light analytic rig for Vault (0..3 braziers, 4 oculus sky spill, 5 amethyst fill, 6 monolith glow, 7 wyrm heart glow)
  const lights: VestLight[] = [
    { x: BRAZIER_SITES[0][0], y: 2.35, z: BRAZIER_SITES[0][1], range: 9.0, color: 0xff942e, intensity: 0 },
    { x: BRAZIER_SITES[1][0], y: 2.35, z: BRAZIER_SITES[1][1], range: 9.0, color: 0xff942e, intensity: 0 },
    { x: BRAZIER_SITES[2][0], y: 2.35, z: BRAZIER_SITES[2][1], range: 9.0, color: 0xff942e, intensity: 0 },
    { x: BRAZIER_SITES[3][0], y: 2.35, z: BRAZIER_SITES[3][1], range: 9.0, color: 0xff942e, intensity: 0 },
    { x: 0, y: 10.2, z: ROT_CZ, range: 16.0, color: 0xffe4a8, intensity: 0 },
    { x: 0, y: 4.0, z: ROT_CZ, range: 15.0, color: 0x6b56d8, intensity: 0 },
    { x: 0, y: 3.3, z: -19.0, range: 11.5, color: 0xffaa36, intensity: 0 },
    { x: 0, y: 2.8, z: ROT_CZ, range: 8.5, color: 0xffd268, intensity: 0 },
  ];
  const rig = new VestibuleLightRig(lights, origin, undefined, 'nave');

  // Stone material for sculpted Blender HD shell + Wyrm Monolith (SSR floor + Cycles-AO + triplanar POM)
  const dngVault = dngStone('vault');
  const vaultStoneMat = makeVestibuleToon('dungeonStone', { lit: 1, glow: 0, fill: 0.78, rim: 0.34 }, {
    label: 'wyrm-vault-stone',
    lightCount: lights.length,
    extraBits: dngVault.extraBits,
    postBits: dngVault.postBits,
  });
  dngVault.bind(vaultStoneMat);
  vaultStoneMat.data.zGi = [0, 0, 0, 0];
  enableZPrepass(vaultStoneMat);

  // Carved Rune Plate + Clue material
  const dngRuneStone = dngStone('granite');
  const runeMat = makeVestibuleToon('dungeonStone', { lit: 1, glow: 0, fill: 0.74, rim: 0.32 }, {
    label: 'rune-alcove',
    lightCount: lights.length,
    extraBits: [...dngRuneStone.extraBits, dngRuneBit],
    postBits: [...dngRuneStone.postBits, dngRuneGlowBit],
  });
  dngRuneStone.bind(runeMat);
  bindRune(runeMat);
  runeMat.data.zGi = [0, 0, 0, 0];

  // Gleaming Gold Ornament + Gyro-Rings material
  const vaultGoldMat = makeVestibuleToon('metalGold', { lit: 1, glow: 0.04, fill: 0.65, rim: 0.45 }, {
    label: 'wyrm-vault-gold',
    lightCount: lights.length,
    outline: false,
    postBits: dngMetalVlBits(lights.length),
  });
  setDngMetalVl(vaultGoldMat, 'gold');
  vaultGoldMat.data.zGi = [0, 0, 0, 0];

  // Levitating Solar-Wyrm Heart Core material
  const heartCoreMat = makeVestibuleToon('ember', { lit: 0.2, glow: 1.48, fill: 0.15, rim: 0.85 }, {
    label: 'wyrm-heart-core',
    lightCount: lights.length,
    outline: false,
  });
  heartCoreMat.data.zGi = [0, 0, 0, 0];

  // Oculus Daylight Sky Disc
  const skyDiscMat = makeVestibuleToon('crystal', { lit: 0, glow: 1.45, fill: 0, rim: 0 }, {
    label: 'wyrm-oculus-sky',
    lightCount: lights.length,
    outline: false,
  });

  // Sunken Mirror-Well
  const mirrorWellMat = makeVestibuleToon('dungeonStone', { lit: 0.3, glow: 0, fill: 0.2, rim: 0.1 }, {
    label: 'wyrm-mirror-well',
    lightCount: lights.length,
    outline: false,
    vertexColors: false,
    color: 0xffffff,
    postBits: [inkMaskBit, mirrorWellBit],
  });
  mirrorWellMat.data.mwP = [0, 0, origin.x, origin.z + ROT_CZ];
  registerInkMaskMaterial(mirrorWellMat);

  rig.add(vaultStoneMat, runeMat, vaultGoldMat, heartCoreMat, skyDiscMat, mirrorWellMat);

  const root = new Container3D({ label: 'wyrm-vault-root', parent: sanctum });
  const mesh = (b: MeshBuilder, m: Mesh3D['material'], label: string, parent: Container3D): Mesh3D =>
    new Mesh3D({ geometry: b.toGeometry(), material: m, castShadow: false, receiveShadow: false, label, parent });

  // Helper for placing HD GLB geometry with optional outline proxy
  const hasHd = hasHdModel(HD_KEY);
  const hdGeo = (name: string): Geometry3D | null => (hasHd ? getHdModel(HD_KEY).geometry[name] ?? null : null);
  const addHdStoneMesh = (geoName: string, label: string, parent: Container3D): Mesh3D | null => {
    const g = hdGeo(geoName);
    if (!g) return null;
    const m = new Mesh3D({ geometry: g, material: vaultStoneMat, castShadow: false, receiveShadow: false, label, parent });
    const proxy = hdOutlineGeometry(HD_KEY, geoName);
    if (proxy) {
      m.disablePass('outline');
      const om = new Mesh3D({ geometry: proxy, material: vaultStoneMat, castShadow: false, receiveShadow: false, label: `${label}-outline`, parent });
      om.disablePass('opaque');
      om.disablePass('zprepass');
      om.enablePass('outline');
    }
    return m;
  };

  if (hasHd) {
    addHdStoneMesh('vault_shell_stone', 'wyrm-vault-shell', root);
    addHdStoneMesh('wyrm_monolith_stone', 'wyrm-monolith-stone', root);
    const goldG = hdGeo('wyrm_gold_ornament');
    if (goldG) new Mesh3D({ geometry: goldG, material: vaultGoldMat, castShadow: false, receiveShadow: false, label: 'wyrm-gold-ornament', parent: root });
  } else {
    // Minimal fallback shell if HD model is disabled
    const fb = new MeshBuilder();
    fb.append(black(bevelBox(11.6, 0.4, 15.0, { bevel: 0.04, segments: 1 }).setColor(0x282d5e)), { position: [0, FT - 0.2, -16.2] });
    mesh(fb, vaultStoneMat, 'wyrm-vault-fallback', root);
  }

  // --- Celestial Oculus Daylight Disc at y=11.12, z=ROT_CZ ---
  const skyGeo = lathe([[0, 0], [1.48, 0]], { segments: 28, caps: false }).setColor(0xfff1cf);
  mesh(skyGeo, skyDiscMat, 'wyrm-oculus-sky', root).position.set(0, 11.12, ROT_CZ);

  // --- Carved Word-of-Power Rune Tablets seated inside the Monolith recesses ---
  const runeShell = new MeshBuilder();
  const zMonoFront = -20.436;
  plate(runeShell, 'centre', (x, y) => [x, 1.15 + y, zMonoFront], [0, 0, 1], 0x4e568e);
  const anchors: [number, number, number][] = [
    [0, 1.15 + 2.55, zMonoFront + 0.03],
    [0, 1.15 + 1.72, zMonoFront + 0.03],
    [0, 1.15 + 0.90, zMonoFront + 0.03],
  ];
  const cant = (20 * Math.PI) / 180;
  for (const s of [-1, 1]) {
    const rot = -s * cant;
    const wx = s * (1.82 + 0.85 * Math.cos(cant));
    const wz = -20.45 + 0.85 * Math.sin(cant);
    const cr = Math.cos(rot);
    const sr = Math.sin(rot);
    const fz = 0.324;
    const at = (x: number, y: number): [number, number, number] => [wx + x * cr + fz * sr, 1.05 + y, wz - x * sr + fz * cr];
    plate(runeShell, s < 0 ? 'left' : 'right', at, [sr, 0, cr], 0x4e568e);
    anchors.push(at(0, 2.52), at(0, 1.66), at(0, 0.80));
  }
  mesh(runeShell, runeMat, 'wyrm-rune-plates', root);

  // --- Sunken Obsidian Mirror-Well Disc ---
  const wellBuilder = new MeshBuilder();
  const wellSeg = 32;
  const wellY = FT - 0.06;
  const c0 = wellBuilder.vertex([0, wellY, ROT_CZ], [0, 1, 0], [0.5, 0.5]);
  const wRing: number[] = [];
  for (let i = 0; i < wellSeg; i++) {
    const a = (i / wellSeg) * Math.PI * 2;
    const vx = Math.cos(a) * 1.42;
    const vz = ROT_CZ + Math.sin(a) * 1.42;
    wRing.push(wellBuilder.vertex([vx, wellY, vz], [0, 1, 0], [0.5 + 0.5 * Math.cos(a), 0.5 + 0.5 * Math.sin(a)]));
  }
  for (let i = 0; i < wellSeg; i++) wellBuilder.triangle(c0, wRing[(i + 1) % wellSeg], wRing[i]);
  mesh(wellBuilder, mirrorWellMat, 'wyrm-mirror-well', root);

  // --- Levitating Solar-Wyrm Heart & Counter-Rotating Gyro Rings ---
  const heartHolder = new Container3D({ label: 'wyrm-heart-holder', position: { x: 0, y: 0.25, z: ROT_CZ }, parent: root });
  const heartOuter = hasHd && hdGeo('wyrm_heart_ring_outer')
    ? new Mesh3D({ geometry: hdGeo('wyrm_heart_ring_outer')!, material: vaultGoldMat, castShadow: false, label: 'wyrm-heart-outer', parent: heartHolder })
    : null;
  const heartInner = hasHd && hdGeo('wyrm_heart_ring_inner')
    ? new Mesh3D({ geometry: hdGeo('wyrm_heart_ring_inner')!, material: vaultGoldMat, castShadow: false, label: 'wyrm-heart-inner', parent: heartHolder })
    : null;
  if (hasHd && hdGeo('wyrm_heart_core')) {
    new Mesh3D({ geometry: hdGeo('wyrm_heart_core')!, material: heartCoreMat, castShadow: false, label: 'wyrm-heart-core', parent: heartHolder });
  }
  const heartCorePivot = heartHolder;

  // --- Solar-Amber Crystal Geode Clusters ---
  const crystalMat = makeGeodeMaterial('wyrm-vault-crystals', { zone: 'vault' });
  const specs: GeodeShardSpec[] = [];
  const addCluster = (cx: number, cz: number, tiltOutX: number, scale: number, seedOffset: number): void => {
    const nShards = 6;
    for (let i = 0; i < nShards; i++) {
      const a = (i / nShards) * Math.PI * 2 + seedOffset * 0.7;
      const spr = (i === 0 ? 0.04 : 0.28 + (i % 3) * 0.14) * scale;
      const top = (i === 0 ? 1.55 : 0.75 + (i % 3) * 0.28) * scale;
      const ap = (i === 0 ? 0.20 : 0.10 + (i % 2) * 0.04) * scale;
      specs.push({
        pos: [cx + Math.cos(a) * spr, FT - 0.02, cz + Math.sin(a) * spr],
        rot: [Math.sin(a) * 0.24, a, -Math.cos(a) * 0.22 - tiltOutX * 0.25],
        apothem: ap,
        top,
        ramp: [0x6e1404, 0xe86c10, 0xffe48c],
      });
    }
  };
  addCluster(-3.1, -19.2, 0.3, 1.08, 1);
  addCluster(3.1, -19.2, -0.3, 1.08, 2);
  addCluster(-4.55, -18.2, 0.4, 0.92, 3);
  addCluster(4.55, -18.2, -0.4, 0.92, 4);
  addCluster(-2.9, -12.3, 0.2, 0.72, 5);
  addCluster(2.9, -12.3, -0.2, 0.72, 6);
  new Mesh3D({
    geometry: buildGeodeShards(specs),
    material: crystalMat,
    castShadow: false,
    receiveShadow: false,
    label: 'wyrm-vault-crystals',
    parent: root,
  });

  // --- Liquid-Gold Floor Conduits ---
  const vaultConduitMat = makeConduitMaterial('wyrm-vault-conduits', { width: 0.11, inlay: false });
  const cBuilder = new MeshBuilder();
  const cY = FT + 0.012;
  appendConduitRibbon(cBuilder, [[0, -12.2], [0, -14.8]], cY, 0.065);
  // Split smoothly left & right around the Mirror-Well (r=1.88 around ROT_CZ)
  for (const s of [-1, 1]) {
    const arc: [number, number][] = [];
    for (let i = 0; i <= 14; i++) {
      const a = -Math.PI * 0.5 + (i / 14) * Math.PI;
      arc.push([s * Math.cos(a) * 1.92, ROT_CZ - Math.sin(a) * 1.92]);
    }
    appendConduitRibbon(cBuilder, arc, cY, 0.055);
    // Branches to Braziers
    appendConduitRibbon(cBuilder, [[s * 1.1, -14.6], [s * 3.1, -13.3]], cY, 0.042);
    appendConduitRibbon(cBuilder, [[s * 1.85, -17.0], [s * 3.9, -17.35]], cY, 0.042);
    // Converge from back of well up toward Monolith stepped dais
    appendConduitRibbon(cBuilder, [[s * 0.55, ROT_CZ - 1.9], [s * 1.15, -19.8]], cY, 0.05);
  }
  const conduitMesh = mesh(cBuilder, vaultConduitMat, 'wyrm-vault-conduits', root);

  // --- 4 Blazing Dragon Braziers (cel flames + wall/stone glow cards) ---
  const flameGeo = new PlaneGeometry({ width: 1.1, height: 1.75 });
  const glowGeo = new PlaneGeometry({ width: 2.8, height: 3.0 });
  const flameMats: FlatMaterial[] = [];
  const flameMeshes: Mesh3D[] = [];
  const wallGlowMats: FlatMaterial[] = [];
  const vaultHazeWorld: { x: number; y: number; z: number }[] = [];
  BRAZIER_SITES.forEach(([bx, bz], i) => {
    const fMat = makeFlameCardMaterial(0.41 + i * 1.73, { w: 1.1, h: 1.75, radius: 0.36, scale: 1.35 }, `wyrm-flame-${i}`);
    (fMat.data.dFlame as Float32Array)[2] = 0;
    flameMats.push(fMat);
    const fm = new Mesh3D({
      geometry: flameGeo,
      material: fMat,
      position: { x: bx, y: 1.92 + 1.75 * 0.5 - 0.18, z: bz },
      billboardMode: 'cylindrical',
      castShadow: false,
      label: `wyrm-flame-${i}`,
      parent: root,
    });
    flameMeshes.push(fm);

    const gMat = makeWallGlowMaterial(1.13 + i * 2.11, { w: 2.8, h: 3.0, cy: 1.1, radius: 1.1 }, `wyrm-brazier-glow-${i}`);
    (gMat.data.dGlow as Float32Array)[2] = 0;
    wallGlowMats.push(gMat);
    new Mesh3D({
      geometry: glowGeo,
      material: gMat,
      position: { x: bx, y: 2.1, z: bz },
      billboardMode: 'cylindrical',
      castShadow: false,
      label: `wyrm-brazier-glow-${i}`,
      parent: root,
    });
    vaultHazeWorld.push({ x: origin.x + bx, y: origin.y + 1.92, z: origin.z + bz });
  });
  const baseHazePts = [...HAZE_SOURCES.pts];

  // --- Volumetric Celestial Oculus Shaft & Mirror-Well Floor Pool ---
  const oculusShaftIdx = registerDynamicShaft(
    sanctum,
    [0, FT, ROT_CZ],
    [0, 11.2, ROT_CZ],
    [2.5, 2.5],
    [1.3, 1.3],
    'sanctum',
    0,
  );
  const wellPoolMat = makePoolMaterial(0xffd26e, 0.0, 'wyrm-oculus-pool', { inkOut: true });
  const wellPoolMesh = new Mesh3D({
    geometry: new PlaneGeometry({ width: 5.0, height: 5.0 }),
    material: wellPoolMat,
    position: { x: 0, y: FT + 0.03, z: ROT_CZ },
    rotation: { x: -Math.PI / 2, y: 0, z: 0 },
    castShadow: false,
    label: 'wyrm-oculus-pool',
    parent: root,
  });

  // Real scene key PointLight in vault so PBR metals / swipe / Sanctum threshold catch real golden bounce
  const vaultSceneLight = new PointLight({
    color: 0xffbc48,
    intensity: 0,
    range: 20,
    position: { x: 0, y: 3.6, z: ROT_CZ + 0.5 },
  });
  sanctum.addChild(vaultSceneLight);

  // --- VFX: 12 Swirling Ribbons + Ambient Vault Embers ---
  const ribbons = buildRuneRibbons(root, anchors, [0, 2.75, -1.5], heartLocal);
  const ambientMotes = buildVaultAmbientMotes(root, ROT_CZ);
  const washCentre = [origin.x, origin.y + 3.2, origin.z - 19.6];

  // --- Heavy Sculpted Doors ---
  const leafW = (d.niche.span + 0.3) / 2;
  const doorLeftGeo = hasHd ? hdGeo('vault_door_left') : null;
  const doorRightGeo = hasHd ? hdGeo('vault_door_right') : null;
  const makeFallbackDoor = (s: number) => {
    const b = new MeshBuilder().append(
      bevelBox(leafW, 8.05, 0.22, { bevel: 0.03, segments: 1 }).setColor(0x262c66),
      { position: [s * leafW * 0.5, 4.025, -9.24] },
    );
    d.hierarchy(b);
    return b.toGeometry();
  };
  const leaves = [-1, 1].map((s) => {
    const holder = new Container3D({ label: `rune-door-${s < 0 ? 'left' : 'right'}`, parent: sanctum });
    const geo = (s < 0 ? doorLeftGeo : doorRightGeo) ?? makeFallbackDoor(s);
    const m = new Mesh3D({
      geometry: geo,
      material: d.stoneMat,
      castShadow: false,
      receiveShadow: false,
      label: `rune-door-${s < 0 ? 'left' : 'right'}`,
      parent: holder,
    });
    m.visible = false;
    return { holder, mesh: m, s };
  });

  // Clue plaque on left door + liquid-gold/bronze floor conduit line from Chest apron to sill
  const clue = new MeshBuilder();
  const plaqueZ = -8.92;
  clue.append(black(bevelBox(0.64, 1.0, 0.06, { bevel: 0.015, segments: 1 }).setColor(0x2a3060)), {
    position: [-0.95, 0.3 + 0.03 + 0.5, plaqueZ],
  });
  plate(clue, 'clue', (x, y) => [-0.95 + x, 0.3 + 0.08 + y, plaqueZ + 0.034], [0, 0, 1], 0x2c3264);
  const clueMesh = mesh(clue, runeMat, 'rune-clue', leaves[0].holder);

  const line = new MeshBuilder();
  const lz0 = -6.45;
  const lz1 = -8.02;
  line.append(black(bevelBox(0.18, 0.014, lz0 - lz1, { bevel: 0.004, segments: 1 }).setColor(0x5a3a1a)), {
    position: [0, FT + 0.006, (lz0 + lz1) / 2],
  });
  plate(line, 'line', (x, y) => [x, FT + 0.014, lz0 - y], [0, 1, 0], 0x5a3a1a);
  const lineMesh = mesh(line, runeMat, 'rune-floor-line', sanctum);

  // --- Runtime State & Tickers ---
  const state = {
    door: 0,
    iris: 0,
    lock: 0,
    halo: 0,
    clue: false,
    warm: 0,
    res: 0,
    litK: 0,
    conduitK: 0,
    frontFlameK: 0,
    rearFlameK: 0,
    heartRise: 0,
  };
  const lockFrom: (number | null)[] = d.ringHolders.map(() => null);
  const lockTo: number[] = d.ringHolders.map(() => 0);
  const origRingZ = d.ringHolders.map((h) => h.position.z);
  const ringSpeeds = [0.05, -0.09, 0.16];
  let wasHalo = false;

  registerLookTicker((time) => {
    // 1. Orrery Celestial Halo transform (runs cleanly AFTER TreasureSanctum's ring rotation ticker)
    if (state.lock > 0 || state.halo > 0) {
      wasHalo = true;
      const hT = state.halo;
      if (d.brackets) {
        d.brackets.visible = hT < 0.38;
        const bs = Math.max(0.01, 1 - hT * 2.4);
        d.brackets.scale.set(1, bs, 1);
      }
      d.ringHolders.forEach((h, i) => {
        if (lockFrom[i] === null) {
          const a = h.rotation.z;
          lockFrom[i] = a;
          lockTo[i] = Math.round(a / (Math.PI / 2)) * (Math.PI / 2);
        }
        const locked = lockFrom[i]! + (lockTo[i] - lockFrom[i]!) * state.lock;
        // Once horizontal halo settles, gently counter-rotate in the new plane!
        const postSpin = Math.max(0, hT - 0.5) * 2.0 * (time * ringSpeeds[i % ringSpeeds.length]);
        const spinZ = locked + postSpin;
        Q_X.setFromAxisAngle(AXIS_X, -Math.PI * 0.5 * hT);
        Q_Z.setFromAxisAngle(AXIS_Z, spinZ);
        Q_X.multiply(Q_Z, Q_RES);
        h.quaternion.copyFrom(Q_RES);
        h.position.y = 4.7 + 0.60 * hT;
        h.position.z = origRingZ[i] + (-10.15 - origRingZ[i]) * hT;
        const sc = 1.0 - 0.12 * hT;
        h.scale.set(sc, sc, sc);
      });
    } else if (wasHalo) {
      wasHalo = false;
      lockFrom.fill(null);
      if (d.brackets) {
        d.brackets.visible = true;
        d.brackets.scale.set(1, 1, 1);
      }
      d.ringHolders.forEach((h, i) => {
        h.rotation.set(0, 0, time * ringSpeeds[i % ringSpeeds.length]);
        h.position.set(0, 4.7, origRingZ[i]);
        h.scale.set(1, 1, 1);
      });
    }

    // 2. Flame cards, Mirror-Well depth shimmer, and Gyroscopic Wyrm Heart rotation on look clock
    if (root.visible) {
      const fScales = [state.frontFlameK, state.frontFlameK, state.rearFlameK, state.rearFlameK];
      flameMats.forEach((fm, idx) => {
        const f = fScales[idx];
        const flick = 1 + 0.10 * Math.sin(time * 10.7 + idx * 2.1) * Math.sin(time * 6.3 + idx);
        const df = fm.data.dFlame as Float32Array;
        df[0] = time;
        df[2] = 1.35 * f * flick;
        fm.update();
        const wg = wallGlowMats[idx].data.dGlow as Float32Array;
        wg[0] = time;
        wg[2] = 0.85 * f * flick;
        wallGlowMats[idx].update();
        // Flicker analytic brazier light subtly
        lights[idx].intensity = 7.2 * f * flick;
      });
      rig.setLight(4, lights[4].color, 3.6 * state.litK);
      rig.setLight(5, lights[5].color, 1.8 * state.litK);
      rig.setLight(6, lights[6].color, 6.2 * Math.max(state.warm, state.litK * 0.45));
      rig.setLight(7, lights[7].color, 4.5 * state.heartRise);

      const mwp = mirrorWellMat.data.mwP as Float32Array;
      mwp[0] = time;
      mwp[1] = 1.2 * Math.max(state.litK, state.heartRise);
      mirrorWellMat.update();

      const bob = state.heartRise > 0.1 ? Math.sin(time * 1.4) * 0.11 * state.heartRise : 0;
      heartCorePivot.position.set(0, 0.25 + 2.5 * state.heartRise + bob, ROT_CZ);
      if (heartOuter) heartOuter.rotation.set(0.28 + time * 0.32, time * 0.48, 0.18);
      if (heartInner) heartInner.rotation.set(-0.35 - time * 0.45, -time * 0.68, 0.25);
      heartCoreMat.data.vlParams = [0.25, 1.25 + 0.35 * state.heartRise, 0.2, 0.85];
    }
  });

  const syncHaze = (open: boolean): void => {
    const target = open ? [...baseHazePts, ...vaultHazeWorld] : baseHazePts;
    if (HAZE_SOURCES.pts.length !== target.length) HAZE_SOURCES.pts = target;
  };

  const api: RuneAlcove = {
    material: runeMat,
    heartWorldPos,
    audioAnchors: {
      lock: [origin.x, origin.y + 4.7, origin.z - 8.5],
      doors: [origin.x, origin.y + 3.0, origin.z - 9.2],
      frontBraziers: [origin.x, origin.y + 2.35, origin.z - 13.0],
      rearBraziers: [origin.x, origin.y + 2.35, origin.z - 17.4],
      wordWall: [origin.x, origin.y + 3.0, origin.z - 20.4],
    },
    setDoor(k) {
      state.door = Math.max(0, Math.min(1, k));
      const open = state.door > 0;
      d.panel.visible = !open;
      root.visible = open;
      syncHaze(open);
      for (const l of leaves) {
        l.mesh.visible = open;
        l.holder.position.x = l.s * 2.82 * state.door;
      }
    },
    setIris(k) {
      state.iris = Math.max(0, Math.min(1, k));
      const s = 1 - state.iris;
      d.disc.visible = s > 0.005;
      d.disc.scale.set(s, s, 1);
      d.disc.position.set(0, 4.7 * (1 - s), 0);
    },
    setOrreryHalo(lock, halo) {
      state.lock = Math.max(0, Math.min(1, lock));
      state.halo = Math.max(0, Math.min(1, halo));
    },
    setReveal(k, r) {
      setRuneReveal(runeMat, k, r);
    },
    setCap(cap) {
      setRuneCap(runeMat, cap);
    },
    setPulse(pulse) {
      setRunePulse(runeMat, pulse);
    },
    setWarm(k) {
      state.warm = Math.max(0, k);
    },
    setClue(on) {
      state.clue = on;
      clueMesh.visible = on;
      lineMesh.visible = on;
    },
    setVaultLights(litK, conduitK, frontFlameK, rearFlameK, shaftK, sceneKeyK) {
      state.litK = Math.max(0, litK);
      state.conduitK = Math.max(0, conduitK);
      state.frontFlameK = Math.max(0, frontFlameK);
      state.rearFlameK = Math.max(0, rearFlameK);
      if (oculusShaftIdx >= 0) setShaftWeight(oculusShaftIdx, shaftK);
      wellPoolMesh.visible = shaftK > 0.02;
      (wellPoolMat.data.dPool as Float32Array)[3] = 0.36 * Math.min(1.4, shaftK);
      wellPoolMat.update();
      vaultSceneLight.intensity = 42 * Math.max(0, sceneKeyK);
      conduitMesh.visible = conduitK > 0.01;
      vaultConduitMat.data.mgfInlay = [1.15 * conduitK, 0.9 * conduitK, 0, 0];
      vaultConduitMat.update();
      flameMeshes.forEach((fm, idx) => {
        fm.visible = (idx < 2 ? frontFlameK : rearFlameK) > 0.01;
      });
    },
    setHeart(riseK, time) {
      state.heartRise = Math.max(0, Math.min(1, riseK));
      const bob = state.heartRise > 0.1 ? Math.sin(time * 1.4) * 0.11 * state.heartRise : 0;
      heartCorePivot.position.set(0, 0.25 + 2.5 * state.heartRise + bob, ROT_CZ);
    },
    setRibbons(tau, feed) {
      ribbons.set(tau, feed);
    },
    setWash(r, shell, residual) {
      state.res = residual;
      setRuneWash(runeMat, washCentre, r, shell, residual);
    },
    commit() {
      runeMat.update();
      ambientMotes.setWeight(state.litK * 0.9);
    },
  };

  // Precompile ALL hidden vault materials & effects during dry frame 1 so revealing the Vault has 0 late compiles!
  registerBootPrecompileHook((active) => {
    if (active && getBootPrecompileTier() !== 1) {
      root.visible = true;
      for (const l of leaves) l.mesh.visible = true;
      ribbons.mesh.visible = true;
      ambientMotes.mesh.visible = true;
      conduitMesh.visible = true;
      for (const fm of flameMeshes) fm.visible = true;
    } else {
      api.setDoor(state.door);
      api.setClue(state.clue);
      ribbons.set(-1, -1);
      ambientMotes.setWeight(state.litK * 0.9);
    }
  });

  api.setDoor(0);
  api.setClue(false);
  api.setVaultLights(0, 0, 0, 0, 0, 0);
  if (RUNE_WALL.openAtBoot) {
    api.setDoor(1);
    api.setIris(1);
    api.setOrreryHalo(1, 1);
    api.setVaultLights(1, 1.0, 1.05, 1.05, 0.9, 1.0);
    api.setWarm(RUNE_GLOW.settled);
    api.setHeart(1, 0);
    api.setClue(true);
    api.setWash(0, 0, 1.4);
    for (const k of ['centre', 'left', 'right', 'clue', 'line'] as RuneTileKey[]) {
      api.setReveal(k, { fill: 1.2, hot: 0, level: RUNE_GLOW.settled });
    }
    api.commit();
  }
  return api;
}
