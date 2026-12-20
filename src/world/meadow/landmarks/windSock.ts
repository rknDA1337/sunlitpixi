import { Container3D, Mesh3D } from '@pixi/3d';
import type { ToonMaterial } from '@pixi/3d/extras';
import { MeshBuilder, lathe } from '../../../geometry/kit/index.ts';
import { makeToon } from '../../../look/materials';
import { PALETTE } from '../../../look/palette';
import { sampleMeadowHeight } from '../../Heightfield';
import { WIND } from '../wind';
import { CLIFF_LIP_CAPS } from '../foliage/cliffLipData';
import { pennantFlutterBit } from './windmill';
import { SLICE } from '../../../look/pbr/sliceFlag';
import { archHas } from '../../../look/pbr/archTex';
import { archTry, makeArchPoleWood } from '../../../look/pbr/archProps';
import { makeArchFlutterCloth, restUvGeometry } from '../../../look/pbr/archCloth';

/**
 * Cliff wind sock (owner: architecture, wave 3 M2, Neon Missing 5). Spot told to nature (owner of the cliff lip):
 * planted on a lip cap near the frame centre of F2, so the sock reads against the cloud sea (a first spot on the
 * grass inland sat at the right edge of F2, behind the tree). The base height comes from nature's cap data. The sock streams +x, straight in off the edge (the
 * cliff updraft turns the breeze; the shared WIND direction would point it at the F2 camera, end-on).
 * Footprint r 0.1 (the collar; the sock streams +x at 1.9 m). Draws: the pole (one lathe mesh: wood shaft, iron collar, swivel arm and ball cap, vertex colours)
 * and the sock (cloth, red/white bands, no outline: the inverted hull does not follow the flutter). 2 opaque + 2 shadow. The sock flutters with `pennantFlutterBit` on WIND.time and the local gust.
 */
export const WIND_SOCK = { x: -25.2, z: -10.2, pole: 2.0, length: 0.92, mouth: 0.15, tail: 0.06, yaw: 0 } as const;

const RED = 0xd8433a;
const WHITE = 0xf3ece0;
const WOOD = 0xb09577; // weathered timber: grey-brown, light enough to read as wood in the F2 shadow band
const WOOD_DARK = 0x80684f; // the grain streaks and the base collar

/** Tapered tube along +X (u = x / length, v = around), five crisp bands (each band has its own vertices). */
function buildSockGeometry(): MeshBuilder {
  const b = new MeshBuilder();
  const S = WIND_SOCK;
  const seg = 14;
  const bands = 5;
  const sub = 3;
  for (let band = 0; band < bands; band++) {
    const color = band % 2 === 0 ? RED : WHITE;
    const rings: number[][] = [];
    for (let j = 0; j <= sub; j++) {
      const u = (band + j / sub) / bands;
      const x = u * S.length;
      const r = S.mouth + (S.tail - S.mouth) * u;
      const ring: number[] = [];
      for (let k = 0; k <= seg; k++) {
        const th = (k / seg) * Math.PI * 2;
        const c = Math.cos(th);
        const s = Math.sin(th);
        ring.push(b.vertex([x, r * c, r * s], [0, c, s], [u, k / seg], color));
      }
      rings.push(ring);
    }
    for (let j = 0; j < sub; j++) {
      for (let k = 0; k < seg; k++) {
        b.quad(rings[j][k], rings[j][k + 1], rings[j + 1][k + 1], rings[j + 1][k]);
      }
    }
  }
  return b;
}

/**
 * Pole as one vertex-coloured mesh (one draw, one shadow draw). Wave 4 M2: 2.0 m (was 2.9: the head crossed the F2
 * mountain skyline), a weathered, sun-silvered timber shaft with dark grain streaks and a slight taper, a squat darker
 * timber collar at the foot (bevelled top), two iron bands, the iron swivel collar, arm and ball cap at the head.
 */
function buildPoleGeometry(top: number): MeshBuilder {
  const P = WIND_SOCK.pole;
  const pole = lathe(
    [
      [0, 0], [0.066, 0], [0.054, top - 0.04], [0.064, top - 0.04], [0.064, top + 0.04], [0.048, top + 0.04],
      [0.046, P - 0.015], [0.058, P], [0.064, P + 0.03], [0.052, P + 0.065], [0, P + 0.085],
    ],
    { segments: 10, creaseAngle: 50 },
  );
  pole.colorBy((v) => {
    if (v.y >= top - 0.045) return PALETTE.iron;
    const a = Math.atan2(v.z, v.x);
    const streak = Math.sin(a * 5 + v.y * 0.7) * 0.5 + Math.sin(a * 11 - v.y * 1.9) * 0.3;
    return streak > 0.35 ? WOOD_DARK : WOOD;
  });
  const collar = lathe([[0, 0], [0.1, 0], [0.1, 0.2], [0.078, 0.24], [0, 0.24]], { segments: 10, creaseAngle: 40 });
  collar.setColor(WOOD_DARK);
  pole.append(collar);
  for (const y of [0.62, 1.22]) {
    const r = 0.066 - (0.012 * y) / (top - 0.04); // the shaft radius here
    const band = lathe([[r - 0.01, y - 0.024], [r + 0.007, y - 0.024], [r + 0.007, y + 0.024], [r - 0.01, y + 0.024]], { segments: 10, creaseAngle: 40 });
    band.setColor(PALETTE.iron);
    pole.append(band);
  }
  const arm = lathe([[0, 0], [0.016, 0], [0.016, 0.2], [0, 0.2]], { segments: 6 });
  arm.setColor(PALETTE.iron);
  pole.append(arm, { position: [0, top, 0], rotation: [0, 0, -Math.PI / 2] });
  return pole;
}

/** Top of the lip cap under (x, z) (nature's generated cliffLipData), else the meadow height. */
function baseHeight(x: number, z: number): number {
  for (const [y, poly] of CLIFF_LIP_CAPS) {
    let inside = false;
    for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
      const [xi, zi] = poly[i];
      const [xj, zj] = poly[j];
      if (zi > z !== zj > z && x < ((xj - xi) * (z - zi)) / (zj - zi) + xi) inside = !inside;
    }
    if (inside) return y;
  }
  return sampleMeadowHeight(x, z);
}

function gustAt(x: number, z: number, width = 9): number {
  const d = x * WIND.dirX + z * WIND.dirZ - WIND.gustCoord;
  return Math.exp(-(d * d) / (width * width));
}

export interface WindSock {
  root: Container3D;
  update(): void;
}

export function buildWindSock(parent: Container3D, collect: ToonMaterial[]): WindSock {
  const S = WIND_SOCK;
  const root = new Container3D({
    label: 'wind-sock',
    position: { x: S.x, y: baseHeight(S.x, S.z) - 0.05, z: S.z },
    rotation: { x: 0, y: S.yaw, z: 0 },
    parent,
  });
  const top = S.pole - 0.12;
  const poleGeo = buildPoleGeometry(top).toGeometry();
  // wave 8 (arch-8): ?slice=1 -> a PBR rough_wood pole (src/look/pbr/archProps.ts)
  const poleMat =
    (SLICE.on && archHas('woodA') ? archTry('wind sock', () => makeArchPoleWood(poleGeo)) : null) ??
    makeToon('wood', { vertexColors: true, collect, label: 'wind-sock-pole' });
  new Mesh3D({ geometry: poleGeo, material: poleMat, castShadow: true, label: 'wind-sock-pole', parent: root });

  // wave 8 r5 (arch-8): ?slice=1 -> the mill sails' PBR linen with the same flutter, red / white bands kept (archCloth.ts)
  const sockGeo = buildSockGeometry().toGeometry();
  const sliceSock =
    SLICE.on && archHas('woodA')
      ? archTry('wind sock cloth', () => ({ mat: makeArchFlutterCloth('wind-sock', pennantFlutterBit, true), geo: restUvGeometry(sockGeo, 'tube') }))
      : null;
  const sockMat =
    sliceSock?.mat ??
    makeToon('cloth', {
      vertexColors: true,
      extraBits: [pennantFlutterBit],
      doubleSided: true,
      outline: false,
      collect,
      label: 'wind-sock',
    });
  sockMat.data.pnWind = [0, 0.5, S.length, 0];
  new Mesh3D({
    geometry: sliceSock?.geo ?? sockGeo,
    material: sockMat,
    position: { x: 0.2, y: top, z: 0 },
    castShadow: true,
    label: 'wind-sock-cloth',
    parent: root,
  });

  return {
    root,
    update() {
      const w = sockMat.data.pnWind as Float32Array;
      w[0] = WIND.time;
      w[1] = 0.45 + 0.55 * gustAt(S.x, S.z); // a cliff is never still: the sock stays mostly full
      sockMat.update();
    },
  };
}
