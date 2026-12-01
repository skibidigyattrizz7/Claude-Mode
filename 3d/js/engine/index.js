// Pitchside 3D — match engine entry point.
// export function createMatch(container, opts) -> MatchHandle   (see docs/3D_CONTRACT.md)
import { loadKeybinds, DEFAULT_KEYBINDS } from '../shared/keybinds.js';
import { MatchSim, mergeGameplay } from './core/sim.js';
import { viewFromSim, encodeSnapshot, lerpView } from './core/snapshot.js';
import { DT, PHASE, SP, PITCH, halfBase, GOAL } from './core/constants.js';
import { predictBall } from './core/physics.js';
import { InputManager, emptyInput, EXTRA_BINDS } from './ui/input.js';
import { Hud } from './ui/hud.js';
import { AdminUi } from './ui/admin.js';
import { ADMIN_EFFECTS } from './core/admin.js';
import { GoalCard, goalCardInfo } from './ui/goalcard.js';
import { MatchAudio } from './audio/stadium.js'; // new stadium sound engine (crowd ends, ducking, kick/keeper/whistle variants)
import { Commentary } from './ui/commentary.js';
import { createCommentary } from './audio/commentary.js';
import { resolveMatchKits } from './core/kits.js';
import { webglStatus, isModuleLoadError, lowGraphics, setLowGraphics, showLoadError, WEBGL_HELP } from './ui/loading.js';

const SIDES = ['home', 'away'];
const SP_TOAST = { [SP.THROW]: 'THROW-IN', [SP.CORNER]: 'CORNER', [SP.GOALKICK]: 'GOAL KICK', [SP.FREEKICK]: 'FREE KICK' };
const BOOL_KEYS = ['sprint', 'pass', 'through', 'lob', 'shoot', 'switchP', 'tackle', 'skill', 'finesse', 'jockey', 'keeper', 'power'];
const NUM_KEYS = ['mx', 'my', 'aimX', 'aimY', 'cx', 'cy', 'kx', 'ky'];
const SKIP_ACTIONS = ['pass', 'shoot', 'lob', 'through', 'finesse', 'skill', 'switchP', 'tackle'];
const TAC_KINDS = ['quick', 'ment', 'set', 'formation', 'swap', 'sub', 'takers'];

function sanitizeInput(i) {
  const o = emptyInput();
  if (!i || typeof i !== 'object') return o;
  const num = (v) => (Number.isFinite(+v) ? Math.max(-1, Math.min(1, +v)) : 0);
  for (const k of NUM_KEYS) o[k] = num(i[k]);
  o.shootPower = Math.max(0, num(i.shootPower));
  for (const k of BOOL_KEYS) o[k] = !!i[k];
  // optional tactics command from a remote side: {seq, cmd:{k, ...}}
  if (i.tac && typeof i.tac === 'object' && Number.isFinite(+i.tac.seq) && i.tac.cmd && TAC_KINDS.includes(i.tac.cmd.k)) {
    try { o.tac = { seq: +i.tac.seq, cmd: JSON.parse(JSON.stringify(i.tac.cmd)) }; } catch { /* ignore */ }
  }
  return o;
}

function mergeBinds(b) {
  return {
    p1: { ...DEFAULT_KEYBINDS.p1, ...EXTRA_BINDS.p1, ...((b && b.p1) || {}) },
    p2: { ...DEFAULT_KEYBINDS.p2, ...EXTRA_BINDS.p2, ...((b && b.p2) || {}) },
  };
}

export function createMatch(container, opts = {}) {
  const home = opts.home, away = opts.away;
  if (!container || !home || !away) throw new Error('createMatch(container, {home, away, ...}) requires a container and two teams');
  const controllers = { home: 'p1', away: 'ai', ...(opts.controllers || {}) };
  const netRole = opts.netRole || 'local';
  const binds = mergeBinds(opts.keybinds || loadKeybinds());
  const onEvent = typeof opts.onEvent === 'function' ? opts.onEvent : () => {};
  const onEnd = typeof opts.onEnd === 'function' ? opts.onEnd : () => {};
  const stadium = opts.stadium === 'night' ? 'night' : 'day';
  // opts.weather: 'clear' (default) | 'rain' | 'snow' | 'random' (60% clear, 25% rain, 15% snow)
  let weather = ['rain', 'snow'].includes(opts.weather) ? opts.weather : 'clear';
  if (opts.weather === 'random') {
    const r = Number.isFinite(+opts.seed) ? ((Math.imul(+opts.seed | 0, 2654435761) >>> 0) % 1000) / 1000 : Math.random();
    weather = r < 0.6 ? 'clear' : r < 0.85 ? 'rain' : 'snow';
  }
  const touch = typeof window !== 'undefined' && 'ontouchstart' in window;
  // ?safe=1 (e.g. a locked-down school Chromebook/proxy): force the lightest settings regardless
  // of what the caller asked for, so the match has the best chance of starting at all.
  let safeMode = false;
  try { safeMode = typeof location !== 'undefined' && new URLSearchParams(location.search).get('safe') === '1'; } catch { /* no location (tests) */ }
  // a device that needed the "low graphics" retry once starts there next time (persisted)
  let quality = safeMode ? 'low' : (opts.quality || (touch ? 'med' : 'high'));
  if (lowGraphics() && quality !== 'potato') quality = 'potato';
  const local = SIDES.map((s) => (controllers[s] === 'p1' || controllers[s] === 'p2' ? controllers[s] : null));
  const localCount = local.filter(Boolean).length;
  const timeScale = Math.max(1, Math.min(20, +opts.timeScale || 1)); // dev/testing only
  const gpIn = opts.gameplay || {};
  const gp = [mergeGameplay(gpIn.home), mergeGameplay(gpIn.away)];
  // settings that are purely local UI follow the first local human side
  const uiSide = local[0] ? 0 : local[1] ? 1 : 0;
  const uiGp = gp[uiSide];

  // ---------------------------------------------------------------- DOM
  let restorePos = null;
  if (getComputedStyle(container).position === 'static') { restorePos = container.style.position; container.style.position = 'relative'; }
  const root = document.createElement('div');
  root.className = 'ps3d-root';
  root.tabIndex = 0;
  const stage = document.createElement('div');
  stage.style.cssText = 'position:absolute;inset:0;z-index:1;will-change:transform;';
  root.appendChild(stage);
  container.appendChild(root);

  // ---------------------------------------------------------------- state
  let destroyed = false, paused = false, menuOpen = false, ended = false, endCalled = false;
  let camMode = opts.camera === 'pro' && localCount === 1 ? 'pro' : 'broadcast';
  let spCam = false;
  let R = null;
  let raf = 0, last = performance.now(), acc = 0;
  const capHits = []; let lastResDrop = -1e9;
  const remoteInputs = [null, null];
  const remoteTacSeq = [-1, -1];
  const snaps = [];
  let timeOffset = null;
  let lastFx = 0;
  let replay = null;
  const replayDone = new Set();
  const frames = [];
  let recAcc = 0;
  let ftSeenAt = 0;
  let lastView = null;
  let rosterVer = -1, roster = null;
  let shake = 0;
  let tacSeq = 0;
  const tacOut = { p1: null, p2: null };
  const aimCache = [null, null];

  const sim = netRole === 'guest' ? null : new MatchSim({
    home, away, halfMinutes: opts.halfMinutes || 3, difficulty: opts.difficulty || 'pro',
    controllers: { home: controllers.home, away: controllers.away }, seed: opts.seed,
    gameplay: { home: gp[0], away: gp[1] }, knockout: !!opts.knockout, weather, maxSubs: opts.maxSubs,
  });

  const audio = new MatchAudio();
  const volume = Number.isFinite(+opts.volume) ? Math.max(0, Math.min(1, +opts.volume)) : 1;
  audio.setVolume(volume);
  // 'voice' commentary: spoken lines + crowd swells (audio/commentary.js), the HUD ticker keeps the
  // text lines; 'text' = ticker only; 'off' = nothing. Follows the match volume setting.
  const voiceMode = uiGp.commentary === 'voice';
  const commentary = new Commentary(voiceMode ? 'text' : uiGp.commentary, home, away);
  let voice = null;
  try { voice = voiceMode ? createCommentary({ volume }) : null; } catch (e) { console.warn('[pitchside-engine] commentary unavailable', e && e.message); }
  if (voice && !volume) voice.setMuted(true);
  const say = (evt) => { if (voice) { try { voice.onEvent(evt); } catch { /* speech is best-effort */ } } };
  const unlockVoice = () => { if (voice) voice.unlock(); };
  for (const ev of ['pointerdown', 'keydown', 'touchstart']) window.addEventListener(ev, unlockVoice, { passive: true });
  // Resolve the kits actually worn on the pitch once (perceptual clash check: away falls back
  // away -> third -> generated; GK kits nudged off both outfield kits), and hand the same
  // home/away down to the HUD and every renderer attempt so the scoreboard colours always
  // match what's rendered — never the raw, possibly-clashing team data.
  const resolvedKits = resolveMatchKits(home, away);
  const rHome = { ...home, kit: resolvedKits.home, gkKit: resolvedKits.homeGk };
  const rAway = { ...away, kit: resolvedKits.away, gkKit: resolvedKits.awayGk };
  const hud = new Hud(root, {
    home: rHome, away: rAway, binds, slots: local, touch,
    onResume: () => resume(),
    onCamera: () => toggleCamera(),
    onQuit: () => quit(),
    onReplay: () => instantReplay(),
    onTactic: (side, cmd) => localTactic(side, cmd),
    teamInfo: (side) => teamInfo(side),
    gameplay: gp,
    renderCard: typeof opts.renderCard === 'function' ? opts.renderCard : null, // UT cards in Team management
  });
  hud.camMode = camMode;
  const goalCard = new GoalCard(hud.el || root, { home: rHome, away: rAway, touch });
  // Admin fun effects (core/admin.js): active-effect chips on every client; the hidden Admin menu (key ` or \,
  // crown on touch) only when opts.adminLevel is 'owner' | 'mod'. Effects run on the authoritative sim (offline or
  // online host); a guest admin forwards commands through opts.onAdminCommand when the host side supports it.
  const adminLevel = opts.adminLevel === 'owner' || opts.adminLevel === 'mod' ? opts.adminLevel : null;
  const adminBy = local[0] ? 0 : local[1] ? 1 : 0;
  function applyAdmin(id, params = {}) {
    const p = { ...params, by: params.by || SIDES[adminBy], level: params.level || adminLevel || 'mod' };
    if (sim) return sim.admin.apply(id, p);
    if (typeof opts.onAdminCommand === 'function') { try { opts.onAdminCommand(id, p); return { ok: true, sent: true }; } catch { return { ok: false, error: 'failed' }; } }
    return { ok: false, error: 'only the host can use admin effects' };
  }
  const adminUi = new AdminUi(root, {
    hud, home: rHome, away: rAway, level: adminLevel, touch, bySide: adminBy,
    mode: sim ? 'local' : typeof opts.onAdminCommand === 'function' ? 'relay' : 'blocked',
    apply: (id, params) => applyAdmin(id, params),
    playerName: (idx) => { try { return playerData(idx).name; } catch { return ''; } },
    // offline, the match pauses while the menu is open; online it keeps running
    onOpen: (open) => { if (netRole === 'local' && !menuOpen) { paused = open; if (!open) last = performance.now(); } },
  });
  // pause menu entry for the same menu (only when this player has an admin level)
  hud.onAdmin = adminUi.el ? () => { resume(); adminUi.toggle(true); } : null;
  const input = new InputManager(root, binds, {
    touch,
    onCommand: (cmd, arg, slot) => {
      if (destroyed) return;
      audio.unlock();
      unlockVoice();
      if (cmd === 'pause') { if (menuOpen) resume(); else openMenu(); }
      else if (cmd === 'camera') toggleCamera();
      else if (cmd === 'tac') {
        const side = local.indexOf(slot || 'p1');
        if (side >= 0) localTactic(side, arg);
      } else if (cmd === 'any') {
        const isAction = arg === 'pad' || arg === 'touch' || ['p1', 'p2'].some((s) => SKIP_ACTIONS.some((a) => binds[s][a] === arg));
        if (!isAction || menuOpen) return;
        if (replay && !replay.instant) endReplay(true);
        else if (sim && !replay) sim.skipCutscene();
      }
    },
  });

  // renderer (owned by the render module; loaded asynchronously). Some devices (locked-down school
  // Chromebooks/proxies especially) can fail to create a WebGL context at all, fail only at the
  // requested quality, or lose the context mid-match — none of that should leave a blank page, so
  // each rung below is tried in turn and any failure (import, construction, or a lost context)
  // drops to the next one instead of just logging to a console nobody on a school machine will see.
  let rendererAttempts = [];
  const setRungs = (qual) => {
    rendererAttempts = [{ path: './render/index.js', quality: qual }];
    if (qual === 'high' || qual === 'med') rendererAttempts.push({ path: './render/index.js', quality: 'low' });
    if (qual !== 'potato') rendererAttempts.push({ path: './render/index.js', quality: 'potato' });
    rendererAttempts.push({ path: './fallback/index.js', quality: 'low' });
  };
  setRungs(quality);
  let rendererRung = -1;
  let gfxReady = false; // the local sim holds at kick-off until the pitch is actually on screen
  let fatalEl = null;
  let startGen = 0;

  function retryRenderer(low) {
    if (destroyed) return;
    if (fatalEl) { fatalEl.remove(); fatalEl = null; }
    if (low) { setLowGraphics(true); setRungs('potato'); }
    hud.setLoading(0, low ? 'LOW GRAPHICS…' : 'LOADING STADIUM…');
    startRenderer(0);
  }
  function showFatalError(kind, detail) {
    if (destroyed) return;
    hud.setLoaded();
    if (fatalEl) fatalEl.remove();
    const blocked = kind === 'blocked';
    const title = blocked ? "Couldn't download the 3D files" : kind === 'nowebgl' ? '3D graphics are blocked on this device' : "The 3D pitch couldn't start";
    const text = blocked
      ? 'A school web filter, proxy or ad-blocker may be blocking the game\'s script files. Reload the page; if it keeps happening, ask your network admin to allow this site, or try another network.'
      : WEBGL_HELP;
    fatalEl = showLoadError(root, {
      title, text, detail,
      actions: [
        { label: 'Retry with low graphics', primary: true, onClick: () => retryRenderer(true) },
        { label: 'Try again', onClick: () => retryRenderer(false) },
        { label: 'Quit match', onClick: () => quit() },
      ],
    });
  }

  async function attemptRenderer(fromRung, gen) {
    let lastErr = null, blocked = false;
    for (let i = fromRung; i < rendererAttempts.length; i++) {
      const a = rendererAttempts[i];
      hud.setLoading(0.05, i > fromRung ? 'RETRYING WITH LOWER GRAPHICS…' : 'LOADING 3D ENGINE…');
      try {
        const m = await import(a.path);
        if (gen !== startGen) return { r: null, stale: true };
        hud.setLoading(0.1, 'BUILDING STADIUM…');
        await new Promise((res) => setTimeout(res, 0)); // let the progress text paint
        const r = m.createRenderer(stage, { home: rHome, away: rAway, stadium, quality: a.quality, weather, safe: safeMode });
        rendererRung = i;
        return { r };
      } catch (err) {
        lastErr = err;
        if (isModuleLoadError(err)) blocked = true;
        console.warn(`[pitchside-engine] renderer attempt ${i} (${a.path}, quality=${a.quality}) failed:`, err && err.message);
      }
    }
    return { r: null, err: lastErr, blocked };
  }

  async function startRenderer(fromRung = 0) {
    const gen = ++startGen;
    gfxReady = false;
    // no WebGL at all (disabled / blocklisted GPU): say so straight away instead of trying rungs
    if (webglStatus() !== 'ok') {
      showFatalError('nowebgl', 'WebGL context could not be created');
      return;
    }
    const { r, err, blocked, stale } = await attemptRenderer(fromRung, gen);
    if (stale) return;
    if (destroyed || gen !== startGen) { if (r && r.destroy) { try { r.destroy(); } catch { /* ignore */ } } return; }
    if (!r) {
      showFatalError(blocked ? 'blocked' : 'nowebgl', err && err.message);
      return;
    }
    if (r.domElement && r.domElement.parentNode !== stage && !stage.contains(r.domElement)) stage.appendChild(r.domElement);
    r.setCamera(camMode);
    r.resize();
    // crowd, boards, shader compile and texture upload happen here, behind the progress bar,
    // instead of as a frozen first frame / hitches right after kick-off
    if (typeof r.warmup === 'function') {
      try {
        const labels = { stadium: 'BUILDING STADIUM…', crowd: 'FILLING THE STANDS…', shaders: 'PREPARING GRAPHICS…', textures: 'PREPARING GRAPHICS…', ready: 'KICK-OFF' };
        await Promise.race([
          r.warmup((f, stage2) => hud.setLoading(0.1 + f * 0.9, labels[stage2] || 'LOADING…')),
          new Promise((res) => setTimeout(res, 15000)),
        ]);
      } catch (e) { console.warn('[pitchside-engine] warm-up failed', e && e.message); }
    }
    if (destroyed || gen !== startGen) { try { r.destroy(); } catch { /* ignore */ } return; }
    R = r;
    hud.setLoaded();
    gfxReady = true;
    R.resize();
    // GPU driver resets / low-memory kills surface as a 'lost context' event, not a thrown error —
    // catch it and drop to the next rung (lower quality, then the plain fallback renderer).
    if (R.domElement && typeof R.domElement.addEventListener === 'function') {
      R.domElement.addEventListener('webglcontextlost', (e) => {
        e.preventDefault();
        console.warn('[pitchside-engine] WebGL context lost, downgrading renderer');
        if (destroyed) return;
        try { R.destroy(); } catch { /* ignore */ }
        R = null;
        stage.innerHTML = '';
        hud.setLoading(0, 'RETRYING WITH LOWER GRAPHICS…');
        startRenderer(rendererRung + 1);
      }, { once: true });
    }
  }
  startRenderer();

  const onResize = () => { if (R) R.resize(); };
  window.addEventListener('resize', onResize);
  let ro = null;
  if (typeof ResizeObserver !== 'undefined') { ro = new ResizeObserver(onResize); ro.observe(container); }

  // ---------------------------------------------------------------- helpers
  const safe = (fn, arg) => { try { fn(arg); } catch (e) { console.error('[pitchside-engine] callback error', e); } };

  function playerData(idx) {
    const v = lastView;
    const rv = v ? v.rv || 0 : 0;
    if (!roster || rv !== rosterVer) {
      roster = [...home.players.slice(0, 11), ...away.players.slice(0, 11)];
      for (const [team, i, bi] of (v && v.subs) || []) {
        const bench = (team === 0 ? home.bench : away.bench) || [];
        if (bench[bi]) roster[team * 11 + i] = bench[bi];
      }
      rosterVer = rv;
    }
    return roster[idx] || { name: '', number: '' };
  }

  function camYaw(view) {
    if (R && typeof R.getCameraYaw === 'function') { const y = R.getCameraYaw(); if (Number.isFinite(y)) return y; }
    if (camMode === 'pro' && view) {
      const s = local[0] ? 0 : 1;
      const d = s === 0 ? view.dir : -view.dir;
      return d > 0 ? 0 : Math.PI;
    }
    return -Math.PI / 2;
  }

  // screen-relative device input -> canonical InputState (relative to the standard broadcast view)
  function toCanonical(raw, yaw) {
    const o = { ...raw };
    const fx = Math.cos(yaw), fz = Math.sin(yaw);
    const rx = -fz, rz = fx;
    const conv = (a, b) => {
      const wx = a * rx + b * fx, wz = a * rz + b * fz;
      return [wx, -wz];
    };
    [o.mx, o.my] = conv(raw.mx, raw.my);
    [o.aimX, o.aimY] = conv(raw.aimX, raw.aimY);
    [o.cx, o.cy] = conv(raw.cx || 0, raw.cy || 0);
    return o;
  }

  function sideInput(i, canon) {
    const c = controllers[SIDES[i]];
    if (c === 'p1' || c === 'p2') return canon[c];
    if (c === 'remote') return remoteInputs[i];
    return null;
  }

  function guestView(nowMs) {
    if (!snaps.length) return null;
    const nowS = nowMs / 1000;
    const latest = snaps[snaps.length - 1];
    const off = latest.snap.t - latest.at / 1000;
    timeOffset = timeOffset == null ? off : timeOffset + (off - timeOffset) * 0.05;
    if (Math.abs(off - timeOffset) > 1) timeOffset = off;
    const rt = nowS + timeOffset - 0.1;
    if (rt >= latest.snap.t) return latest.snap;
    for (let i = snaps.length - 2; i >= 0; i--) {
      const a = snaps[i].snap;
      if (a.t <= rt) {
        const b = snaps[i + 1].snap;
        return lerpView(a, b, (rt - a.t) / ((b.t - a.t) || 1));
      }
    }
    return snaps[0].snap;
  }

  // ---------------------------------------------------------------- tactics
  function localTactic(side, cmd) {
    if (!cmd || !local[side]) return null;
    if (sim) {
      const label = sim.applyTactic(side, cmd);
      if (label) hud.toast(label, '#46d17a', 1.6);
      return label;
    }
    // guest: forwarded to the host with the next input (optional `tac` field)
    tacOut[local[side]] = { seq: ++tacSeq, cmd };
    hud.toast('TACTICS SENT', '#46d17a', 1.2);
    return 'SENT';
  }

  function teamInfo(side) {
    if (sim) return sim.teamInfo(side);
    const t = side === 0 ? home : away;
    return {
      formation: t.formation, tac: t.tactics || {}, subsMade: 0, maxSubs: 5, windows: 0, pending: [], guest: true,
      players: t.players.slice(0, 11).map((d, i) => ({ i, id: d.id, name: d.name, pos: d.pos, role: d.pos, ovr: d.ovr, stam: 1, sentOff: false })),
      bench: (t.bench || []).map((d, bi) => ({ bi, id: d.id, name: d.name, pos: d.pos, ovr: d.ovr, used: false })),
    };
  }

  // ---------------------------------------------------------------- replay
  function startReplay(gt) {
    const fr = frames.filter((f) => f.t >= gt - 4.8 && f.t <= gt + 1.7);
    replayDone.add(gt);
    if (fr.length < 20) { if (sim) sim.skipReplay(); return; }
    replay = { frames: fr, clock: 0, t0: fr[0].t, gt, seen: new Set() };
    if (R && typeof R.setReplayPath === 'function') R.setReplayPath(fr.map((f) => ({ t: f.t, b: f.v.b, p: f.v.p })));
    if (R) R.setCamera('replay');
  }
  // instant replay of the last ~8 s from the pause menu
  function instantReplay() {
    if (!lastView) return;
    const tEnd = lastView.t;
    const fr = frames.filter((f) => f.t >= tEnd - 8);
    if (fr.length < 10) { hud.toast('NOTHING TO REPLAY', '#ff9f1a'); return; }
    hud.showMenu(false);
    replay = { frames: fr, clock: 0, t0: fr[0].t, gt: tEnd - 1.5, seen: new Set(), instant: true };
    if (R && typeof R.setReplayPath === 'function') R.setReplayPath(fr.map((f) => ({ t: f.t, b: f.v.b, p: f.v.p })), 'broadcast');
    if (R) R.setCamera('replay');
  }
  function endReplay(skipped) {
    if (!replay) return;
    const inst = replay.instant;
    replay = null;
    if (R) R.setCamera(camMode);
    spCam = false;
    if (inst) { if (menuOpen) hud.showMenu(true, { camera: camMode }); return; }
    if (sim && (sim.phase === PHASE.REPLAY || sim.phase === PHASE.GOAL)) sim.skipReplay();
    void skipped;
  }
  function replayView(dt) {
    const rp = replay;
    const tt0 = rp.t0 + rp.clock;
    const slow = tt0 > rp.gt - 1.2 && tt0 < rp.gt + 0.4 ? 0.45 : 1;
    rp.clock += dt * slow;
    const tt = rp.t0 + rp.clock;
    const fr = rp.frames;
    if (tt >= fr[fr.length - 1].t) { endReplay(false); return null; }
    let i = 0;
    while (i < fr.length - 2 && fr[i + 1].t <= tt) i++;
    const a = fr[i], b = fr[i + 1];
    const v = lerpView(a.v, b.v, (tt - a.t) / ((b.t - a.t) || 1));
    v.replay = true;
    v.rt = tt; // replay clock (recording time) for the scripted replay cameras
    v.aim = [null, null]; v.traj = null; v.penAim = null; v.pw = [0, 0];
    v.local = local;
    for (const f of a.v.fx || []) {
      if (f.t > tt || rp.seen.has(f.id) || f.t < tt - 0.3) continue;
      rp.seen.add(f.id);
      if (f.k === 'kick') audio.kick(f.s);
      else if (f.k === 'net') audio.net(f.s);
    }
    v.fx = (a.v.fx || []).filter((f) => f.t <= tt).map((f) => ({ ...f, id: 1e9 + f.id }));
    return v;
  }

  // ---------------------------------------------------------------- fx -> HUD / audio / events
  const minuteOf = (view) => Math.floor((halfBase(view.h) + view.cl) / 60) + 1;
  function doShake(a) { if (uiGp.cameraShake) shake = Math.max(shake, a); }

  function processFx(view) {
    for (const f of view.fx || []) {
      if (f.id <= lastFx) continue;
      lastFx = f.id;
      const minute = minuteOf(view);
      switch (f.k) {
        case 'kick': audio.kick(f.s); break;
        case 'whistle': audio.whistle(f.n); break;
        case 'net': audio.net(f.s); break;
        case 'post': audio.post(); hud.toast('WOODWORK!', '#ffe14d'); doShake(0.5); commentary.say('post', {}); say({ type: 'post' }); break;
        case 'save': audio.ooh(); audio.keeperCatch?.(0.6); hud.toast('SAVE!', '#46d17a'); commentary.say('save', { name: playerData(f.pi).name }); say({ type: 'save', playerName: playerData(f.pi).name }); break;
        case 'punch': audio.ooh(); audio.parry?.(0.7); hud.toast('PUNCHED CLEAR', '#46d17a', 1.2); break;
        case 'rocket': doShake(0.25); say({ type: 'attack' }); break;
        case 'timed': hud.timed(f.q, f.pi); break;
        case 'skill': {
          // the name of a skill move a person on this machine just pulled off (or the stars it still needs)
          if (!(view.c || []).includes(f.pi) || !local[f.pi < 11 ? 0 : 1]) break;
          hud.toast(f.ok ? String(f.n).toUpperCase() : `${String(f.n).toUpperCase()} NEEDS ${f.need} SKILL STARS`, f.ok ? '#3fa9ff' : '#ff9f1a', 0.9);
          break;
        }
        case 'goal': {
          audio.goal();
          doShake(1);
          const pd = playerData(f.pi);
          const cap = (halfBase(view.h) + (view.h <= 2 ? 2700 : 900)) / 60 + (view.ad || 0);
          hud.bannerMsg('GOAL!', `${pd.name || ''}${f.og ? ' (OG)' : ''}  ${Math.min(minute, cap)}'`, 'goal', 3.2);
          goalCard.show(goalCardInfo(f, pd, [rHome, rAway], Math.min(minute, cap)));
          commentary.say('goal', { name: pd.name, og: !!f.og, score: view.sc, team: f.team });
          say({ type: 'goal', playerName: f.og ? '' : pd.name });
          if (!sim) safe(onEvent, { type: 'goal', team: SIDES[f.team], playerId: pd.id, playerName: pd.name, minute, ownGoal: !!f.og, score: [...view.sc] });
          break;
        }
        case 'adv': hud.advantage(2); break;
        case 'foul': {
          if (f.pen) { hud.bannerMsg('PENALTY!', '', '', 2.2); audio.cheer(0.6); commentary.say('penalty', {}); }
          else hud.toast('FOUL', '#ff9f1a');
          if (!sim) { const pd = playerData(f.pi); safe(onEvent, { type: 'foul', team: SIDES[f.pi < 11 ? 0 : 1], playerId: pd.id, playerName: pd.name, minute, penalty: !!f.pen }); }
          break;
        }
        case 'card': {
          const pd = playerData(f.pi);
          const red = f.c === 'r';
          hud.bannerMsg(red ? 'RED CARD' : 'YELLOW CARD', pd.name || '', red ? 'red' : 'yellow', 2.2, red ? '#e11d2a' : '#ffd400');
          commentary.say(red ? 'red' : 'yellow', { name: pd.name });
          say({ type: 'card', card: red ? 'red' : 'yellow', playerName: pd.name });
          if (!sim) safe(onEvent, { type: 'card', card: red ? 'red' : 'yellow', team: SIDES[f.pi < 11 ? 0 : 1], playerId: pd.id, playerName: pd.name, minute });
          break;
        }
        case 'offside': hud.toast('OFFSIDE', '#ffd400'); break;
        case 'setpiece':
          if (f.type === SP.KICKOFF) {
            if (view.h === 1 && view.cl < 1 && view.sc[0] + view.sc[1] === 0) { hud.bannerMsg('KICK-OFF', `${home.name} v ${away.name}`, '', 2); commentary.say('kickoff', {}); }
          } else if (f.type !== SP.PENALTY && SP_TOAST[f.type]) hud.toast(SP_TOAST[f.type]);
          break;
        case 'sub': {
          const team = f.team === 0 ? home : away;
          const inP = (team.bench || [])[f.bi];
          hud.toast(`SUBSTITUTION ${team.short || ''}: ${inP ? inP.name : ''} ON`, '#46d17a', 2.5);
          if (!sim) safe(onEvent, { type: 'sub', team: SIDES[f.team], inId: inP && inP.id, minute });
          break;
        }
        case 'added': hud.toast(`+${f.n} MIN ADDED TIME`, '#16a34a', 2.5); break;
        case 'halftime':
          hud.bannerMsg(f.et ? 'EXTRA TIME · HALF TIME' : 'HALF TIME', `${home.short} ${view.sc[0]} - ${view.sc[1]} ${away.short}`, '', 3.2);
          hud.showStats(view, f.et ? 'EXTRA TIME · HALF TIME' : 'HALF TIME', 3.4);
          commentary.say('halftime', { score: view.sc });
          say({ type: 'halftime' });
          if (!sim && !f.et) safe(onEvent, { type: 'halftime', score: [...view.sc], minute: 45 });
          break;
        case 'etbreak':
          hud.bannerMsg('EXTRA TIME', `${home.short} ${view.sc[0]} - ${view.sc[1]} ${away.short}`, '', 3.2);
          commentary.say('extratime', {});
          break;
        case 'shootout':
          hud.bannerMsg('PENALTIES', 'Best of five, then sudden death', '', 3.2);
          commentary.say('shootout', {});
          break;
        case 'pen': {
          const pd = playerData(f.pi);
          if (f.ok) { audio.goal(); hud.bannerMsg('SCORED', `${pd.name || ''}  ${f.h} - ${f.a}`, 'goal', 1.6); }
          else { audio.ooh(); hud.bannerMsg('MISSED', `${pd.name || ''}  ${f.h} - ${f.a}`, 'red', 1.6); }
          commentary.say(f.ok ? 'penscored' : 'penmissed', { name: pd.name });
          break;
        }
        case 'fulltime': {
          const pens = view.fin && view.fin.pens;
          hud.bannerMsg('FULL TIME', `${home.short} ${view.sc[0]} - ${view.sc[1]} ${away.short}${pens ? `  (${pens[0]} - ${pens[1]} pens)` : ''}`, '', 4);
          hud.showStats(view, 'FULL TIME', 6);
          commentary.say('fulltime', { score: view.sc, pens });
          say({ type: 'fulltime' });
          if (!sim) safe(onEvent, { type: 'fulltime', score: [...view.sc], minute: view.h <= 2 ? 90 : 120 });
          break;
        }
        case 'cut': hud.fade(); break;
      }
    }
  }

  function excitement(view) {
    const bx = view.b[0];
    let e = Math.max(0, 1 - (PITCH.HL - Math.abs(bx)) / 32) * 0.55;
    if (view.ph === PHASE.GOAL) e = 1;
    if (view.spt === SP.PENALTY) e = Math.max(e, 0.6);
    return e;
  }

  // held kick key -> aim-line preview (host only; throttled)
  function aimTraj(s, slot, view, c, nowMs) {
    const key = input.heldKick[slot];
    if (!sim || !key || !gp[s].showAimLine || view.bo !== view.c[s]) { aimCache[s] = null; return null; }
    const ac = aimCache[s];
    if (ac && nowMs - ac.at < 90) return ac.traj;
    const l = Math.hypot(c.mx, c.my);
    const f = view.p[view.c[s] * 7 + 2];
    const aim = l > 0.2 ? { x: c.mx / l, z: -c.my / l } : { x: Math.cos(f), z: Math.sin(f) };
    const plan = sim.previewKick(s, key, aim, input.power[slot] || 0.1);
    let traj = null;
    if (plan) {
      const pr = predictBall({ p: { ...(plan.from || sim.ball.p) }, v: plan.vel, w: plan.spin }, key === 'shoot' || key === 'finesse' ? 1.2 : 1.8, 0.06);
      traj = [];
      for (const q of pr) traj.push(q.x, q.y, q.z);
    }
    aimCache[s] = { at: nowMs, traj };
    return traj;
  }

  // ---------------------------------------------------------------- main loop
  function frame(nowMs) {
    if (destroyed) return;
    raf = requestAnimationFrame(frame);
    const dt = Math.min(0.1, Math.max(0, (nowMs - last) / 1000));
    last = nowMs;
    input.poll();
    const yaw = camYaw(lastView);
    const raw = { p1: input.read('p1', 'frame'), p2: input.read('p2', 'frame') };
    const canon = { p1: toCanonical(raw.p1, yaw), p2: toCanonical(raw.p2, yaw) };
    let view;
    if (sim) {
      if (!paused && !ended && gfxReady) {
        acc += dt * timeScale;
        const ins = [sideInput(0, canon), sideInput(1, canon)];
        let n = 0;
        const maxSteps = 14 * timeScale;
        while (acc >= DT && n < maxSteps) { sim.step(DT, ins); acc -= DT; n++; }
        if (n >= maxSteps) {
          acc = 0;
          // repeated step-cap hits = the machine can't keep up: shed render cost (resolution) instead of only dropping time
          capHits.push(nowMs);
          while (capHits.length && nowMs - capHits[0] > 4000) capHits.shift();
          if (capHits.length >= 3 && nowMs - lastResDrop > 2500 && R && R.setResScale) {
            lastResDrop = nowMs; capHits.length = 0;
            try { R.setResScale((R.getResScale ? R.getResScale() : 1) * 0.85); } catch (e) { /* keep playing */ }
          }
        }
        for (const e of sim.drainEvents()) safe(onEvent, e);
      }
      view = viewFromSim(sim);
    } else {
      view = guestView(nowMs);
    }
    if (!view) { hud.update(null, { dt }); return; }
    try { adminUi.update(view); } catch (e) { console.error(e); }
    lastView = view;
    recAcc += dt;
    if (recAcc >= 1 / 30 && !replay) {
      recAcc = 0;
      frames.push({ t: view.t, v: view });
      while (frames.length && frames[0].t < view.t - 9) frames.shift();
    }
    processFx(view);
    if (!replay && view.ph === PHASE.REPLAY && !replayDone.has(view.gt)) startReplay(view.gt);
    if (replay && !replay.instant && view.ph !== PHASE.REPLAY && view.ph !== PHASE.GOAL) endReplay(false);
    const playReplay = replay && (!paused || replay.instant);
    let rv = playReplay ? replayView(dt) : null;
    if (replay && !playReplay) rv = replay.lastV || null;
    if (replay && rv) replay.lastV = rv;
    const out = rv || { ...view };
    // set-piece crosshair (penalties / direct free kicks) -> 3rd-person camera behind the taker
    let wantSpCam = false, spCtrl = null;
    if (!rv) {
      out.local = local;
      out.aim = [null, null];
      out.pw = [0, 0];
      out.traj = null; out.penAim = null;
      for (let s = 0; s < 2; s++) {
        const slot = local[s];
        if (!slot) continue;
        out.pw[s] = input.power[slot] || 0;
        const idx = view.c[s];
        const c = canon[slot];
        const l = Math.hypot(c.mx, c.my);
        if (idx >= 0 && (view.bo === idx || out.pw[s] > 0) && view.ph === PHASE.PLAY && gp[s].showAimLine) {
          if (l > 0.2) out.aim[s] = { x: c.mx / l, z: -c.my / l };
          else { const f = view.p[idx * 7 + 2]; out.aim[s] = { x: Math.cos(f), z: Math.sin(f) }; }
          const tr = aimTraj(s, slot, view, c, nowMs);
          if (tr) out.traj = tr;
        }
        if (sim && sim.aimInfo[s] && sim.aimInfo[s].setPiece) {
          const ai = sim.aimInfo[s];
          if (ai.preview && (!ai.cross || gp[s].showAimLine)) {
            const pr = predictBall({ p: ai.preview.from, v: ai.preview.vel, w: ai.preview.spin }, 2.6, 0.06);
            const arr = [];
            for (const q of pr) arr.push(q.x, q.y, q.z);
            out.traj = arr;
          }
        }
      }
      const sa = view.sa;
      if (sa && view.spk >= 0 && local[view.spk] && view.ph === PHASE.SETPIECE) {
        if (sa[6]) {
          const gx = (view.spk === 0 ? view.dir : -view.dir) * PITCH.HL;
          out.penAim = { x: gx, y: sa[2], z: sa[1] };
          wantSpCam = true; spCtrl = view.spk;
        }
      } else if (view.ph === PHASE.SETPIECE && view.spt === SP.PENALTY && view.spk >= 0 && local[1 - view.spk]) {
        wantSpCam = true; spCtrl = view.spk; // local keeper: watch from behind the taker
      }
    }
    if (R) {
      if (wantSpCam && localCount >= 1 && !replay) {
        const tk = view.spk;
        const takerIdx = sim && sim.sp ? sim.sp.taker : view.bo;
        const ctl = [-1, -1];
        ctl[tk] = takerIdx >= 0 ? takerIdx : view.c[tk];
        R.setControlled(ctl);
        if (!spCam) { R.setCamera('pro'); spCam = true; }
      } else {
        if (spCam) { spCam = false; if (!replay) R.setCamera(camMode); }
        R.setControlled([view.c[0], view.c[1]]);
      }
      // camera shake (goals, woodwork, rockets) applied to the stage, decays quickly
      if (shake > 0.01 && !paused) {
        const a = shake * 6;
        stage.style.transform = `translate(${(Math.random() - 0.5) * a}px, ${(Math.random() - 0.5) * a}px)`;
        shake *= Math.exp(-dt * 7);
      } else if (stage.style.transform) { stage.style.transform = ''; shake = 0; }
      try { R.render(out, dt); } catch (e) { if (!frame.warned) { frame.warned = true; console.error('[pitchside-engine] render error', e); } }
    }
    hud.update(out, {
      dt, local, replay: !!rv, power: out.pw || [0, 0], playerData, live: view, gp,
      project: R && typeof R.project === 'function' ? (x, y, z) => R.project(x, y, z) : null,
    });
    commentary.update(dt, hud);
    audio.update(dt, excitement(view), paused || menuOpen);
    if (!endCalled) {
      if (sim && sim.ended && sim.t - sim.phaseT > 4.5) finish(sim.result);
      else if (!sim && view.ph === PHASE.FULLTIME && view.fin) {
        if (!ftSeenAt) ftSeenAt = nowMs;
        else if (nowMs - ftSeenAt > 4500) finish(view.fin);
      }
    }
  }
  raf = requestAnimationFrame(frame);

  function finish(result) {
    if (endCalled) return;
    endCalled = true; ended = true;
    commentary.stop();
    safe(onEnd, result);
  }

  function currentResult(abandoned) {
    if (sim) return sim.buildResult(abandoned);
    const v = lastView;
    const st = (v && v.st) || [50, 0, 0, 0, 0, 0, 0];
    const res = {
      homeGoals: v ? v.sc[0] : 0, awayGoals: v ? v.sc[1] : 0,
      scorers: ((v && v.scr) || []).map(([playerId, team, minute, og]) => ({ playerId, team: SIDES[team], minute, ...(og ? { ownGoal: true } : {}) })),
      stats: { possession: [st[0], 100 - st[0]], shots: [st[1], st[2]], shotsOnTarget: [st[3], st[4]], passes: [st[5], st[6]] },
      playerRatings: (v && v.fin && v.fin.playerRatings) || {},
    };
    if (v && v.fin && v.fin.pens) res.pens = v.fin.pens;
    if (abandoned) res.abandoned = true;
    return res;
  }

  function openMenu() {
    if (ended) return;
    menuOpen = true; paused = true;
    hud.showMenu(true, { camera: camMode, localSides: local.map((s, i) => (s ? i : -1)).filter((i) => i >= 0) });
  }
  function resume() {
    if (replay && replay.instant) endReplay(true);
    menuOpen = false; paused = false;
    hud.showMenu(false);
    last = performance.now();
    root.focus({ preventScroll: true });
  }
  function toggleCamera() {
    camMode = camMode === 'broadcast' && localCount === 1 ? 'pro' : 'broadcast';
    if (R && !replay && !spCam) R.setCamera(camMode);
    hud.toast(camMode === 'pro' ? 'PRO CAMERA' : 'BROADCAST CAMERA', '#9fb6de', 1.2);
    return camMode;
  }
  function quit() {
    menuOpen = false;
    hud.showMenu(false);
    paused = true;
    finish(currentResult(true));
  }

  // ---------------------------------------------------------------- handle
  return {
    // private debugging aid (not part of the contract)
    _debug: { get renderer() { return R; }, get sim() { return sim; }, get view() { return lastView; }, get hud() { return hud; } },
    pause() { paused = true; },
    resume() { resume(); },
    /** Admin fun effects (see core/admin.js): list + apply (authoritative side only; a guest forwards). */
    listAdminEffects() { return ADMIN_EFFECTS.map((e) => ({ id: e.id, label: e.label, desc: e.desc, params: e.params, ownerOnly: !!e.ownerOnly, scope: e.scope })); },
    applyAdminEffect(id, params) { return applyAdmin(id, params); },
    destroy() {
      if (destroyed) return;
      destroyed = true;
      cancelAnimationFrame(raf);
      window.removeEventListener('resize', onResize);
      if (ro) ro.disconnect();
      input.dispose();
      hud.dispose();
      try { adminUi.dispose(); } catch { /* ignore */ }
      goalCard.dispose();
      audio.dispose();
      commentary.stop();
      for (const ev of ['pointerdown', 'keydown', 'touchstart']) window.removeEventListener(ev, unlockVoice);
      if (voice) { try { voice.dispose(); } catch { /* ignore */ } voice = null; }
      if (R) { try { R.destroy(); } catch (e) { console.error(e); } R = null; }
      root.remove();
      if (restorePos != null) container.style.position = restorePos;
    },
    setRemoteInput(side, inp) {
      const i = SIDES.indexOf(side);
      if (i < 0) return;
      const o = sanitizeInput(inp);
      if (o.tac && sim && o.tac.seq > remoteTacSeq[i]) {
        remoteTacSeq[i] = o.tac.seq;
        const label = sim.applyTactic(i, o.tac.cmd);
        if (label) hud.toast(`${(i === 0 ? home : away).short || ''} ${label}`, '#9fb6de', 1.4);
      }
      delete o.tac;
      remoteInputs[i] = o;
    },
    getSnapshot() {
      return sim ? encodeSnapshot(sim) : null;
    },
    applySnapshot(snap) {
      if (sim || !snap || !Array.isArray(snap.p)) return;
      const lastS = snaps[snaps.length - 1];
      if (lastS && snap.t <= lastS.snap.t) return;
      snaps.push({ snap, at: performance.now() });
      if (snaps.length > 40) snaps.shift();
    },
    getLocalInput(side) {
      const i = SIDES.indexOf(side);
      const slot = (i >= 0 && local[i]) || (controllers[side] === 'p2' ? 'p2' : 'p1');
      const raw = input.read(slot, 'net');
      const o = toCanonical(raw, camYaw(lastView));
      o.shootPower = input.power[slot] || 0;
      // the online input packet (net/protocol.js) has no `power` flag: send the power modifier as the
      // shoot + finesse chord, which the host reads as a low driven tap / power shot hold
      if (o.power) { o.finesse = true; o.switchP = false; }
      // latest tactics command stays attached (with its sequence number) so a lost packet is harmless
      if (tacOut[slot]) o.tac = tacOut[slot];
      return o;
    },
  };
}

export { GOAL };
