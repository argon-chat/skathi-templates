// Final. Reads: display-referred linear light. Writes: the canvas, 8 bits sRGB-encoded, with film grain
// and a triangular dither so gradients do not band. With HDR output it writes `hdrEncode` of the light
// instead, which the page's `hdr-canvas` effect decodes back above SDR white.

import sk.gpu;
import sk.noise;
import sk.tone;
import "hdr.slang";

float3 encodeSrgb(float3 c)
{
    float3 x = saturate(c);
    return lerp(x * 12.92, 1.055 * pow(x, float3(1.0 / 2.4)) - 0.055, step(float3(0.0031308), x));
}

struct Final : IFullscreenPass
{
    [SkUnfilterable] Texture2D<float4> source;
    /// x: grain intensity, y: grain response (less grain in highlights), z: frame index, w: HDR peak (0 for SDR).
    float4 grain;

    float4 shade(PassInput input)
    {
        float3 c = source.Load(int3(int2(input.px), 0)).rgb;
        if (grain.x > 0.0)
        {
            float n = triangular(ign(input.px * 0.7, grain.z)) + triangular(r2(input.px + grain.z * 13.0)) * 0.5;
            float lum = luminance709(c);
            float response = lerp(1.0, saturate(1.0 - lum), grain.y);
            c += c * n * grain.x * 0.35 * response + n * grain.x * 0.004;
        }
        float3 e = grain.w > 0.0 ? encodeSrgb(hdrEncode(max(c, float3(0.0)), grain.w)) : encodeSrgb(c);
        float d = triangular(ign(input.px, grain.z + 7.0)) / 255.0;
        return float4(e + d, 1.0);
    }
};
