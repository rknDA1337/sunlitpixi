import { Container3D, FlatMaterial, Material3D, Mesh3D, RenderPassBit, passBitRegistry } from '@pixi/3d';
import { MeshBuilder, hexToLinear } from '../../../geometry/kit/index.ts';
import { inkMaskBit, registerInkMaskMaterial } from '../../../look/inkMask';
import { SLICE } from '../../../look/pbr/sliceFlag';
import { CLOUD_SEA, cloudSeaDebugLayout } from '../vista/cloudSea';
import { WIND } from '../wind';
import { FALL_LEN, FALL_V0, type FallResult } from './fall';
import { DROPLETS, RAINBOW, type MistHandles } from './mist';
import { MIST10, mistCauldron10Bit, mistPlumes10Bit } from './mist10Bit';
import { buildMistSim10 } from './mistSim10';
import { registerRefractiveMesh } from './refractiveRegistry';
import { WATER10_MIST_SIM } from './water10Flag';
import { bindWaterTex } from './waterTextures';

/**
 * water-10 step 4 (Neon r5 section 3): the fall foot, slice only, with the water-10 fall (`fall10.ts`). `?water10Mist=0`
 * keeps the wave-9 foot (`mist.ts`: pool, foam heap, spray) under the water-10 fall. Two draws replace mist.ts's three:
 * - the cauldron: a soft boiling basin draped over the cloud sea, depth-feathered (no hard line on the billows);
 * - the plumes: 100 mist quads in four populations (cauldron rollers, lee-cliff updraft plumes that climb the face
 *   beside the fall, veils that peel off the bowed sheet, the boiling impact crown) plus a mistbow, all carried by the
 *   meadow's gust front.
 * Deterministic: every position is a closed-form function of the look clock (mist10Bit.ts).
 * The harness switch `__rainbow.on` of mist.ts gates the mistbow (its strength scales 0.34 by strength / 0.65).
 * Since Neon r6 pop D is the boiling impact crown; the fine sunlit motes (and `__droplets.on`) move to step 4b.
 */

/** Height of the cloud sea's surface at (x, z): the highest billow ellipsoid, or the floor (= mist.ts makeSeaTop). */
function makeSeaTop(): (x: number, z: number) => number {
  const { billows } = cloudSeaDebugLayout();
  const floor: number = CLOUD_SEA.floorY;
  return (x, z) => {
    let y: number = floor;
    for (const b of billows) {
      const dx = x - b.x;
      const dz = z - b.z;
      const d2 = (dx * dx + dz * dz) / (b.r * b.r);
      if (d2 >= 1) continue;
      const top = b.y + b.r * b.sy * Math.sqrt(1 - d2);
      if (top > y) y = top;
    }
    return y;
  };
}

const lin4 = (hex: number, w: number): Float32Array => {
  const c = hexToLinear(hex);
  return new Float32Array([c[0], c[1], c[2], w]);
};

/** Neon r5 table 3.4, plume lit / shade / silver / under from r6 fix 2 (autumn shade / under r7) (summer / autumn). */
const COLOURS = {
  summer: { core: 0xf4fafc, aqua: 0x58c0d2, rim: 0xc8dcf0, lit: 0xfffbf2, shade: 0x8aa6d8, silver: 0xfff0d4, silverAmt: 0.34, under: 0x5cc6d8, underAmt: 0.18 },
  autumn: { core: 0xfcead6, aqua: 0x68a8ae, rim: 0xd4c4d4, lit: 0xfde8d2, shade: 0xb69ec8, silver: 0xffd6a4, silverAmt: 0.36, under: 0x8eb8c0, underAmt: 0.12 },
} as const;

export function buildMist10(parent: Container3D, fall: FallResult): MistHandles {
  const root = new Container3D({ label: 'meadow-stream-mist10', parent });
  const seaTop = makeSeaTop();
  const [dx, dz] = fall.dir;
  const wx = WIND.dirX;
  const wz = WIND.dirZ;
  const summer = SLICE.season === 'summer';
  const C = summer ? COLOURS.summer : COLOURS.autumn;

  // where the (un-bowed) sheet centre meets the sea surface (= mist.ts); the shaders add the live bow
  let dHit = FALL_LEN;
  for (let d = 0; d <= FALL_LEN; d += 0.1) {
    const p = fall.at(d);
    if (p.y <= seaTop(p.x, p.z) + 0.1) {
      dHit = d;
      break;
    }
  }
  const hit = fall.at(dHit);
  const lip = fall.at(0);
  const alongW = lip.x * wx + lip.z * wz;
  // the sea top along the wind from the hit: y(s) = y0 - a s - b s^2 through the samples at 3 and 6 m, floor below
  const y0 = seaTop(hit.x, hit.z);
  const y3 = seaTop(hit.x + wx * 3, hit.z + wz * 3);
  const y6 = seaTop(hit.x + wx * 6, hit.z + wz * 6);
  const seaB = Math.max(0, ((y0 - y6) - 2 * (y0 - y3)) / 18);
  const seaA = Math.max(0, (y0 - y3) / 3 - 3 * seaB);

  // ---- draw 1: the cauldron, an ellipse along the wind (4.0 m) and across (3.4 m), 8 rings x 36 segments
  const cx = hit.x + dx * 0.15;
  const cz = hit.z + dz * 0.15;
  const sxw = -wz;
  const szw = wx;
  const RIDE: [number, number][] = [
    [0.5, 0],
    [-0.5, 0],
    [0, 0.5],
    [0, -0.5],
  ];
  const cb = new MeshBuilder();
  const E = [0, 0.14, 0.28, 0.42, 0.56, 0.7, 0.85, 1];
  const SEG = 36;
  const rows: number[] = [];
  for (const e of E) {
    rows.push(cb.vertexCount);
    // SEG + 1 columns: the last repeats the first at 2 pi, so the angle in uv.x never wraps inside a triangle
    for (let i = 0; i <= SEG; i++) {
      const a = (i / SEG) * Math.PI * 2;
      const la = Math.cos(a) * 4.0 * e;
      const ls = Math.sin(a) * 3.4 * e;
      const x = cx + wx * la + sxw * ls;
      const z = cz + wz * la + szw * ls;
      // 0.45 m over the highest sea point within 0.5 m (a pad that dips into a billow crease draws a comb of lines)
      let top = seaTop(x, z);
      for (const [ox, oz] of RIDE) top = Math.max(top, seaTop(x + ox, z + oz));
      // + a 0.25 m boil dome at the centre (Neon r6 fix 3)
      cb.addVertex(x, top + 0.45 + 0.25 * (1 - e) * (1 - e), z, 0, 1, 0, a, e);
    }
  }
  for (let k = 0; k < E.length - 1; k++) {
    for (let i = 0; i < SEG; i++) {
      const a = rows[k] + i;
      const b = rows[k] + i + 1;
      const c = rows[k + 1] + i + 1;
      const d = rows[k + 1] + i;
      cb.quad(a, b, c, d);
    }
  }
  passBitRegistry.getOrAllocate('blendedRefraction', RenderPassBit.BLENDED_REFRACTION);
  const cauldron = new Material3D({
    baseColor: 0xffffff,
    metallic: 0,
    roughness: 0.6,
    alphaMode: 'blend',
    doubleSided: true,
    extraBits: [mistCauldron10Bit, inkMaskBit],
    label: 'meadow-stream-cauldron10',
  });
  cauldron.disablePass('transparent');
  cauldron.enablePass('blendedRefraction');
  cauldron.state.depthMask = false;
  cauldron.data.mcTime = new Float32Array([0, alongW, summer ? 1 : 0, 0]);
  cauldron.data.mcWind = new Float32Array([wx, wz, cx, cz]);
  cauldron.data.mcCore = lin4(C.core, 1.2);
  cauldron.data.mcAqua = lin4(C.aqua, 0);
  cauldron.data.mcRim = lin4(C.rim, 0);
  bindWaterTex(cauldron, 'mcWavesA', 'water10WavesA');
  bindWaterTex(cauldron, 'mcWavesB', 'water10WavesB');
  registerInkMaskMaterial(cauldron as never);
  const cauldronMesh = new Mesh3D({ geometry: cb.toGeometry(), material: cauldron, castShadow: false, receiveShadow: false, label: 'meadow-stream-cauldron10', parent: root });
  registerRefractiveMesh(cauldronMesh);

  // ---- draw 2: the plumes. Rest positions = the corners of a generous box (bounds only: the vertex stage places them)
  const BOX = { x: [60, 92], y: [-14, 6], z: [16, 44] };
  const pb = new MeshBuilder();
  let corner = 0;
  const boxCorner = (): [number, number, number] => {
    const c = corner++ % 8;
    return [BOX.x[c & 1], BOX.y[(c >> 1) & 1], BOX.z[(c >> 2) & 1]];
  };
  for (let k = 0; k < MIST10.quads; k++) {
    pb.beginPart();
    const v0 = pb.vertexCount;
    for (const [qx, qy] of [[0, 0], [1, 0], [1, 1], [0, 1]] as const) pb.vertex(boxCorner(), [0, 0, 1], [k + qx * 0.5, qy]);
    pb.triangle(v0, v0 + 1, v0 + 2);
    pb.triangle(v0, v0 + 2, v0 + 3);
    pb.endPart();
  }
  // the mistbow: a semicircle in the (z, y) plane about its centre (the vertex stage turns it to the camera)
  const bowX = hit.x + dx * 2.4;
  const bowY = y0 + 0.2;
  const bowZ = hit.z + dz * 2.4;
  {
    const { radius, width, segments, u } = MIST10.bow;
    for (let k = 0; k < segments; k++) {
      pb.beginPart();
      const v0 = pb.vertexCount;
      for (const [kk, vv] of [[k, 0], [k + 1, 0], [k + 1, 1], [k, 1]] as const) {
        const th = (kk / segments) * Math.PI;
        const r = radius + (vv - 0.5) * width;
        pb.vertex([bowX, bowY + Math.sin(th) * r, bowZ + Math.cos(th) * r], [0, 0, 1], [u + kk / segments, vv]);
      }
      pb.triangle(v0, v0 + 1, v0 + 2);
      pb.triangle(v0, v0 + 2, v0 + 3);
      pb.endPart();
    }
  }
  const plumes = new FlatMaterial({ alphaMode: 'blend', doubleSided: true, extraBits: [mistPlumes10Bit, inkMaskBit], label: 'meadow-stream-plumes10' });
  plumes.state.depthMask = false;
  plumes.data.msTime = new Float32Array([0, 0, 1, summer ? 1 : 0]);
  plumes.data.msHit = new Float32Array([hit.x, hit.y, hit.z, 0]);
  plumes.data.msDir = new Float32Array([dx, dz, wx, wz]);
  plumes.data.msFall = new Float32Array([lip.x, lip.y, lip.z, fall.halfWidth]);
  // `?mist10Dbg=1`: the populations in flat colours (debug only)
  const dbg = typeof location !== 'undefined' && new URLSearchParams(location.search).get('mist10Dbg') === '1';
  plumes.data.msParam = new Float32Array([alongW, FALL_V0, dHit, dbg ? 1 : 0]);
  plumes.data.msSea = new Float32Array([y0, seaA, seaB, CLOUD_SEA.floorY]);
  plumes.data.msBow = new Float32Array([bowX, bowY, bowZ, 0]);
  plumes.data.msLit = lin4(C.lit, 0);
  plumes.data.msShade = lin4(C.shade, 0);
  plumes.data.msRim = lin4(C.silver, C.silverAmt);
  plumes.data.msUnder = lin4(C.under, C.underAmt);
  registerInkMaskMaterial(plumes as never);
  new Mesh3D({ geometry: pb.toGeometry(), material: plumes, castShadow: false, receiveShadow: false, label: 'meadow-stream-plumes10', parent: root });

  // ---- draw 3 (step 4b, `?water10MistSim=1`): the compute fine mist, 6,144 GPU-simulated particles
  const sim = WATER10_MIST_SIM
    ? buildMistSim10(root, {
        hit,
        dHit,
        dir: [dx, dz],
        wind: [wx, wz],
        lip,
        halfWidth: fall.halfWidth,
        sea: [y0, seaA, seaB, CLOUD_SEA.floorY],
        alongW,
        fallV0: FALL_V0,
        summer,
        lit: lin4(C.lit, 0),
        shade: lin4(C.shade, 0),
        rim: lin4(C.silver, C.silverAmt),
        under: lin4(C.under, C.underAmt),
      })
    : null;

  // dev handle: the foot facts for probes
  (globalThis as { __sunlitMist10?: unknown }).__sunlitMist10 = { root, hit, dHit, alongW, sea: [y0, seaA, seaB], bow: [bowX, bowY, bowZ] };

  return {
    root,
    update(time: number) {
      (cauldron.data.mcTime as Float32Array)[0] = time;
      cauldron.update();
      const t = plumes.data.msTime as Float32Array;
      t[0] = time;
      t[1] = RAINBOW.on ? (MIST10.bow.strength * RAINBOW.strength) / 0.65 : 0;
      t[2] = DROPLETS.on ? 1 : 0; // unused since r6 (the motes move to step 4b's compute layer)
      plumes.update();
      sim?.update(time, DROPLETS.on);
    },
  };
}
