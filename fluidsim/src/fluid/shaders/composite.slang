// Fluid surface. Reads: smoothed fluid depth, fluid thickness and what it carries (foam, temperature),
// the fluid's velocity, the colour pyramid of the lit opaque scene, scene depth, the sky. Writes: the shaded fluid over the lit
// frame. This is where HDRP draws refractive transparents: after opaque lighting and the sky, reading the
// colour pyramid for what is seen through the surface. Normals are rebuilt from the smoothed depth.
//
//   water: refraction, Beer-Lambert absorption with in-scattering (shallow cyan, deep blue), Fresnel
//          reflection of the sky and the rocks, a sharp sun glint, ripples and capillary waves carried by
//          the flow (two-phase flow map) and calming where it runs fast, foam as lace and patches carried
//          the same way, denser where the particles churn.
//   slime: a cloudy body that hides more of the scene the thicker it is, a subsurface glow, bubbles held
//          in it, a lit rim and two specular lobes for the gloss.
//   lava:  emission from temperature, a cooling crust with glowing seams, opaque.

import sk.gpu;
import sk.gpu.fullscreen;
import sk.gpu.pack;
import sk.noise;
import "../../gfx/shaders/frame.slang";
import "../../gfx/shaders/sky.slang";
import "../../scene/shaders/world.slang";

static const float PI = 3.14159265;
/// Seconds a flow-mapped layer drifts before it restarts; two layers half a period apart hide the restart.
static const float FLOW_PERIOD = 1.8;

/// Where the two flow-map layers sample at `p` for a surface moving at `flow` (m/s), and how much each
/// weighs (Vlachos 2010): each drifts with the flow and fades out as it restarts.
void flowLayers(float2 p, float2 flow, float time, out float2 q0, out float2 q1, out float w0)
{
    float a = frac(time / FLOW_PERIOD);
    float b = frac(time / FLOW_PERIOD + 0.5);
    q0 = p - flow * a * FLOW_PERIOD;
    q1 = p - flow * b * FLOW_PERIOD + 17.3;
    w0 = 1.0 - abs(2.0 * a - 1.0);
}

/// Wind ripples and finer capillary waves at `q`, as a slope (x, z); capillaries calm in fast water.
float2 ripples(float2 q, float time, float capillary)
{
    float4 a = Perlin.derivatives(float3(q.x * 3.1, time * 0.7, q.y * 3.1));
    float4 b = Perlin.derivatives(float3(q.x * 7.7 + 4.0, time * 1.3, q.y * 7.7 - 2.0));
    float4 c = Perlin.derivatives(float3(q.x * 19.0 - 9.0, time * 2.6, q.y * 19.0 + 5.0));
    return float2(a.y, a.w) + float2(b.y, b.w) * 0.45 + float2(c.y, c.w) * 0.16 * capillary;
}

/// Foam's shape at `q`: bubble walls between cells of two sizes, and patches between them.
float foamPattern(float2 q)
{
    float drift = fbm<Simplex>(float3(q * 3.3, 0.0), 4.0) * 0.5 + 0.5;
    float walls = smoothstep(0.05, 0.0, worleyEdge(q * 14.0 + drift * 1.6));
    float rims = smoothstep(0.1, 0.0, worleyEdge(q * 4.6 + drift * 0.9));
    return walls * 0.45 + rims * 0.35 + drift * 0.6;
}

struct Surface
{
    [SkUnfilterable] Texture2D<float> fluidDepth;
    Texture2D<float4> thickness;
    /// The fluid's velocity (m/s) weighted by thickness, as the thickness pass adds it up.
    Texture2D<float4> flow;
    Texture2D<float4> pyramid;
    [SkUnfilterable] Texture2D<float> sceneDepth;
    StructuredBuffer<float4> medium;
    SamplerState linear;
    /// Where ray-traced reflections hit the scenery (`gfx/shaders/traced/reflections.slang`), read where
    /// `options.w` is 1.
    [SkUnfilterable] Texture2D<float4> tracedHits;
    /// x: pyramid mip count, y: refraction strength, z: reflection of the scene, w: 1 with ray-traced reflections.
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

/// What the ray-traced reflection at pixel `ip` hit, seen along `r` from `p`: the lit frame where the hit
/// is on screen and nothing hides it, else the hit lit here by the sun and sky from its normal, with the
/// scene's rock as its colour. The rays left along the smoothed surface's normal; `r` adds the ripples,
/// so the hit's distance is reused along it.
float3 tracedReflection(Frame f, float3 p, float3 r, int2 ip, float3 sky)
{
    float4 hit = surface.tracedHits.Load(int3(ip, 0));
    if (hit.x < 0.0)
        return sky;
    float3 n = decodeOctahedral(hit.yz);
    float3 lux = sunIlluminance(frame) * saturate(dot(n, f.sunDir.xyz)) * hit.w + ambientIrradiance(frame.ambient, n);
    float3 lit = world.look.rock.rgb / PI * lux * f.exposure.x;
    float3 q = p + r * hit.x;
    float4 clip = clipOf(f, q);
    if (clip.w > 0.0)
    {
        float2 uv = float2(clip.x / clip.w * 0.5 + 0.5, 0.5 - clip.y / clip.w * 0.5);
        float edge = smoothstep(0.0, 0.05, min(min(uv.x, uv.y), min(1.0 - uv.x, 1.0 - uv.y)));
        float far = length(q - f.eye.xyz);
        if (edge > 0.0 && abs(sceneDistanceAt(f, uv) - far) < 0.1 + far * 0.03)
            lit = lerp(lit, behind(f, uv, 1.0), edge);
    }
    return lerp(sky, lit, surface.options.z);
}

/// What a ray reflected off the surface at pixel `ip` sees: the scenery the ray-traced reflections hit,
/// or without them the rocks where a few screen-space steps find them; the sky elsewhere.
float3 reflection(Frame f, float3 p, float3 r, int2 ip)
{
    float3 sky = skyRadiance(frame, normalize(float3(r.x, max(r.y, 0.01), r.z))) * f.exposure.x;
    if (surface.options.z <= 0.0)
        return sky;
    if (surface.options.w > 0.5)
        return tracedReflection(f, p, r, ip, sky);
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

[SkFeature("float32-filterable")]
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
    float3 velocity = surface.flow.SampleLevel(surface.linear, v.uv, 0.0).xyz / thick;
    float2 drift = velocity.xz;
    float flowSpeed = length(velocity);
    float foamAmount = th.y / thick;
    float temperature = th.z / thick;
    float coverage = smoothstep(0.0, 0.05, th.x);
    if (look.grid.w == 0u)
    {
        // The simulated water hands over to the open sea at the domain's sides instead of ending in a wall.
        float2 lo = look.domain.xz;
        float2 hi = look.domain.xz + (float2(look.grid.xz) - 1.0) * look.domain.w;
        float2 inside = min(p.xz - lo, hi - p.xz);
        coverage *= smoothstep(0.08, 0.45, min(inside.x, inside.y));
        // At the wave paddle the open sea, eased to this water's level there, takes over.
        float mouth = smoothstep(1.6, 1.2, abs(p.z - (lo.y + hi.y) * 0.5));
        coverage *= lerp(1.0, smoothstep(0.08, 0.6, p.x - look.waves.x), mouth);
    }

    float time = f.eye.w;
    uint style = look.grid.w;
    float fluidDist = length(p - f.eye.xyz);
    float2 q0, q1;
    float w0;
    flowLayers(p.xz, drift, time, q0, q1, w0);
    if (style != 2u)
    {
        // Ripples finer than the particles, carried by the flow: wind on water, a faint wobble on slime.
        // They fade out where a pixel covers them and under foam.
        float capillary = saturate(1.0 - flowSpeed / 1.2) * saturate(1.0 - fluidDist / 8.0);
        float2 slope = ripples(q0, time, capillary) * w0 + ripples(q1, time, capillary) * (1.0 - w0);
        float strength = (style == 0u ? 1.0 : 0.25) * saturate(1.4 - fluidDist / 18.0) * (1.0 - saturate(foamAmount * 2.0));
        float3 g = float3(slope.x, 0.0, slope.y) * 0.1 * strength;
        g -= n * dot(g, n);
        n = normalize(n - g);
    }

    float3 l = f.sunDir.xyz;
    float3 sunLux = sunIlluminance(frame);
    float shadow = sunVisibility(p + n * 0.02, l);
    float3 skyLux = ambientIrradiance(frame.ambient, n);
    float nv = saturate(dot(n, toEye));
    float mips = surface.options.x;

    float sceneDist = sceneDistanceAt(f, v.uv);
    float column = max(sceneDist - fluidDist, 0.0);
    bool underwater = surface.medium[0].x > 0.5;

    float3 colour;
    if (style == 2u)
    {
        float hot = saturate(temperature);
        float2 q = p.xz * look.lava.z;
        float crustNoise = fbm<Perlin>(float3(p * look.lava.z * 0.8 + float3(0.0, time * 0.03, 0.0)), 4.0) * 0.5 + 0.5;
        float crust = smoothstep(0.25, 0.75, (1.0 - hot) * 1.25 + (crustNoise - 0.5) * 0.9);
        // Plates of every size: big ones split by wide seams where the melt is hotter, small cracks within.
        float width = 0.025 + 0.1 * hot;
        float plates = 1.0 - smoothstep(0.0, width, worleyEdge(q * 1.1 + crustNoise * 1.4));
        float cracks = 1.0 - smoothstep(0.0, width * 0.45, worleyEdge(q * 3.3 + crustNoise * 2.0 + 7.0));
        float seams = saturate(plates + cracks * smoothstep(0.35, 0.65, crustNoise) * 0.6);
        // The crust's seams show the hotter melt beneath; the open flow shows its own temperature.
        // Open melt is never one flat colour: cooler skin drifts over it in streaks.
        float churn = fbm<Perlin>(p * 2.6 + float3(0.0, time * 0.35, 0.0), 3.0) * 0.5 + 0.5;
        float melt = saturate(min(hot, 1.0) - 0.4 * churn * churn - 0.05);
        float3 emission = lavaRadiance(look, melt) * (1.0 - crust) + lavaRadiance(look, saturate(melt + 0.1)) * seams * crust;
        float3 crustAlbedo = float3(0.05, 0.045, 0.042) * (0.7 + crustNoise * 0.6);
        float rough = lerp(0.3, 0.75, crust);
        float3 lit = crustAlbedo / PI * (sunLux * saturate(dot(n, l)) * shadow + skyLux)
            + sunLux * ggx(n, toEye, l, rough) * fresnel(dot(n, toEye), 0.04) * shadow
            + reflection(f, p, reflect(-toEye, n), ip) / f.exposure.x * fresnel(nv, 0.04) * (1.0 - crust) * 0.12;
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
    // Off the screen there is nothing to refract: a clamped edge row would smear into streaks.
    float2 margin = min(refractUv, 1.0 - refractUv);
    refractUv = lerp(v.uv, refractUv, saturate(min(margin.x, margin.y) * 25.0));
    float roughMip = style == 1u ? 2.5 : 0.6 + saturate(path * 0.3);
    float3 seen = behind(f, refractUv, min(roughMip, mips - 1.0));

    float3 sigma = look.absorption.rgb;
    float3 transmit = exp(-sigma * path);
    float3 scatterLight = (sunLux * saturate(l.y + 0.2) * (0.35 + 0.65 * shadow) * 0.22 + skyLux * 0.5) / PI;
    float3 inscatter = look.scatter.rgb * look.scatter.w * scatterLight * f.exposure.x;
    float3 through = seen * transmit + inscatter * (1.0 - transmit);

    float f0 = pow((ior - 1.0) / (ior + 1.0), 2.0);
    float fr = fresnel(nv, f0);
    float3 refl = reflection(f, p + n * 0.02, reflect(-toEye, n), ip);
    float rough = look.water.w;
    float3 glint = sunLux * ggx(n, toEye, l, rough) * fresnel(dot(normalize(toEye + l), toEye), f0) * shadow;

    if (underwater)
    {
        float cosT = sqrt(max(1.0 - (1.0 - nv * nv) * ior * ior, 0.0));
        float tir = cosT <= 0.0 ? 1.0 : fresnel(cosT, f0);
        colour = lerp(skyRadiance(frame, refract(-toEye, -n, ior)) * f.exposure.x * transmit, through, tir);
        return float4(colour, 1.0);
    }

    if (style == 1u)
    {
        // Slime is cloudy: light scatters inside it, so the deeper the body the more of what is behind
        // gives way to its own lit colour. Bubbles hang in it and catch the light at their rims.
        float wrap = saturate((dot(n, l) + 0.6) / 1.6);
        float back = pow(saturate(dot(toEye, -l)), 3.0);
        float3 body = look.scatter.rgb * (sunLux * (wrap * shadow + back * 0.8) + skyLux) / PI * look.foam.z;
        float cloud = 1.0 - exp(-thick * look.scatter.w * 9.0);
        Cell3 c = worley(p * 11.0 + float3(0.0, -time * 0.25, 0.0));
        float size = 0.08 + 0.25 * pow(float(c.id & 255u) / 255.0, 2.0);
        float inside = step(0.85, float((c.id >> 8u) & 255u) / 255.0) * smoothstep(0.04, 0.15, thick);
        float rim = smoothstep(size, size - 0.025, c.f1) * smoothstep(size - 0.08, size - 0.025, c.f1);
        float glint = smoothstep(size * 0.35, size * 0.1, c.f1);
        float3 bubbles = (sunLux * 0.3 * shadow + skyLux) / PI * (rim * 0.35 + glint * 1.2) * inside;
        cloud *= 1.0 - smoothstep(size, size * 0.6, c.f1) * inside * 0.5;
        float edge = pow(1.0 - nv, 3.0);
        float3 coat = sunLux * ggx(n, toEye, l, 0.06) * look.gloss.w * shadow
            + sunLux * ggx(n, toEye, l, 0.28) * look.gloss.rgb * 0.5 * shadow;
        float3 inner = lerp(through, body * f.exposure.x, cloud * 0.85);
        colour = inner * (1.0 - fr) + refl * fr * 1.2 + (coat + bubbles + look.scatter.rgb * skyLux / PI * edge * 0.6) * f.exposure.x;
        return float4(colour * coverage, coverage);
    }

    colour = through * (1.0 - fr) + refl * fr + glint * f.exposure.x;

    // Foam: as the particles churn more, lace thickens into patches, but holes stay open between them.
    float density = saturate(foamAmount * look.foam.x * 0.85);
    float shape = foamPattern(q0) * w0 + foamPattern(q1) * (1.0 - w0);
    float edge = 0.95 - 0.8 * density;
    float foam = smoothstep(edge, edge + 0.3, shape) * smoothstep(0.02, 0.12, density) * lerp(0.6, 0.95, density);
    float3 foamLight = (sunLux * saturate(dot(n, l) * 0.7 + 0.3) * shadow + skyLux) / PI * 0.85 * look.foam.y;
    colour = lerp(colour, foamLight * f.exposure.x, foam);
    return float4(colour * coverage, coverage);
}
