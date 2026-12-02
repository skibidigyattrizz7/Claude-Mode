// Team-AI behaviour tests: scoreline risk, pressing triggers, check / support runs, keeper distribution,
// determinism, and a full-match sanity check. Runs standalone: node 3d/js/engine/tests/ai.test.mjs
import assert from 'node:assert/strict';
import { MatchSim } from '../core/sim.js';
import { PHASE } from '../core/constants.js';
import { gameState, teamThink, gkDistribute } from '../core/ai.js';
import { BRAZIL, FRANCE } from './sampleTeams.mjs';

const DT = 1 / 120;
let passed = 0, failed = 0;
const test = (name, fn) => { try { fn(); passed++; console.log('  ok  ' + name); } catch (e) { failed++; console.log('  FAIL ' + name + '\n       ' + (e && e.message)); } };
const mkSim = (o = {}) => new MatchSim({ home: structuredClone(BRAZIL), away: structuredClone(FRANCE), halfMinutes: 3, controllers: { home: 'ai', away: 'ai' }, seed: 7, ...o });
const play = (sim, secs) => { for (let t = 0; t < secs; t += DT) sim.step(DT, [null, null]); };

console.log('team AI');
test('gameState: trailing late raises urgency, leading late raises protection', () => {
  const sim = mkSim();
  sim.half = 2; sim.clock = 2400;
  sim.score = [0, 2];
  const a = gameState(sim, 0), b = gameState(sim, 1);
  assert.ok(a.urg > 0.6 && a.prot === 0, JSON.stringify(a));
  assert.ok(b.prot > 0.6 && b.urg === 0, JSON.stringify(b));
  sim.half = 1; sim.clock = 100; sim.score = [0, 1];
  assert.ok(gameState(sim, 0).urg < a.urg, 'early deficit is less urgent than a late one');
  sim.score = [1, 1];
  assert.equal(gameState(sim, 0).prot, 0);
});

// A carrier for team 1 (attacking -x) in the middle third with teammates around
function pressScenario({ ballOff = 0, backPass = false, z = 0, difficulty = 'pro' } = {}) {
  const sim = mkSim({ difficulty });
  sim.step(DT, [null, null]);
  sim.phase = PHASE.PLAY; sim.sp.done = true; sim.dir = [1, -1];
  sim.players.forEach((p, k) => sim._teleport(p, p.team === 0 ? -5 - (k % 11) * 3 : 8 + (k % 11) * 3, -25 + (k % 11) * 5));
  const c = sim.players[11 + 5];
  sim._teleport(c, 10, z); c.face = Math.PI; // facing +x? team 1 attacks -x: face PI = forward
  const b = sim.ball;
  b.owner = c.idx; b.inHands = false; b.p.x = c.x - 0.45 - ballOff; b.p.z = z; b.p.y = 0.11; b.v.x = b.v.y = b.v.z = 0;
  b.lastTeam = 1; b.lastTouch = c.idx;
  c.gainT = sim.t - 3;
  if (backPass) { sim.passLink[1] = { from: 11 + 7, to: c.idx, t: sim.t - 0.4 }; sim._teleport(sim.players[11 + 7], c.x - 12, 0); }
  return { sim, c };
}
test('pressing: a calm carrier in midfield is only delayed, not hard-pressed', () => {
  const { sim } = pressScenario();
  teamThink(sim, 0);
  assert.equal(sim.info[0].delay, true);
  assert.equal(sim.info[0].press2, -1, 'no second presser while delaying');
});
test('pressing triggers: heavy touch, touchline, and back pass all switch the press on', () => {
  for (const o of [{ ballOff: 1.6 }, { z: 31 }, { backPass: true }]) {
    const { sim } = pressScenario(o);
    teamThink(sim, 0);
    assert.equal(sim.info[0].delay, false, JSON.stringify(o));
    assert.ok(sim.info[0].press1 >= 0);
  }
});
test('amateur level never delays (always chases the ball)', () => {
  const { sim } = pressScenario({ difficulty: 'amateur' });
  teamThink(sim, 0);
  assert.equal(sim.info[0].delay, false);
});
test('legendary teams double up on a carrier pinned to the touchline', () => {
  const { sim } = pressScenario({ z: 31, difficulty: 'legendary' });
  sim._teleport(sim.players[4], 4, 27); sim._teleport(sim.players[5], 8, 22);
  teamThink(sim, 0);
  assert.ok(sim.info[0].press1 >= 0 && sim.info[0].press2 >= 0 && sim.info[0].press1 !== sim.info[0].press2);
});

function gkCase(pressers) {
  const sim = mkSim({ seed: 11 });
  sim.step(DT, [null, null]);
  sim.phase = PHASE.PLAY; sim.sp.done = true; sim.dir = [1, -1];
  sim.players.forEach((p) => { if (p.team === 1) sim._teleport(p, 30, -30 + (p.idx % 11) * 6); });
  const gk = sim.gk(0);
  sim.teamList[0].forEach((m, k) => { if (!m.isGK) sim._teleport(m, m.group === 'DEF' ? -38 : m.group === 'MID' ? -10 : 20, -24 + k * 5); });
  sim._teleport(gk, -50, 0);
  sim.players[11 + 8].x = 30; // keep a spare opponent upfield
  for (let i = 0; i < pressers; i++) sim._teleport(sim.teamList[1][1 + i], -36 + (i % 3) * 3, -18 + i * 4);
  const b = sim.ball;
  b.owner = gk.idx; b.inHands = true; b.p.x = gk.x; b.p.z = gk.z; b.p.y = 1;
  gk.holdStart = sim.t - 5;
  const kicks = [];
  sim.aiKick = (p, kind, o) => { kicks.push({ kind, target: o && o.target }); };
  gkDistribute(sim, gk);
  return { sim, kicks };
}
test('keeper distribution: builds short when nobody presses, goes long to a forward under a high press', () => {
  const calm = gkCase(0);
  assert.equal(calm.kicks.length, 1);
  assert.equal(calm.kicks[0].kind, 'gkthrow', 'short throw to a free defender');
  assert.ok(calm.sim.players[calm.kicks[0].target].group !== 'FWD');
  const hot = gkCase(9);
  assert.equal(hot.kicks[0].kind, 'punt', 'punt when pressed');
  const tgt = hot.sim.players[hot.kicks[0].target];
  assert.ok(tgt.group === 'FWD' || tgt.group === 'MID', 'aimed at a forward / midfielder, not a random player: ' + tgt.group);
});

test('determinism: same seed gives the same score and stats', () => {
  const run = () => { const s = mkSim({ seed: 31 }); play(s, 60); return JSON.stringify([s.score, s.stats, s.players.map((p) => [p.x.toFixed(3), p.z.toFixed(3)])]); };
  assert.equal(run(), run());
});

test('full AI-vs-AI match: sane completion, shots, and forward passing', () => {
  let att = 0, comp = 0, shots = 0, goals = 0, n = 0;
  for (const seed of [3, 4, 5, 6]) {
    const sim = mkSim({ seed, halfMinutes: 2 });
    let guard = 0;
    while (sim.phase !== PHASE.FULLTIME && guard++ < 120 * 60 * 15) sim.step(DT, [null, null]);
    assert.equal(sim.phase, PHASE.FULLTIME, 'match finishes');
    for (let tm = 0; tm < 2; tm++) {
      for (const p of sim.teamList[tm]) { att += p.st.passAtt; comp += p.st.passes; }
      shots += sim.stats.shots[tm]; goals += sim.score[tm]; n++;
    }
  }
  const pc = comp / att, spt = shots / n, gpt = goals / n;
  assert.ok(pc > 0.6 && pc < 0.95, 'pass completion ' + pc.toFixed(2));
  assert.ok(spt > 2 && spt < 20, 'shots per team ' + spt.toFixed(1));
  assert.ok(gpt > 0.2 && gpt < 3.5, 'goals per team ' + gpt.toFixed(2));
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
