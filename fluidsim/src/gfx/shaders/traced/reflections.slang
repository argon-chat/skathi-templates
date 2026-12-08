// Ray-traced reflection hits for a screen-space liquid surface. Reads: the smoothed fluid depth (view
// distance along the camera's axis, 0 where there is no fluid), the scene's acceleration structure.
// Writes, per fluid pixel: x how far the reflected ray went before it hit the scenery (-1 where it
// missed), yz the normal of what it hit (octahedral), w how much sun reaches that point.
//
// The pass traces; shading is the surface pass's: it looks the hit up in the lit frame where the hit is
// on screen and not hidden, and lights the hit's normal itself where it is not, which screen-space
// reflections cannot do at all. The hit's normal comes from two more rays beside the first, a few
// millimetres apart: the three hits span the surface they landed on.

import sk.gpu;
import sk.gpu.pack;
import "../frame.slang";
import "rays.slang";

static const float MISSED = -1.0;

struct TracedReflections : IFullscreenPass
{
    RaytracingAccelerationStructure scene;
    [SkUnfilterable] Texture2D<float> fluidDepth;
    /// x: farthest a reflection reaches (m), yzw: 0.
    float4 settings;

    float3 positionAt(Frame f, float2 px, float z, float3 forward)
    {
        float3 dir = rayDirection(f, px * f.viewport.zw);
        return f.eye.xyz + dir * (z / max(dot(dir, forward), 0.05));
    }

    float trace(float3 o, float3 dir, float reach, uint flags)
    {
        RayDesc ray;
        ray.Origin = o;
        ray.Direction = dir;
        ray.TMin = 0.0;
        ray.TMax = reach;
        RayQuery<RAY_FLAG_NONE> query;
        query.TraceRayInline(scene, flags | RAY_FLAG_FORCE_OPAQUE, 0xff, ray);
        query.Proceed();
        return query.CommittedStatus() == COMMITTED_TRIANGLE_HIT ? query.CommittedRayT() : MISSED;
    }

    float4 shade(PassInput input)
    {
        int2 ip = int2(input.px);
        float z = fluidDepth.Load(int3(ip, 0));
        if (z <= 0.0)
            return float4(MISSED, 0.0, 0.0, 0.0);
        Frame f = frame.view;
        float3 forward = rayDirection(f, float2(0.5, 0.5));
        float2 px = input.px;
        float3 p = positionAt(f, px, z, forward);
        float zl = fluidDepth.Load(int3(ip - int2(1, 0), 0));
        float zr = fluidDepth.Load(int3(ip + int2(1, 0), 0));
        float zu = fluidDepth.Load(int3(ip - int2(0, 1), 0));
        float zd = fluidDepth.Load(int3(ip + int2(0, 1), 0));
        float3 dx = (zr > 0.0 && (abs(zr - z) < abs(z - zl) || zl <= 0.0)) ? positionAt(f, px + float2(1, 0), zr, forward) - p
                                                                        : p - positionAt(f, px - float2(1, 0), max(zl, 1e-3), forward);
        float3 dy = (zd > 0.0 && (abs(zd - z) < abs(z - zu) || zu <= 0.0)) ? positionAt(f, px + float2(0, 1), zd, forward) - p
                                                                        : p - positionAt(f, px - float2(0, 1), max(zu, 1e-3), forward);
        float3 n = normalize(cross(dy, dx));
        float3 toEye = normalize(f.eye.xyz - p);
        if (dot(n, toEye) < 0.0)
            n = -n;
        float3 r = reflect(-toEye, n);
        float3 o = p + n * 0.02;

        float t = trace(o, r, settings.x, RAY_FLAG_NONE);
        if (t < 0.0)
            return float4(MISSED, 0.0, 0.0, 0.0);
        float3 hit = o + r * t;
        float3 side = perpendicular(r);
        float3 up = cross(r, side);
        float e = 0.004 + t * 0.002;
        float t1 = trace(o + side * e, r, settings.x, RAY_FLAG_NONE);
        float t2 = trace(o + up * e, r, settings.x, RAY_FLAG_NONE);
        float3 normal = -r;
        if (t1 >= 0.0 && t2 >= 0.0 && abs(t1 - t) < e * 8.0 && abs(t2 - t) < e * 8.0)
        {
            float3 a = o + side * e + r * t1 - hit;
            float3 b = o + up * e + r * t2 - hit;
            float3 c = cross(a, b);
            if (dot(c, c) > 1e-12)
                normal = normalize(c);
        }
        if (dot(normal, r) > 0.0)
            normal = -normal;

        float3 sun = f.sunDir.xyz;
        float lit = 0.0;
        if (sun.y > -0.05 && dot(normal, sun) > 0.0)
            lit = trace(hit + normal * 0.02, sun, 200.0, RAY_FLAG_ACCEPT_FIRST_HIT_AND_END_SEARCH) < 0.0 ? 1.0 : 0.0;
        return float4(t, encodeOctahedral(normal), lit);
    }
};

ParameterBlock<FrameBlock> frame;
