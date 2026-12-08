<script setup lang="ts">
// The frame debugger's menu: every texture the frame writes that has a way to be shown, in the order the
// frame writes them. Picking one draws it on the canvas instead of the final image. Below them, the passes
// the frame runs, in order, with what each took on the GPU.
import { computed } from "vue";
import { formatMs } from "../format";
import type { DebugTarget, PassTime } from "../renderer";
import Icon from "./Icon.vue";

const props = defineProps<{
  targets: readonly DebugTarget[];
  selected: string;
  mip: number;
  passes: readonly PassTime[];
  /** Whether the device has timestamp queries to time the passes with. */
  timed: boolean;
}>();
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

const longest = computed(() => Math.max(0.001, ...props.passes.map((p) => p.ms ?? 0)));
const total = computed(() => props.passes.reduce((sum, p) => sum + (p.ms ?? 0), 0));
</script>

<template>
  <div class="debugger">
    <div class="menu column" role="menu">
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
    <section class="column times" aria-label="GPU time by pass">
      <p class="heading">
        <span>GPU time by pass</span>
        <span v-if="timed" class="total">{{ formatMs(total) }} ms</span>
      </p>
      <p v-if="!timed" class="untimed">This GPU has no timestamp queries.</p>
      <div v-for="p in passes" :key="p.name" class="pass">
        <div class="line">
          <span class="name">{{ p.name }}</span>
          <span class="ms">{{ p.ms === null ? "–" : formatMs(p.ms) }}</span>
        </div>
        <span class="bar" :style="{ width: `${((p.ms ?? 0) / longest) * 100}%` }" />
      </div>
    </section>
  </div>
</template>

<style scoped>
.debugger {
  display: flex;
  max-height: calc(100vh - 80px);
}
.column {
  width: 268px;
  overflow-y: auto;
}
.column > * {
  flex-shrink: 0;
}
.times {
  padding: 6px 6px 6px 0;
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
.heading {
  display: flex;
  justify-content: space-between;
  margin-top: 6px;
}
.total {
  font-variant-numeric: tabular-nums;
}
.untimed {
  padding: 0 10px 6px;
  font-size: 12px;
  color: #f2f2f480;
}
.pass {
  padding: 3px 10px;
}
.line {
  display: flex;
  gap: 8px;
  font-size: 12px;
  color: #f2f2f4cc;
}
.line .name {
  overflow: hidden;
  text-overflow: ellipsis;
}
.bar {
  display: block;
  height: 2px;
  margin-top: 3px;
  border-radius: 1px;
  background: #5b8cffa6;
}
.ms {
  margin-left: auto;
  font-variant-numeric: tabular-nums;
  color: #f2f2f499;
}
</style>
