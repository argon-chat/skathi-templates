// The frame, as an ordered list of graph passes (see README.md for the walk-through):
//
//   Fluid simulation → Sky LUTs and environment (when the sky changes) → Depth prepass → G-buffer (scenery
//   meshes) → Props → G-buffer (open sea, obstacles) → Sun shadow cascades → Sun shadows →
//   Ambient occlusion (+ blur) → Deferred lighting → Sky → Colour pyramid → Fluid depth → Fluid thickness →
//   Fluid smoothing → Whitewater foam → Fluid surface → Spray and embers → Whitewater spray → Fog → Pick →
//   Temporal anti-aliasing → Exposure histogram → post stack (or the frame debugger's view) → canvas.

import { GpuTimer, type GpuTimes } from "skathi:gpu";
import { AmbientOcclusionPass } from "./gfx/ao";
import { OrbitCamera } from "./gfx/camera";
import { DebugView } from "./gfx/debug-view";
import { FogPass } from "./gfx/fog";
import { FrameConstants, screenOf } from "./gfx/frame";
import { RenderGraph, type Visual } from "./gfx/graph";
import { RAY_QUERY_FEATURES, RayTracedPasses, rayQuerySupport } from "./gfx/raytracing";
import { HdrOutput } from "./gfx/hdr";
import { FramePacer } from "./gfx/pacer";
import { PostStack } from "./gfx/post/stack";
import { ColorPyramid } from "./gfx/pyramid";
import { SkyLighting, SkyPass } from "./gfx/sky";
import { ScreenSpaceFluid, type SurfaceSettings } from "./gfx/ssfr";
import { TemporalAntiAliasing } from "./gfx/taa";
import { AutoExposure } from "./gfx/auto-exposure";
import { defaultVolume, withOverrides, type Volume } from "./gfx/volume";
import { FluidSurfacePass, PickPass, SprayPass, WhitewaterPass } from "./fluid/passes";
import { Simulation, WHITEWATER, type SimControls } from "./fluid/simulation";
import { gridSize, QUALITY, type Quality } from "./fluid/units";
import { SceneBaker } from "./scene/baker";
import type { BakeProgress } from "./scene/bake-protocol";
import {
  addWireframe,
  LightingPass,
  OpenSeaPass,
  PropsPass,
  SceneryPass,
  ShadowPass,
  WIREFRAME_FEATURE,
} from "./scene/passes";
import { SCENES } from "./scene/scenes";
import { MAX_OBSTACLES, type SceneId, type SceneSpec } from "./scene/spec";
import { SceneWorld } from "./scene/world";

/** Particle capacity per quality: room for the starting fill and what emitters and the pour tool add. */
export const CAPACITY: Record<Quality, number> = { low: 80_000, medium: 140_000, high: 240_000, ultra: 420_000 };
/** Node spacing of the baked meshes and of the collision volume per quality (m). */
export const MESH_CELL: Record<Quality, number> = { low: 0.06, medium: 0.045, high: 0.035, ultra: 0.025 };
const VOLUME_CELL = 0.1;
/** Texels on a side of each surface texture per quality. */
export const TEXTURE_SIZE: Record<Quality, number> = { low: 512, medium: 1024, high: 1024, ultra: 2048 };
const MARGIN = 2;

/** Rays per pixel of each ray-traced effect: the temporal anti-aliasing averages them over frames. */
const RAYS = { sun: 2, occlusion: 4 };

export interface RayTracingSettings {
  /** Ray tracing as a whole; the effects below apply only while it is on. */
  enabled: boolean;
  /** Ray-traced sun shadows in place of the shadow cascades. */
  shadows: boolean;
  /** Ray-traced ambient occlusion in place of GTAO. */
  occlusion: boolean;
  /** The scenery in the liquid's reflections, traced instead of found in screen space. */
  reflections: boolean;
}

export interface ViewSettings {
  /** Canvas pixels per device pixel. */
  renderScale: number;
  rayTracing: RayTracingSettings;
  surface: Omit<SurfaceSettings, "fovY">;
  refraction: number;
  reflections: number;
  /** A graph texture to show instead of the final image, "" for the final image. */
  debugTarget: string;
  debugMip: number;
  hdr: boolean;
}

export interface DebugTarget {
  name: string;
  visual: Visual;
  mips: number;
}

export interface PassTime {
  name: string;
  /** Null for a pass the timer does not see, or before any frame has come back. */
  ms: number | null;
}

export interface FrameStats {
  cpuMs: number;
  gpu: GpuTimes | null;
  particles: number;
  capacity: number;
}

interface LoadedScene {
  spec: SceneSpec;
  world: SceneWorld;
  sim: Simulation;
  quality: Quality;
}

export class Renderer {
  readonly camera = new OrbitCamera();
  readonly hdr = new HdrOutput();
  readonly timer: GpuTimer;
  volume: Volume = defaultVolume();
  scene: LoadedScene | null = null;
  debugTargets: DebugTarget[] = [];
  stats: FrameStats = { cpuMs: 0, gpu: null, particles: 0, capacity: 0 };
  /** Whether this device traces rays, and if not, why not. */
  readonly rayTracing: { available: boolean; reason: string };
  /** How the last scene load went: its time, what came from the bake cache, and the cache's size. */
  lastLoad: {
    scene: SceneId;
    ms: number;
    cached: Record<string, boolean>;
    timings: Record<string, number>;
    triangles: { near: number; far: number };
    particles: number;
    cacheBytes: number;
    cacheDir: string;
  } | null = null;
  /** Pointer in canvas pixels, and whether it is over the view. */
  readonly pointer = { x: 0, y: 0, lastX: 0, lastY: 0, over: false };
  /** Canvas pixels per CSS pixel. */
  pixelScale = 1;

  readonly #graph: RenderGraph;
  readonly #frame: FrameConstants;
  readonly #ambient: SkyLighting;
  readonly #scenery: SceneryPass;
  readonly #openSea: OpenSeaPass;
  readonly #props: PropsPass;
  readonly #shadows: ShadowPass;
  readonly #occlusion: AmbientOcclusionPass;
  readonly #lighting: LightingPass;
  readonly #sky: SkyPass;
  readonly #pyramid: ColorPyramid;
  readonly #ssfr: ScreenSpaceFluid;
  readonly #surface: FluidSurfacePass;
  readonly #spray: SprayPass;
  readonly #whitewater: WhitewaterPass;
  readonly #fog: FogPass;
  readonly #pick: PickPass;
  readonly #post: PostStack;
  readonly #taa: TemporalAntiAliasing;
  readonly #exposure: AutoExposure;
  readonly #debug: DebugView;
  readonly #traced: RayTracedPasses | null;
  readonly #baker = new SceneBaker();
  #frameIndex = 0;
  readonly #pacer = new FramePacer(2);
  #started = performance.now();
  #loading = 0;

  private constructor(
    readonly device: GPUDevice,
    private readonly canvas: HTMLCanvasElement,
    private readonly context: GPUCanvasContext,
    readonly format: GPUTextureFormat,
    unavailable: string,
  ) {
    this.timer = new GpuTimer(device, { passes: 96 });
    this.rayTracing = { available: unavailable === "", reason: unavailable };
    this.#graph = new RenderGraph(device);
    this.#frame = new FrameConstants(device);
    this.#ambient = new SkyLighting(device, this.#frame);
    this.#scenery = new SceneryPass(device, this.#frame);
    this.#openSea = new OpenSeaPass(device, this.#frame);
    this.#props = new PropsPass(device, this.#frame);
    this.#shadows = new ShadowPass(device, this.#frame);
    this.#occlusion = new AmbientOcclusionPass(device, this.#frame);
    this.#lighting = new LightingPass(device, this.#frame);
    this.#sky = new SkyPass(device, this.#frame);
    this.#pyramid = new ColorPyramid(device);
    this.#ssfr = new ScreenSpaceFluid(device, this.#frame);
    this.#surface = new FluidSurfacePass(device, this.#frame);
    this.#spray = new SprayPass(device, this.#frame);
    this.#whitewater = new WhitewaterPass(device, this.#frame);
    this.#fog = new FogPass(device, this.#frame);
    this.#pick = new PickPass(device, this.#frame);
    this.#taa = new TemporalAntiAliasing(device, this.#frame);
    this.#exposure = new AutoExposure(device);
    this.#post = new PostStack(device, this.#frame);
    this.#debug = new DebugView(device);
    this.#traced = unavailable === "" ? new RayTracedPasses(device, this.#frame) : null;
  }

  static async create(canvas: HTMLCanvasElement): Promise<Renderer> {
    const adapter = await navigator.gpu.requestAdapter({ powerPreference: "high-performance" });
    if (!adapter) throw new Error("No GPU adapter");
    if (!adapter.features.has("float32-filterable")) {
      throw new Error("This GPU cannot filter 32-bit float textures (float32-filterable), which the scene's height field needs.");
    }
    const rays = rayQuerySupport(adapter);
    const device = await adapter.requestDevice({
      requiredFeatures: [
        "float32-filterable",
        ...(adapter.features.has("timestamp-query") ? ["timestamp-query" as const] : []),
        ...(rays.ok ? RAY_QUERY_FEATURES : []),
        ...(adapter.features.has(WIREFRAME_FEATURE) ? [WIREFRAME_FEATURE] : []),
      ],
      requiredLimits: {
        maxStorageBufferBindingSize: adapter.limits.maxStorageBufferBindingSize,
        maxColorAttachmentBytesPerSample: adapter.limits.maxColorAttachmentBytesPerSample,
      },
    });
    const context = canvas.getContext("webgpu");
    if (!context) throw new Error("No WebGPU context");
    const format = navigator.gpu.getPreferredCanvasFormat();
    context.configure({ device, format, alphaMode: "opaque" });
    return new Renderer(device, canvas, context, format, rays.ok ? "" : rays.reason);
  }

  /** Sizes the canvas to `width` x `height` CSS pixels at `scale` canvas pixels each. */
  resize(width: number, height: number, scale: number) {
    const w = Math.max(16, Math.round(width * scale));
    const h = Math.max(16, Math.round(height * scale));
    this.pixelScale = w / Math.max(1, width);
    if (w === this.canvas.width && h === this.canvas.height) return;
    this.canvas.width = w;
    this.canvas.height = h;
    this.context.configure({ device: this.device, format: this.format, alphaMode: "opaque" });
  }

  /** Loads a scene: the worker bakes its distance volume and starting particles while the old one keeps running. */
  async load(
    id: SceneId,
    quality: Quality,
    options: { keepCamera?: boolean; rebake?: boolean; progress?: (p: BakeProgress) => void } = {},
  ): Promise<SceneSpec> {
    const ticket = ++this.#loading;
    const started = performance.now();
    const spec = structuredClone(SCENES[id]);
    const cell = QUALITY[quality];
    const grid = gridSize(spec.domainSize, cell);
    const capacity = CAPACITY[quality];
    const result = await this.#baker.bake(
      {
        scene: id,
        force: options.rebake === true,
        terrain: spec.terrain,
        meshCell: MESH_CELL[quality],
        volumeCell: VOLUME_CELL,
        textureSize: TEXTURE_SIZE[quality],
        fill: {
          boxes: spec.fill,
          domainMin: spec.domainMin,
          cell,
          grid,
          margin: MARGIN,
          density: spec.material.restDensity,
          capacity,
          temperature: spec.fillTemperature,
        },
      },
      options.progress,
    );
    if (ticket !== this.#loading) return spec;
    const sim = new Simulation(this.device, cell, spec.domainMin, grid, capacity, this.#pick.buffer);
    const world = new SceneWorld(this.device, spec, result, sim.columns, cell, grid);
    sim.attach(world);
    sim.reset(result.seeds, result.count);
    if (this.#traced) {
      const props = this.#props.traced(world);
      const meshes = [world.near.traced, world.far.traced, ...(props ? [props.mesh] : [])].filter((m) => m.vertexCount > 0);
      this.#traced.structures.setMeshes(meshes, props?.prepare ?? null);
    }
    const old = this.scene;
    this.scene = { spec, world, sim, quality };
    this.volume = withOverrides(defaultVolume(), spec.volume);
    if (!options.keepCamera) this.camera.glideTo(spec.camera);
    this.#ambient.invalidate();
    this.#taa.reset();
    this.#exposure.reset();
    old?.sim.destroy();
    old?.world.destroy();
    this.lastLoad = {
      scene: id,
      ms: performance.now() - started,
      cached: result.cached,
      timings: result.timings,
      triangles: { near: world.near.triangles, far: world.far.triangles },
      particles: result.count,
      cacheBytes: result.cacheBytes,
      cacheDir: result.cacheDir,
    };
    return spec;
  }

  /** Empties the bake cache; answers the bytes freed. */
  clearCache(): Promise<number> {
    return this.#baker.clearCache();
  }

  /** Starts the current scene over from its baked particles. */

  /** Drops an obstacle where the pointer is; resolves false when the pointer is over nothing. */
  async placeObstacle(radius: number): Promise<boolean> {
    const s = this.scene;
    if (!s || s.world.obstacles.length >= MAX_OBSTACLES) return false;
    const hit = await this.#pick.hit(this.device);
    if (!hit || this.scene !== s) return false;
    s.world.obstacles.push({ centre: [hit[0], hit[1] + radius * 0.6, hit[2]], radius });
    s.world.writeShape();
    return true;
  }

  clearObstacles() {
    const s = this.scene;
    if (!s) return;
    s.world.obstacles.length = 0;
    s.world.writeShape();
  }

  /** Whether the GPU is still on the frames before the last: the animation frame is then skipped (see FramePacer). */
  get busy(): boolean {
    return !this.#pacer.ready;
  }

  /** What the template itself keeps on the GPU, for the memory check: flat once the frame's shape settles. */
  resources() {
    return { poolLive: this.#graph.pool.live, poolMade: this.#graph.pool.made, inFlight: this.#pacer.inFlight };
  }

  /** Records and submits one frame. */
  render(controls: SimControls, view: ViewSettings, dt: number) {
    const s = this.scene;
    const cpuStart = performance.now();
    const texture = this.context.getCurrentTexture();
    const width = texture.width;
    const height = texture.height;
    this.camera.update(dt);
    const jitter = this.#taa.jitter(this.#frameIndex, width, height);
    const camera = this.camera.matrices(width / height, jitter);
    const volume = this.volume;
    const skyChanged = this.#frame.update({
      camera,
      width,
      height,
      time: (performance.now() - this.#started) / 1000,
      fovY: this.camera.fovY,
      frameIndex: this.#frameIndex,
      volume,
      ev100: this.#exposure.ev100(volume, dt),
      jitter,
      history: this.#taa.hasHistory,
    });
    if (skyChanged) this.#ambient.invalidate();

    const g = this.#graph;
    g.begin(width, height);
    g.importTexture("Canvas", texture);
    if (!s) {
      this.#clear(texture);
      return;
    }
    const { sim, world, spec } = s;
    world.updateLook(sim.cell, sim.grid, sim.paddleX);

    sim.add(g, spec.material, spec.id, controls, {
      emitter: spec.emitter,
      waves: spec.waves,
      outflow: spec.outflow,
    });
    this.#ambient.add(g);
    const rt = view.rayTracing;
    const traced = this.#traced && rt.enabled && !this.#traced.structures.empty ? this.#traced : null;
    traced?.addBuild(g);

    const names = {
      albedo: "GBuffer albedo",
      normals: "GBuffer normals",
      emission: "GBuffer emission",
      occlusion: "GBuffer occlusion",
      motion: "Motion vectors",
      depth: "Scene depth",
    };
    this.#scenery.add(g, world, names);
    this.#props.add(g, world, names);
    this.#openSea.add(g, world, names);
    if (this.device.features.has(WIREFRAME_FEATURE)) {
      addWireframe(g, world, { scenery: this.#scenery, props: this.#props }, { depth: names.depth, target: "Wireframe" });
    }
    const sunRays = traced && rt.shadows ? traced : null;
    if (sunRays) {
      sunRays.addSunVisibility(
        g,
        { depth: names.depth, normals: names.normals, target: "Ray-traced sun visibility" },
        { rays: RAYS.sun, facet: MESH_CELL[s.quality] },
      );
    } else {
      this.#props.addShadowMap(g, world, this.#scenery, "Sun shadow cascades");
    }
    this.#shadows.add(g, world, {
      depth: names.depth,
      normals: names.normals,
      map: sunRays ? null : "Sun shadow cascades",
      traced: sunRays ? "Ray-traced sun visibility" : null,
      target: "Sun shadows",
    });
    const ao = volume.ambientOcclusion;
    if (ao.enabled) {
      this.#occlusion.add(
        g,
        { depth: names.depth, normals: names.normals, target: "Ambient occlusion" },
        ao,
        traced && rt.occlusion ? { passes: traced, rays: RAYS.occlusion } : null,
      );
    }
    this.#lighting.add(g, world, {
      ...names,
      shadow: "Sun shadows",
      gtao: ao.enabled ? "Ambient occlusion" : null,
      previous: this.#taa.previous(g),
      target: "Lighting",
    });
    this.#sky.add(g, { depth: names.depth, target: "Lighting" });

    g.createTexture("Colour pyramid", {
      format: "rgba16float",
      mips: "full",
      usage: GPUTextureUsage.COPY_DST,
      visual: "hdr",
    });
    this.#pyramid.add(g, { source: "Lighting", target: "Colour pyramid" });

    const splats = { buffer: sim.splats, count: sim.capacity };
    const fluidIo = { sceneDepth: names.depth, depth: "Fluid depth", thickness: "Fluid thickness", flow: "Fluid flow" };
    this.#ssfr.add(g, fluidIo, splats, {
      ...view.surface,
      fovY: this.camera.fovY,
    });
    const reflectionRays = traced && rt.reflections ? traced : null;
    reflectionRays?.addReflections(g, { fluidDepth: "Fluid depth", target: "Ray-traced reflection hits" });
    const whitewater = spec.id === "water" ? { buffer: sim.whitewater, count: WHITEWATER } : null;
    if (whitewater) {
      this.#whitewater.addFoam(g, world, whitewater, {
        sceneDepth: names.depth,
        fluidDepth: "Fluid depth",
        thickness: "Fluid thickness",
      });
    }
    this.#surface.add(
      g,
      world,
      {
        depth: "Fluid depth",
        thickness: "Fluid thickness",
        flow: "Fluid flow",
        pyramid: "Colour pyramid",
        sceneDepth: names.depth,
        tracedHits: reflectionRays ? "Ray-traced reflection hits" : null,
        target: "Lighting",
        medium: this.#pick.buffer,
      },
      { refraction: view.refraction, reflections: view.reflections },
    );
    this.#spray.add(g, world, this.#ssfr, splats, { sceneDepth: names.depth, target: "Lighting" });
    if (whitewater) {
      this.#whitewater.addSpray(g, world, whitewater, {
        sceneDepth: names.depth,
        fluidDepth: "Fluid depth",
        target: "Lighting",
      });
    }
    this.#fog.add(g, { depth: names.depth, overlay: "Fluid depth", target: "Lighting" });
    this.#pick.add(g, world, { sceneDepth: names.depth, fluidDepth: "Fluid depth" }, this.pointer);
    const resolved = this.#taa.add(g, { color: "Lighting", depth: names.depth, fluidDepth: "Fluid depth" });
    this.#exposure.add(g, resolved, volume, this.#frame.preExposure);

    const debugging = view.debugTarget !== "" && this.debugTargets.some((t) => t.name === view.debugTarget);
    const hdr = { on: this.hdr.active && view.hdr, peak: this.hdr.peak };
    const output = debugging ? g.createTexture("Post output", { format: this.format, visual: "color" }) : "Canvas";
    this.#post.add(
      g,
      {
        color: resolved,
        depth: names.depth,
        output,
        present: !debugging,
        medium: this.#pick.buffer,
        sun: screenOf(camera, this.#frame.sunDir),
        hazeBase: spec.hazeBase,
        hdr,
        frameIndex: this.#frameIndex,
      },
      volume,
    );
    if (debugging) {
      this.#debug.add(
        g,
        { source: view.debugTarget, mip: view.debugMip, target: "Canvas" },
        { exposure: 1, near: camera.near, far: 60 },
      );
    }

    g.compile();
    if (!debugging) {
      this.debugTargets = g.debuggable().map((t) => ({ name: t.name, visual: t.desc.visual ?? "color", mips: t.mips }));
    }
    const encoder = this.device.createCommandEncoder({ label: "frame" });
    g.execute(encoder, this.timer);
    this.timer.resolve(encoder);
    this.device.queue.submit([encoder.finish()]);
    this.#pacer.submitted(this.device.queue);
    if (volume.exposure.mode === "automatic") this.#exposure.poll();
    void this.timer.collect();
    if (this.#frameIndex % 15 === 0) sim.poll();
    this.pointer.lastX = this.pointer.x;
    this.pointer.lastY = this.pointer.y;
    this.#frameIndex++;
    this.stats = {
      cpuMs: performance.now() - cpuStart,
      gpu: this.timer.last,
      particles: sim.alive,
      capacity: sim.capacity,
    };
  }

  /** The order the last frame ran its passes in, with the culled ones marked. */
  get passes() {
    return this.#graph.passes;
  }

  /** The passes the last frame ran, in order, each with its GPU time from the newest frame that came back. */
  get passTimes(): PassTime[] {
    const ms = new Map((this.timer.last?.passes ?? []).map((p) => [p.label, p.ms]));
    return this.#graph.passes.filter((p) => !p.culled).map((p) => ({ name: p.name, ms: ms.get(p.name) ?? null }));
  }

  #clear(texture: GPUTexture) {
    const encoder = this.device.createCommandEncoder({ label: "loading" });
    encoder
      .beginRenderPass({
        colorAttachments: [
          { view: texture.createView(), loadOp: "clear", storeOp: "store", clearValue: [0.02, 0.025, 0.03, 1] },
        ],
      })
      .end();
    this.device.queue.submit([encoder.finish()]);
  }

  destroy() {
    this.#baker.terminate();
    this.scene?.sim.destroy();
    this.scene?.world.destroy();
    this.#props.destroy();
    this.#taa.destroy();
    this.#exposure.destroy();
    this.#ambient.destroy();
    this.#graph.destroy();
    this.timer.destroy();
    this.#traced?.destroy();
    this.#frame.destroy();
  }
}
