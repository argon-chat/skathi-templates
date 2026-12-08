// Sun shadows. Reads: scene depth, G-buffer normals, the sun's shadow cascades. Writes: how much
// sunlight reaches each opaque pixel (0..1). Each pixel looks itself up in the cascade that holds it
// (blending into the next over the last tenth of the slice), filtered with percentage-closer soft
// shadows: a blocker search sets the penumbra from the sun's size and the gap to the blocker, then a
// rotated Vogel disc filters it, which TAA smooths over frames. Slime and lava, which are opaque but in
// no shadow map, shade the ground through the fluid height field, and a short march through the depth
// buffer adds HDRP's contact shadows. With ray tracing on, the ray-traced sun visibility takes the place
// of the cascades and the contact shadows (`gfx/raytracing.ts`); the fluid's shadow stays.

import sk.gpu;
import sk.gpu.pack;
import "../../gfx/shaders/frame.slang";
import "world.slang";

struct SunShadows : IFullscreenPass
{
    [SkUnfilterable] Texture2D<float> depth;
    [SkUnfilterable] Texture2D<float4> normals;
    /// The scenery's and the props' depth seen from the sun, one layer per cascade (`Frame.cascades`).
    [SkUnfilterable] Texture2DArray<float> sunMap;
    /// The ray-traced sun visibility, read where `options.x` is 1.
    [SkUnfilterable] Texture2D<float> traced;
    /// x: 1 to take the sun's visibility from `traced` instead of the cascades.
    float4 options;

    [SkFeature("float32-filterable")]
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

        // The bias follows the true surface, not the shading normal the textures bent: its normal from
        // the depth of the neighbours, on whichever side the surface continues.
        float3 geometric = n;
        if (material != MATERIAL_FAR_WATER)
        {
            float2 texel = f.viewport.zw;
            float3 px1 = worldFromDepth(f, input.uv + float2(texel.x, 0.0), depth.Load(px + int3(1, 0, 0)));
            float3 nx1 = worldFromDepth(f, input.uv - float2(texel.x, 0.0), depth.Load(px - int3(1, 0, 0)));
            float3 py1 = worldFromDepth(f, input.uv + float2(0.0, texel.y), depth.Load(px + int3(0, 1, 0)));
            float3 ny1 = worldFromDepth(f, input.uv - float2(0.0, texel.y), depth.Load(px - int3(0, 1, 0)));
            float3 dx = length(px1 - p) < length(p - nx1) ? px1 - p : p - nx1;
            float3 dy = length(py1 - p) < length(p - ny1) ? py1 - p : p - ny1;
            float3 g = normalize(cross(dy, dx));
            geometric = dot(g, n) < 0.0 ? -g : g;
        }
        n = geometric;
        float dist = viewDepth(f, z);
        float2 noise = input.px + 5.588238 * float(uint(f.exposure.z) % 16u);
        float angle = 6.2831853 * frac(52.9829189 * frac(dot(noise, float2(0.06711056, 0.00583715))));
        bool rays = options.x > 0.5;
        float lit = 1.0;
        float start = 0.0;
        float facing = foliage ? 1.0 : saturate(dot(n, sun));
        float slope = min(sqrt(max(1.0 - facing * facing, 0.0)) / max(facing, 1e-3), 8.0);
        if (rays)
            lit = traced.Load(px);
        for (uint c = 0u; c < 4u && !rays; c++)
        {
            float end = f.cascadeSplits[c];
            if (dist < end)
            {
                float3 o = foliage ? p + sun * f.cascadeTexels[c] * 4.0 : p + (n * 1.5 + sun) * f.cascadeTexels[c];
                lit = cascadeShadow(f, c, o, angle, slope);
                float edge = saturate((dist - lerp(start, end, 0.9)) / ((end - start) * 0.1));
                if (edge > 0.0 && c < 3u)
                {
                    float3 o2 = foliage ? p + sun * f.cascadeTexels[c + 1u] * 4.0 : p + (n * 1.5 + sun) * f.cascadeTexels[c + 1u];
                    lit = lerp(lit, cascadeShadow(f, c + 1u, o2, angle, slope), edge);
                }
                break;
            }
            start = end;
        }

        if (lit > 0.0 && world.look.grid.w != 0u)
        {
            float3 o = p + n * 0.02;
            for (int i = 1; i <= 24; i++)
            {
                float3 q = o + sun * (float(i) * 0.12);
                float top = fluidTop(world, q.xz);
                lit = min(lit, saturate(1.0 - (top - q.y) / 0.08));
                if (lit <= 0.0)
                    break;
            }
        }
        if (lit > 0.0 && dist < 30.0 && !rays)
            lit *= contactShadow(f, p + n * 0.02, sun, input.px);
        return float4(lit);
    }

    /// The Vogel disc's `i`-th of `count` points, turned by `angle`: an even spread for any count.
    float2 vogel(int i, int count, float angle)
    {
        float r = sqrt((float(i) + 0.5) / float(count));
        float a = float(i) * 2.39996 + angle;
        return float2(cos(a), sin(a)) * r;
    }

    /// Sunlight reaching `o` in cascade `c`, with percentage-closer soft shadows.
    /// `slope` is the tangent of the angle between the surface and the sun: the farther a filter tap
    /// lands from the centre, the more the surface below it rises toward the sun.
    float cascadeShadow(Frame f, uint c, float3 o, float angle, float slope)
    {
        float4 clip = transform(f.cascades[c], float4(o, 1.0));
        float2 uv = float2(clip.x * 0.5 + 0.5, 0.5 - clip.y * 0.5);
        if (any(uv <= float2(0.0)) || any(uv >= float2(1.0)) || clip.z >= 1.0)
            return 1.0;
        uint w, h, layers;
        sunMap.GetDimensions(w, h, layers);
        int2 size = int2(int(w), int(h));
        float texel = f.cascadeTexels[c];
        float depthRange = texel * float(size.x) + 120.0;
        float receiver = clip.z;
        float2 at = uv * float2(size);

        // How far the occluders are above the receiver sets how wide the sun's disc spreads their edge.
        float blockers = 0.0;
        float sum = 0.0;
        for (int i = 0; i < 8; i++)
        {
            float2 tap = vogel(i, 8, angle) * 10.0;
            float zb = sunMap.Load(int4(clamp(int2(at + tap), int2(0), size - 1), int(c), 0));
            if (zb < receiver - (length(tap) + 1.0) * texel * slope / depthRange)
            {
                sum += zb;
                blockers += 1.0;
            }
        }
        if (blockers == 0.0)
            return 1.0;
        float gap = (receiver - sum / blockers) * depthRange;
        float radius = clamp(gap * tan(f.sunLight.w) / texel * 1.5, 1.2, 10.0);

        float lit = 0.0;
        for (int i = 0; i < 16; i++)
        {
            float2 tap = vogel(i, 16, angle) * radius;
            float zs = sunMap.Load(int4(clamp(int2(at + tap), int2(0), size - 1), int(c), 0));
            lit += zs < receiver - (length(tap) + 1.0) * texel * slope / depthRange ? 0.0 : 1.0;
        }
        return lit / 16.0;
    }

    /// Contact shadows: a short march toward the sun through the depth buffer, for contact finer than
    /// the cascades' texels.
    float contactShadow(Frame f, float3 o, float3 sun, float2 px)
    {
        float2 q = px + 5.588238 * float(uint(f.exposure.z) % 16u);
        float jitter = frac(52.9829189 * frac(dot(q, float2(0.06711056, 0.00583715))));
        float reach = 0.6;
        for (int i = 0; i < 16; i++)
        {
            float t = reach * pow((float(i) + jitter) / 16.0, 1.5) + 0.01;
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
                if (gap > 0.0 && gap < 0.1 + t * 0.2)
                    return 0.0;
            }
        }
        return 1.0;
    }
};

ParameterBlock<FrameBlock> frame;
ParameterBlock<WorldBlock> world;
