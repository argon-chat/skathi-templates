// Props posed for the ray-traced scene. Reads: the prop meshes and their instances, the world's distance
// volume to stand each one on the ground. Writes: every vertex of every instance in world space, three per
// triangle, as the props pass draws them at time 0. Run once per scene; the wind is left out.

import sk.gpu;
import "world.slang";
import "prop-shape.slang";

struct PoseJob
{
    /// x: first vertex of the kind's mesh, y: its vertex count, z: its first instance, w: first posed vertex.
    uint4 range;
};

struct PropPose
{
    StructuredBuffer<PropVertex> vertices;
    StructuredBuffer<PropInstance> instances;
    RWStructuredBuffer<float4> posed;
    /// One job per prop kind in one buffer, chosen by the dynamic offset.
    [SkDynamic] ConstantBuffer<PoseJob> job;
};

ParameterBlock<WorldBlock> world;
ParameterBlock<PropPose> pose;

/// x: the vertex within the kind's mesh, y: the instance within the kind.
[SkFeature("float32-filterable")]
[SkShader("compute")]
[SkWorkgroup(64)]
void poseProps(uint3 id : SV_DispatchThreadID)
{
    uint4 r = pose.job.range;
    if (id.x >= r.y)
        return;
    float3 n;
    float3 p = placeVertex(world, pose.vertices[r.x + id.x], pose.instances[r.z + id.y], 0.0, n);
    pose.posed[r.w + id.y * r.y + id.x] = float4(p, 1.0);
}
