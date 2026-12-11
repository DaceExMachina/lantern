// Focus mode with agents (src/scene/frame.ts mothTarget, state.ts sync's fan): the focused session's own agents gather just
// past its moth, on its far side from the lamp, at least supervisor size, and an agent another agent started gathers by that
// agent's moth. None circles. Messages naming an agent play only then. Off, or for any other session, every agent circles
// its session's moth.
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

test('focus mode gathers each agent just past the moth that started it, on its side of the lamp, without circling, and back after', async () => {
  const { card, play, m, farthest, SIZE } = await load();
  play(4);
  for (const k of ['api/lead', 'api/scout', 'api/helper']) assert.ok(farthest(k, 'api') < 90, `${k} circles api before focus`);
  assert.deepStrictEqual(['api/lead', 'api/helper'].map(k => m(k).size), [SIZE.subagent, SIZE.subagent], 'small, as plain subagents are');
  const kids = [['api/lead', 'api'], ['api/scout', 'api'], ['api/helper', 'api/lead']];
  // the largest step any of them takes in a frame, over `frames` frames
  const steps = frames => { let most = 0; for (let i = 0; i < frames; i++) { const was = kids.map(([k]) => [m(k).x, m(k).y]); play(1 / 60); kids.forEach(([k], n) => { most = Math.max(most, Math.hypot(m(k).x - was[n][0], m(k).y - was[n][1])); }); } return most; };
  card.toggleFocus('api');
  assert.ok(steps(60) < 12, 'they glide over rather than jump');
  play(4);
  // over three seconds: each one's distance from its parent moth, whether it's on that moth's side of the lamp (CX 340,
  // CY 330), and how far round its parent it turns
  const seen = new Map(kids.map(([k]) => [k, { near: Infinity, far: 0, side: true, turn: 0, a: null }]));
  for (let i = 0; i < 180; i++) {
    play(1 / 60);
    for (const [k, host] of kids) {
      const c = m(k), p = m(host), o = seen.get(k), d = Math.hypot(c.x - p.x, c.y - p.y), a = Math.atan2(c.y - p.y, c.x - p.x);
      o.near = Math.min(o.near, d); o.far = Math.max(o.far, d);
      o.side &&= (c.x - 340) * (p.x - 340) + (c.y - 330) * (p.y - 330) > 0;
      if (o.a !== null) o.turn += Math.abs(Math.atan2(Math.sin(a - o.a), Math.cos(a - o.a)));
      o.a = a;
    }
  }
  for (const [k, host] of kids) {
    const o = seen.get(k);
    assert.ok(o.near > 25 && o.far < 85, `${k} stays close to ${host}, clear of it: ${Math.round(o.near)} to ${Math.round(o.far)} away`);
    assert.ok(o.side, `${k} stays on ${host}'s side of the lamp`);
    assert.ok(o.turn < 1, `${k} doesn't circle ${host}: it turned ${o.turn.toFixed(2)} radians round it in three seconds`);
    assert.ok(Math.hypot(m(k).x - 340, m(k).y - 330) > Math.hypot(m(host).x - 340, m(host).y - 330), `${k} is past ${host}, away from the lamp`);
  }
  assert.ok(Math.hypot(m('api/lead').x - m('api/scout').x, m('api/lead').y - m('api/scout').y) > 40, 'lead and scout fan out apart');
  assert.deepStrictEqual([m('api/lead').size, m('api/scout').size], [SIZE.supervisor, SIZE.supervisor], 'grown to a supervisor\'s size');
  assert.strictEqual(m('api/helper').size, SIZE.subagent, 'the agent lead started keeps its own size');
  assert.ok(farthest('blog/b1', 'blog') < 90, 'another session\'s agent keeps circling its own moth (as a ghost)');
  card.toggleFocus('api');
  assert.ok(steps(60) < 12, 'and glide back');
  play(4);
  for (const k of ['api/lead', 'api/scout', 'api/helper']) assert.ok(farthest(k, 'api') < 90, `${k} circles api again`);
  assert.strictEqual(m('api/lead').size, SIZE.subagent, 'and shrinks back');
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

test('in focus mode each focused agent hangs from a strand to the moth that started it, which carries its messages', async () => {
  const { live, card, messages, play, step, m } = await scene(RAW());
  let t = play(4);
  messages.sendMessage('api', 'api/lead', t);
  play(4);
  assert.strictEqual(m('api/lead').thread, undefined, 'outside focus mode no strand is made');
  const on = k => { const a = m(k).thread; return a?.getAttribute('visibility') === 'visible' ? Number(a.getAttribute('stroke-opacity')) : 0; };
  card.toggleFocus('api');
  const rise = []; for (let i = 0; i < 60; i++) { t = step(); rise.push(on('api/lead')); }
  assert.ok(rise.some(v => v > 0.2 && v < 0.8), `the strands fade in with focus mode: ${rise.slice(0, 10).map(v => v.toFixed(2))}`);
  t = play(3);
  for (const k of ['api/lead', 'api/scout', 'api/helper']) assert.ok(on(k) > 0.95, `${k} has its strand with no message running: ${on(k)}`);
  assert.strictEqual(m('blog/b1').thread, undefined, 'another session\'s agent has none');
  const helper = m('api/helper').thread.getAttribute('d'), [lx, ly] = [m('api/lead').x - 2 * m('api/lead').size, m('api/lead').y - 6 * m('api/lead').size];
  assert.ok(helper.startsWith(`M${lx.toFixed(1)}`) || helper.includes(ly.toFixed(1)), `helper's strand starts at lead, which started it: ${helper.slice(0, 30)}`);
  // follows one message: where its gold pulse was on the strand of `k`, frame by frame
  const follow = (from, to, k) => {
    messages.sendMessage(from, to, t);
    const golds = [];
    for (let i = 0; i < 5 * 60; i++) { t = step(); if (m(k).gold) golds.push(m(k).gold.at); assert.ok(on(k) > 0.95, 'the strand stays as it is while the message runs'); }
    return golds;
  };
  const up = follow('api', 'api/lead', 'api/lead');
  assert.ok(up.length > 20 && up[0] < 0.2 && up.at(-1) > 0.8 && up.every((v, i) => i === 0 || v > up[i - 1]), 'the gold runs up lead\'s strand, from api to lead');
  const down = follow('api/helper', 'api/lead', 'api/helper');
  assert.ok(down.length > 20 && down[0] > 0.8 && down.at(-1) < 0.2, 'agent to agent: the gold runs down helper\'s strand to lead');
  live.raw = [{ ...RAW()[0], subagents: RAW()[0].subagents.filter(a => a.id !== 'scout') }, RAW()[1]];
  (await import('../src/scene/state.ts')).sync();
  const fall = []; for (let i = 0; i < 20 && m('api/scout'); i++) { step(); if (m('api/scout')) fall.push(on('api/scout')); }
  assert.ok(fall.some(v => v > 0.2 && v < 0.8), `a leaving agent's strand fades out: ${fall.map(v => v.toFixed(2))}`);
  card.toggleFocus('api');
  const out = []; for (let i = 0; i < 60; i++) { step(); out.push(on('api/lead')); }
  assert.ok(out.some(v => v > 0.2 && v < 0.8) && out.at(-1) === 0, `and they all fade out as focus mode ends: ${out.slice(0, 10).map(v => v.toFixed(2))}`);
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
