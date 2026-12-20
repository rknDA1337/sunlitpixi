import { Container3D, Mesh3D } from '@pixi/3d';
import type { Geometry3D, Material3D, ShaderBit } from '@pixi/3d';
import { ToonMaterial } from '@pixi/3d/extras';
import { getModel, hasModel } from '../../../engine/ModelLibrary';
import { makeToon } from '../../../look/materials';
import { INK_EDGE_BITS, setupInkEdge } from '../../../look/inkEdge';
import { WIND } from '../wind';
import { WINDMILL } from './windmillSpec';
import { SLICE } from '../../../look/pbr/sliceFlag';
import { archMillModel } from '../../../look/pbr/archTex';
import { makeArchMillMaterials } from '../../../look/pbr/archMill';
import { fitGroundPlane } from './groundPlane';
import { archTry } from '../../../look/pbr/archProps';
import { makeArchFlutterCloth, restUvGeometry } from '../../../look/pbr/archCloth';
import { addLm12Mesh, lm12Model } from './landmarks12';
import { enableZPrepass } from '../../../engine/depthPrepass';

/**
 * inkEdgeBit width for the windmill's inner ink edges. windmill.py marks ONE owner side per line, and the bit draws
 * a pixel only when its centre is inside half this width, so 4 = a solid 2 px line on the owner side (2 = 1 px).
 * Use only 2 or 4: values in between add a partial pixel that the ink filter drops (look-dev's rule).
 */
const MILL_INK_EDGE_PX = 4;

export interface Windmill {
  root: Container3D;
  update(): void;
}

/**
 * Pennant flutter (owner: architecture). Runs before celToonBit, in model space. A pennant mesh is root-local
 * along +X (uv.x = 0 at the pole, 1 at the tip; uv.y = phase) and the loader turns it to point downwind.
 * A travelling wave across the cloth (local Z) grows toward the tip; a gust makes it faster and wider and lifts
 * the droop. pnWind = (WIND.time, gust 0..1, length, 0), so frozen captures reproduce.
 */
export const pennantFlutterBit: ShaderBit = {
  name: 'millPennantFlutter',
  bindings: { material: { pnWind: 'vec4<f32>' } },
  gpu: {
    vertex: {
      beforeTransform: /* wgsl */ `{
        let pnT = material.pnWind.x;
        let pnG = clamp(material.pnWind.y, 0.0, 1.0);
        let pnL = max(material.pnWind.z, 0.5);
        let pnU = clamp(uv.x, 0.0, 1.0);
        let pnPh = uv.y * 6.2831853;
        let pnSpd = 5.5 + 4.5 * pnG;
        let pnA = (0.09 + 0.1 * pnG) * pnU * pnL * 0.45;
        let pnArg = pnT * pnSpd - pnU * 7.5 + pnPh;
        let pnZ = pnA * (sin(pnArg) + 0.3 * sin(pnT * pnSpd * 1.7 - pnU * 12.0 + pnPh * 2.3));
        let pnY = sin(pnT * pnSpd * 0.5 - pnU * 4.0 + pnPh) * 0.05 * pnU - (1.0 - pnG) * 0.22 * pnU * pnU * pnL;
        let pnX = -abs(pnZ) * 0.25;
        position = vec4<f32>(position.x + pnX, position.y + pnY, position.z + pnZ, position.w);
      }`,
    },
  },
};

/** Gust strength (0..1) of the WIND front at a world point: same gaussian front as the grass. */
function gustAt(x: number, z: number, width = 9): number {
  const d = x * WIND.dirX + z * WIND.dirZ - WIND.gustCoord;
  return Math.exp(-(d * d) / (width * width));
}

/** erf (Abramowitz-Stegun 7.1.26, |error| < 1.5e-7). */
function erf(x: number): number {
  const s = Math.sign(x);
  const a = Math.abs(x);
  const t = 1 / (1 + 0.3275911 * a);
  const y = 1 - ((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-a * a);
  return s * y;
}

/**
 * Sail angle as a pure function of WIND.time (no per-frame integration, so a capture at time t is always the same):
 * a steady turn plus the integral of the gust boost. The gust front position is ((t * v + 10) mod 130) - 65
 * (wind.ts), so the boost integral is a sum of whole gaussian passes plus an erf for the current one.
 */
function sailAngle(time: number, proj: number, base: number, boost: number, width: number): number {
  const v = WIND.gustSpeed;
  const span = 130;
  const p = proj + 65; // where the front sits on the windmill, in the wrapped coordinate (0..130)
  const k = (width * Math.sqrt(Math.PI)) / 2;
  const e = (x: number) => k * (erf((x - p) / width) - erf(-p / width)); // integral of the gaussian over [0, x]
  const full = e(span);
  const F = (s: number) => Math.floor(s / span) * full + e(((s % span) + span) % span);
  const gustIntegral = (F(time * v + 10) - F(10)) / v;
  return base * time + boost * gustIntegral;
}

/**
 * Hero windmill-on-ruins (Blender GLB `landmarks/windmill`, tools/blender/landmarks/windmill.py): stone ruins and
 * tower, timber gallery and frame, tiled cap with moss, lattice sails that turn with WIND, two pennants that stream
 * downwind and flutter harder in a gust. 7 opaque draws + outlines. Returns null when the model is missing.
 */
export function buildWindmill(
  parent: Container3D,
  site: { x: number; y: number; z: number },
  collect: ToonMaterial[],
): Windmill | null {
  // wave 8 (arch-8): with ?slice=1 the mill takes the UV export (src/assets/pbr/models/arch_windmill.glb, same meshes
  // + TEXCOORD_0) and the stylized PBR materials (src/look/pbr/archMill.ts); flag off = the shipped GLB and toon look
  const sliceModel = SLICE.on ? archMillModel() : null;
  if (!sliceModel && !hasModel(WINDMILL.model)) return null;
  const model = sliceModel ?? getModel(WINDMILL.model);
  const geo = (name: string): Geometry3D | null => {
    const g = model.geometry[name];
    if (!g) console.warn(`[windmill] mesh "${name}" missing in ${WINDMILL.model}`);
    return g ?? null;
  };
  const M = WINDMILL.meshes;
  const stoneGeo = geo(M.stone);
  if (!stoneGeo) return null;

  const root = new Container3D({
    label: 'windmill',
    position: { ...site },
    rotation: { x: 0, y: WINDMILL.yaw, z: 0 },
    parent,
  });

  // Inner pen lines in the ink picture (wave 4, look-dev's inkEdgeBit): windmill.py marks the structural edges in
  // COLOR_0 alpha, ONE owner side per line, so the width here is the whole line (~2 px). Colour picture unchanged.
  const inkEdges = { postBits: INK_EDGE_BITS };
  type MillMat = Material3D | ToonMaterial;
  let stoneMat: MillMat, timberMat: MillMat, roofMat: MillMat, frameMat: MillMat, clothMat: MillMat;
  if (sliceModel) {
    // pipe-12 (`?landmarks12=1`): the HD stone is its own tone reference (the dense AO bake is darker)
    const toneGeo = lm12Model('windmill')?.geometry[M.stone] ?? stoneGeo;
    ({ stone: stoneMat, timber: timberMat, roof: roofMat, frame: frameMat, cloth: clothMat } = makeArchMillMaterials(toneGeo, fitGroundPlane(site.x, site.z, 6)));
  } else {
    const st = makeToon('stone', { vertexColors: true, collect, label: 'mill-stone', ...inkEdges });
    const ti = makeToon('wood', { vertexColors: true, collect, label: 'mill-timber', ...inkEdges });
    const ro = makeToon('roof', { vertexColors: true, collect, label: 'mill-roof', ...inkEdges });
    for (const m of [st, ti, ro]) setupInkEdge(m, { widthPx: MILL_INK_EDGE_PX });
    stoneMat = st;
    timberMat = ti;
    roofMat = ro;
    frameMat = makeToon('wood', { vertexColors: true, outline: false, collect, label: 'mill-sail-frame' }); // thin lattice: the outline hull doubles it
    clothMat = makeToon('cloth', { vertexColors: true, outline: false, collect, label: 'mill-sail-cloth' });
  }
  // wave 8 r5 (arch-8): ?slice=1 -> the sails' PBR linen with the same flutter (archCloth.ts); the weave reads rest-pose
  // metres from aColor1 (the pennants' uv drives the flutter)
  const slicePen = sliceModel
    ? archTry('mill pennants', () => ({
        mat: makeArchFlutterCloth('mill-pennants', pennantFlutterBit, true),
        geo: new Map(WINDMILL.pennants.map((p) => [p.mesh, model.geometry[p.mesh] ? restUvGeometry(model.geometry[p.mesh], 'strip') : null] as const)),
      }))
    : null;
  const pennantMat =
    slicePen?.mat ??
    makeToon('cloth', {
      vertexColors: true,
      outline: false,
      extraBits: [pennantFlutterBit],
      collect,
      label: 'mill-pennants',
    });

  const add = (g: Geometry3D | null, material: MillMat, label: string, into: Container3D, shadow = true) => {
    if (g) new Mesh3D({ geometry: g, material, castShadow: shadow, label, parent: into });
  };
  // pipe-12 (WP-1B.1, `?landmarks12=1`, slice only): dense stone, timber and roof from windmill_hd (same mesh names as
  // arch_windmill.glb); the shipped meshes cast the shadows
  const hdMill = sliceModel ? lm12Model('windmill') : null;
  const addHd = (name: string, material: MillMat, label: string) => {
    const g = name === M.stone ? stoneGeo : geo(name);
    if (g) addLm12Mesh({ hd: hdMill?.geometry[name] ?? null, shadowGeo: g, material, label, parent: root });
  };
  addHd(M.stone, stoneMat, 'mill-stone');
  addHd(M.timber, timberMat, 'mill-timber');
  addHd(M.roof, roofMat, 'mill-roof');
  enableZPrepass(stoneMat);
  enableZPrepass(timberMat);
  enableZPrepass(roofMat);

  // Sails: tilt node (windshaft up-tilt) -> spin node (turns about its local +Z)
  const tilt = new Container3D({
    label: 'windmill-hub',
    position: { ...WINDMILL.hub },
    rotation: { x: -WINDMILL.shaftTilt, y: 0, z: 0 },
    parent: root,
  });
  const spin = new Container3D({ label: 'windmill-sails', parent: tilt });
  add(geo(M.sailFrame), frameMat, 'mill-sail-frame', spin);
  add(geo(M.sailCloth), clothMat, 'mill-sail-cloth', spin);

  // Pennants point downwind: world yaw of +X = atan2(-dirZ, dirX); the model is already turned by WINDMILL.yaw
  const downwind = Math.atan2(-WIND.dirZ, WIND.dirX) - WINDMILL.yaw;
  for (const p of WINDMILL.pennants) {
    const g = slicePen ? (slicePen.geo.get(p.mesh) ?? null) : geo(p.mesh);
    if (!g) continue;
    new Mesh3D({
      geometry: g,
      material: pennantMat,
      castShadow: false,
      label: p.mesh,
      position: { ...p.root },
      rotation: { x: 0, y: downwind, z: 0 },
      parent: root,
    });
  }

  const proj = site.x * WIND.dirX + site.z * WIND.dirZ;
  const pnWind = new Float32Array(4);
  return {
    root,
    update() {
      const t = WIND.time;
      spin.rotation.z = sailAngle(t, proj, 0.42, 0.85, 9);
      pnWind[0] = t;
      pnWind[1] = gustAt(site.x, site.z);
      pnWind[2] = 2.0;
      pennantMat.data.pnWind = pnWind;
      pennantMat.update();
    },
  };
}
