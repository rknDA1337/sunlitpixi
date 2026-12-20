import { sampleMeadowHeight } from '../../Heightfield';
import type { GroundPlane } from '../../../look/pbr/archMill';

/**
 * Least-squares terrain fit over a disc of radius r around (x0, z0) (owner: arch-8, wave 8; quadratic since r2): a
 * plane plus dx^2, dz^2 and dx dz terms, so the fit follows a mound or a hollow under a wide landmark. The slice ground
 * bit (archGroundBit, src/look/pbr/archMill.ts) darkens and mosses a landmark's foot by its height above this fit.
 */
export function fitGroundPlane(x0: number, z0: number, r: number): GroundPlane {
  // sums over a 13 x 13 grid clipped to the disc; the grid is symmetric about the centre, so every odd moment is 0 and
  // the normal equations split into: [1, dx^2, dz^2] (3 x 3), dx, dz and dx dz (1 x 1 each)
  let n = 0;
  let sy = 0;
  let sx2 = 0;
  let sz2 = 0;
  let sx4 = 0;
  let sz4 = 0;
  let sx2z2 = 0;
  let sxy = 0;
  let szy = 0;
  let sx2y = 0;
  let sz2y = 0;
  let sxzy = 0;
  const N = 6;
  for (let i = -N; i <= N; i++) {
    for (let j = -N; j <= N; j++) {
      const dx = (i / N) * r;
      const dz = (j / N) * r;
      if (dx * dx + dz * dz > r * r) continue;
      const y = sampleMeadowHeight(x0 + dx, z0 + dz);
      const x2 = dx * dx;
      const z2 = dz * dz;
      n++;
      sy += y;
      sx2 += x2;
      sz2 += z2;
      sx4 += x2 * x2;
      sz4 += z2 * z2;
      sx2z2 += x2 * z2;
      sxy += dx * y;
      szy += dz * y;
      sx2y += x2 * y;
      sz2y += z2 * y;
      sxzy += dx * dz * y;
    }
  }
  const bx = sx2 > 0 ? sxy / sx2 : 0;
  const bz = sz2 > 0 ? szy / sz2 : 0;
  const qe = sx2z2 > 0 ? sxzy / sx2z2 : 0;
  // [n sx2 sz2; sx2 sx4 sx2z2; sz2 sx2z2 sz4] [y0 qa qc] = [sy sx2y sz2y] (Cramer)
  const det3 = (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, k: number): number =>
    a * (e * k - f * h) - b * (d * k - f * g) + c * (d * h - e * g);
  const det = det3(n, sx2, sz2, sx2, sx4, sx2z2, sz2, sx2z2, sz4);
  if (!(Math.abs(det) > 1e-9)) return { x0, z0, y0: sy / n, bx, bz, r };
  const y0 = det3(sy, sx2, sz2, sx2y, sx4, sx2z2, sz2y, sx2z2, sz4) / det;
  const qa = det3(n, sy, sz2, sx2, sx2y, sx2z2, sz2, sz2y, sz4) / det;
  const qc = det3(n, sx2, sy, sx2, sx4, sx2y, sz2, sx2z2, sz2y) / det;
  return { x0, z0, y0, bx, bz, qa, qc, qe, r };
}
