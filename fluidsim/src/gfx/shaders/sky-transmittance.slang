// Sky: transmittance LUT. Reads: the frame's haze (turbidity). Writes: the fraction of light that
// crosses the atmosphere from each altitude and direction to its top (256 x 64), which every other sky
// pass and the sun's colour at the ground read. Runs when the sky changes.

import sk.gpu;
import "frame.slang";
import "atmosphere.slang";

[SkWorkgroup(8, 8)]
struct SkyTransmittance : IComputeKernel
{
    ConstantBuffer<Frame> view;
    [SkFormat("rgba16float")] WTexture2D<float4> target;

    void run(uint3 id)
    {
        if (id.x >= uint(TRANSMITTANCE_SIZE.x) || id.y >= uint(TRANSMITTANCE_SIZE.y))
            return;
        float2 unit = float2(texCoordToUnit((float(id.x) + 0.5) / TRANSMITTANCE_SIZE.x, TRANSMITTANCE_SIZE.x),
            texCoordToUnit((float(id.y) + 0.5) / TRANSMITTANCE_SIZE.y, TRANSMITTANCE_SIZE.y));
        float h, mu;
        transmittanceParams(saturate(unit), h, mu);
        float haze = view.sky.x / 2.0;
        float span = distanceToTop(PLANET_RADIUS + h, mu);
        const int steps = 40;
        float3 depth = float3(0.0);
        for (int i = 0; i < steps; i++)
        {
            float t = (float(i) + 0.5) / float(steps) * span;
            depth += mediumAt(heightAlong(h, mu, t), haze).extinction * (span / float(steps));
        }
        target.Store(id.xy, float4(exp(-depth), 1.0));
    }
};
