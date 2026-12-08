// Scenery props. Reads: the prop meshes and their instances, the world's distance volume to stand each
// one on the ground. Writes, with a depth test, into the G-buffer and depth the ray-marched scenery left:
// albedo and cavity, normal, roughness and material, emission. HDRP rasterizes opaque meshes into the
// G-buffer before lighting; here the scenery is marched first and the meshes follow, so lighting, ambient
// occlusion and shadows see both alike. Every leaflet of a frond and every leaf is its own folded strip
// of geometry with its own shade; plants sway in gusts, leaves flutter, and sunlight comes through them
// from behind. `propShadowVertex` draws the same meshes into the sun's shadow map.

import sk.gpu;
import sk.gpu.pack;
import sk.noise;
import "../../gfx/shaders/frame.slang";
import "terrain.slang";
import "world.slang";
import "gbuffer.slang";

static const uint PART_TRUNK = 0u;
static const uint PART_FROND = 1u;
static const uint PART_LEAF = 2u;
static const uint PART_WOOD = 3u;
static const uint PART_STONE = 4u;
static const uint PART_CAP = 5u;
static const uint PART_NUT = 7u;

struct PropVertex
{
    /// xyz: position in the prop's own space (m, y up); w: how much it sways, 0 at the root.
    float4 position;
    /// xyz: normal; w: part (trunk, frond, leaf, wood, stone, cap, stem).
    float4 normal;
    /// x: along the strip or tube 0 to 1, y: across a strip -1 to 1 or around a tube 0 to 1; z: leaf shape
    /// (0 broad, 1 grass blade); w: a random number per leaf, for its shade and flutter.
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
    /// Where the vertex was last frame, for its motion.
    float3 before;
    float3 normal;
    float4 uv;
    float4 tint;
    float random;
    float leaf;
};

/// The shading normal with relief from gradient noise, fading each octave out once a pixel covers it.
float3 bumpNormal(float3 p, float3 n, float footprint, float relief)
{
    float3 g = float3(0.0);
    float freq = 0.6;
    float amp = 0.55;
    for (int i = 0; i < 5; i++)
    {
        float fade = saturate(1.6 - footprint * freq * 3.0);
        if (fade <= 0.0)
            break;
        g += Perlin.derivatives(p * freq + float(i) * 17.3).yzw * amp * fade;
        freq *= 2.6;
        amp *= 0.62;
    }
    g -= n * dot(g, n);
    return normalize(n - g * relief);
}

/// `n` tilted by a tangent-space normal `t` of a texture laid on the surface with coordinates `uv`, the
/// tangent frame taken from the screen derivatives of the position and the coordinates.
float3 perturb(float3 n, float3 p, float2 uv, float3 t)
{
    float3 dp1 = ddx(p);
    float3 dp2 = ddy(p);
    float2 duv1 = ddx(uv);
    float2 duv2 = ddy(uv);
    float3 dp2perp = cross(dp2, n);
    float3 dp1perp = cross(n, dp1);
    float3 tangent = dp2perp * duv1.x + dp1perp * duv2.x;
    float3 bitangent = dp2perp * duv1.y + dp1perp * duv2.y;
    float scale = rsqrt(max(max(dot(tangent, tangent), dot(bitangent, bitangent)), 1e-12));
    return normalize(tangent * scale * t.x + bitangent * scale * t.y + n * t.z);
}

float3 unpackNormal(float2 xy)
{
    float2 n = xy * 2.0 - 1.0;
    return float3(n, sqrt(saturate(1.0 - dot(n, n))));
}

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

/// A prop vertex in the world: sized, leaned, turned, swayed by the wind and stood on the ground.
float3 placeVertex(PropVertex v, PropInstance inst, float time, out float3 n)
{
    Frame f = frame.view;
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
    p += float3(at.x, groundAt(under) - inst.shape.y, at.y);
    return p;
}

[SkFeature("float32-filterable")]
[SkShader("vertex")]
PropVarying propVertex(uint vertex : SV_VertexID, uint instance : SV_InstanceID)
{
    Frame f = frame.view;
    PropVertex v = props.vertices[vertex];
    PropInstance inst = props.instances[instance];
    float3 n;
    float3 p = placeVertex(v, inst, f.eye.w, n);
    float3 was;

    PropVarying o;
    o.position = clipOf(f, p);
    o.world = p;
    o.before = placeVertex(v, inst, f.jitter.w, was);
    o.normal = n;
    o.uv = float4(v.uv.xyz, v.normal.w);
    o.tint = inst.tint;
    o.random = inst.shape.z;
    o.leaf = v.uv.w;
    return o;
}

/// The same vertex seen from the sun. The shadow pass offsets the instances of cascade k by k << 16.
[SkShader("vertex")]
float4 propShadowVertex(uint vertex : SV_VertexID, uint instance : SV_InstanceID) : SV_Position
{
    float3 n;
    float3 p = placeVertex(props.vertices[vertex], props.instances[instance & 0xffffu], frame.view.eye.w, n);
    return transform(frame.view.cascades[instance >> 16u], float4(p, 1.0));
}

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
        bool blade = v.uv.z > 0.5 && v.uv.z < 1.5;
        bool dead = v.uv.z > 1.5;
        if (blade && across > 1.0 - along)
            discard;
        // Every leaf its own shade, some younger and yellower; a paler midrib; old ones dry at the tip.
        float r = v.leaf;
        albedo *= 0.78 + 0.44 * r;
        albedo = lerp(albedo, albedo * float3(1.3, 1.2, 0.55), saturate(r * 2.5 - 1.7));
        float rib = smoothstep(0.14, 0.0, across);
        float veins = (part == PART_LEAF && !blade) ? smoothstep(0.75, 1.0, abs(sin((along * 9.0 - across * 2.5) * 3.14159))) : 0.0;
        albedo = lerp(albedo, albedo * float3(1.4, 1.35, 0.9), max(rib * 0.7, veins * 0.25));
        float dry = dead ? 0.8 + 0.2 * r : smoothstep(0.7, 1.0, along) * step(0.82, frac(r * 7.13));
        albedo = lerp(albedo, float3(0.34, 0.27, 0.15), dry * 0.85);
        cavity = part == PART_FROND ? lerp(0.6, 1.0, saturate(along * 1.5)) : lerp(0.45, 1.0, along);
        if (dot(n, toEye) < 0.0)
            n = -n;
        // A leaf is not flat: it cups across its width, which the folded strip only hints at.
        float3 t = normalize(cross(n, float3(0.0, 1.0, 0.0)) + 1e-4);
        n = normalize(n + t * v.uv.y * 0.25 * (1.0 - rib));
        float2 leafUv = float2(along * (blade ? 1.0 : 3.0), v.uv.y * 0.5 + 0.5);
        float4 c = world.surfaceColour.Sample(world.surfaceSampler, float3(leafUv, SURFACE_LEAF));
        float4 d = world.surfaceDetail.Sample(world.surfaceSampler, float3(leafUv, SURFACE_LEAF));
        albedo *= c.rgb / max(dot(c.rgb, float3(0.3333)), 0.02) * 0.9;
        n = perturb(n, v.world, leafUv, unpackNormal(d.xy));
        roughness = lerp(0.32, 0.55, dry);
        material = MATERIAL_FOLIAGE;
    }
    else if (part == PART_TRUNK)
    {
        // Rings left by fallen fronds, with fibre between them.
        float2 barkUv = float2(v.uv.y, along * 3.0);
        float4 c = world.surfaceColour.Sample(world.surfaceSampler, float3(barkUv, SURFACE_BARK));
        float4 d = world.surfaceDetail.Sample(world.surfaceSampler, float3(barkUv, SURFACE_BARK));
        albedo = c.rgb * (0.85 + 0.3 * Perlin.at(v.world.xz * 20.0));
        cavity = d.w;
        roughness = d.z;
        n = perturb(n, v.world, barkUv, unpackNormal(d.xy));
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
        albedo *= (0.65 + 0.5 * large) * (0.85 + 0.3 * fine) * (0.7 + 0.6 * v.leaf);
        // Among pebbles, a few shells: pale and smoother.
        if (v.leaf > 0.86)
            albedo = float3(0.82, 0.76, 0.68) * (0.85 + 0.3 * fine);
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
    else if (part == PART_NUT)
    {
        // Coconuts: green ones and older brown ones in the same bunch.
        albedo = lerp(float3(0.16, 0.2, 0.06), float3(0.3, 0.2, 0.09), v.leaf) * (0.85 + 0.3 * Perlin.at(v.world.xy * 30.0));
        roughness = 0.4;
    }
    else
    {
        albedo = float3(0.78, 0.74, 0.64);
        roughness = 0.6;
    }

    GBufferOut o;
    o.albedo = float4(albedo, cavity);
    o.normal = float4(encodeOctahedral(n), roughness, float(material));
    o.emission = float4(0.0, 0.0, 0.0, 0.3);
    o.occlusion = packOcclusion(n, material == MATERIAL_FOLIAGE ? 0.85 : cavity);
    o.motion = motionOf(f, v.world, v.before);
    return o;
}
