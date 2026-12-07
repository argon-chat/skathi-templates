// Fluid depth smoothing: one direction of a narrow-range filter (Truong and Yuksel 2018). Reads: linear
// fluid depth. Writes: the same, smoothed. A Gaussian whose radius follows the particle size on screen,
// that ignores samples behind the centre by more than `range` (another surface) and pulls samples in
// front of it back to that range, so silhouettes stay put while the bumps of the spheres melt into
// one surface. Run horizontally then vertically, twice.

import sk.gpu;

struct NarrowRangeFilter : IFullscreenPass
{
    [SkUnfilterable] Texture2D<float> source;
    /// The step between taps in pixels: (1, 0) or (0, 1).
    float2 direction;
    /// World size of the filter (m) times the pixels a metre covers at distance 1.
    float worldRadius;
    float maxRadius;
    /// How far in depth a tap may be from the centre (m).
    float range;

    float4 shade(PassInput input)
    {
        int2 px = int2(input.px);
        float zc = source.Load(int3(px, 0));
        if (zc <= 0.0)
            return float4(0.0);
        float radius = min(worldRadius / zc, maxRadius);
        if (radius < 1.0)
            return float4(zc);
        float sigma = max(radius * 0.5, 0.5);
        float sum = zc;
        float total = 1.0;
        int taps = int(ceil(radius));
        int2 size;
        source.GetDimensions(size.x, size.y);
        for (int i = 1; i <= 32; i++)
        {
            if (i > taps)
                break;
            float w = exp(-float(i * i) / (2.0 * sigma * sigma));
            [ForceUnroll]
            for (int s = -1; s <= 1; s += 2)
            {
                int2 q = clamp(px + int2(direction * float(i * s)), int2(0), size - 1);
                float z = source.Load(int3(q, 0));
                if (z <= 0.0 || z > zc + range)
                    continue;
                z = max(z, zc - range);
                sum += z * w;
                total += w;
            }
        }
        return float4(sum / total);
    }
};
