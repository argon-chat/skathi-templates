// G-buffer (scenery meshes). Reads: the baked meshes of the land and its rocks (position, normal, bent
// normal, sky visibility, curvature, part) and the surface textures. Writes: the G-buffer, over the
// depth the prepass laid down with the same vertex shader, so each pixel is shaded once.
//
// Each pixel blends up to four surface layers by height: on rock the rock itself, its low layer (algae
// and barnacles between the tides, moss, a lava crust), cover on its tops and floor material settled in
// its hollows; on the ground the floor (sand, soil, ash), gravel patches, cover above a height and bare
// rock where it is steep. Layers are projected along three axes, so cliffs and overhangs take no stretch.

import sk.gpu;
import sk.gpu.pack;
import sk.noise;
import "../../gfx/shaders/frame.slang";
import "../../gfx/shaders/triplanar.slang";
import "world.slang";
import "gbuffer.slang";

ParameterBlock<FrameBlock> frame;
ParameterBlock<WorldBlock> world;

[SkVertex]
struct SceneryVertex
{
    float3 position;
    /// xy: octahedral normal, zw: octahedral bent normal.
    [SkNormalized("snorm16x4")] float4 normals;
    /// x: sky visibility, y: curvature (0.5 flat), z: part over 8 (0 ground, 1 + rock kind), w: a random shade.
    [SkNormalized] float4 attributes;
};

struct SceneryVarying
{
    float4 position : SV_Position;
    float3 world;
    float3 normal;
    float3 bent;
    float4 attributes;
};

[SkShader("vertex")]
SceneryVarying sceneryVertex(SceneryVertex v)
{
    SceneryVarying o;
    o.position = clipOf(frame.view, v.position);
    o.world = v.position;
    o.normal = decodeOctahedral(v.normals.xy);
    o.bent = decodeOctahedral(v.normals.zw);
    o.attributes = v.attributes;
    return o;
}

/// The same vertex seen from the sun, for the shadow cascade drawn as instance `cascade`.
[SkShader("vertex")]
float4 sceneryShadowVertex(SceneryVertex v, uint cascade : SV_InstanceID) : SV_Position
{
    return transform(frame.view.cascades[cascade], float4(v.position, 1.0));
}

float tileOf(SceneLook look, float layer)
{
    uint i = uint(layer + 0.5);
    return i < 4u ? look.tiles[i] : look.moreTiles[i - 4u];
}

float porosityOf(float layer)
{
    if (layer == SURFACE_FLOOR)
        return 1.0;
    if (layer == SURFACE_COVER)
        return 0.8;
    if (layer == SURFACE_GRAVEL)
        return 0.65;
    return 0.45;
}

[SkFeature("float32-filterable")]
[SkShader("fragment")]
GBufferOut sceneryFragment(SceneryVarying v)
{
    Frame f = frame.view;
    SceneLook look = world.look;
    float3 n = normalize(v.normal);
    float3 p = v.world;
    uint part = uint(v.attributes.z * 8.0 + 0.5);
    float shade = v.attributes.w;
    float curvature = v.attributes.y * 2.0 - 1.0;
    float sky = v.attributes.x;
    bool rock = part > 0u;
    float macro = fbm<Perlin>(p.xz * 0.11, 3.0);
    float patches = fbm<Perlin>(p * 0.55 + 7.0, 3.0);

    float4 layers;
    float4 weights;
    if (rock)
    {
        float low = smoothstep(look.rockLayers.x, look.rockLayers.y, p.y + patches * 0.3);
        float top = smoothstep(0.5, 0.85, n.y);
        float cover = top * look.rockLayers.z * smoothstep(-0.15, 0.3, patches);
        float dust = top * look.rockLayers.w * saturate(-curvature * 4.0 + 0.3);
        layers = float4(SURFACE_ROCK, SURFACE_ROCK_LOW, SURFACE_COVER, SURFACE_FLOOR);
        weights = float4(1.0 - low * 0.9, low, cover, dust);
    }
    else
    {
        float steep = 1.0 - smoothstep(0.5, 0.78, n.y + patches * 0.08);
        float gravel = look.groundLayers.x * smoothstep(0.05, 0.45, fbm<Perlin>(p.xz * 0.3 + 3.0, 3.0) + saturate(-curvature * 3.0) * 0.4);
        float cover = look.groundLayers.z * smoothstep(look.groundLayers.y, look.groundLayers.y + 1.5, p.y + macro * 1.5)
            * smoothstep(-0.35, 0.15, patches);
        layers = float4(SURFACE_FLOOR, SURFACE_GRAVEL, SURFACE_COVER, SURFACE_ROCK);
        weights = float4(1.0, gravel, cover, steep);
    }

    float4 heights = float4(0.0);
    SurfaceSample s0 = triplanar(world.surfaceColour, world.surfaceDetail, world.surfaceSampler, p, n, layers.x, tileOf(look, layers.x));
    SurfaceSample s1 = s0;
    SurfaceSample s2 = s0;
    SurfaceSample s3 = s0;
    heights.x = s0.height;
    if (weights.y > 0.001)
    {
        s1 = triplanar(world.surfaceColour, world.surfaceDetail, world.surfaceSampler, p + 3.7, n, layers.y, tileOf(look, layers.y));
        heights.y = s1.height;
    }
    if (weights.z > 0.001)
    {
        s2 = triplanar(world.surfaceColour, world.surfaceDetail, world.surfaceSampler, p + 9.1, n, layers.z, tileOf(look, layers.z));
        heights.z = s2.height;
    }
    if (weights.w > 0.001)
    {
        s3 = triplanar(world.surfaceColour, world.surfaceDetail, world.surfaceSampler, p + 5.3, n, layers.w, tileOf(look, layers.w));
        heights.w = s3.height;
    }
    float4 b = heightBlend(heights, weights, 0.18);
    float3 albedo = s0.albedo * b.x;
    float3 normal = s0.normal * b.x;
    float roughness = s0.roughness * b.x;
    float occlusion = s0.occlusion * b.x;
    float porosity = porosityOf(layers.x) * b.x;
    if (b.y > 0.0)
    {
        albedo += s1.albedo * b.y;
        normal += s1.normal * b.y;
        roughness += s1.roughness * b.y;
        occlusion += s1.occlusion * b.y;
        porosity += porosityOf(layers.y) * b.y;
    }
    if (b.z > 0.0)
    {
        albedo += s2.albedo * b.z;
        normal += s2.normal * b.z;
        roughness += s2.roughness * b.z;
        occlusion += s2.occlusion * b.z;
        porosity += porosityOf(layers.z) * b.z;
    }
    if (b.w > 0.0)
    {
        albedo += s3.albedo * b.w;
        normal += s3.normal * b.w;
        roughness += s3.roughness * b.w;
        occlusion += s3.occlusion * b.w;
        porosity += porosityOf(layers.w) * b.w;
    }
    // Large-scale variation the tiles cannot carry: one rock a shade lighter than the next, the ground
    // drifting in tone over tens of metres.
    albedo *= (rock ? lerp(0.82, 1.15, shade) : 1.0) * (0.9 + 0.2 * (macro * 0.5 + 0.5));
    float cavity = occlusion * saturate(1.0 + min(curvature, 0.0) * 1.2);

    GBufferOut o;
    o.albedo = float4(albedo, cavity);
    o.normal = float4(encodeOctahedral(normalize(normal)), roughness, float(rock ? MATERIAL_ROCK : MATERIAL_GROUND));
    o.emission = float4(0.0, 0.0, 0.0, porosity);
    o.occlusion = packOcclusion(normalize(v.bent), sky);
    o.motion = motionOf(f, v.world, v.world);
    return o;
}
