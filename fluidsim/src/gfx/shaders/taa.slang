// Temporal anti-aliasing. Reads: the lit, jittered frame, last frame's resolved image, scene depth and the
// fluid's depth. Writes: this frame's resolved image, which is also next frame's history. HDRP resolves
// TAA after the transparents and before post. Every frame the projection moves by a sub-pixel step of a
// Halton sequence; each pixel finds where its surface was a frame ago from depth and the two
// view-projections, reads the history there with a sharp Catmull-Rom filter, clips it to the colour range
// of its 3x3 neighbourhood (in YCoCg, by variance) so moving water and disocclusions do not ghost, and
// blends one part in ten of the new sample. Edges of leaves, the sky line and the dithered effects
// (ambient occlusion, contact shadows) converge into clean, stable pixels.

import sk.gpu;
import "frame.slang";

float3 toYCoCg(float3 c)
{
    return float3(dot(c, float3(0.25, 0.5, 0.25)), dot(c, float3(0.5, 0.0, -0.5)), dot(c, float3(-0.25, 0.5, -0.25)));
}

float3 fromYCoCg(float3 c)
{
    return float3(c.x + c.y - c.z, c.x + c.z, c.x - c.y - c.z);
}

float2 screenOf(float4x4 m, float3 p)
{
    float4 c = transform(m, float4(p, 1.0));
    return float2(c.x / c.w * 0.5 + 0.5, 0.5 - c.y / c.w * 0.5);
}

struct TemporalAntiAliasing : IFullscreenPass
{
    [SkUnfilterable] Texture2D<float4> current;
    Texture2D<float4> history;
    [SkUnfilterable] Texture2D<float> depth;
    /// The fluid's smoothed view depth, 0 where there is none.
    [SkUnfilterable] Texture2D<float> fluidDepth;
    SamplerState linear;

    /// Five bilinear taps that make a Catmull-Rom filter: sharper than bilinear, so the history does not
    /// soften a little more every frame.
    float3 sampleHistory(float2 uv, float2 size)
    {
        float2 pos = uv * size;
        float2 centre = floor(pos - 0.5) + 0.5;
        float2 f = pos - centre;
        float2 w0 = f * (-0.5 + f * (1.0 - 0.5 * f));
        float2 w1 = 1.0 + f * f * (-2.5 + 1.5 * f);
        float2 w2 = f * (0.5 + f * (2.0 - 1.5 * f));
        float2 w3 = f * f * (-0.5 + 0.5 * f);
        float2 w12 = w1 + w2;
        float2 t0 = (centre - 1.0) / size;
        float2 t3 = (centre + 2.0) / size;
        float2 t12 = (centre + w2 / w12) / size;
        float3 sum = history.SampleLevel(linear, float2(t12.x, t0.y), 0.0).rgb * (w12.x * w0.y)
            + history.SampleLevel(linear, float2(t0.x, t12.y), 0.0).rgb * (w0.x * w12.y)
            + history.SampleLevel(linear, t12, 0.0).rgb * (w12.x * w12.y)
            + history.SampleLevel(linear, float2(t3.x, t12.y), 0.0).rgb * (w3.x * w12.y)
            + history.SampleLevel(linear, float2(t12.x, t3.y), 0.0).rgb * (w12.x * w3.y);
        float total = w12.x * w0.y + w0.x * w12.y + w12.x * w12.y + w3.x * w12.y + w12.x * w3.y;
        return max(sum / total, float3(0.0));
    }

    float4 shade(PassInput input)
    {
        Frame f = frame.view;
        int2 px = int2(input.px);
        int2 size = int2(f.viewport.xy);
        float3 now = current.Load(int3(px, 0)).rgb;
        if (f.jitter.z < 0.5)
            return float4(now, 1.0);

        // The neighbourhood's colour range, and its nearest surface, which carries edges along.
        float3 m1 = float3(0.0);
        float3 m2 = float3(0.0);
        float nearest = 1.0;
        int2 nearestPx = px;
        for (int y = -1; y <= 1; y++)
        {
            for (int x = -1; x <= 1; x++)
            {
                int2 q = clamp(px + int2(x, y), int2(0), size - 1);
                float3 c = toYCoCg(current.Load(int3(q, 0)).rgb);
                m1 += c;
                m2 += c * c;
                float z = depth.Load(int3(q, 0));
                if (z < nearest)
                {
                    nearest = z;
                    nearestPx = q;
                }
            }
        }
        float3 mean = m1 / 9.0;
        float3 sigma = sqrt(max(m2 / 9.0 - mean * mean, float3(0.0)));

        float2 uv = (float2(nearestPx) + 0.5) * f.viewport.zw;
        float3 dir = rayDirection(f, uv);
        float3 p = nearest < 1.0 ? worldFromDepth(f, uv, nearest) : f.eye.xyz + dir * 2000.0;
        float fluid = fluidDepth.Load(int3(px, 0));
        bool onFluid = false;
        if (fluid > 0.0)
        {
            float3 forward = rayDirection(f, float2(0.5, 0.5));
            float3 q = f.eye.xyz + rayDirection(f, input.uv) * (fluid / max(dot(rayDirection(f, input.uv), forward), 0.05));
            if (length(q - f.eye.xyz) < length(p - f.eye.xyz))
            {
                p = q;
                onFluid = true;
            }
        }
        float2 motion = screenOf(f.prevViewProj, p) - screenOf(f.steadyViewProj, p);
        float2 prev = input.uv + motion;
        if (any(prev < float2(0.0)) || any(prev > float2(1.0)))
            return float4(now, 1.0);

        float3 past = toYCoCg(sampleHistory(prev, f.viewport.xy));
        float spread = onFluid ? 0.9 : 1.25;
        float3 lo = mean - sigma * spread;
        float3 hi = mean + sigma * spread;
        // Clip toward the mean rather than clamp per channel: keeps the hue of the history.
        float3 d = past - mean;
        float3 extent = max(hi - mean, float3(1e-5));
        float k = max(abs(d.x) / extent.x, max(abs(d.y) / extent.y, abs(d.z) / extent.z));
        if (k > 1.0)
            past = mean + d / k;

        float3 c = toYCoCg(now);
        // Weights by inverse luminance, so a bright speck does not flicker the whole pixel.
        float alpha = onFluid ? 0.2 : 0.1;
        float wc = alpha / (1.0 + c.x);
        float wp = (1.0 - alpha) / (1.0 + past.x);
        float3 outC = (c * wc + past * wp) / (wc + wp);
        return float4(max(fromYCoCg(outC), float3(0.0)), 1.0);
    }
};

ParameterBlock<FrameBlock> frame;
