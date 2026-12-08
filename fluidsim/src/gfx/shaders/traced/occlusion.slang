// Ray-traced ambient occlusion. Reads: scene depth, G-buffer normals, the scene's acceleration structure.
// Writes what GTAO writes (ao.slang), so the same blur and lighting take it: rgb the bent normal (world
// space, packed to 0..1), a how open the pixel is to ambient light. Short rays leave each pixel over the
// cosine-weighted hemisphere; one that hits within the radius occludes more the closer the hit, and the
// open ones average into the bent normal. Unlike GTAO it sees what the screen does not: the underside
// of an overhang, a rock behind a palm, the back of a boulder.

import sk.gpu;
import sk.gpu.pack;
import "../frame.slang";
import "rays.slang";

struct TracedOcclusion : IFullscreenPass
{
    RaytracingAccelerationStructure scene;
    [SkUnfilterable] Texture2D<float> depth;
    [SkUnfilterable] Texture2D<float4> normals;
    /// x: radius (m) at 12 m from the camera, y: strength (an exponent on the openness), z: rays per pixel.
    float4 settings;

    float4 shade(PassInput input)
    {
        int2 px = int2(input.px);
        float z = depth.Load(int3(px, 0));
        if (z >= 1.0)
            return float4(0.5, 0.5, 0.5, 1.0);
        Frame f = frame.view;
        float3 p = worldFromDepth(f, input.uv, z);
        float3 n = decodeOctahedral(normals.Load(int3(px, 0)).xy);
        float3 g = geometricNormal(depth, f, px, input.uv, p, n);
        float radius = settings.x * clamp(viewDepth(f, z) * 0.06, 0.5, 2.5);
        float3 o = p + g * rayOffset(f, p);

        uint count = max(uint(settings.z), 1u);
        float open = 0.0;
        float3 bent = float3(0.0);
        for (uint i = 0u; i < count; i++)
        {
            float3 dir = cosineDirection(n, random2(px, uint(f.exposure.z), i + 8u));
            // The shading normal leans off the true surface: keep every ray above it.
            float below = dot(dir, g);
            if (below < 0.0)
                dir = normalize(dir - g * below * 2.0);
            RayDesc ray;
            ray.Origin = o;
            ray.Direction = dir;
            ray.TMin = 0.0;
            ray.TMax = radius;
            RayQuery<RAY_FLAG_NONE> query;
            query.TraceRayInline(scene, RAY_FLAG_FORCE_OPAQUE, 0xff, ray);
            query.Proceed();
            float seen = 1.0;
            if (query.CommittedStatus() == COMMITTED_TRIANGLE_HIT)
            {
                float t = query.CommittedRayT() / radius;
                seen = t * t;
            }
            open += seen;
            bent += dir * seen;
        }
        float visibility = open / float(count);
        float3 b = length(bent) > 1e-4 ? normalize(bent) : n;
        return float4(b * 0.5 + 0.5, pow(visibility, settings.y));
    }
};

ParameterBlock<FrameBlock> frame;
