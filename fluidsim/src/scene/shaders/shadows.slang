// Sun shadows. Reads: scene depth, G-buffer normals. Writes: how much sunlight reaches each opaque
// pixel (0..1). Soft shadows are traced through the distance volume towards the sun; slime and lava,
// which are opaque, also shade the ground through the fluid height field. HDRP renders shadow maps
// before lighting; tracing the world's own distance field gives contact-hardening penumbrae without one.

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
        if (uint(g.w + 0.5) == MATERIAL_FAR_WATER)
            return float4(1.0);
        float3 n = decodeOctahedral(g.xy);
        float3 p = worldFromDepth(f, input.uv, z);
        float3 sun = f.sunDir.xyz;
        if (dot(n, sun) <= 0.0 || sun.y < -0.05)
            return float4(0.0);
        float3 o = p + n * 0.02;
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
        return float4(lit * lit * (3.0 - 2.0 * lit));
    }
};

ParameterBlock<FrameBlock> frame;
ParameterBlock<WorldBlock> world;
