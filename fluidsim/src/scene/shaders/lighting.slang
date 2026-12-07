// Deferred lighting. Reads: G-buffer, scene depth, sun shadows, ambient occlusion, the ambient probe and
// the fluid height field. Writes: the lit opaque scene, pre-exposed linear HDR. A physically based
// model: GGX specular with Smith visibility and Schlick Fresnel, Lambert diffuse kept energy-conserving
// by (1 - F). Lava lights the rock around it from the fluid's column temperatures. Light
// that reaches the floor through water is absorbed on its way down and focused into caustics; the
// absorption along the view ray through the water is the fluid pass's job.

import sk.gpu;
import sk.gpu.pack;
import sk.noise;
import "../../gfx/shaders/frame.slang";
import "../../gfx/shaders/sky.slang";
import "world.slang";

static const float PI = 3.14159265;

public float ggxSpecular(float3 n, float3 v, float3 l, float roughness, float f0, out float fresnel)
{
    float3 h = normalize(v + l);
    float nl = saturate(dot(n, l));
    float nv = max(dot(n, v), 1e-3);
    float nh = saturate(dot(n, h));
    float a = max(roughness * roughness, 0.002);
    float a2 = a * a;
    float d = a2 / (PI * pow(nh * nh * (a2 - 1.0) + 1.0, 2.0));
    float k = a * 0.5;
    float vis = 0.25 / ((nl * (1.0 - k) + k) * (nv * (1.0 - k) + k));
    fresnel = f0 + (1.0 - f0) * pow(1.0 - saturate(dot(v, h)), 5.0);
    return d * vis * fresnel * nl;
}

float caustics(float3 p, float time, float scale)
{
    float2 q = p.xz * scale;
    Cell3 a = worley(float3(q, time * 0.45));
    Cell3 b = worley(float3(q * 1.37 + 3.1, time * 0.6 + 7.0));
    float ca = exp(-(a.f2 - a.f1) * 9.0);
    float cb = exp(-(b.f2 - b.f1) * 9.0);
    return ca * 0.6 + cb * 0.6 + ca * cb * 2.0;
}

struct DeferredLighting : IFullscreenPass
{
    [SkUnfilterable] Texture2D<float> depth;
    [SkUnfilterable] Texture2D<float4> albedo;
    [SkUnfilterable] Texture2D<float4> normals;
    [SkUnfilterable] Texture2D<float4> emission;
    [SkUnfilterable] Texture2D<float> shadow;
    /// Screen-space ambient occlusion, 1 open.
    [SkUnfilterable] Texture2D<float> occlusion;

    float4 shade(PassInput input)
    {
        int3 px = int3(int2(input.px), 0);
        float z = depth.Load(px);
        if (z >= 1.0)
            discard;
        Frame f = frame.view;
        SceneLook look = world.look;
        float4 g0 = albedo.Load(px);
        float4 g1 = normals.Load(px);
        float3 n = decodeOctahedral(g1.xy);
        float roughness = g1.z;
        uint material = uint(g1.w + 0.5);
        float3 p = worldFromDepth(f, input.uv, z);
        float3 v = normalize(f.eye.xyz - p);
        float3 l = f.sunDir.xyz;
        float3 sunLux = sunIlluminance(f);
        float sun = shadow.Load(px);

        if (material == MATERIAL_FAR_WATER)
        {
            // Open sea: water-leaving light from deep below (a few percent of what falls on it, blue-green,
            // brighter where the view grazes a wave's sunlit face), Fresnel sky reflection, sun glitter.
            float3 r = reflect(-v, n);
            r.y = abs(r.y);
            float fr;
            float spec = ggxSpecular(n, v, l, 0.09, 0.02, fr);
            float fv = 0.02 + 0.98 * pow(1.0 - saturate(dot(n, v)), 5.0);
            float3 down = ambientIrradiance(frame.ambient, float3(0, 1, 0)) + sunLux * max(l.y, 0.0) * sun;
            float crest = saturate(dot(n, normalize(float3(l.x, 0.0, l.z) + float3(0.0, 0.3, 0.0))) * 1.5 - 0.9);
            float3 deep = look.scatter.rgb * (0.11 + crest * 0.25) * down / PI;
            float3 lw = lerp(deep, skyRadiance(f, r), fv) + sunLux * spec * sun;
            return float4(lw * f.exposure.x, 1.0);
        }

        float3 base = g0.rgb;
        float ao = g0.a * occlusion.Load(px);
        float3 sunAtSurface = sunLux;
        float3 ambientTint = float3(1.0);
        float wetness = 0.0;
        if (look.grid.w == 0u)
        {
            float top = fluidTop(world, p.xz);
            float under = top - p.y;
            wetness = saturate((under + 0.12) / 0.12);
            // Rock the waves keep washing stays wet up to well above the still water line.
            float sea = world.shape.far.x;
            wetness = max(wetness, smoothstep(sea + 0.7, sea + 0.1, p.y) * step(length(p.xz), 60.0));
            if (under > 0.0)
            {
                float3 sigma = look.absorption.rgb;
                float slant = max(l.y, 0.25);
                sunAtSurface *= exp(-sigma * under / slant);
                ambientTint = exp(-sigma * under * 1.6);
                float c = caustics(p, f.eye.w, look.water.y) * smoothstep(0.0, 0.12, under);
                sunAtSurface *= 1.0 + c * look.water.x * exp(-under * 0.6);
            }
        }
        base *= 1.0 - wetness * look.water.z;
        roughness = lerp(roughness, 0.08, wetness * 0.85);

        float fresnel;
        float spec = ggxSpecular(n, v, l, roughness, 0.04, fresnel);
        float nl = saturate(dot(n, l));
        float3 diffuse = base / PI * nl * (1.0 - fresnel);
        float3 direct = (diffuse + spec) * sunAtSurface * sun;
        if (material == MATERIAL_FOLIAGE)
        {
            // Leaves are thin: sunlight from behind comes through them, yellower than it went in.
            float through = saturate(dot(-n, l)) * (0.6 + 0.4 * pow(saturate(dot(-v, l)), 4.0));
            direct += base * float3(1.1, 1.2, 0.6) * through * 0.55 / PI * sunAtSurface * sun;
        }

        float nv = saturate(dot(n, v));
        float fAmbient = 0.04 + 0.96 * pow(1.0 - nv, 5.0) / (1.0 + 4.0 * roughness * roughness);
        float3 irradiance = ambientIrradiance(frame.ambient, n);
        float3 r = reflect(-v, n);
        float3 skyR = skyRadiance(f, normalize(float3(r.x, max(r.y, 0.02), r.z)));
        float specOcclusion = saturate(ao * ao * (1.0 - roughness * 0.7));
        float3 ambient = (base / PI * irradiance * (1.0 - fAmbient) * ao + skyR * fAmbient * specOcclusion) * ambientTint;
        // Light bounced off the sunlit ground into shadowed rock, roughly.
        ambient += base / PI * look.bed.rgb * sunLux * 0.04 * saturate(-n.y * 0.5 + 0.5) * ao;
        if (look.grid.w == 2u)
            ambient += base / PI * lavaIlluminance(world, p + n * 0.05, n) * lerp(ao, 1.0, 0.5);

        float3 lum = (direct + ambient) * f.exposure.x + emission.Load(px).rgb;
        return float4(lum, 1.0);
    }
};

ParameterBlock<FrameBlock> frame;
ParameterBlock<WorldBlock> world;
