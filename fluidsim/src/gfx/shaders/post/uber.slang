// Uber post (HDRP's UberPost). Reads: the frame after distortion, the bloom pyramid's top, the lens
// flare and the god rays. Writes: display-referred linear light. In order: chromatic aberration, bloom,
// flare and rays added in scene light, post exposure, white balance, colour filter, contrast and
// saturation, vignette, then the tonemapper, then lift, gamma and gain on the display image. With HDR
// output the highlights are let through above SDR white, up to the display's peak.

import sk.gpu;
import sk.color;
import sk.tone;

struct Uber : IFullscreenPass
{
    Texture2D<float4> source;
    Texture2D<float4> bloom;
    Texture2D<float4> flare;
    Texture2D<float4> rays;
    SamplerState linear;
    /// rgb: bloom tint times intensity; w: lens flare intensity.
    float4 bloomTint;
    /// x: chromatic aberration, y: god rays, z: vignette intensity, w: vignette smoothness.
    float4 effects;
    /// rgb: vignette colour; w: post exposure (stops).
    float4 vignette;
    /// x: contrast, y: saturation, z: temperature, w: tint.
    float4 grade;
    /// rgb: colour filter; w: tonemapper (0 ACES, 1 AgX, 2 neutral, 3 none).
    float4 filter;
    float4 lift;
    float4 gamma;
    float4 gain;
    /// x: 1 for HDR output, y: peak brightness (× SDR white).
    float4 output;

    float3 tonemap(float3 c)
    {
        uint mode = uint(filter.w + 0.5);
        if (mode == 0u)
            return acesRrtOdt(c * 1.6);
        if (mode == 1u)
            return agx(c);
        if (mode == 2u)
            return pbrNeutral(c);
        return saturate(c);
    }

    float4 shade(PassInput input)
    {
        float2 uv = input.uv;
        float2 fromCentre = uv - 0.5;
        float r2 = dot(fromCentre, fromCentre);
        float ca = effects.x * 0.012 * r2;
        float3 c;
        if (ca > 1e-5)
        {
            c.r = source.SampleLevel(linear, uv - fromCentre * ca, 0.0).r;
            c.g = source.SampleLevel(linear, uv, 0.0).g;
            c.b = source.SampleLevel(linear, uv + fromCentre * ca, 0.0).b;
        }
        else
            c = source.SampleLevel(linear, uv, 0.0).rgb;
        c = max(c, float3(0.0));
        c += bloom.SampleLevel(linear, uv, 0.0).rgb * bloomTint.rgb;
        c += flare.SampleLevel(linear, uv, 0.0).rgb * bloomTint.w;
        c += rays.SampleLevel(linear, uv, 0.0).rgb * effects.y;

        c *= exp2(vignette.w);
        c = whiteBalance(c, grade.z, grade.w);
        c *= filter.rgb;
        float3 logC = log2(max(c, float3(1e-6)) / 0.18);
        c = 0.18 * exp2(logC * (1.0 + grade.x));
        c = max(scaleSaturation(c, 1.0 + grade.y), float3(0.0));

        float2 vd = fromCentre * float2(output.z, 1.0);
        float v = pow(saturate(1.0 - dot(vd, vd) * effects.z * 1.6), 1.0 / max(effects.w, 0.05) * 0.5 + 0.5);
        c = lerp(vignette.rgb, c, v);

        float sceneLum = luminance709(c);
        float3 d = tonemap(c);
        d = gain.rgb * (d + lift.rgb * 0.25 * (1.0 - d));
        d = pow(max(d, float3(0.0)), 1.0 / max(gamma.rgb, float3(0.2)));
        if (output.x > 0.5)
        {
            float e = saturate(log2(max(sceneLum, 1.0)) / 4.0);
            d *= 1.0 + (output.y - 1.0) * e;
        }
        return float4(d, 1.0);
    }
};
