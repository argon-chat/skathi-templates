// Ambient probe. Reads: the sky model through the frame constants. Writes: nine spherical-harmonic
// coefficients of the sky's radiance, which the lighting passes turn into diffuse sky light. Runs
// only when the sky changes, before anything is lit (HDRP updates its ambient probe the same way).

import sk.gpu;
import "frame.slang";
import "sky.slang";

static const uint SAMPLES = 1024u;

[SkWorkgroup(9)]
struct AmbientProbe : IComputeKernel
{
    ConstantBuffer<Frame> view;
    RWStructuredBuffer<float4> coefficients;

    void run(uint3 id)
    {
        uint k = id.x;
        if (k >= 9u)
            return;
        Frame f = view;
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
            sum += skyRadiance(f, d) * basis[k];
        }
        coefficients[k] = float4(sum * (4.0 * 3.14159265 / float(SAMPLES)), 0.0);
    }
};
