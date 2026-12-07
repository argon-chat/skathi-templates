// The SDF bake, run in the scene worker on its own device: the world's distance at the centre of every
// voxel of the volume, read back and sent to the page as bytes. One dispatch fills a slab of z slices,
// so the bake goes to the GPU in pieces rather than as one long job.

import sk.gpu;
import sk.gpu.grid;
import "terrain.slang";

[SkWorkgroup(4, 4, 4)]
struct BakeSdf : IComputeKernel
{
    ConstantBuffer<SceneShape> shape;
    RWStructuredBuffer<float> distances;
    /// xyz: voxels on each axis; w: the first z slice of this slab.
    uint4 size;

    void run(uint3 slab)
    {
        uint3 id = uint3(slab.xy, slab.z + size.w);
        if (!inGrid(id, size.xyz))
            return;
        float3 uvw = cellUv(id, size.xyz);
        SceneShape s = shape;
        float3 p = lerp(s.boundsMin.xyz, s.boundsMax.xyz, uvw);
        distances[gridIndex(id, size.xyz)] = terrainDistance(s, p, 4.0);
    }
};
