// Fluid surface. Reads: smoothed fluid depth, fluid thickness and what it carries (foam, temperature),
// the colour pyramid of the lit opaque scene, scene depth, the sky. Writes: the shaded fluid over the lit
// frame. This is where HDRP draws refractive transparents: after opaque lighting and the sky, reading the
// colour pyramid for what is seen through the surface. Normals are rebuilt from the smoothed depth.
//
//   water: refraction, Beer-Lambert absorption with in-scattering (shallow cyan, deep blue), Fresnel
//          reflection of the sky and the rocks, a sharp sun glint, foam where the flow is fast.
//   slime: thick absorption and scattering with a subsurface glow, two specular lobes for the gloss.
//   lava:  emission from temperature, a cooling crust with glowing seams, opaque.

import sk.gpu;
import sk.gpu.fullscreen;
import sk.noise;
import sk.color;
import "../../gfx/shaders/frame.slang";
import "../../gfx/shaders/sky.slang";
import "../../scene/shaders/world.slang";

static const float PI = 3.14159265;

struct Surface
{
    [SkUnfilterable] Texture2D<float> fluidDepth;
    Texture2D<float4> thickness;
    Texture2D<float4> pyramid;
    [SkUnfilterable] Texture2D<float> sceneDepth;
    StructuredBuffer<float4> medium;
    SamplerState linear;
    /// x: pyramid mip count, y: refraction strength, z: reflection of the scene, w: 0.
    float4 options;
};

ParameterBlock<FrameBlock> frame;
ParameterBlock<WorldBlock> world;
ParameterBlock<Surface> surface;

[SkShader("vertex")]
FullscreenVarying cover(uint id : SV_VertexID)
{
    return fullscreenVertex(id);
}

float3 positionAt(Frame f, float2 px, float z, float3 forward)
{
    float3 dir = rayDirection(f, px * f.viewport.zw);
    return f.eye.xyz + dir * (z / max(dot(dir, forward), 0.05));
}

float ggx(float3 n, float3 v, float3 l, float roughness)
{
    float3 h = normalize(v + l);
    float nl = saturate(dot(n, l));
    float nv = max(dot(n, v), 1e-3);
    float nh = saturate(dot(n, h));
    float a = max(roughness * roughness, 0.0015);
    float a2 = a * a;
    float d = a2 / (PI * pow(nh * nh * (a2 - 1.0) + 1.0, 2.0));
    float k = a * 0.5;
    return d * 0.25 / ((nl * (1.0 - k) + k) * (nv * (1.0 - k) + k)) * nl;
}

float fresnel(float cosTheta, float f0)
{
    return f0 + (1.0 - f0) * pow(1.0 - saturate(cosTheta), 5.0);
}

float sunVisibility(float3 p, float3 sun)
{
    float lit = 1.0;
    float t = 0.05;
    for (int i = 0; i < 20; i++)
    {
        float d = coarseDistance(world, p + sun * t);
        lit = min(lit, 8.0 * d / t);
        if (lit < 0.02 || t > 8.0)
            break;
        t += clamp(d, 0.05, 0.6);
    }
    return saturate(lit);
}

float sceneDepthAt(Frame f, float2 uv)
{
    int2 px = int2(clamp(uv, float2(0.0), float2(0.9999)) * f.viewport.xy);
    return surface.sceneDepth.Load(int3(px, 0));
}

float2 uvOf(Frame f, float3 world)
{
    float4 clip = clipOf(f, world);
    return float2(clip.x / clip.w * 0.5 + 0.5, 0.5 - clip.y / clip.w * 0.5);
}

float sceneDistanceAt(Frame f, float2 uv)
{
    float z = sceneDepthAt(f, uv);
    if (z >= 1.0)
        return 1e4;
    return length(worldFromDepth(f, uv, z) - f.eye.xyz);
}

float3 behind(Frame f, float2 uv, float mip)
{
    return surface.pyramid.SampleLevel(surface.linear, saturate(uv), mip).rgb;
}

/// What a ray reflected off the surface sees: the rocks where a few screen-space steps find them,
/// the sky elsewhere.
float3 reflection(Frame f, float3 p, float3 r)
{
    float3 sky = skyRadiance(f, normalize(float3(r.x, max(r.y, 0.01), r.z))) * f.exposure.x;
    if (surface.options.z <= 0.0)
        return sky;
    float t = 0.15;
    for (int i = 0; i < 14; i++)
    {
        float3 q = p + r * t;
        float4 clip = clipOf(f, q);
        if (clip.w <= 0.0)
            break;
        float2 uv = float2(clip.x / clip.w * 0.5 + 0.5, 0.5 - clip.y / clip.w * 0.5);
        if (any(uv < float2(0.0)) || any(uv > float2(1.0)))
            break;
        float z = sceneDepthAt(f, uv);
        float zq = clip.z / clip.w;
        if (z < zq && z < 1.0)
        {
            float gap = length(worldFromDepth(f, uv, z) - f.eye.xyz) - length(q - f.eye.xyz);
            if (gap > -0.6)
            {
                float edge = smoothstep(0.0, 0.1, min(min(uv.x, uv.y), min(1.0 - uv.x, 1.0 - uv.y)));
                return lerp(sky, behind(f, uv, 1.0), edge * surface.options.z);
            }
            break;
        }
        t *= 1.45;
    }
    return sky;
}

float3 blackbody(float temperature)
{
    float t = saturate(temperature);
    float3 srgb = kelvinToSrgb(700.0 + 1500.0 * t);
    return pow(srgb, float3(2.2)) * pow(t, 3.0);
}

[SkShader("fragment")]
float4 shadeSurface(FullscreenVarying v) : SV_Target
{
    Frame f = frame.view;
    SceneLook look = world.look;
    float2 px = v.position.xy;
    int2 ip = int2(px);
    float z = surface.fluidDepth.Load(int3(ip, 0));
    if (z <= 0.0)
        discard;

    float3 forward = rayDirection(f, float2(0.5, 0.5));
    float3 p = positionAt(f, px, z, forward);
    float zl = surface.fluidDepth.Load(int3(ip - int2(1, 0), 0));
    float zr = surface.fluidDepth.Load(int3(ip + int2(1, 0), 0));
    float zu = surface.fluidDepth.Load(int3(ip - int2(0, 1), 0));
    float zd = surface.fluidDepth.Load(int3(ip + int2(0, 1), 0));
    float3 dx = (zr > 0.0 && (abs(zr - z) < abs(z - zl) || zl <= 0.0)) ? positionAt(f, px + float2(1, 0), zr, forward) - p
                                                                    : p - positionAt(f, px - float2(1, 0), max(zl, 1e-3), forward);
    float3 dy = (zd > 0.0 && (abs(zd - z) < abs(z - zu) || zu <= 0.0)) ? positionAt(f, px + float2(0, 1), zd, forward) - p
                                                                    : p - positionAt(f, px - float2(0, 1), max(zu, 1e-3), forward);
    float3 n = normalize(cross(dy, dx));
    float3 toEye = normalize(f.eye.xyz - p);
    if (dot(n, toEye) < 0.0)
        n = -n;

    float4 th = surface.thickness.SampleLevel(surface.linear, v.uv, 0.0);
    float thick = max(th.x, 1e-4);
    float foamAmount = th.y / thick;
    float temperature = th.z / thick;
    float coverage = saturate(th.x / 0.015);

    float3 l = f.sunDir.xyz;
    float3 sunLux = sunIlluminance(f);
    float shadow = sunVisibility(p + n * 0.02, l);
    float3 skyLux = ambientIrradiance(frame.ambient, n);
    float nv = saturate(dot(n, toEye));
    uint style = look.grid.w;
    float time = f.eye.w;
    float mips = surface.options.x;

    float sceneDist = sceneDistanceAt(f, v.uv);
    float fluidDist = length(p - f.eye.xyz);
    float column = max(sceneDist - fluidDist, 0.0);
    bool underwater = surface.medium[0].x > 0.5;

    float3 colour;
    if (style == 2u)
    {
        float hot = saturate(temperature);
        float2 q = p.xz * look.lava.z;
        float crustNoise = fbm<Perlin>(float3(p * look.lava.z * 0.8 + float3(0.0, time * 0.03, 0.0)), 4.0) * 0.5 + 0.5;
        float crust = smoothstep(0.25, 0.75, (1.0 - hot) * 1.25 + (crustNoise - 0.5) * 0.9);
        float seams = 1.0 - smoothstep(0.0, 0.07, worleyEdge(q * 1.3 + crustNoise));
        float glowMask = (1.0 - crust) + seams * crust * hot * 1.4;
        float3 emission = blackbody(lerp(hot, 0.85, 0.15)) * look.lava.x * glowMask;
        float3 crustAlbedo = float3(0.05, 0.045, 0.042) * (0.7 + crustNoise * 0.6);
        float rough = lerp(0.3, 0.75, crust);
        float3 lit = crustAlbedo / PI * (sunLux * saturate(dot(n, l)) * shadow + skyLux)
            + sunLux * ggx(n, toEye, l, rough) * fresnel(dot(n, toEye), 0.04) * shadow
            + reflection(f, p, reflect(-toEye, n)) / f.exposure.x * fresnel(nv, 0.04) * (1.0 - crust) * 0.6;
        colour = lit * f.exposure.x + emission * f.exposure.x;
        return float4(colour * coverage, coverage);
    }

    float ior = look.absorption.w;
    float path = style == 0u ? min(thick, column) : thick;
    if (underwater)
        path = min(thick, fluidDist);
    float3 bent = refract(-toEye, n, 1.0 / ior);
    float reach = min(path, 2.0) * surface.options.y * look.foam.w;
    float2 refractUv = uvOf(f, p + bent * reach);
    if (sceneDistanceAt(f, refractUv) < fluidDist)
        refractUv = v.uv;
    float roughMip = style == 1u ? 2.5 : 0.6 + saturate(path * 0.3);
    float3 seen = behind(f, refractUv, min(roughMip, mips - 1.0));

    float3 sigma = look.absorption.rgb;
    float3 transmit = exp(-sigma * path);
    float3 scatterLight = (sunLux * saturate(l.y + 0.2) * (0.35 + 0.65 * shadow) * 0.22 + skyLux * 0.5) / PI;
    float3 inscatter = look.scatter.rgb * look.scatter.w * scatterLight * f.exposure.x;
    float3 through = seen * transmit + inscatter * (1.0 - transmit);

    float f0 = pow((ior - 1.0) / (ior + 1.0), 2.0);
    float fr = fresnel(nv, f0);
    float3 refl = reflection(f, p + n * 0.02, reflect(-toEye, n));
    float rough = look.water.w;
    float3 glint = sunLux * ggx(n, toEye, l, rough) * fresnel(dot(normalize(toEye + l), toEye), f0) * shadow;

    if (underwater)
    {
        float cosT = sqrt(max(1.0 - (1.0 - nv * nv) * ior * ior, 0.0));
        float tir = cosT <= 0.0 ? 1.0 : fresnel(cosT, f0);
        colour = lerp(skyRadiance(f, refract(-toEye, -n, ior)) * f.exposure.x * transmit, through, tir);
        return float4(colour, 1.0);
    }

    if (style == 1u)
    {
        float wrap = saturate((dot(n, l) + 0.6) / 1.6);
        float back = pow(saturate(dot(toEye, -l)), 3.0);
        float3 sss = look.scatter.rgb * (sunLux * (wrap * shadow + back * 0.8) + skyLux) / PI
            * exp(-sigma * thick * 0.25) * look.foam.z;
        float3 coat = sunLux * ggx(n, toEye, l, 0.06) * look.gloss.w * shadow
            + sunLux * ggx(n, toEye, l, 0.28) * look.gloss.rgb * 0.5 * shadow;
        colour = through * (1.0 - fr) + refl * fr * 1.2 + (coat + sss) * f.exposure.x;
        return float4(colour * coverage, coverage);
    }

    colour = through * (1.0 - fr) + refl * fr + glint * f.exposure.x;

    float streaks = fbm<Simplex>(float3(p.xz * 3.5, time * 0.15), 4.0) * 0.5 + 0.5;
    float cells = worleyEdge(p.xz * 5.0 + streaks * 1.5);
    float lace = smoothstep(0.12, 0.0, cells) * smoothstep(0.05, 0.4, foamAmount);
    float foam = saturate(foamAmount * look.foam.x * (0.55 + streaks * 0.9) - 0.15) + lace * 0.6 * look.foam.x;
    foam = smoothstep(0.0, 0.75, foam);
    float3 foamLight = (sunLux * saturate(dot(n, l) * 0.7 + 0.3) * shadow + skyLux) / PI * 0.85 * look.foam.y;
    colour = lerp(colour, foamLight * f.exposure.x, foam);
    return float4(colour * coverage, coverage);
}
