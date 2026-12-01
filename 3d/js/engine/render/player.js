// Low-poly procedural footballer: hierarchical rig built from primitives + procedural animation.
// Model space: faces +z, player's left = +x, y up. Units: metres.
import * as THREE from '../../../vendor/three.module.min.js';
import { ANIM } from '../core/constants.js';
import { shirtTexture, luminance as luma } from './textures.js';
import { pickPattern } from '../core/kits.js';

// ---------------------------------------------------------------- dimensions
const THIGH = 0.42, SHIN = 0.42, FOOT_H = 0.075, HIP_DY = -0.06, HIP_DX = 0.1;
const STAND_Y = -HIP_DY + THIGH + SHIN + FOOT_H; // pelvis height when standing straight (0.975)
const TORSO_H = 0.47;

// ---------------------------------------------------------------- pose layout
const P = {
  bodyY: 0, pitch: 1, roll: 2, yaw: 3, gl: 4, lift: 5,
  spX: 6, spY: 7, spZ: 8, nkX: 9, nkY: 10,
  lsX: 11, lsY: 12, lsZ: 13, leX: 14, rsX: 15, rsY: 16, rsZ: 17, reX: 18,
  lhX: 19, lhY: 20, lhZ: 21, lkX: 22, laX: 23, rhX: 24, rhY: 25, rhZ: 26, rkX: 27, raX: 28,
};
const NP = 29;

const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
const lerp = (a, b, t) => a + (b - a) * t;
const seg = (t, a, b) => clamp((t - a) / (b - a), 0, 1);
const smooth = (t) => t * t * (3 - 2 * t);
const easeOut = (t) => 1 - (1 - t) * (1 - t);
const easeIn = (t) => t * t;
const sstep = (a, b, x) => smooth(clamp((x - a) / (b - a), 0, 1));
const wrap = (a) => { while (a > Math.PI) a -= 2 * Math.PI; while (a < -Math.PI) a += 2 * Math.PI; return a; };

// Render-only states. The simulation's action codes and network snapshots stay unchanged.
// KICK power <= .45 is the ground-pass convention used by Sim._release.
export function selectAnimationState(anim, speed, acceleration = 0, turn = 0, power = 0.6) {
  switch (anim) {
    case ANIM.KICK: return power <= 0.45 ? 'pass' : 'strike';
    case ANIM.WINDUP: return 'windup';
    case ANIM.HEAD: return 'header';
    case ANIM.SLIDE: return 'slide';
    case ANIM.DIVE: return 'dive';
    case ANIM.CELEB: return 'celebrate';
    case ANIM.RUN:
      if (speed > 0.8 && acceleration < -3) return 'brake';
      if (speed > 1.2 && Math.abs(turn) > 1.4) return 'plant';
      return speed > 6 ? 'sprint' : speed > 0.25 ? 'jog' : 'idle';
    default: return 'action';
  }
}

// Decode the DIVE animP written by core/sim.js `_diveAct`: side * (1 + h + 4 * rest), rest = 0 (older / hand-built
// values: only side + hand height) or 1 + travelBucket + 4 * flightBucket. Returns the dive side (world z sign), the
// hand height h (m), how far he travels laterally (0 short .. 3 full stretch) and the flight time (s).
export function decodeDive(pp) {
  const side = Math.sign(pp) || 1;
  const v = Math.max(0, Math.abs(pp) - 1);
  let rest = Math.floor(v / 4 + 1e-6);
  const h = v - rest * 4;
  if (!rest) return { side, h, travel: 2, flight: 0.4, legacy: true, fwd: false };
  // rest 17..32 = a forward lunge at the feet (16 + the ordinary code)
  const fwd = rest > 16;
  if (fwd) rest -= 16;
  const r = rest - 1;
  return { side, h, travel: r % 4, flight: 0.24 + 0.09 * Math.floor(r / 4), legacy: false, fwd };
}

// ---------------------------------------------------------------- shared geometry
let GEO = null;
let GEO_REFS = 0;
function mergeColored(parts) {
  // parts: [{geo, color:[r,g,b]}] -> single non-indexed BufferGeometry with color attribute
  let n = 0;
  const gs = parts.map((p) => { const g = p.geo.index ? p.geo.toNonIndexed() : p.geo; n += g.attributes.position.count; return { g, c: p.color }; });
  const pos = new Float32Array(n * 3), nor = new Float32Array(n * 3), col = new Float32Array(n * 3), uv = new Float32Array(n * 2);
  let o = 0;
  for (const { g, c } of gs) {
    const cnt = g.attributes.position.count;
    pos.set(g.attributes.position.array, o * 3);
    nor.set(g.attributes.normal.array, o * 3);
    if (g.attributes.uv) uv.set(g.attributes.uv.array, o * 2);
    const gc = g.attributes.color;
    for (let i = 0; i < cnt; i++) { const m = gc ? gc.getX(i) : 1; col[(o + i) * 3] = c[0] * m; col[(o + i) * 3 + 1] = c[1] * m; col[(o + i) * 3 + 2] = c[2] * m; }
    o += cnt;
  }
  const out = new THREE.BufferGeometry();
  out.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  out.setAttribute('normal', new THREE.BufferAttribute(nor, 3));
  out.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
  out.setAttribute('color', new THREE.BufferAttribute(col, 3));
  for (const p of parts) p.geo.dispose();
  return out;
}

// Smooth tapered solid of revolution from [y, r] profile points (any order). Rebuilt so normals face outward.
function lathe(pts, seg = 14, vRange = null) {
  const mk = (arr) => new THREE.LatheGeometry(arr.map(([y, r]) => new THREE.Vector2(Math.max(r, 0.0001), y)), seg);
  let g = mk(pts);
  const p = g.attributes.position, n = g.attributes.normal;
  let k = 0;
  for (let i = 0; i < p.count; i++) { const r = Math.hypot(p.getX(i), p.getZ(i)); if (r > 0.01) { k += (p.getX(i) * n.getX(i) + p.getZ(i) * n.getZ(i)) / r; } }
  if (k < 0) { g.dispose(); g = mk(pts.slice().reverse()); }
  if (vRange) { // v follows height so a painted texture isn't stretched along uneven point spacing
    const q = g.attributes.position, uv = g.attributes.uv;
    for (let i = 0; i < q.count; i++) uv.setY(i, clamp((q.getY(i) - vRange[0]) / (vRange[1] - vRange[0]), 0, 1));
  }
  return g;
}
function blobGeo(r, sx, sy, sz, x, y, z, rx = 0, rz = 0, w = 10, h = 8) {
  const s = new THREE.SphereGeometry(r, w, h); s.scale(sx, sy, sz);
  if (rx) s.rotateX(rx); if (rz) s.rotateZ(rz);
  s.translate(x, y, z); return s;
}
// vertex-colour brightness by height (hair fades, shaved sides): f(y) -> 0..1
function tint(g, f) {
  const p = g.attributes.position, c = new Float32Array(p.count * 3);
  for (let i = 0; i < p.count; i++) { const v = f(p.getX(i), p.getY(i), p.getZ(i)); c[i * 3] = c[i * 3 + 1] = c[i * 3 + 2] = v; }
  g.setAttribute('color', new THREE.BufferAttribute(c, 3));
  return g;
}

function buildGeometry() {
  const g = {};
  // pelvis / shorts waist
  g.pelvis = lathe([[-0.14, 0], [-0.14, 0.14], [-0.08, 0.166], [0.0, 0.16], [0.03, 0.148]], 20);
  g.pelvis.translate(0, -0.0, 0);
  // torso: waist, broad chest, sloping shoulders into the neck (scaled in x/z when merged)
  g.torso = lathe([[-0.11, 0.178], [-0.04, 0.184], [0.02, 0.162], [0.07, 0.148], [0.14, 0.15], [0.25, 0.18], [0.34, 0.2], [0.405, 0.2], [0.44, 0.17], [0.462, 0.105], [0.475, 0.066]], 32, [0, TORSO_H]);
  g.shoulderCap = blobGeo(0.07, 1, 0.95, 1, 0, 0, 0, 0, 0, 16, 12);
  g.elbow = blobGeo(0.037, 1, 1, 1, 0, 0, 0, 0, 0, 12, 10);
  // neck: slim with trapezius flare at the base
  g.neck = lathe([[-0.03, 0.078], [0.0, 0.066], [0.05, 0.053], [0.1, 0.052]], 12);
  g.collar = lathe([[-0.012, 0.092], [-0.012, 0.07], [0.02, 0.064], [0.02, 0.07]], 18);
  g.collar.translate(0, 0.0, 0.0);
  // head with face features (vertex colours: white skin areas get skin tint from material colour)
  {
    const skull = new THREE.SphereGeometry(0.104, 18, 14); skull.scale(0.9, 1.1, 1.0); skull.translate(0, 0.1, 0);
    const jaw = new THREE.SphereGeometry(0.075, 12, 8); jaw.scale(1.0, 0.8, 1.0); jaw.translate(0, 0.035, 0.03);
    const chin = blobGeo(0.04, 1, 0.8, 0.9, 0, 0.0, 0.07);
    const nose = new THREE.ConeGeometry(0.018, 0.045, 6); nose.rotateX(Math.PI / 2 + 0.25); nose.translate(0, 0.09, 0.105);
    const earL = new THREE.SphereGeometry(0.024, 6, 5); earL.scale(0.5, 1, 0.8); earL.translate(0.093, 0.1, 0);
    const earR = earL.clone(); earR.translate(-0.186, 0, 0);
    const eyeL = new THREE.SphereGeometry(0.014, 6, 5); eyeL.translate(0.036, 0.118, 0.088);
    const eyeR = eyeL.clone(); eyeR.translate(-0.072, 0, 0);
    const browL = new THREE.BoxGeometry(0.038, 0.009, 0.01); browL.translate(0.036, 0.142, 0.094);
    const browR = browL.clone(); browR.translate(-0.072, 0, 0);
    const mouth = new THREE.BoxGeometry(0.035, 0.007, 0.01); mouth.translate(0, 0.045, 0.1);
    const W = [1, 1, 1], E = [0.06, 0.05, 0.05], B = [0.2, 0.14, 0.1], M = [0.55, 0.32, 0.3];
    g.head = mergeColored([
      { geo: skull, color: W }, { geo: jaw, color: W }, { geo: chin, color: W }, { geo: nose, color: [0.95, 0.9, 0.88] }, { geo: earL, color: [0.92, 0.88, 0.86] }, { geo: earR, color: [0.92, 0.88, 0.86] },
      { geo: eyeL, color: E }, { geo: eyeR, color: E }, { geo: browL, color: B }, { geo: browR, color: B }, { geo: mouth, color: M },
    ]);
  }
  // ---- hair: 8 distinct styles (index 8 = bald). Hair colour comes from the palette, brightness from vertex tint.
  g.hair = [];
  const cap = (r, T, tilt, sx, sy, sz, dy, dz) => {
    const h = new THREE.SphereGeometry(r, 18, 12, 0, Math.PI * 2, 0, T);
    h.rotateX(-tilt); h.scale(sx, sy, sz); h.translate(0, 0.1 + dy, dz);
    return h;
  };
  const W1 = [1, 1, 1];
  let sd = 1234567;
  const rnd = () => { sd = (Math.imul(sd, 1664525) + 1013904223) >>> 0; return sd / 4294967296; };
  // 0 short fade: tight on the sides (darker, skin-ward), longer on top
  g.hair.push(tint(cap(0.109, 1.28, 0.38, 0.93, 1.1, 1.03, 0.004, -0.004), (x, y) => clamp(0.3 + (y - 0.12) * 9, 0.38, 1)));
  // 1 buzz cut: very thin and a touch dark
  g.hair.push(tint(cap(0.1065, 1.15, 0.3, 0.915, 1.1, 1.0, 0.003, -0.004), (x, y) => 0.5 + clamp((y - 0.1) * 3, 0, 0.3)));
  // 2 curly top: short sides, a cluster of curls on top
  {
    const parts = [{ geo: tint(cap(0.108, 1.1, 0.25, 0.93, 1.1, 1.02, 0.004, -0.004), (x, y) => clamp(0.4 + (y - 0.12) * 7, 0.45, 1)), color: W1 }];
    for (let i = 0; i < 22; i++) {
      const a = rnd() * Math.PI * 2, pol = Math.sqrt(rnd()) * 0.95, r = 0.112;
      parts.push({ geo: blobGeo(0.028 + rnd() * 0.012, 1, 0.9, 1, Math.sin(pol) * Math.cos(a) * r * 0.93, 0.1 + Math.cos(pol) * r * 1.1 + 0.005, Math.sin(pol) * Math.sin(a) * r - 0.005, 0, 0, 7, 5), color: [0.9 + rnd() * 0.1, 0.9 + rnd() * 0.1, 0.9 + rnd() * 0.1] });
    }
    g.hair.push(mergeColored(parts));
  }
  // 3 afro: big lumpy dome, trimmed at the nape
  {
    const a = new THREE.IcosahedronGeometry(0.152, 2);
    const p = a.attributes.position;
    for (let i = 0; i < p.count; i++) {
      const x = p.getX(i), y = p.getY(i), z = p.getZ(i), l = Math.hypot(x, y, z);
      const n = 1 + 0.05 * Math.sin(x * 90) * Math.sin(y * 80 + 1) * Math.sin(z * 85 + 2);
      p.setXYZ(i, x / l * l * n, Math.max(y * n, -0.04) , z * n * 0.98);
    }
    a.translate(0, 0.15, -0.025);
    g.hair.push(tint(a, (x, y, z) => (z > 0.08 && y < 0.17 ? 0.0 : 1) * 0.15 + 0.85 * clamp(0.75 + (y - 0.1) * 2, 0.6, 1)));
    // carve the face opening: push the front/lower vertices behind the forehead (keeps the hairline)
    const q = a.attributes.position;
    for (let i = 0; i < q.count; i++) if (q.getZ(i) > 0.07 && q.getY(i) < 0.19) q.setZ(i, Math.min(q.getZ(i), 0.07 - (0.19 - q.getY(i)) * 0.0));
    a.computeVertexNormals();
  }
  // 4 long, tied back: longer cap, nape cover and a ponytail
  {
    const pony = new THREE.CapsuleGeometry(0.03, 0.17, 4, 8); pony.rotateX(0.5); pony.translate(0, 0.07, -0.145);
    const tie = blobGeo(0.032, 1, 0.5, 1, 0, 0.165, -0.115);
    g.hair.push(mergeColored([{ geo: cap(0.118, 1.6, 0.55, 0.97, 1.1, 1.08, 0.0, -0.014), color: W1 }, { geo: pony, color: W1 }, { geo: tie, color: [0.35, 0.35, 0.35] }]));
  }
  // 5 man bun
  {
    const bun = new THREE.SphereGeometry(0.048, 10, 8); bun.translate(0, 0.215, -0.085);
    g.hair.push(mergeColored([{ geo: tint(cap(0.111, 1.3, 0.45, 0.93, 1.1, 1.03, 0.004, -0.004), (x, y) => clamp(0.45 + (y - 0.12) * 6, 0.5, 1)), color: W1 }, { geo: bun, color: W1 }]));
  }
  // 6 quiff: swept-up fringe on the front
  {
    const quiff = blobGeo(0.062, 1.15, 0.55, 1.0, 0, 0.218, 0.05, -0.35);
    g.hair.push(mergeColored([{ geo: tint(cap(0.111, 1.25, 0.42, 0.93, 1.1, 1.03, 0.004, -0.004), (x, y) => clamp(0.4 + (y - 0.12) * 8, 0.45, 1)), color: W1 }, { geo: quiff, color: W1 }]));
  }
  // 7 mohawk strip with shaved sides
  {
    const strip = blobGeo(0.026, 1, 1, 1, 0, 0.222, 0, 0, 0, 8, 6); strip.scale(1, 0.75, 4.2); strip.translate(0, 0.0, -0.005);
    g.hair.push(mergeColored([{ geo: tint(cap(0.1065, 1.1, 0.3, 0.915, 1.1, 1.0, 0.003, -0.004), () => 0.42), color: W1 }, { geo: strip, color: W1 }]));
  }
  // ---- beards (hair colour): stubble, full, goatee
  const jawShell = (r, th0, th1, sy = 0.8) => { const s = new THREE.SphereGeometry(r, 16, 8, Math.PI * 0.12, Math.PI * 0.76, Math.PI * th0, Math.PI * (th1 - th0)); s.scale(1.0, sy, 1.0); s.translate(0, 0.035, 0.03); return s; };
  g.beard = [
    null,
    tint(jawShell(0.0775, 0.42, 0.98), () => 0.55), // stubble: thin and dark
    mergeColored([{ geo: jawShell(0.087, 0.3, 1.0, 0.85), color: [0.9, 0.9, 0.9] }, { geo: blobGeo(0.026, 1.6, 0.4, 0.7, 0, 0.061, 0.099), color: W1 }, { geo: blobGeo(0.032, 1.1, 1.0, 0.9, 0, -0.012, 0.078), color: W1 }]), // full
    mergeColored([{ geo: blobGeo(0.028, 1.0, 1.2, 0.9, 0, 0.002, 0.092), color: W1 }, { geo: blobGeo(0.024, 1.7, 0.4, 0.7, 0, 0.061, 0.1), color: W1 }]), // goatee + moustache
  ];
  // ---- arms
  g.sleeve = lathe([[0.085, 0.001], [0.078, 0.034], [0.062, 0.058], [0.02, 0.072], [-0.05, 0.07], [-0.13, 0.065], [-0.2, 0.0635]], 16);
  g.cuff = lathe([[-0.16, 0.0665], [-0.162, 0.0695], [-0.2, 0.0695], [-0.2, 0.0645]], 16);
  g.upperArm = lathe([[0.04, 0.001], [0.03, 0.045], [0.0, 0.055], [-0.1, 0.053], [-0.2, 0.046], [-0.29, 0.041], [-0.325, 0.036], [-0.335, 0.001]], 16);
  g.foreArm = lathe([[0.03, 0.001], [0.02, 0.04], [-0.03, 0.048], [-0.12, 0.044], [-0.22, 0.034], [-0.27, 0.03], [-0.285, 0.001]], 16);
  g.gkSleeve = lathe([[0.02, 0.054], [-0.03, 0.058], [-0.15, 0.052], [-0.26, 0.044]], 12);
  {
    const palm = blobGeo(0.048, 0.8, 1.35, 0.55, 0, -0.335, 0.004);
    const thumb = blobGeo(0.018, 0.9, 1.9, 0.9, 0.035, -0.3, 0.025, 0, -0.3);
    g.hand = mergeColored([{ geo: palm, color: W1 }, { geo: thumb, color: W1 }]);
    const gp = blobGeo(0.056, 0.85, 1.3, 0.75, 0, -0.335, 0.004);
    const gt = blobGeo(0.024, 0.9, 1.7, 0.9, 0.04, -0.3, 0.025, 0, -0.3);
    g.glove = mergeColored([{ geo: gp, color: W1 }, { geo: gt, color: W1 }]);
  }
  // ---- legs
  g.thighShort = lathe([[0.06, 0.112], [0.0, 0.118], [-0.1, 0.118], [-0.19, 0.122], [-0.205, 0.117]], 16);
  g.shortStripeL = new THREE.BoxGeometry(0.008, 0.2, 0.03); g.shortStripeL.translate(0.121, -0.085, 0);
  g.shortStripeR = new THREE.BoxGeometry(0.008, 0.2, 0.03); g.shortStripeR.translate(-0.121, -0.085, 0);
  g.thigh = lathe([[0.04, 0.001], [0.03, 0.065], [0.0, 0.082], [-0.1, 0.082], [-0.22, 0.073], [-0.34, 0.06], [-0.43, 0.047], [-0.46, 0.001]], 16);
  g.knee = new THREE.SphereGeometry(0.056, 10, 8);
  g.sock = lathe([[-0.045, 0.059], [-0.1, 0.062], [-0.19, 0.056], [-0.3, 0.043], [-0.38, 0.045], [-0.415, 0.05]], 14);
  g.sockTop = lathe([[-0.05, 0.066], [-0.052, 0.07], [-0.088, 0.07], [-0.09, 0.066]], 16);
  {
    const p = g.sock.attributes.position; // calf bulge at the back
    for (let i = 0; i < p.count; i++) {
      const y = -p.getY(i) / 0.42; const k = Math.sin(Math.PI * clamp((y - 0.05) / 0.6, 0, 1));
      if (p.getZ(i) < 0) p.setZ(i, p.getZ(i) * (1 + 0.3 * k));
    }
    g.sock.computeVertexNormals();
  }
  g.shinSkin = new THREE.CylinderGeometry(0.05, 0.053, 0.07, 12); g.shinSkin.translate(0, -0.03, 0);
  {
    const toe = blobGeo(0.05, 0.95, 0.78, 2.1, 0, -0.045, 0.075, 0, 0, 12, 8);
    const heel = blobGeo(0.046, 1, 0.9, 1, 0, -0.04, -0.035, 0, 0, 10, 8);
    const collar = new THREE.CylinderGeometry(0.04, 0.042, 0.06, 10); collar.translate(0, 0.0, 0.0);
    g.boot = mergeColored([{ geo: toe, color: W1 }, { geo: heel, color: W1 }, { geo: collar, color: W1 }]);
    const s = blobGeo(0.05, 1, 0.22, 3.0, 0, -0.072, 0.062, 0, 0, 12, 6);
    g.sole = s;
  }
  // flat ground shadow blob
  g.blob = new THREE.PlaneGeometry(1, 1); g.blob.rotateX(-Math.PI / 2);
  return g;
}


export function acquireGeometry() {
  if (!GEO) GEO = buildGeometry();
  GEO_REFS++;
  return GEO;
}
export function releaseGeometry() {
  GEO_REFS--;
  if (GEO_REFS <= 0 && GEO) {
    for (const k in GEO) { const v = GEO[k]; if (Array.isArray(v)) v.forEach((x) => x?.dispose?.()); else v?.dispose?.(); } // some slots (e.g. "no beard") are null
    GEO = null; GEO_REFS = 0;
    for (const g of MERGED.values()) g.dispose();
    MERGED.clear();
  }
}

// ---------------------------------------------------------------- palette / materials
const SKINS = ['#f1c7a5', '#e0ac85', '#c68863', '#a86b45', '#8a5634', '#6b3f24', '#4e2c19', '#f5d0b5'];
const HAIRS = ['#1b1210', '#2b1c14', '#4a3222', '#6b4a2e', '#b58a4c', '#d9b77a', '#141414', '#7a2e1a'];
const BOOTS = ['#111111', '#f2f2f2', '#ff3d6e', '#1ec8ff', '#ffd400', '#7cff4f', '#ff7a00', '#2a2a2a'];
// part colour slots
const C = { shirt: 0, shorts: 1, socks: 2, skin: 3, hair: 4, boot: 5, sole: 6, glove: 7, trim: 8 };
const NC = 9;

// Kit description (hex colours) used to colour a rig
export class KitMaterials {
  constructor(kit) { this.kit = kit; }
  dispose() {}
}

export class SharedMaterials {
  constructor() {
    this.body = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.68, metalness: 0 });
  }
  dispose() { this.body.dispose(); }
}

function hashStr(s) {
  let h = 2166136261;
  s = String(s);
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
  return h >>> 0;
}

// ---------------------------------------------------------------- skeleton template
// Bone rest layout (model space, rotations zero). Built once per rig; merged geometry is shared per (hair, gk) variant.
function makeBones() {
  const B = (name, x, y, z, order) => { const b = new THREE.Bone(); b.name = name; b.position.set(x, y, z); if (order) b.rotation.order = order; return b; };
  const body = B('body', 0, STAND_Y, 0, 'YXZ');
  const pelvis = B('pelvis', 0, 0, 0); body.add(pelvis);
  const spine = B('spine', 0, 0.06, 0); pelvis.add(spine);
  const neck = B('neck', 0, TORSO_H - 0.01, 0); spine.add(neck);
  const head = B('head', 0, 0.055, 0); neck.add(head);
  const arms = [], legs = [];
  for (const s of [1, -1]) {
    const sh = B('sh', 0.212 * s, TORSO_H - 0.06, -0.005, 'ZXY'); spine.add(sh);
    const elbow = B('el', 0, -0.32, 0); sh.add(elbow);
    arms.push({ sh, elbow });
  }
  for (const s of [1, -1]) {
    const hip = B('hip', HIP_DX * s, HIP_DY, 0, 'ZXY'); pelvis.add(hip);
    const knee = B('knee', 0, -THIGH, 0); hip.add(knee);
    const ankle = B('ankle', 0, -SHIN, 0); knee.add(ankle);
    legs.push({ hip, knee, ankle });
  }
  const list = [body, pelvis, spine, neck, head, arms[0].sh, arms[0].elbow, arms[1].sh, arms[1].elbow,
    legs[0].hip, legs[0].knee, legs[0].ankle, legs[1].hip, legs[1].knee, legs[1].ankle];
  return { body, pelvis, spine, neck, head, arms, legs, list };
}

const MERGED = new Map();
function mergedGeometry(geo, hairStyle, isGK, beard = 0) {
  const key = hairStyle + '|' + (isGK ? 1 : 0) + '|' + beard;
  if (MERGED.has(key)) return MERGED.get(key);
  const sk = makeBones();
  sk.body.updateMatrixWorld(true);
  const bi = (b) => sk.list.indexOf(b);
  const parts = []; // {g, bone, slot, m (extra local matrix), torso}
  const add = (g, bone, slot, m, torso = false) => parts.push({ g, bone, slot, m, torso });
  const S = (x, y, z) => new THREE.Matrix4().makeScale(x, y, z);
  const T = (x, y, z) => new THREE.Matrix4().makeTranslation(x, y, z);
  add(geo.torso, sk.spine, C.shirt, S(1.1, 1, 0.68), true);
  add(geo.pelvis, sk.pelvis, C.shorts, S(0.97, 1, 0.64));
  add(geo.neck, sk.neck, C.skin, null);
  add(geo.collar, sk.neck, C.trim, null);
  add(geo.head, sk.head, C.skin, S(1.12, 1.12, 1.12));
  if (hairStyle < geo.hair.length) add(geo.hair[hairStyle], sk.head, C.hair, S(1.12, 1.12, 1.12));
  if (beard && geo.beard[beard]) add(geo.beard[beard], sk.head, C.hair, S(1.12, 1.12, 1.12));
  for (const a of sk.arms) {
    add(geo.sleeve, a.sh, C.shirt, null);
    add(geo.cuff, a.sh, C.trim, null);
    add(geo.upperArm, a.sh, C.skin, null);
    add(geo.foreArm, a.elbow, C.skin, null);
    add(geo.elbow, a.elbow, C.skin, null);
    if (isGK) add(geo.gkSleeve, a.elbow, C.shirt, null);
    add(isGK ? geo.glove : geo.hand, a.elbow, isGK ? C.glove : C.skin, null);
  }
  sk.legs.forEach((l, li) => {
    add(geo.thighShort, l.hip, C.shorts, null);
    add(li ? geo.shortStripeR : geo.shortStripeL, l.hip, C.trim, null);
    add(geo.thigh, l.hip, C.skin, null);
    add(geo.knee, l.knee, C.skin, null);
    add(geo.shinSkin, l.knee, C.skin, null);
    add(geo.sock, l.knee, C.socks, null);
    add(geo.sockTop, l.knee, C.trim, null);
    add(geo.boot, l.ankle, C.boot, null);
    add(geo.sole, l.ankle, C.sole, null);
  });
  // torso first (group 0), rest after (group 1)
  parts.sort((a, b) => (b.torso ? 1 : 0) - (a.torso ? 1 : 0));
  let n = 0;
  const gs = parts.map((p) => { const g = p.g.index ? p.g.toNonIndexed() : p.g.clone(); n += g.attributes.position.count; return g; });
  const pos = new Float32Array(n * 3), nor = new Float32Array(n * 3), uv = new Float32Array(n * 2), vc = new Float32Array(n * 3);
  const si = new Uint16Array(n * 4), sw = new Float32Array(n * 4), slot = new Uint8Array(n);
  let o = 0, torsoCount = 0;
  const m = new THREE.Matrix4(), nm = new THREE.Matrix3();
  parts.forEach((p, k) => {
    const g = gs[k];
    m.copy(p.bone.matrixWorld);
    if (p.m) m.multiply(p.m);
    g.applyMatrix4(m);
    const cnt = g.attributes.position.count;
    pos.set(g.attributes.position.array, o * 3);
    nor.set(g.attributes.normal.array, o * 3);
    if (g.attributes.uv) uv.set(g.attributes.uv.array, o * 2);
    const col = g.attributes.color;
    const b = bi(p.bone);
    for (let i = 0; i < cnt; i++) {
      const v = o + i;
      si[v * 4] = b; sw[v * 4] = 1;
      slot[v] = p.slot;
      vc[v * 3] = col ? col.getX(i) : 1; vc[v * 3 + 1] = col ? col.getY(i) : 1; vc[v * 3 + 2] = col ? col.getZ(i) : 1;
    }
    if (p.torso) torsoCount += cnt;
    o += cnt;
    g.dispose();
  });
  const out = new THREE.BufferGeometry();
  out.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  out.setAttribute('normal', new THREE.BufferAttribute(nor, 3));
  out.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
  out.setAttribute('skinIndex', new THREE.Uint16BufferAttribute(si, 4));
  out.setAttribute('skinWeight', new THREE.BufferAttribute(sw, 4));
  out.addGroup(0, torsoCount, 0);
  out.addGroup(torsoCount, n - torsoCount, 1);
  out.userData = { slot, vc };
  MERGED.set(key, out);
  return out;
}

// ---------------------------------------------------------------- Player
export class PlayerRig {
  constructor(geo, shared, kitMats, opts = {}) {
    this.geo = geo; this.shared = shared; this.kit = kitMats;
    this.isGK = !!opts.isGK;
    this.shadows = opts.shadows !== false;
    this.root = new THREE.Group();
    this.torsoMat = new THREE.MeshStandardMaterial({ color: '#ffffff', roughness: 0.75 });
    this.hairStyle = 0;
    this.beard = 0;
    this._buildMesh(0);
    // state
    this.pose = new Float32Array(NP);
    this.target = new Float32Array(NP);
    this.from = new Float32Array(NP);
    this.blendT = 1; this.blendDur = 0.12;
    this.curAnim = -1;
    this.cyc = 0;
    this.face = 0; this.faceInit = false;
    this.px = 0; this.pz = 0; this.vx = 0; this.vz = 0; this.spd = 0;
    this.turn = 0;
    this.acceleration = 0; this.brake = 0; this.plant = 0;
    this.visualState = 'idle'; this.lastAnimT = 0; this.diveSide = 0;
    this.seed = 0;
    this.leftFoot = false;
    this.scale = 1;
    this.headYaw = 0;
    this.palette = [];
    this._setStand();
  }

  _buildMesh(hairStyle, beard = 0) {
    if (this.mesh) {
      this.root.remove(this.mesh);
      this.mesh.geometry.dispose();
      this.mesh.skeleton.dispose();
    }
    this.hairStyle = hairStyle; this.beard = beard;
    const base = mergedGeometry(this.geo, hairStyle, this.isGK, beard);
    const g = base.clone();
    g.userData = base.userData;
    g.setAttribute('color', new THREE.BufferAttribute(new Float32Array(base.attributes.position.count * 3), 3));
    const sk = makeBones();
    const mesh = new THREE.SkinnedMesh(g, [this.torsoMat, this.shared.body]);
    mesh.add(sk.body);
    mesh.updateMatrixWorld(true);
    const skeleton = new THREE.Skeleton(sk.list);
    mesh.bind(skeleton, new THREE.Matrix4());
    mesh.castShadow = this.shadows;
    mesh.boundingSphere = new THREE.Sphere(new THREE.Vector3(0, 0.9, 0), 2.4);
    this.root.add(mesh);
    this.mesh = mesh;
    this.body = sk.body; this.pelvis = sk.pelvis; this.spine = sk.spine; this.neck = sk.neck; this.head = sk.head;
    this.arms = sk.arms; this.legs = sk.legs;
    if (this.palette && this.palette.length) this._paint();
    if (this.pose) this._apply();
  }

  _paint() {
    const g = this.mesh.geometry;
    const { slot, vc } = g.userData;
    const col = g.attributes.color.array;
    const pal = this.palette;
    for (let v = 0; v < slot.length; v++) {
      const c = pal[slot[v]];
      col[v * 3] = c.r * vc[v * 3]; col[v * 3 + 1] = c.g * vc[v * 3 + 1]; col[v * 3 + 2] = c.b * vc[v * 3 + 2];
    }
    g.attributes.color.needsUpdate = true;
  }

  _setStand() {
    const p = this.pose; p.fill(0); p[P.bodyY] = STAND_Y; p[P.gl] = 1;
    p[P.lsZ] = 0.1; p[P.rsZ] = -0.1;
  }

  // appearance: skin/hair/boots from player identity; shirt texture from kit + number/name
  setIdentity(pd, kit, idxSeed) {
    const id = pd ? (pd.id ?? pd.name ?? idxSeed) : idxSeed;
    const h = hashStr(id);
    this.seed = h;
    this.cyc = (h % 1000) / 1000 * Math.PI * 2;
    const skin = h % SKINS.length;
    const hairI = (h >>> 5) % HAIRS.length;
    const hairStyle = (h >>> 9) % 9; // 8 = bald
    const beard = [0, 1, 2, 3, 0, 0, 1, 0][(h >>> 21) % 8];
    const bootI = (h >>> 13) % BOOTS.length;
    this.leftFoot = pd?.foot === 'L' || (pd?.foot !== 'R' && ((h >>> 17) % 5) === 0);
    // "The Shawky" (core/teams.js `glitch`): unique acrobatic shot animations (see _oneShot's KICK case).
    this.glitch = pd && pd.glitch === true;
    // V2.1: rig height follows the player's real height (model is ~1.80 m at scale 1)
    const ht = pd && Number.isFinite(+pd.height) && +pd.height > 1.4 ? Math.min(2.1, +pd.height) : 0;
    this.scale = ht ? ht / 1.8 : 0.95 + ((h >>> 19) % 100) / 100 * 0.09;
    this.root.scale.setScalar(this.scale);
    const pal = new Array(NC);
    const col = (hex) => new THREE.Color(hex);
    pal[C.shirt] = col(kit.primary); pal[C.shorts] = col(kit.shorts || kit.primary); pal[C.socks] = col(kit.socks || kit.primary);
    pal[C.skin] = col(SKINS[skin]); pal[C.hair] = col(HAIRS[hairI]); pal[C.boot] = col(BOOTS[bootI]); pal[C.sole] = col('#1e1e1e');
    pal[C.glove] = col(luma(kit.primary) > 0.6 ? '#2a2a2a' : '#eeeeee'); pal[C.trim] = col(kit.secondary || kit.primary);
    this.palette = pal;
    if (hairStyle !== this.hairStyle || beard !== this.beard) this._buildMesh(hairStyle, beard);
    else this._paint();
    // shirt
    const pattern = pickPattern(kit);
    const key = `${kit.primary}|${kit.secondary}|${kit.number}|${pattern}|${pd ? pd.number : ''}|${pd ? pd.name : ''}`;
    if (key !== this._shirtKey) {
      this._shirtKey = key;
      if (this.torsoMat.map) this.torsoMat.map.dispose();
      this.torsoMat.map = shirtTexture(kit, pd ? pd.number : '', pd ? pd.name : '', { pattern });
      this.torsoMat.needsUpdate = true;
    }
  }

  dispose() {
    if (this.torsoMat.map) this.torsoMat.map.dispose();
    this.torsoMat.dispose();
    if (this.mesh) { this.mesh.geometry.dispose(); this.mesh.skeleton.dispose(); }
  }

  static disposeShared() {
    for (const g of MERGED.values()) g.dispose();
    MERGED.clear();
  }

  // ------------------------------------------------------------ per-frame update
  // x,z world; face = sim heading (radians; dir = (cos,sin)); anim/animT/animP; speed; ctx: {dt, t, ballX, ballY, ballZ, scorer}
  update(x, z, face, anim, animT, animP, speed, ctx) {
    const dt = clamp(Number.isFinite(ctx.dt) ? ctx.dt : 0, 0, 0.05);
    speed = clamp(Number.isFinite(speed) ? speed : 0, 0, 14);
    animT = Math.max(0, Number.isFinite(animT) ? animT : 0);
    animP = Number.isFinite(animP) ? animP : 0;
    // velocity estimate from positions (for backpedal / strafe)
    if (!this.faceInit || Math.hypot(x - this.px, z - this.pz) > 3) {
      this.faceInit = true; this.face = face; this.px = x; this.pz = z; this.vx = 0; this.vz = 0;
      this.spd = speed; this.acceleration = 0; this.brake = 0; this.plant = 0;
      this.turn = 0; this.receiveT = 0; this.receiveArmed = false;
    }
    if (dt > 0) {
      const k = 1 - Math.exp(-dt * 10);
      this.vx += ((x - this.px) / dt - this.vx) * k;
      this.vz += ((z - this.pz) / dt - this.vz) * k;
    }
    this.px = x; this.pz = z;
    // smoothed heading
    const dF = wrap(face - this.face);
    const kf = 1 - Math.exp(-dt * 16);
    const step = dF * kf;
    this.face = wrap(this.face + step);
    this.turn = lerp(this.turn, dt > 0 ? step / dt : 0, 1 - Math.exp(-dt * 6));
    const previousSpeed = this.spd;
    this.spd = lerp(this.spd, speed, 1 - Math.exp(-dt * 8));
    const accel = dt > 0 ? (this.spd - previousSpeed) / dt : 0;
    this.acceleration = lerp(this.acceleration, accel, 1 - Math.exp(-dt * 12));
    this.visualState = selectAnimationState(anim, this.spd, this.acceleration, this.turn, animP);
    this.brake = lerp(this.brake, anim === ANIM.RUN ? sstep(2, 9, -this.acceleration) * sstep(.4, 2, this.spd) : 0, 1 - Math.exp(-dt * 14));
    this.plant = lerp(this.plant, anim === ANIM.RUN ? clamp(this.turn / 4, -1, 1) * sstep(1, 4, this.spd) : 0, 1 - Math.exp(-dt * 12));
    // Latch the chosen dive side: a deflected ball must not flip an airborne keeper.
    const changed = anim !== this.curAnim || (anim !== ANIM.RUN && animT + 0.05 < this.lastAnimT);
    if (changed) {
      this.diveSide = 0;
      // "The Shawky": pick one of 3 acrobatic shot poses (bicycle / scissor-volley / spinning heel) per
      // shot — seeded off his own identity + the ball's synced position/time, so host and guest agree
      // closely without any extra network field, and re-running the exact same shot picks the same pose.
      if (anim === ANIM.KICK && this.glitch) {
        const gs = (this.seed ^ Math.round((ctx.ballX || 0) * 53) ^ Math.round((ctx.ballZ || 0) * 97) ^ Math.round((ctx.t || 0) * 211)) >>> 0;
        this.glitchKind = gs % 3;
      }
      if (anim === ANIM.DIVE) {
        const lateral = (ctx.ballX - x) * -Math.sin(this.face) + (ctx.ballZ - z) * Math.cos(this.face);
        // the sim tells us the world-z side of the dive and has already turned him to face the ball: roll toward that side
        const dv = decodeDive(animP);
        this.diveSide = !dv.legacy && Math.abs(Math.cos(face)) > 0.05 ? Math.sign(dv.side * Math.cos(face))
          : Math.abs(lateral) > .05 ? Math.sign(lateral) : (Math.sign(animP * Math.cos(this.face)) || 1);
      }
    }
    this.lastAnimT = animT;

    this.root.position.set(x, 0, z);
    this.root.rotation.y = Math.PI / 2 - this.face;

    // locomotion cycle
    const s = this.spd;
    const fx = Math.cos(this.face), fz = Math.sin(this.face);
    const vmag = Math.hypot(this.vx, this.vz);
    let fwd = 1, side = 0;
    if (vmag > 0.5) { fwd = (this.vx * fx + this.vz * fz) / vmag; side = (this.vx * -fz + this.vz * fx) / vmag; }
    const freq = lerp(0.85, 2.15, sstep(0, 9, s));
    this.cyc += dt * freq * Math.PI * 2 * (fwd < -0.35 ? -1 : 1) * (s > 0.15 ? 1 : 0.0);
    // head tracking the ball
    const bx = ctx.ballX - x, bz = ctx.ballZ - z;
    const angB = Math.atan2(bz, bx);
    const rel = clamp(-wrap(angB - this.face), -1.2, 1.2); // positive = to player's left (+x model)
    this.headYaw = lerp(this.headYaw, rel, 1 - Math.exp(-dt * 5));

    // target pose
    const T = this.target;
    this._locomotion(T, s, fwd, side, ctx.t);
    // Visual first touch: only on a new close approach, never alter ball physics.
    const ballDist = Math.hypot(bx, bz);
    if (ballDist > 1.5) this.receiveArmed = true;
    if (anim === ANIM.RUN && !this.isGK && ctx.ballY < 0.8 && ballDist < 0.95 && this.receiveArmed) { this.receiveT = 0.28; this.receiveArmed = false; }
    this.lastBallDist = ballDist;
    this.receiveT = Math.max(0, (this.receiveT || 0) - dt);
    if (anim === ANIM.RUN && this.receiveT > 0) {
      const weight = Math.sin(Math.PI * (1 - this.receiveT / 0.28));
      const hip = this.leftFoot ? P.lhX : P.rhX, knee = this.leftFoot ? P.lkX : P.rkX;
      T[hip] = lerp(T[hip], -0.38, weight); T[knee] = lerp(T[knee], 0.48, weight);
      T[P.spX] += 0.1 * weight; T[P.lsZ] += 0.2 * weight; T[P.rsZ] -= 0.2 * weight;
    }
    if (anim !== ANIM.RUN) this._oneShot(T, anim, animT, animP, s, ctx);

    // crossfade on anim change
    if (changed) {
      this.from.set(this.pose);
      // A completed somersault is upright; never unwind it during recovery.
      this.from[P.pitch] = T[P.pitch] + wrap(this.from[P.pitch] - T[P.pitch]);
      this.from[P.yaw] = T[P.yaw] + wrap(this.from[P.yaw] - T[P.yaw]);
      const low = this.pose[P.bodyY] < 0.7 && this.pose[P.gl] < 0.5;
      this.blendDur = low ? 0.42 : anim === ANIM.KICK ? 0.035 : anim === ANIM.DIVE || anim === ANIM.SLIDE || anim === ANIM.FALL ? 0.08 : anim === ANIM.CELEB ? 0.24 : 0.14;
      this.blendT = 0;
      this.curAnim = anim;
    }
    this.blendT += dt;
    const w = this.blendT >= this.blendDur ? 1 : smooth(this.blendT / this.blendDur);
    const Pz = this.pose;
    if (w >= 1) Pz.set(T);
    else for (let i = 0; i < NP; i++) Pz[i] = this.from[i] + (T[i] - this.from[i]) * w;
    this._apply();
  }

  _locomotion(T, s, fwd, side, t) {
    T.fill(0);
    const run = sstep(0.25, 1.4, s);
    const sprint = sstep(4.5, 8.2, s);
    const ph = this.cyc;
    const back = fwd < -0.35 ? 1 : 0;
    const lat = Math.abs(side) > 0.75 && !back ? Math.abs(side) : 0;
    const ampH = lerp(0.3, 0.78, clamp((s - 1) / 7, 0, 1)) * run * (back ? 0.6 : 1) * (1 - lat * 0.55);
    const kSw = lerp(0.55, 1.95, clamp((s - 1) / 7.5, 0, 1)) * (back ? 0.6 : 1);
    // No per-player per-frame array allocations in the gait loop.
    for (let leg = 0; leg < 2; leg++) {
      const hX = leg ? P.rhX : P.lhX, kX = leg ? P.rkX : P.lkX;
      const aX = leg ? P.raX : P.laX, hZ = leg ? P.rhZ : P.lhZ;
      const f = ph + leg * Math.PI, sgn = leg ? -1 : 1;
      const sn = Math.sin(f), cs = Math.cos(f);
      T[hX] = -ampH * sn - 0.06 * run - 0.08 * sprint;
      T[kX] = 0.06 + run * (kSw * Math.pow(Math.max(0, Math.cos(f + 0.55)), 1.3) + 0.28 * Math.max(0, -cs) * (0.5 + sprint));
      T[aX] = run * (-0.25 * Math.max(0, Math.cos(f + 0.9)) + 0.18 * Math.max(0, Math.sin(f)));
      T[hZ] = sgn * (0.035 + lat * run * (0.12 + 0.12 * Math.sin(f)));
    }
    const ampA = lerp(0.08, 0.95, clamp(s / 8, 0, 1)) * (0.25 + 0.75 * run);
    T[P.lsX] = ampA * Math.sin(ph) + 0.05;
    T[P.rsX] = ampA * Math.sin(ph + Math.PI) + 0.05;
    T[P.lsZ] = 0.1 + 0.05 * run; T[P.rsZ] = -0.1 - 0.05 * run;
    const elb = -(0.18 + run * (0.55 + 0.85 * sprint));
    T[P.leX] = elb - 0.15 * run * Math.max(0, -Math.sin(ph));
    T[P.reX] = elb - 0.15 * run * Math.max(0, Math.sin(ph));
    if (this.isGK && sprint > 0.02) {
      // a keeper sprinting out to a through ball / a one-on-one runs with his hands up and a little out, ready to gather or smother
      const up = sprint * 0.85;
      T[P.lsX] = lerp(T[P.lsX], -1.05, up); T[P.rsX] = lerp(T[P.rsX], -1.05, up);
      T[P.lsZ] = lerp(T[P.lsZ], 0.5, up); T[P.rsZ] = lerp(T[P.rsZ], -0.5, up);
      T[P.leX] = lerp(T[P.leX], -0.9, up); T[P.reX] = lerp(T[P.reX], -0.9, up);
    }
    const breath = Math.sin(t * 1.9 + (this.seed % 100)) * 0.012 * (1 - run);
    T[P.spX] = 0.03 + 0.025 * s * (back ? -0.6 : 1) + breath;
    T[P.pitch] = (back ? -0.04 : 0.12) * sprint;
    T[P.spY] = -0.14 * run * Math.sin(ph);
    T[P.spZ] = 0;
    T[P.nkX] = -0.02 - 0.02 * s * (back ? 0 : 1);
    T[P.nkY] = this.headYaw * 0.7;
    T[P.spY] += this.headYaw * 0.25 * (1 - run);
    // idle weight shift
    T[P.roll] = clamp(-this.turn * s * 0.035, -0.3, 0.3) + (1 - run) * Math.sin(t * 0.7 + this.seed) * 0.015;
    T[P.gl] = 1;
    T[P.lift] = run * (0.012 + 0.05 * sprint) * Math.pow(Math.abs(Math.sin(ph)), 2);
    T[P.bodyY] = STAND_Y;
    // Absorb braking through bent knees; the outside leg plants on a sharp turn.
    const brake = this.brake || 0, plant = this.plant || 0;
    T[P.pitch] -= .18 * brake;
    T[P.lhX] -= .22 * brake; T[P.rhX] -= .22 * brake;
    T[P.lkX] += .38 * brake; T[P.rkX] += .38 * brake;
    T[P.lift] *= 1 - .8 * brake;
    const plantHip = plant > 0 ? P.lhZ : P.rhZ;
    const plantKnee = plant > 0 ? P.lkX : P.rkX;
    T[plantHip] += plant * .16;
    T[plantKnee] += Math.abs(plant) * .22;
    T[P.spY] -= .12 * plant;
    T[P.lsZ] += .25 * Math.abs(plant); T[P.rsZ] -= .25 * Math.abs(plant);
  }

  _oneShot(T, anim, u, pp, s, ctx) {
    const R = this.leftFoot ? -1 : 1; // kicking leg side: 1 = right
    // kicking leg indices (right leg by default)
    const KH = R > 0 ? P.rhX : P.lhX, KK = R > 0 ? P.rkX : P.lkX, KA = R > 0 ? P.raX : P.laX, KZ = R > 0 ? P.rhZ : P.lhZ;
    const SH = R > 0 ? P.lhX : P.rhX, SK = R > 0 ? P.lkX : P.rkX;
    const OAX = R > 0 ? P.lsX : P.rsX, OAZ = R > 0 ? P.lsZ : P.rsZ, OAE = R > 0 ? P.leX : P.reX; // opposite arm
    const KAX = R > 0 ? P.rsX : P.lsX, KAZ = R > 0 ? P.rsZ : P.lsZ; // kick-side arm
    const oz = R > 0 ? 1 : -1; // abduction sign for opposite (left) arm
    switch (anim) {
      case ANIM.KICK: {
        // animP: 0.4 pass / 0.7 lofted / 1 shot / 1.5 finesse (inside-foot curl) / 2.5 power shot
        const style = pp > 2 ? 2 : pp > 1 ? 1 : 0;
        const pw = style ? 1 : clamp(Number.isFinite(pp) ? pp : 0.6, 0, 1);
        // u=0 is ball release, not the beginning of the backswing. WINDUP
        // provides anticipation before release; instant AI kicks start at contact.
        const pass = pw <= .45;
        const follow = easeOut(seg(u, 0, style === 2 ? .1 : pass ? .09 : .12));
        const recover = smooth(seg(u, style === 2 ? .27 : pass ? .12 : .19, style === 2 ? .5 : .38));
        const thru = pass ? -.62 : -(.75 + .85 * pw);
        T[KH] = lerp(lerp(-.35, thru, follow), T[KH], recover);
        T[KK] = lerp(lerp(.12, pass ? .3 : .4, follow), T[KK], recover);
        T[KA] = lerp(pass ? -.12 : .25, T[KA], recover);
        T[KZ] = -oz * (pass ? .16 : .08) * (1 - recover);
        T[R > 0 ? P.rhY : P.lhY] = oz * (pass ? -.5 : -.08) * (1 - recover);
        T[SH] = -0.3; T[SK] = 0.38; T[R > 0 ? P.laX : P.raX] = 0.1;
        T[OAX] = -0.45; T[OAZ] = oz * (0.9 + 0.3 * pw); T[OAE] = -0.3;
        T[KAX] = 0.35; T[KAZ] = -oz * 0.45;
        T[P.spX] = 0.12 - 0.18 * pw * follow; T[P.spY] = R * (pass ? .12 : .35) * (1 - recover);
        T[P.nkX] = 0.35; T[P.nkY] = 0;
        T[P.roll] = R * 0.1 * (1 - recover); T[P.lift] = 0;
        if (style === 1) {
          // finesse: inside of the boot, the leg opens out and sweeps ACROSS the body, the hips and shoulders turning
          // with it, and the kick leg wraps up toward the far side (the curl); standing foot planted, arms out
          const across = easeOut(seg(u, 0, .17));
          T[KH] = lerp(lerp(-.4, -.95, across), T[KH], recover);
          T[KK] = lerp(lerp(.15, .55, across), T[KK], recover);
          T[KA] = lerp(-.3, T[KA], recover);
          T[KZ] = lerp(-oz * .34, oz * .9, across) * (1 - recover);
          T[R > 0 ? P.rhY : P.lhY] = lerp(oz * -.55, oz * .35, across) * (1 - recover);
          T[P.spY] = lerp(-R * .3, R * .5, across) * (1 - recover);
          T[P.roll] = R * (.2 * (1 - across) - .12 * across) * (1 - recover); T[P.spX] = .16;
          T[OAZ] = oz * 1.15; T[OAX] = -.2; T[KAZ] = -oz * .8;
        } else if (style === 2) {
          // power: straight through the ball, torso over it, big follow-through, long recovery
          T[KH] = lerp(lerp(-.55, -1.6, follow), T[KH], recover);
          T[KK] = lerp(lerp(.05, .2, follow), T[KK], recover);
          T[KA] = lerp(.35, T[KA], recover);
          T[KZ] = 0; T[R > 0 ? P.rhY : P.lhY] = 0;
          T[P.spX] = lerp(.5, .18, recover); T[P.spY] = R * .25 * (1 - recover); T[P.nkX] = .5;
          T[OAX] = -.9; T[OAZ] = oz * 1.35; T[KAX] = .5; T[KAZ] = -oz * .8; T[P.roll] = R * -.06 * (1 - recover);
          T[SH] = -.35; T[SK] = .55;
        }
        // "The Shawky": one of 3 acrobatic overlays on top of the normal strike pose (see `glitchKind`
        // above) — a bicycle kick, a scissor/overhead volley, or a spinning heel, picked per shot.
        if (this.glitch && !pass) {
          const env = follow * (1 - recover);
          if (this.glitchKind === 0) { // bicycle kick: lean back and up, both legs swing overhead
            T[P.pitch] -= 0.55 * env; T[P.lift] += 0.6 * env;
            T[SH] = -0.9 * env; T[SK] = 0.9 * env; T[KH] -= 0.35 * env;
            T[OAX] -= 0.3 * env; T[KAX] += 0.25 * env; T[P.nkX] -= 0.3 * env;
          } else if (this.glitchKind === 1) { // scissor / overhead volley: torso twist, leg crosses over
            T[P.spY] += R * 0.55 * env; T[P.roll] += R * 0.35 * env;
            T[KZ] -= oz * 0.35 * env; T[SH] = -0.55 * env; T[SK] = 0.55 * env; T[P.lift] += 0.35 * env;
          } else { // spinning heel: a full-turn wind-up, ankle flicks back for the heel strike
            T[P.spY] += R * 0.85 * env; T[KA] -= 0.5 * env;
            T[SH] = -0.4 * env; T[SK] = 0.5 * env; T[P.roll] += R * 0.5 * env;
          }
        }
        break;
      }
      case ANIM.WINDUP: {
        // animP: 0..1 normal, 1.x finesse (x = charge), 2.x power shot (x = charge)
        const style = pp >= 2 ? 2 : pp > 1 ? 1 : 0;
        const p = clamp(style ? pp - style : pp, 0, 1);
        if (style === 2) {
          // power shot: the whole leg cocked back and up, heel to the seat, torso leaning back, arms flung wide
          const c = easeOut(p);
          T[KH] = lerp(T[KH], .95 * c + .1, .9); T[KK] = lerp(T[KK], 1.95 * c + .2, .9); T[KA] = .4 * c;
          T[SH] = lerp(T[SH], -.15, .5); T[SK] = lerp(T[SK], .35 * c, .6);
          T[OAZ] = oz * (.5 + .95 * c); T[OAX] = -.35 * c; T[KAZ] = -oz * (.4 + .6 * c); T[KAX] = .2 * c;
          T[P.spX] = -.34 * c; T[P.spY] = -R * .3 * c; T[P.nkX] = -.1 * c;
        } else if (style === 1) {
          // finesse: the foot opens out to the side, hips turned, arms out for balance
          const c = easeOut(p);
          T[KH] = lerp(T[KH], .3 + .3 * c, .85); T[KK] = lerp(T[KK], .8 + .7 * c, .85);
          T[KZ] = -oz * .5 * c; T[R > 0 ? P.rhY : P.lhY] = oz * -.5 * c;
          T[OAZ] = oz * (.5 + .7 * c); T[OAX] = -.2 * c; T[KAZ] = -oz * .5 * c;
          T[P.spY] = R * .3 * c; T[P.roll] = R * .12 * c; T[P.nkX] = .2 * c;
        } else {
          T[KH] = lerp(T[KH], 0.35 + 0.35 * p, 0.8); T[KK] = lerp(T[KK], 0.9 + 0.6 * p, 0.8);
          T[OAZ] = oz * (0.3 + 0.7 * p); T[OAX] = -0.3 * p;
          T[P.spY] = -R * 0.2 * p; T[P.nkX] = 0.25 * p;
        }
        break;
      }
      case ANIM.TACKLE: {
        const a = easeOut(seg(u, 0, 0.12)) * (1 - seg(u, 0.3, 0.42));
        T[KH] = lerp(T[KH], -1.15, a); T[KK] = lerp(T[KK], 0.08, a); T[KZ] = lerp(T[KZ], -oz * 0.3, a); T[KA] = lerp(T[KA], -0.3, a);
        T[SH] = lerp(T[SH], -0.35, a); T[SK] = lerp(T[SK], 0.85, a);
        T[P.spX] = lerp(T[P.spX], 0.4, a); T[OAZ] = lerp(T[OAZ], oz * 0.9, a); T[KAZ] = lerp(T[KAZ], -oz * 0.6, a);
        T[P.lift] = 0;
        break;
      }
      case ANIM.SLIDE: {
        // 0..0.72 slide, 0.72..(1.22) lying ('down')
        const a = easeOut(seg(u, 0, 0.16));
        const d = seg(u, 0.72, 1.0);
        T[P.gl] = 1 - a;
        T[P.bodyY] = lerp(STAND_Y, 0.23, a);
        T[P.pitch] = lerp(0, -1.18 - 0.2 * d, a);
        T[P.roll] = R * 0.38 * a;
        T[KH] = lerp(T[KH], -0.22, a); T[KK] = lerp(T[KK], 0.05, a); T[KA] = -0.2 * a; T[KZ] = 0;
        T[SH] = lerp(T[SH], 0.15, a); T[SK] = lerp(T[SK], 1.75, a);
        T[P.spX] = lerp(T[P.spX], 0.55 - 0.2 * d, a); T[P.spY] = 0;
        T[P.nkX] = 0.35 * a;
        T[OAX] = lerp(T[OAX], 0.7, a); T[OAZ] = lerp(T[OAZ], oz * 0.75, a); T[OAE] = -0.1;
        T[KAX] = lerp(T[KAX], -1.1, a); T[KAZ] = lerp(T[KAZ], -oz * 0.7, a);
        T[P.lift] = 0;
        break;
      }
      case ANIM.HEAD: {
        const jh = clamp(Number.isFinite(pp) ? pp : 0.35, 0, 1.2);
        const v = clamp(u / 0.6, 0, 1);
        const j = Math.sin(Math.PI * v);
        T[P.lift] = jh * j; T[P.gl] = 1;
        T[P.lkX] = 0.15 + 0.75 * j; T[P.rkX] = 0.15 + 0.65 * j; T[P.lhX] = -0.25 * j; T[P.rhX] = -0.1 * j;
        T[P.lsX] = -0.9 * j; T[P.lsZ] = 0.9 * j + 0.1; T[P.leX] = -1.1 * j;
        T[P.rsX] = -0.9 * j; T[P.rsZ] = -0.9 * j - 0.1; T[P.reX] = -1.1 * j;
        const nod = seg(v, 0.35, 0.6);
        T[P.nkX] = lerp(-0.45, 0.45, nod) * j; T[P.spX] = lerp(-0.2, 0.35, nod) * j;
        T[P.nkY] = 0;
        break;
      }
      case ANIM.GKJUMP: {
        // keeper claiming a high ball: jumping catch (arms overhead) or two-fisted punch
        const v = clamp(u / 0.6, 0, 1);
        const j = Math.sin(Math.PI * v);
        T[P.lift] = 0.45 * j; T[P.gl] = 1;
        T[P.lkX] = 0.2 + 0.9 * j; T[P.rkX] = 0.1 + 0.4 * j; T[P.lhX] = -0.6 * j; T[P.rhX] = -0.05 * j;
        if (pp >= 1) {
          const th = seg(v, 0.2, 0.45);
          T[P.lsX] = lerp(-1.3, -2.6, th); T[P.rsX] = lerp(-1.3, -2.6, th); T[P.lsZ] = 0.12; T[P.rsZ] = -0.12;
          T[P.leX] = lerp(-1.5, -0.05, th); T[P.reX] = lerp(-1.5, -0.05, th);
        } else {
          T[P.lsX] = -2.9 * j; T[P.rsX] = -2.9 * j; T[P.lsZ] = 0.22; T[P.rsZ] = -0.22; T[P.leX] = -0.3 * j; T[P.reX] = -0.3 * j;
        }
        T[P.spX] = -0.15 * j; T[P.nkX] = -0.35 * j;
        break;
      }
      case ANIM.DIVE: {
        // Keeper dive. The sim turns him to face the ball before he goes (core/sim.js `_diveAct`), so the body rolls side-on
        // with the chest toward the shot. Shapes, chosen from the hand height / distance the sim encodes:
        //   low     hands near the grass: flat along the ground (belly-down scoop for a short step)
        //   mid     body horizontal at chest height, both arms stretched to the side
        //   high    stretched: near-vertical flight, top arm fully extended, tip-over at the bar
        //   diag    far and high: body angled ~55 degrees, rising, head leading
        // then land on the side, lie a moment and get up (push up, knee, stand).
        const D = decodeDive(pp);
        const side = D.side, hgt = D.h;
        const lateral = (ctx.ballX - this.px) * -Math.sin(this.face) + (ctx.ballZ - this.pz) * Math.cos(this.face);
        const cosF = Math.cos(this.face);
        const dr = this.diveSide || (Math.abs(lateral) > 0.05 ? Math.sign(lateral) : (Math.sign(side * cosF) || side));
        const F = D.flight, LIE = 0.38;
        const tr = D.legacy ? 1 : [0.5, 0.75, 0.95, 1][D.travel];
        const load = seg(u, 0, 0.1);
        const fl = seg(u, 0.06, F);
        const land = seg(u, F, F + 0.2);
        const rise = seg(u, F + LIE, F + LIE + 0.5);
        const kneel = smooth(seg(rise, 0, 0.5)), stand = smooth(seg(rise, 0.5, 1));
        const high = clamp((hgt - 1.35) / 0.9, 0, 1);
        const low = clamp((0.65 - hgt) / 0.4, 0, 1);
        const diag = D.legacy ? 0 : clamp((D.travel - 1) / 2, 0, 1) * clamp((hgt - 0.8) / 0.5, 0, 1) * (1 - high * 0.4);
        const tip = clamp((hgt - 2.05) / 0.35, 0, 1);
        const scoop = !D.legacy && D.travel === 0 && low > 0.4 ? 1 : 0; // short low dive onto the ball: belly down
        // roll of the body about its chest axis: 1.5 = lying on its side
        const rollFly = lerp(0.85, lerp(lerp(1.5, 1.28, high), 1.12, diag), tr) - 0.3 * tip;
        const peak = clamp(hgt * (0.85 - 0.25 * high) + 0.1, 0.34, 1.6) - low * 0.08;
        let y = STAND_Y - 0.24 * load * (1 - fl);
        if (fl > 0) y = lerp(STAND_Y - 0.24, peak, easeOut(fl));
        y = lerp(y, 0.2, easeIn(land));
        y = lerp(y, 0.46, kneel);
        y = lerp(y, STAND_Y, stand);
        let roll = lerp(0.14 * load, rollFly, easeOut(fl));
        roll = lerp(roll, 1.5, land);
        roll = lerp(roll, 0.55, kneel);
        roll = lerp(roll, 0, stand);
        T[P.gl] = Math.max(1 - smooth(seg(u, 0.04, 0.09)), smooth(seg(stand, 0.7, 1)));
        T[P.bodyY] = y;
        T[P.roll] = dr * roll;
        T[P.yaw] = dr * (0.32 * diag * (1 - land) + 0.1 * high * fl * (1 - land)) * (1 - kneel);
        // chest: belly-down scoop for short low dives, leaning back at the bar, a little forward otherwise
        T[P.pitch] = (scoop * 0.55 * (1 - kneel) + (-0.1 - 0.5 * tip - 0.16 * diag) * fl * (1 - land) * (1 - scoop) + 0.2 * kneel) * (1 - stand);
        const reach = easeOut(fl) * (1 - 0.7 * kneel);
        const arm = (z, up) => lerp(0.3, z, reach) * (1 - 0.15 * up);
        // arms: both overhead toward the dive side; the top arm (left when diving to the right) stretches furthest on a high save
        const topL = dr > 0, hiK = 0.35 * high;
        T[P.lsZ] = arm(2.85 - (topL ? 0 : hiK), 0); T[P.lsX] = lerp(-0.3, topL ? -0.1 : -0.55 - 0.3 * high, reach); T[P.leX] = lerp(-0.6, topL ? -0.05 : -0.35 * high - 0.1, reach);
        T[P.rsZ] = -arm(2.85 - (topL ? hiK : 0), 0); T[P.rsX] = lerp(-0.3, topL ? -0.55 - 0.3 * high : -0.1, reach); T[P.reX] = lerp(-0.6, topL ? -0.35 * high - 0.1 : -0.05, reach);
        // legs: trailing leg bent, lead leg trailing straight; load = crouch before take-off
        const leadH = dr > 0 ? P.rhX : P.lhX, leadK = dr > 0 ? P.rkX : P.lkX, trH = dr > 0 ? P.lhX : P.rhX, trK = dr > 0 ? P.lkX : P.rkX;
        T[leadH] = lerp(-0.55 * load, -0.15 - 0.2 * high, fl); T[leadK] = lerp(0.9 * load, 0.15 + 0.3 * low, fl);
        T[trH] = lerp(-0.55 * load, -0.55 + 0.35 * diag, fl); T[trK] = lerp(0.9 * load, 1.1 - 0.4 * high, fl);
        T[P.lhZ] = (dr < 0 ? 0.25 * fl : 0.05); T[P.rhZ] = (dr > 0 ? -0.25 * fl : -0.05);
        // getting up: knees under the body, then stand
        T[P.lkX] = lerp(T[P.lkX], 1.5, kneel * (1 - stand)); T[P.rkX] = lerp(T[P.rkX], 1.1, kneel * (1 - stand));
        T[P.lhX] = lerp(T[P.lhX], -0.7, kneel * (1 - stand)); T[P.rhX] = lerp(T[P.rhX], -0.35, kneel * (1 - stand));
        T[P.spX] = 0.25 * load * (1 - fl) + 0.1 * fl + 0.3 * kneel * (1 - stand); T[P.spZ] = -dr * 0.15 * fl * (1 - kneel); T[P.spY] = 0;
        T[P.nkY] = 0; T[P.nkX] = -0.15 * fl * (1 - land);
        T[P.lift] = 0;
        if (D.fwd) {
          // Forward lunge at the dribbler's feet (core/sim.js `_gkLunge`): launch off the plant foot low over the grass, both
          // hands reaching ahead along the line to the ball, chest down. After the touch the arms fold in around the ball,
          // he slides on his belly, lies a moment, then pushes up to a kneel and stands (same rise as the side dives).
          const fly = easeOut(fl), sl = easeIn(land), fold = seg(u, F + 0.05, F + 0.3), sm = 1 - stand;
          let yy = STAND_Y - 0.3 * load * (1 - fl);
          if (fl > 0) yy = lerp(STAND_Y - 0.3, 0.72, fly);
          yy = lerp(yy, 0.27, sl); yy = lerp(yy, 0.46, kneel); yy = lerp(yy, STAND_Y, stand);
          T[P.bodyY] = yy;
          T[P.pitch] = lerp(lerp(0.2 * load, 1.05, fly), 1.3, sl) * (1 - kneel * 0.75) * sm;
          T[P.roll] = dr * (0.2 * fly + 0.12 * sl) * (1 - kneel);
          T[P.yaw] = 0;
          const aim = lerp(lerp(-0.4, -2.85, fly), -1.45, fold * (1 - kneel));
          T[P.lsX] = aim; T[P.rsX] = aim;
          T[P.lsZ] = lerp(0.3, 0.14, fly) + 0.2 * fold; T[P.rsZ] = -(lerp(0.3, 0.14, fly) + 0.2 * fold);
          T[P.leX] = lerp(-0.6, -0.08, fly) - 1.5 * fold * (1 - kneel); T[P.reX] = T[P.leX];
          T[P.lhX] = lerp(lerp(-0.55 * load, 0.32, fl), 0.15, sl); T[P.rhX] = lerp(lerp(-0.55 * load, 0.05, fl), 0.1, sl);
          T[P.lkX] = lerp(lerp(0.9 * load, 0.55, fl), 0.25, sl); T[P.rkX] = lerp(lerp(0.9 * load, 0.85, fl), 0.3, sl);
          T[P.lhZ] = 0.08 * fl; T[P.rhZ] = -0.08 * fl;
          T[P.lkX] = lerp(T[P.lkX], 1.5, kneel * sm); T[P.rkX] = lerp(T[P.rkX], 1.1, kneel * sm);
          T[P.lhX] = lerp(T[P.lhX], -0.7, kneel * sm); T[P.rhX] = lerp(T[P.rhX], -0.35, kneel * sm);
          T[P.spX] = (0.12 * fl + 0.3 * kneel) * sm; T[P.spZ] = 0; T[P.spY] = 0;
          T[P.nkX] = -0.55 * fly * (1 - kneel); T[P.nkY] = 0;
        }
        break;
      }
      case ANIM.CELEB: {
        // sim variants: 0 arms up, 1 airplane, 2 knee slide. Non-scorers join in with arms up / clapping.
        let kind = Math.abs(Math.round(pp)) % 4;
        const isScorer = ctx.scorer < 0 || ctx.idx === ctx.scorer;
        if (!isScorer) kind = 3 + (this.seed % 2);
        else if (kind === 0 && (this.seed % 2)) kind = 5; // fist-pump variant of "arms up"
        if (isScorer && kind === 0 && this.seed % 3 === 0) kind = 6;
        if (isScorer && kind === 5 && this.seed % 3 === 0) kind = 7;
        if (isScorer && kind === 3) kind = 6;
        if (kind === 1) { // airplane
          T[P.lsZ] = 1.45; T[P.rsZ] = -1.45; T[P.lsX] = 0.1; T[P.rsX] = 0.1; T[P.leX] = -0.05; T[P.reX] = -0.05;
          T[P.roll] = 0.28 * Math.sin(u * 1.8); T[P.spX] = 0.05; T[P.nkX] = -0.25;
        } else if (kind === 2) { // knee slide
          const k = sstep(0.35, 0.6, u) * (1 - sstep(2.6, 3.0, u));
          if (k > 0) {
            T[P.gl] = 1 - k; T[P.bodyY] = lerp(T[P.bodyY], 0.6, k);
            T[P.lhX] = lerp(T[P.lhX], 0.25, k); T[P.rhX] = lerp(T[P.rhX], 0.25, k);
            T[P.lkX] = lerp(T[P.lkX], 1.72, k); T[P.rkX] = lerp(T[P.rkX], 1.72, k); T[P.laX] = 0.6 * k; T[P.raX] = 0.6 * k;
            T[P.lhZ] = 0.12 * k; T[P.rhZ] = -0.12 * k;
            T[P.pitch] = -0.45 * k; T[P.spX] = lerp(T[P.spX], -0.2, k); T[P.nkX] = -0.5 * k;
            T[P.lsX] = lerp(T[P.lsX], -2.5, k); T[P.lsZ] = lerp(T[P.lsZ], 0.7, k); T[P.leX] = lerp(T[P.leX], -0.2, k);
            T[P.rsX] = lerp(T[P.rsX], -2.5, k); T[P.rsZ] = lerp(T[P.rsZ], -0.7, k); T[P.reX] = lerp(T[P.reX], -0.2, k);
            T[P.lift] = 0;
          }
          if (u > 2.8) { T[P.lsZ] = 1.3; T[P.rsZ] = -1.3; }
        } else if (kind === 7) { // compact backward somersault, then a cushioned landing
          const takeoff = .35, landing = 1.25;
          const flight = seg(u, takeoff, landing);
          const crouch = sstep(.05, .25, u) * (1 - sstep(.25, takeoff, u));
          const impact = sstep(landing, 1.35, u) * (1 - sstep(1.35, 1.65, u));
          const airborne = u > takeoff && u < landing;
          const tuck = Math.sin(Math.PI * flight);
          T[P.gl] = 0;
          T[P.bodyY] = STAND_Y - .2 * (crouch + impact) + 1.45 * Math.sin(Math.PI * flight);
          // Keep the angle unwrapped after landing: -2pi is the same upright pose.
          T[P.pitch] = -Math.PI * 2 * smooth(flight);
          T[P.lkX] = T[P.rkX] = .2 + 1.7 * tuck + .5 * (crouch + impact);
          T[P.lhX] = T[P.rhX] = -.1 - .8 * tuck - .25 * (crouch + impact);
          T[P.lsX] = T[P.rsX] = airborne ? -2.5 + 1.6 * tuck : -.5;
          T[P.leX] = T[P.reX] = -.25 - tuck;
          T[P.spX] = .15 * tuck; T[P.roll] = 0; T[P.lift] = 0;
        } else if (kind === 6) { // badge kiss; hand draws the shirt toward the bowed head
          const k = sstep(0.15, 0.65, u) * (1 - sstep(2.4, 2.9, u));
          T[P.rsX] = lerp(T[P.rsX], -0.95, k); T[P.rsY] = -0.6 * k;
          T[P.rsZ] = lerp(T[P.rsZ], 0.25, k); T[P.reX] = lerp(T[P.reX], -2.1, k);
          T[P.nkX] = 0.45 * k; T[P.nkY] = 0.18 * k;
          T[P.spX] = 0.12 * k; T[P.lift] = 0;
        } else if (kind === 5) { // jump + fist pump
          const cyc = (u % 0.9) / 0.9;
          const j = cyc < 0.5 ? Math.sin(Math.PI * cyc * 2) : 0;
          T[P.lift] += 0.42 * j * (s < 2.5 ? 1 : 0.3); T[P.lkX] += 0.5 * j; T[P.rkX] += 0.5 * j;
          T[P.rsX] = -2.9; T[P.rsZ] = -0.2; T[P.reX] = -0.35 - 0.6 * (1 - j);
          T[P.lsX] = -0.2; T[P.lsZ] = 0.35; T[P.leX] = -1.4;
          T[P.nkX] = -0.35;
        } else {
          // arms up (0 / 3) with little jumps when slow, or clapping (4)
          const cyc = ((u + (this.seed % 7) * 0.13) % 0.75) / 0.75;
          const j = cyc < 0.45 ? Math.sin(Math.PI * cyc / 0.45) : 0;
          if (kind !== 4) { T[P.lsX] = -2.7; T[P.rsX] = -2.7; T[P.lsZ] = 0.35; T[P.rsZ] = -0.35; T[P.leX] = -0.3; T[P.reX] = -0.3; T[P.lift] += 0.25 * j * (s < 2 ? 1 : 0); }
          else { T[P.lsX] = -1.2; T[P.rsX] = -1.2; T[P.lsZ] = -0.3 + 0.25 * Math.sin(u * 16); T[P.rsZ] = 0.3 - 0.25 * Math.sin(u * 16); T[P.leX] = -0.9; T[P.reX] = -0.9; }
          T[P.nkX] = -0.2;
        }
        break;
      }
      case ANIM.THROW: {
        const a = seg(u, 0.02, 0.28), r = seg(u, 0.3, 0.45);
        const ax = lerp(-2.95, -1.35, easeIn(a)) + 0.35 * r;
        T[P.lsX] = ax; T[P.rsX] = ax; T[P.lsZ] = 0.28; T[P.rsZ] = -0.28;
        T[P.leX] = lerp(-1.5, -0.1, a); T[P.reX] = lerp(-1.5, -0.1, a);
        T[P.spX] = lerp(-0.28, 0.35, easeIn(a)) - 0.1 * r; T[P.nkX] = lerp(-0.2, 0.2, a);
        T[P.lhX] = -0.35; T[P.lkX] = 0.15; T[P.rhX] = 0.3; T[P.rkX] = 0.3; T[P.laX] = 0; T[P.raX] = -0.3;
        T[P.lift] = 0; T[P.roll] = 0; T[P.spY] = 0; T[P.nkY] = 0;
        break;
      }
      case ANIM.FALL: {
        const f = easeIn(seg(u, 0, 0.38));
        const up = seg(u, 0.95, 1.4);
        const dirB = (this.seed % 3) === 0 ? -1 : 1; // some fall backwards
        T[P.gl] = 1 - f;
        T[P.bodyY] = lerp(lerp(STAND_Y, 0.16, f), 0.55, up);
        T[P.pitch] = dirB * lerp(lerp(0, 1.48, f), 0.6, up);
        T[P.roll] = 0.25 * f * ((this.seed % 2) ? 1 : -1) * (1 - up);
        T[P.lsX] = lerp(T[P.lsX], dirB > 0 ? -2.2 : 0.8, f); T[P.rsX] = lerp(T[P.rsX], dirB > 0 ? -2.0 : 0.9, f);
        T[P.lsZ] = 0.5 * f + 0.1; T[P.rsZ] = -0.5 * f - 0.1; T[P.leX] = -0.5; T[P.reX] = -0.5;
        T[P.lhX] = lerp(T[P.lhX], 0.15 * dirB, f); T[P.rhX] = lerp(T[P.rhX], -0.1, f); T[P.lkX] = lerp(T[P.lkX], 0.5, f); T[P.rkX] = lerp(T[P.rkX], 0.2, f);
        if (up > 0) { T[P.lkX] = lerp(T[P.lkX], 1.6, up); T[P.rkX] = lerp(T[P.rkX], 1.2, up); T[P.lhX] = lerp(T[P.lhX], -0.6, up); }
        T[P.spX] = lerp(T[P.spX], -0.1 * dirB, f); T[P.nkX] = dirB > 0 ? -0.5 * f : 0.4 * f;
        T[P.lift] = 0;
        break;
      }
      case ANIM.HOLD: {
        T[P.lsX] = -0.95; T[P.rsX] = -0.95; T[P.lsZ] = -0.22; T[P.rsZ] = 0.22; T[P.leX] = -1.45; T[P.reX] = -1.45;
        T[P.lsY] = 0.3; T[P.rsY] = -0.3;
        T[P.spX] += 0.08; T[P.nkX] = 0.1;
        break;
      }
      case ANIM.SKILL: {
        const idx = Math.round(pp) % 10;
        const sd = pp >= 10 ? -1 : 1;
        const L = sd > 0; // side leg: right leg for side>0 ... choose leg that moves over the ball
        const hX = L ? P.rhX : P.lhX, kX = L ? P.rkX : P.lkX, hZ = L ? P.rhZ : P.lhZ, aX = L ? P.raX : P.laX;
        const zs = L ? -1 : 1;
        T[P.lsZ] = 0.75; T[P.rsZ] = -0.75; T[P.leX] = -0.4; T[P.reX] = -0.4;
        if (idx === 0) { // step-over
          const v = clamp(u / 0.55, 0, 1);
          T[hX] = -0.55 * Math.sin(Math.PI * v); T[kX] = 0.9 * Math.sin(Math.PI * v);
          T[hZ] = zs * (-0.35 + 0.8 * v) * Math.sin(Math.PI * v);
          T[P.roll] = -zs * 0.18 * Math.sin(Math.PI * v); T[P.spY] = zs * 0.3 * Math.sin(Math.PI * v);
          T[P.lift] = 0;
        } else if (idx === 1) { // roulette spin
          const v = clamp(u / 0.62, 0, 1);
          T[P.yaw] = sd * Math.PI * 2 * smooth(v);
          T[hX] = -0.4 * Math.sin(Math.PI * 2 * v); T[kX] = 0.6 * Math.abs(Math.sin(Math.PI * 2 * v));
          T[aX] = 0.4 * Math.sin(Math.PI * v);
          T[P.lsZ] = 1.0; T[P.rsZ] = -1.0; T[P.spX] = 0.15;
        } else if (idx === 2) { // ball roll (sole drag)
          const v = clamp(u / 0.45, 0, 1);
          T[hX] = -0.35; T[kX] = 0.65; T[aX] = -0.45;
          T[hZ] = zs * lerp(0.25, -0.35, smooth(v));
          T[P.roll] = zs * 0.12; T[P.spX] = 0.18;
        } else if (idx === 3) { // heel flick
          const v = clamp(u / 0.4, 0, 1);
          T[hX] = lerp(-0.5, 0.65, smooth(v)); T[kX] = lerp(0.3, 1.5, smooth(v)); T[aX] = 0.3;
          T[P.spX] = 0.25; T[P.nkX] = 0.3;
        } else if (idx === 4) { // drag back: sole on top of the ball rolls it back, a low half turn, then away
          const v = clamp(u / 0.28, 0, 1), w = seg(u, 0.28, 0.62);
          T[hX] = lerp(-0.2, -0.75, smooth(v)) * (1 - w); T[kX] = lerp(0.2, 0.35, smooth(v)) * (1 - w); T[aX] = -0.5 * (1 - w) * v;
          const crouch = Math.sin(Math.PI * clamp(u / 0.62, 0, 1));
          T[P.spX] = 0.18 + 0.22 * crouch; T[P.lift] = 0; T[P.roll] = zs * -0.1 * v * (1 - w);
          T[P.lkX] = Math.max(T[P.lkX], 0.4 * crouch); T[P.rkX] = Math.max(T[P.rkX], 0.4 * crouch);
          T[P.lsZ] = 0.9; T[P.rsZ] = -0.9;
        } else if (idx === 5) { // La Croqueta: the ball passed from one foot to the other with quick short touches
          const ph = u * 26;
          const wf = Math.sin(Math.PI * clamp(u / 0.6, 0, 1));
          T[P.lhZ] = 0.05 + 0.32 * Math.sin(ph) * wf * sd; T[P.rhZ] = -0.05 + 0.32 * Math.sin(ph) * wf * sd;
          T[P.lhX] = -0.25 * Math.max(0, Math.sin(ph)) * wf; T[P.rhX] = -0.25 * Math.max(0, -Math.sin(ph)) * wf;
          T[P.lkX] = 0.35 * wf; T[P.rkX] = 0.35 * wf;
          T[P.roll] = sd * 0.13 * Math.sin(ph * 0.5) * wf; T[P.spX] = 0.2; T[P.lift] = 0;
          T[P.lsZ] = 0.85; T[P.rsZ] = -0.85;
        } else if (idx === 6) { // elastico: outside of the boot pushes it one way, the same foot snaps it back inside
          const a1 = seg(u, 0, 0.22), a2 = seg(u, 0.22, 0.36), a3 = seg(u, 0.4, 0.62);
          T[hX] = -0.35 - 0.1 * Math.sin(Math.PI * a2);
          T[kX] = 0.5 + 0.2 * a1;
          // leg opens outward (outside of the foot), then sweeps back across the ball
          T[hZ] = zs * lerp(lerp(0.05, -0.55, smooth(a1)), 0.6, smooth(a2)) * (1 - a3);
          T[P.roll] = -zs * (0.16 * a1 - 0.3 * a2) * (1 - a3); T[P.spY] = zs * (0.2 * a1 - 0.35 * a2) * (1 - a3);
          T[P.spX] = 0.2 + 0.1 * a2; T[P.lift] = 0;
          T[P.lsZ] = 0.9; T[P.rsZ] = -0.9;
        } else if (idx === 7) { // rainbow flick: heels trap the ball, a hop, the ball goes up and over
          const wind = seg(u, 0, 0.2), hop = Math.sin(Math.PI * seg(u, 0.16, 0.5));
          // one boot folds up behind the ball (heel up), the standing leg stays long, both tuck on the hop
          const ohX = L ? P.lhX : P.rhX, okX = L ? P.lkX : P.rkX;
          T[kX] = 1.7 * wind * (1 - 0.5 * hop) + 0.7 * hop; T[hX] = 0.15 * wind - 0.25 * hop; T[aX] = 0.4 * wind;
          T[okX] = 0.12 + 0.6 * hop; T[ohX] = -0.05 - 0.2 * hop;
          T[P.lift] = 0.4 * hop; T[P.spX] = 0.14 + 0.25 * hop; T[P.nkX] = -0.3 * hop;
          T[P.lsZ] = 1.05; T[P.rsZ] = -1.05; T[P.lsX] = -0.3 * hop; T[P.rsX] = -0.3 * hop;
        } else { // fake shot: the leg goes back and swings through, but the ball stays; then a step past
          const back = seg(u, 0, 0.16), sw = seg(u, 0.16, 0.3), out = seg(u, 0.3, 0.5);
          const kh = R > 0 ? P.rhX : P.lhX, kk = R > 0 ? P.rkX : P.lkX;
          T[kh] = lerp(lerp(-0.1, 0.8, back), -0.95, easeOut(sw)) * (1 - out);
          T[kk] = lerp(lerp(0.2, 1.7, back), 0.3, easeOut(sw)) * (1 - out);
          T[P.spX] = lerp(0.1, -0.2, back) + 0.4 * sw * (1 - out); T[P.nkX] = 0.35 * sw;
          T[R > 0 ? P.lsX : P.rsX] = -0.5 * sw; T[P.lift] = 0;
          T[P.lsZ] = 0.85; T[P.rsZ] = -0.85;
        }
        break;
      }
      case ANIM.WALL: {
        const jh = pp || 0.35;
        const v = clamp(u / 0.6, 0, 1);
        const j = u > 0 && u < 0.6 ? Math.sin(Math.PI * v) : 0;
        T[P.lsX] = -0.4; T[P.lsZ] = -0.32; T[P.leX] = -0.75; T[P.lsY] = 0.25;
        T[P.rsX] = -0.4; T[P.rsZ] = 0.32; T[P.reX] = -0.75; T[P.rsY] = -0.25;
        T[P.lhX] = -0.2 * j; T[P.rhX] = -0.2 * j; T[P.lkX] = 0.1 + 0.6 * j; T[P.rkX] = 0.1 + 0.6 * j;
        T[P.lhZ] = 0; T[P.rhZ] = 0;
        T[P.lift] = jh * j; T[P.spX] = 0.08; T[P.nkX] = -0.1;
        break;
      }
      case ANIM.CHEST: {
        const k = Math.sin(Math.PI * clamp(u / 0.3, 0, 1));
        T[P.spX] = lerp(T[P.spX], -0.38, k); T[P.nkX] = 0.45 * k;
        T[P.lsX] = 0.45 * k; T[P.rsX] = 0.45 * k; T[P.lsZ] = 0.1 + 0.6 * k; T[P.rsZ] = -0.1 - 0.6 * k; T[P.leX] = -0.8 * k; T[P.reX] = -0.8 * k;
        T[P.lkX] += 0.25 * k; T[P.rkX] += 0.25 * k;
        break;
      }
      case ANIM.GKREADY: {
        // ready (animP 0): feet a bit wider than the shoulders, knees soft, hands out in front, facing the ball.
        // set (animP 1, a shot is on its way): deeper, wider, weight on the toes, a small split-step hop.
        const st = clamp(pp, 0, 1);
        const bob = Math.sin(ctx.t * (5 + 8 * st) + this.seed) * (0.02 + 0.03 * st);
        const knee = lerp(0.62, 1.0, st) + bob;
        T[P.lhX] = -lerp(0.38, 0.6, st); T[P.rhX] = -lerp(0.38, 0.6, st); T[P.lkX] = knee; T[P.rkX] = knee; T[P.laX] = -lerp(0.25, 0.4, st); T[P.raX] = -lerp(0.25, 0.4, st);
        T[P.lhZ] = lerp(0.14, 0.3, st); T[P.rhZ] = -lerp(0.14, 0.3, st); T[P.lhY] = -0.15; T[P.rhY] = 0.15;
        T[P.spX] = lerp(0.3, 0.55, st); T[P.nkX] = -lerp(0.25, 0.45, st); T[P.nkY] = this.headYaw * 0.5;
        T[P.lsX] = -lerp(0.45, 0.7, st); T[P.rsX] = -lerp(0.45, 0.7, st); T[P.lsZ] = lerp(0.4, 0.62, st); T[P.rsZ] = -lerp(0.4, 0.62, st); T[P.leX] = -lerp(0.55, 0.75, st); T[P.reX] = -lerp(0.55, 0.75, st);
        T[P.lift] = st * 0.045 * Math.max(0, Math.sin(ctx.t * 13 + this.seed)); T[P.roll] = 0; T[P.spY] = 0;
        break;
      }
      default: break;
    }
  }

  _legDrop(hX, kX, hZ, pitch) {
    const c = Math.cos(hZ);
    return c * (-HIP_DY + THIGH * Math.cos(pitch + hX) + SHIN * Math.cos(pitch + hX + kX)) + FOOT_H * Math.cos(pitch + hX + kX) * 0.8 + 0.015;
  }

  _apply() {
    const p = this.pose;
    const pitch = p[P.pitch];
    const lock = Math.max(this._legDrop(p[P.lhX], p[P.lkX], p[P.lhZ], pitch), this._legDrop(p[P.rhX], p[P.rkX], p[P.rhZ], pitch));
    const y = lerp(p[P.bodyY], lock + p[P.lift], p[P.gl]);
    this.body.position.y = y;
    this.body.rotation.set(pitch, p[P.yaw], p[P.roll]);
    this.spine.rotation.set(p[P.spX], p[P.spY], p[P.spZ]);
    this.head.rotation.set(p[P.nkX], p[P.nkY], 0);
    const [aL, aR] = this.arms;
    aL.sh.rotation.set(p[P.lsX], p[P.lsY], p[P.lsZ]); aL.elbow.rotation.x = p[P.leX];
    aR.sh.rotation.set(p[P.rsX], p[P.rsY], p[P.rsZ]); aR.elbow.rotation.x = p[P.reX];
    const [lL, lR] = this.legs;
    lL.hip.rotation.set(p[P.lhX], p[P.lhY], p[P.lhZ]); lL.knee.rotation.x = p[P.lkX]; lL.ankle.rotation.x = p[P.laX];
    lR.hip.rotation.set(p[P.rhX], p[P.rhY], p[P.rhZ]); lR.knee.rotation.x = p[P.rkX]; lR.ankle.rotation.x = p[P.raX];
  }

  // world position of the head top (for markers)
  headHeight() { return (this.body.position.y + 0.9) * this.scale; }
}

export { STAND_Y };
