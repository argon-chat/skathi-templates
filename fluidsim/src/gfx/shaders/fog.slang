// Atmospheric fog. Reads: scene depth and the depth of any surface drawn over it as linear distance
// (the fluid). Writes, blended onto the lit frame: exponential height fog lit by the sun (Henyey-
// Greenstein forward scattering) and the sky, then aerial perspective, the haze that fades distant land
// and sea toward the colour of the sky at the horizon. Runs after every surface is lit and before post,
// where HDRP applies its fog and atmosphere to opaque and transparent surfaces alike.

import sk.gpu;
import "frame.slang";
import "sky.slang";

struct HeightFog : IFullscreenPass
{
    [SkUnfilterable] Texture2D<float> depth;
    /// View distance of a surface in front of `depth`, 0 where there is none.
    [SkUnfilterable] Texture2D<float> overlay;

    float4 shade(PassInput input)
    {
        int3 px = int3(int2(input.px), 0);
        float z = depth.Load(px);
        Frame f = frame.view;
        float3 dir = rayDirection(f, input.uv);
        float3 forward = rayDirection(f, float2(0.5, 0.5));
        float dist = z < 1.0 ? length(worldFromDepth(f, input.uv, z) - f.eye.xyz) : 1e4;
        uint2 size;
        overlay.GetDimensions(size.x, size.y);
        float over = overlay.Load(int3(int2(input.uv * float2(size)), 0));
        if (over > 0.0)
            dist = min(dist, over / max(dot(dir, forward), 0.1));
        if (dist >= 1e4)
            return float4(0.0, 0.0, 0.0, 1.0);
        float3 to = f.eye.xyz + dir * dist;
        float3 skyLux = ambientIrradiance(frame.ambient, float3(0.0, 1.0, 0.0));
        float4 fog = heightFog(f, f.eye.xyz, to, sunIlluminance(frame), skyLux);
        // Aerial perspective: the air between the camera and the surface scatters sky light into the
        // ray and dims what is behind, blue more than red, so distant land fades toward the horizon.
        float4 air = aerialPerspective(frame, dir, dist);
        return float4(fog.rgb + air.rgb * f.exposure.x * fog.a, fog.a * air.a);
    }
};

ParameterBlock<FrameBlock> frame;
