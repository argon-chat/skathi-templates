// Open sea and obstacles. Reads: the frame, the world's height field and the fluid's columns. Writes, with
// a depth test against the meshes, the G-buffer and depth of the two surfaces that are analytic rather
// than meshed: the sea beyond the simulated water, out to the horizon, and the spheres the user drops.
// The sea (`ocean.slang`) is thirty wave trains from 60 m down to centimetres with peaked crests; each fades
// out once a pixel covers its wavelength and its slope goes into the roughness instead. Next to the
// simulated water it eases to that water's level and calms, so the two meet at one height.

import sk.gpu;
import sk.gpu.fullscreen;
import sk.gpu.pack;
import sk.noise;
import "../../gfx/shaders/frame.slang";
import "terrain.slang";
import "world.slang";
import "gbuffer.slang";
import "ocean.slang";

ParameterBlock<FrameBlock> frame;
ParameterBlock<WorldBlock> world;

struct OpenSeaOut
{
    GBufferOut g;
    float depth : SV_Depth;
};

[SkShader("vertex")]
FullscreenVarying cover(uint id : SV_VertexID)
{
    return fullscreenVertex(id);
}

/// The nearest dropped obstacle the ray meets, or -1.
float hitObstacles(SceneShape s, float3 ro, float3 rd, out float3 centre)
{
    float best = -1.0;
    centre = float3(0.0);
    for (uint i = 0u; i < s.counts.y; i++)
    {
        float3 oc = ro - s.obstacles[i].xyz;
        float b = dot(oc, rd);
        float c = dot(oc, oc) - s.obstacles[i].w * s.obstacles[i].w;
        float h = b * b - c;
        if (h < 0.0)
            continue;
        float t = -b - sqrt(h);
        if (t > 0.0 && (best < 0.0 || t < best))
        {
            best = t;
            centre = s.obstacles[i].xyz;
        }
    }
    return best;
}

[SkFeature("float32-filterable")]
[SkShader("fragment")]
OpenSeaOut openSea(FullscreenVarying v)
{
    Frame f = frame.view;
    SceneShape s = world.shape;
    SceneLook look = world.look;
    float3 ro = f.eye.xyz;
    float3 rd = rayDirection(f, v.uv);
    float pixel = length(rayDirection(f, v.uv + float2(0.0, f.viewport.w)) - rd) * 1.5;

    float3 centre;
    float tObstacle = hitObstacles(s, ro, rd, centre);

    float sea = s.sea.x;
    bool seaStyle = look.grid.w == 0u && sea > -1000.0;
    float tSea = rd.y < -1e-4 ? (sea - ro.y) / rd.y : -1.0;
    bool farWater = seaStyle && tSea > 0.0 && ro.y > sea && (tObstacle < 0.0 || tSea < tObstacle);
    if (farWater)
    {
        // Inside the simulated domain the sea is the simulated water; the open sea only continues it
        // outward, overlapping the band where the fluid surface fades out at the domain's edge.
        float2 at = (ro + rd * tSea).xz;
        float inset = 0.45;
        float2 lo = look.domain.xz + inset;
        float2 hi = look.domain.xz + (float2(look.grid.xz) - 1.0) * look.domain.w - inset;
        float midZ = (lo.y + hi.y) * 0.5;
        bool behindPaddle = at.x < look.waves.x + inset && abs(at.y - midZ) < 1.4;
        farWater = (any(at < lo) || any(at > hi) || behindPaddle) && seaCover(world, at) > 0.5;
    }
    if (!farWater && tObstacle < 0.0)
        discard;

    OpenSeaOut o;
    float3 p;
    if (farWater)
    {
        float time = f.eye.w;
        float2 heading = normalize(float2(0.92, 0.38));
        float t = tSea;
        float2 lo = look.domain.xz + 0.5;
        float2 hi = look.domain.xz + (float2(look.grid.xz) - 1.0) * look.domain.w - 0.5;
        float level = sea;
        float calm = 0.0;
        for (int k = 0; k < 2; k++)
        {
            float2 xz = (ro + rd * t).xz;
            float2 edge = clamp(xz, lo, hi);
            edge.x = clamp(max(edge.x, look.waves.x + 0.6), lo.x, hi.x);
            float top = fluidTop(world, edge);
            calm = top > -100.0 ? exp(-length(xz - edge) / 2.5) : 0.0;
            level = lerp(sea, top, calm);
            t = (level - ro.y) / rd.y;
        }
        float swell = 1.0 - calm * 0.8;
        if (t < 60.0)
        {
            for (int r = 0; r < 3; r++)
            {
                float2 xz = (ro + rd * t).xz;
                float h = oceanAt(xz, time, t * pixel * 4.0, heading, swell).height;
                t = (level + h - ro.y) / rd.y;
            }
        }
        if (t <= 0.0)
            discard;
        p = ro + rd * t;
        float footprint = t * pixel / sqrt(max(abs(rd.y), 0.02));
        OceanSample sea0 = oceanAt(p.xz, time, footprint, heading, swell);
        float3 n = sea0.normal;
        // The sea floor keeps falling away offshore, so the sea turns from turquoise to deep blue.
        float depth = max(level + sea0.height - groundHeight(world, p.xz), 0.0);
        float breakup = fbm<Perlin>(float3(p.xz * 0.5, time * 0.08), 4.0) * 0.5 + 0.5;
        float whitecap = smoothstep(0.7, 0.95, sea0.crest) * smoothstep(0.45, 0.75, breakup);
        float swash = sin(depth * 9.0 - time * 1.6 + breakup * 4.0) * 0.5 + 0.5;
        float lace = smoothstep(0.55, 0.7, fbm<Perlin>(float3(p.xz * 2.2, time * 0.25), 4.0) * 0.5 + 0.5 + swash * 0.25);
        float shore = smoothstep(0.9, 0.05, depth) * lace + smoothstep(0.25, 0.0, depth) * 0.6;
        float foam = saturate(max(whitecap, shore) * smoothstep(400.0, 120.0, t)) * (1.0 - calm);
        o.g.albedo = float4(foam, sea0.crest, saturate(depth / 40.0), 1.0);
        o.g.normal = float4(encodeOctahedral(n), sea0.roughness, float(MATERIAL_FAR_WATER));
        o.g.emission = float4(0.0);
        o.g.occlusion = packOcclusion(n, 1.0);
    }
    else
    {
        p = ro + rd * tObstacle;
        float3 n = normalize(p - centre);
        float veins = abs(fbm<Perlin>(p * 3.0, 3.0));
        float3 albedo = lerp(float3(0.78, 0.76, 0.72), float3(0.52, 0.5, 0.48), smoothstep(0.02, 0.0, veins - 0.04));
        o.g.albedo = float4(albedo, 1.0);
        o.g.normal = float4(encodeOctahedral(n), 0.22, float(MATERIAL_OBSTACLE));
        o.g.emission = float4(0.0, 0.0, 0.0, 0.0);
        o.g.occlusion = packOcclusion(n, 1.0);
    }
    o.g.motion = motionOf(f, p, p);
    float4 clip = clipOf(f, p);
    o.depth = clamp(clip.z / clip.w, 0.0, 0.999999);
    return o;
}
