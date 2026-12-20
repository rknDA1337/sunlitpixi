import { type Container3D, Mesh3D } from '@pixi/3d';
import type { ToonMaterial } from '@pixi/3d/extras';
import { registerLookTicker } from '../../look/lookClock';
import { makeToon } from '../../look/materials';
import { bindVistaRelief, vistaReliefBits, type VistaLayer } from '../../look/pbr/vistaRelief';
import { VISTA_FOOT_HIGH, lin } from '../../look/palette';
import { pennantFlutterBit } from './landmarks/windmill';
import { buildBirds } from './vista/birds';
import { buildCastleMist } from './vista/castleMist';
import { CASTLE_PENNANT_FLAP, buildCastleGeometry, castleWindowBits } from './vista/castles';
import { buildCloudSea } from './vista/cloudSea';
import { buildRidgeGeometry } from './vista/ridges';
import { registerVistaHaze, vistaHazeBit } from './vista/vistaHazeBit';

export interface MeadowVista {
  update(time: number, dt: number): void;
}

/**
 * Distant vista (owner: look-dev): billowing sea of clouds around the island (vista/cloudSea.ts), a craggy snow-capped
 * mountain ridge ringing the meadow from NW through N to ESE, soaring birds.
 * `landmarkMaterials` collects the ridge material (MeadowWorld builds the vista before the landmarks).
 */
export function buildMeadowVista(root: Container3D, landmarkMaterials: ToonMaterial[]): MeadowVista {
  // --- Sea of Clouds (wave 2): billowing heaps, towering cumulus and a rolling carpet, one draw ---
  buildCloudSea(root);

  // Mountain range (wave 2): three layered ridgelines, one merged mesh each, no shadow, no outline (art bible:
  // vista = no outline). The frozen fog would erase them at 200-260 m: fog off, vistaHazeBit instead, with its
  // own values per layer (distance alone barely separates 210 m from 255 m): dark foothills rising out of the
  // cloud sea, the main range, and a high far range that is pale and blue with snow along every crest.
  // Crest radius + jitter <= ~258 keeps every crest inside the 360 m sky dome from any meadow position
  // (checked from the SE meadow corner).
  // (light-8, wave 8) slice + `sliceVista`: granite relief, slope snow (look/pbr/vistaRelief.ts); empty bits otherwise
  const ridge = (label: string, layer: VistaLayer, haze: [number, number, number, number], opts: Parameters<typeof buildRidgeGeometry>[0]): void => {
    const mat = makeToon('cliff', { vertexColors: true, outline: false, cloudShadows: false, fog: false, far: 0, extraBits: [...vistaReliefBits(), vistaHazeBit], label });
    bindVistaRelief(mat, layer);
    registerVistaHaze(mat, haze);
    mat.data.vistaFoot = lin(VISTA_FOOT_HIGH, 1);
    landmarkMaterials.push(mat);
    root.addChild(new Mesh3D({ geometry: buildRidgeGeometry(opts), material: mat, castShadow: false, receiveShadow: false, label }));
  };
  // high far range: tallest peaks, set between the main range's peaks; stronger haze (paler, bluer), snowy
  ridge('vista-ridge-far', 'far', [160, 0.5, 150, 4], {
    centerX: 0, centerZ: -10, fromDeg: 214, toDeg: 348, radius: 254, radiusJitter: 4, depth: 64, depthBack: 30, baseY: -6,
    peakMin: 30, peakMax: 52, heightScale: 1.15, snowLine: 56, seed: 23, segAngle: 335, segDepth: 22, moss: 0, coolRock: 0.7, crestSnow: 16,
    peaks: [
      { deg: 231, h: 64, w: 18, sharp: 1.1 },
      { deg: 246, h: 74, w: 24, sharp: 1.25 },
      { deg: 263, h: 86, w: 30, sharp: 1.2 },
      { deg: 283, h: 78, w: 24, sharp: 1.3 },
      { deg: 301, h: 82, w: 28, sharp: 1.15 },
      { deg: 320, h: 72, w: 24, sharp: 1.25 },
      { deg: 336, h: 60, w: 20, sharp: 1.15 },
    ],
  });
  // main range: a hero horn, broad massifs and shoulders, cols between them
  ridge('vista-ridge-near', 'near', [220, 0.34, 70, -4], {
    centerX: 0, centerZ: -10, fromDeg: 220, toDeg: 386, radius: 234, radiusJitter: 10, depth: 84, depthBack: 40, baseY: -16,
    peakMin: 12, peakMax: 28, heightScale: 1.22, snowLine: 40, seed: 7, segAngle: 400, segDepth: 30, moss: 0.6, crestSnow: 12,
    peaks: [
      { deg: 238, h: 54, w: 20, sharp: 1.05 },
      { deg: 253, h: 64, w: 22, sharp: 1.4 },
      { deg: 271, h: 52, w: 24, sharp: 1.05 },
      { deg: 287, h: 62, w: 20, sharp: 1.3 },
      { deg: 306, h: 46, w: 26, sharp: 1.0 },
      { deg: 326, h: 58, w: 22, sharp: 1.25 },
      { deg: 351, h: 44, w: 28, sharp: 1.0 },
      { deg: 372, h: 38, w: 18, sharp: 1.15 },
    ],
  });
  // foothills: low dark spurs out of the cloud sea, in front of the main range (no snow)
  ridge('vista-ridge-foot', 'foot', [220, 0.3, 30, -8], {
    centerX: 0, centerZ: -10, fromDeg: 226, toDeg: 302, radius: 211, radiusJitter: 6, depth: 26, depthBack: 14, baseY: -16,
    peakMin: 0, peakMax: 8, heightScale: 1.15, snowLine: 999, seed: 41, segAngle: 150, segDepth: 12, moss: 0.8,
    peaks: [
      { deg: 237, h: 22, w: 12, sharp: 1.1 },
      { deg: 254, h: 15, w: 14, sharp: 1.0 },
      { deg: 269, h: 26, w: 11, sharp: 1.2 },
      { deg: 286, h: 17, w: 15, sharp: 1.0 },
    ],
  });

  // Floating castles (wave 2): a castle island and a ruined islet in the cliff view's sky gap, one merged mesh,
  // hazed between the main range and the far range (no outline, no shadow).
  {
    const label = 'vista-castles';
    // wave 3 "living castle": pennants flap with architecture's pennantFlutterBit (imported, not edited), streaming
    // in full wind (gust 1: no droop) on the look clock, and a slow mist ring + a waterfall (castleMist.ts, +1 draw)
    // (vista-11) lamplit windows (slice, `vista11=0` off: an empty list), before the haze so it thins them too
    const mat = makeToon('cliff', { vertexColors: true, outline: false, cloudShadows: false, fog: false, far: 0, extraBits: [pennantFlutterBit, ...castleWindowBits, vistaHazeBit], label });
    registerVistaHaze(mat, [180, 0.38, 150, -30]);
    mat.data.vistaFoot = lin(VISTA_FOOT_HIGH, 1);
    mat.data.pnWind = [0, 1, CASTLE_PENNANT_FLAP, 0];
    landmarkMaterials.push(mat);
    root.addChild(new Mesh3D({ geometry: buildCastleGeometry(), material: mat, castShadow: false, receiveShadow: false, label }));
    registerLookTicker((time) => {
      (mat.data.pnWind as Float32Array)[0] = time;
      mat.update();
    });
    buildCastleMist(root);
  }

  // Birds (wave 2): gull silhouettes, one merged mesh, flown and flapped in the vertex stage (look clock).
  buildBirds(root);

  return {
    update() {
      // the birds and the cloud sea animate on the look clock
    },
  };
}
