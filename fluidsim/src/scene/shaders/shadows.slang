// Sun shadows. Reads: scene depth, G-buffer normals, the props' shadow map. Writes: how much sunlight
// reaches each opaque pixel (0..1). The ray-marched scenery's shadows are traced through the distance
// volume towards the sun, which gives contact-hardening penumbrae without a map; slime and lava, which
// are opaque, also shade the ground through the fluid height field. The props are meshes the volume does
// not hold: they cast through a shadow map, filtered with percentage-closer soft shadows (a blocker
// search sets the penumbra from the sun's size, then a rotated Vogel disc filters it, which TAA smooths
// over frames). A short march through the depth buffer adds HDRP's contact shadows.

import sk.gpu;
import sk.gpu.pack;
import "../../gfx/shaders/frame.slang";
import "world.slang";

struct SunShadows : IFullscreenPass
{
    [SkUnfilterable] Texture2D<float> depth;
    [SkUnfilterable] Texture2D<float4> normals;
    /// The props' depth seen from the sun (`Frame.sunViewProj`).
    [SkUnfilterable] Texture2D<float> sunMap;

    float4 shade(PassInput input)
    {
        int3 px = int3(int2(input.px), 0);
        float z = depth.Load(px);
        if (z >= 1.0)
            return float4(1.0);
        Frame f = frame.view;
        float4 g = normals.Load(px);
        uint material = uint(g.w + 0.5);
        float3 n = material == MATERIAL_FAR_WATER ? float3(0.0, 1.0, 0.0) : decodeOctahedral(g.xy);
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
        if (lit > 0.0)
            lit *= propShadow(f, o, input.px);
        if (lit > 0.0 && length(p - f.eye.xyz) < 30.0)
            lit *= contactShadow(f, o, sun, input.px);
        return float4(lit);
    }

    /// The Vogel disc's `i`-th of `count` points, turned by `angle`: an even spread for any count.
    float2 vogel(int i, int count, float angle)
    {
        float r = sqrt((float(i) + 0.5) / float(count));
        float a = float(i) * 2.39996 + angle;
        return float2(cos(a), sin(a)) * r;
    }

    /// Sunlight past the props, from their shadow map, with percentage-closer soft shadows.
    float propShadow(Frame f, float3 o, float2 px)
    {
        float4 c = transform(f.sunViewProj, float4(o, 1.0));
        float2 uv = float2(c.x * 0.5 + 0.5, 0.5 - c.y * 0.5);
        if (any(uv <= float2(0.0)) || any(uv >= float2(1.0)) || c.z >= 1.0)
            return 1.0;
        int2 size;
        sunMap.GetDimensions(size.x, size.y);
        float texel = 2.0 / f.sunViewProj[0][0] / float(size.x);
        float depthRange = -1.0 / f.sunViewProj[2][2];
        float receiver = c.z - 0.0004;
        float2 q = px + 5.588238 * float(uint(f.exposure.z) % 16u);
        float angle = 6.2831853 * frac(52.9829189 * frac(dot(q, float2(0.06711056, 0.00583715))));
        float2 at = uv * float2(size);

        // How far the occluders are above the receiver sets how wide the sun's disc spreads their edge.
        float blockers = 0.0;
        float sum = 0.0;
        for (int i = 0; i < 8; i++)
        {
            float z = sunMap.Load(int3(clamp(int2(at + vogel(i, 8, angle) * 14.0), int2(0), size - 1), 0));
            if (z < receiver)
            {
                sum += z;
                blockers += 1.0;
            }
        }
        if (blockers == 0.0)
            return 1.0;
        float gap = (receiver - sum / blockers) * depthRange;
        float radius = clamp(gap * tan(f.sunLight.w) / texel * 1.5, 1.0, 14.0);

        float lit = 0.0;
        for (int i = 0; i < 16; i++)
        {
            float z = sunMap.Load(int3(clamp(int2(at + vogel(i, 16, angle) * radius), int2(0), size - 1), 0));
            lit += z < receiver ? 0.0 : 1.0;
        }
        return lit / 16.0;
    }

    /// Contact shadows: a short march toward the sun through the depth buffer. It catches what the
    /// distance volume does not hold, the props, and contact finer than its cells.
    float contactShadow(Frame f, float3 o, float3 sun, float2 px)
    {
        float2 q = px + 5.588238 * float(uint(f.exposure.z) % 16u);
        float jitter = frac(52.9829189 * frac(dot(q, float2(0.06711056, 0.00583715))));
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
