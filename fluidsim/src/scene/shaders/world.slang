// What the scene passes share besides the frame constants: the world's shape, its collision volume and
// height field, the look of its materials and fluid, and the fluid's height per grid column. Bound as
// `ParameterBlock<WorldBlock> world;` in every scene and fluid pass.

module world;

import sk.color;
import sk.gpu;
import "terrain.slang";

public static const uint MATERIAL_GROUND = 1u;
public static const uint MATERIAL_ROCK = 2u;
public static const uint MATERIAL_OBSTACLE = 3u;
public static const uint MATERIAL_FAR_WATER = 4u;
public static const uint MATERIAL_FOLIAGE = 5u;
public static const uint MATERIAL_WOOD = 6u;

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
    /// x: world x of the wave paddle's face (-1e4 without one); the domain behind it is open sea.
    public float4 waves;
    /// x, y: world heights between which rock turns to its low layer; z: cover on rock tops; w: floor
    /// settled in hollows on rocks.
    public float4 rockLayers;
    /// x: gravel on the ground; y: height above which the ground turns to cover; z: how much does.
    public float4 groundLayers;
    /// Tile size (m) of the surface slots: rock, low rock, floor, gravel; then cover, bark, leaf.
    public float4 tiles;
    public float4 moreTiles;
};

public static const float SURFACE_ROCK = 0.0;
public static const float SURFACE_ROCK_LOW = 1.0;
public static const float SURFACE_FLOOR = 2.0;
public static const float SURFACE_GRAVEL = 3.0;
public static const float SURFACE_COVER = 4.0;
public static const float SURFACE_BARK = 5.0;
public static const float SURFACE_LEAF = 6.0;

public struct WorldBlock
{
    public ConstantBuffer<SceneShape> shape;
    public ConstantBuffer<SceneLook> look;
    public Texture3D<float> sdf;
    /// The land's height (world y), r32float.
    [SkUnfilterable] public Texture2D<float> heights;
    /// 1 where the open sea is drawn: below sea level and connected to the open water outside the
    /// simulated domain, so hollows inland stay dry.
    public Texture2D<float> sea;
    public SamplerState linear;
    /// Per grid column: y = the highest fluid particle (cells × 256, -1 where there is none), z = its
    /// hottest particle (temperature × 1000).
    public StructuredBuffer<int4> columns;
    /// One layer per surface slot: rgb albedo (sRGB) and height; normal xy, roughness, occlusion.
    public Texture2DArray<float4> surfaceColour;
    public Texture2DArray<float4> surfaceDetail;
    public SamplerState surfaceSampler;
};

/// The land's height under world `xz`, bilinear.
public float groundHeight(WorldBlock w, float2 xz)
{
    SceneShape s = w.shape;
    float n = s.heights.w;
    float2 g = (xz - s.heights.xy) / s.heights.z * (n - 1.0) + (n - 1.0) * 0.5;
    int2 i = int2(floor(g));
    float2 t = g - float2(i);
    int2 hi = int2(int(n) - 1);
    float a = w.heights.Load(int3(clamp(i, int2(0), hi), 0));
    float b = w.heights.Load(int3(clamp(i + int2(1, 0), int2(0), hi), 0));
    float c = w.heights.Load(int3(clamp(i + int2(0, 1), int2(0), hi), 0));
    float d = w.heights.Load(int3(clamp(i + int2(1, 1), int2(0), hi), 0));
    return lerp(lerp(a, b, t.x), lerp(c, d, t.x), t.y);
}

/// How much of the open sea covers `xz`, 0 to 1.
public float seaCover(WorldBlock w, float2 xz)
{
    SceneShape s = w.shape;
    float2 uv = (xz - s.heights.xy) / s.heights.z * (s.heights.w - 1.0) / s.heights.w + 0.5;
    return w.sea.SampleLevel(w.linear, uv, 0.0);
}

/// The baked distance where the collision volume covers `p`, the height field beyond it.
public float coarseDistance(WorldBlock w, float3 p)
{
    SceneShape s = w.shape;
    float d;
    if (insideVolume(s, p, 0.02))
        d = w.sdf.SampleLevel(w.linear, volumeUvw(s, p), 0.0);
    else
        d = (p.y - groundHeight(w, p.xz)) * 0.55;
    return min(d, obstacleDistance(s, p));
}

/// Luminance (cd/m²) of lava at temperature `t` (0 to 1): a blackbody from 750 K, a dull red, to 2200 K,
/// yellow-white, with radiance rising as the fourth power of the temperature, scaled by the look's glow.
public float3 lavaRadiance(SceneLook look, float t)
{
    float kelvin = 750.0 + 1450.0 * saturate(t);
    float3 colour = pow(kelvinToSrgb(kelvin), float3(2.2));
    float power = pow(kelvin / 2200.0, 4.0);
    return colour * power * look.lava.x * step(0.02, t);
}

/// Light (lux) lava in the columns around `p` throws onto a surface with normal `n`: the glowing surface
/// sampled on a disc of 2.4 m, each sample an emitting patch facing up.
public float3 lavaIlluminance(WorldBlock w, float3 p, float3 n)
{
    SceneLook l = w.look;
    float3 sum = float3(0.0);
    const int samples = 16;
    const float reach = 2.4;
    float patch = 3.14159 * reach * reach / float(samples);
    for (int i = 0; i < samples; i++)
    {
        float a = float(i) * 2.39996;
        float r = sqrt((float(i) + 0.5) / float(samples)) * reach;
        float2 xz = p.xz + float2(cos(a), sin(a)) * r;
        int2 c = int2(floor((xz - l.domain.xz) / l.domain.w));
        if (any(c < int2(0)) || any(c >= int2(l.grid.xz)))
            continue;
        int4 column = w.columns[uint(c.y) * l.grid.x + uint(c.x)];
        if (column.y < 0 || column.z <= 0)
            continue;
        float3 q = float3(xz.x, l.domain.y + float(column.y) / 256.0 * l.domain.w, xz.y);
        float3 d = q - p;
        float dist2 = max(dot(d, d), 0.09);
        float3 dir = d * rsqrt(dist2);
        float facing = saturate(dot(n, dir)) * saturate(0.35 - dir.y);
        sum += lavaRadiance(l, float(column.z) / 1000.0) * patch * facing / dist2;
    }
    return sum;
}

/// How high the fluid reached lately above `xz` (world y), sinking as the surface dries; a large negative
/// number outside the domain. Smoothed over the neighbouring columns.
public float wetLine(WorldBlock w, float2 xz)
{
    SceneLook l = w.look;
    float2 c = (xz - l.domain.xz) / l.domain.w - 0.5;
    int2 cell = int2(floor(c));
    if (any(cell < int2(-1)) || any(cell >= int2(l.grid.xz)))
        return -1e4;
    float2 f = c - float2(cell);
    float sum = 0.0;
    for (int i = 0; i < 4; i++)
    {
        int2 q = clamp(cell + int2(i & 1, i >> 1), int2(0), int2(l.grid.xz) - 1);
        float y = l.domain.y + float(max(w.columns[uint(q.y) * l.grid.x + uint(q.x)].w, 0)) / 256.0 * l.domain.w;
        float wx = (i & 1) != 0 ? f.x : 1.0 - f.x;
        float wz = (i >> 1) != 0 ? f.y : 1.0 - f.y;
        sum += y * wx * wz;
    }
    return sum + l.domain.w * 0.5;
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
