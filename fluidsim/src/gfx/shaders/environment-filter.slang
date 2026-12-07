// Environment: GGX prefilter. Reads: the captured sky cube. Writes one mip of the environment map, the
// sky convolved with the GGX lobe of that mip's roughness (split-sum, Karis 2013; n = v = r), sampled
// by importance. Runs per mip when the sky changes.

import sk.gpu;
import "cube.slang";

[SkWorkgroup(8, 8, 1)]
struct EnvironmentFilter : IComputeKernel
{
    TextureCube<float4> source;
    SamplerState linear;
    [SkFormat("rgba16float")] WTexture2DArray<float4> target;
    /// The roughness this mip is filtered for.
    float roughness;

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
        uint w, h, layers;
        target.GetDimensions(w, h, layers);
        if (id.x >= w || id.y >= h || id.z >= 6u)
            return;
        float3 n = cubeDirection(id.z, (float2(id.xy) + 0.5) / float2(float(w), float(h)));
        float3 up = abs(n.y) < 0.999 ? float3(0.0, 1.0, 0.0) : float3(1.0, 0.0, 0.0);
        float3 tx = normalize(cross(up, n));
        float3 ty = cross(n, tx);
        float a = max(roughness * roughness, 1e-3);
        float a2 = a * a;
        const uint count = 96u;
        float3 sum = float3(0.0);
        float weight = 0.0;
        for (uint i = 0u; i < count; i++)
        {
            float2 xi = float2((float(i) + 0.5) / float(count), radicalInverse(i));
            float phi = 6.2831853 * xi.y;
            float cosTheta = sqrt((1.0 - xi.x) / (1.0 + (a2 - 1.0) * xi.x));
            float sinTheta = sqrt(1.0 - cosTheta * cosTheta);
            float3 hv = tx * (sinTheta * cos(phi)) + ty * (sinTheta * sin(phi)) + n * cosTheta;
            float3 l = 2.0 * dot(n, hv) * hv - n;
            float nl = dot(n, l);
            if (nl <= 0.0)
                continue;
            sum += source.SampleLevel(linear, l, 0.0).rgb * nl;
            weight += nl;
        }
        target.Store(id, float4(sum / max(weight, 1e-4), 1.0));
    }
};
