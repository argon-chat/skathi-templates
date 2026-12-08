// Where a prop's vertex stands in the world: its mesh in the prop's own space, sized, leaned, turned,
// swayed by the wind and stood on the ground. Shared by the props pass, which draws them, and by
// prop-pose.slang, which poses them once for the ray-traced scene.

module prop_shape;

import "terrain.slang";
import "world.slang";

public static const uint PART_FROND = 1u;
public static const uint PART_LEAF = 2u;

public struct PropVertex
{
    /// xyz: position in the prop's own space (m, y up); w: how much it sways, 0 at the root.
    public float4 position;
    /// xyz: normal; w: part (trunk, frond, leaf, wood, stone, cap, stem).
    public float4 normal;
    /// x: along the strip or tube 0 to 1, y: across a strip -1 to 1 or around a tube 0 to 1; z: leaf shape
    /// (0 broad, 1 grass blade); w: a random number per leaf, for its shade and flutter.
    public float4 uv;
};

public struct PropInstance
{
    /// xy: ground position (x, z), z: size, w: turn about y (radians).
    public float4 place;
    /// rgb: colour; w: lean (radians).
    public float4 tint;
    /// x: height stretch, y: sink into the ground (m), z: a random number, w: 1 to drape over the ground.
    public float4 shape;
};

/// The ground under `xz`: traced down through the distance volume from the top of the world.
public float groundAt(WorldBlock w, float2 xz)
{
    SceneShape s = w.shape;
    float y = s.boundsMax.y;
    for (int i = 0; i < 48; i++)
    {
        float d = coarseDistance(w, float3(xz.x, y, xz.y));
        if (d < 0.01)
            break;
        y -= max(d, 0.01);
    }
    return y;
}

float3 turn(float3 v, float c, float s)
{
    return float3(c * v.x + s * v.z, v.y, -s * v.x + c * v.z);
}

float3 leanBy(float3 v, float a)
{
    float c = cos(a);
    float s = sin(a);
    return float3(v.x * c + v.y * s, -v.x * s + v.y * c, v.z);
}

/// A prop vertex in the world at `time` (s): sized, leaned, turned, swayed by the wind and stood on the ground.
public float3 placeVertex(WorldBlock w, PropVertex v, PropInstance inst, float time, out float3 n)
{
    float size = inst.place.z;
    float stretch = inst.shape.x;
    float c = cos(inst.place.w);
    float s = sin(inst.place.w);

    float3 p = v.position.xyz * float3(1.0, stretch, 1.0) * size;
    p = turn(leanBy(p, inst.tint.w), c, s);
    n = v.normal.xyz * float3(1.0, 1.0 / stretch, 1.0);
    n = normalize(turn(leanBy(n, inst.tint.w), c, s));

    // Wind from the sea: a slow sway of the whole plant, gusts that travel across the scene, and a fast
    // flutter of each leaf about its own phase.
    float phase = inst.shape.z * 6.28;
    float flex = v.position.w;
    float gust = sin(time * 0.7 - dot(inst.place.xy, float2(0.35, 0.2))) * 0.5 + 0.5;
    float sway = (sin(time * 1.1 + phase) * 0.6 + sin(time * 2.3 + phase * 1.7) * 0.3) * (0.6 + 0.8 * gust);
    float leaf = v.uv.w * 6.28;
    float flutter = sin(time * 7.0 + leaf + v.uv.x * 5.0) * (0.15 + 0.35 * gust);
    p += float3(0.8, 0.0, 0.45) * sway * flex * 0.06 * size;
    uint part = uint(v.normal.w + 0.5);
    if (part == PART_FROND || part == PART_LEAF)
        p += n * flutter * flex * flex * 0.025 * size;

    // Upright props stand where their root meets the ground; draped ones (roots, driftwood) follow the
    // ground under every vertex.
    float2 at = inst.place.xy;
    float2 under = inst.shape.w > 0.5 ? at + p.xz : at;
    p += float3(at.x, groundAt(w, under) - inst.shape.y, at.y);
    return p;
}
