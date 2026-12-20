import { Texture } from 'pixi.js';

/**
 * Stylized painted view of the dungeon vestibule seen through the meadow entry portal
 * while Stage-2 dungeon assets/pipelines finish loading.
 * Canvas aspect matches the portal quad (3.4 x 4.4).
 */
export function createEntryPaintingTexture(width = 340, height = 440): Texture {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d')!;
  const W = width;
  const H = height;

  // Quad V runs bottom-up: flip vertically so the vault ceiling sits at the top.
  ctx.translate(0, H);
  ctx.scale(1, -1);

  // Deep indigo-slate stone vault gradient matching DUNGEON_FOG (#141838)
  const bg = ctx.createLinearGradient(0, 0, 0, H);
  bg.addColorStop(0, '#0c0f26');
  bg.addColorStop(0.42, '#141838');
  bg.addColorStop(0.78, '#1e254d');
  bg.addColorStop(1, '#252846');
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, W, H);

  // Subtle receding Gothic stone arch ribs
  ctx.strokeStyle = 'rgba(110, 132, 198, 0.16)';
  for (let i = 0; i < 4; i++) {
    const inset = 22 + i * 32;
    const topY = 26 + i * 34;
    const botY = H - 24 - i * 18;
    ctx.lineWidth = Math.max(1.5, 3.2 - i * 0.5);
    ctx.beginPath();
    ctx.moveTo(inset, botY);
    ctx.lineTo(inset, topY + 62);
    ctx.quadraticCurveTo(W * 0.5, topY - 22, W - inset, topY + 62);
    ctx.lineTo(W - inset, botY);
    ctx.stroke();
  }

  // Mystic swirling teal/gold mist in the doorway depth
  ctx.filter = 'blur(8px)';
  const mist = ctx.createRadialGradient(W * 0.5, H * 0.54, 10, W * 0.5, H * 0.54, W * 0.44);
  mist.addColorStop(0, 'rgba(90, 210, 220, 0.24)');
  mist.addColorStop(0.55, 'rgba(46, 86, 150, 0.16)');
  mist.addColorStop(1, 'rgba(20, 24, 56, 0)');
  ctx.fillStyle = mist;
  ctx.fillRect(0, 0, W, H);

  // Warm golden-amber brazier bounce glow near the vestibule floor
  const floorGlow = ctx.createRadialGradient(W * 0.5, H * 0.86, 8, W * 0.5, H * 0.86, W * 0.56);
  floorGlow.addColorStop(0, 'rgba(255, 184, 92, 0.36)');
  floorGlow.addColorStop(0.45, 'rgba(232, 130, 58, 0.18)');
  floorGlow.addColorStop(1, 'rgba(20, 24, 56, 0)');
  ctx.fillStyle = floorGlow;
  ctx.fillRect(0, H * 0.45, W, H * 0.55);
  ctx.filter = 'none';

  return Texture.from(canvas);
}
