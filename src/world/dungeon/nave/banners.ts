import type { ShaderBit } from '@pixi/3d';
import { MeshBuilder, bevelBox, lathe, makeRng, sweep, ellipsePath, type Vec3 } from '../../../geometry/kit/index.ts';
import { PALETTE } from '../../../look/palette';

/**
 * Tattered hanging banners for the nave gables (owner: architecture). Cloth hangs in the XY plane of a wall
 * facing +Z or -Z (the gables). uv.y = 0 at the rod, 1 at the ragged hem; uv.x = per-banner phase. The sway bit
 * pushes the cloth along Z (more at the hem) on the look clock (`bnTime.x`), so frozen captures reproduce.
 * Emblem strips carry the same uv as the cloth under them, so they move with it.
 */
export const bannerSwayBit: ShaderBit = {
  name: 'naveBannerSway',
  bindings: { material: { bnTime: 'vec4<f32>' } },
  gpu: {
    vertex: {
      beforeTransform: /* wgsl */ `{
        let bnT = material.bnTime.x;
        let bnPh = uv.x * 6.2831853;
        let bnV = clamp(uv.y, 0.0, 1.0);
        let bnK = bnV * bnV;
        let bnZ = (sin(bnT * 0.8 + bnPh + bnV * 2.2) * 0.14 + sin(bnT * 1.9 + bnPh * 1.7 + bnV * 5.0) * 0.04) * bnK;
        let bnX = sin(bnT * 1.3 + bnPh * 0.6 + bnV * 3.0) * 0.05 * bnK;
        position = vec4<f32>(position.x + bnX, position.y, position.z + bnZ, position.w);
      }`,
    },
  },
};

export interface BannerSpec {
  /** Centre of the rod (dungeon-local). */
  top: Vec3;
  /** +1: the cloth faces +Z (hangs in front of a wall facing +Z), -1: faces -Z. */
  facing: 1 | -1;
  width: number;
  length: number;
  seed: number;
  phase: number;
}

export interface BannerParts {
  cloth: MeshBuilder;
  iron: MeshBuilder;
}

/** Cloth (two-sided: back face cloned + flipped), gold trim and emblem, iron rod with finials + wall brackets. */
export function buildBanners(specs: BannerSpec[]): BannerParts {
  const cloth = new MeshBuilder();
  const iron = new MeshBuilder();
  for (const s of specs) {
    const rng = makeRng(s.seed);
    const [cx, cy, cz] = s.top;
    const z0 = cz + s.facing * 0.32; // cloth plane, in front of the wall
    const W = s.width;
    const L = s.length;
    const cols = 10;
    const rows = 18;
    // hem: swallowtail V with ragged tears
    const hem = (u: number) => {
      const v = Math.abs(u - 0.5) * 2; // 0 centre, 1 edge
      const tear = (rng.range(-1, 1) * 0.06 + (Math.sin(u * 37 + s.seed) > 0.75 ? -0.18 : 0)) * L;
      return L * (0.78 + 0.22 * v) + tear;
    };
    const hems = Array.from({ length: cols + 1 }, (_, i) => hem(i / cols));
    const b = new MeshBuilder();
    const ids: number[][] = [];
    for (let j = 0; j <= rows; j++) {
      const row: number[] = [];
      const t = j / rows;
      for (let i = 0; i <= cols; i++) {
        const u = i / cols;
        const len = hems[i];
        const y = cy - t * len;
        // slight belly and side taper
        const x = cx + (u - 0.5) * W * (1 - 0.06 * t);
        const v = (cy - y) / L;
        const z = z0 + s.facing * 0.03 * Math.sin(u * Math.PI);
        // crimson with a darker hem and a gold border band
        const edge = u < 0.07 || u > 0.93;
        const band = t > 0.06 && t < 0.1;
        const col = edge || band ? PALETTE.goldDeep : t > 0.85 ? 0x6e1426 : 0x9c2238;
        row.push(b.vertex([x, y, z], [0, 0, s.facing], [s.phase, v], col));
      }
      ids.push(row);
    }
    for (let j = 0; j < rows; j++) {
      for (let i = 0; i < cols; i++) {
        if (s.facing > 0) b.quad(ids[j][i], ids[j + 1][i], ids[j + 1][i + 1], ids[j][i + 1]);
        else b.quad(ids[j][i], ids[j][i + 1], ids[j + 1][i + 1], ids[j + 1][i]);
      }
    }
    b.computeNormals();
    const back = b.clone().flipWinding();
    // back face sits 4 mm behind
    back.forEachVertex((vtx) => {
      const p = back.getPosition(vtx.index);
      back.setPosition(vtx.index, p[0], p[1], p[2] - s.facing * 0.004);
    });
    back.setColor(0x5a1020);
    cloth.append(b);
    cloth.append(back);

    // emblem: gold ring + an eye rune, 2 cm in front of the cloth, uv matched to the cloth height
    const ey = cy - L * 0.4;
    const em = new MeshBuilder();
    em.append(sweep(ellipsePath(W * 0.26, W * 0.26, 40), { closed: true, radius: 0.035, radialSegments: 4 }));
    em.append(sweep(ellipsePath(W * 0.15, W * 0.08, 24), { closed: true, radius: 0.03, radialSegments: 4 }));
    em.append(lathe([[0, -0.02], [0.06, 0], [0, 0.02]], { segments: 10 }), { rotation: [Math.PI / 2, 0, 0] });
    em.append(sweep([[0, W * 0.3, 0], [0, W * 0.5, 0]], { radius: 0.03, radialSegments: 4 }));
    em.append(sweep([[0, -W * 0.3, 0], [0, -W * 0.5, 0]], { radius: 0.03, radialSegments: 4 }));
    em.setColor(PALETTE.gold);
    const emPos: Vec3 = [cx, ey, z0 + s.facing * 0.03];
    const start = cloth.vertexCount;
    cloth.append(em, { position: emPos });
    for (let i = start; i < cloth.vertexCount; i++) {
      const p = cloth.getPosition(i);
      cloth.uvs[i * 2] = s.phase;
      cloth.uvs[i * 2 + 1] = (cy - p[1]) / L;
    }

    // iron: rod with finials, two wall brackets
    iron.append(sweep([[cx - W / 2 - 0.25, cy + 0.04, z0], [cx + W / 2 + 0.25, cy + 0.04, z0]], { radius: 0.035, radialSegments: 6 }).setColor(PALETTE.iron));
    for (const sx of [-1, 1]) {
      iron.append(lathe([[0, 0], [0.07, 0.04], [0.05, 0.12], [0, 0.2]], { segments: 6 }).setColor(PALETTE.goldDeep), {
        position: [cx + sx * (W / 2 + 0.25), cy + 0.04, z0],
        rotation: [0, 0, -sx * Math.PI / 2],
      });
      iron.append(bevelBox(0.06, 0.06, 0.34, { bevel: 0.01, segments: 1 }).setColor(PALETTE.iron), { position: [cx + sx * (W / 2 - 0.1), cy + 0.04, cz + s.facing * 0.16] });
    }
  }
  return { cloth, iron };
}
