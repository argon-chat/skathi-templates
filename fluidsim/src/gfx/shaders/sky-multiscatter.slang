// Sky: multiple-scattering LUT (Hillaire 2020, section 5.5). Reads: the transmittance LUT. Writes, per
// altitude and sun angle (32 x 32), the light scattered twice and more, as the geometric series of an
// isotropic second-order term integrated over the sphere, ground bounce included. Runs when the sky
// changes.

import sk.gpu;
import "frame.slang";
import "atmosphere.slang";

[SkWorkgroup(8, 8)]
struct SkyMultiScatter : IComputeKernel
{
    ConstantBuffer<Frame> view;
    Texture2D<float4> transmittance;
    SamplerState linear;
    [SkFormat("rgba16float")] WTexture2D<float4> target;

    void run(uint3 id)
    {
        if (id.x >= uint(MULTISCATTER_SIZE.x) || id.y >= uint(MULTISCATTER_SIZE.y))
            return;
        float2 unit = (float2(id.xy) + 0.5) / MULTISCATTER_SIZE;
        float sunMu = unit.x * 2.0 - 1.0;
        float h = unit.y * (ATMOSPHERE_RADIUS - PLANET_RADIUS);
        float haze = view.sky.x / 2.0;
        float3 sun = float3(sqrt(saturate(1.0 - sunMu * sunMu)), sunMu, 0.0);
        float3 ground = view.ground.rgb;

        const uint directions = 64u;
        const int steps = 20;
        float3 second = float3(0.0);
        float3 transfer = float3(0.0);
        for (uint k = 0u; k < directions; k++)
        {
            float cz = 1.0 - 2.0 * (float(k) + 0.5) / float(directions);
            float a = float(k) * 2.39996323;
            float sz = sqrt(saturate(1.0 - cz * cz));
            float3 dir = float3(sz * cos(a), cz, sz * sin(a));
            float r = PLANET_RADIUS + h;
            float ground_t = distanceToGround(r, dir.y);
            float span = ground_t >= 0.0 ? ground_t : distanceToTop(r, dir.y);
            float3 throughput = float3(1.0);
            float3 lum = float3(0.0);
            float3 fms = float3(0.0);
            float dt = span / float(steps);
            for (int i = 0; i < steps; i++)
            {
                float t = (float(i) + 0.5) * dt;
                float hs = heightAlong(h, dir.y, t);
                Medium m = mediumAt(hs, haze);
                float3 segment = exp(-m.extinction * dt);
                float rs = PLANET_RADIUS + hs;
                float3 up = normalize(float3(0.0, r, 0.0) + dir * t);
                float mus = dot(up, sun);
                float3 toSun = transmittance.SampleLevel(linear, transmittanceUv(hs, mus), 0.0).rgb;
                float shadow = distanceToGround(rs, mus) >= 0.0 ? 0.0 : 1.0;
                float3 source = m.scattering * toSun * shadow / (4.0 * ATM_PI);
                float3 safe = max(m.extinction, float3(1e-9));
                lum += throughput * (source - source * segment) / safe;
                fms += throughput * (m.scattering - m.scattering * segment) / safe;
                throughput *= segment;
            }
            if (ground_t >= 0.0)
            {
                float3 up = normalize(float3(0.0, PLANET_RADIUS + h, 0.0) + dir * ground_t);
                float mus = saturate(dot(up, sun));
                float3 toSun = transmittance.SampleLevel(linear, transmittanceUv(0.0, mus), 0.0).rgb;
                lum += throughput * toSun * mus * ground / ATM_PI;
            }
            second += lum / float(directions);
            transfer += fms / float(directions);
        }
        float3 multi = second / max(float3(1.0) - transfer, float3(1e-3));
        target.Store(id.xy, float4(multi, 1.0));
    }
};
