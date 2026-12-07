// Bloom, first level. Reads: the frame. Writes: half resolution, only the light above the threshold
// (soft knee), through the Karis-weighted 13-tap filter so a single hot pixel does not flicker into a blob.

import sk.gpu;
import sk.gpu.sample;
import sk.tone;

struct BloomPrefilter : IFullscreenPass
{
    Texture2D<float4> source;
    SamplerState linear;
    float threshold;
    float knee;

    float4 shade(PassInput input)
    {
        float4 c = downsample13Karis(TextureSource(source, linear), input.px * 2.0);
        return float4(min(softThreshold(max(c.rgb, float3(0.0)), threshold, knee), float3(1000.0)), 1.0);
    }
};
