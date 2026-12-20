import { FlatMaterial, Mesh3D, type Container3D, type ShaderBit } from '@pixi/3d';
import { MeshBuilder } from '../../../geometry/kit/index.ts';
import { inkMaskBit, registerInkMaskMaterial } from '../../../look/inkMask';
import { registerLookTicker } from '../../../look/lookClock';

/**
 * Vault of the Solar Wyrm VFX (Wave 16):
 *   1. `buildRuneRibbons`: 12 grand swirling golden-amber + dark-ink-edged calligraphic ribbons,
 *      240 golden star-motes, and 36 glowing floating draconic spark particles spiraling from the
 *      curved Wyrm Monolith + levitating Solar-Wyrm Heart through the cathedral shaft into the viewer.
 *   2. `buildVaultAmbientMotes`: 180 deterministic golden embers and sunlit oculus motes drifting
 *      slowly upward through the open 11.2 m Dragon Vault rotunda whenever the vault is open.
 */
const runeRibbonBit: ShaderBit = {
  name: 'runeRibbons',
  bindings: {
    material: {
      rbT: 'vec4<f32>',     // payoff tau (s), feed 0..1, master, 0
      rbChest: 'vec4<f32>', // feed source (Sanctum-local Chest Relic), 0
      rbHeart: 'vec4<f32>', // Solar-Wyrm Heart swirl center (Sanctum-local), 0
    },
  },
  interStage: { vRb: 'vec4<f32>' },
  gpu: {
    header: /* wgsl */ `
fn rbHash(n: f32) -> f32 {
  return fract(sin(n * 127.1 + 311.7) * 43758.5453);
}
fn rbBez(a: vec3<f32>, b: vec3<f32>, c: vec3<f32>, d: vec3<f32>, s: f32) -> vec3<f32> {
  let o = 1.0 - s;
  return a * (o * o * o) + b * (3.0 * o * o * s) + c * (3.0 * o * s * s) + d * (s * s * s);
}
fn rbBezD(a: vec3<f32>, b: vec3<f32>, c: vec3<f32>, d: vec3<f32>, s: f32) -> vec3<f32> {
  let o = 1.0 - s;
  return (b - a) * (3.0 * o * o) + (c - b) * (6.0 * o * s) + (d - c) * (3.0 * s * s);
}
`,
    vertex: {
      beforeTransform: /* wgsl */ `
  {
    let rbTau = material.rbT.x;
    let rbFeed = material.rbT.y;
    let rbK = normal.z;
    let rbCam = camera.uCameraPosition.xyz - modelMatrix[3].xyz;
    let rbVm = camera.uViewMatrix;
    let rbRight = normalize(vec3<f32>(rbVm[0][0], rbVm[1][0], rbVm[2][0]));
    let rbUp = normalize(vec3<f32>(rbVm[0][1], rbVm[1][1], rbVm[2][1]));
    let rbFwd = -normalize(vec3<f32>(rbVm[0][2], rbVm[1][2], rbVm[2][2]));
    let rbA = rbK * 0.5236 + 0.35; // 12 angles around the dragon vortex helix
    let heart = material.rbHeart.xyz;
    let swirlR = 1.85;
    let p0 = position.xyz + vec3<f32>(0.0, 0.0, 0.4 * smoothstep(0.0, 0.35, rbTau));
    let tgt = rbCam + rbFwd * 1.9 - rbUp * 0.25;
    let p1 = heart + vec3<f32>(cos(rbA + 1.4) * swirlR, 1.35 + sin(rbA) * 0.6, sin(rbA + 1.4) * swirlR);
    let p2 = mix(heart, tgt, 0.55) + (rbRight * cos(rbA + rbTau * 1.4) + rbUp * (sin(rbA + rbTau * 1.4) * 0.7)) * 1.35;
    let p3 = tgt + (rbRight * cos(rbA + 2.4) + rbUp * (sin(rbA + 2.4) * 0.65)) * 0.28;
    let rbTr = clamp((rbTau - 0.15) / 1.45, 0.0, 1.0);
    let rbHead = rbTr * rbTr * (3.0 - 2.0 * rbTr);
    let rbLen = 0.46;
    let rbFade = (1.0 - smoothstep(2.0, 2.9, rbTau)) * smoothstep(0.0, 0.12, rbTau);
    var p = position.xyz;
    if (uv.x < 0.5) {
      let u = normal.x;
      let s = max(rbHead - (1.0 - u) * rbLen, 0.0);
      let c = rbBez(p0, p1, p2, p3, s);
      let d = normalize(rbBezD(p0, p1, p2, p3, s) + vec3<f32>(0.0, 1e-4, 0.0));
      let pre = 1.0 - smoothstep(0.0, 0.15, rbHead);
      let cc = mix(c, p0 + vec3<f32>(0.0, (u - 0.5) * 0.45, 0.0), pre);
      let dd = normalize(mix(d, vec3<f32>(0.0, 1.0, 0.0), pre));
      let sideV = normalize(cross(dd, normalize(rbCam - cc)));
      let w = 0.115 * (0.35 + 0.65 * smoothstep(0.0, 0.55, u));
      p = cc + sideV * (normal.y * w);
      output.vRb = vec4<f32>(normal.y, u, rbFade * material.rbT.z, 0.0);
    } else {
      let h1 = rbHash(uv.y);
      let h2 = rbHash(uv.y + 1.7);
      let h3 = rbHash(uv.y + 3.1);
      let q0 = material.rbChest.xyz + vec3<f32>((h2 - 0.5) * 0.7, 0.0, (h3 - 0.5) * 0.4);
      let q1 = q0 + vec3<f32>(cos(rbA) * 0.9, 3.1, -3.5);
      let q2 = heart + vec3<f32>(sin(rbA) * 1.1, 1.1 + h2 * 1.2, 1.2);
      let q3 = position.xyz + vec3<f32>(0.0, 0.0, 0.05);
      let fs = fract(h1 + rbFeed * 2.6);
      let fOn = smoothstep(0.0, 0.08, rbFeed) * (1.0 - smoothstep(0.92, 1.0, rbFeed)) * sin(fs * 3.14159);
      let fc = rbBez(q0, q1, q2, q3, fs);
      let s = clamp(rbHead - h1 * rbLen * 1.7, 0.0, 1.0);
      let pc = rbBez(p0, p1, p2, p3, s) + vec3<f32>(0.0, max(rbTau - 1.7, 0.0) * (0.25 + 0.35 * h3), 0.0);
      let pOn = smoothstep(0.15, 0.45, rbTau) * (1.0 - smoothstep(2.1 + h3 * 0.6, 3.2, rbTau));
      let inPay = step(0.001, rbTau);
      let ph = h2 * 6.2831853 + (rbTau + rbFeed * 3.4) * 3.6;
      let orb = (rbRight * cos(ph) + rbUp * sin(ph)) * (0.06 + 0.22 * h3);
      let cc = mix(fc, pc, inPay) + orb;
      let sz = 0.036 + 0.05 * h2;
      p = cc + (rbRight * normal.x + rbUp * normal.y) * sz;
      output.vRb = vec4<f32>(normal.x, normal.y, mix(fOn, pOn, inPay) * material.rbT.z, 1.0);
    }
    position = vec4<f32>(p, 1.0);
  }
`,
    },
    fragment: {
      material: /* wgsl */ `
  {
    let rbInk = 1.0 - step(0.5, inkMaskAt(input.vPosition));
    let m = input.vRb;
    var rgb = vec3<f32>(0.0);
    var al = 0.0;
    if (m.w < 0.5) {
      let v = abs(m.x);
      let core = (1.0 - smoothstep(0.3, 0.52, v)) * m.z;
      let edge = smoothstep(0.4, 0.58, v) * (1.0 - smoothstep(0.82, 1.0, v)) * m.z * 0.85;
      let head = min(1.15 + 0.55 * smoothstep(0.65, 1.0, m.y), 1.65);
      rgb = vec3<f32>(1.0, 0.72, 0.16) * head * core + vec3<f32>(0.015, 0.016, 0.05) * edge * (1.0 - core);
      al = max(core, edge);
    } else {
      let r = length(m.xy);
      let k = exp(-r * r * 3.0) * (1.0 - smoothstep(0.75, 1.0, r)) * m.z;
      rgb = vec3<f32>(1.0, 0.78, 0.25) * (1.55 * k);
      al = k * 0.65;
    }
    albedo = rgb * rbInk;
    alpha = al * rbInk;
  }
`,
    },
  },
};

const ambientMoteBit: ShaderBit = {
  name: 'vaultAmbientMotes',
  bindings: { material: { vmP: 'vec4<f32>' } }, // (lookTime, alphaGain, rotundaZ, 0)
  interStage: { vVm: 'vec4<f32>' },
  gpu: {
    header: /* wgsl */ `
fn vmHash(n: f32) -> f32 {
  return fract(sin(n * 79.13 + 193.7) * 43758.5453);
}
`,
    vertex: {
      beforeTransform: /* wgsl */ `
  {
    let vmT = material.vmP.x;
    let seed = normal.z;
    let h1 = vmHash(seed);
    let h2 = vmHash(seed + 1.37);
    let h3 = vmHash(seed + 2.91);
    let h4 = vmHash(seed + 5.13);
    let ang = h1 * 6.2831853 + vmT * (0.04 + 0.06 * h4);
    let rad = mix(0.6, 5.4, sqrt(h2));
    let yLoop = fract(h3 + vmT * (0.018 + 0.024 * h4)) * 9.8 + 0.4;
    let c = vec3<f32>(cos(ang) * rad, yLoop, material.vmP.z + sin(ang) * rad);
    let vm = camera.uViewMatrix;
    let right = normalize(vec3<f32>(vm[0][0], vm[1][0], vm[2][0]));
    let up = normalize(vec3<f32>(vm[0][1], vm[1][1], vm[2][1]));
    let sz = mix(0.022, 0.048, h4);
    let pulse = 0.55 + 0.45 * sin(vmT * (1.2 + h1) + seed);
    let edgeFade = smoothstep(0.4, 1.4, yLoop) * (1.0 - smoothstep(8.2, 10.2, yLoop));
    position = vec4<f32>(c + (right * normal.x + up * normal.y) * sz, 1.0);
    output.vVm = vec4<f32>(normal.x, normal.y, pulse * edgeFade * material.vmP.y, h2);
  }
`,
    },
    fragment: {
      material: /* wgsl */ `
  {
    let ink = 1.0 - step(0.5, inkMaskAt(input.vPosition));
    let r = length(input.vVm.xy);
    let g = exp(-r * r * 3.4) * (1.0 - smoothstep(0.75, 1.0, r)) * input.vVm.z;
    let col = mix(vec3<f32>(1.0, 0.72, 0.22), vec3<f32>(1.0, 0.90, 0.55), input.vVm.w);
    albedo = col * (1.4 * g * ink);
    alpha = g * 0.55 * ink;
  }
`,
    },
  },
};

export interface RuneRibbons {
  mesh: Mesh3D;
  /** payoff clock (s, < 0 = off), feed 0..1 (< 0 = off) */
  set(tau: number, feed: number): void;
}

export function buildRuneRibbons(
  parent: Container3D,
  anchors: [number, number, number][],
  chest: [number, number, number],
  heartCenter: [number, number, number] = [0, 2.75, -16.8],
): RuneRibbons {
  const b = new MeshBuilder();
  const SEG = 48;
  // Spawn 12 ribbons (2 per glyph anchor) + 276 swirling golden motes
  const totalRibbons = 12;
  for (let k = 0; k < totalRibbons; k++) {
    const a = anchors[k % anchors.length];
    const row: number[][] = [[], []];
    for (let i = 0; i <= SEG; i++) {
      const u = i / SEG;
      row[0].push(b.vertex(a, [u, -1, k], [0, 0]));
      row[1].push(b.vertex(a, [u, 1, k], [0, 0]));
    }
    for (let i = 0; i < SEG; i++) b.quad(row[0][i], row[0][i + 1], row[1][i + 1], row[1][i]);
    for (let j = 0; j < 23; j++) {
      const seed = 11.3 + (k * 23 + j) * 1.618;
      const v = [
        b.vertex(a, [-1, -1, k], [1, seed]),
        b.vertex(a, [1, -1, k], [1, seed]),
        b.vertex(a, [1, 1, k], [1, seed]),
        b.vertex(a, [-1, 1, k], [1, seed]),
      ];
      b.quad(v[0], v[1], v[2], v[3]);
    }
  }
  const vLo = b.vertex([-9, -1, -24], [0, 0, 0], [0, 0]);
  const vHi = b.vertex([9, 12, 9], [0, 0, 0], [0, 0]);
  b.triangle(vLo, vLo, vHi);

  const mat = new FlatMaterial({
    alphaMode: 'blend',
    doubleSided: true,
    fog: false,
    extraBits: [inkMaskBit, runeRibbonBit],
    label: 'rune-ribbons',
  });
  mat.state.depthMask = false;
  mat.data.rbT = [-1, -1, 1, 0];
  mat.data.rbChest = [chest[0], chest[1], chest[2], 0];
  mat.data.rbHeart = [heartCenter[0], heartCenter[1], heartCenter[2], 0];
  registerInkMaskMaterial(mat);
  const mesh = new Mesh3D({
    geometry: b.toGeometry({ colors: false, quantizeNormals: false }),
    material: mat,
    castShadow: false,
    label: 'rune-ribbons',
    parent,
  });
  mesh.visible = false;
  return {
    mesh,
    set(tau, feed) {
      const on = (tau >= 0 && tau < 3.4) || (feed > 0 && feed < 1);
      mesh.visible = on;
      if (!on) return;
      mat.data.rbT = [tau, Math.max(0, Math.min(1, feed)), 1, 0];
    },
  };
}

export interface VaultAmbientMotes {
  mesh: Mesh3D;
  setWeight(w: number): void;
}

export function buildVaultAmbientMotes(parent: Container3D, rotundaZ = -16.8): VaultAmbientMotes {
  const b = new MeshBuilder();
  const count = 180;
  for (let i = 0; i < count; i++) {
    const seed = 41.7 + i * 2.137;
    const v = [
      b.vertex([0, 0, 0], [-1, -1, seed], [0, 0]),
      b.vertex([0, 0, 0], [1, -1, seed], [0, 0]),
      b.vertex([0, 0, 0], [1, 1, seed], [0, 0]),
      b.vertex([0, 0, 0], [-1, 1, seed], [0, 0]),
    ];
    b.quad(v[0], v[1], v[2], v[3]);
  }
  const vLo = b.vertex([-7, 0, rotundaZ - 7], [0, 0, 0], [0, 0]);
  const vHi = b.vertex([7, 12, rotundaZ + 7], [0, 0, 0], [0, 0]);
  b.triangle(vLo, vLo, vHi);

  const mat = new FlatMaterial({
    alphaMode: 'blend',
    doubleSided: true,
    fog: false,
    extraBits: [inkMaskBit, ambientMoteBit],
    label: 'vault-ambient-motes',
  });
  mat.state.depthMask = false;
  mat.data.vmP = [0, 0, rotundaZ, 0];
  registerInkMaskMaterial(mat);
  const mesh = new Mesh3D({
    geometry: b.toGeometry({ colors: false, quantizeNormals: false }),
    material: mat,
    castShadow: false,
    label: 'vault-ambient-motes',
    parent,
  });
  mesh.visible = false;
  let weight = 0;
  registerLookTicker((time) => {
    const p = mat.data.vmP as Float32Array;
    p[0] = time;
    p[1] = weight;
    mat.update();
  });
  return {
    mesh,
    setWeight(w: number) {
      weight = Math.max(0, Math.min(1, w));
      mesh.visible = weight > 0.01;
      (mat.data.vmP as Float32Array)[1] = weight;
      mat.update();
    },
  };
}
