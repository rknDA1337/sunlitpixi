import { Container3D, Sprite3D, Vector3 } from '@pixi/3d';
import type { Texture } from 'pixi.js';
import { createComicPopupTexture } from '../geometry/ProceduralTextures';
import { easeOutBack } from '../engine/mathUtils';
import { PALETTE } from '../look/palette';
import { getBootPrecompileTier, registerBootPrecompileHook } from '../engine/bootCompile';
import { DUNGEON_ORIGIN } from '../world/DungeonWorld';
import { createAlertGlyphTexture, createImpactStarTexture } from './comicGlyphs';

export type ComicWord = '!' | 'BONK!' | 'CLACK!' | 'BOING!' | 'KA-CHUNK!' | 'SHING!';

interface ActivePopup {
  sprite: Sprite3D;
  startY: number;
  age: number;
  life: number;
  rise: number;
  /** Scale that gives the requested world height (Sprite3D stores `height` in `scale`). */
  base: number;
  /** Optional anchor: the popup rides on this node at `local` (its own space), e.g. a "!" over a walking rider. */
  follow?: PopupFollow;
}

/** A node a popup rides on, and the point in that node's space where it sits. */
export interface PopupFollow {
  node: Container3D;
  local: { x: number; y: number; z: number };
}

const V_FOLLOW = new Vector3();

/**
 * Comic overlays draw over the scene (wave 3, creative round 2): no depth test, so a plaque is never cut by the
 * skeleton's helmet or a flying bone. They are short-lived and spawn at what the player is hitting or looking at, so
 * showing through a wall is rare (and reads as a comic overlay when it happens).
 */
function overlay(sprite: Sprite3D): Sprite3D {
  sprite.material.state.depthTest = false;
  return sprite;
}

const css = (hex: number) => `#${hex.toString(16).padStart(6, '0')}`;

/** How far each word drifts up over its life (m). The "!" alert only bobs: it marks, it does not fly. */
const RISE: Record<ComicWord, number> = {
  '!': 0.18,
  'BONK!': 0.85,
  'CLACK!': 0.85,
  'BOING!': 0.85,
  'KA-CHUNK!': 0.85,
  'SHING!': 0.45,
};

/** One sprite of a swipe impact: the hit star (pops and spins in place) or a spark (flies out and shrinks). */
interface ImpactPart {
  sprite: Sprite3D;
  age: number;
  life: number;
  base: number;
  spin: number;
  vel: [number, number, number];
  star: boolean;
}

/**
 * Swipe impact (M5): a 4-point star pops at the hit (0.06 s in, gone by 0.3 s, a small spin) and 7 small spark
 * stars fly out along the swipe direction, shrinking (a short spark trail). Sprites live only for the burst.
 */
const IMPACT = { starHeight: 0.66, starLife: 0.3, sparks: 9, sparkHeight: 0.21, sparkLife: [0.22, 0.4], speed: [2.6, 4.6], gravity: 6 } as const;

/** Spawns crisp hand-lettered 3D comic SFX plaques for silent visual punch. */
export class ComicPopupManager {
  private readonly textures = new Map<ComicWord, Texture>();
  private readonly active: ActivePopup[] = [];
  private readonly impacts: ImpactPart[] = [];
  private readonly impactTex: Texture;
  private readonly parent: Container3D;

  constructor(parent: Container3D) {
    this.parent = parent;
    // Plaque fills from the palette (art bible): one family of reds, cyans, greens and golds with the chest.
    this.textures.set('!', createAlertGlyphTexture());
    this.textures.set('BONK!', createComicPopupTexture('BONK!', css(PALETTE.clothRed)));
    this.textures.set('CLACK!', createComicPopupTexture('CLACK!', css(PALETTE.crystalCyan)));
    this.textures.set('BOING!', createComicPopupTexture('BOING!', css(PALETTE.grassLight)));
    this.textures.set('KA-CHUNK!', createComicPopupTexture('KA-CHUNK!', css(PALETTE.emberOrange)));
    this.textures.set('SHING!', createComicPopupTexture('SHING!', css(PALETTE.emberGold)));
    this.impactTex = createImpactStarTexture();

    let prewarmOverlay: Sprite3D | null = null;
    let prewarmWorld: Sprite3D | null = null;
    const unreg = registerBootPrecompileHook((active) => {
      if (active && getBootPrecompileTier() === 2) {
        if (!prewarmOverlay) {
          const px = DUNGEON_ORIGIN.x + 16;
          const py = DUNGEON_ORIGIN.y - 2.0;
          const pz = DUNGEON_ORIGIN.z - 16;
          prewarmOverlay = overlay(
            new Sprite3D({
              texture: this.textures.get('!')!,
              height: 0.05,
              billboardMode: 'spherical',
              position: { x: px, y: py, z: pz },
              parent: this.parent,
            }),
          );
          prewarmWorld = new Sprite3D({
            texture: this.impactTex,
            height: 0.05,
            billboardMode: 'spherical',
            position: { x: px + 0.1, y: py, z: pz },
            parent: this.parent,
          });
        }
      } else if (!active && (prewarmOverlay || prewarmWorld)) {
        prewarmOverlay?.removeFromParent();
        prewarmOverlay?.destroy({ texture: false });
        prewarmOverlay = null;
        prewarmWorld?.removeFromParent();
        prewarmWorld?.destroy({ texture: false });
        prewarmWorld = null;
        unreg();
      }
    });
  }

  /**
   * Swipe hit: the star at (x, y, z), sparks thrown along the swipe direction (dirX, dirZ) with a seeded spread.
   */
  spawnImpact(x: number, y: number, z: number, dirX: number, dirZ: number, seed = 1): void {
    let st = (Math.floor(seed * 9973) % 2147483646) + 1;
    const rnd = () => (st = (st * 16807) % 2147483647) / 2147483647;
    const make = (height: number) =>
      new Sprite3D({ texture: this.impactTex, height, billboardMode: 'spherical', position: { x, y, z }, parent: this.parent });
    // the hit star is an overlay like the plaques; the sparks keep the depth test (they fly through the scene)
    const star = overlay(make(IMPACT.starHeight));
    this.impacts.push({ sprite: star, age: 0, life: IMPACT.starLife, base: star.scale.y, spin: (rnd() - 0.5) * 2.4, vel: [0, 0, 0], star: true });
    star.rotation.z = (rnd() - 0.5) * 0.5;
    const len = Math.hypot(dirX, dirZ) || 1;
    const fx = dirX / len;
    const fz = dirZ / len;
    for (let i = 0; i < IMPACT.sparks; i++) {
      const spd = IMPACT.speed[0] + (IMPACT.speed[1] - IMPACT.speed[0]) * rnd();
      const side = (rnd() - 0.5) * 1.6; // spread across the swipe direction
      const sp = make(IMPACT.sparkHeight * (0.7 + 0.6 * rnd()));
      this.impacts.push({
        sprite: sp,
        age: 0,
        life: IMPACT.sparkLife[0] + (IMPACT.sparkLife[1] - IMPACT.sparkLife[0]) * rnd(),
        base: sp.scale.y,
        spin: (rnd() - 0.5) * 8,
        vel: [(fx - fz * side) * spd, 1.2 + rnd() * 2.2, (fz + fx * side) * spd],
        star: false,
      });
    }
  }

  /**
   * A plaque at world (x, y, z), `height` m tall, for `life` s. With `follow` it rides on that node instead (x, y, z
   * are then ignored after the first frame): the "!" stays over a skeleton whose snail keeps walking.
   */
  spawn(word: ComicWord, x: number, y: number, z: number, height = 0.85, life = 0.85, follow?: PopupFollow): void {
    const tex = this.textures.get(word)!;
    if (follow) {
      follow.node.toGlobal(follow.local, V_FOLLOW);
      ({ x, y, z } = V_FOLLOW);
    }
    const sprite = overlay(
      new Sprite3D({
        texture: tex,
        height,
        billboardMode: 'spherical',
        position: { x, y, z },
        parent: this.parent,
      }),
    );
    // `height` lands in sprite.scale; keep it, the pop animation multiplies it (wave 1 overwrote it, so every
    // plaque drew at texture size: the "!" was a 2.56 m wide starburst).
    this.active.push({ sprite, startY: y, age: 0, life, rise: RISE[word], base: sprite.scale.y, follow });
  }

  update(dt: number): void {
    for (let i = this.active.length - 1; i >= 0; i--) {
      const p = this.active[i];
      p.age += dt;
      const t = p.age / p.life;
      if (t >= 1) {
        p.sprite.destroy();
        this.active.splice(i, 1);
        continue;
      }
      const pop = easeOutBack(Math.min(1, t * 3.5));
      const s = p.base * pop;
      p.sprite.scale.set(s, s, s);
      if (p.follow) {
        p.follow.node.toGlobal(p.follow.local, V_FOLLOW);
        p.startY = V_FOLLOW.y;
        p.sprite.position.x = V_FOLLOW.x;
        p.sprite.position.z = V_FOLLOW.z;
      }
      p.sprite.position.y = p.startY + t * p.rise;
      p.sprite.alpha = t > 0.7 ? 1 - (t - 0.7) / 0.3 : 1;
    }
    for (let i = this.impacts.length - 1; i >= 0; i--) {
      const p = this.impacts[i];
      p.age += dt;
      const t = p.age / p.life;
      if (t >= 1) {
        p.sprite.destroy();
        this.impacts.splice(i, 1);
        continue;
      }
      let s: number;
      if (p.star) {
        // snap in over 0.06 s with an overshoot, then shrink away
        const k = p.age / 0.06;
        s = k < 1 ? easeOutBack(k) * 1.15 : 1.15 * (1 - ((p.age - 0.06) / (p.life - 0.06)) ** 1.6);
      } else {
        s = 1 - t * t;
        p.vel[1] -= IMPACT.gravity * dt;
        p.sprite.position.set(p.sprite.position.x + p.vel[0] * dt, p.sprite.position.y + p.vel[1] * dt, p.sprite.position.z + p.vel[2] * dt);
      }
      p.sprite.scale.set(p.base * Math.max(0, s));
      p.sprite.rotation.z += p.spin * dt;
    }
  }
}
