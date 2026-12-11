// Focus mode (src/scene/frame.ts, card.ts toggleFocus): the focused session's moth is the only one on the lantern. Every other
// session's moth steps back as a ghost moth (drawn by the shader, like the stale ghosts), off the lamp and not hoverable, its
// fireflies and the lamp's review fireflies as wisps, its agents as smaller ghosts; the focused one's side sessions and agents stay. Pressing
// it again, or the session ending, brings everyone back. (Escape is wiring.ts's, in main.spec.js.)
import assert from 'node:assert';
import { afterEach, test, vi } from 'vitest';
import { layOut } from './page.js';

afterEach(() => vi.restoreAllMocks());

const pr = (n, need) => ({ url: `https://github.com/o/r/pull/${n}`, label: `#${n}`, title: null, need });
const RAW = () => [
  { id: 'api', state: 'waiting', waitingSince: Date.now(), subagents: [{ id: 'a1', type: 'Explore' }], github: [pr(1, 'ready')] },
  { id: 'blog', state: 'waiting', waitingSince: Date.now(), subagents: [{ id: 'b1', type: 'Explore' }], github: [pr(2, 'failing')] },
  { id: 'side', state: 'working', parent: 'api', subagents: [] }, // api's side session
];

const load = async () => {
  layOut(); vi.resetModules();
  const [{ live }, state, frame, lanterns, fireflies, card, stale] = await Promise.all(['live', 'state', 'frame', 'lanterns', 'fireflies', 'card', 'stale'].map(f => import(`../src/scene/${f}.ts`)));
  lanterns.applyStyle('barrel');
  live.raw = RAW();
  live.reviews = [pr(3, 'draft')];
  state.sync();
  let t = 0;
  const play = seconds => { for (let i = 0; i < seconds * 60; i++) frame.frame(t += 1000 / 60); };
  play(6); // landed, fireflies flown in
  // one frame's lights that fly, by colour (hazes left out), and how many ghost wing corners it queued; the page's stand-in for
  // WebGL never draws, so nothing else clears them between frames
  const oneFrame = () => {
    live.flyLightN = 0; live.ghostWingN = 0; play(1 / 60);
    const cols = new Set();
    for (let i = 0; i < live.flyLightN; i++) {
      if (fireflies.flyLights[7 * i + 3] <= 0) continue;
      cols.add('#' + [4, 5, 6].map(k => Math.round(fireflies.flyLights[7 * i + k] * 255).toString(16).padStart(2, '0')).join('').toUpperCase());
    }
    return { cols, corners: live.ghostWingN };
  };
  const wisp = need => lanterns.mix(fireflies.FLY[need], fireflies.WISP_TINT, fireflies.WISP_WASH).toUpperCase();
  return { live, state, card, play, oneFrame, wisp, FLY: fireflies.FLY, GHOST_TRIS: stale.GHOST_TRIS };
};
// whether a colour among `cols` is within a step per channel of `col` (the shader's floats round a little differently)
const near = (cols, col) => [...cols].some(c => [1, 3, 5].every(i => Math.abs(parseInt(c.slice(i, i + 2), 16) - parseInt(col.slice(i, i + 2), 16)) <= 1));
const moth = (live, k) => live.moths.get(k);
const shown = (live, k) => moth(live, k).g.getAttribute('visibility') !== 'hidden';

test('focus mode leaves the focused moth the only one on the lantern, steps every other session back as a ghost, and lets go', async () => {
  const { live, card, play, oneFrame, GHOST_TRIS } = await load();
  assert.deepStrictEqual([moth(live, 'api').wasLanded, moth(live, 'blog').wasLanded], [true, true], 'both landed before');
  assert.strictEqual(oneFrame().corners, 0, 'and no ghost moths');
  card.toggleFocus('api');
  play(3);
  assert.strictEqual(moth(live, 'api').wasLanded, true, 'the focused one stays on the lamp');
  assert.strictEqual(moth(live, 'blog').wasLanded, false, 'the other takes off');
  assert.deepStrictEqual(['api', 'side', 'api/a1', 'blog/b1', 'blog'].map(k => shown(live, k)), [true, true, true, false, false], 'only the other session\'s moth and its agent leave the SVG: not the focused one, its side session or its agent');
  assert.strictEqual(moth(live, 'blog').thread.getAttribute('visibility'), 'hidden', 'its thread with it');
  assert.strictEqual(oneFrame().corners, 2 * 3 * 2 * GHOST_TRIS, 'they\'re ghost moths, it and its agent: two wings\' worth of corners each for the shader');
  assert.strictEqual(moth(live, 'blog').zone.off, true, 'and not hoverable');
  assert.strictEqual(moth(live, 'api').zone.off, false, 'the focused one is');
  card.toggleFocus('api');
  play(4);
  assert.deepStrictEqual([shown(live, 'blog'), moth(live, 'blog').zone.off, oneFrame().corners], [true, false, 0], 'pressed again, it comes back');
  assert.strictEqual(moth(live, 'blog').wasLanded, true, 'and lands again');
});

test('in focus mode the other session\'s fireflies and the lamp\'s review fireflies turn to wisps; the focused one\'s stay', async () => {
  const { card, play, oneFrame, wisp, FLY } = await load();
  const before = oneFrame().cols;
  assert.ok([FLY.ready, FLY.failing, FLY.draft].every(c => before.has(c)), `all three fireflies in their own colours first: ${[...before]}`);
  card.toggleFocus('api');
  play(2);
  const after = oneFrame().cols;
  assert.ok(after.has(FLY.ready), 'the focused session\'s firefly keeps its colour');
  assert.ok(!after.has(FLY.failing) && near(after, wisp('failing')), `the other session's is a wisp: ${[...after]}`);
  assert.ok(!after.has(FLY.draft) && near(after, wisp('draft')), `and so is the lamp's review firefly: ${[...after]}`);
});

test('focus mode ends with its session, and everyone comes back', async () => {
  const { live, state, card, play } = await load();
  card.toggleFocus('api');
  play(2);
  assert.strictEqual(shown(live, 'blog'), false);
  live.raw = RAW().filter(s => s.id !== 'api');
  state.sync();
  assert.strictEqual(live.focus, null, 'the focused session ended, so focus mode did');
  play(3);
  assert.deepStrictEqual([shown(live, 'blog'), moth(live, 'blog').zone.off, moth(live, 'blog').wasLanded], [true, false, true], 'the other is back, on the lamp');
});
