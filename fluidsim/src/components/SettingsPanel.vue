<script setup lang="ts">
import { computed } from "vue";
import type { SimControls } from "../fluid/simulation";
import type { Quality } from "../fluid/units";
import { QUALITY } from "../fluid/units";
import type { ParamSchema, Volume } from "../gfx/volume";
import type { ViewSettings } from "../renderer";
import type { SceneSpec } from "../scene/spec";
import { CAPACITY } from "../renderer";
import { formatCount } from "../format";
import Field from "./Field.vue";
import VolumePanel from "./VolumePanel.vue";

export type SettingsTab = "fluid" | "surface" | "post";

const props = defineProps<{
  tab: SettingsTab;
  spec: SceneSpec;
  controls: SimControls;
  view: ViewSettings;
  volume: Volume;
  quality: Quality;
  cacheBytes: number;
  loading: boolean;
}>();
const emit = defineEmits<{ tab: [SettingsTab]; quality: [Quality]; rebake: []; clearCache: [] }>();

const n = (key: string, label: string, min: number, max: number, step = 0.01, curve = 1): ParamSchema => ({
  key,
  label,
  kind: "number",
  min,
  max,
  step,
  curve,
});
const t = (key: string, label: string): ParamSchema => ({ key, label, kind: "toggle" });

const style = computed(() => props.spec.id);

const solver: ParamSchema[] = [
  n("substeps", "Substeps", 1, 7, 1),
  n("timeScale", "Time scale", 0.1, 2),
  n("gravity", "Gravity (m/s²)", 0, 20, 0.1),
];

const material = computed<ParamSchema[]>(() => [
  n("viscosity", "Viscosity", 0, 0.8, 0.01, 2),
  n("stiffness", "Stiffness", 0.3, 6, 0.05),
  n("restDensity", "Rest density", 2, 8, 0.1),
  n("cohesion", "Cohesion", 0, 1),
  ...(style.value !== "water"
    ? [n("shear", "Elasticity", 0, 0.5), n("relaxation", "Plastic flow", 0.005, 1, 0.005, 2.5)]
    : []),
  ...(style.value === "lava"
    ? [
        n("coldViscosity", "Crust viscosity", 0, 1.4),
        n("crustStiffness", "Crust stiffness", 0, 0.5),
        n("surfaceCooling", "Air cooling", 0, 0.05, 0.001, 2),
        n("ventHeating", "Vent heat", 0, 0.3, 0.005),
      ]
    : []),
  ...(style.value === "water" ? [n("foamSpeed", "Foam speed", 0.2, 3), n("impactFoam", "Impact foam", 0, 2)] : []),
  n("friction", "Wall friction", 0, 1),
]);

const tool: ParamSchema[] = [
  n("toolRadius", "Tool radius (m)", 0.1, 1.5),
  n("toolStrength", "Tool strength", 0, 3),
  n("pourRate", "Pour rate (/s)", 500, 30000, 100, 2),
];

const sources = computed<ParamSchema[]>(() => [
  ...(props.spec.emitter ? [t("emitter", "Emitter")] : []),
  ...(props.spec.waves ? [t("waves", "Wave paddle")] : []),
]);

const look = computed<ParamSchema[]>(() => {
  if (style.value === "lava") {
    return [
      n("lavaGlow", "Glow (nits)", 0, 40000, 100, 2),
      n("crustDarkness", "Crust darkness", 0, 1),
      n("crustScale", "Crust scale", 0.3, 4),
      n("surfaceRoughness", "Roughness", 0.02, 0.8),
    ];
  }
  const common = [
    { key: "absorption", label: "Absorption (1/m)", kind: "color" as const, min: 0, max: 12, step: 0.01, curve: 2 },
    { key: "scatter", label: "Scattering colour", kind: "color" as const, min: 0, max: 1, step: 0.01 },
    n("scatterAmount", "Scattering", 0, 2),
    n("ior", "Index of refraction", 1, 1.8, 0.005),
    n("surfaceRoughness", "Roughness", 0.01, 0.5, 0.005, 2),
  ];
  return style.value === "water"
    ? [
        ...common,
        n("foam", "Foam", 0, 3),
        n("caustics", "Caustics", 0, 4),
        n("causticsScale", "Caustic scale", 0.3, 4),
        n("wetDarkening", "Wet rock", 0, 1),
      ]
    : [...common, n("subsurface", "Subsurface glow", 0, 3), n("clearcoat", "Clear coat", 0, 2)];
});

const lookTarget = computed(() => props.spec.look as unknown as Record<string, unknown>);
const materialTarget = computed(() => props.spec.material as unknown as Record<string, unknown>);
const controlsTarget = computed(() => props.controls as unknown as Record<string, unknown>);
const viewTarget = computed(() => props.view as unknown as Record<string, unknown>);
const surfaceTarget = computed(() => props.view.surface as unknown as Record<string, unknown>);

const viewFields: ParamSchema[] = [
  n("refraction", "Refraction", 0, 2),
  n("reflections", "Scene reflections", 0, 1),
  n("renderScale", "Render scale", 0.5, 1, 0.05),
];
const ssfrFields: ParamSchema[] = [
  n("smoothing", "Smoothing (m)", 0.01, 0.25, 0.005),
  n("range", "Depth range (m)", 0.02, 0.5, 0.005),
  n("iterations", "Filter passes", 1, 4, 1),
  n("radiusScale", "Particle size", 0.5, 2),
  n("thicknessScale", "Thickness", 0, 3),
  n("sprayDensity", "Spray below density", 0, 1),
];

const QUALITIES = Object.keys(QUALITY) as Quality[];
const TABS: { id: SettingsTab; label: string }[] = [
  { id: "fluid", label: "Fluid" },
  { id: "surface", label: "Surface" },
  { id: "post", label: "Post" },
];
</script>

<template>
  <div class="segmented tabs" role="tablist">
    <button
      v-for="item in TABS"
      :key="item.id"
      class="seg"
      role="tab"
      :class="{ on: tab === item.id }"
      :aria-selected="tab === item.id"
      @click="emit('tab', item.id)"
    >
      {{ item.label }}
    </button>
  </div>
  <div class="scroll">
    <template v-if="tab === 'fluid'">
      <p class="heading">Quality</p>
      <div class="segmented">
        <button
          v-for="q in QUALITIES"
          :key="q"
          class="seg"
          :class="{ on: quality === q }"
          :aria-pressed="quality === q"
          @click="emit('quality', q)"
          :title="`${formatCount(CAPACITY[q])} particles, ${Math.round(QUALITY[q] * 1000)} mm cells`"
        >
          {{ q }}
        </button>
      </div>
      <p class="heading">Solver</p>
      <Field v-for="f in solver" :key="f.key" :target="controlsTarget" :field="f" />
      <p class="heading">Material</p>
      <Field v-for="f in material" :key="f.key" :target="materialTarget" :field="f" />
      <p class="heading">Tools</p>
      <Field v-for="f in tool" :key="f.key" :target="controlsTarget" :field="f" />
      <Field v-for="f in sources" :key="f.key" :target="controlsTarget" :field="f" />
      <p class="heading">Bake cache</p>
      <div class="bake-row">
        <button class="text-button small" :disabled="loading" @click="emit('rebake')">Rebake scene</button>
        <button class="text-button small" :disabled="loading || cacheBytes === 0" @click="emit('clearCache')">
          Clear {{ (cacheBytes / 2 ** 20).toFixed(1) }} MB
        </button>
      </div>
    </template>
    <template v-else-if="tab === 'surface'">
      <p class="heading">Material</p>
      <Field v-for="f in look" :key="f.key" :target="lookTarget" :field="f" />
      <p class="heading">View</p>
      <Field v-for="f in viewFields" :key="f.key" :target="viewTarget" :field="f" />
      <p class="heading">Screen-space surface</p>
      <Field v-for="f in ssfrFields" :key="f.key" :target="surfaceTarget" :field="f" />
    </template>
    <VolumePanel v-else :volume="volume" />
  </div>
</template>

<style scoped>
.tabs {
  margin: 2px 2px 6px;
}
.scroll {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 0 2px 4px;
  overflow-y: auto;
  min-height: 0;
  flex: 1;
}
.heading {
  margin: 10px 4px 2px;
}
.bake-row {
  display: flex;
  gap: 4px;
}
.bake-row .text-button {
  flex: 1;
  justify-content: center;
  background: #ffffff10;
  border-radius: 10px;
}
.heading:first-child {
  margin-top: 2px;
}
</style>
