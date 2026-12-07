// The solid world as an implicit field in metres (negative inside): the eroded height field of the land
// and sea floor, and the rocks standing on it. The scene worker samples it to extract the scenery's
// meshes, to bake the collision volume the fluid and the props read, and to bake each vertex's normal,
// occlusion and material, so what is drawn, what the fluid hits and what shades it are one surface.
//
// A rock is a faceted polytope: the intersection of a few dozen half-spaces whose planes are tangent to
// an ellipsoid at random directions, some cut deeper than others, rounded only where the ellipsoid itself
// is smaller. On top of that, per kind: weathering creases (ridged noise), fracture cracks along the edges
// of 3D Voronoi cells, bedding planes that weather back into ledges with sharp lips (layered rock), and
// columnar joints (basalt). None of it has to be a true distance: the meshes come from the zero set, and
// the collision volume is redistanced after sampling.

module field;

import sk.noise;

public static const uint ROCK_BOULDER = 0u;
public static const uint ROCK_LAYERED = 1u;
public static const uint ROCK_BASALT = 2u;

public struct RockInstance
{
    /// xyz: centre (world); w: bounding radius, displacement included.
    public float4 centre;
    /// xyz: the ellipsoid's radii along the rock's own axes; w: seed.
    public float4 radii;
    /// The rock's rotation, a unit quaternion (x, y, z, w).
    public float4 rotation;
    /// x: kind, y: weathering (displacement over the smallest radius), z: cracks (0 none, 1 many), w: bed
    /// thickness (m, layered rock).
    public float4 kind;
};

public struct FieldInfo
{
    /// xy: the height field's centre (world x, z), z: its extent (m), w: samples on a side.
    public float4 heights;
    /// x: sea level (world y), y: rock count, z: seed, w: how far rocks blend into the ground (m).
    public float4 world;
};

public struct FieldBlock
{
    public ConstantBuffer<FieldInfo> info;
    public StructuredBuffer<float> heights;
    public StructuredBuffer<RockInstance> rocks;
};

float heightTexel(FieldBlock f, int2 i)
{
    int n = int(f.info.heights.w);
    int2 c = clamp(i, int2(0), int2(n - 1));
    return f.heights[uint(c.y * n + c.x)];
}

float catmullRom(float a, float b, float c, float d, float t)
{
    return b + 0.5 * t * (c - a + t * (2.0 * a - 5.0 * b + 4.0 * c - d + t * (3.0 * (b - c) + d - a)));
}

/// The ground's height at world `xz`: a Catmull-Rom spline through the height field, so the slopes of the
/// sea floor and the beach are smooth rather than faceted at the field's spacing.
public float groundHeight(FieldBlock f, float2 xz)
{
    float n = f.info.heights.w;
    float spacing = f.info.heights.z / (n - 1.0);
    float2 g = (xz - f.info.heights.xy) / spacing + (n - 1.0) * 0.5;
    int2 i = int2(floor(g));
    float2 t = g - float2(i);
    float rows[4];
    [ForceUnroll]
    for (int r = 0; r < 4; r++)
    {
        int z = i.y + r - 1;
        rows[r] = catmullRom(heightTexel(f, int2(i.x - 1, z)), heightTexel(f, int2(i.x, z)), heightTexel(f, int2(i.x + 1, z)),
            heightTexel(f, int2(i.x + 2, z)), t.x);
    }
    return catmullRom(rows[0], rows[1], rows[2], rows[3], t.y);
}

/// The ground's field: height above it, scaled by its slope so it reads as a distance on steep ground too.
public float groundField(FieldBlock f, float3 p)
{
    const float e = 0.08;
    float h = groundHeight(f, p.xz);
    float hx = groundHeight(f, p.xz + float2(e, 0.0));
    float hz = groundHeight(f, p.xz + float2(0.0, e));
    float2 slope = float2(hx - h, hz - h) / e;
    return (p.y - h) * rsqrt(1.0 + dot(slope, slope));
}

float3 rotateInverse(float4 q, float3 v)
{
    float3 u = -q.xyz;
    float3 t = 2.0 * cross(u, v);
    return v + q.w * t + cross(u, t);
}

float3 sphereDirection(uint seed, uint k)
{
    uint3 h = pcg3d(uint3(seed, k, 0x9e37u));
    float z = float(h.x) / 4294967295.0 * 2.0 - 1.0;
    float a = float(h.y) / 4294967295.0 * 6.2831853;
    float r = sqrt(max(1.0 - z * z, 0.0));
    return float3(cos(a) * r, z, sin(a) * r);
}

float ellipsoid(float3 p, float3 r)
{
    float k0 = length(p / r);
    float k1 = length(p / (r * r));
    return k0 * (k0 - 1.0) / max(k1, 1e-5);
}

float smax(float a, float b, float k)
{
    float h = saturate(0.5 - 0.5 * (b - a) / k);
    return lerp(b, a, h) + k * h * (1.0 - h);
}

/// One rock's field, in metres, without the cheap bound test.
public float rockField(RockInstance r, float3 p)
{
    float3 q = rotateInverse(r.rotation, p - r.centre.xyz);
    float3 radii = r.radii.xyz;
    uint seed = asuint(r.radii.w);
    uint kind = uint(r.kind.x + 0.5);
    float small = min(radii.x, min(radii.y, radii.z));

    float3 o = float3(float(seed & 1023u), float((seed >> 10u) & 1023u), float((seed >> 20u) & 1023u)) * 0.37;
    float3 local = q / small;
    float weathering = r.kind.y;
    // The faces bow and twist a little, so no two are flat in the same way.
    float3 bend = float3(Simplex.at(local * 0.45 + o), Simplex.at(local * 0.45 + o + 31.7), Simplex.at(local * 0.45 + o + 63.1));
    float3 w = q + bend * small * (0.06 + 0.25 * weathering);

    // Facets: planes tangent to the ellipsoid, cut in by different amounts so the faces differ in size;
    // their edges worn round over a few centimetres.
    uint planes = kind == ROCK_BASALT ? 12u : 16u;
    float d = ellipsoid(w, radii * 1.1);
    float wear = small * (0.04 + 0.12 * weathering);
    for (uint k = 0u; k < planes; k++)
    {
        float3 n = sphereDirection(seed, k);
        float support = length(radii * n);
        float cut = float(pcg(uint2(seed, k + 101u))) / 4294967295.0;
        d = smax(d, dot(w, n) - support * (0.72 + 0.28 * cut * cut), wear);
    }
    if (d > 0.2 * small + 0.1)
        return d;

    // Weathering: broad hollows and swells, and a fine pitting where the surface flakes.
    float swell = fbm<Simplex>(local * 0.9 + o, 3.0, 2.0, 0.5);
    float pits = fbm<Simplex>(local * 5.0 + o * 2.3, 3.0, 2.1, 0.5);
    d += small * weathering * (swell * 0.22 + pits * 0.05);

    if (kind == ROCK_LAYERED && r.kind.w > 0.0)
    {
        // Bedding: each bed's upper part weathers back behind the lip of the bed above, so the rock
        // shows sharp ledges and shallow overhangs along its strata.
        float3 tilt = normalize(float3(sin(o.x) * 0.2, 1.0, cos(o.z) * 0.2));
        float s = dot(p - r.centre.xyz, tilt) / r.kind.w + Simplex.at(p * 0.5 + o) * 0.45;
        float bed = floor(s);
        float f = frac(s);
        float h = hash(float2(bed, float(seed & 4095u)));
        float soft = smoothstep(0.25, 0.6, h);
        float start = 0.45 + 0.3 * h;
        float recess = smoothstep(start, start + 0.06, f) * (1.0 - smoothstep(0.97, 1.0, f));
        float undercut = smoothstep(start, 0.97, f);
        d += r.kind.w * soft * (0.08 + 0.22 * h) * (recess + 0.4 * undercut) * saturate(1.0 + d / (r.kind.w * 1.5));
    }
    if (kind == ROCK_BASALT)
    {
        // Columnar joints: vertical cracks along the cells of a 2D Voronoi, horizontal joints across.
        Cell c = worley(q.xz / (small * 0.55) + o.xy);
        float edge = (c.f2 - c.f1) * 0.5 * small * 0.55;
        float joint = abs(frac(q.y / (small * 0.7) + float(c.id & 255u) / 255.0) - 0.5) * small * 0.7;
        float crack = min(edge - 0.018, joint - 0.012);
        d = max(d, min(-crack, d + small * 0.35));
    }
    if (r.kind.z > 0.0)
    {
        // Fractures: a few cracks along the faces of large 3D Voronoi cells, cut in from the surface and
        // opening wider at it.
        float scale = small * (2.2 - 0.9 * r.kind.z);
        Cell3 c = worley(q / scale + o);
        float edge = (c.f2 - c.f1) * 0.5 * scale;
        float width = (0.006 + 0.012 * r.kind.z) * (1.0 + saturate(1.0 + d / (small * 0.15)));
        float depth = small * 0.3 * r.kind.z;
        d = max(d, min(width - edge, d + depth));
    }
    return d;
}

float smin(float a, float b, float k)
{
    float h = saturate(0.5 + 0.5 * (b - a) / k);
    return lerp(b, a, h) - k * h * (1.0 - h);
}

/// The world's field at `p` and which part is nearest: 0 the ground, 1 + i rock i.
public float sceneField(FieldBlock f, float3 p, out uint part)
{
    float ground = groundField(f, p);
    float rock = 1e5;
    part = 0u;
    uint count = uint(f.info.world.y);
    for (uint i = 0u; i < count; i++)
    {
        RockInstance r = f.rocks[i];
        float3 d = p - r.centre.xyz;
        float bound = length(d) - r.centre.w;
        if (bound > 0.3)
        {
            rock = min(rock, bound);
            continue;
        }
        float v = rockField(r, p);
        if (v < rock)
        {
            rock = v;
            part = i + 1u;
        }
    }
    if (ground < rock)
        part = 0u;
    return smin(ground, rock, f.info.world.w);
}

public float sceneField(FieldBlock f, float3 p)
{
    uint part;
    return sceneField(f, p, part);
}
