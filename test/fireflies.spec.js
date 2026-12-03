// How a PR's firefly leaves (src/scene/fireflies.ts swarm): merged, closed and just gone each take their own way out, one
// flying off goes only once it and its bloom are wholly outside the window, and the path is the same in every window,
// timed from when the server saw the change, in the same spot.
import assert from 'node:assert';
import { mount } from '@vue/test-utils';
import { afterEach, test, vi } from 'vitest';
import DevPanel from '../src/components/DevPanel.vue';
import { toggleDevPanel } from '../src/dev';
import { BLEND, FLY, exitAt, flyLights, lampVary, lanternFlies, leaveStep, loopStart, offBoard, swarm } from '../src/scene/fireflies';
import { mothFireflies } from '../src/scene/frame';
import { hex } from '../src/scene/lanterns';
import { live } from '../src/scene/live';
import { VIEW } from '../src/scene/scene';
import { layOut } from './page.js';

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

const T0 = 1.8e12, FRAME = 1000 / 60, URL = 'https://github.com/o/r/pull/7';
// one frame at wall clock `now`: the firefly's light [x, y, radius, brightness], or null once it's gone
const step = (flies, want, home, now) => { live.flyLightN = 0; swarm(flies, want, home, [34, 55], 1 / 60, now); return live.flyLightN ? [...flyLights.slice(0, 4)] : null; };
// a window `kx` times as wide and `ky` times as tall as the 600-unit square, laid out as fitView does
function openWindow(kx = 1, ky = 1) {
  Object.assign(VIEW, { kx, ky, box: [340 - 300 * kx, 320 - 300 * ky, 600 * kx, 600 * ky] });
  return { box: VIEW.box, flies: new Map() };
}
// A draft PR's firefly circles `home` from `from` (ms before T0), then from T0 the server says `then` (null: it's not in
// the list any more), which this window hears `late` ms after. Its lights from T0 on, until it goes, and the firefly.
function play(win, home, then, { from = 3000, late = 0 } = {}) {
  const drafts = new Map([[URL, { need: 'draft', seen: 0, since: 0 }]]), after = new Map(then ? [[URL, then]] : []), lights = [];
  for (let i = -Math.round(from / FRAME); i < 0; i++) step(win.flies, drafts, home, T0 + i * FRAME);
  const fly = win.flies.get(URL);
  for (let i = 0; i < 1200; i++) {
    const now = T0 + i * FRAME, light = step(win.flies, now < T0 + late ? drafts : after, home, now);
    if (!light) return { lights, fly, at: now };
    lights.push(light);
  }
  return { lights, fly, at: null };
}
const merged = { need: 'merged', was: 'draft', seen: 0, since: T0 }, closed = { need: 'closed', was: 'draft', seen: 0, since: T0 };

test('merged, closed and just gone each leave their own way', () => {
  const left = [150, 320]; // a moth's home left of the lantern, nearer the left edge than any other
  { // merged: a flare, a loop up and over, then out the far (right) side, still bright
    const win = openWindow(), [bx, , bw] = win.box, { lights, at } = play(win, left, merged);
    assert.ok(at && at - T0 < 4000, `it flies off promptly: ${at && at - T0}ms`);
    assert.ok(Math.max(...lights.map(l => l[3])) > 1.1, 'it flares brighter than a firefly ever swells (1 at most)');
    assert.ok(Math.min(...lights.map(l => l[1])) < lights[0][1] - 50, 'it loops up');
    const last = lights.at(-1);
    assert.ok(last[0] > bx + bw, `it leaves through the right edge: ${last}`);
    assert.ok(last[3] > 1, `and is still bright as it goes: ${last[3]}`);
  }
  { // closed: dimmer, out the nearest (left) edge
    const win = openWindow(), [bx] = win.box, { lights, at } = play(win, left, closed);
    assert.ok(at && at - T0 < 4000, `it flies off promptly: ${at && at - T0}ms`);
    assert.ok(Math.max(...lights.map(l => l[3])) <= 1, 'no flare');
    assert.ok(lights.at(-1)[3] < 0.6, 'it dims');
    assert.ok(lights.at(-1)[0] < bx, `it leaves through the left edge: ${lights.at(-1)}`);
  }
  { // gone: it drifts a little way out from its circle and fades, over 2.5s
    const win = openWindow(), { lights, at } = play(win, left, null), [x, y, , glow] = lights.at(-1);
    assert.ok(at >= T0 + 2500 && at < T0 + 2500 + 2 * FRAME, `it goes after 2.5s: ${at - T0}ms`);
    assert.ok(Math.hypot(x - left[0], y - left[1]) < 55 + 70 * 2.5 + 25, `only drifting, not flying off: ${x},${y}`); // its circle, the drift, the wobble
    assert.ok(glow < 0.05, `faded out: ${glow}`);
  }
});

for (const [name, kx, ky] of [['square', 1, 1], ['wide', 3, 1], ['tall', 1, 3]]) {
  test(`a firefly flying off a ${name} window goes only once it and its bloom are wholly outside`, () => {
    for (let i = 0; i < 12; i++) {
      const home = [340 + Math.cos(i * Math.PI / 6) * 160, 320 + Math.sin(i * Math.PI / 6) * 160];
      for (const then of [merged, closed]) {
        const win = openWindow(kx, ky), [bx, by, bw, bh] = win.box, { fly, at } = play(win, home, then), { x, y, size } = fly;
        assert.ok(at && at - T0 < 4000, `${then.need} from ${home}: it goes once it's off screen, promptly: ${at && at - T0}ms`);
        assert.ok(x < bx - size || x > bx + bw + size || y < by - size || y > by + bh + size,
          `${then.need} from ${home.map(Math.round)}: removed at ${x.toFixed(0)},${y.toFixed(0)} with its ${size.toFixed(0)}-unit bloom still reaching ${bx},${by} ${bw}x${bh}`);
      }
    }
  });
}

test('a firefly is in the same spot in every window, and a merged one takes the same path, timed from when the server saw it', () => {
  // two windows that have had the firefly for different lengths of time, one hearing of the merge half a second late:
  // both draw it in the same place, circling and then flying off
  const a = play(openWindow(), [150, 320], merged, { from: 5000 }), b = play(openWindow(), [150, 320], merged, { from: 1000, late: 500 });
  assert.ok(a.lights.length > 60 && b.lights.length === a.lights.length, `both fly for a while and go together: ${a.lights.length}, ${b.lights.length} frames`);
  const circling = openWindow(), drafts = new Map([[URL, { need: 'draft', seen: 0, since: 0 }]]), other = openWindow();
  for (let i = 0; i < 300; i++) step(circling.flies, drafts, [150, 320], T0 + i * FRAME); // one window's had it 5s
  const here = step(circling.flies, drafts, [150, 320], T0 + 300 * FRAME), there = step(other.flies, drafts, [150, 320], T0 + 300 * FRAME);
  assert.ok(Math.hypot(here[0] - there[0], here[1] - there[1]) < 1e-3, `circling in the same spot: ${here} vs ${there}`);
  const skip = Math.ceil(500 / FRAME);
  for (let i = skip; i < a.lights.length; i++) {
    assert.ok(Math.hypot(a.lights[i][0] - b.lights[i][0], a.lights[i][1] - b.lights[i][1]) < 1e-3, `frame ${i}: ${a.lights[i]} vs ${b.lights[i]}`); // the lights are 32-bit
    assert.ok(Math.abs(a.lights[i][3] - b.lights[i][3]) < 1e-5, `frame ${i}: brightness`);
  }
});

test('a merged firefly near the top edge plays its whole loop before it can be removed', () => {
  // its loop dips off the top of the window and back; only the exit takes it away for good
  const win = openWindow(), { at, fly } = play(win, [340, 10], merged);
  const exit = exitAt(fly.leave.start) * 1000;
  assert.ok(at - T0 >= exit, `removed at ${at - T0}ms, before the exit starts at ${exit.toFixed(0)}ms`);
});

test('a moth leaving mid-merge does not cut the merge short or make its firefly jump', () => {
  const win = openWindow(), home = [150, 320], drafts = new Map([[URL, { need: 'draft', seen: 0, since: 0 }]]);
  for (let i = -180; i < 0; i++) step(win.flies, drafts, home, T0 + i * FRAME);
  const fly = win.flies.get(URL);
  let prev, stride, worst = 0, last;
  for (let i = 0; i < 1200; i++) {
    const now = T0 + i * FRAME, light = step(win.flies, now < T0 + 800 ? new Map([[URL, merged]]) : new Map(), home, now); // the moth goes at 0.8s
    if (!light) break;
    const next = prev && [light[0] - prev[0], light[1] - prev[1]]; // this frame's step
    if (stride && i > 40) worst = Math.max(worst, Math.hypot(next[0] - stride[0], next[1] - stride[1])); // how much it changed from the last frame's
    prev = light; stride = next; last = i;
  }
  assert.strictEqual(fly.leave.kind, 'merged', 'still a merge');
  assert.ok(last * FRAME > 1500, `it carried on to its exit: ${last * FRAME}ms`);
  assert.ok(worst < 4, `no jump: its step changed by ${worst.toFixed(1)} units in a frame`);
});

test('a reopened PR fades up from the closed colour, not the fallback blue', () => {
  const win = openWindow(), home = [150, 320], tone = c => hex(FLY[c]).map(v => v / 255);
  for (let i = -60; i < 0; i++) step(win.flies, new Map([[URL, { need: 'draft', seen: 0, since: 0 }]]), home, T0 + i * FRAME);
  for (let i = 0; i < 18; i++) step(win.flies, new Map([[URL, closed]]), home, T0 + i * FRAME); // flying off, 0.3s in
  const back = T0 + 18 * FRAME;
  step(win.flies, new Map([[URL, { need: 'draft', was: 'closed', seen: 0, since: back }]]), home, back);
  const col = [...flyLights.slice(4, 7)];
  assert.notDeepStrictEqual(tone('closed').map(v => v.toFixed(3)), tone('quiet').map(v => v.toFixed(3)), 'closed has a colour of its own');
  assert.deepStrictEqual(col.map(v => v.toFixed(3)), tone('closed').map(v => v.toFixed(3)), 'it starts from the closed colour');
});

// The merge is one continuous motion: the shake, the loop and the exit overlap, each fading out as the next fades in, both
// already moving. Over each overlap it never comes near a stop, and nowhere does its velocity jump.
test('the merge is one motion: no jump, and no rest point where the shake becomes the loop or the loop the exit', () => {
  const h = 1e-4;
  for (const d of [[1, 0], [-1, 0], [0.92, -0.38], [-0.94, 0.34], [0.6, 0.8]]) {
    const start = loopStart(d), exit = exitAt(start), blend = BLEND;
    const pos = t => leaveStep('merged', t, d, start).slice(0, 2);
    const vel = t => [pos(t + h), pos(t - h)].reduce((a, b) => a.map((v, i) => (v - b[i]) / (2 * h))), speed = t => Math.hypot(...vel(t));
    let worst = 0;
    for (let t = 0.3; t < exit + blend + 0.2; t += 0.001) worst = Math.max(worst, Math.hypot(...vel(t + 0.001).map((v, i) => v - vel(t)[i])));
    assert.ok(worst < 40, `heading ${d}: its velocity jumps by ${worst.toFixed(0)} units/s in a millisecond`);
    for (const [from, whole] of [[start, speed(start + blend)], [exit, speed(exit + blend)]]) { // each overlap against the speed of the motion taking over
      let slowest = Infinity, at;
      for (let t = from; t <= from + blend; t += 0.001) if (speed(t) < slowest) { slowest = speed(t); at = t; }
      assert.ok(slowest > whole * 0.5, `heading ${d}: over the overlap from ${from.toFixed(2)}s it slows to ${slowest.toFixed(0)} units/s at ${at.toFixed(3)}s, with ${whole.toFixed(0)} once the next motion has taken over`);
    }
  }
});

test('the dev panel\'s play merge button plays a merge on a firefly of a moth', () => {
  const lights = [], flies = new Map(), drafts = new Map([[URL, { need: 'draft', seen: 0, since: 0 }]]), now = Date.now();
  openWindow();
  step(flies, drafts, [150, 320], now); // a moth's firefly, circling
  live.moths.set('m', { flies });
  toggleDevPanel();
  const panel = mount(DevPanel, { attachTo: document.body });
  const play = [...document.querySelectorAll('button')].find(b => b.textContent === 'play merge');
  assert.ok(play, 'the dev panel has the button');
  play.click();
  for (let i = 1; i < 1200; i++) {
    const light = step(flies, drafts, [150, 320], now + i * FRAME); // the moth's PR is still a draft, as far as the server says
    if (!light) break;
    lights.push(light);
  }
  assert.ok(lights.length > 60 && lights.length < 240, `it plays and goes: ${lights.length} frames`);
  assert.ok(Math.max(...lights.map(l => l[3])) > 1.1, 'a merge flares');
  panel.unmount();
  live.moths.clear();
});

test('a session with more than 10 PRs: a merge nobody saw does not push a showing firefly out, but a showing one is kept', () => {
  openWindow();
  const pr = (i, need) => ({ url: `${URL}/${i}`, need });
  const ten = [...Array(10)].map((_, i) => pr(i, 'waiting'));
  const mm = { session: { github: ten }, home: [150, 320] };
  mothFireflies(mm, 1 / 60, 0);
  assert.strictEqual(mm.flies.size, 10, 'ten fireflies');
  // two new open PRs arrive, one PR nobody saw merges, and one of the ten merges (the server keeps merged ones at the end)
  mm.session.github = [...ten.slice(0, 9), pr(10, 'waiting'), pr(11, 'waiting'), pr(12, 'merged'), pr(9, 'merged')];
  mothFireflies(mm, 1 / 60, 0);
  assert.strictEqual([...mm.flies.values()].filter(f => f.leave?.kind === 'gone').length, 0, 'none is pushed out');
  assert.strictEqual(mm.flies.get(`${URL}/9`).leave.kind, 'merged', 'the one that was showing merges');
  assert.strictEqual(mm.flies.has(`${URL}/12`), false, 'and the one nobody saw gets none');
});

test('the fireflies circling the lantern for review requests have no hover area, while a moth\'s own PR fireflies keep theirs', async () => {
  layOut(); vi.resetModules(); // the real frame wants the page's own markup
  const [{ live }, frame, fireflies, lanterns, card] = await Promise.all(['live', 'frame', 'fireflies', 'lanterns', 'card'].map(f => import(`../src/scene/${f}.ts`)));
  lanterns.applyStyle('barrel');
  live.reviews = [{ url: URL, label: 'o/r#7', title: 'Fix it', need: 'failing', seen: 0 }];
  frame.frame(1000);
  const { x, y } = fireflies.lanternFlies.get(URL); // reaching this line proves the review firefly is on the scene
  assert.strictEqual(card.zoneAt(card.zones, x, y), null, 'hovering a review firefly shows no card');
  assert.strictEqual(card.zones.size, 0, 'and the frame made no area for it');
  const m = { key: 's', home: [340, 320], flies: new Map([['p', {}]]), zone: {} };
  frame.mothZones(m, true);
  const own = card.zoneAt(card.zones, m.fx, m.fy);
  assert.strictEqual(own?.target, m, 'a moth\'s own PR fireflies still open its card');
});

test('the lamp swarm leaves out reviews already flying on a moth, and brings one back when its session goes', () => {
  const pr = n => ({ url: `https://github.com/o/r/pull/${n}`, label: `r#${n}`, title: null, need: 'waiting' }), reviews = [pr(1), pr(2)];
  assert.deepStrictEqual(offBoard(reviews, [{ id: 's', state: 'working', subagents: [], github: [pr(1)] }], []).map(r => r.url), [pr(2).url]);
  assert.deepStrictEqual(offBoard(reviews, [], []).map(r => r.url), [pr(1).url, pr(2).url]);
});

test('the lamp swarm leaves out reviews already drifting as a stale wisp, unless that wisp\'s session is live (or stale PRs are off, as the callers pass [])', () => {
  const pr = n => ({ url: `https://github.com/o/r/pull/${n}`, label: `r#${n}`, title: null, need: 'waiting' }), reviews = [pr(1), pr(2)];
  const wisp = (n, owner) => ({ ...pr(n), updatedAt: '2026-01-01T00:00:00Z', owner });
  assert.deepStrictEqual(offBoard(reviews, [], [wisp(1)]).map(r => r.url), [pr(2).url]);
  assert.deepStrictEqual(offBoard(reviews, [], [wisp(1, { id: 'old', last: 1 })]).map(r => r.url), [pr(2).url], 'a wisp of a gone session');
  assert.deepStrictEqual(offBoard(reviews, [{ id: 'old', state: 'working', subagents: [] }], [wisp(1, { id: 'old', last: 1 })]).map(r => r.url), [pr(1).url, pr(2).url], 'its session is live again: no wisp');
});

test('each lamp firefly flies its own way, stable per URL, while a moth\'s swarm is unchanged by the variation', () => {
  const want = new Map([1, 2, 3, 4, 5, 6].map(n => [`https://github.com/o/r/pull/${n}`, { need: 'waiting', seen: 0 }])), run = vary => { const flies = new Map(); swarm(flies, want, [340, 320], [125, 170], 1 / 60, T0, vary); return flies; };
  const lamp = run(lampVary), again = run(lampVary), moth = run(), spread = f => new Set([...f.values()].map(x => x.u?.[1])).size;
  assert.strictEqual(spread(lamp), 6, 'each has its own draws');
  assert.deepStrictEqual([...lamp.values()].map(f => f.u), [...again.values()].map(f => f.u), 'the same on every run');
  assert.ok([...moth.values()].every(f => !f.u), 'a moth\'s firefly has none');
  const radii = [...lamp.values()].map(f => Math.hypot(f.x - 340, (f.y - 320) / 0.7)), plain = [...moth.values()].map(f => Math.hypot(f.x - 340, (f.y - 320) / 0.7));
  assert.ok(Math.max(...radii) - Math.min(...radii) > Math.max(...plain) - Math.min(...plain) - 1, 'a wider spread of distances');
});

test('a lamp firefly is pushed off a moth swarm, and its spread shrinks in a narrow window', () => {
  const url = 'https://github.com/o/r/pull/9', want = new Map([[url, { need: 'waiting', seen: 0 }]]);
  const at = vary => { const flies = new Map(); swarm(flies, want, [340, 320], [125, 170], 1 / 60, T0, vary); const f = flies.get(url); return [f.x, f.y, f]; };
  openWindow(1, 1);
  const [x, y, f] = at(lampVary), home = [x + 10, y], swarmMoth = { home, flies: new Map([['x', {}]]) };
  live.moths.set('m', swarmMoth);
  const [px, py] = at(lampVary);
  live.moths.delete('m');
  assert.ok(Math.hypot(px - home[0], py - home[1]) > 25, 'moved off the swarm it sat beside');
  assert.ok(f.u, 'seeded');
  openWindow(1, 1);
  const narrow = at({ ...lampVary }), wide = (openWindow(1.8, 1), at({ ...lampVary }));
  assert.notDeepStrictEqual(narrow.slice(0, 2), wide.slice(0, 2), 'the spread follows the window width');
});

test('the lamp circles review requests only while the setting is on', async () => {
  let clock = T0;
  vi.spyOn(Date, 'now').mockImplementation(() => clock);
  layOut(); vi.resetModules(); // the real frame wants the page's own markup
  const [{ live }, frame, fireflies, lanterns] = await Promise.all(['live', 'frame', 'fireflies', 'lanterns'].map(f => import(`../src/scene/${f}.ts`)));
  lanterns.applyStyle('barrel');
  live.reviews = [{ url: URL, label: 'o/r#7', title: 'Fix it', need: 'failing', seen: 0 }];
  frame.frame(1000);
  assert.ok(fireflies.lanternFlies.has(URL), 'on: the request has its firefly');
  live.reviewsOn = false;
  for (const at of [2000, 5000, 8000]) { clock = T0 + at; frame.frame(at); } // it drifts off for 2.5s
  assert.strictEqual(fireflies.lanternFlies.size, 0, 'off: the firefly is gone');
  live.reviewsOn = true;
  frame.frame(9000);
  assert.ok(fireflies.lanternFlies.has(URL), 'and back when it is switched on again');
});
