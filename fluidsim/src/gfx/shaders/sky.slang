// The sky as every pass sees it: the physically based atmosphere's LUTs (`atmosphere.slang`) scaled by
// the sun's illuminance above the atmosphere, a layer of fbm cumulus lit by the sun through it and by
// the sky, and the ground below the horizon. Sun illuminance in lux in, luminance in cd/m² out.

module sky;

import sk.noise;
import "frame.slang";
import "atmosphere.slang";

static const float PI = 3.14159265358979;

/// The camera's altitude for the atmosphere (km).
public float skyAltitude(Frame f)
{
    return max(f.eye.y, 0.0) * 0.001 + 0.002;
}

/// The fraction of sunlight arriving at the camera's altitude through the atmosphere, for a sun in
/// direction `sun`, dimmed as it sets behind the planet.
public float3 sunTransmittance(FrameBlock fb, float3 sun)
{
    Frame f = fb.view;
    float h = skyAltitude(f);
    float3 t = fb.skyTables.SampleLevel(fb.skySampler, transmittanceUv(h, sun.y), 0.0).rgb;
    return t * smoothstep(-0.02, 0.01, sun.y);
}

/// How much cloud covers direction `dir`: a layer of fbm cumulus on a plane, drifting with time.
public float cloudCover(float3 dir, float time, float cover)
{
    if (dir.y <= 0.0 || cover <= 0.0)
        return 0.0;
    float2 q = dir.xz / (dir.y + 0.08) * 1.6 + float2(time * 0.012, time * 0.004);
    float n = fbm<Perlin>(q, 6.0) * 0.5 + 0.5;
    float detail = fbm<Perlin>(q * 4.3 + 11.0, 3.0) * 0.12;
    return smoothstep(1.0 - cover * 0.75, 1.15 - cover * 0.75, n + detail);
}

/// The clear sky's luminance (cd/m²) in direction `dir`, from the sky-view LUT.
public float3 clearSky(FrameBlock fb, float3 dir)
{
    Frame f = fb.view;
    float h = skyAltitude(f);
    float2 uv = skyViewUv(h, dir.y, lightViewCos(dir, f.sunDir.xyz));
    return fb.skyView.SampleLevel(fb.skySampler, uv, 0.0).rgb * f.sunLight.rgb * f.sky.y;
}

/// Sky luminance (cd/m²) seen in direction `dir`, without the sun's disk.
public float3 skyRadiance(FrameBlock fb, float3 dir)
{
    Frame f = fb.view;
    float3 sun = f.sunDir.xyz;
    float3 sky = clearSky(fb, float3(dir.x, max(dir.y, 0.0), dir.z));
    float cloud = cloudCover(dir, f.eye.w, f.sky.w);
    if (cloud > 0.0)
    {
        // Lit from above and through the edges toward the sun, filled by the sky around them.
        float3 sunLux = f.sunLight.rgb * sunTransmittance(fb, sun);
        float silver = pow(saturate(dot(dir, sun)), 6.0) * 1.6;
        float3 zenith = clearSky(fb, float3(0.0, 1.0, 0.0));
        float3 lit = sunLux * (0.32 + silver) * max(sun.y + 0.15, 0.05) / PI + zenith * 1.6;
        float haze = smoothstep(0.02, 0.2, dir.y);
        sky = lerp(sky, lit, cloud * 0.92 * haze);
    }
    if (dir.y < 0.0)
    {
        float3 zenith = clearSky(fb, float3(0.0, 1.0, 0.0));
        float3 groundLux = f.sunLight.rgb * sunTransmittance(fb, sun) * max(sun.y, 0.0) + zenith * PI;
        float3 groundL = f.ground.rgb / PI * groundLux;
        sky = lerp(sky, groundL, smoothstep(0.0, f.sky.z, -dir.y));
    }
    return sky;
}

/// Luminance of the sun's disk in direction `dir`, limb-darkened, zero outside it.
public float3 sunDisk(FrameBlock fb, float3 dir)
{
    Frame f = fb.view;
    float r = f.sunLight.w;
    float a = acos(clamp(dot(dir, f.sunDir.xyz), -1.0, 1.0));
    if (a > r * 1.15)
        return float3(0.0);
    float x = saturate(a / r);
    float limb = 1.0 - 0.6 * (1.0 - sqrt(max(1.0 - x * x, 0.0)));
    float edge = 1.0 - smoothstep(0.92, 1.15, a / r);
    float solidAngle = 2.0 * PI * (1.0 - cos(r));
    return f.sunLight.rgb * sunTransmittance(fb, f.sunDir.xyz) / solidAngle * limb * edge;
}

/// Sunlight arriving at the ground (lux), through the atmosphere.
public float3 sunIlluminance(FrameBlock fb)
{
    return fb.view.sunLight.rgb * sunTransmittance(fb, fb.view.sunDir.xyz);
}

/// Light scattered into a view ray over `dist` metres of air toward `dir`, and what of the scene behind
/// survives it: the sky-view LUT's in-scattering scaled by the optical depth of that much air at the
/// ground, which holds for the few hundred metres a scene spans.
public float4 aerialPerspective(FrameBlock fb, float3 dir, float dist)
{
    Frame f = fb.view;
    Medium m = mediumAt(skyAltitude(f), f.sky.x / 2.0);
    float3 transmit = exp(-m.extinction * dist * 0.001);
    float3 horizon = clearSky(fb, normalize(float3(dir.x, max(dir.y, 0.02), dir.z)));
    float3 inscatter = horizon * (1.0 - transmit);
    return float4(inscatter, dot(transmit, float3(0.2126, 0.7152, 0.0722)));
}

/// The sky's specular light in direction `r` for a surface of `roughness`: the prefiltered environment.
public float3 environmentSpecular(FrameBlock fb, float3 r, float roughness)
{
    return fb.environment.SampleLevel(fb.skySampler, r, saturate(roughness) * 5.0).rgb;
}

/// The split-sum scale and bias of specular reflectance for `nv` and `roughness` (Karis 2013).
public float2 environmentBrdf(FrameBlock fb, float nv, float roughness)
{
    return fb.skyTables.SampleLevel(fb.skySampler, brdfUv(nv, roughness), 0.0).rg;
}
