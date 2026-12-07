import { loadShader } from "skathi:gpu";
import skyPass from "./shaders/sky-pass.slang";
import type { CameraMatrices } from "./camera";
import { direction, lookAt, multiply, orthographic, transformPoint, vec3, type Mat4, type Vec3 } from "./math";
import { exposureScale, type Volume } from "./volume";

/** What the sun's shadow map covers: a box this far around this point, and this deep along the sun. */
export const SHADOW_MAP = { centre: [0.5, 1.5, 0] as Vec3, half: 11, depth: 60 };

/** World to the sun's shadow map for a sun in direction `sun`. */
export function sunViewProj(sun: Vec3): Mat4 {
  const { centre, half, depth } = SHADOW_MAP;
  const up: Vec3 = Math.abs(sun[1]) > 0.99 ? [0, 0, 1] : [0, 1, 0];
  const view = lookAt(vec3.add(centre, vec3.scale(sun, depth / 2)), centre, up);
  return multiply(orthographic(half, half, 0, depth), view);
}

export interface FrameInputs {
  camera: CameraMatrices;
  width: number;
  height: number;
  /** Seconds since the start. */
  time: number;
  frameIndex: number;
  volume: Volume;
  /** Sub-pixel offset of the projection, clip units. */
  jitter: [number, number];
  /** Whether last frame's image is still valid to blend with. */
  history: boolean;
}

/** Linear-light RGB of a black body, scaled to a luminance of 1 (Tanner Helland's fit of the sRGB colour). */
export function kelvinToLinear(kelvin: number): Vec3 {
  const t = Math.min(40000, Math.max(1000, kelvin)) / 100;
  const r = t <= 66 ? 255 : 329.698727446 * Math.pow(t - 60, -0.1332047592);
  const g = t <= 66 ? 99.4708025861 * Math.log(t) - 161.1195681661 : 288.1221695283 * Math.pow(t - 60, -0.0755148492);
  const b = t >= 66 ? 255 : t <= 19 ? 0 : 138.5177312231 * Math.log(t - 10) - 305.0447927307;
  const lin = [r, g, b].map((c) => Math.pow(Math.min(255, Math.max(0, c)) / 255, 2.2)) as Vec3;
  const y = 0.2126 * lin[0] + 0.7152 * lin[1] + 0.0722 * lin[2];
  return vec3.scale(lin, 1 / Math.max(y, 1e-6));
}

/** Where a direction (towards the sun, say) lands on screen, in uv, and whether it is in front of the camera. */
export function screenOf(camera: CameraMatrices, dir: Vec3): { uv: [number, number]; visible: boolean } {
  const far = vec3.add(camera.eye, vec3.scale(dir, 1000));
  const toward = vec3.dot(vec3.normalize(vec3.sub(far, camera.eye)), vec3.normalize(viewForward(camera)));
  const ndc = transformPoint(camera.viewProj, far);
  return { uv: [ndc[0] * 0.5 + 0.5, 0.5 - ndc[1] * 0.5], visible: toward > 0 };
}

function viewForward(camera: CameraMatrices): Vec3 {
  const v = camera.view;
  return [-v[2]!, -v[6]!, -v[10]!];
}

/**
 * The frame constants every pass binds as `ParameterBlock<FrameBlock> frame`: one uniform buffer, written
 * once a frame, and the ambient probe's buffer. One bind group serves every pipeline, since each shader
 * declares the block the same way.
 */
export class FrameConstants {
  readonly writer = skyPass.structs.Frame.writer();
  readonly ambient: GPUBuffer;
  readonly group: GPUBindGroup;
  sunDir: Vec3 = [0, 1, 0];
  preExposure = 1;
  #skyKey = "";
  #prev: Mat4 | null = null;
  #prevTime: number | null = null;
  /** This frame's view-projection, for culling on the CPU. */
  viewProj: Mat4 | null = null;

  constructor(private readonly device: GPUDevice) {
    this.ambient = device.createBuffer({
      label: "ambient probe",
      size: 9 * 16,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    });
    const shader = loadShader(device, skyPass);
    this.group = shader.bindGroup("frame", { view: this.writer, ambient: this.ambient }, "frame");
  }

  /** Writes this frame's constants; returns whether the sky changed since the last call. */
  update(input: FrameInputs): boolean {
    const { camera, volume } = input;
    const sky = volume.sky;
    this.sunDir = direction(sky.sunAzimuth, sky.sunElevation);
    this.preExposure = exposureScale(volume);
    const sun = vec3.scale(kelvinToLinear(sky.sunKelvin), sky.sunIlluminance);
    const fog = volume.fog;
    this.writer
      .setAll({
        viewProj: camera.viewProj,
        invViewProj: camera.invViewProj,
        view: camera.view,
        proj: camera.proj,
        invProj: camera.invProj,
        prevViewProj: this.#prev ?? camera.steadyViewProj,
        steadyViewProj: camera.steadyViewProj,
        sunViewProj: sunViewProj(this.sunDir),
        jitter: [...input.jitter, input.history ? 1 : 0, this.#prevTime ?? input.time],
        eye: [...camera.eye, input.time],
        viewport: [input.width, input.height, 1 / input.width, 1 / input.height],
        exposure: [this.preExposure, volume.exposure.ev100, input.frameIndex, camera.near],
        sunDir: [...this.sunDir, camera.far],
        sunLight: [...sun, ((sky.sunDisk / 2) * Math.PI) / 180],
        sky: [sky.turbidity, sky.skyIntensity, 0.06, sky.clouds],
        ground: [...sky.groundAlbedo, 0],
        fog: [fog.density, fog.heightFalloff, fog.baseHeight, fog.anisotropy],
        fogAlbedo: [...fog.albedo, fog.enabled ? 1 : 0],
      })
      .upload(this.device);
    this.#prev = camera.steadyViewProj;
    this.#prevTime = input.time;
    this.viewProj = camera.viewProj;
    const key = JSON.stringify([sky, this.sunDir]);
    const changed = key !== this.#skyKey;
    this.#skyKey = key;
    return changed;
  }

  destroy() {
    this.ambient.destroy();
  }
}
