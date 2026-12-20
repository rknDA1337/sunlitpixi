import type { Texture } from 'pixi.js';
import { makeCanvasTexture } from '../../../geometry/kit/index.ts';
import { smoothstep } from '../../../engine/mathUtils';
import { MEADOW_SIZE } from '../../Heightfield';
import { CAMP_SITE, TREE_SITES } from '../layout';
import { CLEARINGS_W3 } from './layoutW3';
import { pathDistance, plazaTurfZone, windmillMoss } from './meadowPatches';
import { STONE_EDGE } from './pathStones';
import { placedBoulders } from './boulders';
import { cragDist, STREAM_BANK, STREAM_MARGIN, streamEdgeDist } from './seamsW5';
import { hollowField, poppyField, wheatBand } from './farFields';

/**
 * Moss / damp-soil zone mask for the slice terrain layer (owner: nature-8, wave 8; read by natGroundBit in
 * src/look/pbr/natGround.ts). World xz over the meadow square (MEADOW_SIZE), NG_MASK_RES texels a side, raw values:
 *  r = moss amount: a thin base everywhere, more in the crown shade, at the boulder and crag feet, along the path
 *      edge and in its joints, in the clearing rims and on the ruin's moss ring
 *  g = damp soil amount: tree roots, the camp ground round the fire, the clearing rims, the path edge
 *  b = keep factor (1 = free ground, 0 = the far fields and the stream banks): natMacro's mid-range value mottling
 * Both 0 on the far fields (wheat band, poppy drifts, hollow: lead, no far-field change) and next to the stream (the
 * water agent's banks). Built once, slice + natGround only.
 */
export const NG_MASK_RES = 256;

const sstep = smoothstep;

export function buildNatMossMask(): Texture {
  const R = NG_MASK_RES;
  const half = MEADOW_SIZE / 2;
  const trees = TREE_SITES;
  const rocks = placedBoulders();
  return makeCanvasTexture(
    R,
    R,
    (ctx) => {
      const img = ctx.createImageData(R, R);
      const d = img.data;
      for (let j = 0; j < R; j++) {
        const z = ((j + 0.5) / R) * MEADOW_SIZE - half;
        for (let i = 0; i < R; i++) {
          const x = ((i + 0.5) / R) * MEADOW_SIZE - half;
          let shade = 0;
          let roots = 0;
          for (let ti = 0; ti < trees.length; ti++) {
            const t = trees[ti];
            const r = 6 * t.scale;
            const dx = x - t.x, dz = z - t.z;
            if (dx >= r || dx <= -r || dz >= r || dz <= -r) continue;
            const d2 = dx * dx + dz * dz;
            if (d2 > r * r) continue;
            const dt = Math.sqrt(d2);
            shade = Math.max(shade, 1 - sstep(1.4 * t.scale, 4.6 * t.scale, dt));
            roots = Math.max(roots, 1 - sstep(0.5 * t.scale, 1.9 * t.scale, dt));
          }
          let foot = 0;
          for (let bi = 0; bi < rocks.length; bi++) {
            const b = rocks[bi];
            const r = b.r + 2;
            const dx = x - b.x, dz = z - b.z;
            if (dx >= r || dx <= -r || dz >= r || dz <= -r) continue;
            const d2 = dx * dx + dz * dz;
            if (d2 > r * r) continue;
            const db = Math.sqrt(d2);
            foot = Math.max(foot, 1 - sstep(b.r * 0.9, b.r + 1.5, db));
          }
          const cd = cragDist(x, z);
          if (cd < 2) foot = Math.max(foot, 1 - sstep(0, 1.8, cd));
          const pd = pathDistance(x, z);
          // the dirt strip runs out over STONE_CORE + 0.2 .. STONE_EDGE + 0.6 m (MeadowTerrain mortar): moss on its grass
          // side, only specks in the joints between the slabs
          const edge = pd > 50 ? 0 : sstep(STONE_EDGE + 0.25, STONE_EDGE + 0.6, pd) * (1 - sstep(STONE_EDGE + 1.2, STONE_EDGE + 2.4, pd));
          const strip = pd > 50 ? 0 : 1 - sstep(STONE_EDGE + 0.2, STONE_EDGE + 0.7, pd);
          let rim = 0;
          for (let ci = 0; ci < CLEARINGS_W3.length; ci++) {
            const c = CLEARINGS_W3[ci];
            const r = c.radius + 1.8;
            const dx = x - c.x, dz = z - c.z;
            if (dx >= r || dx <= -r || dz >= r || dz <= -r) continue;
            const d2 = dx * dx + dz * dz;
            if (d2 >= r * r) continue;
            const dc = Math.sqrt(d2);
            rim = Math.max(rim, sstep(c.radius - 1.6, c.radius - 0.4, dc) * (1 - sstep(c.radius + 0.2, r, dc)));
          }
          const cdx = x - CAMP_SITE.x, cdz = z - CAMP_SITE.z;
          const cd2 = cdx * cdx + cdz * cdz;
          const camp = cd2 >= 9 ? 0 : 1 - sstep(0.8, 3.0, Math.sqrt(cd2));
          const ruin = windmillMoss(x, z);
          let moss = (0.22 + 0.5 * shade + 0.65 * foot + 0.6 * ruin + 0.4 * rim) * (1 - strip) + 0.55 * edge + 0.1 * strip;
          let damp = 0.6 * roots + 0.55 * camp + 0.3 * rim + 0.15 * edge;
          moss *= 1 - 0.6 * plazaTurfZone(x, z);
          // keep-outs: far fields, the stream and its banks
          const far = Math.max(wheatBand(x, z), poppyField(x, z), hollowField(x, z));
          const se = streamEdgeDist(x, z);
          const keep = (1 - far) * sstep(STREAM_MARGIN + STREAM_BANK, STREAM_MARGIN + STREAM_BANK + 1.0, se);
          moss = Math.min(1, Math.max(0, moss * keep));
          damp = Math.min(1, Math.max(0, damp * keep));
          const k = (j * R + i) * 4;
          d[k] = Math.round(moss * 255);
          d[k + 1] = Math.round(damp * 255);
          d[k + 2] = Math.round(Math.min(1, Math.max(0, keep)) * 255);
          d[k + 3] = 255;
        }
      }
      ctx.putImageData(img, 0, 0);
    },
    { repeat: false, mipmaps: false, label: 'nat-moss-mask' },
  );
}
