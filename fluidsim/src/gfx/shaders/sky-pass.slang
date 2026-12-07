// Sky. Reads: scene depth. Writes: sky luminance and the sun's disk, pre-exposed, into the lighting
// target wherever nothing opaque was drawn. HDRP renders the sky after opaque lighting for the same
// reason: only the pixels the scene leaves at the far plane need it.

import sk.gpu;
import "frame.slang";
import "sky.slang";

struct SkyPass : IFullscreenPass
{
    [SkUnfilterable] Texture2D<float> depth;

    float4 shade(PassInput input)
    {
        if (depth.Load(int3(int2(input.px), 0)) < 1.0)
            discard;
        Frame f = frame.view;
        float3 dir = rayDirection(f, input.uv);
        float3 l = skyRadiance(frame, dir) + sunDisk(frame, dir) * (1.0 - cloudCover(dir, f.eye.w, f.sky.w));
        return float4(min(l * f.exposure.x, float3(60000.0)), 1.0);
    }
};

ParameterBlock<FrameBlock> frame;
