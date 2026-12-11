// Focus mode with agents (src/scene/state.ts planFocus, frame.ts mothTarget): the focused session's own agents leave its moth
// for spots of their own on the ring either side of it, at least supervisor size, and an agent another agent started circles that agent's
// moth. Messages naming an agent play only then. Off, or for any other session, every agent circles its session's moth.
import assert from 'node:assert';
import { afterEach, test, vi } from 'vitest';
import { layOut } from './page.js';

afterEach(() => vi.restoreAllMocks());

const RAW = () => [
  { id: 'api', state: 'working', subagents: [{ id: 'lead', type: 'Explore' }, { id: 'scout', type: 'Explore' }, { id: 'helper', type: 'Explore', parent: 'lead' }] },
  { id: 'blog', state: 'working', subagents: [{ id: 'b1', type: 'Explore' }] },
];

const load = async () => {
  layOut(); vi.resetModules();
  const [{ live }, state, frame, lanterns, card, scene, messages] = await Promise.all(['live', 'state', 'frame', 'lanterns', 'card', 'scene', 'messages'].map(f => import(`../src/scene/${f}.ts`)));
  lanterns.applyStyle('barrel');
  live.raw = RAW();
  state.sync();
  let t = 0;
  const play = seconds => { for (let i = 0; i < seconds * 60; i++) frame.frame(t += 1000 / 60); return t; };
  const m = k => live.moths.get(k);
  // how far an agent is from the moth it should circle, and the farthest any of the last second's frames had it
  const farthest = (k, host, seconds = 1) => { let most = 0; for (let i = 0; i < seconds * 60; i++) { play(1 / 60); most = Math.max(most, Math.hypot(m(k).x - m(host).x, m(k).y - m(host).y)); } return most; };
  return { live, card, play, m, farthest, SIZE: scene.SIZE, messages };
};

test('focus mode flies the session\'s own agents out to the ring at supervisor size, its agents\' agents round them, and back after', async () => {
  const { card, play, m, farthest, SIZE } = await load();
  play(4);
  for (const k of ['api/lead', 'api/scout', 'api/helper']) assert.ok(farthest(k, 'api') < 90, `${k} circles api before focus`);
  assert.deepStrictEqual(['api/lead', 'api/helper'].map(k => m(k).size), [SIZE.subagent, SIZE.subagent], 'small, as plain subagents are');
  card.toggleFocus('api');
  play(5);
  const [lead, scout] = [m('api/lead'), m('api/scout')];
  const apart = (p, q) => Math.hypot(p[0] - q[0], p[1] - q[1]);
  assert.ok(lead.home && scout.home, 'each of its own agents has a spot');
  assert.ok(apart(lead.home, scout.home) > 150, 'on either side of api\'s moth');
  for (const k of ['api/lead', 'api/scout']) {
    const a = m(k);
    assert.ok(apart(a.home, m('api').home) > 90 && apart(a.home, m('api').home) < 160, `${k}'s spot is beside api's: ${Math.round(apart(a.home, m('api').home))} away`);
    assert.ok(apart([a.x, a.y], a.home) < 60, `${k} drifts by its spot: ${Math.round(apart([a.x, a.y], a.home))} away`);
  }
  assert.deepStrictEqual([lead.size, scout.size], [SIZE.supervisor, SIZE.supervisor], 'grown to a supervisor\'s size');
  assert.strictEqual(m('api/helper').home, undefined, 'the agent lead started has no spot');
  assert.ok(farthest('api/helper', 'api/lead') < 90, 'it circles lead');
  assert.strictEqual(m('api/helper').size, SIZE.subagent, 'at its own size');
  assert.ok(!m('blog/b1').home && farthest('blog/b1', 'blog') < 90, 'another session\'s agent keeps circling its own moth (as a ghost)');
  card.toggleFocus('api');
  play(5);
  for (const k of ['api/lead', 'api/scout', 'api/helper']) assert.ok(!m(k).home && farthest(k, 'api') < 90, `${k} circles api again`);
  assert.strictEqual(lead.size, SIZE.subagent, 'and shrinks back');
});

test('a message naming an agent glows on its moths in focus mode, and plays nothing outside it', async () => {
  const { live, card, play, m, messages } = await load();
  let t = play(4);
  const glow = (from, to) => {
    messages.sendMessage(from, to, t);
    let a = 0, b = 0;
    for (let i = 0; i < 4 * 60; i++) { t = play(1 / 60); a = Math.max(a, m(from)?.shine ?? 0); b = Math.max(b, m(to)?.shine ?? 0); }
    return [a > 0.9, b > 0.9];
  };
  assert.deepStrictEqual(glow('api', 'api/lead'), [false, false], 'outside focus mode nothing plays');
  assert.strictEqual(messages.flights.length, 0, 'and it is dropped');
  card.toggleFocus('api');
  t = play(3);
  assert.deepStrictEqual(glow('api', 'api/lead'), [true, true], 'the session to its agent');
  assert.deepStrictEqual(glow('api/helper', 'api/lead'), [true, true], 'an agent to the agent that started it');
  assert.deepStrictEqual(glow('blog/b1', 'blog'), [false, false], 'another session\'s agents stay quiet');
  // an agent that just handed back is flying off: its report still glows home
  live.raw = RAW().map(s => s.id === 'api' ? { ...s, subagents: s.subagents.filter(a => a.id !== 'scout') } : s);
  (await import('../src/scene/state.ts')).sync();
  assert.ok(m('api/scout').leaving, 'scout is on its way out');
  assert.deepStrictEqual(glow('api/scout', 'api'), [true, true], 'its report reaches the session as it goes');
});
