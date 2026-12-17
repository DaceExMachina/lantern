// The animation: one frame of the lantern, flame, moths, threads and fireflies.

import { live } from './live';
import { $, AMBIENT, byId, nth, CHAIN, CX, CY, FLAME_BASE, FLAME_STRETCH, HEAT_COLUMN, LANTERN_SPAN, PLUME, SINGE_REL, SMOKE, SMOKERS, SMOKE_REL, TRAIL, VIEW, WING_REACH, WING_SIDE, WING_UP, caster, cross, dot, facesFlame, flightFrame, lerp3, pathOf, ringPoint, ringPolar, roof, SIZE, stretch, turned, unit, wing3d } from './scene';
import { devButton, devSlider, devToggle } from '../dev';
import { COOL, FACET_TONES, GUST, HOP, LAG, MOTH_CALL, MOTH_IDLE, MOTH_SINGED, WARM, bakeCutouts, drawHang, fakeFlame, fakeLamp, flickerFollow, hash, mix, paperBounce, paperSoft, paperWind, perchAt, seeded, style, sway, tintFor, wobble } from './lanterns';
import { demo, el, hoverArea, quiet, sessionMoth, sessions, sync } from './state';
import { DUST_DEBUG, REMOTE, bgScale, drawBackground, dust, dustData, farDust, remoteLight } from './background';
import { FIREFLY_BLOOM, FLY, addFlyLight, byUrgency, dimLights, lampVary, lanternFlies, offBoard, swarm, wispLights } from './fireflies';
import { GOLD, goldLook, sendMessage, stepMessages } from './messages';
import { DULL, bloomColour, fadeAt, flyFadeAt, greyAt, haloAt, stepLit, stepSpot, turnDown } from './spot';
import { drawStale, ghostMoth, ghosts, settle } from './stale';
import { hideCard, hoverZone, placeCard, toggleFocus, zones } from './card';
import type { Light } from './background';
import type { AgentMoth, FlyState, Moth, Point, ReviewTarget, Scorch, SessionMoth, Style, Vec3 } from '../types';
import type { Box, Wing } from './scene';

// ---- animation ---------------------------------------------------------------
export let level = 0, cool = 0, sparkClock = 0, last = performance.now();
/** An ember off the flame, in the flame's own units: where, how fast, and how much of its life is left. */
interface Spark { x: number; y: number; vx: number; vy: number; life: number; scorch?: boolean }
export const sparks: Spark[] = [];
let pulseIds = 0; // numbers the threads' gradients
// a message's gold pulse on a thread: how far its thicker dashes reach ahead of it and trail behind, as shares of the thread
const SWELL_HEAD = 0.05, SWELL_TAIL = 0.25;
// Writing an attribute WebKit already has can still cost a repaint, so the frame loop only writes values that changed.
export const put = (el: Element | null | undefined, k: string, v: string | number) => { if (el) { v = String(v); if (el.getAttribute(k) !== v) el.setAttribute(k, v); } };

// How far out along its line toward home (perchAt) a moth sits when it lands, or after the hop in fidget slot `slot`.
// Seeded by the session and the slot alone, so every window puts it in the same spot, and a flying moth's thread
// already knows where it'll land.
const alongFor = (key: string, slot?: number) => seeded(hash(`${key}:${slot ?? 'land'}`))();

// Fitting the view to the window (VIEW, scene.ts).
// frame() calls fitView each frame, so it follows the window and the pinned sidebar sliding in or out, and only does the work
// when the size has changed. Each frame, before anything is drawn, so the sidebar's slide never shows a cleared canvas.
export let fitted = '';
export function fitView() {
  const svg = document.querySelector('svg'), { width, height } = svg?.getBoundingClientRect() ?? { width: 0, height: 0 }, size = `${width} ${height} ${devicePixelRatio}`;
  if (!width || !height || size === fitted) return;
  fitted = size;
  VIEW.kx = Math.max(1, width / height); VIEW.ky = Math.max(1, height / width);
  const w = 600 * VIEW.kx, h = 600 * VIEW.ky, x = 340 - w / 2, y = 320 - h / 2;
  for (const s of document.querySelectorAll('#scene > svg:not(.lanternLayer)')) s.setAttribute('viewBox', `${x} ${y} ${w} ${h}`);
  VIEW.box = [x, y, w, h];
  VIEW.px = width / w; // CSS pixels per unit
  // the lantern's layer spans LANTERN_SPAN either side of its middle, the window's full height (a chain or column runs edge
  // to edge), its left edge on a whole device pixel so the lantern lands on the same pixels it would in the scene, and it
  // turns about where the lantern hangs from (frame.ts swingLantern)
  // turns about where the lantern hangs from (frame.ts swingLantern); the flame's canvas covers the same strip, unturned
  const dpr = devicePixelRatio || 1, left = Math.round((340 - LANTERN_SPAN - x) * VIEW.px * dpr) / dpr, x0 = x + left / VIEW.px;
  for (const layer of document.querySelectorAll<SVGSVGElement | HTMLCanvasElement>('.lanternLayer, #flame')) Object.assign(layer.style, { left: `${left}px`, width: `${2 * LANTERN_SPAN * VIEW.px}px`, transformOrigin: `${(340 - x0) * VIEW.px}px 0` });
  for (const layer of document.querySelectorAll('.lanternLayer')) layer.setAttribute('viewBox', `${x0} ${y} ${2 * LANTERN_SPAN} ${h}`);
  VIEW.layer = [x0, y, 2 * LANTERN_SPAN, h]; // the lantern's strip in scene units, which the flame's canvas covers
  const k = dpr * bgScale; // background.ts
  for (const [canvas, cw] of [[$('bg', HTMLCanvasElement), width], [$('flame', HTMLCanvasElement), 2 * LANTERN_SPAN * VIEW.px]] as const) { canvas.width = Math.round(cw * k); canvas.height = Math.round(height * k); }
  VIEW.top = y;
  drawHang(); // the string or chain runs from the top of the window down to the lantern
  bakeCutouts(); // the Moroccan's lace, at the new size (lanterns.ts)
}

// A pierced lantern's solid bands (class band), measured once per lantern: their middle height, half-height and half-width
let firstBand: Element | undefined;
let bands: Vec3[] = [];
function measureBands() {
  if (!firstBand?.isConnected) {
    const els = [...document.querySelectorAll('#lantern .band')].filter(e => e instanceof SVGGraphicsElement);
    firstBand = els[0];
    bands = els.map((e): Vec3 => { const b = e.getBBox(); return [b.y + b.height / 2, b.height / 2, b.width / 2]; });
  }
  return bands;
}

// A long ribbon bookmark (style.ribbon: where it's tied, in the lantern's own units). A short chain of points under gravity
// and a light breeze, pinned at the top and held at fixed spacing, so it trails the sway and settles. It twists along its
// length, showing its darker back and narrowing where it turns edge-on. Simulated in the scene, drawn in the lantern.
const BOOKMARK = { n: 13, half: 4.6, gravity: 700, h: 1 / 240, maxSteps: 12, iterations: 4 }; // 4 holds the length within 0.3% even at maxSteps (measured)
// One step of the bookmark's physics, apart from drawing so it can be tested: the chain in `r` trails its knot at (ax, ay),
// heading for `length` long. It runs in fixed steps of BOOKMARK.h, carrying leftover time to the next frame: a step as
// short as a frame can be (two timers firing together) turned the constraint fix-ups into huge speeds and flung it about.
// A long frame runs at most maxSteps and drops the rest. When a resize moves the knot the chain is carried with it, and a
// new length grows in instead of snapping; anything that still goes wrong (not a number, or stretched far past its length)
// hangs it straight from the knot again.
/** The bookmark's chain: its points (each where it is, was a step ago, and its speed), the link length and leftover time. */
interface Ribbon { pts?: { x: number, y: number, px: number, py: number, vx: number, vy: number }[], seg?: number, acc?: number }
export function stepRibbon(r: Ribbon, ax: number, ay: number, length: number, dt: number, s: number) {
  const { n, gravity, h, maxSteps, iterations } = BOOKMARK, target = length / (n - 1);
  const hang = () => { r.seg = target; return r.pts = Array.from({ length: n }, (_, i) => ({ x: ax, y: ay + i * target, px: 0, py: 0, vx: 0, vy: 0 })); };
  const pts = !r.pts || r.seg === undefined ? hang() : r.pts, first = nth(pts, 0), jx = ax - first.x, jy = ay - first.y;
  if (Math.hypot(jx, jy) > 20) for (const p of pts) { p.x += jx; p.y += jy; }
  const acc = (r.acc || 0) + Math.max(0, dt) || 0, steps = Math.min(maxSteps, Math.floor(acc / h));
  r.acc = steps < maxSteps ? acc - steps * h : 0; // behind even after the most steps: let the rest go
  if (steps === maxSteps && acc > steps * h) { // and carry the chain through the knot's move in that time: a yank at the top ripples down it as a zigzag
    const f = 1 - steps * h / acc, mx = (ax - first.x) * f, my = (ay - first.y) * f;
    for (const p of pts) { p.x += mx; p.y += my; }
  }
  const was = r.seg ?? target, seg = r.seg = was + (target - was) * Math.min(1, steps * h);
  const keep = Math.pow(0.5, h); // air drag
  for (let k = 0; k < steps; k++) {
    for (const [i, p] of pts.entries()) {
      p.px = p.x; p.py = p.y;
      if (i === 0) { p.x = ax; p.y = ay; continue; }
      p.vx += (GUST(s) * 70 + Math.sin(s * 2.3 + i * 0.7) * 12) * i / (n - 1) * h; p.vy += gravity * h; // the wind, strongest at the free end
      p.x += p.vx * h; p.y += p.vy * h;
    }
    for (let it = 0; it < iterations; it++) for (let i = 1; i < n; i++) { // the pinned end never moves, so the first link pulls only the second point
      const a = nth(pts, i - 1), b = nth(pts, i), dx = b.x - a.x, dy = b.y - a.y, d = Math.hypot(dx, dy) || 1, f = (d - seg) / d, wa = i === 1 ? 0 : 0.5;
      a.x += dx * f * wa; a.y += dy * f * wa; b.x -= dx * f * (1 - wa); b.y -= dy * f * (1 - wa);
    }
    for (const p of pts) { p.vx = (p.x - p.px) / h * keep; p.vy = (p.y - p.py) / h * keep; }
  }
  let len = 0;
  for (let i = 1; i < n; i++) { const a = nth(pts, i - 1), b = nth(pts, i); len += Math.hypot(b.x - a.x, b.y - a.y); }
  if (!(len < 1.5 * seg * (n - 1))) hang(); // also catches NaN
}
const bookmark: Ribbon = {};
let bookmarkFor: Style | undefined;
function drawRibbon(knot: Point, dt: number, s: number) {
  const [ax, ay] = rot(...knot), { n, half } = BOOKMARK, rad = swayAngle * Math.PI / 180, top = VIEW.top;
  if (bookmarkFor !== style) { bookmarkFor = style; delete bookmark.pts; }
  // long, but never past the bottom of the window: most of the room below the knot, within limits
  const floor = VIEW.box ? VIEW.box[1] + VIEW.box[3] : 620;
  stepRibbon(bookmark, ax, ay, Math.min(260, Math.max(60, (floor - knot[1]) * 0.85)), dt, s);
  const pts = bookmark.pts ?? [];
  const cos = Math.cos(rad), sin = Math.sin(rad);
  const P = pts.map((p): Point => [340 + (p.x - 340) * cos + (p.y - top) * sin, top - (p.x - 340) * sin + (p.y - top) * cos]); // into the lantern's units
  // signed half-width: the twist grows down the ribbon (flat where it's tied); past a quarter turn the back shows
  const w = pts.map((p, i) => { const c = Math.cos((2 * Math.sin(s * 0.45 - i * 0.35) + p.vx * 0.015) * i / (n - 1)); return Math.sign(c || 1) * Math.max(half * Math.abs(c), 1.875 / (VIEW.px || 1)); }); // edge-on it still shows the cloth's thickness, ~3.75px
  const L: Point[] = [], R: Point[] = [];
  P.forEach(([x, y], i) => {
    const [x0, y0] = nth(P, Math.max(0, i - 1)), [x1, y1] = nth(P, Math.min(n - 1, i + 1)), d = Math.hypot(x1 - x0, y1 - y0) || 1;
    const nx = -(y1 - y0) / d * nth(w, i), ny = (x1 - x0) / d * nth(w, i);
    L.push([x + nx, y + ny]); R.push([x - nx, y - ny]);
  });
  const pt = ([x, y]: Point) => `${x.toFixed(1)} ${y.toFixed(1)}`, faces = { front: '', back: '' };
  const face = (side: number, ...ps: Point[]) => { faces[side > 0 ? 'front' : 'back'] += `M${ps.map(pt).join('L')}Z`; };
  // the end is cut on a long slant: one edge runs to the tip, the other stops about two widths short (steeper than 45°)
  for (let k = n - 1, back = 0; k > 0; k--) {
    const p = nth(P, k), q = nth(P, k - 1), d = Math.hypot(p[0] - q[0], p[1] - q[1]) || 1;
    if (back + d < 4 * half) { back += d; continue; }
    const r = nth(R, k), r0 = nth(R, k - 1), f = (4 * half - back) / d, c: Point = [r[0] + (r0[0] - r[0]) * f, r[1] + (r0[1] - r[1]) * f];
    for (let j = k; j < n; j++) R[j] = c;
    break;
  }
  for (let i = 0; i < n - 1; i++) {
    const wi = nth(w, i), wj = nth(w, i + 1), li = nth(L, i), lj = nth(L, i + 1), ri = nth(R, i), rj = nth(R, i + 1);
    if (wi * wj > 0) face(wi, li, lj, rj, ri);
    else { // it turns over within this link: split where it's edge-on
      const p = nth(P, i), q = nth(P, i + 1), t = wi / (wi - wj), c: Point = [p[0] + (q[0] - p[0]) * t, p[1] + (q[1] - p[1]) * t];
      face(wi, li, c, ri); face(wj, c, lj, rj);
    }
  }
  put(byId('ribbonFront', SVGPathElement), 'd', faces.front); put(byId('ribbonBack', SVGPathElement), 'd', faces.back);
  put(byId('ribbonEdge', SVGPathElement), 'd', `M${[...L, ...R.reverse()].map(pt).join('L')}Z`);
}

// The frame rate. Wings beating in flight and a firefly's entrance or exit (live.brisk) want every frame the display
// shows; the rest drifts slowly, so while nothing's that quick the scene draws at fps.calm, about half the work. Each is a
// cap: 60 draws every frame on a 60 Hz screen. The slack lets a 30 fps cap land on every other refresh (or every fourth at 120 Hz).
export const fps = {
  calm: devSlider('Performance', 'calmfps', 'calm fps', 20, 60, 5, 30, 'Frames a second while nothing moves fast: every moth landed, no firefly flying in or off (60 draws every frame)', v => { fps.calm = v; }),
  brisk: devSlider('Performance', 'briskfps', 'flying fps', 20, 60, 5, 60, 'Frames a second while a moth flies or a firefly flies in or off (60 draws every frame)', v => { fps.brisk = v; }),
};
let drawnAt = -Infinity;
/** Whether a frame is due at `t` (a requestAnimationFrame time, ms); if so it counts as drawn. */
export function frameDue(t: number) {
  if (t >= drawnAt && t - drawnAt < 1000 / (live.brisk ? fps.brisk : fps.calm) - 4) return false;
  drawnAt = t;
  return true;
}

// One frame: the lantern burns brighter the more sessions work and turns violet while one needs me, then each part
// draws itself in turn: the lantern and its flame, the moths one by one, the stale wisps, and the light behind it all.
export function frame(t: number) {
  live.brisk = false; // until something this frame moves fast
  fitView(); // the scene's size, should it have changed (above)
  const elapsed = Math.max(0, (t - last) / 1000), dt = Math.min(0.05, elapsed); last = t; // never negative: a first timestamp before `last` would run the physics backwards
  const s = t / 1000;
  // the sessions it burns for: in focus mode only the focused one, so the flame eases over to its state and back after
  let working = 0, waiting = false;
  for (const x of sessions) if (!live.focus || x.id === live.focus) {
    if (x.state === 'working' || x.state === 'paused') working++; // agents still busy count too
    if (x.state === 'waiting' && !x.snoozed) waiting = true;
  }
  const calling = fakeLamp === 'live' ? waiting : fakeLamp === 'violet'; // fakeLamp: lanterns.ts
  level = fakeFlame ?? level + (Math.min(working, 5) / 5 - level) * dt * 1.5; // 5+ working is "fully lit"; fakeFlame: lanterns.ts, ?flame=
  cool += ((calling ? 1 : 0) - cool) * dt * 2;
  // the flame's size (ember-small when idle) and its slow violet pulse (its flicker comes from its own height, stepFlame) while someone needs me
  swingLantern(elapsed, s);
  // a bookmark row pointing at a moth or ghost (spot.ts) turns the flame down, below the ember, and the light with it
  stepSpot(dt, !!live.spot && (!!sessionMoth(live.spot) || live.staleOn && !AMBIENT && ghosts.has(live.spot)));
  const turned = turnDown(0.3 + 0.7 * Math.max(level, cool * 0.45));
  const flame = stepFlame(dt, s, { size: turned.size, pulse: (1 - 0.3 * cool * (0.5 + 0.5 * Math.sin(s * 2.4))) * turned.by, turned: turned.by });
  // the outer tongue in the scene, for scorched moths to aim at: its middle, half its widest (0.72 of its 34, background.ts
  // tongue) and its height
  tongue = style.scorches ? { cx: (flame.base[0] + flame.tip[0]) / 2, half: 0.72 * 34 * flame.size * style.flame[2], height: flame.base[1] - flame.tip[1] } : null;
  drawSparks(dt, s, flame);
  lightPaper(flame);
  drawShine(s, flame);
  drawHeat(s, flame);
  if (style.shine && !AMBIENT) drawLeaves(s); // the second screen hides the lantern, as drawShine does
  stepFocus(dt);
  lampVary.pace = 1 - (1 - FOCUS_PACE) * focusOn; // the review fireflies round the lamp slow right down in focus mode
  if (!AMBIENT) { const n = live.flyLightN; swarm(lanternFlies, new Map(offBoard(live.reviewsOn ? live.reviews : [], live.raw, live.staleOn ? live.stalePRs : []).map(r => [r.url, r])), lightAt(), [125, 170], dt, Date.now(), lampVary); dimLights(n, flyFadeAt(0)); wispLights(n, focusOn); reviewZones(); } // a third while a bookmark's hovered (spot.ts), wisps in focus mode
  stepMessages(t); // where messages' gold pulses are, for the moths and threads below
  for (const [k, m] of live.moths) {
    m.away = awayOf(m);
    if (m.parentId !== undefined) m.size = agentSize(m);
    const aim = mothTarget(k, m, dt, s);
    if (!aim) continue; // it flew off and is gone
    if (m.parentId === undefined) { mothFireflies(m, dt, s); if (m.zone) mothZones(m, aim.needsMe); }
    mothMove(m, aim, dt, s);
    if (stepBack(m, s, dt)) continue; // all ghost: nothing of it left to draw in the SVG
    const [far, near] = mothWings(m, aim, dt, s);
    mothColour(m, aim.needsMe, far, near, dt);
    mothZs(m, s);
    mothThread(m, dt, s);
  }
  if (!AMBIENT) drawStale(dt, s); // the second screen keeps just the light and the dust
  drawLight(dt, s, flame); // the background last, once every moth has moved, so their shadows fall where they are now
  placeCard();
}

// warm while everyone's busy, cool while someone needs me: every colour crossfades between the two
const pal = (k: 'halo' | 'outer' | 'mid' | 'core' | 'base' | 'glow' | 'paper' | 'thread') => mix(WARM[k], COOL[k], cool);

// ---- the lantern -------------------------------------------------------------
// The lantern's sway on its string, in degrees. Anything attached to the lantern goes through rot(), which turns a point
// in the lantern's own units with it, about where it hangs from the top of the window.
export let swayAngle = 0;
let tasselAngle = 0; // degrees the drop's finial dangles by about the tip, relative to the lantern (drawLight sends it to the shadow)
// A fake twist on the chain, in degrees of yaw: the swing alone wouldn't turn the faces to the light, but the brass's lighting
// (face tones, the curved parts' highlight, the far wall's parallax) follows this, trailing the sway with a slow turn of
// its own, never past TWIST_MAX. The drawing itself doesn't turn.
export let twist = 0;
// How far the twist slides the Moroccan's far wall across, in units (0 without one; the front stays put). The flame, its
// burner cup and its light sit at the lantern's middle depth, so they slide half as far (#inside, lightAt): they parallax
// between the front and the far wall.
let farSlide = 0;
// where the lantern's light is in the scene this frame, swinging with it and slid to its middle depth
const lightAt = () => rot(style.light[0] + farSlide / 2, style.light[1]);
// The most the twist may turn, in degrees. The target eases into it (tanh) rather than hitting a wall, so a big gust can't
// spin the faces round. TWIST_GAIN is how strongly it follows the sway, and TWIST_RATE how quickly (per second) the twist
// catches up with it: the twist trails the swing by about 0.3 s, its weight, where 1.2 had it a sluggish 0.6 s behind
// (test/page.spec.js). Over twenty minutes of normal wind the twist's median is 13, its 90th percentile 32 and its peak 55.
export const TWIST_MAX = 60, TWIST_GAIN = 2.4, TWIST_RATE = 3;
// A flat face's tone: how squarely it faces a light 35 degrees to the left as the lantern twists (`angle` round the lantern,
// `tilt` up, the light sitting a little above), squared so the tone moves plainly as it turns, with a low floor so a face
// turned a little away still lifts off the darkest tone as the twist brings it round; blended along FACET_TONES.
function facetTone(angle: number, tilt = 0) {
  const e = tilt * Math.PI / 180, c = Math.cos((angle + 35 - twist) * Math.PI / 180) * Math.cos(e) + Math.sin(e) * 0.5;
  const u = Math.max(0, Math.min(1, (c + 0.45) / 1.45)), t = u * u * 4, i = Math.min(3, Math.floor(t));
  return mix(nth(FACET_TONES, i), nth(FACET_TONES, i + 1), t - i);
}
export function rot(px: number, py: number, by = swayAngle): Point { // `by` -swayAngle turns a point in the scene back into the lantern's own frame
  const rad = by * Math.PI / 180, top = VIEW.top;
  return [340 + (px - 340) * Math.cos(rad) - (py - top) * Math.sin(rad), top + (px - 340) * Math.sin(rad) + (py - top) * Math.cos(rad)];
}
// Sway on the string as a damped pendulum, with its tassel, ribbon or knot trailing (sway.period and sway.damping,
// lanterns.ts). It's pushed by how the wind (GUST) is changing rather than by the wind itself: GUST less an average that
// follows it sway.forget seconds behind, so a lean the wind holds fades away and the lantern swings back past the middle
// before the breeze turns, rocking near its own period instead of hanging out to one side. It swings from the top of the
// window, with the push scaled so the lantern moves sideways as much as it would hung at y=20. A standing lantern
// (style.stands) holds still at 0, so rot() leaves everything where it's drawn; the pendulum keeps going under it, so a
// hanging lantern picked afterwards picks up the swing where the wind has it.
export const swing = { a: NaN, v: 0, wind: 0 };
export function swingLantern(elapsed: number, s: number) {
  const w = 2 * Math.PI / sway.period, dt = Math.min(0.05, elapsed), top = VIEW.top, sl = s - LAG;
  if (!(swing.a === swing.a)) { swing.a = swing.v = 0; swing.wind = GUST(s); } // first frame (or a NaN): start hanging still
  swing.wind += (GUST(s) - swing.wind) * Math.min(1, dt / sway.forget);
  const push = -(GUST(s) - swing.wind) * sway.gain * 310 / (330 - top);
  swing.v += (w * w * (push - swing.a) - 2 * sway.damping * w * swing.v) * dt; swing.a += swing.v * dt;
  swayAngle = style.stands ? 0 : swing.a;
  for (const layer of [$('lanternBack', SVGSVGElement), $('lanternInLayer', SVGSVGElement), $('laceLayer', SVGSVGElement), $('lanternLayer', SVGSVGElement), $('pagesInk', HTMLCanvasElement)]) layer.style.transform = `rotate(${swayAngle.toFixed(3)}deg)`; // about where it hangs from (index.html)
  twist += (TWIST_MAX * Math.tanh((swayAngle * 7 + Math.sin(s * 0.23) * 4) * TWIST_GAIN / TWIST_MAX) - twist) * dt * TWIST_RATE;
  farSlide = style.farWall ? -twist * 0.2 : 0;
  put(byId('inside', SVGGElement), 'transform', `translate(${(farSlide / 2).toFixed(2)} 0)`);
  // the brass highlight rests at x 319, a third of the way from the middle toward the lit left edge (its stops sit at 325, lanterns.ts
  // SHEEN), and slides 1.75 units per degree of twist around that, staying within 288 to 350; half-unit steps so put() skips
  // frames that wouldn't show it
  const dx = Math.round(twist * 3.5) / 2 - 6;
  document.querySelectorAll('.sheen').forEach(g => put(g, 'gradientTransform', `translate(${dx} 0)`));
  // the flat parts (lanterns.ts FLAT): one tone each by the angle they face (facetTone), lifted toward white (an edge) or
  // black (a rim); put() skips any whose rounded colour hasn't changed
  document.querySelectorAll('[data-facet]').forEach(n => {
    if (!(n instanceof SVGElement)) return;
    const { facet, lift, paint, tilt } = n.dataset, tone = facetTone(Number(facet), +(tilt || 0));
    put(n, paint || 'fill', Number(lift) ? mix(tone, Number(lift) > 0 ? '#ffffff' : '#000000', Math.abs(Number(lift))) : tone);
  });
  // the onions' gores (lanterns.ts GORES): down each gore's profile, every stop the tone of a flat face at its angle and tilt
  document.querySelectorAll('.gore').forEach(g => {
    const angle = +(g.getAttribute('data-angle') || 0);
    for (const n of g.children) put(n, 'stop-color', facetTone(angle, +(n.getAttribute('data-tilt') || 0)));
  });
  // the room's horizon (#horizon) stays level with the window, turned back against the lantern's swing
  put(byId('horizon', SVGLinearGradientElement), 'gradientTransform', `rotate(${(-swayAngle).toFixed(2)} 340 ${top.toFixed(1)})`);
  tasselAngle = -Math.sin(sl * 0.7 - 0.9) * 2.6 - Math.sin(sl * 1.9 - 1.2) * 0.8;
  if (style.tassel) put(byId('tassel', SVGGElement), 'transform', `rotate(${tasselAngle.toFixed(2)} ${style.tassel[0]} ${style.tassel[1]})`);
  if (style.ribbon) drawRibbon(style.ribbon, elapsed, s); // the real time: it caps its own steps, and needs to know what it skipped
  if (style.knot) put(byId('knotTail', SVGGElement), 'transform', `rotate(${(-Math.sin(sl * 0.7 - 0.5) * 5 - Math.sin(sl * 2.1) * 1.5).toFixed(2)} ${style.knot[0]} ${style.knot[1]})`); // the string's loose tail
}

// ---- the flame ---------------------------------------------------------------------------------------------------
// The flame is drawn by a shader (background.ts FLAME) on its own canvas between the lantern's back paper and the rest
// (index.html), so the SVG doesn't repaint it every frame. A paper lantern's is softened, as if seen through paper.
// The flame's spine is a chain of CHAIN links from its base up to its tip (its outer tongue's), each point a weight on
// a damped spring to the point below it, so a swing or a gust travels up it, base first and tip after: it can
// bend into an S and whip, then settle. At rest the chain stands straight up, as tall as the flame burns, bent over by the
// wind (style.flameWind, or paperWind behind paper) and stretched by it, and pushed aside by a moth flying close, each most at the tip. When the
// lantern swings, its base's acceleration throws the weights back (inertia), the higher the harder.
// FEEL: the springs' stiffness at the base (a second squared), how many times floppier the tip's is (falloff), their
// damping (a second), how hard the base's acceleration throws them (the lantern's swing is gentle, so 1, a plain weight,
// would barely show),
// and how strongly the wind, the turbulence (its licking edge, background.ts) and a moth move it. Each is a pair: for an
// idle ember (size 0.3) and for a full blaze (size 1), eased between by the flame's size (feelAt), as Dace dialled them in:
// an ember small, tight and smooth-edged; a blaze looser at the tip, bent further by the wind, its edge licking hard.
export const FEEL: Record<'stiffness' | 'falloff' | 'damping' | 'inertia' | 'wind' | 'turbulence' | 'moth', Point> = { stiffness: [160, 65], falloff: [2, 2.25], damping: [9.5, 18], inertia: [8, 15], wind: [0.5, 1.3], turbulence: [0, 1.85], moth: [1.55, 1] };
export const feelAt = (size: number): Record<keyof typeof FEEL, number> => {
  const u = Math.max(0, Math.min(1, (size - 0.3) / 0.7)), t = u * u * (3 - 2 * u), at = ([ember, full]: Point) => ember + (full - ember) * t;
  return { stiffness: at(FEEL.stiffness), falloff: at(FEEL.falloff), damping: at(FEEL.damping), inertia: at(FEEL.inertia), wind: at(FEEL.wind),
    turbulence: at(FEEL.turbulence), moth: at(FEEL.moth) };
};
// the chain: each point above the base, its offset from the base and its speed (the last is the tip), the base's last place
// and speed (scene units), and the style it was set for. bent(i): how much of the tip's lean point i takes at rest.
const bent = (i: number) => (i / CHAIN) ** 1.6;
export const flameChain: { pts: { x: number, y: number, vx: number, vy: number }[], bx: number, by: number, bvx: number, bvy: number, style: Style | null } = { pts: [], bx: 0, by: 0, bvx: 0, bvy: 0, style: null };
/** How the flame burns this frame (frame), and with stepFlame its flicker, base and tip in the scene, spine, turbulence, tearing and blue root. */
interface Burn {
  size: number; pulse: number;
  turned?: number; // how far it's turned down, 1 as it burns by itself (spot.ts turnDown): what lights up with no flame to speak of goes with it
}
export interface Flame extends Burn {
  flick: number; base: Point; tip: Point; spine: number[]; tear: number; turb: number;
  blue: [x: number, y: number, rx: number, ry: number, alpha: number];
}
// One frame of the flame, `dt` on, burning at `flame` (its size and pulse): that, with its flicker (how much taller or shorter than at rest it stands,
// which the light it gives follows), its base and tip in the scene, and for the shader its turbulence, the gust tearing at it (0 to 1), and its blue root.
export function stepFlame(dt: number, s: number, flame: Burn): Flame {
  const [fx, fy, fk] = style.flame, k = flame.size * fk, [bx, by] = rot(fx + farSlide / 2, fy), ch = flameChain; // at the middle depth (farSlide)
  const flameWind = style.paper ? paperWind : style.flameWind || 0; // how far the wind leans it (lanterns.ts)
  const feel = feelAt(flame.size), gust = GUST(s) * feel.wind, wind = gust * flameWind; // the wind's lean, in the flame's units
  // an ember guttering: as it dims below 0.6 its height jumps about, by up to a quarter at its dimmest
  const gutter = Math.max(0, Math.min(1, (0.6 - flame.size) / 0.3));
  const bounce = style.paper ? paperBounce : 1; // paper lanterns bob less (lanterns.ts): scales the height swings and the throw from the lantern's swing
  const h = 96 * k * (1 + bounce * wobble(s * 1.3, 2) * 0.08 + Math.min(0.07, Math.abs(wind) * 0.004)) * (1 - 0.25 * bounce * gutter * (0.5 + 0.5 * wobble(s * 4.1, 11)));
  const last = ch.pts[CHAIN - 1];
  if (ch.style !== style || !(last?.x === last?.x && last?.y === last?.y) || Math.hypot(bx - ch.bx, by - ch.by) > 20) // a new lantern, a NaN, or the window resized
    Object.assign(ch, { pts: Array.from({ length: CHAIN }, (_, j) => ({ x: 0, y: -h * (j + 1) / CHAIN, vx: 0, vy: 0 })), bx, by, bvx: 0, bvy: 0, style });
  const pts = ch.pts, tip = nth(pts, CHAIN - 1);
  // a moth flying within 50 of a bare flame's middle pushes it away and makes it waver, the closer the more (one landed
  // is still, and the Moroccan's brass keeps them off its flame)
  const mid = nth(pts, CHAIN / 2 - 1);
  let near = 0, push = 0;
  for (const m of style.scorches ? live.moths.values() : []) if (!m.wasLanded) {
    const n = Math.max(0, 1 - Math.hypot(m.x - bx - mid.x, m.y - by - mid.y) / (50 * fk));
    if (n > 0) { near = Math.max(near, n); push += n * n * (m.x > bx + mid.x ? -1 : 1); }
  }
  // the tip's lean at rest, which each link takes its share of (bent)
  const lean = (wobble(s, 2) * 9 + wind) * k + feel.moth * (0.3 * push + 0.15 * near * Math.sin(s * 29)) * h;
  if (dt > 0) {
    const bvx = (bx - ch.bx) / dt, bvy = (by - ch.by) / dt, ax = (bvx - ch.bvx) / dt, ay = (bvy - ch.bvy) / dt;
    Object.assign(ch, { bx, by, bvx, bvy });
    // Each point springs toward where it stands at rest on the point below, damped as it moves against that point, from
    // the base up, so a swing passes up the chain link by link. The base's acceleration throws each link by its share of
    // the bend (the tip's the most), so the whole flame leans about as far as one spring would. In steps of at most 1/120
    // of a second, so even the stiffest stays steady.
    const n = Math.ceil(dt * 120), h1 = dt / n;
    for (let step = 0; step < n; step++) pts.forEach((p, j) => {
      const below = pts[j - 1] ?? { x: 0, y: 0, vx: 0, vy: 0 }, stiff = feel.stiffness / feel.falloff ** (j / (CHAIN - 1));
      const share = bent(j + 1) - bent(j), keep = Math.exp(-feel.damping * h1);
      p.vx += (stiff * (below.x + lean * share - p.x) - bounce * feel.inertia * share * ax) * h1;
      p.vy += (stiff * (below.y - h / CHAIN - p.y) - bounce * feel.inertia * share * ay) * h1;
      p.vx = below.vx + (p.vx - below.vx) * keep; p.vy = below.vy + (p.vy - below.vy) * keep; // damped against the point below
      p.x += p.vx * h1; p.y += p.vy * h1;
    });
  }
  // never past its tallest, leaning over more than 0.6 of that, or the tip squashed under 0.4 of its height
  const most = 96 * k * FLAME_STRETCH;
  for (const p of pts) { p.x = Math.max(-0.6 * most, Math.min(0.6 * most, p.x)); p.y = Math.max(-most, Math.min(0, p.y)); }
  tip.y = Math.min(-0.4 * 96 * k, tip.y);
  // a gust past 1.4 tears at the tip, fully by 2.6 (one on the candle; the Moroccan's walls keep the wind to a third)
  const tear = Math.max(0, Math.min(1, (Math.abs(gust) * flameWind / 6 - 1.4) / 1.2));
  // the blue at its root swells and brightens with the flicker, breathes, and leans with the chain's lowest link: its
  // middle, x and up from the base, and its radii, in the flame's units, and its opacity
  const breathe = 1 + 0.05 * Math.sin(s * 1.7), flick = 1 + flickerFollow * (-tip.y / (96 * k) - 1);
  // spine: each point's offset across from the base, in the flame's units, the base's 0 first (background.ts spineX)
  return { ...flame, flick, base: [bx, by], tip: [bx + tip.x, by + tip.y], spine: [0, ...pts.map(p => p.x / k)], tear,
    turb: feel.turbulence * (1 + 1.5 * gutter + tear) + 2 * feel.moth * near,
    blue: [wobble(s, 5) * 1.2 + nth(pts, 0).x / k, 4, 10 * flick * breathe, 5 * flick * (2 - breathe), 0.55 * (0.8 + 0.2 * wobble(s * 2, 6)) * flick] };
}
// sparks float off the tip, more of them the busier things get; not from a paper lantern, whose flame is hidden behind paper.
// They're drawn in the flame's own units (#sparks), turned with the lantern and slid with #inside.
export function drawSparks(dt: number, s: number, { size, tip }: Flame) {
  sparkClock += style.paper ? 0 : dt * (0.4 + 5 * level);
  const [fx, fy, fk] = style.flame, [tx, ty] = rot(...tip, -swayAngle);
  while (sparkClock > 1) {
    sparkClock--;
    sparks.push({ x: 340 + (tx - farSlide / 2 - fx) / fk, y: FLAME_BASE + (ty - fy) / fk + 6 * size, vx: (Math.random() - 0.5) * 16, vy: -25 - Math.random() * 30, life: 1 });
  }
  for (const p of sparks) { p.x += p.vx * dt + Math.sin(s * 4 + p.vy) * 18 * dt; /* its wobble by the second, so any frame rate shows the same */ p.y += p.vy * dt; p.life -= dt * 0.8; }
  while (sparks.length && (sparks[0]?.life ?? 1) <= 0) sparks.shift();
  // a fixed set of ember circles, reused every frame (switching lanterns replaces #sparks, so refill it then)
  const embers = $('sparks', SVGGElement);
  if (embers.childElementCount !== 12) embers.replaceChildren(...Array.from({ length: 12 }, () => el('circle', { r: 0, opacity: 0 })));
  while (sparks.length > 12) sparks.shift();
  [...embers.children].forEach((c, i) => {
    const p = sparks[i];
    if (!p) return put(c, 'opacity', 0);
    put(c, 'cx', p.x.toFixed(1)); put(c, 'cy', p.y.toFixed(1)); put(c, 'r', (0.6 + 0.6 * p.life).toFixed(2));
    put(c, 'fill', pal('core')); put(c, 'opacity', Math.min(1, p.life * 2).toFixed(2)); // small, bright and crisp, winking out at the end
  });
}

// the lit paper, tinting with the flame. Unlit (the flame turned right down), paper is this dark, nearly covered by it
const UNLIT = '#1A1626', UNLIT_A = 0.93;
let sheenAt = 1;
function lightPaper({ size, flick, pulse, turned = 1 }: Flame) {
  document.querySelectorAll('.paperStop').forEach(n => put(n, 'stop-color', pal('paper')));
  put(byId('paperGlow', SVGElement), 'opacity', ((0.3 + 0.7 * size) * flick * pulse).toFixed(3));
  // the paper takes on the flame's colour, more so the brighter it burns; turned down (spot.ts), it goes dark with no light behind it
  const lit = (0.25 + 0.45 * size) * flick * pulse;
  put(byId('paperTint', SVGElement), 'fill', turned < 1 ? mix(UNLIT, pal('paper'), turned) : pal('paper'));
  put(byId('paperTint', SVGElement), 'opacity', (lit + (UNLIT_A - lit) * (1 - turned)).toFixed(3));
  if (turned !== sheenAt) { sheenAt = turned; document.querySelectorAll('.paperSheen').forEach(n => put(n, 'fill-opacity', turned.toFixed(3))); } // the paper's pale sheen over it all goes too (looked up only while that changes)
  // where a lantern's caps face the paper, they catch the flame's light
  document.querySelectorAll('.paperLit').forEach(n => { put(n, 'color', pal('paper')); put(n, 'opacity', ((0.35 + 0.55 * size) * flick * pulse).toFixed(3)); });
}

// ---- the candle's shine -------------------------------------------------------------------------------------------
// A bare flame lights what's round it (style.shine, where each grape that glints sits): the bronze's highlight, its reflection in
// the molten pool (sliding as the flame leans, as a reflection moves with what it reflects) at
// the crown, a highlight on each grape on the side facing it, and the marble slab warming round the foot, the foot's shadow
// on it pushed away from the lean. All of it follows this frame's flame.
// The hot air rising off the lantern, set by drawHeat (null without any): where it leaves, how strong, and the time.
/** The hot air rising off the lantern: where it leaves, how strong, and the time. */
export interface Heat { x: number; y: number; k: number; t: number }
export let heat: Heat | null = null;
// How much the hot air moves things at scene point (x, y), 0 to the heat's strength: the column (scene.ts HEAT_COLUMN)
// rising from where it leaves. LIGHT's heat() in background.ts bends the same column, so change the two together.
export function heatAt(x: number, y: number) {
  if (!heat) return 0;
  const { half: h0, widen, start, fade } = HEAT_COLUMN, up = heat.y - y, half = Math.max(1, h0 + widen * up);
  const step = (a: number, b: number, v: number) => { const u = Math.min(1, Math.max(0, (v - a) / (b - a))); return u * u * (3 - 2 * u); };
  return heat.k * step(0, start, up) * (1 - step(fade[0], fade[1], up)) * (1 - step(0.7 * half, half, Math.abs(x - heat.x)));
}
// A speck at (x, y) on its orbit, `dt` on: in the hot air it carries it up at HEAT_RISE a second at its
// strongest, and once out of it it sinks back a third of its lift a second, another offset on the orbit. Its lift, up.
export function liftDust(p: { lift: number }, x: number, y: number, dt: number) {
  return heat ? p.lift += (HEAT_RISE * heatAt(x, y - p.lift) - p.lift / 3) * dt : p.lift = 0;
}
// How far the wind carries a dust speck of radius r aside at s, k for its ring: at once, the lighter the further and the
// sooner (a heavy one lags a fifth of a second). It's an offset on its orbit, so it drifts back as the gust eases.
const gustAside = (s: number, r: number, k: number) => GUST(s - 0.12 * r) * k / r;
// How far the wind has carried smoke `age` seconds old aside since it was let go at s - age: as far as it's carried a
// middling near speck of dust (radius 1.3, the near dust's 0.7 to 1.9) over that time, so the two drift together.
export const smokeDrift = (s: number, age: number) => gustAside(s, 1.3, 14) - gustAside(s - age, 1.3, 14);
// Smoke, drawn by the background shader (background.ts plume and trailSmoke). Plumes rise, widen, curl and drift with the wind,
// each let go from where it starts over its first `rel` seconds, every bit fading as it ages to PLUME.life (scene.ts,
// with its size and opacity, the flame's lanes SMOKE and the let-go times). The flame lets one go from its tip now and
// then, on lanes keyed to the wall clock alone (scorch's kind, scorchClock) so every window lets it go at once: one
// every minute or two however it burns, and more lanes opening as it burns harder (`from`, the strength each opens at),
// so it smokes more often the busier things get.
// It lets go one at a time: one that comes up while another is going is let pass, and the one going carries on. A
// scorched moth's singe lets one go from where its wing touched, and as it flies off it leaves a trail: the points it
// passed over TRAIL.secs after the hit (scene.ts TRAIL), joined to the moth while it's still smoking. At most SMOKERS
// moths smoke at once (scorchStep starts no more), so their smoke always fits the shader's PLUMES and TRAIL_POINTS and
// none of it is ever dropped.
// The flame's plume the lanes let go at `now` (wall ms) burning at `strength`, the earliest begun if two are: its key
// (lane:slot) and seconds in, or null.
export function smokeAt(now: number, strength: number) {
  let out: { key: string, t: number } | null = null;
  for (const [i, lane] of SMOKE.entries()) {
    const e = strength >= lane.from && scorchClock(`candle:smoke:${i}`, now, { ...lane, length: SMOKE_REL + PLUME.life });
    if (e && !(out && out.t >= e.t)) out = { key: `${i}:${e.slot}`, t: e.t };
  }
  return out;
}
let flamePlume: { key: string, from: number, at: Point } | null = null; // the flame's plume going: its key, when it was let go (wall ms) and where
// The smoke this frame. plumes: each [x, y, seconds in, strength, seed, rel, curl, drift, base x, base y], the flame's
// first, from `tip` (its live tip, null without a bare flame) at the flame's `strength`, then the singes. Each plume's
// newest smoke rises from its base: the flame's live tip, so its smoke always leaves the flame however it leans. Each of
// the flame's has its own shape, seeded from its lane and slot so every window draws the same one. trail: each point where
// it was left, carried aside by the wind since (smokeDrift) and curled across its path, and its age in seconds, each trail's head
// first, with an age of -1 parting one moth's trail from the next.
export function smoke(now: number, s: number, strength: number, tip: Point | null) {
  const plumes: number[][] = [], trail: number[][] = [];
  if (!tip) flamePlume = null;
  else {
    if (flamePlume && now < flamePlume.from) flamePlume = null; // the clock went back
    const e = smokeAt(now, strength), life = (SMOKE_REL + PLUME.life) * 1000, from = e ? now - e.t * 1000 : 0;
    if (e && (!flamePlume || from >= flamePlume.from + life)) flamePlume = { key: e.key, from, at: tip }; // not one that began while one was going
    if (flamePlume && now - flamePlume.from < life) {
      const rand = seeded(hash(`candle:smoke:${flamePlume.key}:shape`));
      plumes.push([...flamePlume.at, (now - flamePlume.from) / 1000, 0.5 + 0.5 * strength, 97 * rand(), SMOKE_REL, 0.5 + rand(), 2 * rand() - 1, ...tip]);
    }
  }
  for (const m of live.moths.values()) if (m.scorch?.hit && m.scorch.aim) {
    const sc = m.scorch, aim = m.scorch.aim, path = (sc.trail || []).filter(([, , at]) => sc.t - at < PLUME.life);
    plumes.push([...aim, sc.t - SCORCH.hit, 1, hash(m.key) % 97, SINGE_REL, 1, 0, ...aim]);
    if (!sc.trailDone) { // joined to the moth where it's drawn now, in place of a point it left this frame before it moved
      if (path.at(-1)?.[2] === sc.t) path.pop();
      const last = path.at(-1);
      path.push([m.x, m.y, sc.t, last ? last[3] + Math.hypot(m.x - last[0], m.y - last[1]) : 0]);
    }
    if (trail.length && path.length) trail.push([0, 0, -1]);
    // each point carried aside by the wind since it was left, and curled into Ss across the path by how far along it it
    // is, swelling in over its first third of a second and travelling slowly along it; its head (the newest) first
    const seed = hash(m.key) % 97, head: Vec3[] = [];
    path.forEach(([x, y, at, along], i) => {
      const [ax, ay] = nth(path, Math.max(0, i - 1)), [bx, by] = nth(path, Math.min(path.length - 1, i + 1)), d = Math.hypot(bx - ax, by - ay) || 1;
      const curl = TRAIL.s * Math.min(1, (sc.t - at) / 0.3) * Math.sin(along * 2 * Math.PI / TRAIL.length - sc.t * 1.3 + seed);
      head.unshift([x + smokeDrift(s, sc.t - at) - curl * (by - ay) / d, y + curl * (bx - ax) / d, sc.t - at]);
    });
    trail.push(...head);
  }
  return { plumes, trail };
}
const HEAT_RISE = 11; // how fast the hot air carries dust up at its strongest, units a second
// The hot air rising off the lantern this frame (style.heat), for drawLight, the background and the tip smoke leaves from:
// from style.heat.at, swinging with the lantern, or its bare flame's tip (stepFlame), as strong as the flame burns.
export function drawHeat(s: number, { size, tip }: Flame) {
  const h = style.heat;
  if (!h || AMBIENT) { heat = null; return; }
  const [x, y] = h.at ? rot(...h.at) : tip;
  heat = { x, y, k: h.k * size, t: s % (2 * Math.PI) };
}
export function drawShine(s: number, { size, flick, pulse, base, tip }: Flame) {
  const shine = style.shine;
  if (!shine || AMBIENT) return;
  const [fx] = style.flame, bright = (0.3 + 0.7 * size) * pulse, core = pal('core');
  // the flame's lean (its middle tongue's tip, about 70 of the outer's 96 up), in the scene
  const lean = (tip[0] - base[0]) * 70 / 96;
  const pool = byId('cdPoolGlint', SVGEllipseElement);
  put(pool, 'cx', (fx + lean * 0.6 + Math.sin(s * 5.3) * 0.6).toFixed(1)); put(pool, 'rx', (2.4 + 0.6 * flick + 0.3 * Math.sin(s * 7)).toFixed(1));
  put(pool, 'fill', core); put(pool, 'opacity', (0.55 * bright).toFixed(2));
  [...byId('cdPedestalGlints', SVGGElement)?.children ?? [], ...byId('cdGrapeGlints', SVGGElement)?.children ?? []].forEach((c, i) => { // the pedestal's bunch first, as style.shine
    const [x, y] = nth(shine, i), dx = fx + lean - x, dy = style.light[1] - y, d = Math.hypot(dx, dy), ph = i * 2.39; // spread round the twinkle
    put(c, 'cx', (x + dx / d * 2.4).toFixed(1)); put(c, 'cy', (y + dy / d * 2.4).toFixed(1)); put(c, 'fill', core);
    put(c, 'opacity', (0.4 * flick * bright * (0.55 + 0.45 * Math.sin(s * 1.7 + ph) ** 2)).toFixed(2));
  });
  put(byId('cdWarmG', SVGRadialGradientElement), 'color', mix(pal('paper'), '#ffffff', 0.6));
  put(byId('cdWarm', SVGEllipseElement), 'opacity', ((0.4 + 0.15 * flick) * bright).toFixed(2));
  put(byId('cdFootShadow', SVGEllipseElement), 'cx', (fx - lean * 0.5).toFixed(1));
  // the bronze (lanterns.ts cdBronze), shaded across each part's curve: its highlight, held where the flame above reflects,
  // takes a little of the flame's colour, and is as bright as the flame burns and flickers
  const BRONZE = '#6E4220'; // the bronze's middle tone, between its dark edges (lanterns.ts cdBronze)
  put(byId('cdBronze', SVGLinearGradientElement)?.children[3], 'stop-color', mix(BRONZE, mix(mix(BRONZE, '#F2C28A', 0.55), core, 0.3), Math.min(1, bright * flick)));
}

// The candle's vine leaves and tendrils (class cdLeaf, lanterns.ts flutter) move in the wind: each turns about its stem
// toward downwind by how far it points from it (up to twice as far for one pointing into the wind, not at all for one
// already pointing with it) times the gust's strength and 6 degrees, by its weight (smaller leaves more), plus a faint
// flutter of its own. A gust reaches the vine from its upwind side: each leaf feels it later the further downwind it is. A
// leaf also grows about its stem, to 3.5 times as drawn on the lower vine (`low` 1) and a sixth of the way there at the
// top (0). Found and
// read once after each redraw (drawHang clears cdLeaves), and only written when it turns by half a degree or grows.
export function drawLeaves(s: number) {
  live.cdLeaves ??= [...document.querySelectorAll('.cdLeaf')].map(e => {
    const [x = 0, y = 0] = (e.getAttribute('data-at') || '0 0').split(' ').map(Number), low = e.getAttribute('data-low');
    return { e, x, y, k: +(e.getAttribute('data-k') || 1), low: low === null ? -1 : +low, deg: +(e.getAttribute('data-deg') || 0), ph: (x * 0.37 + y * 0.11) % 6.283 };
  });
  const from = Math.sign(GUST(s)) || 1; // the wind's direction this frame: 1 blowing to the right
  for (const { e, x, y, k, low, deg, ph } of live.cdLeaves) {
    const g = GUST(s - 0.15 - ph * 0.03 - from * (x - 340) * 0.004), down = g > 0 ? 90 : -90;
    let turn = ((down - deg) % 360 + 360) % 360; // how far round to downwind, -180 to 180, over the top when it points straight into the wind
    if (turn > 180 || (turn === 180 && down < 0)) turn -= 360;
    const a = k * (6 * Math.abs(g) * turn / 90 + 0.12 * Math.sin(s * (3 + ph * 0.3) + ph)), grow = low < 0 ? 1 : 1 + 2.5 * (1 + 5 * low) / 6;
    put(e, 'transform', `rotate(${(Math.round(a * 2) / 2).toFixed(1)} ${x} ${y})` + (grow === 1 ? '' : ` translate(${x} ${y}) scale(${grow.toFixed(2)}) translate(${-x} ${-y})`));
  }
}

// The light around the lantern, drawn by the WebGL background: a breathing halo, the rings tinting with the flame, the
// dust, and the moths' shadows.
export function drawLight(dt: number, s: number, { size, flick, pulse, turned = 1, base, tip, spine, turb, tear, blue }: Flame) {
  const [gx, gy] = lightAt();
  const breathe = Math.sin(s * 1.1) * 0.5 + 0.5, strength = Math.max(level, cool * 0.6);
  // rings ripple outward (the inner one swells first) and swing with the lantern, centred where its body hangs (round a
  // standing candle's flame instead, since its body runs down below)
  const ringAt = (r: number, i: number) => r * (0.88 + 0.12 * level) * (1 + 0.03 * Math.sin(s * 1.1 - (2 - i) * 0.9));
  const ringR: Vec3 = [ringAt(250, 0), ringAt(190, 1), ringAt(135, 2)];
  // dust drifts around the light; the far specks fill the dark out to the edges. A speck stays lit for most of a
  // slow cycle (about 40 seconds) and now and then fades out and back over a few seconds, so its brightness mostly
  // changes as it drifts through light and shadow, not from twinkling
  const fadeOut = (t: number, ph: number) => 1 - Math.max(0, Math.sin(t + ph)) ** 6;
  // The wind carries each speck sideways (gustAside), further than the lantern swings, with a little lift and swirl of its own
  const blow = (p: { r: number, ph: number }, k: number): Point => { const g = gustAside(s, p.r, k); return [g, -Math.abs(g) * 0.15 + g * 0.2 * Math.sin(s * 0.9 + p.ph)]; };
  dust.forEach((p, i) => {
    p.a += p.w * dt;
    const d = p.d + Math.sin(s * 0.3 + p.ph) * 18, [wx, wy] = blow(p, 14);
    const x = gx + wx + Math.cos(p.a) * d + Math.sin(s * 0.7 + p.ph) * 6, y = gy + wy + Math.sin(p.a) * d * 0.9 + Math.cos(s * 0.5 + p.ph) * 6;
    dustData.set([x, y - liftDust(p, x, y, dt), p.r,
      (0.15 + 0.75 * strength) * (DUST_DEBUG || fadeOut(s * 0.15, p.ph)) * turned], i * 4); // no fading with ?dustdebug
  });
  farDust.forEach((p, i) => {
    p.a += p.w * dt;
    const d = p.d + Math.sin(s * 0.25 + p.ph) * 22, [wx, wy] = blow(p, 16);
    const x = CX + wx + Math.cos(p.a) * d * VIEW.kx + Math.sin(s * 0.6 + p.ph) * 10, y = CY + Math.sin(p.a) * d * 0.9 * VIEW.ky + wy + Math.cos(s * 0.45 + p.ph) * 10;
    dustData.set([x, y - liftDust(p, x, y, dt), p.r,
      (0.2 + 0.25 * strength) * fadeOut(s * 0.11, p.ph) * turned], (dust.length + i) * 4);
  });
  const remote = AMBIENT && REMOTE ? remoteLight() : null;
  const dim = style.dim ?? 1; // a pierced brass lantern lets out less light than paper
  // the edge below the flame that bounds its light (holder: its height and half-width, a burner cup or a candle's rim)
  // throws a fan straight down, seen from the flame core's middle (18 up its 40), in the lantern's own units, so the fan
  // breathes with it
  const flameY = style.flame[1] - 18 * size * style.flame[2];
  const casters = AMBIENT ? [] : [...live.moths.values()].flatMap(m => m.shade ? [m.shade] : []);
  const holder = style.holder;
  drawBackground({
    ringC: style.stands ? [gx, gy] : rot(340, 330), ringR, ringA: (0.55 + 0.45 * Math.max(level, cool * 0.5)) * dim * turned,
    ringCol: [0, 1, 2].map(i => mix(nth(WARM.rings, i), nth(COOL.rings, i), cool)),
    // on a second display the glow centres on the lantern's light off its edge (it's only drawn there as the dust's light)
    glowC: remote ? remote.c : [gx, gy], glowR: (150 + 90 * level + 25 * cool + 14 * breathe) * (remote ? remote.scale : 1), glowA: (0.12 + 0.45 * Math.max(level, cool * 0.6)) * flick * pulse * dim, glowCol: pal('glow'),
    lightC: remote ? remote.c : [gx, gy], lightScale: remote ? remote.scale : Math.max(VIEW.kx, VIEW.ky), lightR: 22 + 14 * size,
    airA: AMBIENT && !remote ? 0 : (0.05 + 0.22 * strength) * flick * pulse * dim, dustCol: pal('core'), shadows: casters, sway: swayAngle * Math.PI / 180, heat,
    ...AMBIENT ? { plumes: [], trail: [] } : smoke(Date.now(), s, strength, heat && style.shine ? [heat.x, heat.y] : null),
    drift: Array.from({ length: 13 }, (_, i) => smokeDrift(s, i * PLUME.life / 12)), // background.ts smokeDrift samples it
    caps: style.caps ? [style.caps[2] / (style.light[1] - style.caps[0]), style.caps[2] / (style.caps[1] - style.light[1]), 0, 0]
      : holder ? [0, holder[1] / Math.max(4, holder[0] - flameY), holder[0] - style.light[1], style.taper ?? 0] : [0, 0, 0, 0],
    // the caps' fans spread from the light on the lantern's axis, unslid by the twist: the caps and the drop hang there
    capsC: remote ? remote.c : rot(...style.light),
    dangle: style.taper ? tasselAngle * Math.PI / 180 : 0, // the finial swings about its hook (6 above the oval the fan starts closing at; the oval's own 0.4 px of swing is left out), so its shadow swings with it
    // a standing flame's rim shades the room below from its corners (rimShade), seen from the live flame's base and tip
    flame: [...base, ...tip],
    // the flame, drawn by the shader (background.ts drawFlame): its scale, the time, and stepFlame's turbulence,
    // tearing and blue root, its opacity, how soft it is (a paper lantern's, seen through paper), and its colours (halo, tongues out to in, the blue)
    fire: !AMBIENT ? { scale: size * style.flame[2], t: s % 3600, // ponytail: the noise jumps once an hour as the time wraps
      spine, turb, tear, blue, alpha: pulse, soft: style.paper ? paperSoft : 0,
      cols: (['halo', 'outer', 'mid', 'core', 'base'] as const).map(k => pal(k)) } : null,
    rim: style.shadeFromHolder && holder && !remote ? [style.flame[0], holder[1], holder[0]] : [0, 0, 0],
    // each band seen from the flame's live centre: its slope, spread wide by the flame's size (about 18 across beside it)
    bandO: rot(style.flame[0] + farSlide / 2, flameY),
    // the Moroccan's far wall (background.ts drawFarWall), slid by the twist (farSlide), its brass lifted five sixths of
    // the way to the flame's colour at five sixths the brightness, and toward the flame's core as it burns brighter: the
    // room behind it brightens with the flame too, and a wall that didn't would fade into it at full flame
    farWall: style.farWall && !AMBIENT ? { slide: farSlide, heat, col: mix(mix(mix('#8A6A32', pal('paper'), 5 / 6), '#000000', 1 / 6), pal('core'), 0.65 * strength) } : null,
    bands: !remote ? measureBands().map(([y, h, r]): Point => [(y - flameY) / r, (h + 18 * size * style.flame[2]) / r]) : [],
  } satisfies Light);
}

// ---- scorched moths ----------------------------------------------------------
// On a lantern whose flame is bare and in reach (style.scorches), a session moth whose PR has failing checks flies too
// close to the flame once a minute until they pass. There's a puff and sparks at the touch, then it darts about with its wing
// tips smoking and its wings charred a little, until they heal. Each moth's wall-clock time splits into `slot`-second
// slots, shifted by its own seeded phase so red moths don't scorch in step; each slot holds one episode `length` long,
// starting at a seeded point in the slot's first `window` seconds. A moth must be eligible within `start` of that start,
// or it waits for the next slot. The flame touches it `hit` seconds in. All in seconds. The schedule reads only the key
// and the wall clock, so every window (app, panel, screensaver) scorches a moth at the same moments.
// ?scorch is a demo: no moth lands, every one is eligible, failing checks or not, and each scorches every 15 seconds,
// as long as its smoke lasts.
const SCORCH_DEMO = devToggle('Demo', 'scorch', 'scorch demo', false, 'Every moth flies into the candle\'s flame every 15 seconds, failing checks or not (reloads the page)', () => location.reload());
export const SCORCH = SCORCH_DEMO ? { slot: 15, window: 1, length: 13, start: 0.5, hit: 3 } : { slot: 60, window: 30, length: 20, start: 0.5, hit: 3 };
const SCORCH_CHAR = '#5B4636'; // the wings' char, a warm brown
// The live outer tongue in the scene, set by frame() on a scorching lantern (null otherwise): centre x, half-width, height.
let tongue: { cx: number, half: number, height: number } | null = null;
// The episode in progress for `key` at wall-clock `now` (ms): its slot and the seconds since it started, or null.
export function scorchClock(key: string, now: number, plan: { slot: number, window: number, length: number } = SCORCH) {
  const { slot, window: span, length } = plan, at = now / 1000 - seeded(hash(key + ':scorch'))() * slot, n = Math.floor(at / slot);
  const t = at - n * slot - seeded(hash(key + ':scorch:' + n))() * span;
  return t >= 0 && t < length ? { slot: n, t } : null;
}
// Where an episode is at `t`: approach, recoil (a second after the hit), agitated, then settling over its last 6 seconds;
// `a` the agitation and `char` the wings' tint toward SCORCH_CHAR.
export function scorchFlight(t: number, { hit, length } = SCORCH) {
  const calm = length - 6, fade = t >= length ? 0 : t < calm ? 1 : ((u: number) => u * u * (3 - 2 * u))((length - t) / (length - calm));
  return { phase: t < hit ? 'approach' : t < hit + 1 ? 'recoil' : t < calm ? 'agitated' : 'settling',
    a: t < hit + 1 ? 0 : fade, char: t < hit || t >= length ? 0 : 0.2 * (length - t) / (length - hit) };
}
// One moth's episode, once a frame (mothTarget; `flying` only in its home-drift branch). It starts within `start` of a
// scheduled start while the moth is eligible; before the hit, losing eligibility (landing, leaving, green checks, GitHub
// off, another lantern) ends it with nothing to show; after the hit it runs out its length, steered and smoking only
// while flying, unless the lantern changes. At the hit it throws 5 sparks into the flame's pool, less the scorch
// sparks still alive, so scorches never hold more than 5 of its 12. Touches no DOM; m.scorch exists only during one.
export function scorchStep(m: Pick<Moth, 'key' | 'session' | 'size' | 'scorch'> & { home?: Point | undefined }, flying: boolean, now = Date.now()): Scorch | null {
  const red = () => flying && tongue && style.scorches && (SCORCH_DEMO || m.session?.github?.some(p => p.need === 'failing'));
  if (!m.scorch && !red()) return null; // nothing to do, and no seeded draws
  const at = scorchClock(m.key, now), sc = m.scorch;
  let e: Scorch;
  if (!sc) {
    if (!at || at.t >= SCORCH.start || !tongue || !m.home || [...live.moths.values()].filter(o => o.scorch).length >= SMOKERS) return null; // too many smoking: next time
    const rand = seeded(hash(`${m.key}:scorch:${at.slot}:touch`));
    e = m.scorch = { slot: at.slot, t: at.t, hit: false, flying, rand, up: 0.25 + 0.25 * rand(), side: stretch(m.home)[0] < tongue.cx ? -1 : 1 };
  } else if (!at || at.slot !== sc.slot || !style.scorches || (!sc.hit && !red())) return m.scorch = null;
  else e = Object.assign(sc, { t: at.t, flying });
  if (!e.hit && tongue) e.aim = [tongue.cx + e.side * (tongue.half + 8 * m.size), style.flame[1] - e.up * tongue.height]; // a wing tip at the edge
  if (!e.hit && e.t >= SCORCH.hit && e.aim) {
    e.hit = true;
    const [fx, fy, k] = style.flame, lit = sparks.filter(p => p.scorch && p.life > 0).length;
    for (let i = lit; i < 5; i++) sparks.push({ x: 340 + (e.aim[0] - fx) / k, y: FLAME_BASE + (e.aim[1] - fy) / k, scorch: true, life: 1,
      vx: e.side * (8 + 30 * e.rand()) / k, vy: -(15 + 40 * e.rand()) / k });
  }
  return e;
}
// ---- moths -------------------------------------------------------------------
// Focus mode (live.focus, card.ts toggleFocus): every other session's moth steps back as a ghost moth (stale.ts), drifting by
// its home and never landing, its fireflies and the lamp's review fireflies as wisps, none of them hoverable, so the focused
// moth is the only one on the lantern. Agents step back with their session: the focused one's own gather by the moths that
// started them (mothTarget). It eases in and out (focusOn) for the session it was last on (focusFor), so turning it off brings them
// back the way they went.
let focusOn = 0, focusFor: string | null = null;
function stepFocus(dt: number) {
  if (live.focus) focusFor = live.focus;
  focusOn += ((live.focus ? 1 : 0) - focusOn) * Math.min(1, dt * 5);
  if (Math.abs(focusOn - Math.round(focusOn)) < 0.002) focusOn = Math.round(focusOn); // settled, so it's all ghost, or off, exactly
  if (!focusOn) focusFor = null;
}
const FALLBACK_BOX: Box = [40, 20, 600, 600]; // the visible area before the page first lays out (fitView)
// whether a fan `d` from x,y, round angle `a` and `span` either side of it, is inside the box (its ends and middle)
const fits = (x: number, y: number, d: number, a: number, left: number, right: number, top: number, bottom: number) => {
  const px = x + Math.cos(a) * d, py = y + Math.sin(a) * d;
  return px >= left && px <= right && py >= top && py <= bottom;
};
const fanFits = (x: number, y: number, d: number, a: number, span: number, left: number, right: number, top: number, bottom: number) =>
  fits(x, y, d, a - span, left, right, top, bottom) && fits(x, y, d, a, left, right, top, bottom) && fits(x, y, d, a + span, left, right, top, bottom);
const FAN_TURN = 0.13, FAN_TURNS = 48; // the step a fan turns by to fit the window (radians), and how many to try, half each way
const FAN_REACH = 30; // how far an agent sits from the moth that started it in focus mode, per unit of their two sizes
const FOCUS_PACE = 0.2; // how fast the review fireflies round the lamp circle in focus mode, as a share of their own speeds
// an agent's size: in focus mode one its session started itself grows to a supervisor's
const agentSize = (m: AgentMoth) => m.parentId === focusFor && !m.by ? m.base + Math.max(0, SIZE.supervisor - m.base) * focusOn : m.base;
// the dev panel's way in without a card: each press focuses the next session's moth, and off after the last
devButton('Demo', 'focus mode', 'Focus mode on the next session moth in turn (off after the last), as its card\'s focus button does', () => {
  const ids = [...live.moths.values()].flatMap(m => m.parentId === undefined && !m.satellite && !m.leaving ? [m.key] : []);
  const next = ids[ids.indexOf(live.focus ?? '') + 1];
  const id = next ?? live.focus; // the next one, or the last again to turn it off
  if (id) toggleFocus(id);
});
// The dev panel's focus mode with agents, on this page only: a made-up session, focused, with two agents of its own (one with
// an agent of its own) and a message going round them every two and a half seconds. Again to end it.
const DEMO = 'demo-focus';
let demoTalk: ReturnType<typeof setInterval> | undefined;
devButton('Demo', 'focus with agents', 'A made-up session in focus mode, with two agents (one with its own agent) messaging each other (this page only); again to end it', () => {
  clearInterval(demoTalk);
  if (demo.session) { demo.session = null; if (live.focus === DEMO) toggleFocus(DEMO); sync(); return; }
  demo.session = { id: DEMO, state: 'working', title: 'Demo: focus mode with agents', activity: 'Planning the demo', subagents: [
    { id: 'lead', type: 'opus-implement', description: 'Demo lead agent' },
    { id: 'scout', type: 'Explore', description: 'Demo scout agent' },
    { id: 'helper', type: 'sonnet-implement', description: 'Demo helper the lead started', parent: 'lead' },
  ] };
  sync();
  if (live.focus !== DEMO) toggleFocus(DEMO);
  const k = (a: string) => `${DEMO}/${a}`, route: [string, string][] = [[DEMO, k('lead')], [k('lead'), k('helper')], [k('helper'), k('lead')], [k('scout'), DEMO]];
  let i = 0;
  demoTalk = setInterval(() => { const r = nth(route, i++ % route.length); sendMessage(r[0], r[1]); }, 2500);
});
// the focused session's own moth, or one of its side sessions
const inFocus = (m: Moth, id: string) => m.parentId === undefined && (m.key === id || m.satellite === id);
// a session moth, or an agent by its session's
const awayOf = (m: Moth) => {
  const own = m.parentId === undefined ? m : live.moths.get(m.parentId);
  return focusFor && own && !inFocus(own, focusFor) ? focusOn : 0;
};
// A moth stepping back fades out of the SVG as its ghost fades in, drawn by the shader like the stale ghosts (a session's ghost-sized, an agent's smaller by as much),
// at the moth's place and its wingbeat (a ghost's never asks for the full frame rate). True once it's all ghost.
function stepBack(m: Moth, s: number, dt: number) {
  const away = m.away ?? 0, gone = away === 1;
  if (away) {
    m.rate ??= wingRate(m.key);
    if (gone) m.beat = (m.beat ?? m.phase) + 22.4 * m.rate * dt; // mothWings keeps it beating until then
    ghostMoth(m.x, m.y, m.size / SIZE.session, m.beat ?? m.phase, 0.7 * Math.sin(s * 0.17 + m.phase), 0.14 * away);
  }
  put(m.g, 'visibility', gone ? 'hidden' : 'visible');
  if (m.parentId === undefined) { put(m.thread, 'visibility', gone ? 'hidden' : 'visible'); for (const g of m.gilt) put(g, 'visibility', gone ? 'hidden' : 'visible'); }
  return gone;
}
// A session moth's home eases toward the spot sync gave it, so when sessions come or go the others slide over to make
// room rather than jump (about 95% there in two seconds). It goes round the ring (ringHome), the short way, never
// across it: homes stay in the order they sit round it, which keeps landed moths' lines from crossing (perchAt).
export function glideHome(m: SessionMoth, dt: number) {
  if (!m.home || !m.spot) return;
  const k = 1 - Math.exp(-1.5 * dt), [a, r] = ringPolar(m.home), [b, s] = ringPolar(m.spot);
  const turn = (b - a + 3 * Math.PI) % (2 * Math.PI) - Math.PI; // the short way round
  m.home = ringPoint(a + turn * k, r + (s - r) * k);
}
// A landed moth's fidgets, off the wall clock like the scorch schedule (scorchClock), so every window shows them at the
// same moments: its time splits into `slot`-second slots, shifted by its own seeded phase, and each holds one fidget
// starting at a seeded point in the slot's first `window` seconds. Mostly a breath, `breathe` seconds long: its wings
// open over 3s, stay open a moment, and close over 3s. Once it has waited 15 minutes it's restless, and about one slot
// in three is a hop instead, `hop` seconds long, landing on its new spot `lift` of the way in. All in seconds.
export const FIDGET = { slot: 16, window: 8, breathe: 8, hop: 1.6, lift: 0.35 };
const fidgetPhase = (key: string) => seeded(hash(key + ':fidget'))();
// Slot n of moth `key`'s fidgets, for a session waiting since `ws` (ms, 0 if it isn't): when it starts (wall-clock
// seconds) and what it is.
export function fidgetSlot(key: string, n: number, ws: number) {
  const rand = seeded(hash(`${key}:fidget:${n}`)), start = (n + fidgetPhase(key)) * FIDGET.slot + rand() * FIDGET.window;
  return { start, kind: ws && start * 1000 - ws >= 15 * 60000 && rand() < 0.35 ? 'hop' : 'breathe' } as const;
}
// The slot of the last hop moth `key` has landed from by wall-clock `now` (seconds), or undefined if it hasn't hopped.
function lastHop(key: string, ws: number, now: number): number | undefined {
  if (!ws) return;
  for (let n = Math.floor(now / FIDGET.slot - fidgetPhase(key)); ; n--) {
    const { start, kind } = fidgetSlot(key, n, ws);
    if (start * 1000 < ws + 15 * 60000) return; // ponytail: walks back a slot at a time; it stops at the first hop or once it's before the moth got restless
    if (kind === 'hop' && now - start > FIDGET.hop * FIDGET.lift) return n;
  }
}
// Where a moth heads this frame, how briskly it eases there (settle's stiffness, see mothMove) and how fast it beats its
// wings: flying off, circling its session's moth, landed on the lantern (fidgeting now and then), or drifting near
// home. One that has flown far enough off is removed, and gets null.
/** Where a moth heads this frame (mothTarget). */
interface Aim { tx: number; ty: number; ease: number; flap: number; needsMe: boolean }
export function mothTarget(k: string, m: Moth, dt: number, s: number): Aim | null {
  let tx: number, ty: number, ease = 2.4, flap = 22.4, flying = false; // flap in radians per second, about 3.6 wingbeats a second
  const own = m.parentId === undefined ? m : null; // a session's moth, not an agent's
  const orbit = own?.satellite ? sessionMoth(own.satellite) : undefined;
  if (own && orbit?.home) { // a satellite's home circles its parent's, slowly
    const a = own.phase + s * 0.12;
    own.home = [orbit.home[0] + Math.cos(a) * 62, orbit.home[1] + Math.sin(a) * 44];
  } else if (own?.spot) glideHome(own, dt);
  const parent = m.parentId === undefined ? undefined : live.moths.get(m.parentId);
  if (m.parentId !== undefined && (!parent || parent.leaving)) m.leaving = true;
  // a session waiting on you lands; so does an idle one (nothing running, e.g. after /compact), resting without the violet
  // (with ?scorch none lands, so there's always a moth in the air to scorch)
  // In focus mode only the focused session (and its side sessions) lands.
  const needsMe = !SCORCH_DEMO && !m.leaving && !m.parentId && (m.session?.state === 'waiting' || m.session?.state === 'idle') && !(live.focus && !inFocus(m, live.focus));
  // Where it lands, or would: its spot follows its home round as that glides. It's worked out on the lantern at rest, so
  // it stays put on the paper as the lantern sways and a landed moth rides it without sliding. A flying moth would land
  // on the fresh landing's spot (alongFor).
  if (own?.home) {
    const ws = own.session?.waitingSince || 0;
    if (!needsMe) own.along = alongFor(own.key);
    else {
      if (!own.wasLanded) own.rand = seeded(hash(`${own.key}:${ws}`)); // this landing's dice, the same in every window
      // the spot of its last hop, off the wall clock alone, so every window has it in the same place however long it's been
      // open, snoozed or not (a snoozed one eases over without the hop). ponytail: lastHop every frame; it walks back
      // about three slots to the last hop
      own.hopSlot = lastHop(own.key, ws, Date.now() / 1000);
      own.along = alongFor(own.key, own.hopSlot);
    }
    // worked out afresh only when something it depends on changes, so a settled lantern pays nothing for it
    const key = `${own.home}|${own.along}|${style.name}|${VIEW.kx}|${VIEW.ky}`;
    if (own.perchKey !== key) { own.perch = perchAt(own.home, own.along); own.perchKey = key; }
  }
  if (m.leaving) {
    // it flies straight out from the lantern to past the window's far corner, and goes only once its wings are clear of every edge
    const ang = Math.atan2(m.y - CY, m.x - CX), [bx, by, bw, bh] = VIEW.box ?? FALLBACK_BOX, far = Math.hypot(bw, bh) / 2 + 100;
    tx = CX + Math.cos(ang) * far; ty = CY + Math.sin(ang) * far; ease = 1.3;
    const pad = WING_REACH * m.size;
    if ((m.x < bx - pad || m.x > bx + bw + pad || m.y < by - pad || m.y > by + bh + pad) && !m.flies?.size) { dropMoth(k, m); return null; } // its fireflies drift off first
  } else if (parent && m.parentId !== undefined && live.focus === m.parentId) {
    // In focus mode an agent gathers by the moth that started it (its session's, or the agent's that started it), fanned
    // out with its siblings (fan, state.ts sync) on that moth's far side from the lamp, and drifts gently in place, all
    // inside the window, its wings clear of the edges and the drag strip. Where that side runs off the window (a moth near
    // an edge or in a corner) the whole fan turns round, a step at a time either way, to the nearest way it all fits, and
    // stays turned that way (turn) while it has to, so it doesn't swing over to the other side and back as its moth
    // drifts. What still doesn't fit (a big family in a corner) squeezes in against the edges.
    const by = m.by ? live.moths.get(m.by) : undefined, host = by && !by.leaving ? by : parent;
    const d = FAN_REACH * (host.size + m.size), [bx, by0, bw, bh] = VIEW.box ?? FALLBACK_BOX, pad = WING_REACH * m.size;
    const left = bx + pad, right = bx + bw - pad, top = roof() + pad, bottom = by0 + bh - pad;
    const out = Math.atan2(host.y - CY, host.x - CX), span = m.span ?? 0, from = fanFits(host.x, host.y, d, out, span, left, right, top, bottom) ? 0 : m.turn ?? 0;
    let turn = 0;
    for (let k = 0; k <= FAN_TURNS; k++) {
      const t = from + (k & 1 ? 1 : -1) * (k + 1 >> 1) * FAN_TURN;
      if (fanFits(host.x, host.y, d, out + t, span, left, right, top, bottom)) { turn = t; break; }
    }
    const b = out + (m.turn = turn);
    const a = b + (m.fan ?? 0);
    tx = Math.min(right, Math.max(left, host.x + Math.cos(a) * d + Math.sin(s * 0.5 + m.phase) * 8));
    ty = Math.min(bottom, Math.max(top, host.y + Math.sin(a) * d + Math.cos(s * 0.4 + m.phase) * 6));
    ease = 3;
  } else if (parent && m.parentId !== undefined) {
    // subagents circle their own session's moth
    m.a += m.speed * dt;
    const r = m.r + Math.sin(s * 2.1 + m.phase) * 6;
    tx = parent.x + Math.cos(m.a) * r; ty = parent.y + Math.sin(m.a) * r * 0.75;
    ease = 8; flap = 29;
  } else if (needsMe && own?.perch) {
    // land with the wing joint on the paper (the joint sits 2,6 from the moth's position)
    const ws = own.session?.waitingSince || 0, now = Date.now() / 1000, perch = own.perch;
    [tx, ty] = rot(perch[0], perch[1]); tx += 2 * own.size; ty += 6 * own.size; ease = 4;
    // which spot this frame's target came from: it rides that one as it moves, and eases over to a new one after a hop,
    // or when its home glides over to the other side of the lantern
    own.perchAim = `${own.hopSlot}${Math.sign(perch[0] - 340)}`;
    // Breaths and hops (fidgetSlot) run off the wall clock, so every window shows them at the same moments. Snoozed ones stay still.
    own.fidget = '';
    if (!own.session?.snoozed) {
      const n = Math.floor(now / FIDGET.slot - fidgetPhase(own.key)), { start, kind } = fidgetSlot(own.key, n, ws), into = own.into = now - start;
      if (into > 0 && into < FIDGET[kind]) {
        own.fidget = kind;
        // a hop lands on a new spot along its line (lastHop moves it there `lift` of the way in)
        if (kind === 'hop') ty -= HOP * Math.sin(Math.PI * into / FIDGET.hop);
      }
    }
  } else {
    // stay near home, drifting lazily
    flying = true;
    const [hx, hy] = stretch(own?.home ?? [CX, CY]);
    tx = hx + Math.sin(s * 0.5 + m.phase) * 24 + Math.sin(s * 1.3 + m.phase * 2) * 8;
    ty = hy + Math.cos(s * 0.4 + m.phase) * 18 + Math.sin(s * 1.7 + m.phase) * 6;
  }
  // a scorch steers only a moth drifting near home. It flies into the flame and off it, then darts about as it settles
  const sc = scorchStep(m, flying && !m.away); // a ghost keeps out of the flame
  if (sc?.hit && !sc.trailDone) { // a point on its smoke trail as it flies away, and the last where it is as the smoke stops following it
    const done = sc.t - SCORCH.hit >= TRAIL.secs, last = sc.trail?.at(-1), flown = last ? Math.hypot(m.x - last[0], m.y - last[1]) : 0;
    if (done || !last || (sc.trail?.length ?? 0) < TRAIL.most && (sc.t - last[2] >= TRAIL.every || flown >= TRAIL.apart)) {
      sc.trailDone = done; (sc.trail ??= []).push([m.x, m.y, sc.t, (last?.[3] ?? 0) + flown]); // with how far along its path it is
    }
  }
  if (sc && flying) {
    const { phase, a } = scorchFlight(sc.t), ph = m.phase, aim = sc.aim ?? [tx, ty];
    if (phase === 'approach') { [tx, ty] = aim; flap = 26; }
    else if (phase === 'recoil') { tx = aim[0] + sc.side * 70; ty = aim[1] - 45; ease = 7; flap = 34; }
    else { // flustered on its way home: slower than calm, on a lazy weave side to side and a little up and down, with a singed moth's jitter over it
      tx += a * (34 * Math.sin(1.4 * s + ph) + 7 * Math.sin(5.3 * s + 2 * ph)); ty += a * (14 * Math.cos(1.1 * s + ph) + 4 * Math.sin(4.9 * s + ph));
      ease = 2.4 - 1.3 * a; flap = 22.4 + 10 * a;
    }
  }
  return { tx, ty, ease, flap, needsMe };
}

export function dropMoth(k: string, m: Moth) {
  m.g.remove(); m.zz?.forEach(t => t.remove());
  if (m.parentId === undefined) {
    m.thread?.remove(); m.gilt?.forEach(g => g.remove()); m.giltGrads?.forEach(g => g.remove()); zones.delete(m.zone); if (m.flyZone) zones.delete(m.flyZone); m.grad?.remove(); m.flyGrad?.remove(); m.flyLine?.remove();
  }
  live.moths.delete(k);
  if (live.hovered === m) hideCard();
}

// Fireflies around a session moth's home, only for PRs the session owns (ones it created, or its branch's), never ones
// it merely mentioned. With GitHub on: every owned open PR, brightest for the ones that need me. Without it:
// created PRs its last You: line points at. A leaving moth's fireflies drift off.
export function mothFireflies(m: SessionMoth, dt: number, s: number) {
  const want = new Map<string, FlyState>(), gh = m.session?.github;
  if (m.leaving) {} // nothing: they all drift off
  else if (gh) {
    for (const p of byUrgency(gh, m.flies)) want.set(p.url, p);
  }
  else {
    const youLinks = new Set((m.session?.forYou?.you || []).map(p => typeof p === 'string' ? undefined : p.url).filter(Boolean));
    for (const url of m.session?.created || []) if (youLinks.has(url)) want.set(url, { need: 'mention' });
  }
  const home = stretch(m.home ?? [CX, CY]), flies = m.flies ??= new Map(), n = live.flyLightN;
  swarm(flies, new Map([...want].slice(0, 10)), home, [34, 55], dt);
  dimLights(n, flyFadeAt(m.lit ?? 0)); // a third while a bookmark points at another session (spot.ts)
  wispLights(n, m.away ?? 0); // wisps while focus mode steps it back
  // while the moth is landed, a faint dotted line ties its fireflies (still at its home spot) to where it sits: from the
  // middle of the swarm straight toward its perch, along its line (perchAt), which crosses no other at rest
  if (!m.flyLine) { const box = $('flies', SVGGElement); m.flyLine = box.insertBefore(el('path', { fill: 'none', stroke: FLY.mention, 'stroke-width': 1.2, 'stroke-dasharray': '2 5', 'stroke-linecap': 'round' }), box.firstChild); }
  const tie = [...flies.values()].find(f => !f.leave); // the oldest firefly: it eases in to the swarm's middle, where the line starts (f.near)
  const tied = !!m.wasLanded && !!tie;
  for (const f of flies.values()) f.near = tied && f === tie;
  // it fades in and out over about half a second, as moths step back in focus mode, so a moth landing or taking off (all
  // of them at once as focus mode turns on or off) doesn't pop it; while fading out it keeps following the moth
  const on = m.tieOn = (m.tieOn ?? 0) + ((tied ? 1 : 0) - (m.tieOn ?? 0)) * Math.min(1, dt * 5);
  if (on > 0.005 && m.perch) {
    // it ends level with the wings' joint (2,6 from the moth's position), but on the line to the perch, so a hop or the
    // flight in doesn't swing it over a neighbour's
    const [hx, hy] = home, [px, py] = rot(m.perch[0], m.perch[1]), ax = px - hx, ay = py - hy;
    const t = Math.max(0, Math.min(1, ((m.x - 2 * m.size - hx) * ax + (m.y - 6 * m.size - hy) * ay) / (ax * ax + ay * ay || 1)));
    const jx = hx + ax * t, jy = hy + ay * t;
    if (m.flyGrad) { put(m.flyGrad, 'x1', hx.toFixed(1)); put(m.flyGrad, 'y1', hy.toFixed(1)); put(m.flyGrad, 'x2', jx.toFixed(1)); put(m.flyGrad, 'y2', jy.toFixed(1)); }
    put(m.flyLine, 'd', bowed(hx, hy, jx, jy, m, s, threadBow));
  }
  put(m.flyLine, 'opacity', on > 0.005 ? (0.2 * on).toFixed(3) : 0);
}

// Each firefly circling the lantern for a review request has a hover area on it, showing the PR's card; a double click opens the PR.
const reviewCards = new Map<string, ReviewTarget>();
export function reviewZones() {
  for (const [url, card] of reviewCards) if (!lanternFlies.has(url)) { zones.delete(card.zone); reviewCards.delete(url); }
  for (const [url, f] of lanternFlies) {
    const review = live.reviews.find(r => r.url === url);
    let card = reviewCards.get(url);
    if (!card && review) {
      const target: ReviewTarget = { review, zone: hoverZone(() => target, () => { open(url, '_blank', 'noopener'); }, 20) };
      reviewCards.set(url, card = target);
    }
    if (card) Object.assign(card.zone, { x: f.x, y: f.y, off: !!f.leave || !!live.focus });
  }
}

// The hover area sits on the moth's home, or on its landing spot with the lantern at rest, not on the moth, so it
// holds still while the moth wanders or the lantern swings.
export function mothZones(m: SessionMoth, needsMe: boolean) {
  const home = m.home ?? [CX, CY];
  // a landed moth rides the lantern exactly, so its area follows it and is only moth-sized: neighbours on the paper
  // no longer overlap and steal each other's card. It sits on the middle of the wings (m.shade, from the last frame),
  // not on m.x, m.y, the joint resting on the paper, which lies below it and would hang the area over the moth below.
  [m.zx, m.zy] = needsMe ? m.shade || [m.x, m.y] : stretch(home);
  Object.assign(m.zone, { x: m.zx, y: m.zy, r: needsMe ? 32 : 56, off: !!m.leaving || !!m.away }); // back on for a moth that came back (state.ts sync)
  // once it has landed, its fireflies back home get a hover area of their own with the same card
  if (m.flies) {
    m.flyZone ??= hoverArea(() => m, 'flies');
    [m.fx, m.fy] = stretch(home);
    Object.assign(m.flyZone, { x: m.fx, y: m.fy, r: 62, off: !(needsMe && m.flies.size && !m.leaving && !m.away) });
  }
}

// Glide toward the target on the ghosts' spring (stale.ts's settle), so a new target (taking off, landing, a hop,
// leaving) means speeding up and slowing down smoothly, never a snap onto a new heading. Lean into the turn.
export function mothMove(m: Moth, { tx, ty, ease, needsMe }: Aim, dt: number, s: number) {
  // a landed moth is carried with its spot as the lantern sways (easing alone would always trail it, so it'd seem to float);
  // the easing is only for getting there: landing, and the jump to a new spot after a hop
  if (needsMe && m.wasLanded && m.perchAim === m.lastAim && m.lastT) { m.x += tx - m.lastT[0]; m.y += ty - m.lastT[1]; }
  m.lastAim = needsMe ? m.perchAim : undefined; m.lastT = [tx, ty];
  if (!needsMe) tx += GUST(s) * 1.8; // a flying moth leans into the wind but gives a little, about a third of the lantern's sway; the spring eases it
  [m.x, m.vx] = settle(m.x, m.vx || 0, tx, ease, dt); [m.y, m.vy] = settle(m.y, m.vy || 0, ty, ease, dt);
  // It faces the way it flies, once it's clearly going that way, and keeps the way it came in when it lands. Each starts
  // facing its own way, so moths already on the lantern when the page opens don't all match.
  m.face ??= seeded(hash(m.key + ':face'))() < 0.5 ? -1 : 1;
  if (faceTravel && !needsMe && Math.abs(m.vx) > FACE_SPEED) m.face = m.vx > 0 ? 1 : -1;
  const top = m.leaving ? -Infinity : roof() + WING_REACH * m.size; // under the app's drag strip, wings and all; one leaving flies out past it
  if (m.y < top) { m.y = top; m.vy = 0; }
  // lean gently into the direction of travel, eased so position jitter doesn't shake it
  // each landing settles at its own angle around the outward direction, so moths on the lantern don't all match
  if (needsMe && !m.wasLanded) m.landJitter = ((m.rand || Math.random)() * 2 - 1) * 15;
  m.wasLanded = needsMe;
  // and, with facing off (faceTravel), each one slowly turns in the screen plane, but only as far as it's rolled toward
  // side-on: up to 60 degrees by fully side-on, upright again to land. Side-on, that pitches it nose over tail, which
  // is why facing the way it flies (scene.ts turned) replaces it.
  const lean = needsMe ? 0 : Math.max(-15, Math.min(15, m.vx * 0.25));
  const sideOn = Math.min(1, Math.abs(m.roll || 0) / (80 * Math.PI / 180));
  const facing = needsMe || faceTravel ? 0 : 60 * sideOn * (0.6 * Math.sin(s * 0.13 + m.phase * 3) + 0.4 * Math.sin(s * 0.29 + m.phase * 5));
  m.tilt = (m.tilt || 0) + (lean + facing - (m.tilt || 0)) * Math.min(1, dt * 3);
}

// A flying moth's wingbeat (stale.ts's ghost moths beat the same way): each moth beats at its own speed, so they drift
// in and out of step, and both tips rise toward the viewer and dip slightly away. wingLift is how high a wing is lifted
// at `beat`, a wing `lag` behind the other, on a beat `height` high.
const wingRate = (key: string) => 0.88 + seeded(hash(key + ':wings'))() * 0.24;
const wingLift = (beat: number, lag: number, height = 1) => height * 80 * Math.PI / 180 * (0.7 * Math.sin(beat - lag) + 0.3);

// Moths face the way they fly (mothMove, mothWings); off, every moth faces right and turns sideways as it rolls side-on.
// FACE_SPEED: how fast (units a second) a moth has to be crossing the screen before it turns to face that way.
let faceTravel = devToggle('Moths', 'facing', 'face the way they fly', true, 'Moths turn round to face the way they fly, and land facing the way they came in. Off: every moth faces right', v => { faceTravel = v; });
const FACE_SPEED = 4;

// The wings in 3D: flapping in flight, folding as the moth lands, and turned onto the lantern's paper once it has.
// Returns both wings' points, for their shading.
function mothWings(m: Moth, { tx, ty, flap, needsMe }: Aim, dt: number, s: number): [Wing, Wing] {
  // How high each beat goes drifts, and the two wings are a touch out of step, so no two beats look exactly alike.
  // keep flapping all the way in; only a moth that has reached its spot slows down and folds
  const perched = needsMe && Math.hypot(tx - m.x, ty - m.y) < ((m.fold || 0) > 0.5 ? 10 : 4); // slack once folded, so the sway can't make it flicker
  const resting = perched && m.fidget !== 'hop'; // perched and not hopping
  m.rate ??= wingRate(m.key);
  const beat = m.beat = (m.beat ?? m.phase) + (resting ? 1.5 : flap * m.rate) * dt; // accumulated, so speed changes never jump the wings
  if (!resting) live.brisk = true; // beating wings want every frame (frameDue)
  const height = (resting ? 0.35 : 1) * (0.85 + 0.15 * Math.sin(s * 0.9 + m.phase * 2)); // every beat stays clearly visible
  const sweep = resting ? 0 : 0.4 * Math.cos(m.beat);
  // landing turns the moth onto the lantern; taking off (or a restless hop) turns it back
  m.fold = (m.fold || 0) + ((perched && m.fidget !== 'hop' ? 1 : 0) - (m.fold || 0)) * Math.min(1, dt * 2.5);
  // Each moth slowly turns in 3D around its body axis, drifting between seen-from-above and side-on (either way).
  // Mostly near top-down, sometimes swinging well round; landed moths settle back flat before folding.
  const drift = 0.6 * Math.sin(s * 0.21 + m.phase) + 0.4 * Math.sin(s * 0.53 + m.phase * 1.7);
  const rollTo = needsMe ? 0 : Math.sign(drift) * Math.abs(drift) ** 1.3 * 80 * Math.PI / 180;
  m.roll = (m.roll || 0) + (rollTo - (m.roll || 0)) * Math.min(1, dt * 2);
  // Landed, the moth sits on the paper in 3D: belly against it, its body pointing up along the surface (turned a
  // little by its own jitter), its wings standing out along the surface's normal, all swaying with the lantern.
  // In between, the frame turns smoothly from the flying one to the landed one.
  const n0: Vec3 = m.perch?.[2] || [0, 0, 1], j = (m.landJitter || 0) * Math.PI / 180, sw = swayAngle * Math.PI / 180;
  const t0 = unit([n0[1] * n0[0], n0[1] * n0[1] - 1, n0[1] * n0[2]]); // "up" along the surface
  const tj = unit(lerp3(t0, cross(n0, t0), Math.tan(j))); // turned by the jitter, around the normal
  const swayed = (v: Vec3): Vec3 => [v[0] * Math.cos(sw) - v[1] * Math.sin(sw), v[0] * Math.sin(sw) + v[1] * Math.cos(sw), v[2]];
  const fly = flightFrame(m.roll), f = m.fold;
  const T = unit(lerp3(fly.T, swayed(tj), f)), n1 = lerp3(fly.N, swayed(n0), f), N = unit(lerp3(n1, T, -dot(n1, T)));
  // Facing left, it's mirrored across the screen in flight and along the paper once landed (scene.ts turned), yawing
  // round in about half a second.
  const turnTo = faceTravel && m.face === -1 ? Math.PI : 0;
  m.yaw = (m.yaw ??= turnTo) + (turnTo - m.yaw) * Math.min(1, dt * 5); // a new moth starts facing its way
  const face = turned({ T, N }, m.yaw, unit(lerp3([1, 0, 0], swayed(cross(n0, t0)), f)), unit(lerp3([0, 0, 1], swayed(n0), f)));
  // At rest the folded wings sit nearly together, and a breath opens and closes them once, very slowly. In flight
  // each wing's angle comes from its lift.
  m.open = (m.open || 0) + ((resting ? 1 : 0) - (m.open || 0)) * Math.min(1, dt * 1.5);
  // one slow breath: open over 3s, hold for 2s, close over 3s, eased at both ends
  const smooth = (t: number) => t * t * (3 - 2 * t), i = m.into || 0;
  const breath = m.fidget === 'breathe' ? (i < 3 ? smooth(i / 3) : i < 5 ? 1 : smooth(Math.max(0, (8 - i) / 3))) : 0;
  // at rest the wings sit nearly together
  const landOpen = 0.05 + 0.05 * m.open + 0.75 * breath;
  const openAt = (lag: number, extra: number) => (Math.PI / 2 - wingLift(beat, lag, height)) * (1 - f) + (landOpen + extra) * f;
  const upPts = wing3d(WING_UP, face.T, face.N, openAt(0, 0), sweep * (1 - f), face.B), sidePts = wing3d(WING_SIDE, face.T, face.N, openAt(0.18, 0.06), sweep * (1 - f), face.B);
  // The nearer wing paints on top: the front path takes whichever it is. Moving a path to the end of its group instead
  // leaks its old renderer in WebKit every time, and a flying moth's wings swap places every beat.
  const [far, near] = upPts.depth > sidePts.depth ? [sidePts, upPts] : [upPts, sidePts];
  put(m.back, 'd', pathOf(far)); put(m.front, 'd', pathOf(near));
  const tilt = m.tilt ?? 0;
  put(m.g, 'transform', `translate(${m.x.toFixed(1)} ${m.y.toFixed(1)}) rotate(${tilt.toFixed(1)}) scale(${m.size})`);
  m.shade = caster(m.x, m.y, tilt, m.size, [...upPts, ...sidePts]);
  return [far, near];
}

// Moths near the lantern catch its light, and a scorched one is charred a little, healing as its episode runs out.
// A moth's wings are its session's colour (the swatch in the usage dropdown and on its cards), so the two match, and a moth that
// needs you keeps it on the lantern. Landed and not needing you, it goes plain: a snoozed one rests in a paler indigo, an idle
// one nearly grey, both darkened against the glowing paper. Agents circling a landed moth take on its colour too.
export function mothColour(m: Moth, needsMe: boolean, far: Wing, near: Wing, dt: number) {
  const host = m.parentId === undefined ? m : live.moths.get(m.parentId), calling = !m.leaving && !host?.leaving && host?.session?.state === 'waiting';
  const needsYou = calling && !host?.session?.snoozed, plain = needsMe && m.wasLanded && !(needsYou && !m.session?.error); // plain: the uncoloured resting look
  // violet: a snoozed wait half, an idle moth a hint (MOTH_RESTING), a singed one all the way (grey); a moth that needs you stays its colour
  m.cool += ((needsYou ? (m.session?.error ? 1 : 0) : calling ? 0.5 : needsMe && m.wasLanded ? 0.15 : 0) - m.cool) * dt * 3;
  m.plain = (m.plain ?? 0) + ((plain ? 1 : 0) - (m.plain ?? 0)) * Math.min(1, dt * 3);
  const lit = Math.max(level, cool * 0.5) * Math.max(0, 1 - Math.hypot(m.x - CX, m.y - CY) / 330);
  m.tint ||= m.parentId !== undefined ? live.moths.get(m.parentId)?.tint : m.session && tintFor(m.session); // subagents share their session's tint
  const singed = needsMe && m.session?.error;
  // Landed, the flame is behind the moth: a plain one turns to a darker silhouette against the glowing paper.
  const backlit = m.fold || 0;
  let wing = mix(mix(mix(mix(m.tint ?? MOTH_IDLE, MOTH_IDLE, m.plain), pal('glow'), lit * 0.45), singed ? MOTH_SINGED : MOTH_CALL, m.cool), '#2B2440', 0.45 * backlit * m.plain);
  if (m.scorch?.hit) wing = mix(wing, SCORCH_CHAR, scorchFlight(m.scorch.t).char);
  // A point (ox, oy) on the moth as drawn, scaled and turned with it: its wings hinge at (-2, -6) from m.x, m.y and reach about
  // 18 up and to the right (mirrored about the joint as it turns to face left), so their middle sits about (3, -13) off.
  // Halos are haze only: no hot centre.
  const ta = (m.tilt ?? 0) * Math.PI / 180, mx = Math.cos(m.yaw ?? 0);
  const on = (ox: number, oy: number): Point => { ox = -2 + (ox + 2) * mx; return [m.x + m.size * (ox * Math.cos(ta) - oy * Math.sin(ta)), m.y + m.size * (ox * Math.sin(ta) + oy * Math.cos(ta))]; };
  if (m.shine) { // gold for a message it sent or got (messages.ts), in a faint warm halo round the wings' middle
    wing = mix(wing, GOLD, goldLook.tint * m.shine);
    addFlyLight(...on(3, -13), FIREFLY_BLOOM * (2.4 + 0.6 * m.shine), -goldLook.glow * m.shine, GOLD);
  }
  // a bookmark row pointing at it (spot.ts): a bloom in the colour it shows, centred where its wings meet
  const spotLit = stepLit(m, m.parentId ?? m.key, dt), halo = m.parentId === undefined ? haloAt(spotLit) : 0;
  if (halo > 0.01) addFlyLight(...on(-2, -6), FIREFLY_BLOOM * 2.2, -halo, bloomColour(wing));
  const grey = greyAt(spotLit); // pointing at another session dulls it (spot.ts), and fades it as a whole below
  if (grey) wing = mix(wing, DULL, grey);
  // In flight each wing is lit in two flat tones: paler when the face we see is toward the flame, darker when the
  // flame is behind it, with a little of its warmth glowing through the thin wing.
  const a = -(m.tilt ?? 0) * Math.PI / 180, [lx, ly] = lightAt(), fx = lx - m.x, fy = ly - m.y;
  const dx = fx * Math.cos(a) - fy * Math.sin(a), dy = fx * Math.sin(a) + fy * Math.cos(a), shading = (0.4 + 0.6 * lit) * (1 - backlit);
  for (const [path, pts] of [[m.back, far], [m.front, near]] as const) {
    const tone = facesFlame(pts.normal, dx, dy) ? mix(wing, '#FFFFFF', 0.18 * shading) : mix(mix(wing, '#2B2440', 0.22 * shading), pal('glow'), 0.12 * shading);
    if (path.style.fill !== tone) path.style.fill = tone;
  }
  put(m.back.parentElement, 'opacity', (fadeAt(spotLit) * (1 - (m.away ?? 0))).toFixed(2)); // the wings' group, so one wing doesn't show through the other
  const st = m.g.style;
  st.setProperty('--wing', wing);
}

// Each z has a faint grey shadow, one unit down and right: a second copy of the glyph drawn behind it (free per frame,
// unlike a blur filter), so the pale z reads on the paper. Its strength is dialled with ?zshadow.
let zShadow = devSlider('Moths', 'zshadow', 'z shadow', 0, 1, 0.05, 0.4, 'Opacity of the grey shadow behind a snoozed moth\'s z\'s', v => { zShadow = v; });

// A sleeping moth (landed and snoozed) breathes out z's: one at a time, each fading in as it floats up, growing a
// little, and fading out, 0.6s apart, so three or four show at once. They come in spells, about half the time, on
// the moth's own rhythm. A fresh snooze starts a longer spell right away, with a brief settling dim.
function mothZs(m: Moth, s: number) {
  const asleep = !m.leaving && m.wasLanded && m.session?.snoozed && !quiet(), pf = m.puff;
  if (asleep || pf) {
    const gap = 0.6, life = 1.8, cycle = 9;
    if (pf && m.zStart !== pf) { m.zStart = pf; m.zOff = 0; } // a fresh snooze: a spell starts now
    if (m.zStart === undefined) { m.zStart = s; m.zOff = seeded(hash(m.key))() * cycle; } // already asleep: its own rhythm
    const since = s - m.zStart, spell = pf ? 0.6 : 0.5; // share of each cycle spent breathing z's
    m.zz ??= Array.from({ length: 4 }, () => { // each is a group at the z's spot: the shadow copy, then the z
      const g = $('moths', SVGGElement).appendChild(el('g', { 'font-style': 'italic', 'text-anchor': 'middle', 'pointer-events': 'none' }));
      g.append(el('text', { x: 1, y: 1, fill: '#8A8A99' }), el('text', { fill: '#C9BDF5' }));
      for (const t of g.children) t.textContent = 'z';
      return g;
    });
    m.zz.forEach((t, i) => {
      const n = i + 4 * Math.floor((since / gap - i) / 4); // the latest z this node carries
      const born = n * gap, u = (since - born) / life;
      const on = n >= 0 && u <= 1 && (born + (m.zOff ?? 0)) % cycle < cycle * spell && (asleep || born < 2);
      if (!on) { put(t, 'opacity', 0); return; }
      put(t, 'transform', `translate(${(m.x + (12 + (n % 3) * 4) * m.size + Math.sin(u * 4 + n) * 3).toFixed(1)} ${(m.y - 8 * m.size - 32 * u).toFixed(1)})`);
      put(t.firstElementChild, 'fill-opacity', zShadow);
      put(t, 'font-size', (9 + 5 * u + (n % 3) * 1.5).toFixed(1));
      put(t, 'opacity', (0.85 * Math.sin(Math.PI * u) ** 0.8).toFixed(2));
    });
    if (pf) {
      const settle = (s - pf) / 1.6;
      if (settle >= 1) { m.puff = null; m.g.style.opacity = ''; } else m.g.style.opacity = (1 - 0.3 * Math.sin(Math.PI * Math.max(0, settle))).toFixed(2);
    }
  } else if (m.zz) { m.zz.forEach(t => t.remove()); m.zz = null; m.zStart = undefined; }
}

// A session moth's thread: straight from the spot on the lantern it lands on, or would (perchAt), out along its line
// toward home to level with the moth's wing joint. With the lantern at rest no thread or dotted line crosses another,
// flying or landed. As it sways, its spots move with it and the homes don't, so two lines closer than the sway carries
// a spot (homes gliding through each other, or a home on the ring further in just past a neighbour's line) can cross
// for a moment. A landed moth's thread has no length; a moth behind its spot (flying in from the far side) has none
// until it comes round.
export function threadEnds(m: SessionMoth): [Point, Point] {
  const [perchX, perchY] = m.perch ?? [m.x, m.y], [px, py] = rot(perchX, perchY), [hx, hy] = stretch(m.home ?? [CX, CY]), len = Math.hypot(hx - px, hy - py), ux = (hx - px) / len, uy = (hy - py) / len;
  const t = Math.max(0, (m.x - 2 * m.size - px) * ux + (m.y - 6 * m.size - py) * uy);
  return [[px, py], [px + ux * t, py + uy * t]];
}
// The slow sway of a line's bow: it swings to both sides of straight, out to the `bow` share of its length, each moth on
// its own phase. Lines are a non-crossing fan, so only the share is dialed.
export let threadBow = devSlider('Moths', 'bow', 'thread bow', 0, 0.4, 0.01, 0.24, 'How far the moths\' threads bow, as a share of their length (0 is straight). Swaying slowly', v => { threadBow = v; });
// A busy lantern bows gentler: full up to 4 moths, easing down to half by 12 (m.bowK follows it, so a session joining doesn't jump)
const crowd = () => 1 - 0.5 * Math.max(0, Math.min(1, ([...live.moths.values()].filter(o => !(o.parentId === undefined && o.satellite) && !o.leaving).length - 4) / 8));
// the bowed line's control point
const bowAt = (ax: number, ay: number, bx: number, by: number, m: { bowK?: number, phase: number }, s: number, k: number): Point => {
  k *= m.bowK ?? crowd();
  const dx = bx - ax, dy = by - ay, len = Math.hypot(dx, dy) || 1, bow = k * len * Math.sin(s * 0.25 + m.phase);
  return [ax + dx / 2 - dy / len * bow, ay + dy / 2 + dx / len * bow];
};
export const bowed = (ax: number, ay: number, bx: number, by: number, m: { bowK?: number, phase: number }, s: number, k: number) => {
  const [cx, cy] = bowAt(ax, ay, bx, by, m, s, k);
  return `M${ax.toFixed(1)} ${ay.toFixed(1)} Q${cx.toFixed(1)} ${cy.toFixed(1)} ${bx.toFixed(1)} ${by.toFixed(1)}`;
};
// Each session moth's thread (threadEnds). Satellites fly untethered.
function mothThread(m: Moth, dt: number, s: number) {
  if (m.parentId !== undefined) return; // agents fly untethered
  const orbit = m.satellite ? live.moths.get(m.satellite) : undefined;
  if (m.thread) m.thread.style.display = orbit && !orbit.leaving ? 'none' : '';
  if (!m.thread || orbit && !orbit.leaving || !m.perch) return;
  const [[ax, ay], [bx, by]] = threadEnds(m);
  put(m.thread, 'stroke-opacity', (fadeAt(m.lit ?? 0) * (1 - (m.away ?? 0))).toFixed(2)); // dimmed with its moth (spot.ts; mothColour eased m.lit)
  m.bowK = (m.bowK ?? crowd()) + (crowd() - (m.bowK ?? crowd())) * Math.min(1, dt * 2);
  put(m.thread, 'd', bowed(ax, ay, bx, by, m, s, threadBow));
  // The thread's stroke is a gradient from the lantern to the moth, see-through at both ends so it fades in from
  // nowhere. A tool call sends light down it from the moth to the lantern: a bright band in the same gradient
  // travels along, lighting up the dashes as it passes. One pulse at a time, 2.2s each, with at most two waiting.
  const ticks = m.session?.ticks || 0, base = mix(pal('thread'), COOL.thread, m.cool);
  // the fireflies' dotted line matches the moth's thread, fading out at both ends the same way
  if (!m.flyGrad) {
    m.flyGrad = el('linearGradient', { id: `thread-${++pulseIds}`, gradientUnits: 'userSpaceOnUse' });
    for (const [o, a] of [[0, 0], [0.25, 1], [0.75, 1], [1, 0]] satisfies Point[]) m.flyGrad.append(el('stop', { offset: o, 'stop-opacity': a }));
    $('flies', SVGGElement).append(m.flyGrad);
    put(m.flyLine, 'stroke', `url(#${m.flyGrad.id})`);
  }
  for (const st of m.flyGrad.children) put(st, 'stop-color', base);
  m.ticks ??= ticks;
  m.ticks = Math.max(m.ticks, ticks - 3);
  if (!m.pulse && ticks > m.ticks) { m.pulse = { at: 0 }; m.ticks++; }
  let at = -1, lit = base, glow = 0; // where along the thread the pulse is (0 lantern, 1 moth), its colour and strength
  if (m.pulse) {
    m.pulse.at += dt / 2.2;
    at = 1 - Math.min(1, m.pulse.at);
    glow = Math.sin(Math.PI * Math.min(1, m.pulse.at)); // fades in and out over the trip
    lit = mix(base, pal('core'), glow);
    if (m.pulse.at >= 1) m.pulse = null;
  }
  // A message's gold pulse (messages.ts) takes the band while it runs, heading along the thread with a tail behind it, and
  // its dashes swell there: three copies of the thread, each a step thicker, dashed and marching in step with it, show only
  // over a stretch round the pulse that narrows toward its head, so the dashes thicken in steps to the head and taper off
  // behind. A faint halo of light hugs that stretch, drawn by the background shader.
  const gold = m.gold, d = m.thread.getAttribute('d') ?? '';
  if (gold) {
    at = gold.at; lit = GOLD; glow = 1;
    if (!m.giltGrads) {
      m.giltGrads = m.gilt.map(g => {
        const grad = el('linearGradient', { id: `thread-${++pulseIds}`, gradientUnits: 'userSpaceOnUse' });
        for (let i = 0; i < 4; i++) grad.append(el('stop', { 'stop-color': GOLD }));
        $('threads', SVGGElement).append(grad);
        put(g, 'stroke', `url(#${grad.id})`);
        return grad;
      });
    }
    m.giltGrads.forEach((grad, k) => {
      const g = nth(m.gilt, k), f = 1 - k / 3, back = at - gold.dir * SWELL_TAIL * f, ahead = at + gold.dir * SWELL_HEAD * f;
      const lo = Math.min(back, ahead), hi = Math.max(back, ahead), edge = 0.03;
      put(g, 'd', d); put(g, 'stroke-width', (1.5 + goldLook.width * (k + 1) / 3).toFixed(2));
      put(grad, 'x1', ax.toFixed(1)); put(grad, 'y1', ay.toFixed(1)); put(grad, 'x2', bx.toFixed(1)); put(grad, 'y2', by.toFixed(1));
      [[lo - edge, 0], [lo, 0.9], [hi, 0.9], [hi + edge, 0]].forEach(([o = 0, a = 0], i) => {
        const st = grad.children[i];
        put(st, 'offset', Math.min(1, Math.max(0, o)).toFixed(3)); put(st, 'stop-opacity', a);
      });
    });
    const [cx, cy] = bowAt(ax, ay, bx, by, m, s, threadBow);
    // the halo: one even, soft glow along the whole stretch, from lights closer together than their own size, all haze
    for (let j = 0; j <= 10; j++) {
      const q = Math.min(1, Math.max(0, at - gold.dir * (SWELL_TAIL * (1 - j / 10) - SWELL_HEAD * j / 10))), u = 1 - q;
      addFlyLight(u * u * ax + 2 * u * q * cx + q * q * bx, u * u * ay + 2 * u * q * cy + q * q * by, FIREFLY_BLOOM * 0.6, -goldLook.aura * 0.3 * Math.min(1, j / 3, (10 - j) / 2 + 0.5), GOLD);
    }
  } else for (const g of m.gilt) put(g, 'd', '');
  if (!m.grad) {
    m.grad = el('linearGradient', { id: `thread-${++pulseIds}`, gradientUnits: 'userSpaceOnUse' });
    for (let i = 0; i <= 16; i++) m.grad.append(el('stop', { offset: i / 16 }));
    $('threads', SVGGElement).append(m.grad);
    put(m.thread, 'stroke', `url(#${m.grad.id})`);
  }
  put(m.grad, 'x1', ax.toFixed(1)); put(m.grad, 'y1', ay.toFixed(1)); put(m.grad, 'x2', bx.toFixed(1)); put(m.grad, 'y2', by.toFixed(1));
  [...m.grad.children].forEach((st, i) => {
    // a gold comet: full at its head, gone just ahead of it, its tail fading over 40% of the thread behind
    const o = i / 16, ahead = gold ? (o - at) * gold.dir : 0, faint = m.leaving ? 0.1 : 0.25;
    const band = gold ? ahead > 0 ? Math.max(0, 1 - ahead / 0.07) : Math.max(0, 1 + ahead / 0.4) ** 1.5 : Math.max(0, 1 - Math.abs(o - at) / 0.12);
    put(st, 'stop-color', mix(base, lit, band));
    // the thread itself is faint, the passing pulse nearly full; both fade out toward the ends
    put(st, 'stop-opacity', (Math.min(1, o / 0.25, (1 - o) / 0.25) * (faint + (0.9 - faint) * band * glow)).toFixed(2));
  });
}
