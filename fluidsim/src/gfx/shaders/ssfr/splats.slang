// Screen-space fluid rendering, shared parts: the particle splats the passes draw as sphere impostors.
// A splat is a world position and radius, four numbers the surface carries (foam, temperature,
// speed, density) and its velocity; a radius of 0 is an empty slot.

module splats;

import "../frame.slang";

public struct Splat
{
    public float4 position;
    public float4 data;
    /// xyz: velocity (m/s).
    public float4 velocity;
};

/// A whitewater particle: spray, foam or a bubble the simulation sheds from churned water and carries.
public struct WhitewaterParticle
{
    /// xyz: position (grid cells); w: life left (solver units), 0 for an empty slot.
    public float4 position;
    /// xyz: velocity (cells per unit); w: kind (0 spray in the air, 1 foam on the surface, 2 bubble).
    public float4 velocity;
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
    public float4 velocity;
};

/// Vertex `vertex` (0..5) of the camera-facing quad of `splat`; `spray` selects which particles draw.
public SplatVarying splatVertex(Frame f, Splat s, SplatParams params, uint vertex, bool spray)
{
    SplatVarying o;
    const float2 corners[6] = { float2(-1, -1), float2(1, -1), float2(1, 1), float2(-1, -1), float2(1, 1), float2(-1, 1) };
    float2 c = corners[vertex];
    bool isSpray = s.data.w < params.size.z;
    // A particle with few neighbours shrinks toward nothing, so stray ones never read as balls.
    float crowd = isSpray ? 1.0 : smoothstep(params.size.z, params.size.z + 0.55, s.data.w);
    float radius = s.position.w * params.size.x * lerp(0.35, 1.0, crowd);
    if (radius <= 0.0 || isSpray != spray)
    {
        o.position = float4(0.0, 0.0, 2.0, 1.0);
        o.corner = c;
        o.centre = float4(0.0);
        o.data = float4(0.0);
        o.velocity = float4(0.0);
        return o;
    }
    float3 centre = viewPos(f, s.position.xyz);
    float3 corner = centre + float3(c * radius, 0.0);
    o.position = transform(f.proj, float4(corner, 1.0));
    o.corner = c;
    o.centre = float4(centre, radius);
    o.data = s.data;
    o.velocity = s.velocity;
    return o;
}
