// Sessions from the server, turned into moths (session moths and their agents), with their hover areas.

import type { AgentMoth, CardAt, Moth, Session, SessionMoth, Zone } from '../types';
import { timeLabel } from '../types';
import { chrome, live } from './live';
import { $, AMBIENT, CX, CY, EDGES, NS, SIZE, WING_SIDE, WING_UP, pathOf, post, ringHome, stretch } from './scene';
import { hash, seeded } from './lanterns';
import { hoverZone } from './card';
import { alertMe } from './notify';

export let sessions: Session[] = [];
let seenWaiting = new Set<string>();
// what the server sends, and the settings, are in live.ts
export const quietEndLabel = () => timeLabel(live.quietEnd);
// quiet hours: until quietEnd (8am unless settings.json says otherwise) every waiting session counts as snoozed, so nothing turns violet, notifies or badges.
// sync marks those `quiet` too, unless they were snoozed already, so `snoozed && !quiet` is a snooze by hand.
export const quiet = () => live.quietUntil > Date.now();
export const QUIET_FOREVER = 8.64e15; // quietUntil for quiet hours with no end (quiet until switched off), as the server sets it
// Which of the status line's (StatusLine.vue) counts a session is in: snoozed (by hand, whatever it's doing, or waiting in
// quiet hours) or, while it waits, needing me.
export const restOf = (s: Session) => s.snoozed ? 'snoozed' : s.state === 'waiting' ? 'need' : '';

// the dev panel's focus-agents demo (frame.ts), on this page only: sync shows it with the server's sessions
export const demo: { session: Session | null } = { session: null };

export function sync() {
  const raw = demo.session ? [...live.raw, demo.session] : live.raw;
  // A side session whose parent is still alive reports back to that session, not to me: when its turn ends it keeps
  // orbiting (like agents do) and doesn't count as needing me.
  const alive = new Set(raw.map(s => s.id));
  const base = raw.map(s => s.state === 'waiting' && s.parent && alive.has(s.parent) ? { ...s, state: 'paused', reported: true } : s);
  sessions = quiet() ? base.map(s => s.state === 'waiting' && !s.snoozed ? { ...s, snoozed: true, quiet: true } : s) : base;
  $('quiet').classList.toggle('on', quiet());
  const kept = new Set(), shown = AMBIENT ? [] : sessions; // the ambient view only needs the sessions for the glow's colour
  for (const s of shown) {
    kept.add(s.id);
    let m = sessionMoth(s.id);
    if (!m) live.moths.set(s.id, m = makeSessionMoth(s.id));
    // whatever an earlier snapshot said, the server sends it now, so it isn't leaving: every window shows the latest snapshot
    m.session = s; m.leaving = false;
    // A session another session started (the Claude app's side sessions) is a satellite: it orbits its parent's moth,
    // smaller, with its thread to the parent; it still lands on the lantern on its own when it needs you.
    m.satellite = s.parent && alive.has(s.parent) ? s.parent : null;
    m.size = m.satellite ? SIZE.supervisor : SIZE.session; // like a supervisor agent
    // a fresh snooze (not quiet hours, not waking) puffs a "zz" off the moth; the first sync only records where it stands
    const snooze = !!s.snoozed && !s.quiet;
    if (m.snooze === false && snooze) m.puff = performance.now() / 1000;
    m.snooze = snooze;
    const agentIds = new Set(s.subagents.map(a => a.id));
    for (const a of s.subagents) {
      const k = s.id + '/' + a.id;
      kept.add(k);
      let am = live.moths.get(k);
      if (!am) live.moths.set(k, am = makeSubMoth(k, s.id, live.supervisor.test(a.type ?? '') ? SIZE.supervisor : SIZE.subagent));
      am.session = s; am.leaving = false;
      if (am.parentId !== undefined) am.by = a.parent && agentIds.has(a.parent) ? s.id + '/' + a.parent : undefined;
    }
  }
  for (const [k, m] of live.moths) if (!kept.has(k)) m.leaving = true;
  if (live.focus && !kept.has(live.focus)) live.focus = null; // the focused session ended: focus mode with it
  // Homes depend only on the sessions the server sent (not their state), so every window agrees however they arrived and
  // a moth landing or taking off moves nobody. In seeded-angle order, half the sessions go to each side of the lantern (the
  // odd one to the side its angle prefers), spread evenly over that side's share of the 3 to N spots round the oval. A
  // join or leave re-plans, and frame.ts glides the moths to their new homes.
  const want = (id: string): number => seeded(hash(id))();
  const own = shown.filter(s => !sessionMoth(s.id)?.satellite)
    .sort((a, b) => want(a.id) - want(b.id) || (a.id < b.id ? -1 : 1));
  const n = Math.max(3, own.length), mid = own[own.length >> 1], leftCount = (own.length >> 1) + (own.length & 1 && mid && want(mid.id) < 0.5 ? 1 : 0);
  for (const left of [true, false]) {
    const first = left ? 0 : Math.ceil(n / 2), count = left ? Math.ceil(n / 2) : Math.floor(n / 2), mine = left ? own.slice(0, leftCount) : own.slice(leftCount);
    mine.forEach(({ id }, k) => {
      const m = sessionMoth(id), i = first + (k + 0.5) * count / mine.length - 0.5;
      if (m) { m.spot = ringHome(i, n); m.loop = (i + 0.5) / n; }
    });
  }
  for (const s of shown) { const m = sessionMoth(s.id); if (m) m.home ??= m.spot ?? [CX, CY]; } // a satellite's then circles its parent's (frame.ts)
  planFocus();

  const waiting = sessions.filter(s => restOf(s) === 'need').sort((a, b) => (a.waitingSince || Infinity) - (b.waitingSince || Infinity) || (a.id < b.id ? -1 : 1)); // longest waiting first
  // the Dock app's icon shows how many sessions need me (Safari may want notification permission for this)
  try { const p = waiting.length ? navigator.setAppBadge?.(waiting.length) : navigator.clearAppBadge?.(); p?.catch?.(() => {}); } catch {}

  for (const s of waiting) if (!seenWaiting.has(s.id)) alertMe(s);
  seenWaiting = new Set(waiting.map(s => s.id));
  chrome.update();
}
// Focus mode's ring (live.focus): the agents the focused session started itself take spots on the ring beside its moth,
// either side in turn, and drift there as session moths do (frame.ts mothTarget); each agent an agent started circles that
// agent's moth. Spread evenly round the whole ring instead, they'd sit on the other sessions' ghosts, whose homes are spread
// the same way. With focus off no agent has a home, and they all circle their session's moth.
const FOCUS_STEP = 0.1; // how far round the ring each agent's spot is from the next (the whole ring is 1)
let plannedFor: string | null = null;
export const focusPlanned = () => plannedFor === live.focus;
export function planFocus() {
  plannedFor = live.focus;
  const direct: AgentMoth[] = [];
  for (const m of live.moths.values()) if (m.parentId !== undefined) {
    m.home = undefined;
    if (m.parentId === live.focus && !m.by && !m.leaving) direct.push(m);
  }
  const at = live.focus ? sessionMoth(live.focus)?.loop : undefined;
  if (at === undefined) return;
  direct.sort((a, b) => a.key < b.key ? -1 : 1); // the same spots in every window
  direct.forEach((m, k) => {
    const q = at + FOCUS_STEP * (k + 2 >> 1) * (k % 2 ? -1 : 1); // one step after it, one before, two after, ...
    m.home = ringHome((q % 1 + 1) % 1 - 0.5, 1);
  });
}
export function el<K extends keyof SVGElementTagNameMap>(tag: K, attrs: Record<string, string | number> = {}): SVGElementTagNameMap[K] {
  const n = document.createElementNS(NS, tag);
  for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, String(v));
  return n;
}
// the session moth with this id, if it has one (agents' moths share the map, keyed session/agent)
export function sessionMoth(id: string): SessionMoth | undefined {
  const m = live.moths.get(id);
  return m?.parentId === undefined ? m : undefined;
}

function mothNode() {
  const g = el('g', { class: 'moth' });
  const back = el('path', { d: pathOf(WING_SIDE), class: 'wing' }), front = el('path', { d: pathOf(WING_UP), class: 'wing' });
  const wings = el('g', { transform: 'translate(-2 -6)' }); // same offset as the original artwork, so it pivots the same way
  wings.append(back, front);
  g.append(wings);
  $('moths', SVGGElement).append(g);
  return { g, back, front };
}

// A hover area for a moth: shows its card (beside the area it came from), a click expands the card (wiring.ts) and its
// header runs the area's click action, opening the session; right-click snoozes.
// A session moth has two once it lands: one on the moth, and one over the fireflies it left back home.
// `moth` hands back the moth, which can be the one still being made.
export function hoverArea(moth: () => SessionMoth, at: CardAt): Zone {
  // its click action, which the card's header runs, brings the session's terminal tab (or Claude app session) to the front
  const zone = hoverZone(moth, () => post('/focus', { id: moth().key }), 48, at);
  // Right-click snoozes a session, and again wakes it. Snoozed, new activity never wakes it (say for a chat you only drop
  // into now and then), and a snoozed moth rests on the lantern without turning it violet.
  zone.menu = () => {
    const s = moth().session;
    if (s) post('/snooze', { id: s.id, snoozed: !s.snoozed || !!s.quiet });
  };
  return zone;
}

function makeSessionMoth(key: string): SessionMoth {
  const [x, y] = stretch(EDGES[Math.floor(Math.random() * EDGES.length)] ?? [CX, CY]);
  // its thread, and over it the copies a message's gold pulse thickens (frame.ts mothThread), made with it so their dashes
  // march in step with its own (index.html's shimmer starts as each path is made)
  const thread = el('path'), gilt = [el('path'), el('path'), el('path')];
  $('threads', SVGGElement).append(thread, ...gilt);
  const m: SessionMoth = { ...mothNode(), key, size: SIZE.session, thread, gilt, zone: hoverArea(() => m, 'moth'),
    x, y, phase: seeded(hash(key))() * 10, cool: 0, leaving: false };
  return m;
}

function makeSubMoth(key: string, parentId: string, size: number): AgentMoth {
  const p: Moth | undefined = live.moths.get(parentId), rand = seeded(hash(key));
  return ({ ...mothNode(), key, size, base: size, parentId, x: p?.x ?? CX, y: p?.y ?? CY, a: rand() * 6.28,
    r: (size === SIZE.supervisor ? 54 : 38) + rand() * 14,
    speed: (1.1 + rand()) * (rand() < 0.5 ? -1 : 1) / size ** 0.5,
    phase: rand() * 10, cool: 0, leaving: false });
}
