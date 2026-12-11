<script lang="ts">
// The card's focus button icon (SessionRows), and while one is being picked, the candidates for it, which the ?dev panel's
// "focus icon" switches between live. Each is `line`, always stroked (`lineOn` instead while focus mode is on, if it has
// one), `solid`, always filled, and `dot`, filled while focus mode is on (`evenodd`: its inner shapes stay cut out), on
// a `view`-unit square (`onOnly`: the dot shows only while on) (Lucide's 24, drawn a third thinner so it matches the bookmark's 1.3 on 16). The Victorian ones
// are drawn on the 16 square like the footer's, with its small solid flourishes (a monocle chain's bead).
import { computed, ref } from 'vue';
import { devSelect } from '../dev';

const CORNERS = 'M3 7V5a2 2 0 0 1 2-2h2M17 3h2a2 2 0 0 1 2 2v2M21 17v2a2 2 0 0 1-2 2h-2M7 21H5a2 2 0 0 1-2-2v-2';
const ring = (cx: number, cy: number, r: number) => `M${cx - r} ${cy}a${r} ${r} 0 1 0 ${2 * r} 0a${r} ${r} 0 1 0 ${-2 * r} 0`;
interface Icon { view: number; line: string; dot: string; solid?: string; lineOn?: string; evenodd?: boolean; onOnly?: boolean }
// the lens, its chain hanging from its right-hand side (so it isn't a magnifier's handle), and the bead at the chain's end
const LENS = ring(6.6, 7, 4.6), CHAIN = 'M11.2 7.8c1.3 1.8 1.7 3.9 1.1 5.8', BEAD = ring(12.2, 14.4, .95);
const ALMOND = 'M1.5 8.5Q8 1.5 14.5 8.5Q8 14 1.5 8.5z';
export const FOCUS_ICONS: Record<string, Icon> = {
  // a monocle on its chain, plain and with a glint
  monocle: { view: 16, line: CHAIN, solid: BEAD, dot: LENS },
  'monocle-glint': { view: 16, line: CHAIN, solid: BEAD, dot: LENS + ring(4.9, 5.3, 1.1), evenodd: true },
  // an engraved eye with lashes, its iris filling; and one that narrows on to a single filled pupil
  'eye-lashes': { view: 16, line: ALMOND + 'M4.6 4.6l-.8-1.3M8 3.6V2M11.4 4.6l.8-1.3', dot: ring(8, 8.2, 2.3) },
  'eye-narrows': { view: 16, line: ALMOND, lineOn: 'M1.5 8.3Q8 4.3 14.5 8.3Q8 11.6 1.5 8.3z', dot: ring(8, 8.2, 1.4) },
  // spectacles: round wire rims on a bridge with short temples, the lenses filling or, glinting, a light in each
  spectacles: { view: 16, line: 'M7.1 8.7q.9-1.1 1.8 0M1.3 8.6 1 6.6M14.7 8.6l.3-2', dot: ring(4.2, 9, 2.9) + ring(11.8, 9, 2.9) },
  'spectacles-glint': { view: 16, line: ring(4.2, 9, 2.9) + ring(11.8, 9, 2.9) + 'M7.1 8.7q.9-1.1 1.8 0M1.3 8.6 1 6.6M14.7 8.6l.3-2', dot: ring(3.4, 8.2, 1) + ring(11, 8.2, 1), onOnly: true },
  // a keyhole
  keyhole: { view: 16, line: '', dot: 'M8 2.2a2.7 2.7 0 0 0-1.5 4.9L5.6 13.6h4.8l-.9-6.5A2.7 2.7 0 0 0 8 2.2z' },
  frame: { view: 16, line: 'M1.5 5V3A1.5 1.5 0 0 1 3 1.5h2M11 1.5h2A1.5 1.5 0 0 1 14.5 3v2M14.5 11v2a1.5 1.5 0 0 1-1.5 1.5h-2M5 14.5H3A1.5 1.5 0 0 1 1.5 13v-2', dot: ring(8, 8, 2.5) },
  'scan-eye': { view: 24, line: CORNERS + 'M18.9 12.3a1 1 0 0 0 0-.7 7.5 7.5 0 0 0-13.8 0 1 1 0 0 0 0 .7 7.5 7.5 0 0 0 13.8 0', dot: ring(12, 12, 1.5) },
  crosshair: { view: 24, line: ring(12, 12, 9) + 'M21 12h-4M7 12H3M12 7V3M12 21v-4', dot: ring(12, 12, 2) },
  locate: { view: 24, line: ring(12, 12, 7) + 'M2 12h3M19 12h3M12 2v3M12 19v3', dot: ring(12, 12, 3) },
  target: { view: 24, line: ring(12, 12, 9.5) + ring(12, 12, 5.5), dot: ring(12, 12, 1.8) },
  eye: { view: 24, line: 'M2.1 12.3a1 1 0 0 1 0-.7 10.8 10.8 0 0 1 19.8 0 1 1 0 0 1 0 .7 10.8 10.8 0 0 1-19.8 0', dot: ring(12, 12, 3) },
};
const pick = ref('');
pick.value = devSelect('Card', 'focusicon', 'focus icon', Object.keys(FOCUS_ICONS), 'frame', 'Which icon the card\'s focus button shows (candidates to choose from)', v => { pick.value = v; });
</script>

<script setup lang="ts">
defineProps<{ on: boolean }>();
const icon = computed((): Icon | undefined => FOCUS_ICONS[pick.value] ?? FOCUS_ICONS['frame']);
</script>

<template>
  <svg v-if="icon" :viewBox="`0 0 ${icon.view} ${icon.view}`" width="14" height="14" aria-hidden="true" fill="none" stroke="currentColor" :stroke-width="1.3 * icon.view / 16" stroke-linecap="round" stroke-linejoin="round"><path v-if="icon.line" :d="on ? icon.lineOn ?? icon.line : icon.line"/><path v-if="icon.solid" :d="icon.solid" fill="currentColor" stroke="none"/><path v-if="on || !icon.onOnly" :d="icon.dot" :fill="on ? 'currentColor' : 'none'" :fill-rule="icon.evenodd ? 'evenodd' : undefined"/></svg>
</template>
