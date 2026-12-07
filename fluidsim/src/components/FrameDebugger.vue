<script setup lang="ts">
// The frame debugger's menu: every texture the frame writes that has a way to be shown, in the order the
// frame writes them. Picking one draws it on the canvas instead of the final image.
import type { DebugTarget } from "../renderer";
import Icon from "./Icon.vue";

defineProps<{ targets: readonly DebugTarget[]; selected: string; mip: number }>();
const emit = defineEmits<{ select: [string]; mip: [number] }>();

const KIND: Record<DebugTarget["visual"], string> = {
  hdr: "HDR",
  color: "colour",
  depth: "depth",
  "linear-depth": "distance",
  normal: "normals",
  scalar: "data",
  mask: "mask",
};
</script>

<template>
  <div class="menu debugger" role="menu">
    <button class="item" role="menuitemradio" :aria-checked="selected === ''" @click="emit('select', '')">
      Final image
      <Icon v-if="selected === ''" name="check" class="check" />
    </button>
    <div class="rule" />
    <button
      v-for="t in targets"
      :key="t.name"
      class="item"
      role="menuitemradio"
      :aria-checked="selected === t.name"
      @click="emit('select', t.name)"
    >
      <span class="name">{{ t.name }}</span>
      <span class="kind">{{ KIND[t.visual] }}{{ t.mips > 1 ? ` · ${t.mips} mips` : "" }}</span>
      <Icon v-if="selected === t.name" name="check" class="check" />
    </button>
    <template v-for="t in targets" :key="`${t.name}-mips`">
      <div v-if="selected === t.name && t.mips > 1" class="mips">
        <span>Mip</span>
        <button class="icon-button tiny" aria-label="Larger mip" :disabled="mip <= 0" @click="emit('mip', mip - 1)">
          <Icon name="down" :size="14" class="left" />
        </button>
        <span class="mip">{{ mip }}</span>
        <button
          class="icon-button tiny"
          aria-label="Smaller mip"
          :disabled="mip >= t.mips - 1"
          @click="emit('mip', mip + 1)"
        >
          <Icon name="down" :size="14" class="right" />
        </button>
      </div>
    </template>
  </div>
</template>

<style scoped>
.debugger {
  width: 268px;
  max-height: calc(100vh - 80px);
  overflow-y: auto;
}
.item {
  height: 30px;
}
.name {
  white-space: nowrap;
}
.kind {
  margin-left: auto;
  font-size: 11px;
  color: #f2f2f466;
  white-space: nowrap;
}
.item .check {
  margin-left: 6px;
}
.mips {
  display: flex;
  align-items: center;
  gap: 4px;
  padding: 6px 10px 2px;
  font-size: 12px;
  color: #f2f2f4b3;
}
.mips > span:first-child {
  margin-right: auto;
}
.mip {
  width: 22px;
  text-align: center;
  font-variant-numeric: tabular-nums;
}
.left {
  transform: rotate(90deg);
}
.right {
  transform: rotate(-90deg);
}
</style>
