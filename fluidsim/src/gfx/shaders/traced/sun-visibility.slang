// Ray-traced sun visibility. Reads: scene depth, G-buffer normals, the scene's acceleration structure.
// Writes: how much of the sun's disc each opaque pixel sees (0..1). A few rays per pixel go to points
// spread over the disc, so the penumbra widens with the distance to the caster as a real sun's does; the
// points turn every frame and temporal anti-aliasing averages them. Ray queries find any hit along each
// ray and stop there: a shadow ray needs no closest hit.

import sk.gpu;
import sk.gpu.pack;
import "../frame.slang";
import "rays.slang";

struct TracedSunVisibility : IFullscreenPass
{
    RaytracingAccelerationStructure scene;
    [SkUnfilterable] Texture2D<float> depth;
    [SkUnfilterable] Texture2D<float4> normals;
    /// x: rays per pixel, y: farthest a caster can be (m), z: the size of the meshes' facets (m), w: 0.
    float4 settings;

    float4 shade(PassInput input)
    {
        int2 px = int2(input.px);
        float z = depth.Load(int3(px, 0));
        if (z >= 1.0)
            return float4(1.0);
        Frame f = frame.view;
        float3 sun = f.sunDir.xyz;
        if (sun.y < -0.05)
            return float4(0.0);
        float3 p = worldFromDepth(f, input.uv, z);
        float3 n = decodeOctahedral(normals.Load(int3(px, 0)).xy);
        float3 g = geometricNormal(depth, f, px, input.uv, p, n);
        // Thin leaves lit from behind are lit through: the ray starts on the side the sun is on. Where the
        // sun grazes the surface, the facets of the mesh shadow their neighbours in a sawtooth the smooth
        // shading does not show; starting farther out, about a facet, steps over them.
        float facing = dot(g, sun);
        float grazing = 1.0 - saturate(abs(facing) * 2.0);
        float3 o = p + (facing < 0.0 ? -g : g) * (rayOffset(f, p) + settings.z * grazing);

        uint count = max(uint(settings.x), 1u);
        float lit = 0.0;
        for (uint i = 0u; i < count; i++)
        {
            RayDesc ray;
            ray.Origin = o;
            ray.Direction = coneDirection(sun, f.sunLight.w, random2(px, uint(f.exposure.z), i));
            ray.TMin = 0.0;
            ray.TMax = settings.y;
            RayQuery<RAY_FLAG_NONE> query;
            query.TraceRayInline(scene, RAY_FLAG_ACCEPT_FIRST_HIT_AND_END_SEARCH | RAY_FLAG_FORCE_OPAQUE, 0xff, ray);
            query.Proceed();
            if (query.CommittedStatus() != COMMITTED_TRIANGLE_HIT)
                lit += 1.0;
        }
        return float4(lit / float(count));
    }
};

ParameterBlock<FrameBlock> frame;
