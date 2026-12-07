import sk.gpu;
import sk.gpu.fullscreen;
import layering;

struct Blend
{
    Texture2D<float4> src;
    Texture2D<float4> dst;
    // The alpha of the layers below, which a clipped layer is clipped to.
    Texture2D<float4> mask;
    ConstantBuffer<Blending> blending;
};

ParameterBlock<Blend> blend;

struct Result
{
    float4 color : SV_Target0;
    float4 alpha : SV_Target1;
};

[SkShader("vertex")]
FullscreenVarying cover(uint id : SV_VertexID)
{
    return fullscreenVertex(id);
}

float lum(float3 c)
{
    return dot(c, float3(0.3, 0.59, 0.11));
}

float sat(float3 c)
{
    return max(c.r, max(c.g, c.b)) - min(c.r, min(c.g, c.b));
}

float3 setLum(float3 c, float l)
{
    float3 v = c + (l - lum(c));
    float n = min(v.r, min(v.g, v.b));
    float x = max(v.r, max(v.g, v.b));
    if (n < 0.0)
        v = l + (v - l) * l / max(l - n, 0.00001);
    if (x > 1.0)
        v = l + (v - l) * (1.0 - l) / max(x - l, 0.00001);
    return v;
}

float3 setSat(float3 c, float s)
{
    return (c - min(c.r, min(c.g, c.b))) * (s / max(sat(c), 0.00001));
}

// The separable and non-separable modes of the W3C compositing spec, by their index in BLEND_MODES.
float3 mixed(float3 b, float3 s, uint mode)
{
    float3 one = float3(1.0, 1.0, 1.0);
    float3 zero = float3(0.0, 0.0, 0.0);
    switch (mode)
    {
    case 1u:
        return b * s;
    case 2u:
        return one - (one - b) * (one - s);
    case 3u:
        return select(b > 0.5, one - 2.0 * (one - b) * (one - s), 2.0 * b * s);
    case 4u:
        return min(b, s);
    case 5u:
        return max(b, s);
    case 6u:
        return min(one, b + s);
    case 7u:
        return select(b == zero, zero, min(one, b / max(one - s, 0.00001)));
    case 8u:
        return select(b == one, one, one - min(one, (one - b) / max(s, 0.00001)));
    case 9u:
    {
        float3 d = select(b > 0.25, sqrt(b), ((16.0 * b - 12.0) * b + 4.0) * b);
        return select(s > 0.5, b + (2.0 * s - one) * (d - b), b - (one - 2.0 * s) * b * (one - b));
    }
    case 10u:
        return abs(b - s);
    case 11u:
        return setLum(setSat(s, sat(b)), lum(b));
    case 12u:
        return setLum(setSat(b, sat(s)), lum(b));
    case 13u:
        return setLum(s, lum(b));
    case 14u:
        return setLum(b, lum(s));
    default:
        return s;
    }
}

[SkShader("fragment")]
Result fs(float4 pos : SV_Position)
{
    int3 xy = int3(int2(pos.xy), 0);
    float clipped = blend.blending.clipping != 0u ? blend.mask.Load(xy).r : 1.0;
    float4 source = blend.src.Load(xy) * blend.blending.opacity * clipped;
    float4 base = blend.dst.Load(xy);
    float ca = source.a;
    float ba = base.a;
    float3 b = clamp(base.rgb / max(ba, 0.00001), 0.0, 1.0);
    float3 s = clamp(source.rgb / max(ca, 0.00001), 0.0, 1.0);
    float3 rgb = base.rgb * (1.0 - ca) + source.rgb * (1.0 - ba) + mixed(b, s, blend.blending.mode) * ca * ba;
    Result o;
    o.color = float4(rgb, ca + ba * (1.0 - ca));
    float alpha = blend.blending.clipping != 0u ? blend.mask.Load(xy).r : ca;
    o.alpha = float4(alpha, alpha, alpha, alpha);
    return o;
}
