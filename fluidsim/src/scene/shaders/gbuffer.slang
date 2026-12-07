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
        // Inside the simulated domain the sea is the simulated water; the plane only continues it outward.
        float2 at = (ro + rd * tSea).xz;
        float inset = look.domain.w * 2.0;
        float2 lo = look.domain.xz + inset;
        float2 hi = look.domain.xz + (float2(look.grid.xz) - 1.0) * look.domain.w - inset;
        farWater = any(at < lo) || any(at > hi);
    }
    if (!hit && !farWater)
        discard;

    GBufferOut o;
    uint material;
    float3 p;
    float3 n;
    if (farWater)
    {
        t = tSea;
        p = ro + rd * t;
        float time = f.eye.w;
        // A long swell rolling in from -x, wind chop over it, and ripples that fade out with distance.
        float phase = dot(p.xz, float2(0.92, 0.38)) * 0.75 - time * 1.35;
        float2 swell = float2(0.92, 0.38) * cos(phase) * 0.1;
        float4 dn = Perlin.derivatives(float3(p.xz * 0.35, time * 0.25));
        float4 dn2 = Perlin.derivatives(float3(p.xz * 1.3 + 4.0, time * 0.6));
        float4 dn3 = Perlin.derivatives(float3(p.xz * 4.7 + 9.0, time * 1.3));
        float fade = exp(-t * 0.012);
        float fine = exp(-t * 0.06);
        float2 slope = swell * exp(-t * 0.004) + (dn.yz * 0.1 + dn2.yz * 0.05) * fade + dn3.yz * 0.03 * fine;
        n = normalize(float3(-slope.x, 1.0, -slope.y));
        material = MATERIAL_FAR_WATER;
        o.albedo = float4(0.0, 0.0, 0.0, 1.0);
        o.normal = float4(encodeOctahedral(n), 0.05, float(material));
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
