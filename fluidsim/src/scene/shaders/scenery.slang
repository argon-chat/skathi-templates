// G-buffer (scenery meshes). Reads: the baked meshes of the land and its rocks (position, normal, bent
// normal, sky visibility, curvature, part). Writes: the G-buffer and depth, clearing them: this is the
// first opaque pass, HDRP's depth prepass and G-buffer pass in one, since the scenery is drawn front to
// back by chunk and its fragments are cheap enough that overdraw costs less than a second geometry pass.

import sk.gpu;
import sk.gpu.pack;
import sk.noise;
import "../../gfx/shaders/frame.slang";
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

/// The same vertex seen from the sun, for its shadow map.
[SkShader("vertex")]
float4 sceneryShadowVertex(SceneryVertex v) : SV_Position
{
    return transform(frame.view.sunViewProj, float4(v.position, 1.0));
}

[SkShader("fragment")]
GBufferOut sceneryFragment(SceneryVarying v)
{
    Frame f = frame.view;
    SceneLook look = world.look;
    float3 n = normalize(v.normal);
    uint part = uint(v.attributes.z * 8.0 + 0.5);
    float shade = v.attributes.w;
    float curvature = v.attributes.y * 2.0 - 1.0;
    float sky = v.attributes.x;
    bool rock = part > 0u;
    float3 albedo = rock ? lerp(look.rock.rgb, look.rockAccent.rgb, part == 2u ? 0.6 : 0.0) * (0.75 + 0.5 * shade) : look.bed.rgb;
    float cavity = saturate(1.0 + min(curvature, 0.0) * 1.6);

    GBufferOut o;
    o.albedo = float4(albedo, cavity);
    o.normal = float4(encodeOctahedral(n), rock ? look.rock.w : look.bed.w, float(rock ? MATERIAL_ROCK : MATERIAL_GROUND));
    o.emission = float4(0.0, 0.0, 0.0, rock ? 0.5 : 1.0);
    o.occlusion = packOcclusion(normalize(v.bent), sky);
    o.motion = motionOf(f, v.world, v.world);
    return o;
}
