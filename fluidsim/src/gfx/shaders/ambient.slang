// Ambient probe. Reads: the captured sky cube. Writes: nine spherical-harmonic coefficients of the
// sky's radiance into a staging buffer the frame copies into its own, which the lighting passes turn
// into diffuse sky light. Runs only when the sky changes, before anything is lit (HDRP updates its
// ambient probe the same way).

import sk.gpu;

static const uint SAMPLES = 2048u;

[SkWorkgroup(9)]
struct AmbientProbe : IComputeKernel
{
    TextureCube<float4> sky;
    SamplerState linear;
    RWStructuredBuffer<float4> coefficients;

    void run(uint3 id)
    {
        uint k = id.x;
        if (k >= 9u)
            return;
        float3 sum = float3(0.0);
        const float golden = 2.39996323;
        for (uint i = 0u; i < SAMPLES; i++)
        {
            float y = 1.0 - (float(i) + 0.5) / float(SAMPLES) * 2.0;
            float r = sqrt(max(1.0 - y * y, 0.0));
            float a = golden * float(i);
            float3 d = float3(cos(a) * r, y, sin(a) * r);
            float basis[9] = {
                0.282095, 0.488603 * d.y, 0.488603 * d.z, 0.488603 * d.x, 1.092548 * d.x * d.y,
                1.092548 * d.y * d.z, 0.315392 * (3.0 * d.z * d.z - 1.0), 1.092548 * d.x * d.z,
                0.546274 * (d.x * d.x - d.y * d.y)
            };
            sum += sky.SampleLevel(linear, d, 2.0).rgb * basis[k];
        }
        coefficients[k] = float4(sum * (4.0 * 3.14159265 / float(SAMPLES)), 0.0);
    }
};
