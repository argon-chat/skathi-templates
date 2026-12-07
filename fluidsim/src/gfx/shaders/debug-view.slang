// Frame debugger. Reads: any one target of the frame. Writes: the canvas, showing that target the way
// its kind is meant to be read: light tonemapped, depth as distance, normals as colours.

import sk.gpu;
import sk.gpu.pack;
import sk.tone;

struct DebugView : IFullscreenPass
{
    [SkUnfilterable] Texture2D<float4> source;
    /// x: kind (0 hdr, 1 colour, 2 hardware depth, 3 linear depth, 4 octahedral normal, 5 scalar, 6 mask),
    /// y: scale, z: near plane, w: far plane.
    float4 mode;

    float3 encodeSrgb(float3 c)
    {
        float3 x = saturate(c);
        return lerp(x * 12.92, 1.055 * pow(x, float3(1.0 / 2.4)) - 0.055, step(float3(0.0031308), x));
    }

    float4 shade(PassInput input)
    {
        uint2 size;
        source.GetDimensions(size.x, size.y);
        float4 t = source.Load(int3(int2(input.uv * float2(size)), 0));
        uint kind = uint(mode.x + 0.5);
        float3 c;
        if (kind == 0u)
            c = acesRrtOdt(t.rgb * mode.y);
        else if (kind == 1u)
            c = t.rgb;
        else if (kind == 2u)
        {
            float d = t.x >= 1.0 ? mode.w : linearDepth(t.x, mode.z, mode.w);
            float v = 1.0 - saturate(log2(d + 1.0) / log2(mode.w * 0.25));
            c = float3(v);
        }
        else if (kind == 3u)
        {
            float v = t.x <= 0.0 ? 0.0 : 1.0 - saturate(log2(t.x + 1.0) / 6.0);
            c = float3(v * 0.9, v * 0.95, v);
        }
        else if (kind == 4u)
            c = decodeOctahedral(t.xy) * 0.5 + 0.5;
        else if (kind == 5u)
            c = float3(1.0 - exp(-t.x * mode.y), 1.0 - exp(-t.y * mode.y), 1.0 - exp(-t.z * mode.y));
        else
            c = t.rrr;
        return float4(encodeSrgb(c), 1.0);
    }
};
