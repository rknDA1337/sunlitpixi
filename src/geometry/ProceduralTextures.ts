import { Texture } from 'pixi.js';

function makeCanvas(width: number, height: number): [HTMLCanvasElement, CanvasRenderingContext2D] {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d')!;
  return [canvas, ctx];
}

export function createSoftDotTexture(size = 128): Texture {
  const [canvas, ctx] = makeCanvas(size, size);
  const half = size / 2;
  const g = ctx.createRadialGradient(half, half, 0, half, half, half);
  g.addColorStop(0, 'rgba(255,255,255,1)');
  g.addColorStop(0.35, 'rgba(255,255,255,0.65)');
  g.addColorStop(1, 'rgba(255,255,255,0)');
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, size, size);
  return Texture.from(canvas);
}

export function createInkDustPuffTexture(size = 128): Texture {
  const [canvas, ctx] = makeCanvas(size, size);
  const c = size / 2;
  ctx.clearRect(0, 0, size, size);

  const lobes = [
    [c - 18, c + 6, 22],
    [c + 18, c + 6, 20],
    [c, c - 10, 26],
    [c - 10, c + 12, 18],
    [c + 12, c + 12, 18],
  ];

  // Outer ink stroke
  ctx.fillStyle = '#2a2118';
  for (const [x, y, r] of lobes) {
    ctx.beginPath();
    ctx.arc(x, y, r + 4, 0, Math.PI * 2);
    ctx.fill();
  }
  // Inner warm cream fill
  ctx.fillStyle = '#f8f2df';
  for (const [x, y, r] of lobes) {
    ctx.beginPath();
    ctx.arc(x, y, r, 0, Math.PI * 2);
    ctx.fill();
  }
  return Texture.from(canvas);
}

export function createDungeonRuneStoneTexture(size = 256): Texture {
  const [canvas, ctx] = makeCanvas(size, size);
  ctx.fillStyle = '#1b234a';
  ctx.fillRect(0, 0, size, size);

  // Subtle stone block seams
  ctx.strokeStyle = '#101533';
  ctx.lineWidth = 4;
  for (let y = 0; y <= size; y += 64) {
    ctx.beginPath();
    ctx.moveTo(0, y);
    ctx.lineTo(size, y);
    ctx.stroke();
  }
  for (let row = 0; row < 4; row++) {
    const offset = (row % 2) * 64;
    for (let x = offset; x < size; x += 128) {
      ctx.beginPath();
      ctx.moveTo(x, row * 64);
      ctx.lineTo(x, (row + 1) * 64);
      ctx.stroke();
    }
  }

  // Subtle cyan carved hairline
  ctx.strokeStyle = 'rgba(110, 235, 255, 0.22)';
  ctx.lineWidth = 2;
  ctx.strokeRect(16, 16, size - 32, size - 32);

  const tex = Texture.from(canvas);
  tex.source.style.addressMode = 'repeat';
  tex.source.style.update();
  return tex;
}

export function createWoodPlankTexture(size = 256): Texture {
  const [canvas, ctx] = makeCanvas(size, size);
  ctx.fillStyle = '#8b5732';
  ctx.fillRect(0, 0, size, size);

  ctx.fillStyle = '#754626';
  for (let y = 0; y < size; y += 32) {
    ctx.fillRect(0, y, size, 3);
    ctx.fillRect(0, y + 14, size, 1.5);
  }
  ctx.strokeStyle = '#4e2c15';
  ctx.lineWidth = 3;
  for (let y = 0; y <= size; y += 64) {
    ctx.beginPath();
    ctx.moveTo(0, y);
    ctx.lineTo(size, y);
    ctx.stroke();
  }

  const tex = Texture.from(canvas);
  tex.source.style.addressMode = 'repeat';
  tex.source.style.update();
  return tex;
}

export function createComicPopupTexture(label: string, fillHex = '#ffcf4a'): Texture {
  const width = 256;
  const height = 128;
  const [canvas, ctx] = makeCanvas(width, height);
  ctx.clearRect(0, 0, width, height);

  // Starburst speech plaque
  const cx = width / 2;
  const cy = height / 2;
  const spikes = 12;
  ctx.beginPath();
  for (let i = 0; i < spikes * 2; i++) {
    const ang = (i / (spikes * 2)) * Math.PI * 2;
    const rx = i % 2 === 0 ? 114 : 88;
    const ry = i % 2 === 0 ? 52 : 36;
    const x = cx + Math.cos(ang) * rx;
    const y = cy + Math.sin(ang) * ry;
    if (i === 0) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
  }
  ctx.closePath();
  ctx.fillStyle = '#2a2118';
  ctx.fill();

  ctx.save();
  ctx.translate(0, -2);
  ctx.fillStyle = fillHex;
  ctx.beginPath();
  for (let i = 0; i < spikes * 2; i++) {
    const ang = (i / (spikes * 2)) * Math.PI * 2;
    const rx = i % 2 === 0 ? 106 : 81;
    const ry = i % 2 === 0 ? 46 : 31;
    const x = cx + Math.cos(ang) * rx;
    const y = cy + Math.sin(ang) * ry;
    if (i === 0) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
  }
  ctx.closePath();
  ctx.fill();
  ctx.lineWidth = 5;
  ctx.strokeStyle = '#2a2118';
  ctx.stroke();
  ctx.restore();

  // Bold comic text
  ctx.font = '900 36px "Impact", "Arial Black", sans-serif';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.lineWidth = 7;
  ctx.strokeStyle = '#2a2118';
  ctx.strokeText(label, cx, cy);
  ctx.fillStyle = '#fffef4';
  ctx.fillText(label, cx, cy);

  return Texture.from(canvas);
}

export function createMagicCircleTexture(size = 512): Texture {
  const [canvas, ctx] = makeCanvas(size, size);
  const c = size / 2;
  ctx.clearRect(0, 0, size, size);

  ctx.strokeStyle = 'rgba(110, 245, 255, 0.92)';
  ctx.lineWidth = 6;
  ctx.beginPath();
  ctx.arc(c, c, c * 0.9, 0, Math.PI * 2);
  ctx.stroke();

  ctx.lineWidth = 3;
  ctx.beginPath();
  ctx.arc(c, c, c * 0.76, 0, Math.PI * 2);
  ctx.stroke();

  ctx.beginPath();
  ctx.arc(c, c, c * 0.42, 0, Math.PI * 2);
  ctx.stroke();

  // Geometric 6-point star
  for (let offset = 0; offset < 2; offset++) {
    ctx.beginPath();
    for (let i = 0; i <= 3; i++) {
      const a = ((i * 2 + offset) / 6) * Math.PI * 2;
      const x = c + Math.cos(a) * c * 0.76;
      const y = c + Math.sin(a) * c * 0.76;
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.stroke();
  }

  // Outer rune ticks
  for (let i = 0; i < 24; i++) {
    const a = (i / 24) * Math.PI * 2;
    const x0 = c + Math.cos(a) * c * 0.8;
    const y0 = c + Math.sin(a) * c * 0.8;
    const x1 = c + Math.cos(a) * c * 0.88;
    const y1 = c + Math.sin(a) * c * 0.88;
    ctx.beginPath();
    ctx.moveTo(x0, y0);
    ctx.lineTo(x1, y1);
    ctx.stroke();
  }

  return Texture.from(canvas);
}
