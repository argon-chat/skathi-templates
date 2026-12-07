// Bloom, one level up. Reads: the smaller level already brought up, and this level of the way down.
// Writes: the two mixed, so each level adds a wider halo (`scatter` sets how much the wide ones keep).

import sk.gpu;
import sk.gpu.sample;

struct BloomUpsample : IFullscreenPass
{
    Texture2D<float4> smaller;
    Texture2D<float4> current;
    SamplerState linear;
    float scatter;

    float4 shade(PassInput input)
    {
        TextureSource low = TextureSource(smaller, linear);
        float4 up = upsampleTent(low, input.uv * low.size, 1.0);
        float4 here = current.SampleLevel(linear, input.uv, 0.0);
        return lerp(here, up, scatter);
    }
};
