// Ambient occlusion blur. Reads: the raw occlusion and bent normals, and scene depth. Writes: both,
// smoothed along one direction by nine taps that keep to the same surface: a tap further in depth than a
// few percent of the centre's distance belongs to something else and is left out. Run horizontally, then
// vertically.

import sk.gpu;
import "frame.slang";

struct AoBlur : IFullscreenPass
{
    [SkUnfilterable] Texture2D<float4> source;
    [SkUnfilterable] Texture2D<float> depth;
    /// The step between taps in pixels: (1, 0) or (0, 1).
    float2 direction;

    float distanceOf(Frame f, float z)
    {
        float near = f.exposure.w;
        float far = f.sunDir.w;
        return near * far / (far - z * (far - near));
    }

    float4 shade(PassInput input)
    {
        Frame f = frame.view;
        int2 px = int2(input.px);
        int2 size;
        source.GetDimensions(size.x, size.y);
        float zc = depth.Load(int3(px, 0));
        if (zc >= 1.0)
            return float4(0.5, 0.5, 0.5, 1.0);
        float dc = distanceOf(f, zc);
        float4 sum = source.Load(int3(px, 0));
        float total = 1.0;
        for (int i = -4; i <= 4; i++)
        {
            if (i == 0)
                continue;
            int2 q = clamp(px + int2(direction * float(i)), int2(0), size - 1);
            float d = distanceOf(f, depth.Load(int3(q, 0)));
            float w = exp(-float(i * i) / 10.0) * step(abs(d - dc), dc * 0.03 + 0.02);
            sum += source.Load(int3(q, 0)) * w;
            total += w;
        }
        return sum / total;
    }
};

ParameterBlock<FrameBlock> frame;
