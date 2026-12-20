import { Assets, type Texture } from 'pixi.js';
import type { Scene3DSource } from '@pixi/3d';

/**
 * Registry for procedural assets and optional external CC0 overrides.
 * Allows external GLB models or icon/texture packs to be slotted in later
 * without changing scene or entity code.
 */
export class AssetRegistry {
  private readonly textures = new Map<string, Texture>();
  private readonly textureOverrides = new Map<string, string>();
  private readonly modelOverrides = new Map<string, string>();

  registerTexture(key: string, texture: Texture): void {
    this.textures.set(key, texture);
  }

  getTexture(key: string): Texture | undefined {
    return this.textures.get(key);
  }

  registerTextureOverride(key: string, url: string): void {
    this.textureOverrides.set(key, url);
  }

  registerModelOverride(key: string, glbUrl: string): void {
    this.modelOverrides.set(key, glbUrl);
  }

  async resolveTexture(key: string, fallback: () => Texture): Promise<Texture> {
    const existing = this.textures.get(key);
    if (existing) return existing;

    const overrideUrl = this.textureOverrides.get(key);
    if (overrideUrl) {
      const loaded = await Assets.load<Texture>(overrideUrl);
      this.textures.set(key, loaded);
      return loaded;
    }

    const created = fallback();
    this.textures.set(key, created);
    return created;
  }

  async resolveModel(key: string): Promise<Scene3DSource | null> {
    const overrideUrl = this.modelOverrides.get(key);
    if (!overrideUrl) return null;
    return Assets.load<Scene3DSource>(overrideUrl);
  }

  destroy(): void {
    for (const tex of this.textures.values()) {
      tex.destroy(true);
    }
    this.textures.clear();
  }
}
