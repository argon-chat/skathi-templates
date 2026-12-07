// Distortion and underwater. Reads: the lit frame, scene depth, and the camera's medium (whether it is
// under water). Writes: the frame bent by heat shimmer over hot ground, and, under water, bent by
// ripples and absorbed with distance towards the water's colour. Runs first in post, where HDRP
// resolves its distortion buffer, so bloom and lens effects see the bent image.

import sk.gpu;
import sk.noise;
import "../frame.slang";

struct Distortion : IFullscreenPass
{
    Texture2D<float4> source;
    SamplerState linear;
    [SkUnfilterable] Texture2D<float> depth;
    /// x: 1 while the camera is under water; y: its depth below the surface (m).
    StructuredBuffer<float4> medium;
    /// x: heat strength (‰ of the screen), y: scale, z: height of the shimmer (m), w: height it starts at.
    float4 haze;
    /// rgb: water colour; w: ripple strength.
    float4 water;
    /// x: water density (1/m), y: whether underwater is on, zw: 0.
    float4 options;

    float4 shade(PassInput input)
    {
        Frame f = frame.view;
        float t = f.eye.w;
        float aspect = f.viewport.x * f.viewport.w;
        float2 q = input.uv * float2(aspect, 1.0);
        float2 offset = float2(0.0);
        float z = depth.Load(int3(int2(input.px), 0));
        float3 p = worldFromDepth(f, input.uv, min(z, 0.9999));
        float dist = z < 1.0 ? length(p - f.eye.xyz) : 1e3;
        if (haze.x > 0.0)
        {
            float above = max(p.y - haze.w, 0.0);
            float mask = exp(-above / max(haze.z, 0.05)) * saturate(dist * 0.3);
            float n1 = Simplex.at(q * 6.0 * haze.y + float2(0.0, t * 1.4));
            float n2 = Simplex.at(q * 13.0 * haze.y + float2(t * 0.3, t * 2.9));
            offset += float2(n1 * 0.8 + n2 * 0.4, n2 * 0.3) * haze.x * 0.001 * mask;
        }
        bool under = options.y > 0.5 && medium[0].x > 0.5;
        if (under)
        {
            float n1 = Simplex.at(q * 3.0 + float2(t * 0.3, t * 0.45));
            float n2 = Simplex.at(q * 7.1 + float2(-t * 0.55, t * 0.2));
            offset += float2(n1 + n2 * 0.5, n2 - n1 * 0.5) * water.w * 0.001;
        }
        float4 c = source.SampleLevel(linear, saturate(input.uv + offset), 0.0);
        if (under)
        {
            float3 sigma = options.x * (1.0 - water.rgb) * 1.5 + options.x * 0.05;
            float3 tr = exp(-sigma * min(dist, 60.0));
            float lightDown = exp(-options.x * medium[0].y * 0.4);
            float3 sky = ambientIrradiance(frame.ambient, float3(0, 1, 0)) / 3.14159 * f.exposure.x;
            float3 fogColour = water.rgb * sky * 0.35 * lightDown;
            c.rgb = c.rgb * tr + fogColour * (1.0 - tr);
        }
        return c;
    }
};

ParameterBlock<FrameBlock> frame;
