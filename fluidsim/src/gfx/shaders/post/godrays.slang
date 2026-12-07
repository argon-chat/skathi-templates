// God rays, two passes at half resolution. The mask reads the frame and scene depth and keeps only
// bright sky near the sun; the blur smears it towards the sun's position on screen (Mitchell, GPU Gems
// 3, ch. 13), run twice with a shrinking step. The uber pass adds the result.

import sk.gpu;
import sk.tone;
import sk.noise;

struct GodRayMask : IFullscreenPass
{
    Texture2D<float4> source;
    SamplerState linear;
    [SkUnfilterable] Texture2D<float> depth;
    /// xy: the sun on screen (uv), z: threshold, w: aspect.
    float4 sun;

    float4 shade(PassInput input)
    {
        uint2 size;
        depth.GetDimensions(size.x, size.y);
        float z = depth.Load(int3(int2(input.uv * float2(size)), 0));
        if (z < 1.0)
            return float4(0.0);
        float3 c = max(source.SampleLevel(linear, input.uv, 0.0).rgb, float3(0.0));
        float3 bright = softThreshold(c, sun.z, sun.z * 0.5);
        float2 d = (input.uv - sun.xy) * float2(sun.w, 1.0);
        float radial = 1.0 - smoothstep(0.05, 0.6, length(d));
        return float4(min(bright * radial, float3(200.0)), 1.0);
    }
};
