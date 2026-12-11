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

// A scene of its own for the rules below: `raw` sessions, optional review requests round the lamp, and the wall clock stepped
// with the frames (the lamp's review fireflies and the moths' landings run off it).
const scene = async (raw, reviews = []) => {
  layOut(); vi.resetModules();
  let t = 0;
  const wall = Date.parse('2026-12-10T12:00:00Z');
  vi.spyOn(Date, 'now').mockImplementation(() => wall + t);
  const [{ live }, state, frame, lanterns, card, messages, fireflies] = await Promise.all(['live', 'state', 'frame', 'lanterns', 'card', 'messages', 'fireflies'].map(f => import(`../src/scene/${f}.ts`)));
  lanterns.applyStyle('barrel');
  live.raw = raw; live.reviews = reviews;
  state.sync();
  const step = () => { frame.frame(t += 1000 / 60); return t; };
  const play = seconds => { for (let i = 0; i < seconds * 60; i++) step(); return t; };
  return { live, frame, card, messages, fireflies, step, play, m: k => live.moths.get(k) };
};
const pr = (n, need) => ({ url: `https://github.com/o/r/pull/${n}`, label: `#${n}`, title: null, need });

test('in focus mode the lamp burns for the focused session alone, easing over and back', async () => {
  const { frame, card, step, play } = await scene([{ id: 'api', state: 'working', subagents: [] }, { id: 'blog', state: 'waiting', waitingSince: Date.now(), subagents: [] }]);
  play(4);
  assert.ok(frame.cool > 0.95, `violet while blog waits: ${frame.cool}`);
  card.toggleFocus('api');
  step();
  assert.ok(frame.cool > 0.9, `it eases rather than snapping: ${frame.cool}`);
  play(4);
  assert.ok(frame.cool < 0.05, `focused on the working api, it's warm: ${frame.cool}`);
  card.toggleFocus('api');
  play(4);
  assert.ok(frame.cool > 0.95, `violet again once focus is off: ${frame.cool}`);
});

test('a message between an agent and the moth that started it runs along a strand between them, faded in and out', async () => {
  const { card, messages, play, step, m } = await scene(RAW());
  let t = play(4);
  messages.sendMessage('api', 'api/lead', t);
  play(4);
  assert.strictEqual(m('api/lead').thread, undefined, 'outside focus mode no strand is made');
  card.toggleFocus('api');
  t = play(5);
  // follows one message: the strand's opacity each frame, and where its gold pulse was
  const follow = (from, to, k) => {
    messages.sendMessage(from, to, t);
    const seen = [];
    for (let i = 0; i < 5 * 60; i++) { t = step(); const a = m(k); seen.push({ on: Number(a.thread?.getAttribute('stroke-opacity') ?? 0), shown: a.thread?.getAttribute('visibility'), gold: a.gold?.at }); }
    return seen;
  };
  const lead = follow('api', 'api/lead', 'api/lead'), golds = lead.map(f => f.gold).filter(v => v !== undefined);
  assert.ok(golds.length > 20 && golds[0] < 0.2 && golds.at(-1) > 0.8 && golds.every((v, i) => i === 0 || v > golds[i - 1]), 'the gold runs up lead\'s strand, from api to lead');
  const peak = lead.findIndex(f => f.on > 0.95);
  assert.ok(peak > 3 && lead.slice(0, peak).some(f => f.on > 0.2 && f.on < 0.8), 'the strand fades in rather than popping');
  assert.ok(lead.at(-1).shown === 'hidden' && lead.some((f, i) => i > peak && f.on > 0.2 && f.on < 0.8), 'and fades back out after');
  const helper = follow('api/helper', 'api/lead', 'api/helper'), down = helper.map(f => f.gold).filter(v => v !== undefined);
  assert.ok(down.length > 20 && down[0] > 0.8 && down.at(-1) < 0.2, 'agent to agent: the gold runs down helper\'s strand to lead');
});

test('a landed moth\'s line to its fireflies fades out and in as focus mode sends it up and lets it land', async () => {
  const { card, play, step, m } = await scene([{ id: 'api', state: 'working', subagents: [] }, { id: 'blog', state: 'waiting', waitingSince: Date.now(), subagents: [], github: [pr(2, 'failing')] }]);
  play(8);
  const line = () => Number(m('blog').flyLine.getAttribute('opacity'));
  assert.ok(Math.abs(line() - 0.2) < 0.01, `blog has landed and its line shows: ${line()}`);
  card.toggleFocus('api');
  const out = []; for (let i = 0; i < 60; i++) { step(); out.push(line()); }
  assert.ok(out.some(v => v > 0.04 && v < 0.16), `it fades out rather than popping: ${out.slice(0, 12).map(v => v.toFixed(2))}`);
  assert.ok(out.at(-1) < 0.005, `and is gone: ${out.at(-1)}`);
  card.toggleFocus('api');
  play(6);
  assert.ok(Math.abs(line() - 0.2) < 0.01, `back when blog lands again: ${line()}`);
});

test('in focus mode the review fireflies round the lamp circle at a fifth of their speed, easing so none jumps', async () => {
  const { live, card, fireflies, play, step } = await scene([{ id: 'api', state: 'working', subagents: [] }], [pr(7, 'ready'), pr(8, 'draft')]);
  play(4);
  const clock = () => Date.now() / 1000 - fireflies.lampVary.behind;
  const rate = () => { const c = clock(); play(1); return clock() - c; };
  assert.ok(Math.abs(rate() - 1) < 0.01, 'their clock keeps the wall clock\'s time');
  // the largest step any review firefly takes in a frame, over `frames` frames
  const steps = frames => { let most = 0; for (let i = 0; i < frames; i++) { const was = [...fireflies.lanternFlies.values()].map(f => [f.x, f.y]); step(); [...fireflies.lanternFlies.values()].forEach((f, k) => { most = Math.max(most, Math.hypot(f.x - was[k][0], f.y - was[k][1])); }); } return most; };
  const calm = steps(60);
  card.toggleFocus('api');
  assert.ok(steps(60) <= calm * 1.2, 'turning focus on moves none further in a frame than it already went');
  play(2);
  assert.ok(Math.abs(rate() - 0.2) < 0.01, `in focus mode they circle at a fifth of the pace: ${rate()}`);
  card.toggleFocus('api');
  assert.ok(steps(60) <= calm * 1.2, 'nor does turning it off');
  play(2);
  assert.ok(Math.abs(rate() - 1) < 0.01, 'and they\'re back at their own speeds');
  assert.strictEqual(live.focus, null);
});
