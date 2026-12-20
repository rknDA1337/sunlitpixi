import { Texture } from 'pixi.js';

/**
 * The exit doorway seen from inside the vestibule (owner: architecture): a soft painted view of the sunlit
 * meadow (sky gradient, sun glow, clouds, far hills, meadow and the stone path), not a live feed. A second
 * PortalPass for the view back is a budget decision for the final check (lead, wave 2).
 * Canvas aspect = the portal quad (3.4 x 4.4).
 */
export function createExitPaintingTexture(width = 340, height = 440): Texture {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d')!;
  const W = width;
  const H = height;
  const horizon = H * 0.66;
  // the quad's v runs bottom-up: paint upside down so the sky is on top (checked in capture 18-exit)
  ctx.translate(0, H);
  ctx.scale(1, -1);

  // sky: deep zenith -> pale -> warm horizon glow
  const sky = ctx.createLinearGradient(0, 0, 0, horizon + 10);
  sky.addColorStop(0, '#4c98e2');
  sky.addColorStop(0.5, '#8ccaf3');
  sky.addColorStop(0.86, '#e6f2f2');
  sky.addColorStop(1, '#fff0cc');
  ctx.fillStyle = sky;
  ctx.fillRect(0, 0, W, horizon + 10);

  // sun glow, upper right (the meadow sun stands WSW behind the arch)
  const sun = ctx.createRadialGradient(W * 0.74, H * 0.2, 0, W * 0.74, H * 0.2, W * 0.62);
  sun.addColorStop(0, 'rgba(255,250,228,0.95)');
  sun.addColorStop(0.25, 'rgba(255,242,206,0.45)');
  sun.addColorStop(1, 'rgba(255,236,190,0)');
  ctx.fillStyle = sun;
  ctx.fillRect(0, 0, W, horizon);

  // soft clouds: clusters of blurred puffs, a warm underside
  ctx.filter = 'blur(3px)';
  const cloud = (cx: number, cy: number, s: number) => {
    const puffs: [number, number, number][] = [[-0.9, 0.15, 0.55], [-0.35, -0.2, 0.75], [0.3, -0.1, 0.68], [0.85, 0.18, 0.5], [0, 0.25, 0.7]];
    ctx.fillStyle = 'rgba(255,236,214,0.85)';
    for (const [dx, dy, r] of puffs) {
      ctx.beginPath();
      ctx.arc(cx + dx * s, cy + dy * s + s * 0.12, r * s, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.fillStyle = 'rgba(255,255,255,0.95)';
    for (const [dx, dy, r] of puffs) {
      ctx.beginPath();
      ctx.arc(cx + dx * s, cy + dy * s, r * s * 0.92, 0, Math.PI * 2);
      ctx.fill();
    }
  };
  cloud(W * 0.24, H * 0.2, W * 0.09);
  cloud(W * 0.8, H * 0.42, W * 0.07);
  cloud(W * 0.42, H * 0.5, W * 0.05);

  // far hills: two hazy blue bands
  ctx.filter = 'blur(1.5px)';
  const hills = (base: number, amp: number, color: string, phase: number) => {
    ctx.fillStyle = color;
    ctx.beginPath();
    ctx.moveTo(0, H);
    for (let x = 0; x <= W; x += 4) {
      const t = x / W;
      ctx.lineTo(x, base - amp * (0.55 + 0.45 * Math.sin(t * 5.1 + phase)) * (0.7 + 0.3 * Math.sin(t * 11.3 + phase * 2)));
    }
    ctx.lineTo(W, H);
    ctx.closePath();
    ctx.fill();
  };
  hills(horizon + 4, H * 0.07, '#a9cce0', 0.8);
  hills(horizon + 10, H * 0.04, '#8fbfa6', 2.4);

  // meadow: sunlit green, lighter toward the horizon
  ctx.filter = 'none';
  const grass = ctx.createLinearGradient(0, horizon + 6, 0, H);
  grass.addColorStop(0, '#b9dc7a');
  grass.addColorStop(0.35, '#8fc65a');
  grass.addColorStop(1, '#5f9c3d');
  ctx.fillStyle = grass;
  ctx.fillRect(0, horizon + 8, W, H - horizon);

  // the stone path running away from the arch (perspective wedge) with a few stepping stones
  ctx.fillStyle = 'rgba(214,204,160,0.75)';
  ctx.beginPath();
  ctx.moveTo(W * 0.3, H);
  ctx.lineTo(W * 0.47, horizon + 12);
  ctx.lineTo(W * 0.53, horizon + 12);
  ctx.lineTo(W * 0.7, H);
  ctx.closePath();
  ctx.fill();
  ctx.fillStyle = 'rgba(190,186,172,0.9)';
  for (let i = 0; i < 7; i++) {
    const t = i / 6;
    const y = H - (H - horizon - 16) * Math.pow(t, 0.75) - 8;
    const w = (1 - t) * W * 0.11 + W * 0.02;
    ctx.beginPath();
    ctx.ellipse(W * 0.5 + (i % 2 ? 1 : -1) * w * 0.35, y, w * 0.5, w * 0.22, 0, 0, Math.PI * 2);
    ctx.fill();
  }

  // grass tufts at the bottom edge, a hint of flowers
  for (let i = 0; i < 70; i++) {
    const x = (i * 97.3) % W;
    const y = H - ((i * 37.1) % (H * 0.22));
    ctx.strokeStyle = i % 3 ? 'rgba(70,130,50,0.7)' : 'rgba(150,200,90,0.7)';
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(x, y);
    ctx.lineTo(x + ((i % 5) - 2) * 1.5, y - 6 - (i % 4) * 2);
    ctx.stroke();
    if (i % 9 === 0) {
      ctx.fillStyle = i % 2 ? '#ff7a5c' : '#ffd25a';
      ctx.fillRect(x, y - 9, 2.5, 2.5);
    }
  }

  // warm daylight haze over everything (reads as light pouring in)
  const haze = ctx.createLinearGradient(0, 0, 0, H);
  haze.addColorStop(0, 'rgba(255,244,214,0.08)');
  haze.addColorStop(0.65, 'rgba(255,240,200,0.22)');
  haze.addColorStop(1, 'rgba(255,236,196,0.05)');
  ctx.fillStyle = haze;
  ctx.fillRect(0, 0, W, H);

  return Texture.from(canvas);
}
