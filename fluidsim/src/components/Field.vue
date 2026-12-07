<script setup lang="ts">
import { computed } from "vue";
import type { ParamSchema } from "../gfx/volume";
import { formatNumber } from "../format";
import Slider from "./Slider.vue";

const props = defineProps<{ target: object; field: ParamSchema }>();
const emit = defineEmits<{ change: [] }>();

const value = computed((): unknown => Reflect.get(props.target, props.field.key));
const number = computed(() => (typeof value.value === "number" ? value.value : 0));
const color = computed(() => (Array.isArray(value.value) ? (value.value as number[]) : [0, 0, 0]));
const CHANNELS = ["R", "G", "B"] as const;

function set(v: unknown) {
  Reflect.set(props.target, props.field.key, v);
  emit("change");
}

function setChannel(i: number, v: number) {
  const next = [...color.value];
  next[i] = v;
  set(next);
}
</script>

<template>
  <Slider
    v-if="field.kind === 'number'"
    :value="number"
    :min="field.min ?? 0"
    :max="field.max ?? 1"
    :step="field.step"
    :curve="field.curve"
    :label="field.label"
    :text="formatNumber(number, field.step)"
    @input="set"
  />
  <div v-else-if="field.kind === 'color'" class="color-field">
    <span class="color-label">
      {{ field.label }}
      <i
        class="swatch"
        :style="{
          background: `rgb(${color.map((c) => Math.round(Math.min(1, Math.max(0, c)) ** (1 / 2.2) * 255)).join(',')})`,
        }"
      />
    </span>
    <div class="channels">
      <Slider
        v-for="(c, i) in CHANNELS"
        :key="c"
        :value="color[i] ?? 0"
        :min="field.min ?? 0"
        :max="field.max ?? 1"
        :step="field.step"
        :curve="field.curve"
        :label="c"
        :text="formatNumber(color[i] ?? 0, field.step)"
        @input="setChannel(i, $event)"
      />
    </div>
  </div>
  <div v-else-if="field.kind === 'choice'" class="segmented">
    <button
      v-for="choice in field.choices ?? []"
      :key="choice"
      class="seg"
      :class="{ on: value === choice }"
      :aria-pressed="value === choice"
      @click="set(choice)"
    >
      {{ choice }}
    </button>
  </div>
  <button v-else class="switch-row" role="switch" :aria-checked="value === true" @click="set(value !== true)">
    <span>{{ field.label }}</span>
    <i class="switch" :class="{ on: value === true }" />
  </button>
</template>

<style scoped>
.color-field {
  display: flex;
  flex-direction: column;
  gap: 3px;
}
.color-label {
  display: flex;
  align-items: center;
  gap: 8px;
  margin: 2px 4px 0;
  font-size: 12px;
  color: #f2f2f4e0;
}
.swatch {
  width: 12px;
  height: 12px;
  border-radius: 4px;
  border: 1px solid #ffffff30;
}
.channels {
  display: grid;
  grid-template-columns: 1fr 1fr 1fr;
  gap: 3px;
}
.channels :deep(.slider) {
  padding: 0 8px;
  height: 26px;
}
</style>
