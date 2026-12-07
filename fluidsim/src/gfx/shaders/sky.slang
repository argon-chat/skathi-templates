// A clear-sky model in physical units: single Rayleigh and Mie scattering through a uniform slab
// atmosphere, with the air mass of Kasten and Young for the path length, under a layer of fbm cumulus.
// Sun illuminance in lux in, sky luminance in cd/m² out. Cheap enough to evaluate per pixel for the sky and for reflections.

module sky;

import sk.noise;
import "frame.slang";

static const float PI = 3.14159265358979;
/// Zenith optical depths: Rayleigh (8 km scale height) and ozone absorption.
static const float3 TAU_RAYLEIGH = float3(0.0455, 0.1056, 0.2648);
static const float3 TAU_OZONE = float3(0.0035, 0.0090, 0.0004);

public float airMass(float cosZenith)
{
    float c = max(cosZenith, -0.02);
    float zenithDeg = acos(clamp(c, -1.0, 1.0)) * (180.0 / PI);
    return 1.0 / max(c + 0.50572 * pow(max(96.07995 - zenithDeg, 1e-3), -1.6364), 0.026);
}

float3 tauMie(float turbidity)
{
    return float3(0.021, 0.022, 0.024) * turbidity;
}

/// The fraction of sunlight left after the atmosphere, for the sun in direction `sun`.
public float3 sunTransmittance(float3 sun, float turbidity)
{
    float3 tau = TAU_RAYLEIGH + tauMie(turbidity) + TAU_OZONE;
    float horizon = smoothstep(-0.035, 0.01, sun.y);
    return exp(-tau * airMass(sun.y)) * horizon;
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

/// Sky luminance (cd/m²) seen in direction `dir`, without the sun's disk.
public float3 skyRadiance(Frame f, float3 dir)
{
    float3 sun = f.sunDir.xyz;
    float turbidity = f.sky.x;
    float cosG = dot(dir, sun);
    float3 tR = TAU_RAYLEIGH;
    float3 tM = tauMie(turbidity);
    float3 tau = tR + tM;
    float pr = 3.0 / (16.0 * PI) * (1.0 + cosG * cosG);
    const float g = 0.78;
    float pm = (1.0 - g * g) / (4.0 * PI * pow(max(1.0 + g * g - 2.0 * g * cosG, 1e-4), 1.5));
    float up = max(dir.y, 0.0);
    float3 scatter = (tR * pr + tM * pm) / tau * (1.0 - exp(-tau * airMass(up)));
    // Light reaches a scattering point through about half the sun's path.
    float3 sunAtScatter = f.sunLight.rgb * exp(-(tau + TAU_OZONE) * airMass(sun.y) * 0.5) * smoothstep(-0.1, 0.02, sun.y);
    // Multiple scattering, roughly: a soft dome term that keeps twilight blue and fills the shadow side.
    float3 dome = f.sunLight.rgb * float3(0.0026, 0.0052, 0.0100) * smoothstep(-0.12, 0.25, sun.y) * (1.0 - up * 0.4);
    float3 sky = (sunAtScatter * scatter * 2.1 + dome) * f.sky.y;
    float cloud = cloudCover(dir, f.eye.w, f.sky.w);
    if (cloud > 0.0)
    {
        // Lit from above and through the edges toward the sun, filled by the sky dome.
        float3 sunLux = f.sunLight.rgb * sunTransmittance(sun, turbidity);
        float silver = pow(saturate(cosG), 6.0) * 1.6;
        float3 lit = sunLux * (0.32 + silver) * max(sun.y + 0.15, 0.05) / PI + dome * 2.6;
        float haze = smoothstep(0.02, 0.2, dir.y);
        sky = lerp(sky, lit * f.sky.y, cloud * 0.92 * haze);
    }
    if (dir.y < 0.0)
    {
        float3 groundLux = f.sunLight.rgb * sunTransmittance(sun, turbidity) * max(sun.y, 0.0) + dome * PI * 2.0;
        float3 groundL = f.ground.rgb / PI * groundLux;
        sky = lerp(sky, groundL, smoothstep(0.0, f.sky.z, -dir.y));
    }
    return sky;
}

/// Luminance of the sun's disk in direction `dir`, limb-darkened, zero outside it.
public float3 sunDisk(Frame f, float3 dir)
{
    float r = f.sunLight.w;
    float a = acos(clamp(dot(dir, f.sunDir.xyz), -1.0, 1.0));
    if (a > r * 1.15)
        return float3(0.0);
    float x = saturate(a / r);
    float limb = 1.0 - 0.6 * (1.0 - sqrt(max(1.0 - x * x, 0.0)));
    float edge = 1.0 - smoothstep(0.92, 1.15, a / r);
    float solidAngle = 2.0 * PI * (1.0 - cos(r));
    return f.sunLight.rgb * sunTransmittance(f.sunDir.xyz, f.sky.x) / solidAngle * limb * edge;
}

/// Sunlight arriving at the ground (lux), through the atmosphere.
public float3 sunIlluminance(Frame f)
{
    return f.sunLight.rgb * sunTransmittance(f.sunDir.xyz, f.sky.x);
}
