// The world's shape as the page's passes and the simulation see it: the box the baked collision volume
// covers (the redistanced field of field.slang), the height field that runs on beyond it, the sea level,
// and the obstacles the user drops, which are spheres added at run time.

module terrain;

public static const int MAX_OBSTACLES = 8;

public struct SceneShape
{
    /// xyz: lower corner of the collision volume (world); w: style (0 water, 1 slime, 2 lava).
    public float4 boundsMin;
    /// xyz: upper corner of the collision volume; w: seed.
    public float4 boundsMax;
    /// xy: the height field's centre (world x, z), z: its extent (m), w: samples on a side.
    public float4 heights;
    /// x: sea level (world y), -1e4 without a sea.
    public float4 sea;
    /// xyz: centre, w: radius of each dropped obstacle (spheres).
    public float4 obstacles[MAX_OBSTACLES];
    /// y: obstacle count.
    public uint4 counts;
};

/// Distance to the dropped obstacles.
public float obstacleDistance(SceneShape s, float3 p)
{
    float d = 1e5;
    for (uint i = 0u; i < s.counts.y; i++)
        d = min(d, length(p - s.obstacles[i].xyz) - s.obstacles[i].w);
    return d;
}

/// The baked part of the world where the volume does not reach: the floor of its box, which nothing the
/// simulation moves ever leaves.
public float terrainDistance(SceneShape s, float3 p, float octaves)
{
    return p.y - s.boundsMin.y;
}

/// The collision volume's texture coordinates of a world position.
public float3 volumeUvw(SceneShape s, float3 p)
{
    return (p - s.boundsMin.xyz) / (s.boundsMax.xyz - s.boundsMin.xyz);
}

public bool insideVolume(SceneShape s, float3 p, float margin)
{
    return all(p > s.boundsMin.xyz + margin) && all(p < s.boundsMax.xyz - margin);
}

/// The height field's texture coordinates of a world (x, z).
public float2 heightUv(SceneShape s, float2 xz)
{
    float n = s.heights.w;
    return ((xz - s.heights.xy) / s.heights.z * (n - 1.0) + (n - 1.0) * 0.5 + 0.5) / n;
}
