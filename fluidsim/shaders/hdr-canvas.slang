import sk;
import "../src/gfx/shaders/post/hdr.slang";

// The WebGPU canvas presents 8 bits per channel. With HDR output on, the renderer packs light up to
// `peak` × SDR white into it (hdrEncode, then the sRGB curve), and this effect unpacks it into the
// window's HDR target as linear light.
[SkEffect("hdr-canvas")]
[SkDoc("unpacks a canvas that holds hdrEncode light into light above SDR white")]
[SkContent]
[SkBackdropLinear]
struct HdrCanvas : IEffect
{
    [SkDefault("4")] [SkRange(1.0, 16.0)]
    float peak;

    float4 shade(EffectInput input)
    {
        float a = input.content.a;
        if (a <= 0.0)
            return float4(0.0);
        float3 encoded = saturate(input.content.rgb / a);
        return float4(hdrDecode(sk_frame_to_linear(float4(encoded, 1.0)).rgb, peak) * a, a);
    }
};
