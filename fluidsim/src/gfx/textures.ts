/** A 3D r16float texture filled from half-float texels, x fastest: a baked distance field or noise volume. */
export function uploadVolume(
  device: GPUDevice,
  size: [number, number, number],
  halves: ArrayBuffer,
  label: string,
): GPUTexture {
  const [width, height, depth] = size;
  const texture = device.createTexture({
    label,
    size: { width, height, depthOrArrayLayers: depth },
    dimension: "3d",
    format: "r16float",
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
  });
  device.queue.writeTexture(
    { texture },
    halves,
    { bytesPerRow: width * 2, rowsPerImage: height },
    { width, height, depthOrArrayLayers: depth },
  );
  return texture;
}
