// What the scene passes share besides the frame constants: the world's shape and baked distance
// volume, the look of its materials and fluid, and the fluid's height per grid column. Bound as
// `ParameterBlock<WorldBlock> world;` in every scene and fluid pass.

module world;

import "terrain.slang";

public static const uint MATERIAL_GROUND = 1u;
public static const uint MATERIAL_ROCK = 2u;
public static const uint MATERIAL_OBSTACLE = 3u;
public static const uint MATERIAL_FAR_WATER = 4u;

public struct SceneLook
{
    /// xyz: world position of grid node (0, 0, 0); w: cell size (m).
    public float4 domain;
    /// Grid nodes x, y, z; w: style (0 water, 1 slime, 2 lava).
    public uint4 grid;
    /// rgb: main rock albedo; w: roughness.
    public float4 rock;
    /// rgb: second rock albedo (strata, lichen, ash); w: how much of it.
    public float4 rockAccent;
    /// rgb: floor albedo; w: roughness.
    public float4 bed;
    /// rgb: glow of hot cracks (cd/m²); w: how much of the ground cracks.
    public float4 cracks;
    /// rgb: the fluid's absorption (1/m); w: its index of refraction.
    public float4 absorption;
    /// rgb: the fluid's colour where scattering dominates (slime, foam tint); w: scattering amount.
    public float4 scatter;
    /// x: caustics intensity, y: caustics scale (1/m), z: wet darkening, w: specular roughness of the fluid.
    public float4 water;
    /// x: foam amount, y: foam brightness, z: subsurface glow, w: refraction strength.
    public float4 foam;
    /// x: lava glow (cd/m² at temperature 1), y: crust darkness, z: crust noise scale, w: lava temperature curve.
    public float4 lava;
    /// rgb: highlight tint for slime gloss; w: clearcoat strength.
    public float4 gloss;
};

public struct WorldBlock
{
    public ConstantBuffer<SceneShape> shape;
    public ConstantBuffer<SceneLook> look;
    public Texture3D<float> sdf;
    public SamplerState linear;
    /// Per grid column: y = the highest fluid particle (cells × 256), -1 where there is none.
    public StructuredBuffer<int2> columns;
};

/// The baked distance where the volume covers `p`, the analytic ground beyond it.
public float coarseDistance(WorldBlock w, float3 p)
{
    SceneShape s = w.shape;
    float d;
    if (insideVolume(s, p, 0.02))
        d = w.sdf.SampleLevel(w.linear, volumeUvw(s, p), 0.0);
    else
        d = (p.y - groundHeight(s, p.xz, 3.0)) * 0.55;
    return min(d, obstacleDistance(s, p));
}

/// The fluid's surface height (world y) above `xz`, or a large negative number where there is none.
public float fluidTop(WorldBlock w, float2 xz)
{
    SceneLook l = w.look;
    float2 c = (xz - l.domain.xz) / l.domain.w;
    int2 cell = int2(floor(c));
    if (any(cell < int2(0)) || any(cell >= int2(l.grid.xz)))
        return -1e4;
    float best = -1e4;
    float total = 0.0;
    float weight = 0.0;
    for (int dz = -1; dz <= 1; dz++)
        for (int dx = -1; dx <= 1; dx++)
        {
            int2 q = clamp(cell + int2(dx, dz), int2(0), int2(l.grid.xz) - 1);
            int top = w.columns[uint(q.y) * l.grid.x + uint(q.x)].y;
            if (top < 0)
                continue;
            float y = l.domain.y + float(top) / 256.0 * l.domain.w;
            best = max(best, y);
            total += y;
            weight += 1.0;
        }
    if (weight < 1.0)
        return -1e4;
    return lerp(total / weight, best, 0.3) + l.domain.w * 0.35;
}
