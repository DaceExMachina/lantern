<script lang="ts">
// The card's focus button icon (SessionRows), and while one is being picked, the candidates for it, which the ?dev panel's
// "focus icon" switches between live. Each is `line`, always stroked, and `dot`, filled while focus mode is on, on a
// `view`-unit square (Lucide's 24, drawn a third thinner so it matches the bookmark's 1.3 on 16).
import { computed, ref } from 'vue';
import { devSelect } from '../dev';

const CORNERS = 'M3 7V5a2 2 0 0 1 2-2h2M17 3h2a2 2 0 0 1 2 2v2M21 17v2a2 2 0 0 1-2 2h-2M7 21H5a2 2 0 0 1-2-2v-2';
const ring = (cx: number, cy: number, r: number) => `M${cx - r} ${cy}a${r} ${r} 0 1 0 ${2 * r} 0a${r} ${r} 0 1 0 ${-2 * r} 0`;
export const FOCUS_ICONS: Record<string, { view: number; line: string; dot: string }> = {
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
const icon = computed(() => FOCUS_ICONS[pick.value] ?? FOCUS_ICONS['frame']);
</script>

<template>
  <svg v-if="icon" :viewBox="`0 0 ${icon.view} ${icon.view}`" width="14" height="14" aria-hidden="true" fill="none" stroke="currentColor" :stroke-width="1.3 * icon.view / 16" stroke-linecap="round" stroke-linejoin="round"><path :d="icon.line"/><path :d="icon.dot" :fill="on ? 'currentColor' : 'none'"/></svg>
</template>
