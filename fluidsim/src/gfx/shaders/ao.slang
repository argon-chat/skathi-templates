// Ambient occlusion, screen space. Reads: scene depth and the G-buffer normals. Writes: how open each
// pixel is to ambient light (1 open). HDRP computes its GTAO at this point of the frame, after the depth
// prepass and before lighting, and so does this: twelve taps in the hemisphere around the normal, on a
// spiral turned per pixel, each counted as occluded when the depth buffer has a surface in front of it
// within the radius. The noise of the turned spiral is what the blur that follows removes.

import sk.gpu;
import sk.gpu.pack;
import sk.noise;
import "frame.slang";

struct AmbientOcclusion : IFullscreenPass
{
    [SkUnfilterable] Texture2D<float> depth;
    [SkUnfilterable] Texture2D<float4> normals;
    /// x: radius (m), y: strength (an exponent on the openness), zw: 0.
    float4 settings;

    float4 shade(PassInput input)
    {
        int2 px = int2(input.px);
        float z = depth.Load(int3(px, 0));
        if (z >= 1.0)
            return float4(1.0);
        Frame f = frame.view;
        float3 p = worldFromDepth(f, input.uv, z);
        float3 n = decodeOctahedral(normals.Load(int3(px, 0)).xy);
        float radius = settings.x * clamp(length(p - f.eye.xyz) * 0.08, 0.6, 3.0);
        float3 t = normalize(cross(n, abs(n.y) < 0.95 ? float3(0.0, 1.0, 0.0) : float3(1.0, 0.0, 0.0)));
        float3 b = cross(n, t);
        float turn = hash(input.px) * 6.2831853;
        float occluded = 0.0;
        float count = 0.0;
        for (int i = 0; i < 12; i++)
        {
            float k = (float(i) + 0.5) / 12.0;
            float a = turn + float(i) * 2.3999632;
            float3 s = p + (t * cos(a) + b * sin(a)) * radius * sqrt(k) + n * radius * (0.08 + 0.6 * sqrt(1.0 - k));
            float4 clip = clipOf(f, s);
            if (clip.w <= 0.0)
                continue;
            float2 uv = float2(clip.x / clip.w * 0.5 + 0.5, 0.5 - clip.y / clip.w * 0.5);
            if (any(uv < float2(0.0)) || any(uv > float2(1.0)))
                continue;
            count += 1.0;
            float zs = depth.Load(int3(int2(uv * f.viewport.xy), 0));
            if (zs < clip.z / clip.w)
            {
                float gap = length(worldFromDepth(f, uv, zs) - s);
                occluded += saturate(2.0 - gap / radius);
            }
        }
        float open = count > 0.0 ? 1.0 - occluded / count : 1.0;
        return float4(pow(saturate(open), settings.y));
    }
};

ParameterBlock<FrameBlock> frame;
