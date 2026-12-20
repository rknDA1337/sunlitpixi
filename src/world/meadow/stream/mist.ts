import { Container3D, FlatMaterial, Mesh3D } from '@pixi/3d';
import type { ToonMaterial } from '@pixi/3d/extras';
import { MeshBuilder, hexToLinear } from '../../../geometry/kit/index.ts';
import { inkMaskBit, registerInkMaskMaterial } from '../../../look/inkMask';
import { makeToon } from '../../../look/materials';
import { PALETTE } from '../../../look/palette';
import { SLICE } from '../../../look/pbr/sliceFlag';
import { CLOUD_SEA, cloudSeaDebugLayout } from '../vista/cloudSea';
import { FALL_LEN, FALL_V0, type FallResult } from './fall';
import { buildFoam } from './foam';
import { SPRAY_ARC, SPRAY_DROP, SPRAY_PUFFS, streamPoolBit, streamSprayBit } from './streamBits';

/**
 * The impact where the fall lands in the cloud sea (owner: stream, wave 5). White spray on a white sea does not read, so
 * the impact is built from hue and shape, not from puffs:
 * - a turquoise churn pool draped over the sea surface (ragged edge, thin broken white rim, ripple rings that travel outward),
 * - a heap of round foam bubbles at the impact line (foam.ts),
 * - soft camera-facing spray puffs (one transparent draw).
 * The sea surface comes from the cloud sea's own layout (read-only), so the pool and the heap follow its humps.
 */
export interface MistHandles {
  root: Container3D;
  update(time: number): void;
}

/** Height of the cloud sea's surface at (x, z): the highest billow ellipsoid, or the floor. */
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

function quadFacing(b: MeshBuilder, a: number, bb: number, c: number, d: number, nx: number, ny: number, nz: number): void {
  const pa = b.getPosition(a);
  const pb = b.getPosition(bb);
  const pc = b.getPosition(c);
  const e1 = [pb[0] - pa[0], pb[1] - pa[1], pb[2] - pa[2]];
  const e2 = [pc[0] - pa[0], pc[1] - pa[1], pc[2] - pa[2]];
  const cx = e1[1] * e2[2] - e1[2] * e2[1];
  const cy = e1[2] * e2[0] - e1[0] * e2[2];
  const cz = e1[0] * e2[1] - e1[1] * e2[0];
  if (cx * nx + cy * ny + cz * nz >= 0) b.quad(a, bb, c, d);
  else b.quad(a, d, c, bb);
}

function setUniforms(m: ToonMaterial): void {
  const sky = hexToLinear(0xd6f4f2);
  const paper = hexToLinear(PALETTE.paperMeadow);
  m.data.stTime = new Float32Array([0, 0, 0, 0]);
  m.data.stSky = new Float32Array([sky[0], sky[1], sky[2], 0]);
  m.data.stInk = new Float32Array([paper[0], paper[1], paper[2], 0.85]);
  registerInkMaskMaterial(m);
}

/**
 * Rainbow trial switch (lead, 2026-12-04): a thin pastel arch in the spray mesh (streamSprayBit, see its header). `on`
 * false = no arch (the arch triangles stay in the mesh but draw nothing). `strength` 0..1 is the peak alpha. The arch
 * fades with the camera's angle to the anti-solar point, so it only shows when the camera looks away from the sun.
 * The harness reads and writes `globalThis.__rainbow`.
 */
export const RAINBOW = { on: true, strength: 0.65 };
(globalThis as { __rainbow?: typeof RAINBOW }).__rainbow = RAINBOW;

/**
 * Droplets switch (idea 3): small beads shed from the sheet's edges and flung up from the foam heap, in the spray mesh (see
 * streamSprayBit). `on` false = all beads scale to 0 (the triangles stay, nothing draws). The harness reads and writes
 * `globalThis.__droplets`.
 */
export const DROPLETS = { on: true };
(globalThis as { __droplets?: typeof DROPLETS }).__droplets = DROPLETS;

export function buildMist(parent: Container3D, fall: FallResult): MistHandles {
  const root = new Container3D({ label: 'meadow-stream-mist', parent });
  const seaTop = makeSeaTop();
  const [dx, dz] = fall.dir;
  const sx = -dz;
  const sz = dx;

  // where the sheet meets the sea surface
  let dHit = FALL_LEN;
  for (let d = 0; d <= FALL_LEN; d += 0.1) {
    const p = fall.at(d);
    if (p.y <= seaTop(p.x, p.z) + 0.1) {
      dHit = d;
      break;
    }
  }
  const hit = fall.at(dHit);
  // the churn centre sits a little out from the sheet
  const cxz = { x: hit.x + dx * 0.7, z: hit.z + dz * 0.7 };
  // along (toward the camera side) and across radii, m
  // the mesh is 20 % larger than the pad (PAD): the frayed rim can then reach past the nominal edge on every side without
  // meeting the mesh's own smooth outer ring (the shader works in nominal units, e * PAD)
  const PAD = 1.2;
  const RA = 4.2 * PAD;
  const RS = 3.6 * PAD;

  // ---- the pool
  // the pad stays near level: where the sea drops away at a billow edge it hangs at most 0.35 m below the centre (a steep
  // skirt there stretched into thin streaks)
  const poolFloor = seaTop(cxz.x, cxz.z) - 0.35;
  // ... and climbs at most 0.5 m above it: a taller billow then hides the pad's edge instead of lifting it into a wall
  const poolCeil = seaTop(cxz.x, cxz.z) + 0.5;
  const RIDE: [number, number][] = [
    [0.5, 0],
    [-0.5, 0],
    [0, 0.5],
    [0, -0.5],
    [0.35, 0.35],
    [-0.35, 0.35],
    [0.35, -0.35],
    [-0.35, -0.35],
  ];
  const pb = new MeshBuilder();
  const E = [0, 0.18, 0.37, 0.56, 0.72, 0.84, 0.93, 1];
  const SEG = 36;
  const rowStart: number[] = [];
  for (const e of E) {
    rowStart.push(pb.vertexCount);
    // SEG + 1 columns: the last one repeats the first at a = 2 pi, so the angle in uv.x never wraps inside a triangle
    for (let i = 0; i <= SEG; i++) {
      const a = (i / SEG) * Math.PI * 2;
      const lx = Math.cos(a) * RA * e;
      const lz = Math.sin(a) * RS * e;
      const x = cxz.x + dx * lx + sx * lz;
      const z = cxz.z + dz * lx + sz * lz;
      // the pad rides on the highest sea point within 0.5 m: where a billow crease runs under a triangle the pad then stays
      // above it (a pad that dips under the sea showed as a comb of thin lines at the rim)
      let top = seaTop(x, z);
      for (const [ox, oz] of RIDE) top = Math.max(top, seaTop(x + ox, z + oz));
      const padTop = Math.min(Math.max(top, poolFloor), poolCeil);
      // colour.r = the pad's clearance above the sea surface at this vertex, minus its normal 0.4 m lift (0 on open sea,
      // below 0 where a billow rises toward the pad): the pool shader feathers and foams the pad where it meets a billow
      pb.addVertex(x, padTop + 0.4, z, 0, 1, 0, a, e * 3.2 * PAD, [padTop - seaTop(x, z), 1, 1, e * PAD]);
    }
  }
  for (let k = 0; k < E.length - 1; k++) {
    for (let i = 0; i < SEG; i++) {
      const j = i + 1;
      quadFacing(pb, rowStart[k] + i, rowStart[k] + j, rowStart[k + 1] + j, rowStart[k + 1] + i, 0, 1, 0);
    }
  }
  const poolMat = makeToon('stone', {
    vertexColors: true,
    outline: false,
    specularSize: 0.5,
    rimIntensity: 0,
    cloudShadows: 0.3,
    // water-9 (slice only): a cool white glow, not mint (the fall-foot pool read as green ice in the trailers)
    emissive: { color: SLICE.on ? 0xd4e4ec : 0x6fe6cf, strength: 0.3 },
    extraBits: [streamPoolBit, inkMaskBit],
    label: 'meadow-stream-pool',
  });
  setUniforms(poolMat);
  new Mesh3D({ geometry: pb.toGeometry(), material: poolMat, castShadow: false, receiveShadow: false, label: 'meadow-stream-pool', parent: root });

  // ---- the foam heap (round 3): the main white mass at the impact line, a pile of bubbles
  const foam = buildFoam(root, { hit: { x: hit.x, z: hit.z }, dir: [dx, dz], seaTop, halfWidth: 2.6 });

  // the spray puffs centre on the impact line, a little out from the sheet
  const ccx = hit.x + dx * 0.5;
  const ccz = hit.z + dz * 0.5;

  // ---- soft spray: camera-facing puffs with a broken alpha edge, one transparent draw
  const sb = new MeshBuilder();
  const sprayY = seaTop(ccx, ccz) + 0.6;
  const SR = 3.6;
  const RISE = 3.4;
  for (let p = 0; p < SPRAY_PUFFS; p++) {
    const y = sprayY + (p / (SPRAY_PUFFS - 1)) * (RISE + 1.5);
    sb.beginPart();
    const v0 = sb.vertexCount;
    sb.vertex([ccx - SR, y, ccz - SR], [0, 0, 1], [p, 0]);
    sb.vertex([ccx + SR, y, ccz - SR], [0, 0, 1], [p + 0.5, 0]);
    sb.vertex([ccx + SR, y, ccz + SR], [0, 0, 1], [p + 0.5, 1]);
    sb.vertex([ccx - SR, y, ccz + SR], [0, 0, 1], [p, 1]);
    sb.triangle(v0, v0 + 1, v0 + 2);
    sb.triangle(v0, v0 + 2, v0 + 3);
    sb.endPart();
  }
  // the rainbow arch ribbon: a semicircle in the (z, y) plane about its own centre, 2.2 m out from the impact line so the
  // sheet does not hide half of it; the vertex shader turns it to the camera (spArc = its centre)
  const arcX = hit.x + dx * 2.2;
  const arcY = sprayY - 0.2;
  const arcZ = hit.z + dz * 2.2;
  {
    const { radius, width, segments, u } = SPRAY_ARC;
    for (let k = 0; k < segments; k++) {
      sb.beginPart();
      const v0 = sb.vertexCount;
      for (const [kk, vv] of [[k, 0], [k + 1, 0], [k + 1, 1], [k, 1]] as const) {
        const th = (kk / segments) * Math.PI;
        const r = radius + (vv - 0.5) * width;
        sb.vertex([arcX, arcY + Math.sin(th) * r, arcZ + Math.cos(th) * r], [0, 0, 1], [u + kk / segments, vv]);
      }
      sb.triangle(v0, v0 + 1, v0 + 2);
      sb.triangle(v0, v0 + 2, v0 + 3);
      sb.endPart();
    }
  }
  // the droplets: all four corners of a bead's quad rest at one point (the vertex shader places the bead); the rest points
  // span the real volume so culling keeps the beads: along the sheet (both sides, 1.5 m past the edge) and above the heap
  const lip = fall.at(0);
  {
    const { sheet, heap, u } = SPRAY_DROP;
    for (let k = 0; k < sheet + heap; k++) {
      let px: number;
      let py: number;
      let pz: number;
      if (k < sheet) {
        const d = 0.8 + ((dHit - 0.8) * k) / (sheet - 1);
        const c = fall.at(d);
        const w = (fall.halfWidth * (1 + 0.035 * d) + 1.5) * (k % 2 === 0 ? 1 : -1);
        px = c.x + sx * w;
        py = c.y;
        pz = c.z + sz * w;
      } else {
        const w = ((k - sheet) / (heap - 1) - 0.5) * 4;
        px = ccx + sx * w;
        py = sprayY + 1;
        pz = ccz + sz * w;
      }
      sb.beginPart();
      const v0 = sb.vertexCount;
      for (const [cx, cy] of [[0, 0], [1, 0], [1, 1], [0, 1]] as const) sb.vertex([px, py, pz], [0, 0, 1], [u + k + cx * 0.5, cy]);
      sb.triangle(v0, v0 + 1, v0 + 2);
      sb.triangle(v0, v0 + 2, v0 + 3);
      sb.endPart();
    }
  }
  const sprayMat = new FlatMaterial({ alphaMode: 'blend', doubleSided: true, extraBits: [streamSprayBit], label: 'meadow-stream-spray' });
  sprayMat.state.depthMask = false;
  sprayMat.data.spBase = new Float32Array([ccx, sprayY, ccz, RISE]);
  sprayMat.data.spT = new Float32Array([0, 0, 0, 0]);
  sprayMat.data.spArc = new Float32Array([arcX, arcY, arcZ, 0]);
  sprayMat.data.spFall = new Float32Array([lip.x, lip.y, lip.z, fall.halfWidth]);
  sprayMat.data.spDir = new Float32Array([dx, dz, FALL_V0, dHit - 0.3]);
  new Mesh3D({ geometry: sb.toGeometry(), material: sprayMat, castShadow: false, receiveShadow: false, label: 'meadow-stream-spray', parent: root });

  return {
    root,
    update(time: number) {
      (poolMat.data.stTime as Float32Array)[0] = time;
      poolMat.update();
      (foam.material.data.stTime as Float32Array)[0] = time;
      foam.material.update();
      const spT = sprayMat.data.spT as Float32Array;
      spT[0] = time;
      spT[1] = RAINBOW.on ? RAINBOW.strength : 0;
      spT[2] = DROPLETS.on ? 1 : 0;
      sprayMat.update();
    },
  };
}
