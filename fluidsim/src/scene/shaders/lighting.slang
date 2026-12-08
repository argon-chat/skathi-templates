// Deferred lighting. Reads: G-buffer (with the surfaces' baked bent normal and sky visibility), scene
// depth, sun shadows, ambient occlusion, the prefiltered sky and its ambient probe, and the fluid height
// field. Writes: the lit opaque scene, pre-exposed linear HDR. A physically based model: GGX specular
// with Smith visibility and Schlick Fresnel, Lambert diffuse kept energy-conserving by (1 - F), the sky
// as split-sum image-based light, wet and polished surfaces mirroring last frame's image where the
// depth buffer finds what they reflect. Lava lights the rock around it from the fluid's column temperatures. Light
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

/// Ambient occlusion with the light that bounces between the occluding facets put back, by albedo
/// (Jimenez et al. 2016, the cubic fit of their ground truth).
float3 multiBounce(float visibility, float3 albedo)
{
    float3 a = 2.0404 * albedo - 0.3324;
    float3 b = -4.7951 * albedo + 0.6417;
    float3 c = 2.7552 * albedo + 0.6903;
    return max(float3(visibility), ((visibility * a + b) * visibility + c) * visibility);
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
    /// Last frame's resolved image, pre-exposed: what screen-space reflections see.
    Texture2D<float4> previous;
    SamplerState linear;

    /// Screen-space reflection (HDRP's approach, linear march): follows `r` from `p` through the depth
    /// buffer and returns what it hits in last frame's image, scene luminance in rgb, and how far to trust
    /// it in a (0 where the ray left the screen, passed behind something thick or came back at the camera).
    float4 screenReflection(Frame f, float3 p, float3 r, float roughness)
    {
        if (f.jitter.z < 0.5 || dot(r, normalize(p - f.eye.xyz)) < -0.2)
            return float4(0.0);
        const int steps = 28;
        float travel = 0.04;
        float3 hit = float3(0.0);
        bool found = false;
        float2 uv = float2(0.0);
        for (int i = 0; i < steps; i++)
        {
            float3 q = p + r * travel;
            float4 c = clipOf(f, q);
            if (c.w <= 0.0)
                break;
            uv = float2(c.x / c.w * 0.5 + 0.5, 0.5 - c.y / c.w * 0.5);
            if (any(uv < 0.0) || any(uv > 1.0))
                break;
            float scene = viewDepth(f, depth.Load(int3(int2(uv * f.viewport.xy), 0)));
            float ray = c.w;
            float gap = ray - scene;
            if (gap > 0.0 && gap < 0.25 + travel * 0.08)
            {
                hit = q;
                found = true;
                break;
            }
            travel *= 1.16;
        }
        if (!found)
            return float4(0.0);
        float4 prev = transform(f.prevViewProj, float4(hit, 1.0));
        float2 prevUv = float2(prev.x / prev.w * 0.5 + 0.5, 0.5 - prev.y / prev.w * 0.5);
        float2 edge = saturate(min(prevUv, 1.0 - prevUv) * 12.0);
        float trust = edge.x * edge.y * saturate(1.0 - roughness * 2.5) * saturate(1.0 - travel / 12.0);
        float3 seen = previous.SampleLevel(linear, prevUv, 0.0).rgb / max(f.exposure.x, 1e-12);
        return float4(seen, trust);
    }

    [SkFeature("float32-filterable")]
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
        float3 sunLux = sunIlluminance(frame);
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
            float3 lw = lerp(body, skyRadiance(frame, normalize(r)), fv) + sunLux * spec * sun;
            float3 foamLight = (sunLux * saturate(l.y) * sun + skyDown) / PI * 0.8;
            lw = lerp(lw, foamLight, foam);
            return float4(lw * f.exposure.x, 1.0);
        }

        float3 base = g0.rgb;
        float4 gtao = occlusion.Load(px);
        float4 baked = surface.Load(px);
        float skyVisible = baked.z;
        float ao = g0.a * gtao.a * lerp(1.0, skyVisible, 0.55);
        // The bent normal points where the surface sees the most sky: ambient comes from there. The baked
        // one sees metres around; the screen-space one adds what is close.
        float3 bent = normalize(decodeOctahedral(baked.xy * 2.0 - 1.0) + (gtao.rgb * 2.0 - 1.0) * 0.5);
        float3 ambientN = normalize(lerp(n, bent, 0.4));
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

        // Image-based light, split-sum: the prefiltered sky for specular, its spherical harmonics for
        // diffuse along the bent normal. Occlusion bounces between the surface's own facets (multi-bounce,
        // Jimenez 2016), so bright rock darkens less in its creases than dark rock.
        float nv = max(dot(n, v), 1e-3);
        float2 envBrdf = environmentBrdf(frame, nv, roughness);
        float specularAlbedo = 0.04 * envBrdf.x + envBrdf.y;
        float3 r = reflect(-v, n);
        float horizon = saturate(1.0 + 1.1 * dot(r, n));
        float3 skyR = environmentSpecular(frame, r, roughness);
        if (roughness < 0.12)
            skyR = lerp(skyRadiance(frame, normalize(float3(r.x, max(r.y, 0.0), r.z))), skyR, roughness / 0.12);
        if (roughness < 0.4 && ambientTint.g > 0.99)
        {
            float4 seen = screenReflection(f, p + n * 0.02, r, roughness);
            skyR = lerp(skyR, seen.rgb, seen.a);
        }
        // Specular occlusion (Lagarde): little sky reaches a rough reflection from inside a crease.
        float specOcclusion = saturate(pow(nv + ao, exp2(-16.0 * roughness - 1.0)) - 1.0 + ao) * horizon * horizon;
        float3 visible = multiBounce(ao, base);
        float3 irradiance = ambientIrradiance(frame.ambient, ambientN);
        float3 ambient = (base / PI * irradiance * (1.0 - specularAlbedo) * visible + skyR * specularAlbedo * specOcclusion) * ambientTint;
        // Light the sunlit ground bounces up into rock that faces it: what the ground reflects of the sun and
        // sky, over the part of the surface's view the ground fills, and only as much as the surface is open.
        float3 groundLight = look.bed.rgb * (sunLux * saturate(l.y) * 0.75 + ambientIrradiance(frame.ambient, float3(0.0, 1.0, 0.0)));
        float facingDown = saturate(0.5 - 0.5 * ambientN.y);
        ambient += base / PI * groundLight / PI * facingDown * visible * ambientTint;
        if (look.grid.w == 2u)
            ambient += base / PI * lavaIlluminance(world, p + n * 0.05, n) * lerp(ao, 1.0, 0.5);

        float3 lum = (direct + ambient) * f.exposure.x + emission.Load(px).rgb;
        return float4(lum, 1.0);
    }
};

ParameterBlock<FrameBlock> frame;
ParameterBlock<WorldBlock> world;
