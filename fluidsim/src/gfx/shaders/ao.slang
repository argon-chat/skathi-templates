// Ground-truth ambient occlusion (GTAO, Jimenez et al. 2016). Reads: scene depth and the G-buffer normals.
// Writes: rgb the bent normal (the average open direction, world space, packed to 0..1), a how open the
// pixel is to ambient light (1 open). HDRP computes GTAO here, after the depth prepass and before
// lighting. Each pixel cuts the hemisphere into three slices through the view direction, finds the
// highest horizon on both sides of each by stepping through the depth buffer, and integrates the visible
// arc against the cosine of the normal analytically. The slices turn every frame and per pixel; the blur
// and temporal anti-aliasing turn that into a clean result.

import sk.gpu;
import sk.gpu.pack;
import sk.noise;
import "frame.slang";

static const float PI = 3.14159265;

struct AmbientOcclusion : IFullscreenPass
{
    [SkUnfilterable] Texture2D<float> depth;
    [SkUnfilterable] Texture2D<float4> normals;
    /// x: radius (m), y: strength (an exponent on the openness), zw: 0.
    float4 settings;

    float3 viewAt(Frame f, int2 q)
    {
        float2 uv = (float2(q) + 0.5) * f.viewport.zw;
        return viewPos(f, worldFromDepth(f, uv, depth.Load(int3(q, 0))));
    }

    float4 shade(PassInput input)
    {
        int2 px = int2(input.px);
        float z = depth.Load(int3(px, 0));
        if (z >= 1.0)
            return float4(0.5, 0.5, 0.5, 1.0);
        Frame f = frame.view;
        float3 pw = worldFromDepth(f, input.uv, z);
        float3 p = viewPos(f, pw);
        float3 nw = decodeOctahedral(normals.Load(int3(px, 0)).xy);
        float3 n = normalize(transform(f.view, float4(nw, 0.0)).xyz);
        float3 v = normalize(-p);

        float radius = settings.x * clamp(-p.z * 0.06, 0.5, 2.5);
        // The radius on screen, in pixels.
        float pixels = radius * f.proj[1][1] * 0.5 * f.viewport.y / max(-p.z, 0.05);
        if (pixels < 1.0)
            return float4(nw * 0.5 + 0.5, 1.0);
        int steps = 8;
        float stepPx = max(pixels / float(steps), 1.0);

        float frameTurn = float(uint(f.exposure.z) % 6u) * 0.5236;
        float noise = frac(52.9829189 * frac(dot(input.px, float2(0.06711056, 0.00583715))));
        float offset = frac(noise + float(uint(f.exposure.z) % 8u) * 0.618034);
        const int slices = 3;
        float visibility = 0.0;
        float3 bent = float3(0.0);
        for (int s = 0; s < slices; s++)
        {
            float phi = (float(s) + noise) * PI / float(slices) + frameTurn;
            float2 dir = float2(cos(phi), sin(phi));
            float3 dirV = float3(dir.x, -dir.y, 0.0);
            float3 ortho = dirV - v * dot(dirV, v);
            float3 axis = normalize(cross(dirV, v));
            float3 projN = n - axis * dot(n, axis);
            float projLen = max(length(projN), 1e-4);
            float cosN = clamp(dot(projN / projLen, v), -1.0, 1.0);
            float gamma = sign(dot(projN, ortho)) * acos(cosN);

            float2 horizon = float2(-1.0, -1.0);
            for (int side = 0; side < 2; side++)
            {
                float sgn = side == 0 ? -1.0 : 1.0;
                for (int j = 0; j < steps; j++)
                {
                    float2 at = input.px + dir * sgn * stepPx * (float(j) + offset + 0.5);
                    int2 q = int2(at);
                    if (any(q < int2(0)) || any(q >= int2(f.viewport.xy)))
                        break;
                    float3 delta = viewAt(f, q) - p;
                    float len = length(delta);
                    float c = dot(delta / max(len, 1e-4), v);
                    // Fall off toward the radius so far walls do not darken everything in front of them.
                    c = lerp(-1.0, c, saturate(1.0 - (len * len) / (radius * radius)));
                    horizon[side] = max(horizon[side], c);
                }
            }
            float h0 = gamma + max(-acos(horizon.x) - gamma, -PI * 0.5);
            float h1 = gamma + min(acos(horizon.y) - gamma, PI * 0.5);
            float a0 = 0.25 * (-cos(2.0 * h0 - gamma) + cos(gamma) + 2.0 * h0 * sin(gamma));
            float a1 = 0.25 * (-cos(2.0 * h1 - gamma) + cos(gamma) + 2.0 * h1 * sin(gamma));
            visibility += projLen * (a0 + a1);
            float mid = (h0 + h1) * 0.5;
            float3 orthoN = normalize(ortho);
            bent += (v * cos(mid) + orthoN * sin(mid)) * projLen;
        }
        visibility = saturate(visibility / float(slices));
        float3 bentV = normalize(bent + n * 0.1);
        // The view's rotation is orthonormal: its transpose takes the bent normal back to world space.
        float3 cx = transform(f.view, float4(1.0, 0.0, 0.0, 0.0)).xyz;
        float3 cy = transform(f.view, float4(0.0, 1.0, 0.0, 0.0)).xyz;
        float3 cz = transform(f.view, float4(0.0, 0.0, 1.0, 0.0)).xyz;
        float3 bentW = normalize(float3(dot(cx, bentV), dot(cy, bentV), dot(cz, bentV)));
        return float4(bentW * 0.5 + 0.5, pow(visibility, settings.y));
    }
};

ParameterBlock<FrameBlock> frame;
