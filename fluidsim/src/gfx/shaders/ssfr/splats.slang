// Screen-space fluid rendering, shared parts: the particle splats the passes draw as sphere impostors.
// A splat is a world position and radius, and four numbers the surface carries (foam, temperature,
// speed, density); a radius of 0 is an empty slot.

module splats;

import "../frame.slang";

public struct Splat
{
    public float4 position;
    public float4 data;
};

public struct SplatParams
{
    /// x: radius scale, y: thickness per splat, z: density below which a particle is spray, w: 0.
    public float4 size;
    /// The size of the target being drawn: width, height, 1 / width, 1 / height.
    public float4 target;
};

public struct SplatBlock
{
    public StructuredBuffer<Splat> splats;
    public ConstantBuffer<SplatParams> params;
};

public struct SplatVarying
{
    public float4 position : SV_Position;
    /// The quad corner, -1..1.
    public float2 corner;
    /// xyz: the splat's centre in view space; w: its radius.
    public float4 centre;
    public float4 data;
};

/// Vertex `vertex` (0..5) of the camera-facing quad of `splat`; `spray` selects which particles draw.
public SplatVarying splatVertex(Frame f, Splat s, SplatParams params, uint vertex, bool spray)
{
    SplatVarying o;
    const float2 corners[6] = { float2(-1, -1), float2(1, -1), float2(1, 1), float2(-1, -1), float2(1, 1), float2(-1, 1) };
    float2 c = corners[vertex];
    float radius = s.position.w * params.size.x;
    bool isSpray = s.data.w < params.size.z;
    if (radius <= 0.0 || isSpray != spray)
    {
        o.position = float4(0.0, 0.0, 2.0, 1.0);
        o.corner = c;
        o.centre = float4(0.0);
        o.data = float4(0.0);
        return o;
    }
    float3 centre = viewPos(f, s.position.xyz);
    float3 corner = centre + float3(c * radius, 0.0);
    o.position = transform(f.proj, float4(corner, 1.0));
    o.corner = c;
    o.centre = float4(centre, radius);
    o.data = s.data;
    return o;
}
