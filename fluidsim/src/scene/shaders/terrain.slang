// The solid world as a signed distance in metres (negative inside rock): a basin carved into a
// height field, rocks as displaced ellipsoids blended into it, and the obstacles the user drops. The
// simulation, the SDF bake and the renderer all evaluate this one function, so what the fluid hits
// is what the eye sees.

module terrain;

import sk.noise;

public static const int MAX_ROCKS = 16;
public static const int MAX_OBSTACLES = 8;

public struct SceneShape
{
    /// xyz: lower corner of the baked volume (world); w: style (0 water, 1 slime, 2 lava).
    public float4 boundsMin;
    /// xyz: upper corner of the baked volume; w: noise seed.
    public float4 boundsMax;
    /// x: floor height, y: rim height, z: rim softness (m), w: noise amplitude (m).
    public float4 bed;
    /// xy: basin centre (x, z); zw: basin half size (x, z).
    public float4 basin;
    /// x: where the shelf starts (x), y: shelf slope, z: noise scale (1/m), w: far drop radius.
    public float4 shelf;
    /// x: sea level of the far water (water style), y: far drop depth, z: basin corner radius, w: how far the
    /// -x side opens to the sea (0 closed, 1 open).
    public float4 far;
    /// xyz: centre, w: radius of each rock.
    public float4 rocks[MAX_ROCKS];
    /// xyz: ellipsoid scale, w: surface displacement (m).
    public float4 rockShape[MAX_ROCKS];
    /// xyz: centre, w: radius of each dropped obstacle (spheres).
    public float4 obstacles[MAX_OBSTACLES];
    /// x: rock count, y: obstacle count.
    public uint4 counts;
};

float smin(float a, float b, float k)
{
    float h = saturate(0.5 + 0.5 * (b - a) / k);
    return lerp(b, a, h) - k * h * (1.0 - h);
}

float roundedBox2(float2 p, float2 half, float r)
{
    float2 q = abs(p) - half + r;
    return length(max(q, float2(0.0))) + min(max(q.x, q.y), 0.0) - r;
}

/// Ground height at (x, z), with `octaves` of noise.
public float groundHeight(SceneShape s, float2 xz, float octaves)
{
    float2 rel = xz - s.basin.xy;
    float d = roundedBox2(rel, s.basin.zw, s.far.z);
    float rim = smoothstep(-s.bed.z, s.bed.z * 0.6, d);
    // A cove opens its -x side to the sea: the rim there sinks to the floor.
    float mouth = s.far.w * smoothstep(0.1, -0.7, rel.x / max(s.basin.z, 0.1)) * smoothstep(0.85, 0.45, abs(rel.y) / max(s.basin.w, 0.1));
    float h = lerp(s.bed.x, lerp(s.bed.y, s.bed.x - 0.4, mouth), rim);
    float shelf = max(xz.x - s.shelf.x, 0.0) * s.shelf.y;
    h += shelf * (1.0 - rim);
    float2 q = xz * s.shelf.z + s.boundsMax.w * 17.0;
    float n = fbm<Perlin>(q, octaves);
    h += n * s.bed.w * (0.35 + 0.65 * rim);
    // Beyond the cove the land falls away to the far plain or sea.
    float out = length(rel / max(s.basin.zw, float2(0.1))) - s.shelf.w;
    h -= smoothstep(0.0, 1.2, out) * s.far.y;
    return max(h, distantLand(s, xz));
}

/// Islands or hills far out, so the horizon has silhouettes: placed by the seed, 120 to 300 m away.
public float distantLand(SceneShape s, float2 xz)
{
    float r2 = dot(xz, xz);
    if (r2 < 80.0 * 80.0)
        return -1e4;
    float best = -1e4;
    for (int i = 0; i < 5; i++)
    {
        float a = s.boundsMax.w * 1.7 + float(i) * 1.9 + sin(float(i) * 3.1) * 0.6;
        float dist = 130.0 + 35.0 * float(i) + 20.0 * sin(float(i) * 5.3 + s.boundsMax.w);
        float2 c = float2(cos(a), sin(a)) * dist;
        float radius = 28.0 + 14.0 * frac(sin(float(i) * 12.9 + s.boundsMax.w) * 43758.5);
        float k = length(xz - c) / radius;
        if (k > 1.6)
            continue;
        float ridge = fbm<Perlin>((xz - c) * 0.035 + float(i) * 7.0, 4.0);
        float height = (9.0 + 9.0 * frac(float(i) * 0.618 + s.boundsMax.w * 0.1)) * (1.0 + ridge * 0.6);
        best = max(best, s.bed.x - s.far.y - 1.0 + (height + s.far.y) * pow(saturate(1.0 - k * k), 1.4));
    }
    return best;
}

float ellipsoid(float3 p, float3 r)
{
    float k0 = length(p / r);
    float k1 = length(p / (r * r));
    return k0 * (k0 - 1.0) / max(k1, 1e-5);
}

/// Distance to the rocks alone; `octaves` of displacement (0 for a smooth bound).
public float rockDistance(SceneShape s, float3 p, float octaves)
{
    float d = 1e5;
    float disp = 0.0;
    for (uint i = 0u; i < s.counts.x; i++)
    {
        float4 r = s.rocks[i];
        float4 shape = s.rockShape[i];
        float e = ellipsoid(p - r.xyz, shape.xyz * r.w);
        disp = max(disp, shape.w * saturate(1.0 - e / (r.w + 0.5)));
        d = smin(d, e, 0.25);
    }
    if (octaves > 0.0 && disp > 0.0 && d < disp * 2.0 + 0.2)
    {
        // Broad creases cut the blob into faces, finer noise roughens them, and thin strata band them.
        float3 q = p * 0.9 + s.boundsMax.w * 7.0;
        float creases = abs(Simplex.at(q * 0.8));
        float n = fbm<Simplex>(q * 1.6, octaves, 2.2, 0.45);
        float strata = sin(p.y * 11.0 + n * 2.0) * 0.5 + 0.5;
        d += (creases * 0.9 - 0.25 + n * 0.45 + strata * 0.1) * disp;
    }
    return d;
}

/// Distance to the dropped obstacles.
public float obstacleDistance(SceneShape s, float3 p)
{
    float d = 1e5;
    for (uint i = 0u; i < s.counts.y; i++)
        d = min(d, length(p - s.obstacles[i].xyz) - s.obstacles[i].w);
    return d;
}

/// The baked part of the world: ground and rocks, without obstacles.
public float terrainDistance(SceneShape s, float3 p, float octaves)
{
    float ground = (p.y - groundHeight(s, p.xz, max(octaves, 2.0))) * 0.62;
    if (s.counts.x == 0u)
        return ground;
    return smin(ground, rockDistance(s, p, octaves), 0.35);
}

public float sceneDistance(SceneShape s, float3 p, float octaves)
{
    return min(terrainDistance(s, p, octaves), obstacleDistance(s, p));
}

/// The baked volume's texture coordinates of a world position.
public float3 volumeUvw(SceneShape s, float3 p)
{
    return (p - s.boundsMin.xyz) / (s.boundsMax.xyz - s.boundsMin.xyz);
}

public bool insideVolume(SceneShape s, float3 p, float margin)
{
    return all(p > s.boundsMin.xyz + margin) && all(p < s.boundsMax.xyz - margin);
}
