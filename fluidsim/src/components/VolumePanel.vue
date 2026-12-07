<script setup lang="ts">
// The scene's Volume, component by component in the order the frame applies them, built from VOLUME_SCHEMA.
import { ref } from "vue";
import { hasEnabled, VOLUME_SCHEMA, type ParamSchema, type Volume } from "../gfx/volume";
import Field from "./Field.vue";
import Icon from "./Icon.vue";

const props = defineProps<{ volume: Volume }>();
const open = ref<Set<string>>(new Set(["exposure", "bloom", "tonemapping"]));

const COLOR_RANGE: Record<string, [number, number]> = { lift: [-0.3, 0.3], gamma: [0.5, 1.5], gain: [0.5, 1.5] };

/** Whether a component is on; null for one that cannot be turned off. */
function enabled(id: keyof Volume): boolean | null {
  const c = props.volume[id];
  return hasEnabled(c) ? c.enabled : null;
}

function flip(id: keyof Volume) {
  const c = props.volume[id];
  if (hasEnabled(c)) c.enabled = !c.enabled;
}

function fieldOf(p: ParamSchema): ParamSchema {
  if (p.kind !== "color") return p;
  const [min, max] = COLOR_RANGE[p.key] ?? [0, 1];
  return { ...p, min, max, step: 0.01 };
}

function toggle(id: string) {
  const next = new Set(open.value);
  if (next.has(id)) next.delete(id);
  else next.add(id);
  open.value = next;
}
</script>

<template>
  <section v-for="c in VOLUME_SCHEMA" :key="c.id" class="component">
    <div class="component-head">
      <button class="component-title" :aria-expanded="open.has(c.id)" @click="toggle(c.id)">
        <Icon name="down" :size="14" class="chevron" :class="{ shut: !open.has(c.id) }" />
        {{ c.label }}
      </button>
      <button
        v-if="hasEnabled(volume[c.id])"
        class="switch-button"
        role="switch"
        :aria-label="`${c.label} on`"
        :aria-checked="enabled(c.id) === true"
        @click="flip(c.id)"
      >
        <i class="switch" :class="{ on: enabled(c.id) === true }" />
      </button>
    </div>
    <div v-if="open.has(c.id)" class="fields" :class="{ off: enabled(c.id) === false }">
      <Field v-for="p in c.params" :key="p.key" :target="volume[c.id]" :field="fieldOf(p)" />
    </div>
  </section>
</template>

<style scoped>
.component {
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.component-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
}
.component-title {
  display: flex;
  align-items: center;
  gap: 6px;
  height: 28px;
  padding: 0 6px 0 2px;
  border: none;
  border-radius: 8px;
  background: transparent;
  font-size: 12px;
  font-weight: 600;
  color: #f2f2f4d8;
  cursor: pointer;
}
.component-title:hover {
  background: #ffffff12;
}
.chevron {
  color: #f2f2f480;
  transition: transform 150ms ease;
}
.chevron.shut {
  transform: rotate(-90deg);
}
.fields {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding-bottom: 6px;
}
.fields.off {
  opacity: 0.45;
}
.switch-button {
  padding: 4px;
  border: none;
  background: transparent;
  cursor: pointer;
}
</style>
