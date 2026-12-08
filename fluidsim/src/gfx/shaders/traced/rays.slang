// What the ray-traced passes share: random numbers per pixel and frame, directions over a hemisphere and
// a cone, and where a ray from a G-buffer pixel starts so it does not hit the surface it leaves.

module rays;

import "../frame.slang";

/// A well-mixed 32-bit hash (PCG).
public uint hashOf(uint x)
{
    uint state = x * 747796405u + 2891336453u;
    uint word = ((state >> ((state >> 28u) + 4u)) ^ state) * 277803737u;
    return (word >> 22u) ^ word;
}

/// Two numbers in [0, 1) for pixel `px`, frame `frame` and the `index`-th ray: new each frame, so the
/// temporal anti-aliasing averages the rays of many frames.
public float2 random2(int2 px, uint frame, uint index)
{
    uint h = hashOf(uint(px.x) ^ hashOf(uint(px.y) ^ hashOf(frame * 16u + index)));
    uint g = hashOf(h);
    return float2(float(h >> 8u), float(g >> 8u)) / 16777216.0;
}

/// Any unit vector at right angles to `n`.
public float3 perpendicular(float3 n)
{
    float3 a = abs(n.y) < 0.99 ? float3(0.0, 1.0, 0.0) : float3(1.0, 0.0, 0.0);
    return normalize(cross(a, n));
}

/// A direction about `n`, cosine-weighted over its hemisphere.
public float3 cosineDirection(float3 n, float2 u)
{
    float3 t = perpendicular(n);
    float3 b = cross(n, t);
    float r = sqrt(u.x);
    float a = 6.2831853 * u.y;
    return normalize(t * (r * cos(a)) + b * (r * sin(a)) + n * sqrt(max(1.0 - u.x, 0.0)));
}

/// A direction within `radius` (radians) of `axis`, even over the cone's disc: a ray toward the sun's disc.
public float3 coneDirection(float3 axis, float radius, float2 u)
{
    float3 t = perpendicular(axis);
    float3 b = cross(axis, t);
    float r = sqrt(u.x) * tan(radius);
    float a = 6.2831853 * u.y;
    return normalize(axis + (t * cos(a) + b * sin(a)) * r);
}

/// The true surface's normal at a G-buffer pixel, from the depth of its neighbours on whichever side the
/// surface continues, turned to the side `n` (the shading normal) faces. Textures bend the shading normal
/// into the surface; a ray started along it would hit the surface it leaves.
public float3 geometricNormal(Texture2D<float> depth, Frame f, int2 px, float2 uv, float3 p, float3 n)
{
    float2 texel = f.viewport.zw;
    float3 px1 = worldFromDepth(f, uv + float2(texel.x, 0.0), depth.Load(int3(px + int2(1, 0), 0)));
    float3 nx1 = worldFromDepth(f, uv - float2(texel.x, 0.0), depth.Load(int3(px - int2(1, 0), 0)));
    float3 py1 = worldFromDepth(f, uv + float2(0.0, texel.y), depth.Load(int3(px + int2(0, 1), 0)));
    float3 ny1 = worldFromDepth(f, uv - float2(0.0, texel.y), depth.Load(int3(px - int2(0, 1), 0)));
    float3 dx = length(px1 - p) < length(p - nx1) ? px1 - p : p - nx1;
    float3 dy = length(py1 - p) < length(p - ny1) ? py1 - p : p - ny1;
    float3 g = normalize(cross(dy, dx));
    return dot(g, n) < 0.0 ? -g : g;
}

/// How far off the surface a ray from `p` starts, growing with the distance from the camera as the
/// depth buffer's precision falls.
public float rayOffset(Frame f, float3 p)
{
    return 0.01 + length(p - f.eye.xyz) * 0.002;
}
