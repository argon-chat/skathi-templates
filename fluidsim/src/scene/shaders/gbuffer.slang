// G-buffer (opaque scenery). Reads: the baked distance volume and the analytic world. Writes: albedo
// and cavity, normal and roughness, emission, and hardware depth for every pixel that hits rock,
// ground, an obstacle or the far sea. The scenery is ray-marched rather than rasterized, so this one
// pass is HDRP's depth prepass and G-buffer pass together: the depth it writes is exact, and every
// later pass reads it like a rasterized depth buffer.

import sk.gpu;
import sk.gpu.fullscreen;
import sk.gpu.pack;
import sk.noise;
import "../../gfx/shaders/frame.slang";
import "terrain.slang";
import "world.slang";
import "materials.slang";
import "ocean.slang";

ParameterBlock<FrameBlock> frame;
ParameterBlock<WorldBlock> world;

struct GBufferOut
{
    /// rgb: albedo, a: cavity (ambient occlusion from the shape).
    float4 albedo : SV_Target0;
    /// xy: octahedral normal, z: roughness, w: material id.
    float4 normal : SV_Target1;
    /// rgb: emitted light, pre-exposed.
    float4 emission : SV_Target2;
    float depth : SV_Depth;
};

[SkShader("vertex")]
FullscreenVarying cover(uint id : SV_VertexID)
{
    return fullscreenVertex(id);
}

float detailDistance(WorldBlock w, float3 p)
{
    return sceneDistance(w.shape, p, 5.0);
}

float3 detailNormal(WorldBlock w, float3 p, float t)
{
    float e = max(0.0015, t * 0.0009);
    float2 k = float2(1.0, -1.0);
    return normalize(k.xyy * detailDistance(w, p + k.xyy * e) + k.yyx * detailDistance(w, p + k.yyx * e)
        + k.yxy * detailDistance(w, p + k.yxy * e) + k.xxx * detailDistance(w, p + k.xxx * e));
}

float3 groundNormal(SceneShape s, float3 p, float t)
{
    float e = max(0.02, t * 0.002);
    float h = groundHeight(s, p.xz, 5.0);
    float hx = groundHeight(s, p.xz + float2(e, 0.0), 5.0);
    float hz = groundHeight(s, p.xz + float2(0.0, e), 5.0);
    return normalize(float3(h - hx, e, h - hz));
}

float occlusion(WorldBlock w, float3 p, float3 n)
{
    float o = 0.0;
    float scale = 1.0;
    for (int i = 1; i <= 5; i++)
    {
        float h = 0.06 * float(i) * float(i);
        o += (h - coarseDistance(w, p + n * h)) * scale;
        scale *= 0.6;
    }
    return saturate(1.0 - 1.4 * o);
}

[SkShader("fragment")]
GBufferOut gbuffer(FullscreenVarying v)
{
    Frame f = frame.view;
    SceneShape s = world.shape;
    SceneLook look = world.look;
    float3 ro = f.eye.xyz;
    float3 rd = rayDirection(f, v.uv);
    float far = f.sunDir.w * 0.9;

    float t = 0.0;
    bool hit = false;
    float pixel = length(rayDirection(f, v.uv + float2(0.0, f.viewport.w)) - rd) * 1.5;
    for (int i = 0; i < 160 && t < far; i++)
    {
        float3 p = ro + rd * t;
        float d = coarseDistance(world, p);
        if (d < max(0.002, t * pixel))
        {
            hit = true;
            break;
        }
        t += max(d * 0.9, 0.004 + t * 0.001);
    }

    float sea = s.far.x;
    bool seaStyle = look.grid.w == 0u;
    float tSea = rd.y < -1e-4 ? (sea - ro.y) / rd.y : -1.0;
    bool farWater = seaStyle && tSea > 0.0 && (!hit || tSea < t) && ro.y > sea;
    if (farWater)
    {
        // Inside the simulated domain the sea is the simulated water; the open sea only continues it
        // outward, overlapping the band where the fluid surface fades out at the domain's edge.
        float2 at = (ro + rd * tSea).xz;
        float inset = 0.45;
        float2 lo = look.domain.xz + inset;
        float2 hi = look.domain.xz + (float2(look.grid.xz) - 1.0) * look.domain.w - inset;
        // Behind the wave paddle the domain is empty: the sea goes on there too.
        float midZ = (lo.y + hi.y) * 0.5;
        bool behindPaddle = at.x < look.waves.x + inset && abs(at.y - midZ) < 1.4;
        farWater = any(at < lo) || any(at > hi) || behindPaddle;
    }
    if (!hit && !farWater)
        discard;

    GBufferOut o;
    uint material;
    float3 p;
    float3 n;
    if (farWater)
    {
        float time = f.eye.w;
        float2 heading = normalize(float2(0.92, 0.38));
        t = tSea;
        // Next to the simulated domain the sea's level eases to the simulated water's at its edge and its
        // waves calm, so the two meet at one height instead of in a step.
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
        // Close by, the waves' height moves the surface: a few fixed-point steps onto the height field.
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
        n = sea0.normal;
        // The sea floor keeps falling away offshore, so the sea turns from turquoise to deep blue.
        float depth = level + sea0.height - groundHeight(s, p.xz, 3.0) + max(length(p.xz) - 9.0, 0.0) * 0.18;
        // Whitecaps on the steepest crests, broken up; a lace of foam where the sea runs up the shore.
        float breakup = fbm<Perlin>(float3(p.xz * 0.5, time * 0.08), 4.0) * 0.5 + 0.5;
        float whitecap = smoothstep(0.7, 0.95, sea0.crest) * smoothstep(0.45, 0.75, breakup);
        float swash = sin(depth * 9.0 - time * 1.6 + breakup * 4.0) * 0.5 + 0.5;
        float lace = smoothstep(0.55, 0.7, fbm<Perlin>(float3(p.xz * 2.2, time * 0.25), 4.0) * 0.5 + 0.5 + swash * 0.25);
        float shore = smoothstep(0.9, 0.05, depth) * lace + smoothstep(0.25, 0.0, depth) * 0.6;
        float foam = saturate(max(whitecap, shore) * smoothstep(400.0, 120.0, t)) * (1.0 - calm);
        material = MATERIAL_FAR_WATER;
        o.albedo = float4(foam, sea0.crest, saturate(depth / 12.0), 1.0);
        o.normal = float4(encodeOctahedral(n), sea0.roughness, float(material));
        o.emission = float4(0.0);
    }
    else
    {
        bool inside = insideVolume(s, ro + rd * t, 0.0);
        if (inside)
        {
            for (int r = 0; r < 4; r++)
            {
                float d = detailDistance(world, ro + rd * t);
                t += d * 0.8;
            }
        }
        p = ro + rd * t;
        float obstacle = obstacleDistance(s, p);
        float rock = s.counts.x > 0u ? rockDistance(s, p, 3.0) : 1e5;
        float ground = p.y - groundHeight(s, p.xz, 4.0);
        material = obstacle < 0.01 ? MATERIAL_OBSTACLE : (rock < ground ? MATERIAL_ROCK : MATERIAL_GROUND);
        n = inside || material == MATERIAL_OBSTACLE ? detailNormal(world, p, t) : groundNormal(s, p, t);
        SurfaceSample m = surface(look, s, material, p, n);
        n = bumpNormal(p, n, t * pixel / max(abs(dot(n, rd)), 0.25), m.relief);
        float ao = occlusion(world, p, n) * m.cavity;
        o.albedo = float4(m.albedo, ao);
        o.normal = float4(encodeOctahedral(n), m.roughness, float(material));
        o.emission = float4(m.emission * f.exposure.x, 1.0);
    }
    float4 clip = clipOf(f, p);
    o.depth = clamp(clip.z / clip.w, 0.0, 0.999999);
    return o;
}
