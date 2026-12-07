// Deferred lighting. Reads: G-buffer (with the surfaces' baked bent normal and sky visibility), scene
// depth, sun shadows, ambient occlusion, the ambient probe and the fluid height field. Writes: the lit opaque scene, pre-exposed linear HDR. A physically based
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
    /// Ground-truth ambient occlusion: rgb the bent normal packed to 0..1, a how open (1 open).
    [SkUnfilterable] Texture2D<float4> occlusion;
    /// The surfaces' own baked occlusion: xy the bent normal (octahedral, 0..1), z how much sky they see.
    [SkUnfilterable] Texture2D<float4> surface;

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
            // Open sea. Light leaving the water: over shallows the sand shows through; over deep water only
            // what the water scatters back, blue-green, deep blue offshore. Crests
            // the sun shines through from behind glow with that scattered light. On top, the sky and its
            // clouds by Fresnel, the sun's glitter with the roughness the filtered waves left, and foam.
            float foam = g0.r;
            float crest = g0.g;
            float depth = g0.b * 40.0;
            float3 r = reflect(-v, n);
            r.y = abs(r.y);
            float fr;
            float spec = ggxSpecular(n, v, l, max(roughness, 0.02), 0.02, fr);
            float nvw = saturate(dot(n, v));
            float fv = 0.02 + 0.98 * pow(1.0 - nvw, 5.0);
            // The same model as the simulated water, so the two match where they meet: sunlight absorbed on
            // its slant down to wet sand, the sand absorbed along the view back up, in-scattering between.
            float3 skyDown = ambientIrradiance(frame.ambient, float3(0, 1, 0));
            float3 sigma = look.absorption.rgb;
            // Where the view, bent by the waves, meets the sand: its ripples and the caustics on it.
            float3 bent = refract(-v, n, 1.0 / look.absorption.w);
            float3 seabed = p + bent * depth / max(-bent.y, 0.2);
            float c = caustics(seabed, f.eye.w, look.water.y) * exp(-depth * 0.5);
            float3 sunDown = sunLux * max(l.y, 0.0) * sun * exp(-sigma * depth / max(l.y, 0.25)) * (1.0 + c * look.water.x * 0.6);
            float ripples = sin(dot(seabed.xz, float2(5.3, 2.1)) + Perlin.at(seabed.xz * 1.7) * 3.0) * 0.5 + 0.5;
            float3 bed = look.bed.rgb * (0.85 + 0.15 * ripples) * (0.8 + 0.25 * (Perlin.at(seabed.xz * 0.6) * 0.5 + 0.5));
            float3 sand = bed * (1.0 - look.water.z) * (sunDown + skyDown * exp(-sigma * depth * 1.6)) / PI;
            float3 viewT = exp(-sigma * depth / max(v.y, 0.15));
            float3 tint = lerp(look.scatter.rgb, float3(0.02, 0.13, 0.36), smoothstep(1.5, 9.0, depth));
            float3 scatterLight = (sunLux * saturate(l.y + 0.2) * (0.35 + 0.65 * sun) * 0.22 + skyDown * 0.5) / PI;
            float3 body = sand * viewT + tint * look.scatter.w * scatterLight * (1.0 - viewT);
            float behind = pow(saturate(dot(-v, l) * 0.5 + 0.5), 4.0);
            float3 glow = look.scatter.rgb * sunLux * sun / PI * crest * (0.04 + 0.5 * behind) * saturate(1.0 - n.y + 0.3);
            body += glow * 0.35;
            float3 lw = lerp(body, skyRadiance(f, normalize(r)), fv) + sunLux * spec * sun;
            float3 foamLight = (sunLux * saturate(l.y) * sun + skyDown) / PI * 0.8;
            lw = lerp(lw, foamLight, foam);
            return float4(lw * f.exposure.x, 1.0);
        }

        float3 base = g0.rgb;
        float4 gtao = occlusion.Load(px);
        float4 baked = surface.Load(px);
        float skyVisible = baked.z;
        float ao = g0.a * gtao.a * (0.2 + 0.8 * skyVisible);
        // The bent normal points where the surface sees the most sky: ambient comes from there. The baked
        // one sees metres around; the screen-space one adds what is close.
        float3 bent = normalize(decodeOctahedral(baked.xy * 2.0 - 1.0) + (gtao.rgb * 2.0 - 1.0) * 0.5);
        float3 ambientN = normalize(lerp(n, bent, 0.7));
        float3 sunAtSurface = sunLux;
        float3 ambientTint = float3(1.0);
        float wetness = 0.0;
        if (look.grid.w == 0u)
        {
            float top = fluidTop(world, p.xz);
            float under = top - p.y;
            wetness = saturate((under + 0.12) / 0.12);
            // Rock and sand stay wet up to where the water last reached, drying downward over seconds, and
            // the shore the open sea washes is wet a little above its level.
            float reached = wetLine(world, p.xz);
            wetness = max(wetness, smoothstep(reached + 0.06, reached - 0.08, p.y));
            float sea = world.shape.sea.x;
            wetness = max(wetness, smoothstep(sea + 0.35, sea + 0.05, p.y) * step(length(p.xz), 60.0));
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
        else if (look.grid.w == 1u)
        {
            // Slime leaves a glossy film on the rock it has run over, a tinted coat below the highest line
            // it reached that thins out lower down, and rock it touches now darkens where it meets it.
            float reached = wetLine(world, p.xz);
            float film = smoothstep(reached + 0.03, reached - 0.05, p.y) * smoothstep(reached - 1.2, reached - 0.3, p.y);
            float top = fluidTop(world, p.xz);
            float contact = smoothstep(0.08, 0.0, abs(p.y - top));
            float3 coat = look.scatter.rgb * 0.6 + base * 0.35;
            base = lerp(base, coat, film * 0.75) * (1.0 - contact * 0.45);
            roughness = lerp(roughness, 0.12, max(film * 0.9, contact));
        }
        base *= 1.0 - wetness * look.water.z * lerp(0.4, 1.0, emission.Load(px).a);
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
        float3 irradiance = ambientIrradiance(frame.ambient, ambientN);
        float3 r = reflect(-v, n);
        float3 rUp = normalize(float3(r.x, max(r.y, 0.02), r.z));
        // The sky as a rough surface reflects it: sharp when smooth, the probe's blur when rough.
        float3 skyR = lerp(skyRadiance(f, rUp), ambientIrradiance(frame.ambient, rUp) / PI, saturate(roughness * 1.3));
        // Specular occlusion (Lagarde): little sky reaches a rough reflection from inside a crease.
        float specOcclusion = saturate(pow(nv + ao, exp2(-16.0 * roughness - 1.0)) - 1.0 + ao);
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
