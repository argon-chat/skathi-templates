// Cube map faces in WebGPU's order (+x, -x, +y, -y, +z, -z), texel v pointing down.

module cube;

/// The unit direction through texel `uv` (0..1, v down) of cube face `face` (+x, -x, +y, -y, +z, -z).
public float3 cubeDirection(uint face, float2 uv)
{
    float2 c = uv * 2.0 - 1.0;
    float3 d;
    switch (face)
    {
    case 0u: d = float3(1.0, -c.y, -c.x); break;
    case 1u: d = float3(-1.0, -c.y, c.x); break;
    case 2u: d = float3(c.x, 1.0, c.y); break;
    case 3u: d = float3(c.x, -1.0, -c.y); break;
    case 4u: d = float3(c.x, -c.y, 1.0); break;
    default: d = float3(-c.x, -c.y, -1.0); break;
    }
    return normalize(d);
}
