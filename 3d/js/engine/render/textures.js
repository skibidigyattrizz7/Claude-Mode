// Procedural CanvasTexture helpers for the renderer (pitch, ball, net, kits, ads, labels).
import * as THREE from '../../../vendor/three.module.min.js';
import { PITCH, BOX, SIX, PEN_SPOT, CIRCLE_R, GOAL } from '../core/constants.js';

export function makeCanvas(w, h) {
  const c = document.createElement('canvas');
  c.width = w; c.height = h;
  return c;
}

export function canvasTex(canvas, { srgb = true, repeat = false, aniso = 1, mips = true } = {}) {
  const t = new THREE.CanvasTexture(canvas);
  if (srgb) t.colorSpace = THREE.SRGBColorSpace;
  if (repeat) t.wrapS = t.wrapT = THREE.RepeatWrapping;
  t.anisotropy = aniso;
  if (!mips) { t.generateMipmaps = false; t.minFilter = THREE.LinearFilter; }
  return t;
}

// Deterministic small hash noise
function hash2(x, y) {
  let h = (x * 374761393 + y * 668265263) | 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}
function valueNoise(x, y) {
  const xi = Math.floor(x), yi = Math.floor(y);
  const xf = x - xi, yf = y - yi;
  const u = xf * xf * (3 - 2 * xf), v = yf * yf * (3 - 2 * yf);
  const a = hash2(xi, yi), b = hash2(xi + 1, yi), c = hash2(xi, yi + 1), d = hash2(xi + 1, yi + 1);
  return a + (b - a) * u + (c - a) * v + (a - b - c + d) * u * v;
}

export const PITCH_MARGIN = 9; // metres of textured grass beyond the lines

// Big pitch texture: mowed stripes + grass noise + all markings.
// Canvas covers x: -HL-M..HL+M (width), z: -HW-M..HW+M (height)
export function pitchTexture(size, aniso) {
  const M = PITCH_MARGIN;
  const LW = PITCH.L + 2 * M, LH = PITCH.W + 2 * M;
  const W = size, H = Math.round(size * LH / LW);
  const ppm = W / LW;
  const cv = makeCanvas(W, H);
  const g = cv.getContext('2d');
  // low-frequency layer (stripes, patches, wear) computed at 1/4 resolution and upscaled smoothly
  const DS = 4, w4 = Math.ceil(W / DS), h4 = Math.ceil(H / DS), ppm4 = ppm / DS;
  const lo = makeCanvas(w4, h4), lg = lo.getContext('2d');
  const img = lg.createImageData(w4, h4);
  const d = img.data;
  const stripeW = PITCH.L / 18; // 18 stripes between goal lines
  const light = [86, 150, 58], dark = [70, 128, 46];
  for (let py = 0; py < h4; py++) {
    const zm = (py + 0.5) / ppm4 - LH / 2;
    for (let px = 0; px < w4; px++) {
      const xm = (px + 0.5) / ppm4 - LW / 2;
      const s = Math.floor((xm + PITCH.HL) / stripeW);
      const cz = Math.floor((zm + PITCH.HW) / (PITCH.W / 10));
      const chk = ((s + cz) & 1) ? 0.016 : -0.016;
      const base = (s & 1) ? light : dark;
      const n1 = valueNoise(xm * 0.35, zm * 0.35) - 0.5;
      const n2 = valueNoise(xm * 3.1, zm * 3.1) - 0.5;
      const k = 1 + n1 * 0.12 + n2 * 0.07 + chk;
      const gx = PITCH.HL - Math.abs(xm), gz = Math.abs(zm);
      let wear = 0;
      if (gx > -1 && gx < 7 && gz < 7) wear = Math.max(0, 1 - Math.hypot(Math.max(0, gx - 1.5) / 5.5, gz / 7)) * 0.35;
      const o = (py * w4 + px) * 4;
      d[o] = Math.min(255, base[0] * k + wear * 40);
      d[o + 1] = Math.min(255, base[1] * k * (1 - wear * 0.3));
      d[o + 2] = Math.min(255, base[2] * k + wear * 10);
      d[o + 3] = 255;
    }
  }
  lg.putImageData(img, 0, 0);
  g.imageSmoothingEnabled = true;
  g.imageSmoothingQuality = 'high';
  g.drawImage(lo, 0, 0, W, H);
  // pitch wear: scuffed, slightly browner patches at both goalmouths, penalty spots and the centre spot
  {
    const patch = (xm, zm, rx, rz, a) => {
      g.save(); g.translate((xm + LW / 2) * ppm, (zm + LH / 2) * ppm); g.scale(rx * ppm, rz * ppm);
      const gr = g.createRadialGradient(0, 0, 0, 0, 0, 1);
      gr.addColorStop(0, `rgba(78,66,34,${a})`); gr.addColorStop(0.55, `rgba(70,76,34,${a * 0.55})`); gr.addColorStop(1, 'rgba(70,90,36,0)');
      g.fillStyle = gr; g.beginPath(); g.arc(0, 0, 1, 0, Math.PI * 2); g.fill(); g.restore();
    };
    for (const sgn of [-1, 1]) {
      patch(sgn * (PITCH.HL - 2.2), 0, 5.2, 6.5, 0.5);
      patch(sgn * (PITCH.HL - 1.0), 0, 2.6, 3.6, 0.35);
      patch(sgn * (PITCH.HL - PEN_SPOT), 0, 1.3, 1.1, 0.3);
    }
    patch(0, 0, 2.2, 2.2, 0.28);
  }
  // fine grass-blade noise: tiled pattern blended on top
  const NS = 128, nc = makeCanvas(NS, NS), ng = nc.getContext('2d');
  const nimg = ng.createImageData(NS, NS);
  for (let i = 0; i < NS * NS; i++) {
    const v = hash2(i % NS, (i / NS) | 0);
    const c = v < 0.5 ? 0 : 255;
    nimg.data[i * 4] = c; nimg.data[i * 4 + 1] = c; nimg.data[i * 4 + 2] = c; nimg.data[i * 4 + 3] = Math.abs(v - 0.5) * 2 * 255;
  }
  ng.putImageData(nimg, 0, 0);
  g.globalAlpha = 0.09;
  g.fillStyle = g.createPattern(nc, 'repeat');
  g.fillRect(0, 0, W, H);
  g.globalAlpha = 1;
  // markings
  const X = (xm) => (xm + LW / 2) * ppm;
  const Z = (zm) => (zm + LH / 2) * ppm;
  g.strokeStyle = 'rgba(245,248,240,0.93)';
  g.fillStyle = 'rgba(245,248,240,0.93)';
  g.lineWidth = 0.12 * ppm;
  g.lineJoin = 'miter';
  const HL = PITCH.HL, HW = PITCH.HW;
  const rect = (x0, z0, x1, z1) => { g.strokeRect(X(x0), Z(z0), X(x1) - X(x0), Z(z1) - Z(z0)); };
  // outer lines drawn inward (line width belongs to the pitch)
  const e = 0.06;
  rect(-HL + e, -HW + e, HL - e, HW - e);
  g.beginPath(); g.moveTo(X(0), Z(-HW + e)); g.lineTo(X(0), Z(HW - e)); g.stroke();
  g.beginPath(); g.arc(X(0), Z(0), CIRCLE_R * ppm, 0, Math.PI * 2); g.stroke();
  const spot = (x, z, r) => { g.beginPath(); g.arc(X(x), Z(z), r * ppm, 0, Math.PI * 2); g.fill(); };
  spot(0, 0, 0.16);
  for (const sgn of [-1, 1]) {
    const gl = sgn * (HL - e);
    // penalty box
    rect(Math.min(gl, gl - sgn * BOX.DEPTH), -BOX.HW, Math.max(gl, gl - sgn * BOX.DEPTH), BOX.HW);
    rect(Math.min(gl, gl - sgn * SIX.DEPTH), -SIX.HW, Math.max(gl, gl - sgn * SIX.DEPTH), SIX.HW);
    const px = sgn * (HL - PEN_SPOT);
    spot(px, 0, 0.14);
    // D arc: part of circle r=9.15 around penalty spot outside the box
    const bx = sgn * (HL - BOX.DEPTH);
    const a = Math.acos((Math.abs(bx - px)) / CIRCLE_R);
    g.beginPath();
    if (sgn > 0) g.arc(X(px), Z(0), CIRCLE_R * ppm, Math.PI - a, Math.PI + a);
    else g.arc(X(px), Z(0), CIRCLE_R * ppm, -a, a);
    g.stroke();
    // corner arcs r=1
    for (const zs of [-1, 1]) {
      g.beginPath();
      const cx = X(sgn * HL), cz = Z(zs * HW);
      const a0 = sgn > 0 ? (zs > 0 ? Math.PI : Math.PI / 2) : (zs > 0 ? -Math.PI / 2 : 0);
      g.arc(cx, cz, 1 * ppm, a0, a0 + Math.PI / 2);
      g.stroke();
      // 9.15 m corner marks off the pitch
      g.beginPath();
      g.moveTo(X(sgn * (HL - 9.15)), Z(zs * (HW + 0.3))); g.lineTo(X(sgn * (HL - 9.15)), Z(zs * (HW + 0.8)));
      g.moveTo(X(sgn * (HL + 0.3)), Z(zs * (HW - 9.15))); g.lineTo(X(sgn * (HL + 0.8)), Z(zs * (HW - 9.15)));
      g.stroke();
    }
  }
  const tex = canvasTex(cv, { aniso });
  tex.userData = { LW, LH };
  return tex;
}

// Tileable grey grass-blade detail (mean ~0.5), multiplied over the pitch close to the camera so
// the grass doesn't turn to smooth paint up close. Wraps because the noise is hashed mod size.
export function grassDetailTexture(aniso = 4) {
  const S = 256, cv = makeCanvas(S, S), g = cv.getContext('2d');
  const img = g.createImageData(S, S), d = img.data;
  const wrapN = (x, y, f) => valueNoise((x % (S / f)) * 1 + 0, (y % (S / f)) * 1 + 0);
  for (let y = 0; y < S; y++) for (let x = 0; x < S; x++) {
    // blades: fine noise stretched along y, plus mid clumps; both periodic over S
    const blade = hash2(x, (y >> 3) & 31) * 0.55 + hash2(x >> 1, y) * 0.45;
    const clump = (hash2((x >> 4) & 15, (y >> 4) & 15) - 0.5) * 0.5;
    const v = Math.max(0, Math.min(1, 0.5 + (blade - 0.5) * 0.55 + clump * 0.4));
    const o = (y * S + x) * 4, c = v * 255;
    d[o] = d[o + 1] = d[o + 2] = c; d[o + 3] = 255;
  }
  void wrapN;
  g.putImageData(img, 0, 0);
  return canvasTex(cv, { srgb: false, repeat: true, aniso });
}

// Tiled rough grass / apron texture for the surround
export function apronTexture() {
  const S = 256, cv = makeCanvas(S, S), g = cv.getContext('2d');
  const img = g.createImageData(S, S), d = img.data;
  for (let y = 0; y < S; y++) for (let x = 0; x < S; x++) {
    const n = hash2(x, y) * 0.18 + valueNoise(x / 16, y / 16) * 0.15;
    const o = (y * S + x) * 4;
    d[o] = 58 * (0.9 + n); d[o + 1] = 104 * (0.9 + n); d[o + 2] = 44 * (0.9 + n); d[o + 3] = 255;
  }
  g.putImageData(img, 0, 0);
  return canvasTex(cv, { repeat: true, aniso: 4 });
}

// Classic truncated-icosahedron football pattern (equirectangular).
export function ballTexture() {
  const W = 512, H = 256, cv = makeCanvas(W, H), g = cv.getContext('2d');
  const img = g.createImageData(W, H), d = img.data;
  const t = (1 + Math.sqrt(5)) / 2;
  const iv = [[-1, t, 0], [1, t, 0], [-1, -t, 0], [1, -t, 0], [0, -1, t], [0, 1, t], [0, -1, -t], [0, 1, -t], [t, 0, -1], [t, 0, 1], [-t, 0, -1], [-t, 0, 1]]
    .map(([x, y, z]) => { const l = Math.hypot(x, y, z); return [x / l, y / l, z / l]; });
  const faces = [[0, 11, 5], [0, 5, 1], [0, 1, 7], [0, 7, 10], [0, 10, 11], [1, 5, 9], [5, 11, 4], [11, 10, 2], [10, 7, 6], [7, 1, 8],
    [3, 9, 4], [3, 4, 2], [3, 2, 6], [3, 6, 8], [3, 8, 9], [4, 9, 5], [2, 4, 11], [6, 2, 10], [8, 6, 7], [9, 8, 1]];
  const fc = faces.map(([a, b, c]) => { const x = iv[a][0] + iv[b][0] + iv[c][0], y = iv[a][1] + iv[b][1] + iv[c][1], z = iv[a][2] + iv[b][2] + iv[c][2]; const l = Math.hypot(x, y, z); return [x / l, y / l, z / l]; });
  const centres = iv.map((v) => [...v, 1]).concat(fc.map((v) => [...v, 0]));
  for (let py = 0; py < H; py++) {
    const lat = (0.5 - (py + 0.5) / H) * Math.PI;
    for (let px = 0; px < W; px++) {
      const lon = ((px + 0.5) / W) * Math.PI * 2;
      // match THREE.SphereGeometry mapping
      const x = -Math.cos(lon) * Math.cos(lat), y = Math.sin(lat), z = Math.sin(lon) * Math.cos(lat);
      let b1 = -2, b2 = -2, k1 = 0;
      for (const c of centres) {
        const dd = c[0] * x + c[1] * y + c[2] * z;
        if (dd > b1) { b2 = b1; b1 = dd; k1 = c[3]; } else if (dd > b2) b2 = dd;
      }
      const seam = b1 - b2 < 0.012;
      let col = k1 ? 22 : 246;
      if (seam) col = k1 ? 40 : 150;
      const o = (py * W + px) * 4;
      d[o] = col; d[o + 1] = col; d[o + 2] = col + (k1 ? 0 : 2); d[o + 3] = 255;
    }
  }
  g.putImageData(img, 0, 0);
  return canvasTex(cv, { aniso: 4 });
}

export function netTexture() {
  const S = 64, cv = makeCanvas(S, S), g = cv.getContext('2d');
  g.clearRect(0, 0, S, S);
  g.strokeStyle = 'rgba(255,255,255,0.95)';
  g.lineWidth = 5;
  // diamond-ish square mesh
  g.beginPath();
  g.moveTo(0, 0); g.lineTo(S, S); g.moveTo(S, 0); g.lineTo(0, S);
  g.stroke();
  const t = canvasTex(cv, { repeat: true, aniso: 4 });
  return t;
}

export function radialTexture(inner = 'rgba(0,0,0,0.55)', outer = 'rgba(0,0,0,0)', S = 128) {
  const cv = makeCanvas(S, S), g = cv.getContext('2d');
  const gr = g.createRadialGradient(S / 2, S / 2, 0, S / 2, S / 2, S / 2);
  gr.addColorStop(0, inner); gr.addColorStop(1, outer);
  g.fillStyle = gr; g.fillRect(0, 0, S, S);
  return canvasTex(cv, {});
}

export function ringTexture(color = '#ffffff', S = 256) {
  const cv = makeCanvas(S, S), g = cv.getContext('2d');
  g.strokeStyle = color; g.lineWidth = S * 0.07;
  g.beginPath(); g.arc(S / 2, S / 2, S * 0.4, 0, Math.PI * 2); g.stroke();
  g.lineWidth = S * 0.025; g.globalAlpha = 0.6;
  g.beginPath(); g.arc(S / 2, S / 2, S * 0.28, 0, Math.PI * 2); g.stroke();
  return canvasTex(cv, {});
}

// Shirt (torso) texture: kit colours + back number/name, small front number & crest.
// THREE.CylinderGeometry: u=0 -> +z (front), u=0.25 -> +x (player's left), u=0.5 -> back.
export function shirtTexture(kit, number, name, opts = {}) {
  const W = 512, H = 256, cv = makeCanvas(W, H), g = cv.getContext('2d');
  g.fillStyle = kit.primary; g.fillRect(0, 0, W, H);
  const pattern = opts.pattern || 'plain';
  if (pattern === 'stripes') { // vertical stripes, wrapping the whole torso
    g.fillStyle = kit.secondary;
    for (let i = 0; i < 16; i += 2) g.fillRect(i * W / 16, 0, W / 16, H);
  } else if (pattern === 'hoops') { // horizontal hooped bands (Celtic-style)
    g.fillStyle = kit.secondary;
    const bands = 5;
    for (let i = 1; i < bands; i += 2) g.fillRect(0, i * H / bands, W, H / bands);
  } else if (pattern === 'halves') { // left/right half in the secondary colour
    g.fillStyle = kit.secondary;
    g.fillRect(W * 0.5, 0, W * 0.5, H);
  } else if (pattern === 'pinstripes') { // fine vertical pinstripes
    g.fillStyle = kit.secondary;
    for (let x = 0; x < W; x += 10) g.fillRect(x, 0, 3, H);
  } else if (pattern === 'sash') { // diagonal sash wrapping the torso
    g.save();
    g.fillStyle = kit.secondary;
    g.translate(W * 0.5, H * 0.5);
    g.rotate(0.55);
    g.fillRect(-W * 0.9, -H * 0.16, W * 1.8, H * 0.3);
    g.restore();
  } else if (pattern === 'fade') { // vertical gradient fade primary -> secondary
    const grd = g.createLinearGradient(0, 0, 0, H);
    grd.addColorStop(0, kit.primary); grd.addColorStop(1, kit.secondary);
    g.fillStyle = grd; g.fillRect(0, 0, W, H);
  } else if (pattern === 'chevron') { // repeated chevrons across the chest
    g.fillStyle = kit.secondary;
    const step = W / 8;
    for (let i = -1; i < 9; i++) {
      const x = i * step;
      g.beginPath();
      g.moveTo(x, H * 0.15); g.lineTo(x + step * 0.5, H * 0.45); g.lineTo(x + step, H * 0.15);
      g.lineTo(x + step, H * 0.28); g.lineTo(x + step * 0.5, H * 0.58); g.lineTo(x, H * 0.28);
      g.closePath(); g.fill();
    }
  }
  // side panels
  g.fillStyle = kit.secondary; g.globalAlpha = 0.85;
  g.fillRect(W * 0.235, 0, W * 0.03, H); g.fillRect(W * 0.735, 0, W * 0.03, H);
  g.globalAlpha = 1;
  // collar trim
  g.fillStyle = kit.secondary; g.fillRect(0, 0, W, H * 0.045);
  // cloth shading baked into the texture (no extra shader cost): vertical drape, folds under the
  // shoulders / armpits / at the waist, and a faint knit weave. u wraps the torso (0/1 = front).
  const gr = g.createLinearGradient(0, 0, 0, H);
  gr.addColorStop(0, 'rgba(255,255,255,0.07)'); gr.addColorStop(0.5, 'rgba(0,0,0,0.02)'); gr.addColorStop(1, 'rgba(0,0,0,0.14)');
  g.fillStyle = gr; g.fillRect(0, 0, W, H);
  {
    let s = 7;
    const r = () => { s = (s * 16807) % 2147483647; return s / 2147483647; };
    // shoulder yoke: lighter band on top, soft crease below it, left and right (u ~ 0.25 / 0.75)
    for (const cx of [0.25, 0.75]) {
      const gx = g.createRadialGradient(W * cx, H * 0.2, 2, W * cx, H * 0.2, W * 0.12);
      gx.addColorStop(0, 'rgba(0,0,0,0.20)'); gx.addColorStop(1, 'rgba(0,0,0,0)');
      g.fillStyle = gx; g.fillRect(W * (cx - 0.13), H * 0.05, W * 0.26, H * 0.34);
    }
    // diagonal drape folds from the arm pits toward the waist (alternating dark / light, wide + soft)
    for (let i = 0; i < 14; i++) {
      const u = (i + r() * 0.6) / 14, dir = (u % 0.5) < 0.25 ? 1 : -1;
      const x0 = W * u, y0 = H * (0.2 + r() * 0.15), len = H * (0.3 + r() * 0.35);
      const grd = g.createLinearGradient(x0 - 9, 0, x0 + 9, 0);
      const dark = i & 1;
      grd.addColorStop(0, 'rgba(0,0,0,0)'); grd.addColorStop(0.5, dark ? 'rgba(0,0,0,0.12)' : 'rgba(255,255,255,0.08)'); grd.addColorStop(1, 'rgba(0,0,0,0)');
      g.save(); g.translate(x0, y0); g.rotate(dir * 0.18); g.fillStyle = grd; g.fillRect(-9, 0, 18, len); g.restore();
    }
    // waist gather: soft dark band + short horizontal wrinkles above the hem
    const gw = g.createLinearGradient(0, H * 0.72, 0, H);
    gw.addColorStop(0, 'rgba(0,0,0,0)'); gw.addColorStop(0.55, 'rgba(0,0,0,0.12)'); gw.addColorStop(1, 'rgba(0,0,0,0.2)');
    g.fillStyle = gw; g.fillRect(0, H * 0.72, W, H * 0.28);
    g.strokeStyle = 'rgba(0,0,0,0.10)'; g.lineWidth = 2;
    for (let i = 0; i < 26; i++) {
      const x = r() * W, y = H * (0.8 + r() * 0.14), l = 14 + r() * 22;
      g.beginPath(); g.moveTo(x, y); g.quadraticCurveTo(x + l / 2, y + 3, x + l, y - 1); g.stroke();
    }
    // faint knit weave
    g.fillStyle = 'rgba(0,0,0,0.035)';
    for (let y = 0; y < H; y += 4) g.fillRect(0, y, W, 1);
  }
  const numStr = String(number ?? '');
  const outline = contrastOutline(kit.number, kit.primary);
  // contrasting halo so numbers read at broadcast distance: wide outline, then fill
  const halo = (a) => (a === 'rgba(0,0,0,0.25)' ? 'rgba(0,0,0,0.55)' : a);
  const bigNum = (txt, x, y, px, lw) => {
    g.font = `bold ${px}px "Arial Black", Impact, Arial, sans-serif`;
    g.lineJoin = 'round'; g.lineWidth = lw; g.strokeStyle = halo(outline);
    g.strokeText(txt, x, y);
    g.fillStyle = kit.number; g.fillText(txt, x, y);
  };
  g.textAlign = 'center'; g.textBaseline = 'middle';
  // back number (large) + name
  bigNum(numStr, W * 0.5, H * 0.6, H * 0.62, 11);
  const surname = String(name || '').split(/[\s.]+/).filter(Boolean).pop() || '';
  g.font = `bold ${H * 0.14}px Arial, sans-serif`;
  const nm = surname.toUpperCase();
  const tw = g.measureText(nm).width;
  const maxW = W * 0.27;
  g.save(); g.translate(W * 0.5, H * 0.2); if (tw > maxW) g.scale(maxW / tw, 1);
  g.lineJoin = 'round'; g.lineWidth = 5; g.strokeStyle = halo(outline); g.strokeText(nm, 0, 0);
  g.fillStyle = kit.number; g.fillText(nm, 0, 0); g.restore();
  // front: bigger number on the right chest (player's right = -x => u ~ 0.92), crest on the left chest
  bigNum(numStr, W * 0.925, H * 0.36, H * 0.24, 7);
  g.fillStyle = kit.secondary;
  g.beginPath(); g.moveTo(W * 0.06, H * 0.22); g.lineTo(W * 0.1, H * 0.22); g.lineTo(W * 0.1, H * 0.34); g.lineTo(W * 0.08, H * 0.4); g.lineTo(W * 0.06, H * 0.34); g.closePath(); g.fill();
  const t = canvasTex(cv, { aniso: 4 });
  return t;
}

function lum(hex) {
  const c = new THREE.Color(hex);
  return 0.2126 * c.r + 0.7152 * c.g + 0.0722 * c.b;
}
function contrastOutline(fg, bg) {
  const a = lum(fg), b = lum(bg);
  if (Math.abs(a - b) > 0.35) return 'rgba(0,0,0,0.25)';
  return a > 0.5 ? 'rgba(0,0,0,0.85)' : 'rgba(255,255,255,0.85)';
}
export function luminance(hex) { return lum(hex); }

export function labelTexture(text, { color = '#fff', bg = 'rgba(10,14,24,0.72)', accent = '#3aa0ff', w = 512, h = 128 } = {}) {
  const cv = makeCanvas(w, h), g = cv.getContext('2d');
  g.clearRect(0, 0, w, h);
  g.font = `bold ${h * 0.46}px Arial, sans-serif`;
  const tw = Math.min(w - 20, g.measureText(text).width + h * 0.6);
  const x0 = (w - tw) / 2;
  g.fillStyle = bg;
  roundRect(g, x0, h * 0.14, tw, h * 0.66, h * 0.16); g.fill();
  g.fillStyle = accent; g.fillRect(x0 + h * 0.1, h * 0.72, tw - h * 0.2, h * 0.06);
  g.fillStyle = color; g.textAlign = 'center'; g.textBaseline = 'middle';
  g.fillText(text, w / 2, h * 0.46, tw - h * 0.3);
  return canvasTex(cv, { mips: false });
}

export function roundRect(g, x, y, w, h, r) {
  g.beginPath();
  g.moveTo(x + r, y); g.lineTo(x + w - r, y); g.quadraticCurveTo(x + w, y, x + w, y + r);
  g.lineTo(x + w, y + h - r); g.quadraticCurveTo(x + w, y + h, x + w - r, y + h);
  g.lineTo(x + r, y + h); g.quadraticCurveTo(x, y + h, x, y + h - r);
  g.lineTo(x, y + r); g.quadraticCurveTo(x, y, x + r, y); g.closePath();
}

export const SPONSORS = [
  { t: 'PITCHSIDE 3D', bg: '#0b1d3a', fg: '#ffffff', ac: '#35c3ff' },
  { t: 'VOLTRA ENERGY', bg: '#ffcc00', fg: '#111111', ac: '#111111' },
  { t: 'NORDIX BANK', bg: '#0a5c36', fg: '#ffffff', ac: '#8fffc1' },
  { t: 'AEROFIZZ', bg: '#e21b3c', fg: '#ffffff', ac: '#ffd1d9' },
  { t: 'KITEWAY AIR', bg: '#1b2a8f', fg: '#ffffff', ac: '#ff9f1a' },
  { t: 'SOLACE MOBILE', bg: '#6a1b9a', fg: '#ffffff', ac: '#f3c1ff' },
  { t: 'ORBITA WATCHES', bg: '#111111', fg: '#e8c872', ac: '#e8c872' },
  { t: 'GREENLINE', bg: '#8bc34a', fg: '#0d2b00', ac: '#0d2b00' },
  { t: 'PIXELFORGE', bg: '#ff6f00', fg: '#ffffff', ac: '#222' },
  { t: 'TERRA TYRES', bg: '#222831', fg: '#ffd369', ac: '#ffd369' },
];

// LED board strip: sequence of sponsor panels; tiled horizontally.
export function adStripTexture(offset = 0, panelW = 512, H = 64, count = 8) {
  const cv = makeCanvas(panelW * count, H), g = cv.getContext('2d');
  for (let i = 0; i < count; i++) {
    const s = SPONSORS[(i + offset) % SPONSORS.length];
    const x = i * panelW;
    g.fillStyle = s.bg; g.fillRect(x, 0, panelW, H);
    g.fillStyle = s.ac; g.fillRect(x, H - 5, panelW, 5);
    g.fillStyle = s.fg; g.textAlign = 'center'; g.textBaseline = 'middle';
    g.font = `italic bold ${H * 0.58}px Arial, sans-serif`;
    g.fillText(s.t, x + panelW / 2, H * 0.48, panelW - 30);
    // LED pixel grid hint
    g.fillStyle = 'rgba(0,0,0,0.12)';
    for (let yy = 0; yy < H; yy += 4) g.fillRect(x, yy, panelW, 1);
  }
  const t = canvasTex(cv, { repeat: true, aniso: 8 });
  t.wrapT = THREE.ClampToEdgeWrapping;
  return t;
}

export function skyTexture(night) {
  // equirect-ish dome: vertical gradient plus painted soft clouds (day) / faint haze bands (night)
  const W = 1024, H = 512, cv = makeCanvas(W, H), g = cv.getContext('2d');
  const gr = g.createLinearGradient(0, 0, 0, H);
  if (night) {
    gr.addColorStop(0, '#02040b'); gr.addColorStop(0.45, '#070d1f'); gr.addColorStop(0.5, '#1b2440'); gr.addColorStop(0.53, '#34405e'); gr.addColorStop(1, '#0b0f18');
  } else {
    gr.addColorStop(0, '#2a66b8'); gr.addColorStop(0.3, '#4f91d6'); gr.addColorStop(0.44, '#9cc6ec'); gr.addColorStop(0.5, '#d6e6f2'); gr.addColorStop(0.53, '#e8eef2'); gr.addColorStop(1, '#8a9aa6');
  }
  g.fillStyle = gr; g.fillRect(0, 0, W, H);
  let sd = night ? 7 : 11;
  const r = () => { sd = (Math.imul(sd, 1664525) + 1013904223) >>> 0; return sd / 4294967296; };
  const blob = (x, y, rx, ry, rgb, a) => {
    for (const ox of [-W, 0, W]) {
      const gg = g.createRadialGradient(x + ox, y, 0, x + ox, y, rx);
      gg.addColorStop(0, `rgba(${rgb},${a})`); gg.addColorStop(1, `rgba(${rgb},0)`);
      g.save(); g.translate(0, y); g.scale(1, ry / rx); g.translate(0, -y);
      g.fillStyle = gg; g.fillRect(x + ox - rx, y - rx, rx * 2, rx * 2); g.restore();
    }
  };
  if (!night) {
    // cloud puffs sit between 18% and 46% of the dome height; flatter and denser toward the horizon
    for (let i = 0; i < 46; i++) {
      const cx = r() * W, cy = H * (0.2 + r() * 0.25), n = 6 + ((r() * 6) | 0), sc = 18 + r() * 30;
      for (let k = 0; k < n; k++) blob(cx + (r() - 0.5) * sc * 4, cy + (r() - 0.5) * sc * 0.5, sc * (0.8 + r()), sc * (0.28 + r() * 0.15), '255,255,255', 0.16 + r() * 0.14);
      blob(cx, cy + sc * 0.3, sc * 3, sc * 0.35, '170,190,215', 0.08);
    }
    blob(W * 0.62, H * 0.38, 90, 70, '255,244,214', 0.35); // sun glow
  } else {
    blob(W * 0.3, H * 0.47, 220, 40, '70,90,150', 0.25);
    blob(W * 0.8, H * 0.47, 260, 50, '90,70,120', 0.18);
  }
  return canvasTex(cv, {});
}

// Stand concrete / seats texture (tiled) — rows of seats
export function seatTexture(c1, c2) {
  const W = 64, H = 64, cv = makeCanvas(W, H), g = cv.getContext('2d');
  g.fillStyle = c1; g.fillRect(0, 0, W, H);
  g.fillStyle = c2; g.fillRect(0, H * 0.55, W, H * 0.45);
  g.fillStyle = 'rgba(0,0,0,0.25)'; g.fillRect(0, H * 0.5, W, 3);
  for (let x = 0; x < W; x += 8) { g.fillStyle = 'rgba(0,0,0,0.18)'; g.fillRect(x, 0, 1, H * 0.55); }
  return canvasTex(cv, { repeat: true, aniso: 4 });
}

export const _consts = { PITCH, GOAL };
