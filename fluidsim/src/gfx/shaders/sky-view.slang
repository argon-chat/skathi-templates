// Sky: sky-view LUT. Reads: the transmittance and multiple-scattering LUTs, the sun's direction.
// Writes: the sky's radiance around the camera per unit of sun illuminance (192 x 108, horizon-relative,
// denser toward the horizon and the sun), single scattering marched in 32 steps plus the multiple
// scattering. Every pixel of sky, reflection and the environment map reads it. Runs when the sky changes.

import sk.gpu;
import "frame.slang";
import "atmosphere.slang";

[SkWorkgroup(8, 8)]
struct SkyView : IComputeKernel
{
    ConstantBuffer<Frame> view;
    Texture2D<float4> transmittance;
    Texture2D<float4> multiScatter;
    SamplerState linear;
    [SkFormat("rgba16float")] WTexture2D<float4> target;

    void run(uint3 id)
    {
        if (id.x >= uint(SKYVIEW_SIZE.x) || id.y >= uint(SKYVIEW_SIZE.y))
            return;
        Frame f = view;
        float h = max(f.eye.y, 0.0) * 0.001 + 0.002;
        float2 unit = float2(texCoordToUnit((float(id.x) + 0.5) / SKYVIEW_SIZE.x, SKYVIEW_SIZE.x),
            texCoordToUnit((float(id.y) + 0.5) / SKYVIEW_SIZE.y, SKYVIEW_SIZE.y));
        float viewMu, lightCos;
        skyViewParams(saturate(unit), h, viewMu, lightCos);
        float3 sunDir = f.sunDir.xyz;
        float sunMu = sunDir.y;
        float sunHorizontal = sqrt(saturate(1.0 - sunMu * sunMu));
        float3 sun = float3(sunHorizontal, sunMu, 0.0);
        float sz = sqrt(saturate(1.0 - viewMu * viewMu));
        float3 dir = float3(sz * lightCos, viewMu, sz * sqrt(saturate(1.0 - lightCos * lightCos)));
        float haze = f.sky.x / 2.0;
        float cosTheta = dot(dir, sun);
        float pr = rayleighPhase(cosTheta);
        float pm = miePhase(cosTheta);

        float r = PLANET_RADIUS + h;
        float ground = distanceToGround(r, viewMu);
        float span = ground >= 0.0 ? ground : distanceToTop(r, viewMu);
        const int steps = 32;
        float3 lum = float3(0.0);
        float3 throughput = float3(1.0);
        float previous = 0.0;
        for (int i = 0; i < steps; i++)
        {
            float s = (float(i) + 0.3) / float(steps);
            float t = span * s * s;
            float dt = t - previous;
            previous = t;
            float hs = heightAlong(h, viewMu, t);
            Medium m = mediumAt(hs, haze);
            float3 segment = exp(-m.extinction * dt);
            float3 up = normalize(float3(0.0, r, 0.0) + dir * t);
            float mus = dot(up, sun);
            float rs = PLANET_RADIUS + hs;
            float3 toSun = transmittance.SampleLevel(linear, transmittanceUv(hs, mus), 0.0).rgb;
            float shadow = distanceToGround(rs, mus) >= 0.0 ? 0.0 : 1.0;
            float3 multi = multiScatter.SampleLevel(linear, multiScatterUv(hs, mus), 0.0).rgb;
            float3 rayleigh = rayleighScattering(hs);
            float3 single = (rayleigh * pr + m.mie * pm) * toSun * shadow;
            float3 source = single + multi * m.scattering;
            float3 safe = max(m.extinction, float3(1e-9));
            lum += throughput * (source - source * segment) / safe;
            throughput *= segment;
        }
        target.Store(id.xy, float4(min(lum, float3(64.0)), 1.0));
    }
};
