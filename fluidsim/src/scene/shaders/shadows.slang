// Sun shadows. Reads: scene depth, G-buffer normals. Writes: how much sunlight reaches each opaque
// pixel (0..1). Soft shadows are traced through the distance volume towards the sun; slime and lava,
// which are opaque, also shade the ground through the fluid height field. HDRP renders shadow maps
// before lighting; tracing the world's own distance field gives contact-hardening penumbrae without one.
// A short march through the depth buffer adds HDRP's contact shadows, and with them the props' shadows,
// which the distance volume does not hold.

import sk.gpu;
import sk.gpu.pack;
import "../../gfx/shaders/frame.slang";
import "world.slang";

struct SunShadows : IFullscreenPass
{
    [SkUnfilterable] Texture2D<float> depth;
    [SkUnfilterable] Texture2D<float4> normals;

    float4 shade(PassInput input)
    {
        int3 px = int3(int2(input.px), 0);
        float z = depth.Load(px);
        if (z >= 1.0)
            return float4(1.0);
        Frame f = frame.view;
        float4 g = normals.Load(px);
        uint material = uint(g.w + 0.5);
        if (material == MATERIAL_FAR_WATER)
            return float4(1.0);
        float3 n = decodeOctahedral(g.xy);
        float3 p = worldFromDepth(f, input.uv, z);
        float3 sun = f.sunDir.xyz;
        // Leaves lit from behind still need to know whether the sun reaches them.
        bool foliage = material == MATERIAL_FOLIAGE;
        if ((!foliage && dot(n, sun) <= 0.0) || sun.y < -0.05)
            return float4(0.0);
        float3 o = foliage ? p + sun * 0.05 : p + n * 0.02;
        float lit = 1.0;
        float t = 0.04;
        bool opaqueFluid = world.look.grid.w != 0u;
        for (int i = 0; i < 48; i++)
        {
            float3 q = o + sun * t;
            float d = coarseDistance(world, q);
            lit = min(lit, 9.0 * d / t);
            if (opaqueFluid)
            {
                float top = fluidTop(world, q.xz);
                lit = min(lit, saturate(1.0 - (top - q.y) / 0.08));
            }
            if (lit < 0.02 || t > 14.0)
                break;
            t += clamp(d, 0.03, 0.6);
        }
        lit = saturate(lit);
        lit = lit * lit * (3.0 - 2.0 * lit);
        if (lit > 0.0 && length(p - f.eye.xyz) < 30.0)
            lit *= contactShadow(f, o, sun, input.px);
        return float4(lit);
    }

    /// Contact shadows: a short march toward the sun through the depth buffer. It catches what the
    /// distance volume does not hold, the props, and contact finer than its cells.
    float contactShadow(Frame f, float3 o, float3 sun, float2 px)
    {
        float jitter = frac(52.9829189 * frac(dot(px, float2(0.06711056, 0.00583715))));
        float reach = 2.5;
        for (int i = 0; i < 20; i++)
        {
            float t = reach * pow((float(i) + jitter) / 20.0, 1.5) + 0.02;
            float4 c = clipOf(f, o + sun * t);
            if (c.w <= 0.0)
                break;
            float2 uv = float2(c.x / c.w * 0.5 + 0.5, 0.5 - c.y / c.w * 0.5);
            if (any(uv < float2(0.0)) || any(uv >= float2(1.0)))
                break;
            float zs = depth.Load(int3(int2(uv * f.viewport.xy), 0));
            float zq = c.z / c.w;
            if (zs < zq)
            {
                float gap = viewDepth(f, zq) - viewDepth(f, zs);
                if (gap > 0.0 && gap < 0.35 + t * 0.15)
                    return 0.0;
            }
        }
        return 1.0;
    }
};

ParameterBlock<FrameBlock> frame;
ParameterBlock<WorldBlock> world;
