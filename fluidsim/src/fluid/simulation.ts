import { loadShader, readBuffer, type LoadedShader } from "skathi:gpu";
import mpmShader from "./shaders/mpm.slang";
import { samplers } from "../gfx/fullscreen";
import type { RenderGraph } from "../gfx/graph";
import type { Vec3 } from "../gfx/math";
import type { SceneWorld } from "../scene/world";
import type { Emitter, Material, Waves } from "../scene/spec";
import { STYLE } from "../scene/spec";
import { EmitAccumulator, FIXED_POINT, gravityCells, paddle, secondsPerUnit, SOLVER_DT, speedCells } from "./units";

export const TOOLS = ["orbit", "stir", "pull", "pour", "drain", "obstacle"] as const;
export type Tool = (typeof TOOLS)[number];
const TOOL_MODE: Record<Tool, number> = { orbit: 0, stir: 1, pull: 2, pour: 3, drain: 4, obstacle: 0 };

export interface SimControls {
  paused: boolean;
  substeps: number;
  timeScale: number;
  gravity: number;
  tool: Tool;
  /** Whether the pointer is pressed with a fluid tool. */
  toolActive: boolean;
  toolRadius: number;
  toolStrength: number;
  /** Particles a second the pour tool adds. */
  pourRate: number;
  emitter: boolean;
  waves: boolean;
}

const PARAM_STRIDE = 256;
const MAX_SUBSTEPS = 8;
/** Whitewater particles kept at once, how many a fully foamed particle sheds per solver unit, and how long one lasts (s). */
export const WHITEWATER = 65536;
const WHITEWATER_RATE = 2.5;
const WHITEWATER_LIFE = 5;

/**
 * MLS-MPM on the GPU. Owns the particle and grid buffers, runs the substeps of a frame as one graph
 * pass of compute dispatches, and writes the splats the renderer draws and the height field the
 * lighting reads.
 */
export class Simulation {
  readonly capacity: number;
  readonly grid: Vec3;
  readonly particles: GPUBuffer;
  readonly cells: GPUBuffer;
  readonly counters: GPUBuffer;
  readonly freeList: GPUBuffer;
  readonly splats: GPUBuffer;
  readonly columns: GPUBuffer;
  /** Spray, foam and bubbles: `WhitewaterParticle`s, a ring the simulation sheds into. */
  readonly whitewater: GPUBuffer;
  readonly #params: GPUBuffer;
  readonly #paramWriter = mpmShader.structs.SimParams.writer();
  readonly #shader: LoadedShader<typeof mpmShader>;
  readonly #pipelines: Record<string, GPUComputePipeline> = {};
  #group: GPUBindGroup | null = null;
  #world: SceneWorld | null = null;
  #time = 0;
  #frame = 0;
  #seedCount = 0;
  #needsSeed = false;
  readonly #emit = new EmitAccumulator();
  readonly #pour = new EmitAccumulator();
  alive = 0;
  /** World x of the wave paddle's face after the last step, -1e4 without waves. */
  paddleX = -1e4;
  #reading = false;

  constructor(
    private readonly device: GPUDevice,
    readonly cell: number,
    readonly domainMin: Vec3,
    grid: Vec3,
    capacity: number,
    private readonly pick: GPUBuffer,
  ) {
    this.grid = grid;
    this.capacity = capacity;
    const nodes = grid[0] * grid[1] * grid[2];
    const S = mpmShader.structs;
    const storage = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC;
    const make = (label: string, size: number) =>
      device.createBuffer({ label, size: Math.max(16, size), usage: storage });
    this.particles = make("particles", capacity * S.Particle.size);
    this.cells = make("grid", nodes * S.GridNode.size);
    this.counters = make("counters", S.Counters.size);
    this.freeList = make("free list", capacity * 4);
    this.splats = make("splats", capacity * S.Splat.size);
    this.columns = make("columns", grid[0] * grid[2] * S.Column.size);
    this.whitewater = make("whitewater", WHITEWATER * S.WhitewaterParticle.size);
    this.#params = device.createBuffer({
      label: "sim params",
      size: PARAM_STRIDE * MAX_SUBSTEPS,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    this.#shader = loadShader(device, mpmShader);
    for (const name of Object.keys(mpmShader.entryPoints)) {
      this.#pipelines[name] = device.createComputePipeline({
        label: name,
        layout: this.#shader.pipelineLayout,
        compute: { module: this.#shader.module, entryPoint: name },
      });
    }
  }

  /** Binds the world the particles collide with. */
  attach(world: SceneWorld) {
    this.#world = world;
    this.#makeGroup();
  }

  #makeGroup() {
    const world = this.#world;
    if (!world) return;
    this.#group = this.#shader.bindGroup(
      "sim",
      {
        particles: this.particles,
        cells: this.cells,
        counters: this.counters,
        freeList: this.freeList,
        splats: this.splats,
        columns: this.columns,
        whitewater: this.whitewater,
        pick: this.pick,
        sdf: world.sdf.createView({ dimension: "3d" }),
        linear: samplers(this.device).linear,
        shape: world.shape,
        params: { buffer: this.#params, offset: 0, size: mpmShader.structs.SimParams.size },
      },
      "sim",
    );
  }

  /** Starts over from `seeds` (x, y, z in cells and temperature per particle). */
  reset(seeds: ArrayBuffer, count: number) {
    const n = Math.min(count, this.capacity);
    // The seed kernel reads the seeds from the splats' positions; the frame's `splat` then overwrites them.
    const stride = mpmShader.structs.Splat.size / 4;
    const staged = new Float32Array(n * stride);
    const from = new Float32Array(seeds, 0, n * 4);
    for (let i = 0; i < n; i++) staged.set(from.subarray(i * 4, i * 4 + 4), i * stride);
    if (n > 0) this.device.queue.writeBuffer(this.splats, 0, staged);
    this.#seedCount = n;
    this.#needsSeed = true;
    this.#time = 0;
    this.#emit.reset();
    this.#pour.reset();
    const counters = mpmShader.structs.Counters.writer().setAll({
      stamp: 0,
      free: 0,
      highWater: n,
      alive: n,
      spare0: 0,
      shed: 0,
      spare1: 0,
      spare2: 0,
    });
    this.device.queue.writeBuffer(
      this.counters,
      0,
      new Uint8Array(counters.buffer, counters.byteOffset, counters.byteLength),
    );
    this.alive = n;
    this.device.queue.writeBuffer(
      this.whitewater,
      0,
      new Uint8Array(WHITEWATER * mpmShader.structs.WhitewaterParticle.size),
    );
    this.#makeGroup();
  }

  get time() {
    return this.#time;
  }

  /** Adds the frame's simulation to the graph: the substeps, then the splats and height field. */
  add(
    graph: RenderGraph,
    material: Material,
    style: keyof typeof STYLE,
    controls: SimControls,
    extras: { emitter: Emitter | null; waves: Waves | null; outflow: number },
  ) {
    const group = this.#group;
    if (!group) return;
    const frameSeconds = 1 / 60;
    const substeps = Math.min(MAX_SUBSTEPS - 1, Math.max(1, Math.round(controls.substeps)));
    const unit = secondsPerUnit(frameSeconds, substeps, controls.timeScale);
    const steps = controls.paused ? 0 : substeps;
    const subSeconds = (frameSeconds * controls.timeScale) / substeps;
    const plans: { emit: number; fromTool: boolean }[] = [];
    for (let s = 0; s < steps; s++) {
      const t = this.#time + subSeconds * (s + 1);
      const margin = 2;
      const wave =
        controls.waves && extras.waves
          ? paddle(t, extras.waves.amplitude, extras.waves.period, this.cell, unit, margin)
          : { x: 0, v: 0 };
      this.paddleX = controls.waves && extras.waves ? this.domainMin[0]! + wave.x * this.cell : -1e4;
      const emitter = extras.emitter;
      // A source that never stops holds back once the domain is three quarters full, so the particle
      // count, and with it the solver's cost, stays bounded whatever drains away.
      const room = this.alive < this.capacity * 0.75;
      const emitting = !!emitter && controls.emitter && t < emitter.duration && room;
      const pouring = controls.tool === "pour" && controls.toolActive;
      let emit = 0;
      let fromTool = false;
      if (pouring) {
        emit = this.#pour.take(controls.pourRate, subSeconds);
        fromTool = true;
      } else if (emitting) emit = this.#emit.take(emitter.rate, subSeconds);
      plans.push({ emit, fromTool });
      const ev = emitter?.velocity ?? [0, 0, 0];
      const at = emitter ? emitter.at.map((v, i) => (v - this.domainMin[i]!) / this.cell) : [0, 0, 0];
      this.#paramWriter.setAll({
        grid: [...this.grid, this.capacity],
        step: [SOLVER_DT, gravityCells(controls.gravity, this.cell, unit), FIXED_POINT, t / unit],
        fluid: [material.restDensity, material.stiffness, material.viscosity, material.cohesion],
        elastic: [material.shear, material.relaxation, material.coldViscosity, material.crustStiffness],
        thermal: [material.surfaceCooling, material.rockCooling, material.ventHeating, extras.outflow / this.cell],
        foam: [material.foamSpeed, material.foamStrain, material.foamKeep, material.impactFoam],
        domain: [...this.domainMin, this.cell],
        walls: [margin, material.friction, wave.x, wave.v],
        tool: [
          controls.toolRadius / this.cell,
          controls.toolStrength,
          controls.toolActive ? TOOL_MODE[controls.tool] : 0,
          speedCells(2.5, this.cell, unit),
        ],
        emitter: [...at, (emitter?.radius ?? 0) / this.cell],
        emitterVel: [...ev.map((v) => speedCells(v, this.cell, unit)), emitter?.temperature ?? 0],
        counts: [emit, (this.#frame * 16 + s) >>> 0, STYLE[style], fromTool ? 1 : 0],
        whitewater: [style === "water" ? WHITEWATER_RATE : 0, SOLVER_DT * substeps, WHITEWATER_LIFE / unit, WHITEWATER],
        contact: [
          material.adhesion * Math.abs(gravityCells(controls.gravity, this.cell, unit)) * SOLVER_DT,
          material.stressLimit,
          0,
          0,
        ],
      });
      this.device.queue.writeBuffer(
        this.#params,
        s * PARAM_STRIDE,
        new Uint8Array(this.#paramWriter.buffer, this.#paramWriter.byteOffset, this.#paramWriter.byteLength),
      );
    }
    if (steps === 0) {
      this.#paramWriter.setAll({
        grid: [...this.grid, this.capacity],
        domain: [...this.domainMin, this.cell],
        counts: [this.#seedCount, 0, STYLE[style], 0],
        whitewater: [0, 0, 0, WHITEWATER],
      });
      this.device.queue.writeBuffer(
        this.#params,
        0,
        new Uint8Array(this.#paramWriter.buffer, this.#paramWriter.byteOffset, this.#paramWriter.byteLength),
      );
    }
    this.#time += subSeconds * steps;
    this.#frame++;
    const seed = this.#needsSeed;
    this.#needsSeed = false;
    if (seed) {
      this.#paramWriter.set("counts", [this.#seedCount, 0, STYLE[style], 0]);
      this.device.queue.writeBuffer(
        this.#params,
        (MAX_SUBSTEPS - 1) * PARAM_STRIDE,
        new Uint8Array(this.#paramWriter.buffer, this.#paramWriter.byteOffset, this.#paramWriter.byteLength),
      );
    }
    const nodes = this.grid[0] * this.grid[1] * this.grid[2];
    const groups = (n: number) => Math.ceil(n / 64);
    graph.addPass({
      name: "Fluid simulation",
      reads: [],
      writes: [],
      output: true,
      run: (ctx) => {
        const pass = ctx.encoder.beginComputePass({ label: "fluid simulation", ...ctx.timing() });
        const p = this.#pipelines;
        const run = (name: string, count: number) => {
          pass.setPipeline(p[name]!);
          pass.dispatchWorkgroups(groups(count));
        };
        if (seed) {
          pass.setBindGroup(0, group, [(MAX_SUBSTEPS - 1) * PARAM_STRIDE]);
          run("seed", this.capacity);
        }
        plans.forEach((plan, s) => {
          pass.setBindGroup(0, group, [s * PARAM_STRIDE]);
          run("clearGrid", nodes);
          run("p2gMass", this.capacity);
          run("p2gForce", this.capacity);
          run("updateGrid", nodes);
          run("g2p", this.capacity);
          if (plan.emit > 0) run("emit", plan.emit);
        });
        if (style === "water" && steps > 0) {
          pass.setBindGroup(0, group, [(steps - 1) * PARAM_STRIDE]);
          run("shedWhitewater", this.capacity);
          run("moveWhitewater", WHITEWATER);
        }
        pass.setBindGroup(0, group, [0]);
        run("clearColumns", this.grid[0] * this.grid[2]);
        run("splat", this.capacity);
        pass.end();
      },
    });
  }

  /** Reads the live particle count back now and then; it lags a few frames. */
  poll() {
    if (this.#reading) return;
    this.#reading = true;
    readBuffer(this.device, this.counters)
      .then((bytes) => {
        this.alive = new Int32Array(bytes)[3] ?? this.alive;
      })
      .catch(() => {})
      .finally(() => {
        this.#reading = false;
      });
  }

  destroy() {
    for (const b of [
      this.particles,
      this.cells,
      this.counters,
      this.freeList,
      this.splats,
      this.columns,
      this.whitewater,
      this.#params,
    ])
      b.destroy();
  }
}
