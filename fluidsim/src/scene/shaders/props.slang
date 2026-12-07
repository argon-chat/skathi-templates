// Scenery props. Reads: the prop meshes and their instances, the world's distance volume to stand each
// one on the ground. Writes, with a depth test, into the G-buffer and depth the ray-marched scenery left:
// albedo and cavity, normal, roughness and material, emission. HDRP rasterizes opaque meshes into the
// G-buffer before lighting; here the scenery is marched first and the meshes follow, so lighting, ambient
// occlusion and shadows see both alike. Fronds and grass are strips cut into leaflets and blades in the
// fragment shader, sway in the wind and let sunlight through from behind.

import sk.gpu;
import sk.gpu.pack;
import sk.noise;
import "../../gfx/shaders/frame.slang";
import "terrain.slang";
import "world.slang";
import "materials.slang";

static const uint PART_TRUNK = 0u;
static const uint PART_FROND = 1u;
static const uint PART_LEAF = 2u;
static const uint PART_WOOD = 3u;
static const uint PART_STONE = 4u;
static const uint PART_CAP = 5u;

struct PropVertex
{
    /// xyz: position in the prop's own space (m, y up); w: how much it sways, 0 at the root.
    float4 position;
    /// xyz: normal; w: part (trunk, frond, leaf, wood, stone, cap, stem).
    float4 normal;
    /// x: along the strip or tube 0 to 1, y: across a strip -1 to 1 or around a tube 0 to 1; z: leaf shape
    /// (0 broad, 1 grass blade).
    float4 uv;
};

struct PropInstance
{
    /// xy: ground position (x, z), z: size, w: turn about y (radians).
    float4 place;
    /// rgb: colour; w: lean (radians).
    float4 tint;
    /// x: height stretch, y: sink into the ground (m), z: a random number, w: 1 to drape over the ground.
    float4 shape;
};

struct Props
{
    StructuredBuffer<PropVertex> vertices;
    StructuredBuffer<PropInstance> instances;
};

ParameterBlock<FrameBlock> frame;
ParameterBlock<WorldBlock> world;
ParameterBlock<Props> props;

struct PropVarying
{
    float4 position : SV_Position;
    float3 world;
    float3 normal;
    float4 uv;
    float4 tint;
    float random;
};

/// The ground under `xz`: traced down through the distance volume from the top of the world.
float groundAt(float2 xz)
{
    SceneShape s = world.shape;
    float y = s.boundsMax.y;
    for (int i = 0; i < 48; i++)
    {
        float d = coarseDistance(world, float3(xz.x, y, xz.y));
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

[SkShader("vertex")]
PropVarying propVertex(uint vertex : SV_VertexID, uint instance : SV_InstanceID)
{
    Frame f = frame.view;
    PropVertex v = props.vertices[vertex];
    PropInstance inst = props.instances[instance];
    float size = inst.place.z;
    float stretch = inst.shape.x;
    float c = cos(inst.place.w);
    float s = sin(inst.place.w);

    float3 p = v.position.xyz * float3(1.0, stretch, 1.0) * size;
    p = turn(leanBy(p, inst.tint.w), c, s);
    float3 n = v.normal.xyz * float3(1.0, 1.0 / stretch, 1.0);
    n = normalize(turn(leanBy(n, inst.tint.w), c, s));

    // Wind from the sea: a slow sway of the whole plant and a faster flutter at the tips.
    float time = f.eye.w;
    float phase = inst.shape.z * 6.28;
    float flex = v.position.w;
    float sway = sin(time * 1.1 + phase) * 0.6 + sin(time * 2.3 + phase * 1.7) * 0.3;
    float flutter = sin(time * 5.5 + v.uv.x * 7.0 + phase + v.position.x * 3.0) * 0.25;
    p += float3(0.8, 0.0, 0.45) * (sway + flutter * flex) * flex * 0.06 * size;

    // Upright props stand where their root meets the ground; draped ones (roots, driftwood) follow the
    // ground under every vertex.
    float2 at = inst.place.xy;
    float2 under = inst.shape.w > 0.5 ? at + p.xz : at;
    p += float3(at.x, groundAt(under) - inst.shape.y, at.y);

    PropVarying o;
    o.position = clipOf(f, p);
    o.world = p;
    o.normal = n;
    o.uv = float4(v.uv.xyz, v.normal.w);
    o.tint = inst.tint;
    o.random = inst.shape.z;
    return o;
}

struct GBufferOut
{
    float4 albedo : SV_Target0;
    float4 normal : SV_Target1;
    float4 emission : SV_Target2;
};

[SkShader("fragment")]
GBufferOut propFragment(PropVarying v)
{
    Frame f = frame.view;
    uint part = uint(v.uv.w + 0.5);
    float3 n = normalize(v.normal);
    float3 toEye = f.eye.xyz - v.world;
    float dist = length(toEye);
    float3 albedo = v.tint.rgb;
    float roughness = 0.8;
    float cavity = 1.0;
    uint material = MATERIAL_ROCK;
    float along = v.uv.x;
    float across = abs(v.uv.y);

    if (part == PART_FROND || part == PART_LEAF)
    {
        if (part == PART_FROND)
        {
            // Leaflets either side of the midrib, slanting toward the tip, ragged where they end.
            float row = along * 46.0 + across * 3.0;
            float leaflet = frac(row);
            float cut = hash(floor(row) + v.random * 91.0);
            float reach = (1.0 - along * 0.7) * (0.72 + 0.28 * cut);
            bool rib = across < 0.07;
            if (!rib && (leaflet < 0.28 || across > reach))
                discard;
            albedo *= lerp(0.7, 1.1, along) * (rib ? 0.75 : 1.0) * (0.9 + 0.2 * cut);
            cavity = lerp(0.5, 1.0, saturate(along * 2.0));
        }
        else
        {
            if (v.uv.z > 0.5 && across > 1.0 - along)
                discard;
            albedo *= lerp(0.55, 1.1, along);
            cavity = lerp(0.45, 1.0, along);
        }
        if (dot(n, toEye) < 0.0)
            n = -n;
        roughness = 0.5;
        material = MATERIAL_FOLIAGE;
    }
    else if (part == PART_TRUNK)
    {
        // Rings left by fallen fronds, with fibre between them.
        float rings = frac(along * 30.0 + Perlin.at(float2(v.uv.y * 6.0, along * 4.0)) * 0.3);
        albedo = float3(0.3, 0.25, 0.19) * (0.7 + 0.45 * smoothstep(0.15, 0.6, rings)) * (0.85 + 0.3 * Perlin.at(v.world.xz * 20.0));
        cavity = 0.6 + 0.4 * smoothstep(0.0, 0.3, rings);
        roughness = 0.9;
    }
    else if (part == PART_WOOD)
    {
        // Weathered wood: grain along the length, cracks in it.
        float grain = Perlin.at(float2(along * 3.0, v.uv.y * 40.0)) * 0.5 + 0.5;
        float split = smoothstep(0.05, 0.0, abs(frac(v.uv.y * 9.0 + grain * 0.5) - 0.5) - 0.42);
        albedo *= (0.75 + 0.4 * grain) * (1.0 - split * 0.5);
        cavity = 1.0 - split * 0.6;
        roughness = 0.85;
    }
    else if (part == PART_STONE)
    {
        float large = fbm<Perlin>(v.world * 2.2, 3.0) * 0.5 + 0.5;
        float fine = fbm<Perlin>(v.world * 11.0, 3.0) * 0.5 + 0.5;
        albedo *= (0.65 + 0.5 * large) * (0.85 + 0.3 * fine);
        cavity = 0.55 + 0.45 * fine;
        n = bumpNormal(v.world, n, dist * f.viewport.w * 1.5, 0.7);
        roughness = 0.85;
    }
    else if (part == PART_CAP)
    {
        float spots = smoothstep(0.32, 0.2, worley(v.world * 60.0).f1) * step(0.0, n.y);
        albedo = lerp(albedo, float3(0.85, 0.82, 0.72), spots * 0.7);
        if (n.y < 0.0)
            albedo = float3(0.7, 0.62, 0.5);
        roughness = 0.45;
    }
    else
    {
        albedo = float3(0.78, 0.74, 0.64);
        roughness = 0.6;
    }

    GBufferOut o;
    o.albedo = float4(albedo, cavity);
    o.normal = float4(encodeOctahedral(n), roughness, float(material));
    o.emission = float4(0.0, 0.0, 0.0, 1.0);
    return o;
}
