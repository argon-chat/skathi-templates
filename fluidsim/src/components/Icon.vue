<script setup lang="ts">
const paths = {
  play: "M7 5.5v13a1 1 0 0 0 1.5.9l10.4-6.5a1 1 0 0 0 0-1.8L8.5 4.6A1 1 0 0 0 7 5.5Z",
  pause: "M8 5v14M16 5v14",
  step: "M6 5.5v13a1 1 0 0 0 1.5.9l8.4-6.5a1 1 0 0 0 0-1.8L7.5 4.6A1 1 0 0 0 6 5.5ZM19 5v14",
  reset: "M4 4.5v5h5M5 14.5a7.5 7.5 0 1 0 1.8-7.7L4 9.5",
  orbit: "M12 14a2 2 0 1 0 0-4 2 2 0 0 0 0 4ZM21 12c0 2.2-4 4-9 4s-9-1.8-9-4 4-4 9-4M15.5 5.5 18 8l-2.5 2.5",
  stir: "M12 12m-2 0a2 2 0 1 0 4 0 2 2 0 1 0-4 0M12 4a8 8 0 0 1 8 8M20 12l-2.5-1.5M20 12l1.5-2.5M12 20a8 8 0 0 1-8-8M4 12l2.5 1.5M4 12l-1.5 2.5",
  pull: "M6 4v7a6 6 0 0 0 12 0V4h-4v7a2 2 0 0 1-4 0V4H6ZM6 8h4M14 8h4",
  pour: "M5 4h9l-1 4H6L5 4ZM6 8l1.5 4h4L13 8M9.5 12v2M9.5 17v.01M9.5 20v.01M14 4l4-1v3",
  drain: "M4 8c0 2 3.6 3.5 8 3.5S20 10 20 8 16.4 4.5 12 4.5 4 6 4 8ZM12 11.5V20M8.5 16.5 12 20l3.5-3.5",
  obstacle: "M12 21a7 7 0 1 0 0-14 7 7 0 0 0 0 14ZM12 3v2M5 5l1.4 1.4M19 5l-1.4 1.4",
  sliders: "M4 7h9M17 7h3M4 17h3M11 17h9M15 9a2 2 0 1 0 0-4 2 2 0 0 0 0 4ZM9 19a2 2 0 1 0 0-4 2 2 0 0 0 0 4Z",
  layers: "m12 3 9 5-9 5-9-5 9-5ZM3 12.5l9 5 9-5M3 17l9 5 9-5",
  aperture: "M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18ZM12 3l3 6.5M21 12l-6.5 2M15.5 20l-3.5-6M3.5 15l7-1.5M7 4.5l2.5 6",
  drop: "M12 3.5s-6 6.6-6 11a6 6 0 0 0 12 0c0-4.4-6-11-6-11Z",
  gauge: "M4 17a8 8 0 1 1 16 0M12 17l3.5-5M8 17h8",
  keyboard:
    "M4.5 6h15A1.5 1.5 0 0 1 21 7.5v9a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 3 16.5v-9A1.5 1.5 0 0 1 4.5 6ZM7 10h.01M10.5 10h.01M14 10h.01M17.5 10h.01M8 14h8",
  down: "m6 9 6 6 6-6",
  check: "m5 12.5 4.5 4.5L19 7.5",
  close: "M7 7l10 10M17 7 7 17",
  trash:
    "M4 7h16M10 11v6M14 11v6M6 7l1 12.5A1.5 1.5 0 0 0 8.5 21h7a1.5 1.5 0 0 0 1.5-1.5L18 7M9 7V4.5A1.5 1.5 0 0 1 10.5 3h3A1.5 1.5 0 0 1 15 4.5V7",
  "win-min": "M6.5 12h11",
  "win-max": "M7.5 6.5h9a1 1 0 0 1 1 1v9a1 1 0 0 1-1 1h-9a1 1 0 0 1-1-1v-9a1 1 0 0 1 1-1Z",
  "win-restore":
    "M7 9.5h7.5a1 1 0 0 1 1 1V18a1 1 0 0 1-1 1H7a1 1 0 0 1-1-1v-7.5a1 1 0 0 1 1-1ZM9 6.5h8a1 1 0 0 1 1 1v8",
  "win-close": "M7.5 7.5l9 9M16.5 7.5l-9 9",
} as const;

export type IconName = keyof typeof paths;

defineProps<{ name: IconName; size?: number }>();
</script>

<template>
  <svg
    class="icon"
    :width="size ?? 18"
    :height="size ?? 18"
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    stroke-width="1.8"
    stroke-linecap="round"
    stroke-linejoin="round"
    aria-hidden="true"
  >
    <path :d="paths[name]" />
  </svg>
</template>
