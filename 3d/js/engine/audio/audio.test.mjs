// Run: node 3d/js/engine/audio/audio.test.mjs  (mock WebAudio, no browser needed)
import assert from 'node:assert/strict';
let n = 0; const check = (name, fn) => { fn(); n++; };
const param = () => ({ value: 0, setValueAtTime() {}, linearRampToValueAtTime() {}, exponentialRampToValueAtTime() {}, setTargetAtTime() {}, setValueCurveAtTime() {}, cancelScheduledValues() {} });
const node = () => { const o = { connect(x) { return x?.connect ? x : x; }, disconnect() {}, start() {}, stop() { }, buffer: null };
  return new Proxy(o, { get: (t, k) => k in t ? t[k] : (t[k] = param()), set: (t, k, v) => { t[k] = v; return true; } }); };
let created = 0;
globalThis.window = { AudioContext: class { constructor() { this.currentTime = 0; this.sampleRate = 8000; this.state = 'running'; this.destination = node(); }
  createGain() { created++; return node(); } createOscillator() { created++; return node(); } createBiquadFilter() { return node(); }
  createBufferSource() { created++; const s = node(); s.start = function () { setTimeout(() => typeof this.onended === 'function' && this.onended(), 0); }; return s; }
  createDynamicsCompressor() { return node(); } createStereoPanner() { return node(); }
  createBuffer(c, l) { return { getChannelData: () => new Float32Array(l) }; } close() { return Promise.resolve(); } resume() {} },
  addEventListener() {}, removeEventListener() {} };
const { MatchAudio, activeStadium } = await import('./stadium.js');
const { createCommentary } = await import('./commentary.js');

check('stadium: every method runs on a mock context without throwing, muted is silent', () => {
  const a = new MatchAudio(); a.unlock(); assert.equal(activeStadium(), a);
  for (let i = 0; i < 40; i++) a.update(0.016, i < 20 ? 0.9 : 0.1, false);
  a.kick(5); a.kick(28); a.kick(10, 'header'); a.kick(15, 'cross'); a.net(12); a.post(); a.crossbar(); a.keeperCatch(); a.parry();
  a.whistle(0); a.whistle(2); a.whistle(3); for (const k of ['foul', 'play', 'advantage', 'halftime', 'fulltime']) a.whistleKind(k);
  a.goal('away'); a.foul('home'); a.foul('away'); a.cheer(0.5); a.chant(); a.ooh(); a.miss(); a.attack(0.8, 'home'); a.applause(); a.duck(0.4); a.duck(0);
  for (const type of ['goal', 'attack', 'bigChance', 'miss', 'post', 'save', 'parry', 'foul', 'card', 'halftime', 'fulltime']) assert.equal(a.event({ type, team: 0 }), true);
  a.muted = true; const before = created; a.kick(20); a.goal(); a.whistle(1); assert.equal(created, before);
  a.setVolume(2); assert.equal(a.vol, 1); a.dispose(); assert.equal(activeStadium(), null);
});
check('stadium: concurrent one-shot voices are capped', async () => {
  const a = new MatchAudio(); a.unlock(); const before = created;
  for (let i = 0; i < 200; i++) a._noise(1, 'lowpass', 500, 1, 0.1);
  assert.ok(a._voices <= 14 && created - before <= 30, `voices ${a._voices}`); a.dispose();
});
check('commentary: no immediate repeats, context-aware goal lines, ducking', () => {
  let last; const spoken = []; globalThis.speechSynthesis = { speaking: false, speak(u) { spoken.push(u.text); last = u; }, cancel() {} };
  globalThis.SpeechSynthesisUtterance = class { constructor(t) { this.text = t; } };
  const a = new MatchAudio(); a.unlock(); let ducks = [];
  const d = a.duck.bind(a); a.duck = (v) => { ducks.push(v); d(v); };
  const realNow = Date.now; let clock = 1e9; Date.now = () => (clock += 5000);
  try {
    const c = createCommentary({ volume: 1 });
    for (let i = 0; i < 40; i++) { c.onEvent({ type: 'near-miss' }); last?.onend(); }
    const lines = spoken.splice(0);
    assert.ok(lines.length > 10); for (let i = 1; i < lines.length; i++) assert.notEqual(lines[i], lines[i - 1]);
    assert.ok(ducks.includes(0.42));
    c.onEvent({ type: 'goal', team: 'home', minute: 20, playerName: 'A B' }); last.onend();          // 1-0 opener
    c.onEvent({ type: 'goal', team: 'away', minute: 85, playerName: 'C D' }); last.onend();          // 1-1 late equaliser
    c.onEvent({ type: 'goal', team: 'away', minute: 90, playerName: 'C D' }); last.onend();          // 1-2 late winner
    c.onEvent({ type: 'goal', og: true, playerName: 'E F' }); last.onend();
    const [g1, g2, g3, g4] = spoken.splice(0);
    const poolHas = (t, re) => assert.match(t, re);
    poolHas(g1, /^B\. (The opening|First blood|They break)/); poolHas(g2, /^D\. (A late equaliser|Right at the death|They have snatched)/);
    poolHas(g3, /^D\. (A late winner|Surely that is the match|They have won it)/); assert.doesNotMatch(g4, /^F\./);
    c.dispose();
  } finally { Date.now = realNow; delete globalThis.speechSynthesis; delete globalThis.SpeechSynthesisUtterance; a.dispose(); }
});
await new Promise(r => setTimeout(r, 20));
console.log(`${n} audio tests passed`);
