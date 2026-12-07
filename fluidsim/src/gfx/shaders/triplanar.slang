// Sampling a layer of a texture array on a surface without UVs: projected along the three axes and
// blended by the normal (triplanar), the tangent-space normals of the three projections reoriented onto
// the surface with a whiteout blend. Layers blend by height, so sand settles between pebbles instead of
// fading over them. The textures hold albedo and height in one, normal xy, roughness and occlusion in
// the other.

module triplanar;

public struct SurfaceSample
{
    public float3 albedo;
    public float height;
    public float3 normal;
    public float roughness;
    public float occlusion;
};

float3 unpackNormal(float2 xy)
{
    float2 n = xy * 2.0 - 1.0;
    return float3(n, sqrt(saturate(1.0 - dot(n, n))));
}

/// Layer `layer` at world point `p` on a surface with normal `n`, one tile every `tile` metres.
public SurfaceSample triplanar(Texture2DArray<float4> colour, Texture2DArray<float4> detail, SamplerState s, float3 p,
    float3 n, float layer, float tile)
{
    float3 w = pow(abs(n), float3(6.0));
    w /= w.x + w.y + w.z;
    float3 q = p / tile;
    float3 sign = float3(n.x < 0.0 ? -1.0 : 1.0, n.y < 0.0 ? -1.0 : 1.0, n.z < 0.0 ? -1.0 : 1.0);
    float2 uvX = float2(q.z * sign.x, q.y);
    float2 uvY = float2(q.x * sign.y, q.z);
    float2 uvZ = float2(-q.x * sign.z, q.y);

    SurfaceSample o;
    o.albedo = float3(0.0);
    o.height = 0.0;
    o.roughness = 0.0;
    o.occlusion = 0.0;
    float3 sum = float3(0.0);
    if (w.x > 0.01)
    {
        float4 c = colour.Sample(s, float3(uvX, layer));
        float4 d = detail.Sample(s, float3(uvX, layer));
        float3 t = unpackNormal(d.xy);
        t.x *= sign.x;
        float3 b = float3(t.xy + n.zy, abs(t.z) * n.x);
        sum += b.zyx * w.x;
        o.albedo += c.rgb * w.x;
        o.height += c.a * w.x;
        o.roughness += d.z * w.x;
        o.occlusion += d.w * w.x;
    }
    if (w.y > 0.01)
    {
        float4 c = colour.Sample(s, float3(uvY, layer));
        float4 d = detail.Sample(s, float3(uvY, layer));
        float3 t = unpackNormal(d.xy);
        t.x *= sign.y;
        float3 b = float3(t.xy + n.xz, abs(t.z) * n.y);
        sum += b.xzy * w.y;
        o.albedo += c.rgb * w.y;
        o.height += c.a * w.y;
        o.roughness += d.z * w.y;
        o.occlusion += d.w * w.y;
    }
    if (w.z > 0.01)
    {
        float4 c = colour.Sample(s, float3(uvZ, layer));
        float4 d = detail.Sample(s, float3(uvZ, layer));
        float3 t = unpackNormal(d.xy);
        t.x *= -sign.z;
        float3 b = float3(t.xy + n.xy, abs(t.z) * n.z);
        sum += b.xyz * w.z;
        o.albedo += c.rgb * w.z;
        o.height += c.a * w.z;
        o.roughness += d.z * w.z;
        o.occlusion += d.w * w.z;
    }
    float total = w.x * step(0.01, w.x) + w.y * step(0.01, w.y) + w.z * step(0.01, w.z);
    o.albedo /= total;
    o.height /= total;
    o.roughness /= total;
    o.occlusion /= total;
    o.normal = normalize(sum + n * 1e-4);
    return o;
}

/// Layer `layer` projected straight down, for ground that is never steep.
public SurfaceSample planar(Texture2DArray<float4> colour, Texture2DArray<float4> detail, SamplerState s, float3 p, float3 n,
    float layer, float tile)
{
    float2 uv = p.xz / tile;
    float4 c = colour.Sample(s, float3(uv, layer));
    float4 d = detail.Sample(s, float3(uv, layer));
    float3 t = unpackNormal(d.xy);
    float3 b = float3(t.xy + n.xz, abs(t.z) * n.y);
    SurfaceSample o;
    o.albedo = c.rgb;
    o.height = c.a;
    o.normal = normalize(b.xzy);
    o.roughness = d.z;
    o.occlusion = d.w;
    return o;
}

/// Weights for blending layers by height: the highest layer, lifted by its weight, wins; within `depth`
/// of it the others show too.
public float4 heightBlend(float4 heights, float4 weights, float depth)
{
    float4 h = heights + weights * 1.4 - 1.4;
    h = weights > 0.001 ? h : float4(-10.0);
    float top = max(max(h.x, h.y), max(h.z, h.w));
    float4 b = max(h - (top - depth), float4(0.0));
    return b / max(b.x + b.y + b.z + b.w, 1e-5);
}
