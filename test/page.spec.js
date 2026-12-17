// The page's pure geometry and the lantern styles: landing spots on the lantern and what each style draws and does
// (src/scene/lanterns.ts), whether it sways (src/scene/frame.ts), and the flapping wing (src/scene/scene.ts). The page's
// modules run here on test/setup.js's real markup, with the background's drawing replaced by a recorder (drawBackground)
// so drawLight's output can be read.
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, test, vi } from 'vitest';
import { layOut } from './page.js';
import { live } from '../src/scene/live';
import { $, AN, AU, EYE, FLAME_STRETCH, SIZE, WING_SIDE, WING_UP, cross, dot, facesFlame, flapWing, flightFrame, lerp3, ringHome, turned, unit, wing3d } from '../src/scene/scene';
import { HOP, STYLES, applyStyle, makeCandle, perchAt, style } from '../src/scene/lanterns';
import { FIDGET, TWIST_MAX, drawLight, fidgetSlot, mothTarget, rot, stepFlame, swayAngle, swing, swingLantern, twist } from '../src/scene/frame';
import { pencilShows } from '../src/scene/pencil';
import { drawBackground } from '../src/scene/background';

vi.mock('../src/scene/background', async importOriginal => ({ ...await importOriginal(), drawBackground: vi.fn() }));

afterEach(() => { vi.restoreAllMocks(); });
const srcOf = file => fs.readFileSync(path.join(import.meta.dirname, '..', 'src', 'scene', file), 'utf8');

// a plain window, no query string; the Moroccan's far wall counts as baked already
live.farWall = /** @type {any} */ ({});
// what drawLight last gave drawBackground
const background = () => {
  const { lastCall } = vi.mocked(drawBackground).mock;
  assert.ok(lastCall, 'drawLight reached drawBackground');
  return lastCall[0];
};

const styles = Object.keys(STYLES);
// every home for 3, 7 and 16 sessions, and the same in a window half as wide again and in one half as wide (as stretch
// puts them on screen). In the narrow one the top home's line runs nearly straight up, into the lantern's middle third.
const homes = [3, 7, 16].flatMap(n => Array.from({ length: n }, (_, i) => ringHome(i, n)))
  .flatMap(([x, y]) => [[x, y], [340 + (x - 340) * 1.5, y], [340 + (x - 340) * 0.5, y]]);
// where a moth for the session at home h lands, `along` of the way out its line on the paper
const perch = (key, home, along) => { if (style !== STYLES[key]) applyStyle(key); return perchAt(home, along); };

test('landing spots stay out of the middle third of the lantern, and on it', () => {
  for (const key of styles) for (const h of homes) for (const r of [0, 0.5, 1]) {
    const [x, y] = perch(key, h, r), out = Math.abs(x - 340) / style.body.half(y);
    assert.ok(out >= 1 / 3 - 1e-9 && out <= 1, `${key}: home ${h.map(Math.round)}, along ${r} lands ${out.toFixed(3)} of the way out`);
  }
});

// frame.ts works a landed moth's spot out afresh every frame as its home glides round, so the spot has to move smoothly
// as the home does, or a landed moth jitters. A home turned a little about where the lantern hangs stands in for one gliding.
test('a landing spot slides smoothly as its home moves, never jumping', () => {
  // the homes in windows as wide as tall or wider (in the half-width one the top home's line runs nearly straight up
  // the middle, and a swing can tip its spot over to another stretch of paper), a little way out along their lines
  for (const key of styles) for (const h of homes.filter((_, i) => i % 3 < 2)) {
    const r = 0.1;
    // the farthest the spot moves in one 200th of a degree of sway, over a 1.5 degree swing each way: a slide moves it
    // 0.07 at most (where its line grazes the edge of the paper), a jump a quarter unit or more
    applyStyle(key);
    let worst = [0, 0], prev;
    for (let i = -300; i <= 300; i++) {
      const [x, y] = perchAt(rot(h[0], h[1], -i / 200), r), d = prev ? Math.hypot(x - prev[0], y - prev[1]) : 0;
      if (d > worst[0]) worst = [d, i / 200];
      prev = [x, y];
    }
    const [d, sway] = worst;
    assert.ok(d < 0.15, `${key}: home ${h.map(Math.round)}, along ${r}: the spot jumps ${d.toFixed(3)} at ${sway} degrees`);
  }
});

test('the candle is the fourth lantern in the menu', () => {
  assert.deepStrictEqual(styles, ['barrel', 'chochin', 'moroccan', 'candle']);
  assert.strictEqual(STYLES.candle.name, 'Pillar candle');
});

// The sway turns the lantern's own layers (class lanternLayer) by a CSS transform, so WebKit turns the picture it has rather
// than drawing the lantern afresh; nothing writes a turn onto the drawing (#lantern) itself.
test('a standing lantern holds still with nothing to hang from; every hanging one sways on one, turning its layer', () => {
  assert.deepStrictEqual(styles.filter(k => STYLES[k].stands), ['candle'], 'the candle, and only the candle, stands');
  // 30 seconds of frames for each style, the clock running on from one style to the next
  let start = 0;
  const check = key => {
    applyStyle(key);
    // each frame's sway, and the turn it gives the lantern's layer
    const frames = Array.from({ length: 1800 }, (_, i) => (swingLantern(1 / 60, start + i / 60),
      [swayAngle, $('lanternLayer', SVGSVGElement).style.transform, [...document.querySelectorAll('.lanternLayer')].map(l => l instanceof SVGSVGElement && l.style.transform)]));
    const sway = frames.map(f => f[0]);
    assert.strictEqual($('lantern', SVGGElement).getAttribute('transform'), null, `${key}: the drawing itself is never turned, only its layer`);
    start += 30;
    const hang = /id="hang"/.test($('lanternIn', SVGGElement).innerHTML + $('lanternPaper', SVGGElement).innerHTML);
    if (STYLES[key].stands) {
      assert.ok(sway.every(a => a === 0), `${key} stands still`);
      assert.strictEqual($('lanternLayer', SVGSVGElement).style.transform, 'rotate(0.000deg)', `${key} is drawn unturned`);
      assert.deepStrictEqual(rot(300, 400), [300, 400], `${key}: nothing attached to it turns`);
      assert.ok(!hang, `${key} has nothing to hang from`);
    } else {
      assert.ok(sway.some(a => Math.abs(a) > 0.1), `${key} sways: at most ${Math.max(...sway.map(Math.abs))}`);
      assert.ok(Math.min(...sway) < -0.1 && Math.max(...sway) > 0.1, `${key} swings to and fro, past the middle: ${Math.min(...sway)} to ${Math.max(...sway)}`);
      const off = frames.find(([a, t, all]) => t !== `rotate(${a.toFixed(3)}deg)` || all.length !== 4 || all.some(l => l !== t));
      assert.ok(!off, `${key} is drawn turned by its sway: ${off}`);
      assert.ok(hang, `${key} hangs from a string or chain`);
    }
  };
  for (const key of styles) check(key);
  applyStyle('candle');
  check('barrel'); // switching back brings the sway and the string back
});

test('moths land on the candle\'s wax: below its rim, above its dish and within the pillar', () => {
  const P = STYLES.candle.pillar;
  for (const h of homes) for (const r of [0, 0.5, 1]) {
    const [x, y] = perch('candle', h, r);
    assert.ok(P.rim < y && y < P.dish, `home ${h.map(Math.round)}, along ${r}: y ${y} is off the wax (${P.rim} to ${P.dish})`);
    assert.ok(Math.abs(x - P.cx) <= P.r, `home ${h.map(Math.round)}, along ${r}: x ${x} is past the pillar's side`);
  }
});

// src/scene/background.ts's flameHalf (a tongue's half-width up it), run as JS: it's written in scalars, so it reads as JS once typed
const flameHalf = (() => {
  const src = srcOf('background.ts').match(/float flameHalf\(float t\) \{[\s\S]*?\n\}/);
  assert.ok(src, 'background.ts has flameHalf');
  return new Function(src[0].replace('float flameHalf(float t)', 'return t =>').replace(/\bfloat /g, 'let ').replace(/\b(sqrt|pow)\(/g, 'Math.$1('))();
})();
test('a moth landed on the candle, of any size and in any pose, stays clear of the flame at its fullest, at the top of a hop too', () => {
  const [fx, fy, k] = STYLES.candle.flame, clear = 10, tallest = 96 * FLAME_STRETCH;
  // the outer tongue's outline at full size, as background.ts FLAME draws it: at its tallest, leaning as far as
  // stepFlame lets it either way, its middle bent and swollen by the most turbulence a gust and a moth give at full size
  const turb = 4, flame = new Map();
  for (const lean of [-0.6 * tallest, 0, 0.6 * tallest]) for (let t = -0.5; t <= 1; t += 0.005) {
    if (!(flameHalf(t) > 0)) continue; // none of the tongue there
    const mid = 4 * t * (1 - t), bend = lean * Math.max(0, t) ** 1.6, half = 0.72 * 34 * (1 + 0.12 * turb * mid) * flameHalf(t);
    for (const side of [-1, 1]) for (const wander of [-1, 1]) {
      const x = fx + (bend + wander * turb * mid * 3.3 + side * half) * k, y = fy - t * tallest * k;
      flame.set(`${Math.round(x)},${Math.round(y)}`, [x, y]); // one point a unit, enough to measure a 10-unit gap by
    }
  }
  const tongue = [...flame.values()];
  // a landed moth's wings as mothWings poses them: standing out along the surface's normal, the body up along it turned by
  // its landing jitter, from nearly shut to a breath's widest
  let nearest = Infinity;
  for (const h of homes) for (const r of [0, 0.5, 1]) {
    const [px, py, n0] = perch('candle', h, r);
    for (const jitter of [-15, 0, 15]) for (const open of [0.05, 0.5, 0.91]) {
      const t0 = unit([n0[1] * n0[0], n0[1] * n0[1] - 1, n0[1] * n0[2]]), T = unit(lerp3(t0, cross(n0, t0), Math.tan(jitter * Math.PI / 180)));
      const N = unit(lerp3(n0, T, -dot(n0, T)));
      for (const pts of [wing3d(WING_UP, T, N, open), wing3d(WING_SIDE, T, N, open)]) for (const size of Object.values(SIZE)) for (const [wx, wy] of pts) {
        for (const lift of [0, HOP]) for (const [x, y] of tongue) nearest = Math.min(nearest, Math.hypot(px + wx * size - x, py - lift + wy * size - y));
      }
    }
  }
  assert.ok(nearest >= clear, `a wing tip comes within ${nearest.toFixed(1)} of the flame, under the ${clear} kept clear`);
});

test('a restless landed moth hops HOP off its spot', () => {
  // waiting 20 minutes, the wall clock stopped 0.8s into its next hop, where it peaks, measured from the spot it lifts off
  const ws = 1.8e12;
  let n = Math.floor((ws + 20 * 60000) / 1000 / FIDGET.slot);
  while (fidgetSlot('hopper', n, ws).kind !== 'hop') n++;
  const peak = fidgetSlot('hopper', n, ws).start + FIDGET.hop / 2;
  applyStyle('candle');
  const hopper = { key: 'hopper', size: 1.4, x: 340, y: 300, home: [150, 170], wasLanded: true, hopSlot: -1,
    session: { id: 'hopper', state: 'waiting', waitingSince: ws }, along: 0.5 };
  vi.spyOn(Date, 'now').mockReturnValue(peak * 1000);
  const { ty } = mothTarget('hopper', hopper, 1 / 60, 10.8), rest = rot(hopper.perch[0], hopper.perch[1])[1] + 6 * hopper.size; // the spot it lifted off
  assert.strictEqual(hopper.fidget, 'hop');
  assert.ok(Math.abs(rest - ty - HOP) < 1e-9, `it rises ${rest - ty}, not ${HOP}`);
});

test('the candle shades the room below its rim, and nothing above its flame', () => {
  const c = STYLES.candle, P = c.pillar;
  assert.deepStrictEqual([...c.holder], [P.rim, P.r], 'the fan below is set by the rim, the widest thing under the flame');
  assert.ok(c.light[1] < c.holder[0], 'the light sits above the rim, so the fan opens downward');
  assert.strictEqual(c.caps, undefined, 'no caps: nothing above the flame');
  assert.strictEqual(c.dim, undefined, 'the flame is bare');
  assert.ok(!/class="band"/.test(c.back + c.front), 'no solid bands');
});

test('the Moroccan\'s flame, burner cup and light sit between its front and far wall as it twists', () => {
  applyStyle('moroccan');
  assert.match($('lanternIn', SVGGElement).innerHTML, /<g id="inside">[\s\S]*id="sparks"[\s\S]*M334 399h12[\s\S]*<\/g>/, 'the flame\'s sparks and the burner cup are in #inside');
  for (let i = 0; i < 600; i++) swingLantern(1 / 60, 40 + i / 60);
  drawLight(1 / 60, 50, stepFlame(1 / 60, 50, { size: 0.8, pulse: 1 }));
  const v = background(), wall = v.farWall.slide; // the far wall's texture is sampled at -slide, so it moves +slide
  assert.match(srcOf('background.ts'), /vUv \+ \(warp - vec2\(uSlide, 0\.0\)\)/);
  assert.ok(Math.abs(twist) > 5 && Math.abs(wall) > 1, `a big twist: ${twist}, sliding the far wall ${wall}`);
  const inside = +$('inside', SVGGElement).getAttribute('transform').match(/^translate\((\S+) 0\)$/)[1];
  // the light and the shader's flame (its base), turned back into the lantern's own frame, slid along with the cup
  const light = rot(...v.lightC, -swayAngle)[0] - style.light[0], flame = rot(...v.flame.slice(0, 2), -swayAngle)[0] - style.flame[0];
  for (const [what, x] of [['the cup and sparks', inside], ['flame', flame], ['light', light]]) {
    assert.ok(Math.min(0, wall) < x && x < Math.max(0, wall), `${what} slides ${x}, between the front (0) and the far wall (${wall})`);
    assert.ok(Math.abs(x - wall / 2) < 0.01, `${what} sits half way: ${x} of ${wall}`);
  }
  // the lower shadow comes from the drop's tip alone: a thin fan that closes to a point below it, and (in the shader, turned by
  // uSway like the paper lanterns' caps) swings with the lantern
  const [top, bottom, tip, taper] = v.caps;
  assert.ok(top === 0 && bottom > 0 && bottom < 0.05, `a thin fan under the light: ${bottom}`);
  assert.strictEqual(tip, style.holder[0] - style.light[1], 'the fan keeps its full width down to the tip');
  assert.ok(taper > 0 && taper === style.taper, 'and closes to a point that far below it');
  assert.match(srcOf('background.ts'), /uCaps\.w > 0\.0 \? max\(1\.0 - max\(lq\.y - uCaps\.z, 0\.0\) \/ uCaps\.w, 0\.02\)/, 'the shader narrows the fan from the tip, not from the light');
  assert.ok(Math.abs(v.sway) > 0.01, 'the fan is turned by the sway');
  // the fan's axis, as the shader turns it (q = p - uCapsC, by uSway), runs through the drop's tip and on down the lantern's
  // own axis, though the light itself has slid aside with the twist (above): its shadow swings with the lantern
  assert.match(srcOf('background.ts'), /vec2 q = p - uCapsC, lq = vec2\(q\.x \* cos\(uSway\) \+ q\.y \* sin\(uSway\)/);
  for (const y of [style.holder[0], style.holder[0] + style.taper]) {
    const [px, py] = rot(style.light[0], y), qx = px - v.capsC[0], qy = py - v.capsC[1];
    const across = qx * Math.cos(v.sway) + qy * Math.sin(v.sway);
    assert.ok(Math.abs(across) < 1e-9, `the fan's axis passes ${across} beside the lantern's at ${y}`);
  }
  // the finial dangling from the tip: the fan's edge on its side moves out to cover it, the other edge stays (the shader's own
  // lines, run as JS, with the dangle on and off, at a depth below the tip)
  const dangleSrc = srcOf('background.ts').match(/float wrap = ([^\n]*?);\n[^\n]*\n[^\n]*\n\s*float off = ([^\n]*?), ax = ([^\n]*?);\n/);
  assert.ok(dangleSrc, 'background.ts widens the fan toward the finial');
  const reach = (x, y, dangle) => new Function('lqx', 'lqy', 'uDangle', 'uCaps', 'abs', 'max', 'min', 'sin', `const wrap = ${dangleSrc[1]}, off = ${dangleSrc[2]}, ax = ${dangleSrc[3]}; return ax;`.replace(/lq\.x/g, 'lqx').replace(/lq\.y/g, 'lqy').replace(/uCaps\.([zw])/g, (_, c) => `uCaps[${c === 'z' ? 2 : 3}]`))(x, y, dangle, v.caps, Math.abs, Math.max, Math.min, Math.sin);
  const depth = tip + taper / 2, a = 0.05;
  assert.ok(Math.abs(v.dangle) > 0, 'the finial is dangling in this frame');
  assert.strictEqual(reach(20, depth, 0), 20, 'at rest the fan is as the tip gives it');
  const side = Math.sign(-a);
  assert.ok(reach(side * 20, depth, a) < 20 - 0.5, 'the edge on the finial\'s side moves out');
  assert.strictEqual(reach(-side * 20, depth, a), 20, 'the other edge stays');
  for (const s of [1, -1]) assert.ok(reach(s * 20, tip + taper + 100, a) > 20 - 0.2, 'past where the fan closes the dangle adds no width');
  // the shadow starts at the tip and is all penumbra, wide and faint (the shader's own lines, as JS, with its TIP_SOFT)
  const tipSoft = Number(srcOf('background.ts').match(/const float TIP_SOFT = ([\d.]+);/)?.[1]);
  assert.ok(tipSoft > 0, 'background.ts declares TIP_SOFT');
  const edgeSrc = srcOf('background.ts').match(/float capR = ([^\n]*?), slope[^\n]*\n\s*float soft = ([^\n]*?);\n/);
  assert.ok(edgeSrc, 'background.ts starts the fan at the tip');
  const edge = (y, caps) => new Function('lqy', 'uCaps', 'max', 'TIP_SOFT', `const wrap = uCaps[3] > 0 ? max(1 - max(lqy - uCaps[2], 0) / uCaps[3], 0.02) : 1, capR = ${edgeSrc[1]}, soft = ${edgeSrc[2]}; return [capR, soft];`
    .replace(/lq\.y/g, 'lqy').replace(/uCaps\.([xyzw])/g, (_, c) => `uCaps[${'xyzw'.indexOf(c)}]`).replace(/(\d)\.0\b/g, '$1'))(y, caps, Math.max, tipSoft);
  assert.strictEqual(edge(tip - 1, v.caps)[0], 0, 'nothing above the tip casts');
  assert.strictEqual(edge(tip, v.caps)[1], tipSoft, 'a tip\'s shadow is soft from the tip on');
  assert.strictEqual(edge(tip + taper * 0.9, v.caps)[1], tipSoft, 'and stays soft as it closes');
  assert.deepStrictEqual(edge(30, [0.3, 0.4, 0, 0]), [0.4, 0.05], 'a paper cap\'s fan runs from its light, its edge soft all the way');
  applyStyle('barrel'); swingLantern(1 / 60, 50);
  drawLight(1 / 60, 50, stepFlame(1 / 60, 50, { size: 0.8, pulse: 1 }));
  assert.strictEqual(background().caps[3], 0, 'a paper lantern\'s caps keep their full-width fans');
  assert.deepStrictEqual(background().capsC, background().lightC, 'a paper lantern\'s fans spread from its light, which doesn\'t slide');
  assert.strictEqual($('inside', SVGGElement).getAttribute('transform'), 'translate(0.00 0)', 'without a far wall nothing slides');
});

// background.ts's rimShade, run as JS on drawLight's uniforms: it's written in scalars, so it reads as JS once typed
const rimShadeFrom = ({ flame: [fx, fy, tx, ty], rim: [x, y, z] }) => {
  const src = srcOf('background.ts').match(/float rimShade\(float px, float py\) \{[\s\S]*?\n\}/);
  assert.ok(src, 'background.ts has rimShade');
  const js = src[0].replace('float rimShade(float px, float py)', 'return (px, py) =>').replace(/\bfloat /g, 'let ').replace(/\b(min|max|abs)\(/g, 'Math.$1(');
  const smoothstep = (a, b, v) => { const t = Math.min(1, Math.max(0, (v - a) / (b - a))); return t * t * (3 - 2 * t); };
  return new Function('uFlame', 'uRim', 'smoothstep', js)({ x: fx, y: fy, z: tx, w: ty }, { x, y, z }, smoothstep);
};
test('the candle\'s rim shades the room below from its corners: lit outside the flame\'s base line, dark inside its tip line', () => {
  for (const key of styles) {
    applyStyle(key); swingLantern(1 / 60, 0.5);
    drawLight(1 / 60, 0.5, stepFlame(1 / 60, 0.5, { size: 0.8, pulse: 1 }));
    if (key !== 'candle') { assert.deepStrictEqual([...background().rim], [0, 0, 0], `${key}: no rim shadow`); continue; }
    const v = background(), [bx, by, tx, ty] = v.flame, [cx, half, rimY] = v.rim, shade = rimShadeFrom(v);
    assert.deepStrictEqual([cx, half, rimY], [...[STYLES.candle.pillar.cx, STYLES.candle.pillar.r, STYLES.candle.pillar.rim]], 'the pillar\'s rim');
    assert.ok(ty < by - 40, 'the live tip stands well above the base');
    // along each corner's two lines, 200 below the rim, nudged one unit either side
    for (const side of [-1, 1]) {
      const kx = cx + side * half, along = (fx, fy) => kx + (kx - fx) * 200 / (rimY - fy), y = rimY + 200, base = along(bx, by), tip = along(tx, ty);
      assert.ok(side * (base - tip) > 0, 'the base line runs outside the tip line');
      assert.strictEqual(shade(base + side, y), 0, `side ${side}: just outside the base line is lit`);
      assert.ok(shade(base - side, y) > 0, `side ${side}: just inside the base line some shade starts`);
      assert.ok(shade(tip - side, y) === 1, `side ${side}: just inside the tip line is in full shadow (${shade(tip - side, y)})`);
      assert.ok(shade(tip + side, y) < 1, `side ${side}: just outside the tip line some light gets in`);
      const mid = shade(along((bx + tx) / 2, (by + ty) / 2), y); // the line through the flame's middle: half of it hidden
      assert.ok(Math.abs(mid - 0.5) < 1e-6, `side ${side}: on the line from the flame's middle, half shaded (${mid})`);
      assert.strictEqual(shade(kx + side * 300, rimY - 1), 0, `side ${side}: above the rim is lit`);
    }
  }
  // a still, upright flame shades both sides alike, and a taller one turns the tip line out and widens the fade
  const still = { flame: [340, 273, 340, 200], rim: [340, 50, 275] }, tall = { flame: [340, 273, 340, 150], rim: [340, 50, 275] };
  for (const [x, y] of [[420, 300], [500, 400], [600, 500], [395, 290]]) assert.strictEqual(rimShadeFrom(still)(x, y), rimShadeFrom(still)(680 - x, y), `(${x}, ${y}) mirrored`);
  assert.ok(rimShadeFrom(tall)(500, 400) < rimShadeFrom(still)(500, 400), 'a taller flame lights more of the fade');
  // one solid shadow under the rim, whichever way the flame leans: no light down the middle
  for (const lean of [-12, 0, 12]) for (const [x, y] of [[340, 280], [340, 600], [289, 900], [391, 900], [395, 2000]])
    assert.strictEqual(rimShadeFrom({ flame: [340, 273, 340 + lean, 200], rim: [340, 50, 275] })(x, y), 1, `lean ${lean}: (${x}, ${y}) under the rim is dark`);
});

// The candle drawn at its pillar's numbers and at untidy ones, and the wax drawn there.
test('the candle\'s wax is drawn where its pillar\'s numbers put it', () => {
  for (const [r, rim] of [[50, 275], [61, 247]]) {
    const at = `r ${r}, rim ${rim}`, { back, front, pillar: P, lacquer: { side } } = makeCandle({ r, rim });
    const near = (a, b, what) => assert.ok(Math.abs(a - b) < 0.01, `${at}: ${what} at ${a}, not ${b}`);
    // the pillar's outline, every point it passes through M, Q, L, V and H
    const pts = [];
    for (const [, cmd, args] of back.match(/<clipPath id="cdWax"><path d="([^"]+)"/)[1].matchAll(/([MQLVHZ])([^MQLVHZ]*)/g)) {
      const v = args.trim().split(/[\s,]+/).filter(Boolean).map(Number), [x, y] = pts[pts.length - 1] || [];
      if (cmd === 'V') pts.push(...v.map(b => [x, b])); else if (cmd === 'H') pts.push(...v.map(a => [a, y]));
      else for (let i = 0; i + 1 < v.length; i += 2) pts.push([v[i], v[i + 1]]);
    }
    const xs = pts.map(p => p[0]), ys = pts.map(p => p[1]);
    near(Math.min(...xs), P.cx - r, 'its left side'); near(Math.max(...xs), P.cx + r, 'its right side');
    near(Math.max(...ys), P.bottom, 'its bottom');
    const foot = pts.filter(p => p[1] === P.bottom).map(p => p[0]);
    near(Math.min(...foot), P.cx - r, 'its bottom left corner'); near(Math.max(...foot), P.cx + r, 'its bottom right corner');
    const crown = Math.min(...ys);
    assert.ok(rim - 3 < crown && crown <= rim, `${at}: its crown tops out at ${crown}, off the rim`);
    // every drip runs down from the rim, its middle on the pillar
    const drips = [...back.match(/<clipPath id="cdDrips"><path d="([^"]+)"/)[1].matchAll(/M([\d.]+) ([\d.]+)V[\d.]+A[\d.]+ [\d.]+ 0 1 0 ([\d.]+)/g)];
    assert.ok(drips.length >= 6, `${at}: the drips`);
    for (const [, x0, y, x1] of drips) {
      assert.strictEqual(+y, rim, `${at}: a drip starts at ${y}, off the rim`);
      assert.ok(Math.abs((+x0 + +x1) / 2 - P.cx) <= r, `${at}: a drip at ${x0} to ${x1}, off the pillar`);
    }
    // the dark side from K.side of the way out to past the edge, and the glow over the whole pillar under the rim
    const dark = back.match(/<rect x="([\d.]+)" y="([\d.]+)" width="([\d.]+)"[^>]*clip-path="url\(#cdWax\)"/).slice(1).map(Number);
    near(dark[0], P.cx + side * r, 'the dark side');
    assert.ok(dark[0] + dark[2] >= P.cx + r && dark[1] <= crown, `${at}: the dark side [${dark}] misses the pillar's edge or crown`);
    const glow = back.match(/<rect id="paperGlow" x="([\d.]+)" y="([\d.]+)" width="([\d.]+)"/).slice(1).map(Number);
    assert.ok(glow[0] <= P.cx - r && glow[0] + glow[2] >= P.cx + r && glow[1] <= crown, `${at}: the glow [${glow}] misses the pillar`);
    // the notch the main drip spilled from sits on the rim, over a drip
    const notch = back.match(/class="paperLit" d="([^"]+)"/)[1].match(/[\d.]+/g).map(Number);
    notch.forEach((v, i) => assert.ok(i % 2 ? Math.abs(v - rim) < 4 : Math.abs(v - P.cx) < r, `${at}: the notch's ${v}, off the rim`));
    const mid = (notch[0] + notch[notch.length - 2]) / 2;
    assert.ok(drips.some(([, x0, , x1]) => Math.abs((+x0 + +x1) / 2 - mid) < 0.01), `${at}: the notch at ${mid} is over no drip`);
    // the wick stands in the crown's middle
    assert.ok(front.startsWith(`<path d="M${P.cx} ${rim}V`), `${at}: the wick starts at ${front.slice(9, 25)}`);
  }
});

// The candlestick at its real numbers, at untidy ones (the pillar's rim and its stem's height) and with its drawing's neck
// moved: its bronze parts stack from the pan down to the slab, each meeting the next, flush where they're meant to be.
test('the candlestick\'s parts stack from the pan down to the slab as drawn, its stem as tall as asked, wherever the pillar and stem put them', () => {
  for (const [at, dims] of [['as it is', {}], ['rim 263.5, stem 47.3', { rim: 263.5, stem: 47.3 }], ['the drawing\'s neck at 461.5', { neck: 461.5 }]]) {
    const { back: svg, pillar: { dish, rim }, pedestal: P, drawn: D, stem: STEM } = makeCandle(dims);
    for (const [k, v] of Object.entries(dims)) assert.strictEqual({ rim, stem: STEM, neck: D.neck }[k], v, `${at}: drawn at ${k} ${v}`);
    // each turned part's profile ends, top to bottom (lanterns.ts turned): its top and bottom, and its half-width at each
    const parts = ['cdBowl', 'cdNeck', 'cdStemRing', 'cdBaluster', 'cdCollar', 'cdFoot', 'cdBase'].map(id => {
      const pts = [...svg.match(new RegExp(`<path id="${id}" d="M([^Q]+)Q`))[1].matchAll(/([\d.]+) ([\d.]+)/g)].map(m => [340 - +m[1], +m[2]]);
      return { id, top: pts[0][1], topHalf: pts[0][0], bottom: pts[pts.length - 1][1], bottomHalf: pts[pts.length - 1][0] };
    });
    const [, cy, ry] = svg.match(/<ellipse id="cdKnop" cx="[\d.]+" cy="([\d.]+)" rx="[\d.]+" ry="([\d.]+)"/).map(Number);
    parts.splice(2, 0, { id: 'knop', top: cy - ry, topHalf: 0, bottom: cy + ry, bottomHalf: 0 }); // a round knop: it meets at a point
    assert.ok(Math.abs(parts[0].top - dish) < 0.01, `${at}: the bowl hangs from the pan's rim`);
    for (let i = 1; i < parts.length; i++) {
      const [a, b] = [parts[i - 1], parts[i]];
      assert.ok(Math.abs(b.top - a.bottom) < 0.02, `${at}: ${b.id} starts ${(b.top - a.bottom).toFixed(3)} below ${a.id}: a gap or an overlap`);
      const wide = Math.max(a.bottomHalf, b.topHalf), narrow = Math.min(a.bottomHalf, b.topHalf);
      if (narrow > 0 && wide / narrow < 1.5) assert.ok(wide - narrow < 0.02, `${at}: ${a.id} (${a.bottomHalf}) and ${b.id} (${b.topHalf}) nearly meet in width, so should be flush`);
    }
    // the foot's band sinks 2 into the slab, as drawn (551 on a slab at 549)
    const base = parts[parts.length - 1].bottom;
    assert.ok(Math.abs(base - P.top - 2) < 0.02, `${at}: the foot's band ends ${base - P.top} past the slab's top`);
    // the stem, from the neck's band down to the lower collar
    const stem = parts[4].bottom - dish - (D.neck - D.dish);
    assert.ok(Math.abs(stem - STEM) < 0.02, `${at}: the stem is ${stem} tall, not ${STEM}`);
  }
});

test('the candle stands on a round marble pedestal, every rim one true ellipse at its top\'s tilt, with no floor under it', () => {
  const c = STYLES.candle, P = c.pedestal, bow = c.lacquer.bow, svg = c.back + c.front;
  const ellipses = [...svg.matchAll(/<ellipse\b[^>]*>/g)].map(([e]) => Object.fromEntries(['cy', 'rx', 'ry'].map(k => [k, +e.match(new RegExp(`\\b${k}="([\\d.]+)"`))[1]])));
  assert.ok(ellipses.some(e => e.cy === P.top && e.rx === P.r), `the slab's top, ${P.r} wide at ${P.top}`);
  for (const e of ellipses.filter(e => e.cy >= P.top - 10)) {
    assert.ok(e.cy <= P.top, `an ellipse at ${e.cy}, below the slab's top: a floor under it`);
    assert.ok(Math.abs(e.ry - e.rx * bow(P.top) / 2) < 0.01, `the ellipse ${e.rx} wide at ${e.cy} is ${e.ry} deep, not ${e.rx * bow(P.top) / 2}`);
  }
  // the column keeps going down into a tall window, below the 600-high view's bottom at 620
  const lowest = Math.max(...[...svg.matchAll(/V([\d.]+)/g)].map(m => +m[1]));
  assert.ok(lowest >= 700, `the column stops at ${lowest}`);
  // the slab's side, P.depth deep under its top, its bottom rim's front the same true ellipse
  const ry = +(P.r * bow(P.top) / 2).toFixed(2);
  assert.ok(svg.includes(`M${340 - P.r} ${P.top}V${P.top + P.depth}A${P.r} ${ry} 0 0 0 ${340 + P.r} ${P.top + P.depth}V${P.top}Z`), `the slab's side, ${P.depth} deep under its top`);
  // the candlestick's foot, its base ring, stands on the slab's top, neither floating over it nor sunk in
  const [, x, , bottom] = svg.match(/<path id="cdBase" d="M([\d.]+) ([\d.]+)L[\d.]+ ([\d.]+)Q/).map(Number), half = 340 - x;
  assert.ok(Math.abs(bottom - P.top) <= 3 && half < P.r, `the foot ends at ${bottom}, ${half} either side, on a slab at ${P.top}`);
});

test('the candle\'s wax under the rim takes the flame\'s colour', () => {
  const c = STYLES.candle, svg = c.back + c.front;
  const glow = svg.match(/<\w+\b[^>]*\bid="paperGlow"[^>]*>/);
  assert.ok(glow, 'a #paperGlow band');
  const grad = glow[0].match(/fill="url\(#([\w-]+)\)"/);
  assert.ok(grad, `filled by a gradient: ${glow[0]}`);
  const body = svg.match(new RegExp(`<(linear|radial)Gradient\\b[^>]*\\bid="${grad[1]}"[^>]*>([\\s\\S]*?)</\\1Gradient>`));
  assert.ok(body, `#${grad[1]} is defined in the markup`);
  const stops = body[2].match(/<stop\b[^>]*>/g) || [];
  assert.ok(stops.length > 1 && stops.every(t => /class="paperStop"/.test(t)), `its stops take the flame's colour: ${stops}`);
  assert.strictEqual((svg.match(/class="paperLit"/g) || []).length, 1, 'one patch lit by the flame');
});

// flapWing became a view onto the one 3D wing model (wing3d); in flight it has to draw exactly what the old
// closed-form version did.
const oldFlap = (pts, lift, sweep, roll) => pts.map(([x, y]) => {
  const a = x * AU[0] + y * AU[1], r = x * AN[0] + y * AN[1];
  const z = Math.abs(r) * Math.sin(lift), r2 = r * Math.cos(lift), a2 = a + sweep * z;
  const side = r2 * Math.cos(roll) + z * Math.sin(roll), depth = z * Math.cos(roll) - r2 * Math.sin(roll), k = EYE / (EYE - depth);
  return [(a2 * AU[0] + side * AN[0]) * k, (a2 * AU[1] + side * AN[1]) * k];
});

test('flapWing matches the old closed-form flap', () => {
  for (const [name, wing] of [['WING_UP', WING_UP], ['WING_SIDE', WING_SIDE]]) for (const lift of [0, 0.4, 1.2, -0.3]) for (const sweep of [0, 0.3]) for (const roll of [0, 0.5, -1.4]) {
    const now = flapWing(wing, lift, sweep, roll), was = oldFlap(wing, lift, sweep, roll);
    now.forEach(([x, y], i) => assert.ok(Math.hypot(x - was[i][0], y - was[i][1]) < 1e-9,
      `${name} lift ${lift} sweep ${sweep} roll ${roll}: point ${i} is at ${x},${y}, was ${was[i]}`));
  }
});

test('a wing faces the flame on the side its lit face turns to', () => {
  // seen from above, a wing spread flat faces the viewer, so it's lit from in front of the screen whatever the flame's
  // direction in the plane; tipped up on its edge toward the flame its seen face points away from it
  const flat = wing3d(WING_SIDE, [AU[0], AU[1], 0], [0, 0, 1], Math.PI / 2 - 0.3).normal;
  assert.ok(flat[2] > 0.9, `a spread wing faces the viewer: ${flat.map(v => v.toFixed(2))}`);
  const up = wing3d(WING_SIDE, [AU[0], AU[1], 0], [0, 0, 1], 0.4).normal;
  const lift = [AN[0], AN[1]]; // the side WING_SIDE spreads to
  assert.strictEqual(facesFlame(up, lift[0], lift[1]), 0, 'the flame on the side the wing opens to is behind its seen face');
  assert.strictEqual(facesFlame(up, -lift[0], -lift[1]), 1, 'the flame across the body lights its seen face');
});

// A moth flying left is the mirror image of one flying right, at every roll and point in its wingbeat: same shape, x
// flipped, its back still the same way up, its wings swelling toward the viewer as they lift, and each wing lit the same
// by a flame mirrored with it.
test('a moth facing left is the mirror of one facing right, still the right way up', () => {
  const mirror = ([x, y, z]) => [-x, y, z], fmt = v => v.map(c => c.toFixed(2)).join(', ');
  for (const roll of [0, 0.6, -0.6, -1.4, 1.4]) { // first the way up: its back (N) as far up or down the screen either way
    const right = flightFrame(roll), left = turned(right, Math.PI);
    assert.ok(Math.abs(left.N[1] - right.N[1]) < 1e-9, `roll ${roll}: facing left its back points ${fmt(left.N)}, facing right ${fmt(right.N)}`);
  }
  for (const roll of [0, 0.6, -0.6, -1.4, 1.4]) for (const lift of [-0.3, 0.4, 1.2]) for (const [name, wing] of [['WING_UP', WING_UP], ['WING_SIDE', WING_SIDE]]) {
    const right = flightFrame(roll), left = turned(right, Math.PI), at = `${name} roll ${roll} lift ${lift}`;
    for (const [v, was] of [[left.T, right.T], [left.N, right.N]]) assert.ok(Math.hypot(...v.map((c, i) => c - mirror(was)[i])) < 1e-9, `${at}: ${v} is the mirror of ${was}`);
    const r = wing3d(wing, right.T, right.N, Math.PI / 2 - lift, 0.2), l = wing3d(wing, left.T, left.N, Math.PI / 2 - lift, 0.2, left.B);
    r.forEach(([x, y], i) => assert.ok(Math.hypot(l[i][0] + x, l[i][1] - y) < 1e-9, `${at}: point ${i} is at ${l[i]}, the mirror of ${x},${y}`));
    assert.ok(Math.abs(l.depth - r.depth) < 1e-9, `${at}: as near the viewer (${l.depth} against ${r.depth})`);
    for (const [dx, dy] of [[20, -40], [-30, 10], [5, 60]]) assert.strictEqual(facesFlame(l.normal, -dx, dy), facesFlame(r.normal, dx, dy), `${at}: lit the same by a flame at ${-dx},${dy}`);
  }
});

test('the candle\'s vine comes from its seed and the length of its trunk alone: a taller window shows more of the same vine', async () => {
  const { top, split, anchor } = STYLES.candle.pedestal, at = bottom => STYLES.candle.column(bottom);
  // every point the vine and column draw from just over the slab down to `below`, as "x y" pairs, in drawing order
  const pts = (svg, below) => [...svg.matchAll(/(-?\d+(?:\.\d+)?)[ ,](-?\d+(?:\.\d+)?)/g)].filter(m => +m[2] > top - 60 && +m[2] < below).map(m => `${m[1]} ${m[2]}`);
  const leaves = (svg, from, to) => [...svg.matchAll(/class="cdLeaf" data-at="[\d.]+ ([\d.]+)"/g)].filter(m => +m[1] > from && +m[1] < to).length;
  const bottoms = [anchor + 20, anchor + 400, anchor + 1200], svgs = bottoms.map(at);
  assert.strictEqual(at(bottoms[1]), svgs[1], 'drawn twice at one height, the same');
  layOut(); vi.resetModules(); // another load of the page
  const again = await import('../src/scene/lanterns');
  assert.notStrictEqual(again.STYLES, STYLES, 'a fresh set of modules');
  assert.strictEqual(again.STYLES.candle.column(bottoms[1]), svgs[1], 'another load draws the same vine');
  assert.ok(pts(svgs[0], anchor).length > 400, `the vine above the anchor is drawn: ${pts(svgs[0], anchor).length} points`);
  assert.ok(leaves(svgs[0], split, anchor) >= 6, `shoots off the trunk between the split and the anchor: ${leaves(svgs[0], split, anchor)}`);
  assert.ok(leaves(svgs[0], top - 60, anchor) >= 20, `leaves on the vine above the anchor: ${leaves(svgs[0], top - 60, anchor)}`);
  assert.ok((svgs[0].match(/href="#cdGrape\d"/g) || []).length >= 40, 'bunches on the branches');
  assert.ok(leaves(svgs[2], anchor, bottoms[2]) >= 6, `and on down the trunk below it: ${leaves(svgs[2], anchor, bottoms[2])}`);
  // over the stretch two heights share (less a shoot's reach, as a shoot shows once its whole stretch of trunk does)
  for (const [i, j] of [[0, 1], [0, 2], [1, 2]]) {
    const shared = bottoms[i] - 120;
    assert.deepStrictEqual(pts(svgs[j], shared), pts(svgs[i], shared), `the same vine down to ${shared} at ${bottoms[i]} and ${bottoms[j]} high`);
  }
  assert.ok(svgs[2].length > svgs[1].length && svgs[1].length > svgs[0].length, 'a taller window draws more trunk below');
  // a window too short to show the split, or the anchor, still draws all the vine above it
  for (const bottom of [split - 50, anchor - 50]) {
    const svg = at(bottom);
    assert.ok(/<g id="cdTrunk">(?:<path [^>]*\/>)*?<path d="M[^"]+Z" fill="#5B5129"\/>/.test(svg), `the trunk is drawn, the window's bottom at ${bottom}`);
    assert.deepStrictEqual(pts(svg, anchor), pts(svgs[1], anchor), `the vine above the anchor, the window's bottom at ${bottom}`);
  }
});

test('every bunch of grapes hangs from a stalk on one of the vine\'s limbs, the bunch below it', () => {
  const P = STYLES.candle.pedestal, svg = STYLES.candle.back + STYLES.candle.column(P.anchor + 900);
  // the limbs: their filled outlines (lanterns.ts limb), as polygons
  const limbs = [...svg.matchAll(/<path d="M([^"]+)Z" fill="#5B5129"\/>/g)].map(m => m[1].split('L').map(p => p.split(' ').map(Number)));
  const inside = ([x, y], poly) => poly.reduce((c, [x1, y1], i) => { const [x2, y2] = poly[(i + 1) % poly.length]; return (y1 > y) !== (y2 > y) && x < x1 + (y - y1) * (x2 - x1) / (y2 - y1) ? !c : c; }, false);
  // each bunch (lanterns.ts cluster): its stalk, from where it grows, then its grapes
  const bunches = [...svg.matchAll(/<path d="M(-?[\d.]+) (-?[\d.]+)Q[^"]*" fill="none" stroke="#1F1A0C" stroke-width="2.2"[^>]*\/><path[^>]*\/>((?:<use href="#cdGrape\d"[^>]*\/>)+)/g)]
    .map(m => ({ at: [+m[1], +m[2]], grapes: [...m[3].matchAll(/x="(-?[\d.]+)" y="(-?[\d.]+)"/g)].map(g => [+g[1], +g[2]]) }));
  const hanging = bunches.filter(b => !(b.at[0] === 400 && b.at[1] === P.top - 8)); // but the one lying on the slab by the foot, as asked
  assert.ok(hanging.length >= 6, `the bunches found: ${hanging.length}`);
  for (const { at, grapes } of hanging) {
    assert.ok(limbs.some(poly => inside(at, poly)), `the bunch at ${at} grows from a limb`);
    assert.ok(grapes.reduce((t, g) => t + g[1], 0) / grapes.length > at[1] + 8, `the bunch at ${at} hangs below its stalk`);
  }
});

test('every branch of the vine has its leaves spread along it, out toward its end', () => {
  const branches = STYLES.candle.branches;
  assert.ok(branches.length >= 10, `the branches: ${branches.length}`);
  for (const { name, pts, leaves } of branches) {
    const want = name.startsWith('stem') ? 2 : 3;
    assert.ok(leaves.length >= want, `${name} has ${leaves.length} leaves, wants ${want}`);
    const along = leaves.map(l => pts.findIndex(p => p[0] === l[0] && p[1] === l[1]) / (pts.length - 1));
    assert.ok(along.every(u => u > 0), `${name}'s leaves grow on it`);
    assert.ok(Math.max(...along) > 0.8, `${name}'s leaves reach out toward its end: ${along.map(u => u.toFixed(2))}`);
  }
});

test('the trunk is one limb through the anchor: no jump in its width or turn in its direction there', () => {
  const { anchor } = STYLES.candle.pedestal, { pts, ws } = STYLES.candle.trunkLine(anchor + 400);
  const i = STYLES.candle.trunkLine(0).pts.length; // the anchor: the first point after the fixed curve
  assert.ok(i > 10 && i < pts.length - 10, `the anchor is inside the trunk: point ${i} of ${pts.length}`);
  const dir = j => Math.atan2(pts[j + 1][1] - pts[j][1], pts[j + 1][0] - pts[j][0]);
  assert.ok(Math.abs(ws[i] - ws[i - 1]) < 0.5, `its width carries on: ${ws[i - 1]} to ${ws[i]}`);
  assert.ok(Math.abs(dir(i) - dir(i - 1)) < 0.25, `its direction carries on: ${dir(i - 1).toFixed(2)} to ${dir(i).toFixed(2)}`);
});

test('every limb of the vine drawn, branch, trunk or climber, has leaves all along it', () => {
  const P = STYLES.candle.pedestal, MAX_GAP = 100;
  // the whole vine at a tall window, but its turns behind the candlestick and behind the column
  const svg = STYLES.candle.back.replace(/<g id="cdColumn">[\s\S]*?<\/g>(?=\s*<clipPath id="cdSlab")/, `<g id="cdColumn">${STYLES.candle.column(P.anchor + 600)}</g>`).replace(/<\/g><\/g>([\s\S]*?)<!-- the vine's back turns/, '')
    .replace(/(<clipPath id="cdColClip">[\s\S]*?<\/clipPath>)[\s\S]*?<!-- the vine's turns behind the column -->/g, '$1');
  const leaves = [...svg.matchAll(/class="cdLeaf" data-at="(-?[\d.]+) (-?[\d.]+)"[^>]*data-low/g)].map(m => [+m[1], +m[2]]);
  // each limb's middle line, from its outline: one side out, the other back (lanterns.ts limb)
  const limbs = [...svg.matchAll(/<path d="M([^"]+)Z" fill="#5B5129"\/>/g)].map(m => {
    const o = m[1].split('L').map(q => q.split(' ').map(Number)), n = o.length / 2;
    return o.slice(0, n).map((q, i) => [(q[0] + o[o.length - 1 - i][0]) / 2, (q[1] + o[o.length - 1 - i][1]) / 2]);
  });
  let checked = 0;
  for (const line of limbs) {
    const at = [0]; // how far along it each point is
    for (let i = 1; i < line.length; i++) at.push(at[i - 1] + Math.hypot(line[i][0] - line[i - 1][0], line[i][1] - line[i - 1][1]));
    const length = at[at.length - 1];
    if (length < 45 || line.every(q => q[1] > P.anchor + 600)) continue; // a tendril-length shoot, or out of the window
    checked++;
    // where along it each leaf within 30 of it grows, then the longest bare stretch, its ends included
    const along = leaves.flatMap(l => { let best = 1e9, k = 0; line.forEach((q, i) => { const d = Math.hypot(q[0] - l[0], q[1] - l[1]); if (d < best) { best = d; k = i; } }); return best < 30 ? [at[k]] : []; })
      .concat([0, length]).sort((a, b) => a - b);
    const gap = Math.max(...along.slice(1).map((u, i) => u - along[i]));
    assert.ok(gap <= MAX_GAP, `the limb from ${line[0].map(Math.round)} to ${line[line.length - 1].map(Math.round)}, ${Math.round(length)} long, is bare for ${Math.round(gap)}`);
  }
  assert.ok(checked >= 12, `limbs checked: ${checked}`);
});

// Jerrett made the candle: when his first name comes from the server, its pedestal gets a pencil, and no other lantern has one.
test('the pencil shows for Jerrett, on the candle only', () => {
  const shows = name => { live.firstName = name; return pencilShows(); };
  for (const name of ['Jerrett', 'jerrett', 'JERRETT']) assert.strictEqual(shows(name), true, name);
  for (const name of ['', 'Jeremy', 'Jerret', 'Jerretts']) assert.strictEqual(shows(name), false, name);
  for (const key of styles) assert.strictEqual(STYLES[key].back.includes('id="cdPencil"'), key === 'candle', key);
});

test('no limb of the vine ends in the air: each end tapers to a tip, joins another limb, or goes behind the column', () => {
  const P = STYLES.candle.pedestal, bottom = P.anchor + 600, col = P.column, slabY = P.top + P.depth;
  // the candle, its column drawn down to `bottom` in place of the one in its markup
  const svg = STYLES.candle.back.replace(/<g id="cdColumn">[\s\S]*?<\/g>(?=\s*<clipPath id="cdSlab")/, `<g id="cdColumn">${STYLES.candle.column(bottom)}</g>`);
  const front = svg.indexOf('<!-- the vine\'s turns behind the column -->');
  const limbs = [...svg.matchAll(/<path d="M([^"]+)Z" fill="#5B5129"\/>/g)].map(m => {
    const o = m[1].split('L').map(q => q.split(' ').map(Number)), n = o.length / 2;
    return { o, behind: m.index < front, ends: [0, n - 1].map(i => ({ at: [(o[i][0] + o[o.length - 1 - i][0]) / 2, (o[i][1] + o[o.length - 1 - i][1]) / 2], width: Math.hypot(o[i][0] - o[o.length - 1 - i][0], o[i][1] - o[o.length - 1 - i][1]) })) };
  });
  const inside = ([x, y], poly) => poly.reduce((c, [x1, y1], i) => { const [x2, y2] = poly[(i + 1) % poly.length]; return (y1 > y) !== (y2 > y) && x < x1 + (y - y1) * (x2 - x1) / (y2 - y1) ? !c : c; }, false);
  const near = (p, poly) => inside(p, poly) || poly.some(q => Math.hypot(q[0] - p[0], q[1] - p[1]) < 2);
  assert.ok(limbs.length > 20 && limbs.some(l => l.behind), `limbs: ${limbs.length}, some behind the column`);
  for (const l of limbs) for (const { at, width } of l.ends) {
    const tip = width <= 2.5, joined = limbs.some(m => m !== l && near(at, m.o)), hidden = l.behind && Math.abs(at[0] - 340) < col && at[1] > slabY, out = at[1] > bottom;
    assert.ok(tip || joined || hidden || out, `a limb ends in the air at ${at.map(Math.round)}, ${width.toFixed(1)} across`);
  }
});

test('the twist never passes TWIST_MAX, even with the sway held at the extreme', () => {
  applyStyle('moroccan');
  vi.spyOn(document, 'querySelectorAll').mockReturnValue(/** @type {any} */ ([])); // the facets' tones aren't under test, and a real page's take 100 times longer
  const max = TWIST_MAX;
  // the swing pinned at `a` degrees before every frame, as a gust far past the normal ones would
  const peak = a => Math.max(...Array.from({ length: 3600 }, (_, i) => (swing.a = a, swing.v = 0, swingLantern(1 / 60, 500 + i / 60), Math.abs(twist))));
  const held = peak(8);
  assert.ok(held > max * 0.9 && held <= max, `held at 8 degrees the twist reaches ${held}, up to ${max}`);
  assert.ok(peak(-8) <= max, 'and the same swung the other way');
});

test('the twist trails the swing by about 0.3 s, keeping its weight', () => {
  applyStyle('moroccan'); swing.a = NaN;
  vi.spyOn(document, 'querySelectorAll').mockReturnValue(/** @type {any} */ ([])); // the facets' tones aren't under test, and a real page's take 100 times longer
  // ten minutes of normal wind at 60 frames a second, the first ten seconds left out while the swing gets going (and
  // the twist, left wherever the last test had it, forgets that start)
  const sway = [], tw = [];
  for (let i = 0; i < 36600; i++) { swingLantern(1 / 60, i / 60); if (i >= 600) { sway.push(swayAngle); tw.push(twist); } }
  const mean = x => x.reduce((p, q) => p + q, 0) / x.length, ma = mean(sway), mt = mean(tw);
  const corr = k => sway.slice(0, sway.length - k).reduce((c, v, i) => c + (v - ma) * (tw[i + k] - mt), 0);
  // the lag is where the twist best matches the swing, searched up to two seconds behind it
  const ks = Array.from({ length: 121 }, (_, k) => k), lag = ks.reduce((b, k) => corr(k) > corr(b) ? k : b, 0) * 1000 / 60;
  const rms = Math.sqrt(mean(tw.map(v => v * v)));
  assert.ok(corr(Math.round(lag * 60 / 1000)) > 0 && rms > 5, `the swing drives the twist (it turns ${rms.toFixed(1)} degrees rms)`);
  // 1.2 a second had it 617 ms behind, which read as a delay
  assert.ok(lag >= 200 && lag <= 400, `the twist trails the swing by ${lag.toFixed(0)} ms`);
  // and it turns as far as it did then (19 degrees rms), quicker but no twitchier
  assert.ok(rms > 16 && rms < 22, `the twist turns ${rms.toFixed(1)} degrees rms`);
});
