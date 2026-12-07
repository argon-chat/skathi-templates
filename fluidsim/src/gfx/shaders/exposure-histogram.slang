// Exposure: luminance histogram. Reads: the anti-aliased frame (pre-exposed linear HDR), every second
// pixel each way. Writes: 64 bins of log2 scene luminance (cd/m²), centre-weighted, which the CPU reads
// back a few frames later to set the next frames' exposure (HDRP's histogram exposure).

import sk.gpu;

public static const uint EXPOSURE_BINS = 64u;

struct Bin
{
    uint stamp;
    Atomic<uint> count;
};

[SkWorkgroup(8, 8)]
struct ExposureHistogram : IComputeKernel
{
    [SkUnfilterable] Texture2D<float4> source;
    RWStructuredBuffer<Bin> bins;
    /// x: 1 / pre-exposure; y: log2 luminance of the first bin; z: log2 range the bins span.
    float4 range;

    void run(uint3 id)
    {
        uint w, h;
        source.GetDimensions(w, h);
        uint2 px = id.xy * 2u;
        if (px.x >= w || px.y >= h)
            return;
        float3 c = source.Load(int3(int2(px), 0)).rgb * range.x;
        float lum = dot(c, float3(0.2126, 0.7152, 0.0722));
        if (lum <= 1e-4)
            return;
        float t = saturate((log2(lum) - range.y) / range.z);
        uint bin = min(uint(t * float(EXPOSURE_BINS)), EXPOSURE_BINS - 1u);
        float2 uv = (float2(px) + 0.5) / float2(float(w), float(h)) - 0.5;
        uint weight = 1u + uint(3.0 * saturate(1.0 - length(uv * float2(1.2, 1.6))));
        bins[bin].count.add(weight);
    }
};
