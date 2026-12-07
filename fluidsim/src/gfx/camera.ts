import { clamp, invert, lookAt, multiply, perspective, vec3, type Mat4, type Vec3 } from "./math";

export interface CameraMatrices {
  view: Mat4;
  proj: Mat4;
  viewProj: Mat4;
  /** `viewProj` without the jitter: where points really are on screen, for reprojection. */
  steadyViewProj: Mat4;
  invViewProj: Mat4;
  invProj: Mat4;
  eye: Vec3;
  near: number;
  far: number;
}

export interface OrbitPose {
  target: Vec3;
  yaw: number;
  pitch: number;
  distance: number;
}

/** A camera that orbits a target: drag to turn, pan to move the target, zoom to change the distance. */
export class OrbitCamera {
  target: Vec3 = [0, 0, 0];
  yaw = 0;
  pitch = 0.3;
  distance = 6;
  fovY = (50 * Math.PI) / 180;
  near = 0.05;
  far = 400;
  minDistance = 0.6;
  maxDistance = 40;
  minPitch = -1.2;
  maxPitch = 1.45;
  #goal: OrbitPose | null = null;

  get eye(): Vec3 {
    const c = Math.cos(this.pitch);
    return vec3.add(this.target, [
      Math.sin(this.yaw) * c * this.distance,
      Math.sin(this.pitch) * this.distance,
      Math.cos(this.yaw) * c * this.distance,
    ]);
  }

  /** The unit vectors of the view: right and up in world space. */
  basis(): { right: Vec3; up: Vec3; forward: Vec3 } {
    const forward = vec3.normalize(vec3.sub(this.target, this.eye));
    const right = vec3.normalize(vec3.cross(forward, [0, 1, 0]));
    return { right, up: vec3.cross(right, forward), forward };
  }

  orbit(dx: number, dy: number) {
    this.#goal = null;
    this.yaw -= dx * 0.005;
    this.pitch = clamp(this.pitch + dy * 0.005, this.minPitch, this.maxPitch);
  }

  /** Moves the target in the view plane; `dx`, `dy` in pixels of a viewport `height` pixels tall. */
  pan(dx: number, dy: number, height: number) {
    this.#goal = null;
    const scale = (2 * this.distance * Math.tan(this.fovY / 2)) / Math.max(1, height);
    const { right, up } = this.basis();
    this.target = vec3.add(this.target, vec3.add(vec3.scale(right, -dx * scale), vec3.scale(up, dy * scale)));
  }

  zoom(steps: number) {
    this.#goal = null;
    this.distance = clamp(this.distance * Math.pow(1.0015, steps), this.minDistance, this.maxDistance);
  }

  pose(): OrbitPose {
    return { target: [...this.target], yaw: this.yaw, pitch: this.pitch, distance: this.distance };
  }

  /** Glides to `pose` over the next frames; any input cancels the glide. */
  glideTo(pose: OrbitPose) {
    this.#goal = { ...pose, target: [...pose.target] };
  }

  set(pose: OrbitPose) {
    this.#goal = null;
    this.target = [...pose.target];
    this.yaw = pose.yaw;
    this.pitch = pose.pitch;
    this.distance = pose.distance;
  }

  /** Advances a glide; returns whether the camera moved. */
  update(dt: number): boolean {
    const g = this.#goal;
    if (!g) return false;
    const k = 1 - Math.exp(-dt * 5);
    let dyaw = g.yaw - this.yaw;
    dyaw = Math.atan2(Math.sin(dyaw), Math.cos(dyaw));
    this.yaw += dyaw * k;
    this.pitch += (g.pitch - this.pitch) * k;
    this.distance += (g.distance - this.distance) * k;
    this.target = vec3.lerp(this.target, g.target, k);
    if (Math.abs(dyaw) < 1e-4 && Math.abs(g.distance - this.distance) < 1e-4) this.#goal = null;
    return true;
  }

  /** `jitter` shifts the projection by a fraction of a pixel, in clip units, for temporal anti-aliasing. */
  matrices(aspect: number, jitter: [number, number] = [0, 0]): CameraMatrices {
    const eye = this.eye;
    const view = lookAt(eye, this.target, [0, 1, 0]);
    const steady = perspective(this.fovY, aspect, this.near, this.far);
    const proj = steady.slice();
    proj[8] = jitter[0];
    proj[9] = jitter[1];
    const viewProj = multiply(proj, view);
    return {
      view,
      proj,
      viewProj,
      steadyViewProj: multiply(steady, view),
      invViewProj: invert(viewProj),
      invProj: invert(proj),
      eye,
      near: this.near,
      far: this.far,
    };
  }
}
