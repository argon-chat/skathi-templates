<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, reactive, ref, shallowRef, toRaw } from "vue";
import { appWindow } from "skathi:app";
import { gc, runtime } from "skathi:runtime";
import FrameDebugger from "./components/FrameDebugger.vue";
import Icon, { type IconName } from "./components/Icon.vue";
import SettingsPanel, { type SettingsTab } from "./components/SettingsPanel.vue";
import WindowControls from "./components/WindowControls.vue";
import { TOOLS, type SimControls, type Tool } from "./fluid/simulation";
import type { Quality } from "./fluid/units";
import type { Volume } from "./gfx/volume";
import { formatCount, formatMs } from "./format";
import { Renderer, type DebugTarget, type PassTime, type ViewSettings } from "./renderer";
import { SCENE_IDS, type SceneId, type SceneSpec } from "./scene/spec";
import { SCENES } from "./scene/scenes";
import { hideTip, showTip, tip } from "./tooltip";

const TOOL_INFO: Record<Tool, { icon: IconName; label: string; key: string }> = {
  orbit: { icon: "orbit", label: "Orbit", key: "1" },
  stir: { icon: "stir", label: "Stir", key: "2" },
  pull: { icon: "pull", label: "Pull", key: "3" },
  pour: { icon: "pour", label: "Pour", key: "4" },
  drain: { icon: "drain", label: "Drain", key: "5" },
  obstacle: { icon: "obstacle", label: "Drop obstacle", key: "6" },
};

const SHORTCUTS: [string, string][] = [
  ["1 – 6", "Tools"],
  ["Ctrl+1 – 3", "Water, slime, lava"],
  ["Space", "Pause"],
  ["S", "Step one frame"],
  ["R", "Reset the scene"],
  ["[  ]", "Tool radius"],
  ["Tab", "Settings"],
  ["F  Shift+F", "Next, previous debug view"],
  ["H", "HDR output"],
  ["Right drag", "Orbit with any tool"],
  ["Middle drag", "Pan"],
  ["Wheel", "Zoom"],
];

const canvas = ref<HTMLCanvasElement | null>(null);
const error = ref("");
const ready = ref(false);
const loading = ref(false);
const sceneId = ref<SceneId>("water");
const quality = ref<Quality>("high");
const spec = shallowRef<SceneSpec | null>(null);
const volume = shallowRef<Volume | null>(null);
const open = ref<"" | "debugger" | "shortcuts">("");
const panel = ref(true);
const tab = ref<SettingsTab>("fluid");
const debugTargets = shallowRef<readonly DebugTarget[]>([]);
const passTimes = shallowRef<readonly PassTime[]>([]);
const timed = ref(false);
const hdrAvailable = ref(false);
const hdrPeak = ref(1);
const rayTracing = shallowRef({ available: false, reason: "" });
const stats = reactive({
  fps: 0,
  frameMs: 0,
  gpuMs: 0,
  simMs: 0,
  particles: 0,
  capacity: 0,
  passes: [] as { label: string; ms: number }[],
});
const showPasses = ref(false);
const bakeStage = ref("");
const cacheBytes = ref(0);

const controls = reactive<SimControls>({
  paused: false,
  substeps: 4,
  timeScale: 1,
  gravity: 9.81,
  tool: "orbit",
  toolActive: false,
  toolRadius: 0.45,
  toolStrength: 1,
  pourRate: 8000,
  emitter: true,
  waves: true,
});

const view = reactive<ViewSettings>({
  renderScale: 1,
  rayTracing: { enabled: false, shadows: true, occlusion: true, reflections: true },
  surface: { radiusScale: 1.15, thicknessScale: 1, sprayDensity: 0.3, smoothing: 0.065, range: 0.1, iterations: 2 },
  refraction: 1,
  reflections: 0.6,
  debugTarget: "",
  debugMip: 0,
  hdr: false,
});

let renderer: Renderer | null = null;
let raf = 0;
let last = performance.now();
let stepFrames = 0;
/** Frames left to render; devtools lower it to stop the loop (see memoryCheck). */
const budget = { frames: Infinity };
let statsAt = 0;
let frames = 0;

const caption = computed(
  () => navigator.platform !== "MacIntel" && appWindow.chrome.titleBarStyle === "hidden" && !appWindow.isFullscreen(),
);
const hdrOn = computed(() => view.hdr && hdrAvailable.value);
const canvasStyle = computed(() => ({
  cursor: controls.tool === "orbit" ? "grab" : "crosshair",
  ...(hdrOn.value ? { "--shading": `hdr-canvas(${hdrPeak.value.toFixed(2)})` } : {}),
}));
const debugLabel = computed(() => view.debugTarget || "Final image");

async function loadScene(id: SceneId, keepCamera = false, rebake = false) {
  const r = renderer;
  if (!r) return;
  loading.value = true;
  bakeStage.value = "Loading the scene";
  sceneId.value = id;
  try {
    const s = await r.load(id, quality.value, {
      keepCamera,
      rebake,
      progress: (p) => {
        bakeStage.value = p.fraction > 0 && p.fraction < 1 ? `${p.stage} ${Math.round(p.fraction * 100)}%` : p.stage;
      },
    });
    cacheBytes.value = r.lastLoad?.cacheBytes ?? 0;
    if (r.scene?.spec !== s) return;
    spec.value = reactive(s) as SceneSpec;
    volume.value = reactive(r.volume) as Volume;
    controls.emitter = true;
    controls.waves = true;
    if (view.debugTarget && !r.debugTargets.some((t) => t.name === view.debugTarget)) view.debugTarget = "";
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e);
  } finally {
    loading.value = false;
  }
}

function rebake() {
  void loadScene(sceneId.value, true, true);
}

async function clearCache() {
  await renderer?.clearCache();
  cacheBytes.value = 0;
}

function setQuality(q: Quality) {
  quality.value = q;
  void loadScene(sceneId.value, true);
}

function reset() {
  void loadScene(sceneId.value, true);
}

function setTool(t: Tool) {
  controls.tool = t;
  controls.toolActive = false;
}

function clearObstacles() {
  renderer?.clearObstacles();
}

function step() {
  controls.paused = true;
  stepFrames = 1;
}

function toggleHdr() {
  view.hdr = !view.hdr;
  renderer?.hdr.request(view.hdr);
}

function selectDebug(name: string) {
  view.debugTarget = name;
  view.debugMip = 0;
}

function cycleDebug(by: number) {
  const names = ["", ...debugTargets.value.map((t) => t.name)];
  const i = names.indexOf(view.debugTarget);
  selectDebug(names[(i + by + names.length) % names.length] ?? "");
}

function tick(now: number) {
  raf = requestAnimationFrame(tick);
  const r = renderer;
  if (!r || r.busy || budget.frames <= 0) return;
  budget.frames--;
  const dt = Math.min(0.1, (now - last) / 1000);
  last = now;
  r.resize(innerWidth, innerHeight, (devicePixelRatio || 1) * view.renderScale);
  const c = toRaw(controls);
  const stepping = stepFrames > 0;
  if (stepping) stepFrames--;
  r.render(stepping ? { ...c, paused: false } : c, toRaw(view), dt);
  frames++;
  if (now - statsAt > 400) {
    const s = r.stats;
    const passes = s.gpu?.passes ?? [];
    stats.fps = (frames * 1000) / Math.max(1, now - statsAt);
    stats.frameMs = 1000 / Math.max(1, stats.fps);
    stats.gpuMs = s.gpu?.total ?? 0;
    stats.simMs = passes.find((p) => p.label === "Fluid simulation")?.ms ?? 0;
    stats.particles = s.particles;
    stats.capacity = s.capacity;
    stats.passes = passes.slice(0, 18);
    debugTargets.value = r.debugTargets;
    if (open.value === "debugger") passTimes.value = r.passTimes;
    statsAt = now;
    frames = 0;
  }
}

const drag = { button: -1, x: 0, y: 0 };

function pointerAt(e: PointerEvent) {
  const r = renderer;
  if (!r) return;
  r.pointer.x = e.offsetX * r.pixelScale;
  r.pointer.y = e.offsetY * r.pixelScale;
  r.pointer.over = true;
}

function down(e: PointerEvent) {
  open.value = "";
  pointerAt(e);
  const target = e.currentTarget;
  if (target instanceof HTMLElement) target.setPointerCapture(e.pointerId);
  drag.button = e.button === 0 && e.altKey ? 2 : e.button;
  drag.x = e.clientX;
  drag.y = e.clientY;
  if (drag.button !== 0) return;
  if (controls.tool === "obstacle") void renderer?.placeObstacle(controls.toolRadius);
  else if (controls.tool !== "orbit") controls.toolActive = true;
}

function move(e: PointerEvent) {
  pointerAt(e);
  const r = renderer;
  if (!r || drag.button < 0) return;
  const dx = e.clientX - drag.x;
  const dy = e.clientY - drag.y;
  drag.x = e.clientX;
  drag.y = e.clientY;
  if (drag.button === 1 || (drag.button === 2 && e.shiftKey)) r.camera.pan(dx, dy, innerHeight);
  else if (drag.button === 2 || (drag.button === 0 && controls.tool === "orbit")) r.camera.orbit(dx, dy);
}

function up() {
  drag.button = -1;
  controls.toolActive = false;
}

function leave() {
  if (renderer && drag.button < 0) renderer.pointer.over = false;
}

function wheel(e: WheelEvent) {
  e.preventDefault();
  renderer?.camera.zoom(e.deltaY);
}

function key(e: KeyboardEvent) {
  if (e.target instanceof HTMLInputElement) return;
  const k = e.key;
  if (e.ctrlKey && ["1", "2", "3"].includes(k)) {
    e.preventDefault();
    void loadScene(SCENE_IDS[Number(k) - 1] ?? "water");
    return;
  }
  if (e.ctrlKey || e.metaKey || e.altKey) return;
  const tool = TOOLS.find((t) => TOOL_INFO[t].key === k);
  if (tool) setTool(tool);
  else if (k === " ") controls.paused = !controls.paused;
  else if (k === "s" || k === "S") step();
  else if (k === "r" || k === "R") reset();
  else if (k === "[") controls.toolRadius = Math.max(0.1, controls.toolRadius / 1.15);
  else if (k === "]") controls.toolRadius = Math.min(1.5, controls.toolRadius * 1.15);
  else if (k === "Tab") panel.value = !panel.value;
  else if (k === "f" || k === "F") cycleDebug(e.shiftKey ? -1 : 1);
  else if (k === "h" || k === "H") toggleHdr();
  else if (k === "?") open.value = open.value === "shortcuts" ? "" : "shortcuts";
  else if (k === "Escape") open.value = "";
  else return;
  e.preventDefault();
}

/**
 * The memory regression check, for devtools (`fluidsim.memoryCheck(600)`): renders `frames` frames after a
 * warm-up and reports the JS heap, the process and the template's GPU textures before and after. Each
 * should be flat; a frame that leaks shows up as growth proportional to `frames`.
 */
async function memoryCheck(frames = 600) {
  const r = renderer;
  if (!r) return null;
  const until = (n: number) =>
    new Promise<void>((resolve) => {
      budget.frames = n;
      const wait = () => (budget.frames <= 0 ? resolve() : setTimeout(wait, 50));
      wait();
    });
  const sample = () => {
    gc.collect({ mode: "full" });
    const m = runtime.memoryUsage();
    return { rssMB: m.rss / 2 ** 20, heapMB: m.heapUsed / 2 ** 20, externalMB: m.external / 2 ** 20, ...r.resources() };
  };
  await until(120);
  const before = sample();
  await until(frames);
  const after = sample();
  budget.frames = Infinity;
  return { frames, before, after };
}

function displayChanged(e: Event) {
  const r = renderer;
  if (!r) return;
  r.hdr.displayChanged(e);
  hdrAvailable.value = r.hdr.display.outputHdr;
  hdrPeak.value = r.hdr.peak;
}

onMounted(async () => {
  window.addEventListener("keydown", key);
  const c = canvas.value;
  if (!c) return;
  try {
    renderer = await Renderer.create(c);
    rayTracing.value = renderer.rayTracing;
    timed.value = renderer.timer.enabled;
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e);
    return;
  }
  (globalThis as { fluidsim?: unknown }).fluidsim = {
    renderer,
    controls,
    view,
    loadScene,
    selectDebug,
    budget,
    memoryCheck,
  };
  ready.value = true;
  raf = requestAnimationFrame(tick);
  await loadScene("water");
});

onBeforeUnmount(() => {
  window.removeEventListener("keydown", key);
  cancelAnimationFrame(raf);
  renderer?.destroy();
  renderer = null;
});
</script>

<template>
  <main
    id="fluidsim"
    :data-ready="ready && !!spec"
    :data-scene="sceneId"
    :data-particles="stats.particles"
    :data-debug="view.debugTarget"
  >
    <canvas
      ref="canvas"
      class="surface"
      :style="canvasStyle"
      @pointerdown="down"
      @pointermove="move"
      @pointerup="up"
      @pointercancel="up"
      @pointerleave="leave"
      @wheel="wheel"
      @contextmenu.prevent
    />
    <sk-surface class="probe" aria-hidden="true" @surfacedisplaychange="displayChanged" />

    <div v-if="error" class="unsupported" role="alert">
      <p class="unsupported-title">Fluidsim needs WebGPU</p>
      <p class="unsupported-body">{{ error }}</p>
    </div>

    <header class="strip">
      <div class="cluster pill scenes" role="tablist" aria-label="Scene">
        <button
          v-for="(id, i) in SCENE_IDS"
          :key="id"
          class="scene"
          role="tab"
          :class="{ on: sceneId === id }"
          :aria-selected="sceneId === id"
          @click="loadScene(id)"
          @pointerenter="showTip($event, `${SCENES[id].label}  Ctrl+${i + 1}`, true)"
          @pointerleave="hideTip"
        >
          {{ SCENES[id].label }}
        </button>
      </div>

      <div class="cluster pill transport">
        <button
          id="play"
          class="icon-button"
          :aria-label="controls.paused ? 'Play' : 'Pause'"
          @click="controls.paused = !controls.paused"
          @pointerenter="showTip($event, controls.paused ? 'Play  Space' : 'Pause  Space', true)"
          @pointerleave="hideTip"
        >
          <Icon :name="controls.paused ? 'play' : 'pause'" />
        </button>
        <button
          id="step"
          class="icon-button"
          aria-label="Step"
          @click="step"
          @pointerenter="showTip($event, 'Step one frame  S', true)"
          @pointerleave="hideTip"
        >
          <Icon name="step" />
        </button>
        <button
          id="reset"
          class="icon-button"
          aria-label="Reset"
          @click="reset"
          @pointerenter="showTip($event, 'Reset  R', true)"
          @pointerleave="hideTip"
        >
          <Icon name="reset" />
        </button>
        <i class="bar-rule" />
        <button class="perf" :aria-expanded="showPasses" @click="showPasses = !showPasses">
          <span
            ><b>{{ stats.fps.toFixed(0) }}</b> fps</span
          >
          <span
            >GPU <b>{{ formatMs(stats.gpuMs) }}</b> ms</span
          >
          <span
            >sim <b>{{ formatMs(stats.simMs) }}</b> ms</span
          >
          <span
            ><b>{{ formatCount(stats.particles) }}</b> particles</span
          >
        </button>
      </div>

      <div class="end">
        <div class="cluster pill anchor">
          <button
            id="debugger"
            class="text-button debug-button"
            :class="{ on: open === 'debugger' || view.debugTarget !== '' }"
            :aria-expanded="open === 'debugger'"
            @click="open = open === 'debugger' ? '' : 'debugger'"
            @pointerenter="showTip($event, 'Frame debugger  F', true)"
            @pointerleave="hideTip"
          >
            <Icon name="layers" />
            <span class="debug-name">{{ debugLabel }}</span>
            <Icon name="down" :size="14" />
          </button>
          <button
            id="hdr"
            class="text-button hdr"
            :class="{ on: view.hdr }"
            :aria-pressed="view.hdr"
            @click="toggleHdr"
            @pointerenter="
              showTip(
                $event,
                view.hdr && !hdrAvailable ? 'HDR asked for; the display is SDR  H' : 'HDR output  H',
                true,
              )
            "
            @pointerleave="hideTip"
          >
            HDR
          </button>
          <button
            id="settings"
            class="icon-button"
            :class="{ on: panel }"
            aria-label="Settings"
            :aria-expanded="panel"
            @click="panel = !panel"
            @pointerenter="showTip($event, 'Settings  Tab', true)"
            @pointerleave="hideTip"
          >
            <Icon name="sliders" />
          </button>
          <button
            id="shortcuts"
            class="icon-button"
            :class="{ on: open === 'shortcuts' }"
            aria-label="Shortcuts"
            @click="open = open === 'shortcuts' ? '' : 'shortcuts'"
            @pointerenter="showTip($event, 'Shortcuts  ?', true)"
            @pointerleave="hideTip"
          >
            <Icon name="keyboard" />
          </button>
        </div>
        <WindowControls v-if="caption" />
      </div>
    </header>

    <nav class="rail pill" aria-label="Tools">
      <button
        v-for="t in TOOLS"
        :key="t"
        class="icon-button"
        :class="{ on: controls.tool === t }"
        :aria-label="TOOL_INFO[t].label"
        :aria-pressed="controls.tool === t"
        @click="setTool(t)"
        @pointerenter="showTip($event, `${TOOL_INFO[t].label}  ${TOOL_INFO[t].key}`, false, 'right')"
        @pointerleave="hideTip"
      >
        <Icon :name="TOOL_INFO[t].icon" />
      </button>
      <i class="rail-rule" />
      <button
        class="icon-button"
        aria-label="Remove obstacles"
        @click="clearObstacles"
        @pointerenter="showTip($event, 'Remove obstacles', false, 'right')"
        @pointerleave="hideTip"
      >
        <Icon name="trash" />
      </button>
    </nav>

    <Transition name="pop">
      <FrameDebugger
        v-if="open === 'debugger'"
        class="popover pill debugger-pop"
        :targets="debugTargets"
        :selected="view.debugTarget"
        :mip="view.debugMip"
        :passes="passTimes"
        :timed="timed"
        @select="selectDebug"
        @mip="view.debugMip = $event"
      />
    </Transition>

    <Transition name="pop">
      <div v-if="open === 'shortcuts'" class="popover pill shortcuts" role="dialog" aria-label="Shortcuts">
        <p class="heading">Shortcuts</p>
        <div v-for="[keys, what] in SHORTCUTS" :key="keys" class="shortcut-row">
          <span>{{ what }}</span
          ><kbd>{{ keys }}</kbd>
        </div>
      </div>
    </Transition>

    <Transition name="pop">
      <div v-if="showPasses && stats.passes.length" class="popover pill passes" aria-label="GPU passes">
        <p class="heading">GPU time by pass</p>
        <div v-for="p in stats.passes" :key="p.label" class="pass-row">
          <span>{{ p.label }}</span
          ><b>{{ formatMs(p.ms) }}</b>
        </div>
      </div>
    </Transition>

    <Transition name="pop">
      <aside v-if="panel && spec && volume" class="panel pill" aria-label="Settings">
        <SettingsPanel
          :tab="tab"
          :spec="spec"
          :controls="controls"
          :view="view"
          :volume="volume"
          :quality="quality"
          :cache-bytes="cacheBytes"
          :loading="loading"
          :ray-tracing="rayTracing"
          @tab="tab = $event"
          @quality="setQuality"
          @rebake="rebake"
          @clear-cache="clearCache"
        />
      </aside>
    </Transition>

    <p class="hint" :class="{ shown: loading || !ready }">{{ ready ? bakeStage : "Starting the GPU…" }}</p>

    <div v-if="tip" class="tip" :class="tip.place" :style="{ left: `${tip.x}px`, top: `${tip.y}px` }">
      {{ tip.text }}
    </div>
  </main>
</template>
