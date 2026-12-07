// A physically based atmosphere (Hillaire 2020, "A Scalable and Production Ready Sky and Atmosphere
// Rendering Technique"): Rayleigh and Mie scattering and ozone absorption over a spherical planet, with
// multiple scattering folded into a small LUT. Distances in kilometres, the ground at altitude 0, up is
// +y. Radiance here is per unit of sun illuminance above the atmosphere; callers scale by the sun.
//
// The LUT mappings follow Bruneton and Hillaire: the transmittance LUT by horizon distance and distance
// to the top, the sky-view LUT horizon-relative and quadratic in both axes, so the horizon and the
// sun's side of the sky get the texels.

module atmosphere;

public static const float ATM_PI = 3.14159265358979;
public static const float PLANET_RADIUS = 6360.0;
public static const float ATMOSPHERE_RADIUS = 6460.0;
public static const float2 TRANSMITTANCE_SIZE = float2(256.0, 64.0);
public static const float2 MULTISCATTER_SIZE = float2(32.0, 32.0);
/// The transmittance LUT fills the top 256 x 64 of the sky tables; the split-sum BRDF (64 x 64) sits
/// below it at the left, so the frame block binds one texture for both.
public static const float2 SKY_TABLES_SIZE = float2(256.0, 128.0);
public static const float BRDF_SIZE = 64.0;
public static const float2 SKYVIEW_SIZE = float2(192.0, 108.0);

public struct Medium
{
    public float3 scattering;
    public float3 extinction;
    public float3 mie;
};

/// Rayleigh, Mie and ozone at altitude `h` (km); `haze` scales the aerosols (1 for a clear day).
public Medium mediumAt(float h, float haze)
{
    float3 rayleigh = float3(5.802e-3, 13.558e-3, 33.1e-3) * exp(-h / 8.0);
    float mieDensity = exp(-h / 1.2) * haze;
    float3 mieScattering = float3(3.996e-3) * mieDensity;
    float3 mieExtinction = float3(4.44e-3) * mieDensity;
    float3 ozone = float3(0.650e-3, 1.881e-3, 0.085e-3) * max(0.0, 1.0 - abs(h - 25.0) / 15.0);
    Medium m;
    m.scattering = rayleigh + mieScattering;
    m.extinction = rayleigh + mieExtinction + ozone;
    m.mie = mieScattering;
    return m;
}

public float3 rayleighScattering(float h)
{
    return float3(5.802e-3, 13.558e-3, 33.1e-3) * exp(-h / 8.0);
}

public float rayleighPhase(float c)
{
    return 3.0 / (16.0 * ATM_PI) * (1.0 + c * c);
}

/// Cornette-Shanks: Henyey-Greenstein with the Rayleigh-like `1 + cos²` restored.
public float miePhase(float c)
{
    const float g = 0.8;
    float g2 = g * g;
    float k = 3.0 / (8.0 * ATM_PI) * (1.0 - g2) / (2.0 + g2);
    float d = max(1.0 + g2 - 2.0 * g * c, 1e-4);
    return k * (1.0 + c * c) / (d * sqrt(d));
}

float horizonDistance(float h)
{
    return sqrt(max(h * (2.0 * PLANET_RADIUS + h), 0.0));
}

/// Distance along a ray from radius `r` with cos-zenith `mu` to the top of the atmosphere.
public float distanceToTop(float r, float mu)
{
    float b = 2.0 * r * mu;
    float c = (r - ATMOSPHERE_RADIUS) * (r + ATMOSPHERE_RADIUS);
    float disc = b * b - 4.0 * c;
    if (disc <= 0.0)
        return 0.0;
    float q = -0.5 * (b + (b >= 0.0 ? 1.0 : -1.0) * sqrt(disc));
    return max(max(q, c / q), 0.0);
}

/// Distance to the ground along the ray, or -1 when it misses.
public float distanceToGround(float r, float mu)
{
    float b = 2.0 * r * mu;
    if (b >= 0.0)
        return -1.0;
    float c = (r - PLANET_RADIUS) * (r + PLANET_RADIUS);
    if (c <= 0.0)
        return 0.0;
    float disc = b * b - 4.0 * c;
    if (disc < 0.0)
        return -1.0;
    float q = -0.5 * (b - sqrt(disc));
    return min(q, c / q);
}

/// Altitude at distance `t` along a ray leaving altitude `h` with cos-zenith `mu`.
public float heightAlong(float h, float mu, float t)
{
    float r = PLANET_RADIUS + h;
    float along = t * t + 2.0 * r * t * mu;
    float rt = sqrt(max(along + r * r, 0.0));
    return max((along + h * (2.0 * PLANET_RADIUS + h)) / max(rt + PLANET_RADIUS, 1e-6), 0.0);
}

public float unitToTexCoord(float x, float size)
{
    return 0.5 / size + x * (1.0 - 1.0 / size);
}

public float texCoordToUnit(float u, float size)
{
    return (u - 0.5 / size) / (1.0 - 1.0 / size);
}

public float2 transmittanceUv(float h, float mu)
{
    float r = PLANET_RADIUS + h;
    float top = horizonDistance(ATMOSPHERE_RADIUS - PLANET_RADIUS);
    float rho = horizonDistance(h);
    float d = distanceToTop(r, mu);
    float dMin = ATMOSPHERE_RADIUS - r;
    float dMax = rho + top;
    float2 unit = float2(saturate((d - dMin) / max(dMax - dMin, 1e-6)), saturate(rho / top));
    return float2(unitToTexCoord(unit.x, TRANSMITTANCE_SIZE.x), unitToTexCoord(unit.y, TRANSMITTANCE_SIZE.y) * 0.5);
}

public void transmittanceParams(float2 unit, out float h, out float mu)
{
    float top = horizonDistance(ATMOSPHERE_RADIUS - PLANET_RADIUS);
    float rho = top * unit.y;
    h = rho * rho / (sqrt(rho * rho + PLANET_RADIUS * PLANET_RADIUS) + PLANET_RADIUS);
    float r = PLANET_RADIUS + h;
    float dMin = ATMOSPHERE_RADIUS - r;
    float dMax = rho + top;
    float d = dMin + unit.x * (dMax - dMin);
    mu = d <= 0.0 ? 1.0 : clamp((top * top - rho * rho - d * d) / (2.0 * r * d), -1.0, 1.0);
}

/// Where the split-sum BRDF for `nv` and `roughness` sits in the sky tables.
public float2 brdfUv(float nv, float roughness)
{
    float2 texel = 0.5 + float2(saturate(nv), saturate(roughness)) * (BRDF_SIZE - 1.0);
    return (texel + float2(0.0, TRANSMITTANCE_SIZE.y)) / SKY_TABLES_SIZE;
}

public float2 multiScatterUv(float h, float sunMu)
{
    float2 unit = float2(saturate(0.5 + 0.5 * sunMu), saturate(h / (ATMOSPHERE_RADIUS - PLANET_RADIUS)));
    return float2(unitToTexCoord(unit.x, MULTISCATTER_SIZE.x), unitToTexCoord(unit.y, MULTISCATTER_SIZE.y));
}

float zenithHorizonAngle(float h)
{
    float r = PLANET_RADIUS + h;
    return ATM_PI - acos(clamp(horizonDistance(h) / r, 0.0, 1.0));
}

/// The sky-view LUT's coordinates for a view direction with cos-zenith `viewMu`, its azimuth from the
/// sun's having cosine `lightCos`, seen from altitude `h`.
public float2 skyViewUv(float h, float viewMu, float lightCos)
{
    float horizon = zenithHorizonAngle(h);
    float beta = ATM_PI - horizon;
    float zenith = acos(clamp(viewMu, -1.0, 1.0));
    float v = zenith < horizon ? 0.5 * (1.0 - sqrt(max(1.0 - zenith / horizon, 0.0)))
        : 0.5 + 0.5 * sqrt(saturate((zenith - horizon) / max(beta, 1e-6)));
    float u = sqrt(saturate(0.5 * (1.0 - lightCos)));
    return float2(unitToTexCoord(u, SKYVIEW_SIZE.x), unitToTexCoord(saturate(v), SKYVIEW_SIZE.y));
}

public void skyViewParams(float2 unit, float h, out float viewMu, out float lightCos)
{
    float horizon = zenithHorizonAngle(h);
    float beta = ATM_PI - horizon;
    float zenith;
    if (unit.y < 0.5)
    {
        float t = 1.0 - unit.y * 2.0;
        zenith = horizon * (1.0 - t * t);
    }
    else
    {
        float t = (unit.y - 0.5) * 2.0;
        zenith = horizon + beta * t * t;
    }
    viewMu = cos(zenith);
    lightCos = 1.0 - 2.0 * unit.x * unit.x;
}

/// The cosine of the azimuth between `dir` and `sun` about the vertical.
public float lightViewCos(float3 dir, float3 sun)
{
    float2 v = dir.xz;
    float2 s = sun.xz;
    float lv = length(v);
    float ls = length(s);
    if (lv < 1e-5 || ls < 1e-5)
        return 1.0;
    return clamp(dot(v / lv, s / ls), -1.0, 1.0);
}
