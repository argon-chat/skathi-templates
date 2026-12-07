// Environment: BRDF LUT. Writes once, into the sky tables below the transmittance LUT: the split-sum scale (r) and bias (g) of GGX specular reflectance
// with Smith visibility, by n·v (u) and roughness (v), that turn the prefiltered environment into
// reflected light (Karis 2013).

import sk.gpu;

[SkWorkgroup(8, 8)]
struct BrdfLut : IComputeKernel
{
    [SkFormat("rgba16float")] WTexture2D<float4> target;

    float radicalInverse(uint bits)
    {
        bits = (bits << 16u) | (bits >> 16u);
        bits = ((bits & 0x55555555u) << 1u) | ((bits & 0xAAAAAAAAu) >> 1u);
        bits = ((bits & 0x33333333u) << 2u) | ((bits & 0xCCCCCCCCu) >> 2u);
        bits = ((bits & 0x0F0F0F0Fu) << 4u) | ((bits & 0xF0F0F0F0u) >> 4u);
        bits = ((bits & 0x00FF00FFu) << 8u) | ((bits & 0xFF00FF00u) >> 8u);
        return float(bits) * 2.3283064365386963e-10;
    }

    void run(uint3 id)
    {
        const uint w = 64u;
        const uint h = 64u;
        if (id.x >= w || id.y >= h)
            return;
        float nv = max((float(id.x) + 0.5) / float(w), 1e-3);
        float roughness = (float(id.y) + 0.5) / float(h);
        float3 v = float3(sqrt(1.0 - nv * nv), 0.0, nv);
        float a = roughness * roughness;
        float a2 = a * a;
        float k = a * 0.5;
        float scale = 0.0;
        float bias = 0.0;
        const uint count = 256u;
        for (uint i = 0u; i < count; i++)
        {
            float2 xi = float2((float(i) + 0.5) / float(count), radicalInverse(i));
            float phi = 6.2831853 * xi.y;
            float cosTheta = sqrt((1.0 - xi.x) / (1.0 + (a2 - 1.0) * xi.x));
            float sinTheta = sqrt(1.0 - cosTheta * cosTheta);
            float3 hv = float3(sinTheta * cos(phi), sinTheta * sin(phi), cosTheta);
            float3 l = 2.0 * dot(v, hv) * hv - v;
            float nl = saturate(l.z);
            float nh = saturate(hv.z);
            float vh = saturate(dot(v, hv));
            if (nl <= 0.0)
                continue;
            float g = (nl / (nl * (1.0 - k) + k)) * (nv / (nv * (1.0 - k) + k));
            float visibility = g * vh / max(nh * nv, 1e-5);
            float fc = pow(1.0 - vh, 5.0);
            scale += (1.0 - fc) * visibility;
            bias += fc * visibility;
        }
        target.Store(id.xy + uint2(0u, 64u), float4(scale / float(count), bias / float(count), 0.0, 1.0));
    }
};
