// Messages between sessions, and in focus mode between a session and its agents: when one sends another a message
// (SendMessage, or an agent's report reaching whoever started it, which the server passes on as `event: message`), a gold
// pulse carries it. The sender's moth glows softly gold, a gold pulse runs down its thread to the lantern, then up the
// receiver's thread to its moth, which glows in turn. A moth sitting on the lantern has no thread out, so that leg is
// skipped: the pulse just reaches the lantern, or leaves from it. Between a session and its agents the agents' strands to
// the moths that started them carry it instead, faded in for the message.
// This only says, each frame, where the gold is: frame.ts draws it: the thread's dashes swelling gold where the pulse is, with a faint
// halo of light (mothThread), and a touch of gold on the moths' wings in a soft warm halo (mothColour).

import { live } from './live';
import { WARM } from './lanterns';
import { quiet } from './state';
import { devButton, devSlider } from '../dev';
import type { Moth, SessionMoth } from '../types';

export const GOLD = WARM.mid; // the lantern's warm gold, #FFC266 (--accent-warm in the chrome)
// The dev panel's knobs: how much the thread's dashes swell under the gold pulse, how bright its halo and the moths' are, and
// how fast it all plays.
export const goldLook = {
  width: devSlider('Messages', 'msgwidth', 'dash swell', 0, 4, 0.25, 2.5, 'How much thicker a thread\'s dashes get at the head of a message\'s gold pulse (scene units)', v => { goldLook.width = v; }),
  aura: devSlider('Messages', 'msgaura', 'halo', 0, 1, 0.05, 0.45, 'How bright the faint halo round a message\'s gold pulse is', v => { goldLook.aura = v; }),
  tint: devSlider('Messages', 'msgtint', 'moth gold', 0, 1, 0.05, 0.8, 'How far a moth that sends or gets a message turns gold at the peak (its wings and body)', v => { goldLook.tint = v; }),
  glow: devSlider('Messages', 'msgglow', 'moth glow', 0, 1, 0.02, 0.3, 'How bright the faint, wide halo round a moth that sends or gets a message is', v => { goldLook.glow = v; }),
  speed: devSlider('Messages', 'msgspeed', 'speed', 0.25, 3, 0.05, 1, 'How fast a message plays: the glows and the trip down and up the threads', v => { goldLook.speed = v; }),
};
// seconds at speed 1: each moth's glow, and each leg along a thread
export const SHINE = 0.7, LEG = 1;
/** A message on its way: its moths' keys (a session's id, or "<session>/<agent>" for one of its agents), the session when
 * one end is an agent (`of`), when it set off (a frame time, ms), and its leg down the sender's thread, once it's begun. */
interface Flight { from: string; to: string; of: string | null; at: number; down?: number }
export const flights: Flight[] = [];
export const sendMessage = (from: string, to: string, at = performance.now()) => {
  const of = from.includes('/') || to.includes('/') ? from.split('/')[0] ?? null : null;
  flights.push({ from, to, of, at });
};

// A moth that can take part: there, not flying off, and not asleep on the lantern. An agent flying off still can: its
// report reaches whoever started it as it goes.
const awake = (m: Moth | undefined) => m && (!m.leaving || m.parentId !== undefined) && !(m.wasLanded && m.session?.snoozed) ? m : undefined;
// its thread to the lantern, when that reaches out to it: one landed on the lantern or circling another moth has none
const threaded = (m: Moth) => m.parentId === undefined && !m.wasLanded && !m.satellite ? m : undefined;
// Between a session and its agents a message runs along the agents' strands instead (frame.ts agentStrand): down the
// sender's to the moth that started it, then up the receiver's from the moth that started that. A session has no strand.
const strand = (m: Moth) => m.parentId !== undefined ? m : undefined;
const rise = (u: number) => u <= 0 || u >= 1 ? 0 : Math.sin(Math.PI * u); // 0 to 1 and back over a glow

/** Where every message's gold is at frame time `t` (ms), on the moths (`shine`) and their threads (`gold`). A message
 * whose moths go, fly off or fall asleep ends there, and so does every one in quiet hours. One with an agent at either end
 * plays only while focus mode is on for its session, where its agents fly as moths of their own (state.ts planFocus). */
export function stepMessages(t: number) {
  for (const m of live.moths.values()) { m.shine = 0; m.gold = null; if (m.parentId !== undefined) m.strandWant = false; }
  for (let i = flights.length - 1; i >= 0; i--) {
    const f = flights[i];
    if (!f) continue;
    const a = awake(live.moths.get(f.from)), b = awake(live.moths.get(f.to)), leg = f.of === null ? threaded : strand;
    const ta = a && leg(a), tb = b && leg(b);
    // the timeline, in seconds: the sender's glow, the leg down its thread (from halfway through the glow), the leg up the
    // receiver's, then the receiver's glow (starting a little before the pulse gets there)
    const s = (t - f.at) / 1000 * goldLook.speed, down = f.down ??= ta ? LEG : 0, up = tb ? LEG : 0;
    const downAt = SHINE / 2, upAt = downAt + down, shineAt = Math.max(0, upAt + up - 0.15);
    // the sender need only last until the pulse sets off: an agent flying off as it reports can be gone, its strand with it,
    // before its session glows
    if (!b || !a && s < downAt || quiet() || f.of !== null && f.of !== live.focus || s > shineAt + SHINE) { flights.splice(i, 1); continue; }
    if (s < 0) continue;
    live.brisk = true; // it moves fast (frame.ts frameDue)
    // the strands it runs along show for the whole message
    if (ta?.parentId !== undefined) ta.strandWant = true;
    if (tb?.parentId !== undefined) tb.strandWant = true;
    if (a) a.shine = Math.max(a.shine ?? 0, rise(s / SHINE));
    b.shine = Math.max(b.shine ?? 0, rise((s - shineAt) / SHINE));
    // along a thread `at` runs from the lantern (0) to the moth (1): down the sender's, then up the receiver's
    if (ta && s >= downAt && s < upAt) ta.gold = { at: 1 - (s - downAt) / down, dir: -1 };
    if (tb && s >= upAt && s < upAt + up) tb.gold = { at: (s - upAt) / up, dir: 1 };
  }
}

// The dev panel's "send a test message": between two of the moths on screen, on this page only.
devButton('Messages', 'send a test message', 'A gold pulse runs from one moth to another, as when one session messages another (this page only)', () => {
  const ids = [...live.moths.values()].filter((m): m is SessionMoth => m.parentId === undefined && !!awake(m)).map(m => m.key);
  const from = ids[Math.floor(Math.random() * ids.length)], others = ids.filter(id => id !== from), to = others[Math.floor(Math.random() * others.length)];
  if (from && to) sendMessage(from, to);
});
