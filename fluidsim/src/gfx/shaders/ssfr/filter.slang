// Fluid depth smoothing: one direction of a narrow-range filter (Truong and Yuksel 2018), fitted to the
// local slope. Reads: linear fluid depth. Writes: the same, smoothed. A Gaussian whose radius follows the
// particle size on screen. Each tap is compared with the plane through the centre along this direction
// rather than with the centre's depth, so a surface seen at a grazing angle, whose depth changes fast from
// pixel to pixel, is smoothed as a whole instead of breaking into terraces. Taps behind that plane fade out
// over `range`, as they belong to another surface; taps just in front of it are pulled back to it, so
// silhouettes stay put while the bumps of the spheres melt into one surface, and taps far in front fade. Run horizontally then
// vertically, a few times: the first round against the centre's depth, to melt the spheres, the later
// ones against the plane.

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
    /// 1 to compare taps with the plane through the centre along the local slope, 0 with its depth alone.
    /// Only for input already smoothed once: the slope of raw spheres is noise.
    float fitPlane;

    float depthAt(int2 q, int2 size)
    {
        return source.Load(int3(clamp(q, int2(0), size - 1), 0));
    }

    float4 shade(PassInput input)
    {
        int2 px = int2(input.px);
        int2 size;
        source.GetDimensions(size.x, size.y);
        float zc = depthAt(px, size);
        if (zc <= 0.0)
            return float4(0.0);
        float radius = min(worldRadius / zc, maxRadius);
        if (radius < 1.0)
            return float4(zc);

        // The slope along this direction, measured half the filter's width away on each side so the bumps
        // of single spheres average out. Where the two sides and the centre do not lie on one line, as
        // at a silhouette, the slope of the side that continues the centre's surface.
        int2 step = int2(direction);
        float sigma = max(radius * 0.5, 0.5);
        float sum = 0.0;
        float total = 1.0;
        int taps = int(ceil(radius));
        float slope = 0.0;
        if (fitPlane > 0.5)
        {
            int k = max(1, taps / 2);
            float zn = depthAt(px - step * k, size);
            float zp = depthAt(px + step * k, size);
            float bend = abs(zp + zn - 2.0 * zc);
            if (zn > 0.0 && zp > 0.0 && bend < range)
                slope = (zp - zn) / float(2 * k);
            else if (zp > 0.0 && (zn <= 0.0 || abs(zp - zc) < abs(zc - zn)) && abs(zp - zc) < range * float(k))
                slope = (zp - zc) / float(k);
            else if (zn > 0.0 && abs(zc - zn) < range * float(k))
                slope = (zc - zn) / float(k);
        }

        for (int i = 1; i <= 32; i++)
        {
            if (i > taps)
                break;
            float w = exp(-float(i * i) / (2.0 * sigma * sigma));
            [ForceUnroll]
            for (int s = -1; s <= 1; s += 2)
            {
                float z = depthAt(px + step * (i * s), size);
                if (z <= 0.0)
                    continue;
                float residual = z - (zc + slope * float(i * s));
                if (residual > range * 2.5)
                    continue;
                // A smooth falloff behind rather than a hard cut: where a wave's crest stands just in front
                // of the water behind it, a cut that flips from column to column draws vertical streaks.
                // Taps well in front belong to a surface that occludes this one, such as a crest seen from
                // behind; pulling toward them draws streaks under its jagged edge, so they fade out too.
                float behind = max(residual, 0.0) / range;
                float front = fitPlane > 0.5 ? max(-residual - range, 0.0) / range : 0.0;
                float wr = w * exp(-behind * behind - front * front);
                sum += max(residual, -range) * wr;
                total += wr;
            }
        }
        return float4(zc + sum / total);
    }
};
