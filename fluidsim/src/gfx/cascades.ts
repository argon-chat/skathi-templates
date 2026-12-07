// Cascaded shadow maps for a directional light: the view frustum cut into slices at fixed distances,
// each slice's bounding sphere covered by an orthographic projection along the light, its centre
// snapped to the map's texels so the shadows stay still while the camera moves.

import { invert, multiply, perspective, vec3, type Mat4, type Vec3 } from "./math";

export const CASCADE_COUNT = 4;

export interface Cascades {
  /** World to each cascade's clip space (x, y in -1..1, depth 0..1). */
  viewProj: Mat4[];
  /** Far edge of each cascade, as view distance (m). */
  splits: number[];
  /** World size (m) of one texel of each cascade. */
  texels: number[];
}

export interface CascadeView {
  view: Mat4;
  fovY: number;
  aspect: number;
  near: number;
}

/**
 * Fits `CASCADE_COUNT` cascades of `size` texels to the slices of the view ending at `splits`, for light
 * travelling along `-sun`; casters up to `reach` metres toward the light from a slice still cast into it.
 */
export function fitCascades(camera: CascadeView, sun: Vec3, splits: readonly number[], size: number, reach: number): Cascades {
  const forward = vec3.scale(sun, -1);
  const helper: Vec3 = Math.abs(forward[1]) > 0.99 ? [1, 0, 0] : [0, 1, 0];
  const right = vec3.normalize(vec3.cross(helper, forward));
  const up = vec3.cross(forward, right);
  const out: Cascades = { viewProj: [], splits: [...splits], texels: [] };
  let near = camera.near;
  for (const far of splits) {
    const inv = invert(multiply(perspective(camera.fovY, camera.aspect, near, far), camera.view));
    const corners: Vec3[] = [];
    for (const x of [-1, 1])
      for (const y of [-1, 1])
        for (const z of [0, 1]) {
          const c = [
            inv[0]! * x + inv[4]! * y + inv[8]! * z + inv[12]!,
            inv[1]! * x + inv[5]! * y + inv[9]! * z + inv[13]!,
            inv[2]! * x + inv[6]! * y + inv[10]! * z + inv[14]!,
            inv[3]! * x + inv[7]! * y + inv[11]! * z + inv[15]!,
          ] as const;
          corners.push([c[0] / c[3], c[1] / c[3], c[2] / c[3]]);
        }
    let centre: Vec3 = [0, 0, 0];
    for (const c of corners) centre = vec3.add(centre, vec3.scale(c, 1 / corners.length));
    let radius = 0;
    for (const c of corners) radius = Math.max(radius, vec3.length(vec3.sub(c, centre)));
    radius = Math.ceil(radius * 16) / 16;
    const texel = (2 * radius) / size;
    const cx = Math.round(vec3.dot(centre, right) / texel) * texel;
    const cy = Math.round(vec3.dot(centre, up) / texel) * texel;
    const cz = vec3.dot(centre, forward);
    const depth = 2 * radius + reach;
    const start = cz - radius - reach;
    const m = new Float32Array(16);
    for (let a = 0; a < 3; a++) {
      m[a * 4] = right[a]! / radius;
      m[a * 4 + 1] = up[a]! / radius;
      m[a * 4 + 2] = forward[a]! / depth;
    }
    m[12] = -cx / radius;
    m[13] = -cy / radius;
    m[14] = -start / depth;
    m[15] = 1;
    out.viewProj.push(m);
    out.texels.push(texel);
    near = far;
  }
  return out;
}
