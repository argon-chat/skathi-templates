import { loadShader } from "skathi:gpu";
import gbufferShader from "./shaders/gbuffer.slang";
import { samplers } from "../gfx/fullscreen";
import type { Vec3 } from "../gfx/math";
import { lookFields, shapeFields, STYLE, type SceneSpec } from "./spec";

export interface Obstacle {
  centre: Vec3;
  radius: number;
}

/**
 * The scene's half of what the passes bind (`ParameterBlock<WorldBlock> world`): its shape, its look,
 * the baked distance volume and the fluid's height field. One bind group serves the scenery passes,
 * the fluid surface and the simulation's view of the world.
 */
export class SceneWorld {
  readonly shape = gbufferShader.structs.SceneShape.writer();
  readonly look = gbufferShader.structs.SceneLook.writer();
  readonly obstacles: Obstacle[] = [];
  readonly group: GPUBindGroup;

  constructor(
    private readonly device: GPUDevice,
    readonly spec: SceneSpec,
    readonly sdf: GPUTexture,
    readonly columns: GPUBuffer,
    cell: number,
    grid: Vec3,
  ) {
    this.writeShape();
    this.look.setAll(lookFields(spec.look, STYLE[spec.id], spec.domainMin, cell, grid)).upload(device);
    const shader = loadShader(device, gbufferShader);
    this.group = shader.bindGroup(
      "world",
      {
        shape: this.shape,
        look: this.look,
        sdf: sdf.createView({ dimension: "3d" }),
        linear: samplers(device).linear,
        columns,
      },
      "world",
    );
  }

  writeShape() {
    this.shape.setAll(shapeFields(this.spec.shape, STYLE[this.spec.id], this.obstacles)).upload(this.device);
  }

  /** Rewrites the look after the panel changed it, and where the wave paddle stands (world x). */
  updateLook(cell: number, grid: Vec3, paddle?: number) {
    this.look
      .setAll(lookFields(this.spec.look, STYLE[this.spec.id], this.spec.domainMin, cell, grid, paddle))
      .upload(this.device);
  }

  destroy() {
    this.sdf.destroy();
  }
}
