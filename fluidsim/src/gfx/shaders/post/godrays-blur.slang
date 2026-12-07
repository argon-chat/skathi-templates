// God rays, the radial blur: marches from each pixel towards the sun, summing the mask with a decay.

import sk.gpu;
import sk.noise;

struct GodRayBlur : IFullscreenPass
{
    Texture2D<float4> source;
    SamplerState linear;
    /// xy: the sun on screen (uv), z: the fraction of the way to the sun this pass covers, w: decay per tap.
    float4 sun;

    float4 shade(PassInput input)
    {
        const int taps = 24;
        float2 delta = (input.uv - sun.xy) * sun.z / float(taps);
        float2 uv = input.uv - delta * ign(input.px);
        float3 sum = float3(0.0);
        float weight = 1.0;
        float total = 0.0;
        for (int i = 0; i < taps; i++)
        {
            sum += source.SampleLevel(linear, saturate(uv), 0.0).rgb * weight;
            total += weight;
            weight *= sun.w;
            uv -= delta;
        }
        return float4(sum / total, 1.0);
    }
};
