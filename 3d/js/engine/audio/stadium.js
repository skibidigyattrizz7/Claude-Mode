// Stadium soundscape: a drop-in superset of ui/audio.js MatchAudio (same constructor and methods:
// unlock, setVolume, update(dt, excitement, paused), kick, whistle, net, post, ooh, goal, chant, cheer,
// dispose) plus extras: kick(speed, kind), crossbar, keeperCatch, parry, foul(side), miss, attack,
// whistleKind, setHomeWeight, duck and event(evt). Everything is synthesised (no audio files).
//
// Graph:  beds/voices -> crowdBus -> bedDuck -+
//         reactions (roar/groan/boo...) -> reactBus -> reactDuck -+-> master -> compressor -> out
//         ball / whistle / keeper one-shots -> fxBus -----------+
// Home crowd is panned left, away right (setHomeWeight shifts how loud each end is).
// Cost control: a handful of looping sources made once, one-shots are capped by VOICE_CAP,
// and gain changes go through setTargetAtTime at ~15 Hz so nothing clicks.
const VOICE_CAP = 14;
const clamp01 = (v) => Math.max(0, Math.min(1, v));
let active = null;
/** The most recently constructed live instance (commentary.js ducks/reacts through it). */
export const activeStadium = () => active;

export class MatchAudio {
  constructor() {
    this.ctx = null;
    this.ok = typeof window !== 'undefined' && !!(window.AudioContext || window.webkitAudioContext);
    this.excite = 0; this.roar = 0; this.vol = 1; this._muted = false;
    this.homeWeight = 0.6;
    this._acc = 0; this._voices = 0; this._peak = 0; this._peakAt = 0; this._lastScore = -9;
    this._swell = [0, 0];            // [home, away] extra crowd energy that decays
    this._duckVoice = 0; this._duckMoment = 0; this._momentUntil = 0; this._chantIn = 25;
    this._recent = new Map();        // one-shot throttle: key -> last time
    this._gesture = () => this.unlock();
    if (this.ok) for (const ev of ['pointerdown', 'keydown', 'touchstart']) window.addEventListener(ev, this._gesture, { passive: true });
    active = this;
  }

  get muted() { return this._muted; }
  set muted(v) { this._muted = !!v; this._applyMaster(); }
  setMuted(v) { this.muted = v; }
  setVolume(v) { this.vol = clamp01(+v || 0); this._applyMaster(); }
  setHomeWeight(w) { this.homeWeight = Math.max(0.1, Math.min(0.9, +w || 0.6)); }
  _applyMaster() {
    if (!this.ctx) return;
    this.master.gain.setTargetAtTime(this._muted ? 0 : 0.8 * this.vol, this.ctx.currentTime, 0.05);
  }

  unlock() {
    if (!this.ok) return;
    try {
      if (!this.ctx) this._init();
      if (this.ctx.state === 'suspended') this.ctx.resume();
    } catch { this.ok = false; }
  }

  _gain(parent, v = 0) { const g = this.ctx.createGain(); g.gain.value = v; if (parent) g.connect(parent); return g; }

  _init() {
    const AC = window.AudioContext || window.webkitAudioContext;
    const ctx = (this.ctx = new AC());
    const sr = ctx.sampleRate;
    this.master = this._gain(null, 0);
    const comp = ctx.createDynamicsCompressor();
    comp.threshold.value = -16; comp.knee.value = 18; comp.ratio.value = 4; comp.attack.value = 0.004; comp.release.value = 0.2;
    this.master.connect(comp); comp.connect(ctx.destination);
    this._applyMaster();
    this.bedDuck = this._gain(this.master, 1);
    this.reactDuck = this._gain(this.master, 1);
    this.fxBus = this._gain(this.master, 1);
    this.crowdBus = this._gain(this.bedDuck, 1);
    const pan = (p) => {
      const g = this._gain(this.reactDuck, 1);
      if (ctx.createStereoPanner) { const s = ctx.createStereoPanner(); s.pan.value = p; g.disconnect(); g.connect(s); s.connect(this.reactDuck); }
      return g;
    };
    this.react = { home: pan(-0.55), away: pan(0.55), mid: pan(0) };
    // noise buffers: brown (crowd body) and white (hits, hiss)
    const len = sr * 4;
    const brown = ctx.createBuffer(2, len, sr);
    for (let c = 0; c < 2; c++) {
      const d = brown.getChannelData(c); let last = 0;
      for (let i = 0; i < len; i++) { last = (last + 0.02 * (Math.random() * 2 - 1)) / 1.02; d[i] = last * 3.5; }
    }
    const white = ctx.createBuffer(1, sr, sr);
    const wd = white.getChannelData(0);
    for (let i = 0; i < wd.length; i++) wd[i] = Math.random() * 2 - 1;
    this.white = white; this.brown = brown;
    this._flutter = Float32Array.from({ length: 48 }, () => 0.15 + Math.random() * 0.85); // applause texture
    const loop = (buf, rate, parent, type, freq, q, gain) => {
      const src = ctx.createBufferSource(); src.buffer = buf; src.loop = true; src.playbackRate.value = rate;
      src.loopStart = Math.random() * 1.5;
      const f = ctx.createBiquadFilter(); f.type = type; f.frequency.value = freq; f.Q.value = q;
      const g = this._gain(parent, gain); src.connect(f).connect(g); src.start();
      return { src, filter: f, gain: g };
    };
    // living bed: low rumble + two end-stands (home left, away right) + a murmur with slow breathing
    this.bed = loop(brown, 1, this.crowdBus, 'lowpass', 900, 0.7, 0.2);
    this.endH = loop(brown, 1.35, null, 'bandpass', 620, 0.9, 0);
    this.endA = loop(brown, 1.2, null, 'bandpass', 700, 0.9, 0);
    for (const [end, p] of [[this.endH, -0.6], [this.endA, 0.6]]) {
      if (ctx.createStereoPanner) { const s = ctx.createStereoPanner(); s.pan.value = p; end.gain.connect(s); s.connect(this.crowdBus); } else end.gain.connect(this.crowdBus);
    }
    this.mur = loop(brown, 1.7, this.crowdBus, 'bandpass', 700, 1.1, 0);
    const lfo = ctx.createOscillator(); lfo.frequency.value = 0.37;
    const lg = this._gain(this.mur.gain.gain, 0.04); lfo.connect(lg); lfo.start(); this.lfo = lfo;
  }

  // ------------------------------------------------------------------ per-frame crowd bed
  // excitement 0..1 (ball near goal / attacks). Optional 4th arg { homeAttacking: bool } weights the ends.
  update(dt, excitement, paused, info) {
    if (!this.ctx) return;
    const now = this.ctx.currentTime;
    this.excite += (excitement - this.excite) * Math.min(1, dt * 1.2);
    this.roar = Math.max(0, this.roar - dt * 0.18);
    this._swell[0] = Math.max(0, this._swell[0] - dt * 0.2);
    this._swell[1] = Math.max(0, this._swell[1] - dt * 0.2);
    // a big attack that fizzles out with no goal: the crowd groans (once, throttled)
    if (this.excite > this._peak) { this._peak = this.excite; this._peakAt = now; }
    else if (this._peak > 0.55 && this.excite < this._peak - 0.3 && this.roar < 0.2 && now - this._lastScore > 3) { this.miss(this._peak); this._peak = 0; }
    if (now - this._peakAt > 6) this._peak = this.excite;
    this._acc += dt;
    if (this._acc < 0.066) return;       // ~15 Hz parameter updates
    const step = this._acc; this._acc = 0;
    const off = paused || this._muted;
    const e = Math.min(1, this.excite + this.roar);
    const hw = info && typeof info.homeAttacking === 'boolean' ? (info.homeAttacking ? 0.75 : 0.45) : this.homeWeight;
    this.bed.gain.gain.setTargetAtTime(off ? 0.02 : 0.16 + e * 0.42, now, 0.3);
    this.bed.filter.frequency.setTargetAtTime(550 + e * 1500, now, 0.4);
    this.mur.gain.gain.setTargetAtTime(off ? 0 : 0.05 + e * 0.22, now, 0.4);
    this.mur.filter.frequency.setTargetAtTime(650 + e * 650, now, 0.5);
    const endBase = off ? 0 : 0.05 + e * 0.2;
    this.endH.gain.gain.setTargetAtTime(endBase * (0.5 + hw) + this._swell[0] * 0.35, now, 0.25);
    this.endA.gain.gain.setTargetAtTime(endBase * (1.5 - hw) + this._swell[1] * 0.35, now, 0.25);
    this.endH.filter.frequency.setTargetAtTime(560 + (e + this._swell[0]) * 900, now, 0.4);
    this.endA.filter.frequency.setTargetAtTime(640 + (e + this._swell[1]) * 900, now, 0.4);
    // ducking: spoken commentary dips the crowd more than a big moment does
    if (now > this._momentUntil) this._duckMoment = 0;
    this.bedDuck.gain.setTargetAtTime(1 - Math.max(this._duckVoice, this._duckMoment), now, this._duckVoice || this._duckMoment ? 0.08 : 0.5);
    this.reactDuck.gain.setTargetAtTime(1 - this._duckVoice * 0.45, now, 0.1);
    // occasional quiet chant when play is calm
    this._chantIn -= step;
    if (this._chantIn <= 0) { this._chantIn = 30 + Math.random() * 30; if (!off && e < 0.5 && !this._duckVoice) this.chant(0.4); }
  }

  /** Commentary calls this while a line is spoken: duck(0.4) on start, duck(0) on end. */
  duck(depth = 0.4) { this._duckVoice = Math.max(0, Math.min(0.8, depth)); }
  /** Brief dip of the bed for a big moment (whistle, goal) so it cuts through. */
  _moment(depth, secs) {
    if (!this.ctx) return;
    this._duckMoment = Math.max(this._duckMoment, depth);
    this._momentUntil = Math.max(this._momentUntil, this.ctx.currentTime + secs);
  }

  // ------------------------------------------------------------------ voice helpers
  _throttle(key, secs) {
    const t = this.ctx.currentTime;
    if (t - (this._recent.get(key) ?? -9) < secs) return false;
    this._recent.set(key, t); return true;
  }
  _take(n = 1, priority = false) {
    if (this._voices + n > (priority ? VOICE_CAP + 6 : VOICE_CAP)) return false;
    this._voices += n; return true;
  }
  _free(src, n = 1) { let done = false; src.onended = () => { if (!done) { done = true; this._voices = Math.max(0, this._voices - n); } }; }

  _noise(dur, type, freq, q, gain, when = 0, sweepTo, out, buf, priority) {
    const ctx = this.ctx; if (!ctx || !this._take(1, priority)) return;
    const t = ctx.currentTime + when;
    const s = ctx.createBufferSource(); s.buffer = buf || this.white; if (buf) s.loop = true;
    const f = ctx.createBiquadFilter(); f.type = type; f.frequency.setValueAtTime(freq, t); f.Q.value = q;
    if (sweepTo) f.frequency.exponentialRampToValueAtTime(sweepTo, t + dur);
    const g = ctx.createGain();
    const atk = Math.min(0.02, dur / 4);
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(Math.max(0.0002, gain), t + atk);
    g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    s.connect(f).connect(g).connect(out || this.fxBus);
    this._free(s); s.start(t, buf ? Math.random() * 2 : 0); s.stop(t + dur + 0.05);
  }

  _tone(freq, dur, type, gain, when = 0, freqEnd, out, priority) {
    const ctx = this.ctx; if (!ctx || !this._take(1, priority)) return;
    const t = ctx.currentTime + when;
    const o = ctx.createOscillator(); o.type = type; o.frequency.setValueAtTime(freq, t);
    if (freqEnd) o.frequency.exponentialRampToValueAtTime(freqEnd, t + dur);
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(Math.max(0.0002, gain), t + 0.006);
    g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    o.connect(g).connect(out || this.fxBus);
    this._free(o); o.start(t); o.stop(t + dur + 0.05);
  }

  // smooth swelling crowd voice (never a hard edge): attack, hold, release in seconds
  _crowdSwell(side, freq, sweepTo, q, peak, atk, dur) {
    const ctx = this.ctx; if (!ctx || !this._take(1)) return;
    const t = ctx.currentTime;
    const s = ctx.createBufferSource(); s.buffer = this.brown; s.loop = true; s.playbackRate.value = 1.3 + Math.random() * 0.4;
    const f = ctx.createBiquadFilter(); f.type = 'bandpass'; f.Q.value = q;
    f.frequency.setValueAtTime(freq, t); f.frequency.exponentialRampToValueAtTime(sweepTo, t + dur);
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(Math.max(0.0002, peak), t + atk);
    g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    s.connect(f).connect(g).connect(this.react[side] || this.react.mid);
    this._free(s); s.start(t, Math.random() * 2); s.stop(t + dur + 0.05);
  }

  // ------------------------------------------------------------------ ball sounds
  /** speed in m/s; kind: 'pass' | 'shot' | 'header' | 'cross' (default: guessed from speed). */
  kick(speed = 10, kind) {
    if (!this.ctx || this._muted) return;
    const k = clamp01(speed / 30);
    kind = kind || (speed > 21 ? 'shot' : 'pass');
    if (!this._throttle('kick', 0.03)) return;
    const jitter = 1 + (Math.random() - 0.5) * 0.12;
    if (kind === 'header') {
      this._tone(95 * jitter, 0.08, 'sine', 0.22 + k * 0.2, 0, 55);
      this._noise(0.06, 'lowpass', 650 + k * 400, 0.6, 0.1 + k * 0.1);
    } else if (kind === 'shot') {
      this._tone((120 + k * 50) * jitter, 0.14, 'sine', 0.35 + k * 0.4, 0, 45);
      this._noise(0.06, 'lowpass', 2400 + k * 2200, 0.7, 0.2 + k * 0.28);
      this._noise(0.035, 'bandpass', 2200, 1.4, 0.12 + k * 0.2); // leather snap
    } else if (kind === 'cross') {
      this._tone(110 * jitter, 0.11, 'sine', 0.25 + k * 0.3, 0, 52);
      this._noise(0.1, 'bandpass', 1400, 0.8, 0.1 + k * 0.15, 0, 700);
    } else {
      this._tone((100 + k * 40) * jitter, 0.07 + k * 0.04, 'sine', 0.14 + k * 0.32, 0, 55);
      this._noise(0.045, 'lowpass', 1500 + k * 1600, 0.7, 0.07 + k * 0.2);
    }
  }
  header(speed = 8) { this.kick(speed, 'header'); }

  net(s = 8) {
    if (!this.ctx || this._muted) return;
    const k = clamp01(s / 25);
    this._noise(0.4 + k * 0.2, 'bandpass', 2600, 0.8, Math.min(0.35, 0.05 + s * 0.015), 0, 650);
    this._tone(70, 0.18, 'sine', 0.12 + k * 0.2, 0.01, 40);   // ball settling in the net
    this._noise(0.12, 'highpass', 3500, 0.6, 0.05 + k * 0.08, 0.02);
  }

  /** Ball off the post: bright ping with inharmonic partials. */
  post() {
    if (!this.ctx || this._muted) return;
    if (!this._throttle('post', 0.4)) return;
    this._tone(1180, 0.6, 'sine', 0.3); this._tone(1870, 0.4, 'sine', 0.14); this._tone(2910, 0.22, 'sine', 0.06);
    this._tone(640, 0.25, 'triangle', 0.15);
    this.miss(0.8, true);
  }
  /** Ball off the bar: lower, longer, ringing "tonk". */
  crossbar() {
    if (!this.ctx || this._muted) return;
    if (!this._throttle('post', 0.4)) return;
    this._tone(780, 0.8, 'sine', 0.3); this._tone(1230, 0.55, 'sine', 0.14); this._tone(180, 0.2, 'sine', 0.2, 0, 90);
    this._noise(0.05, 'bandpass', 2500, 1.2, 0.12);
    this.miss(0.85, true);
  }
  /** Keeper gathers the ball: dull glove slap, no ring. */
  keeperCatch(strength = 0.6) {
    if (!this.ctx || this._muted) return;
    const k = clamp01(strength);
    this._noise(0.07, 'bandpass', 1300, 1.1, 0.12 + k * 0.2);
    this._tone(130, 0.1, 'sine', 0.15 + k * 0.2, 0, 70);
    this._crowdSwell('mid', 500, 900, 1.6, 0.12 + k * 0.1, 0.1, 0.8);   // appreciative ooh
  }
  /** Keeper parries / punches: sharper slap with a short ring. */
  parry(strength = 0.7) {
    if (!this.ctx || this._muted) return;
    const k = clamp01(strength);
    this._noise(0.06, 'bandpass', 2000, 1.3, 0.16 + k * 0.2);
    this._tone(210, 0.08, 'sine', 0.18 + k * 0.2, 0, 90);
    this._tone(900, 0.18, 'triangle', 0.05);
    this.ooh(0.7);
  }

  // ------------------------------------------------------------------ referee
  _blow(when, dur, base = 2750, gain = 0.15) {
    const ctx = this.ctx; if (!ctx || !this._take(2, true)) return;
    const t = ctx.currentTime + when;
    const o = ctx.createOscillator(); o.type = 'triangle'; o.frequency.value = base;
    const v = ctx.createOscillator(); v.frequency.value = 34 + Math.random() * 8;   // the pea
    const vg = this._gain(o.frequency, 80); v.connect(vg);
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(gain, t + 0.03);
    g.gain.setValueAtTime(gain, t + Math.max(0.04, dur - 0.06));
    g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    const f = ctx.createBiquadFilter(); f.type = 'bandpass'; f.frequency.value = base + 50; f.Q.value = 3;
    o.connect(f).connect(g).connect(this.fxBus);
    this._free(o); this._free(v);
    o.start(t); v.start(t); o.stop(t + dur + 0.05); v.stop(t + dur + 0.05);
  }
  /** Legacy numbering kept: 0/1 single blow, 2 half-time (short + long), 3 full-time (short, short, long). */
  whistle(n = 1) {
    if (!this.ctx || this._muted) return;
    this._moment(0.3, n >= 2 ? 1.6 : 0.5);
    const pitch = 2650 + Math.random() * 250;
    if (n === 0 || n === 1) this._blow(0, n === 0 ? 0.45 : 0.3, pitch);
    else if (n === 2) { this._blow(0, 0.22, pitch); this._blow(0.32, 0.9, pitch); }
    else { this._blow(0, 0.22, pitch); this._blow(0.32, 0.22, pitch); this._blow(0.64, 1.2, pitch); }
  }
  /** 'foul' sharp and short, 'play' normal, 'advantage' two soft pips, 'halftime' long, 'fulltime' triple. */
  whistleKind(kind) {
    if (!this.ctx || this._muted) return;
    const pitch = 2650 + Math.random() * 250;
    this._moment(0.3, kind === 'fulltime' || kind === 'halftime' ? 1.8 : 0.5);
    if (kind === 'foul') this._blow(0, 0.2, pitch + 150, 0.2);
    else if (kind === 'advantage') { this._blow(0, 0.1, pitch, 0.1); this._blow(0.16, 0.1, pitch, 0.1); }
    else if (kind === 'halftime') this._blow(0, 1.0, pitch);
    else if (kind === 'fulltime') this.whistle(3);
    else this._blow(0, 0.35, pitch);
  }

  // ------------------------------------------------------------------ crowd reactions
  _side(team) { return team === 1 || team === 'away' || team === 'a' ? 'away' : team === 0 || team === 'home' || team === 'h' ? 'home' : 'mid'; }
  _lift(side, k) { if (side !== 'away') this._swell[0] = Math.max(this._swell[0], k); if (side !== 'home') this._swell[1] = Math.max(this._swell[1], k); }

  /** "Ooooh": intake of breath rising then a fall. k 0..1 */
  ooh(k = 1) {
    if (!this.ctx || this._muted || !this._throttle('ooh', 0.6)) return;
    this._crowdSwell('mid', 380, 720, 2.2, 0.28 * k + 0.08, 0.25, 0.9);
    this._crowdSwell('mid', 700, 340, 2.0, 0.3 * k + 0.08, 0.15, 1.5);
  }
  /** Near miss / attack that came to nothing: gasp then a long groan. */
  miss(k = 0.7, quiet) {
    if (!this.ctx || this._muted || !this._throttle('miss', 1.2)) return;
    k = clamp01(k);
    this._moment(0.15, 0.6);
    this._crowdSwell('mid', 420, 900, 1.8, 0.12 + k * 0.2, 0.12, 0.5);
    this._crowdSwell('mid', 650, 260, 1.4, 0.18 + k * 0.28, 0.12, 1.6 + k * 0.6);
    if (!quiet) this._tone(2000 + Math.random() * 600, 0.12, 'sine', 0.01, 0.2);
  }
  /** Chance building near the box: murmur lifts, rising "ooh". team 0/'home' or 1/'away'. */
  attack(k = 0.6, team) {
    if (!this.ctx || this._muted) return;
    this._lift(this._side(team), clamp01(k) * 0.5);
    this.excite = Math.max(this.excite, clamp01(k) * 0.6);
    if (this._throttle('attack', 2)) this._crowdSwell(this._side(team), 450, 1000, 1.6, 0.1 + k * 0.12, 0.6, 1.8);
  }
  /** Goal roar. team side lifts louder; opposing end groans a little. */
  goal(team) {
    if (!this.ctx || this._muted) return;
    this.roar = 1.2; this._lastScore = this.ctx.currentTime; this._peak = 0;
    const side = this._side(team);
    this._moment(0.25, 0.4);
    this._lift(side, 1);
    const mine = side === 'away' ? 'away' : 'home', them = mine === 'home' ? 'away' : 'home';
    this._crowdSwell(side === 'mid' ? 'mid' : mine, 450, 1400, 0.7, 0.85, 0.5, 4.6);
    this._crowdSwell(side === 'mid' ? 'mid' : mine, 1500, 900, 0.9, 0.4, 0.4, 4.0);
    if (side !== 'mid') this._crowdSwell(them, 600, 300, 1.2, 0.25, 0.3, 2.2);   // other end sighs
    this.applause(1, 1.2);
  }
  /** Rhythmic clapping texture (one looping source with a random flutter curve). */
  applause(k = 0.6, delay = 0, secs = 3.5) {
    const ctx = this.ctx; if (!ctx || this._muted || !this._take(1)) return;
    const t = ctx.currentTime + delay;
    const s = ctx.createBufferSource(); s.buffer = this.white; s.loop = true;
    const f = ctx.createBiquadFilter(); f.type = 'highpass'; f.frequency.value = 1800;
    const g = ctx.createGain();
    g.gain.setValueAtTime(0, t);
    try { g.gain.setValueCurveAtTime(Float32Array.from(this._flutter, (v, i) => v * 0.1 * k * Math.sin(Math.PI * i / (this._flutter.length - 1))), t, secs); } catch { /* overlapping automation: skip */ }
    s.connect(f).connect(g).connect(this.react.mid);
    this._free(s); s.start(t, Math.random()); s.stop(t + secs + 0.05);
  }
  /** Boos and wolf-whistles (crowd against the referee). */
  boo(k = 0.7, side = 'home') {
    if (!this.ctx || this._muted || !this._throttle('boo', 1.5)) return;
    this._crowdSwell(side, 260, 200, 2.0, 0.3 * k + 0.08, 0.3, 2.2);
    for (let i = 0; i < 3; i++) this._tone(2700 + Math.random() * 900, 0.35 + Math.random() * 0.3, 'sine', 0.025 * k, 0.1 + i * 0.22 + Math.random() * 0.15, undefined, this.react[side]);
    this._lift(side, 0.4 * k);
  }
  /** Foul. 'home' = against the home side: boos and whistles; 'away' = mild approval. */
  foul(against = 'home') {
    if (!this.ctx || this._muted) return;
    this.whistleKind('foul');
    if (against === 'home' || against === 0) this.boo(0.8, 'home');
    else { this.applause(0.3, 0.2, 1.6); this._lift('home', 0.25); }
  }
  /** Cheer-up for a penalty award etc. */
  cheer(k = 0.5) {
    if (!this.ctx || this._muted) return;
    this.roar = Math.max(this.roar, k);
    this._lift('mid', clamp01(k) * 0.6);
  }
  // clap-along chant ("olé, olé") ; k scales loudness (ambient uses 0.4)
  chant(k = 1) {
    if (!this.ctx || this._muted || !this._throttle('chant', 4)) return;
    const hi = (w) => this._noise(0.07, 'highpass', 1800, 0.8, 0.35 * k, w, undefined, this.react.mid);
    for (const w of [0, 0.3, 0.6, 0.75, 0.9]) hi(w);
    this._noise(0.32, 'bandpass', 520, 3, 0.4 * k, 1.2, 700, this.react.mid);
    this._noise(0.55, 'bandpass', 700, 3, 0.45 * k, 1.55, 480, this.react.mid);
    this._tone(392, 0.3, 'sawtooth', 0.025 * k, 1.2, undefined, this.react.mid);
    this._tone(523, 0.5, 'sawtooth', 0.025 * k, 1.55, 440, this.react.mid);
    this.roar = Math.max(this.roar, 0.25 * k);
  }

  /** Generic dispatcher using the same event shapes commentary.js receives. */
  event(evt = {}) {
    if (!this.ctx || this._muted) return false;
    const t = evt.type;
    const against = evt.team === undefined ? 'home' : this._side(evt.team);
    switch (t) {
      case 'goal': this.goal(evt.scorerTeam ?? evt.team); return true;
      case 'attack': case 'bigChance': this.attack(evt.k ?? 0.7, evt.team); return true;
      case 'miss': case 'nearMiss': case 'near-miss': this.miss(evt.k ?? 0.7); return true;
      case 'post': this.post(); return true;
      case 'crossbar': this.crossbar(); return true;
      case 'save': this.keeperCatch(evt.k ?? 0.7); return true;
      case 'parry': this.parry(evt.k ?? 0.7); return true;
      case 'foul': this.foul(against); return true;
      case 'card': this.whistleKind('foul'); if (evt.card === 'red') this.boo(0.9, against === 'away' ? 'away' : 'home'); return true;
      case 'halftime': this.whistleKind('halftime'); this.applause(0.5, 0.6, 3); return true;
      case 'fulltime': this.whistleKind('fulltime'); this.applause(0.8, 1.2, 4); return true;
      default: return false;
    }
  }

  dispose() {
    if (active === this) active = null;
    if (this.ok) for (const ev of ['pointerdown', 'keydown', 'touchstart']) window.removeEventListener(ev, this._gesture);
    if (this.ctx) {
      for (const n of [this.bed, this.endH, this.endA, this.mur]) try { n.src.stop(); } catch { /* already stopped */ }
      try { this.lfo.stop(); } catch { /* already stopped */ }
      try { this.ctx.close(); } catch { /* ignore */ }
      this.ctx = null;
    }
  }
}
export { MatchAudio as StadiumAudio };
