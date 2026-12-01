// Standalone: wire unlock() to a user gesture, onEvent() to match events,
// setMuted()/setVolume() to settings, and dispose() to match teardown.
import { activeStadium } from './stadium.js';

// Spoken lines. Each kind has a pool; a line is never repeated back to back (see pick()).
// Goal contexts (opener, equaliser, lateWinner, ...) are chosen from the score/minute when the event has them.
const phrases = {
  goal: ['A fine finish.', 'The ball is in the net.', 'That is a goal.', 'Clinical.', 'He makes no mistake.', 'Into the corner, and the crowd is up.', 'What a strike.', 'Beautifully taken.'],
  opener: ['The opening goal, and what a time to score.', 'First blood in this one.', 'They break the deadlock.'],
  equaliser: ['And it is level again!', 'They have pulled it back, all square.', 'The equaliser, and the tie is alive.', 'Back on terms.'],
  lateEqualiser: ['A late equaliser, and the place goes mad!', 'Right at the death, they are level!', 'They have snatched a point at the very end.'],
  lateWinner: ['A late winner! Unbelievable scenes!', 'Surely that is the match winner, so late on.', 'They have won it in the closing minutes!'],
  extendLead: ['That puts the game out of reach.', 'A second goal to settle it, nearly.', 'The lead grows, and the pressure eases.'],
  ownGoal: ['Oh no, an own goal.', 'Disaster, he turns it into his own net.', 'Cruel luck, that deflects in off his own man.'],
  save: ['A strong save.', 'The keeper keeps it out.', 'Brilliant stop.', 'He gets down well to smother it.', 'A superb reflex save.', 'Safe hands.'],
  bigChance: ['A huge chance here.', 'This is a big opening.', 'Surely he has to score.', 'The goal is gaping.'],
  attack: ['They are coming forward.', 'Pressure building around the box.', 'Dangerous here.', 'The home end is on its feet.'],
  nearMiss: ['Just wide.', 'That was close.', 'So near, and yet so far.', 'Over the bar.', 'He should have done better.'],
  post: ['Off the post!', 'The woodwork saves them.', 'Rattles the frame of the goal.'],
  foul: ['A foul, and the referee has seen it.', 'That is a clear foul.', 'The whistle goes for the challenge.'],
  yellow: ['A yellow card.', 'The referee reaches for his pocket, yellow.', 'Into the book he goes.'],
  red: ['A red card.', 'He is off, a straight red.', 'The referee shows red, and that changes everything.'],
  lateRed: ['A red card this late, that is huge.', 'Sent off with the game in the balance.'],
  halftime: ['The whistle goes for half time.', 'That is the break.', 'The players head for the tunnel.'],
  fulltime: ['The final whistle.', 'It is all over.', 'And that is full time.'],
  goalless: ['Nothing to separate them, goalless at full time.', 'No goals, and that is full time.'],
};
const hasName = new Set(['goal', 'opener', 'equaliser', 'lateEqualiser', 'lateWinner', 'extendLead', 'yellow', 'red', 'lateRed']);
const sideOf = t => (t === 1 || t === 'away' || t === 'a') ? 1 : (t === 0 || t === 'home' || t === 'h') ? 0 : -1;
const minuteOf = evt => Number.isFinite(+evt.minute) ? +evt.minute : null;
const volumeOf = value => Number.isFinite(value) ? Math.max(0, Math.min(1, value)) : 0;
export function surnameOf(evt = {}) {
  const name = String(evt.surname || evt.playerName || '').trim().replace(/[^\p{L}\p{M}' -]/gu, '').slice(0, 80);
  return name.split(/\s+/).pop() || '';
}

export function createCommentary({ volume = 0.7 } = {}) {
  const synth = globalThis.speechSynthesis;
  const Utterance = globalThis.SpeechSynthesisUtterance;
  const supported = !!synth && typeof Utterance === 'function';
  let level = volumeOf(volume), muted = false, disposed = false, speaking = null;
  let lastSpoken = -Infinity, context, master, noise, crowd, chant;
  const enabled = () => supported && !muted && level > 0 && !disposed;

  function audio() {
    if (!enabled() || context) return;
    const Audio = globalThis.AudioContext || globalThis.webkitAudioContext;
    if (!Audio) return;
    try {
      context = new Audio(); master = context.createGain(); master.gain.value = level * 0.22; master.connect(context.destination);
      crowd = context.createGain(); crowd.gain.value = 0; crowd.connect(master);
      const buffer = context.createBuffer(1, context.sampleRate * 2, context.sampleRate);
      const samples = buffer.getChannelData(0); let smooth = 0;
      for (let i = 0; i < samples.length; i++) { smooth = (smooth + (Math.random() * 2 - 1) * 0.08) / 1.08; samples[i] = smooth; }
      noise = context.createBufferSource(); noise.buffer = buffer; noise.loop = true; noise.connect(crowd); noise.start();
      chant = context.createGain(); chant.gain.value = 0; chant.connect(master);
      const oscillator = context.createOscillator(); oscillator.type = 'triangle'; oscillator.frequency.value = 146.8;
      oscillator.connect(chant); oscillator.start(); chant.oscillator = oscillator;
    } catch { context?.close()?.catch?.(() => {}); context = null; }
  }

  async function unlock() {
    audio();
    try { if (context?.state === 'suspended') await context.resume(); } catch { /* autoplay denied */ }
  }

  function swell(strength) {
    audio(); if (!context || !crowd) return;
    const now = context.currentTime;
    crowd.gain.cancelScheduledValues(now); crowd.gain.setValueAtTime(crowd.gain.value, now);
    crowd.gain.linearRampToValueAtTime(strength, now + 0.35);
    crowd.gain.linearRampToValueAtTime(0, now + 3.5);
    chant.gain.cancelScheduledValues(now); chant.gain.setValueAtTime(0, now);
    for (let i = 0; i < 4; i++) {
      chant.gain.linearRampToValueAtTime(strength * 0.025, now + i * 0.6 + 0.15);
      chant.gain.linearRampToValueAtTime(0, now + i * 0.6 + 0.4);
    }
  }

  function stop() {
    if (speaking) { speaking = null; synth?.cancel(); }
    clearTimeout(releaseTimer); activeStadium()?.duck?.(0);
    if (context && master) { master.gain.cancelScheduledValues(context.currentTime); master.gain.setValueAtTime(0, context.currentTime); }
    for (const node of [crowd, chant]) if (node && context) {
      node.gain.cancelScheduledValues(context.currentTime); node.gain.setValueAtTime(0, context.currentTime);
    }
  }

  // ---- context + variety --------------------------------------------------------------
  const score = [0, 0], recent = new Map(); let lastLine = '', lastChance = -Infinity, releaseTimer = 0;
  function pick(kind) {
    const pool = phrases[kind]; const seen = recent.get(kind) || [];
    const fresh = pool.map((_, i) => i).filter(i => !seen.includes(i) && pool[i] !== lastLine);
    const choices = fresh.length ? fresh : pool.map((_, i) => i).filter(i => pool[i] !== lastLine);
    const idx = choices[Math.floor(Math.random() * choices.length)] ?? 0;
    recent.set(kind, [...seen, idx].slice(-Math.max(1, Math.min(3, pool.length - 1))));
    return pool[idx];
  }
  // Which goal pool fits: uses evt.score (after the goal) / evt.team / evt.minute when sent,
  // otherwise a running tally of goals that carry a team.
  function goalKind(evt) {
    if (evt.ownGoal || evt.og) return 'ownGoal';
    const side = sideOf(evt.team), minute = minuteOf(evt), late = minute !== null && minute >= 80;
    let h = score[0], a = score[1];
    if (Array.isArray(evt.score) && evt.score.length === 2) { h = +evt.score[0] || 0; a = +evt.score[1] || 0; }
    else if (side >= 0) { score[side]++; h = score[0]; a = score[1]; }
    else return 'goal';
    score[0] = h; score[1] = a;
    if (side < 0) return h + a === 1 ? 'opener' : 'goal';
    const mine = side === 0 ? h : a, theirs = side === 0 ? a : h;
    if (mine === theirs) return late ? 'lateEqualiser' : 'equaliser';
    if (mine - theirs === 1 && mine + theirs > 1 && late) return 'lateWinner';
    if (mine + theirs === 1) return 'opener';
    return mine - theirs >= 2 ? 'extendLead' : 'goal';
  }
  const kindOf = evt => evt.type === 'card' ? evt.card : ({ bigSave: 'save', bigsave: 'save', 'near-miss': 'nearMiss', nearmiss: 'nearMiss', bigchance: 'bigChance', rocket: 'attack' }[evt.type] || evt.type);

  // crowd + ducking go through the stadium soundscape when one is running (audio/stadium.js); the
  // old standalone swell below is only the fallback for the legacy ui/audio.js
  function releaseDuck(stadium) { clearTimeout(releaseTimer); stadium?.duck?.(0); }
  function duckFor(text) {
    const stadium = activeStadium(); if (!stadium) return null;
    clearTimeout(releaseTimer); stadium.duck(0.42);
    releaseTimer = setTimeout(() => stadium.duck(0), 900 + text.length * 75); releaseTimer.unref?.();
    return stadium;
  }

  function onEvent(evt = {}) {
    if (!enabled()) return false;
    let kind = kindOf(evt);
    const stadium = activeStadium();
    if (stadium && ['attack', 'bigChance', 'card', 'foul', 'miss', 'save'].includes(kind === 'yellow' || kind === 'red' ? 'card' : kind)) {
      try { stadium.event(kind === 'yellow' || kind === 'red' ? { ...evt, type: 'card', card: kind } : { ...evt, type: kind }); } catch { /* best-effort */ }
    }
    if (kind === 'attack') { if (!stadium) swell(0.6); return true; }
    if (kind === 'goal') kind = goalKind(evt);
    else if (kind === 'red' && (minuteOf(evt) ?? 0) >= 75) kind = 'lateRed';
    else if (kind === 'fulltime' && Array.isArray(evt.score) && !((+evt.score[0] || 0) + (+evt.score[1] || 0))) kind = 'goalless';
    const lines = phrases[kind]; if (!lines) return false;
    const priority = ['goal', 'opener', 'equaliser', 'lateEqualiser', 'lateWinner', 'extendLead', 'ownGoal', 'fulltime', 'goalless'].includes(kind);
    if (kind === 'bigChance') { if (Date.now() - lastChance < 20000) return false; lastChance = Date.now(); }
    if (!priority && (speaking || Date.now() - lastSpoken < 2800 || synth.speaking)) return false;
    if (priority && speaking) { synth.cancel(); speaking = null; }
    else if (synth.speaking) return false;
    const surname = surnameOf(evt);
    const line = pick(kind);
    const text = surname && hasName.has(kind) ? `${surname}. ${line}` : line;
    const u = new Utterance(text);
    u.volume = level; u.rate = 1.02 + Math.random() * 0.06; u.pitch = 0.97 + Math.random() * 0.08;
    u.onend = u.onerror = () => { if (speaking === u) speaking = null; releaseDuck(activeStadium()); };
    try {
      synth.speak(u); speaking = u; lastSpoken = Date.now(); lastLine = line;
      const live = duckFor(text);
      if (!live && (kind === 'save' || priority)) swell(priority ? 1 : 0.5);
      return true;
    } catch { speaking = null; return false; }
  }

  return {
    supported, onEvent, unlock,
    setMuted(value) { muted = !!value; if (muted) stop(); else if (master) master.gain.value = level * 0.22; },
    setVolume(value) { level = volumeOf(value); if (!level) stop(); else if (master && !muted) master.gain.value = level * 0.22; if (speaking) speaking.volume = level; },
    dispose() { if (disposed) return; clearTimeout(releaseTimer); stop(); disposed = true; noise?.stop(); chant?.oscillator?.stop(); context?.close()?.catch?.(() => {}); },
  };
}
