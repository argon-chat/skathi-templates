// Pointer pick and camera medium, one thread at the end of the frame. Reads: scene depth and fluid depth
// under the pointer, the fluid height field. Writes: the camera's medium (is it under water), the world
// point under the pointer and how far the pointer moved there, which the next frame's simulation reads
// for its tools without a round trip through the CPU.

import sk.gpu;
import "../../gfx/shaders/frame.slang";
import "../../scene/shaders/world.slang";

[SkWorkgroup(1)]
struct Pick : IComputeKernel
{
    [SkUnfilterable] Texture2D<float> sceneDepth;
    [SkUnfilterable] Texture2D<float> fluidDepth;
    /// [0]: x under water, y depth below the surface, z surface height; [1]: hit (xyz, w 1 when hit); [2]: motion.
    RWStructuredBuffer<float4> result;
    /// xy: pointer (px), zw: pointer last frame (px).
    float4 cursor;
    /// x: 1 while the pointer is over the view.
    float4 state;

    float distanceAt(Frame f, float2 px)
    {
        int3 p = int3(int2(clamp(px, float2(0.0), f.viewport.xy - 1.0)), 0);
        float2 uv = (floor(px) + 0.5) * f.viewport.zw;
        float3 dir = rayDirection(f, uv);
        float3 forward = rayDirection(f, float2(0.5, 0.5));
        float best = 1e9;
        float z = sceneDepth.Load(p);
        if (z < 1.0)
            best = length(worldFromDepth(f, uv, z) - f.eye.xyz);
        uint2 size;
        fluidDepth.GetDimensions(size.x, size.y);
        float zf = fluidDepth.Load(int3(int2(uv * float2(size)), 0));
        if (zf > 0.0)
            best = min(best, zf / max(dot(dir, forward), 0.05));
        return best;
    }

    [SkFeature("float32-filterable")]
    void run(uint3 id)
    {
        Frame f = frame.view;
        float top = fluidTop(world, f.eye.xz);
        result[0] = float4(f.eye.y < top ? 1.0 : 0.0, max(top - f.eye.y, 0.0), top, 0.0);
        float d = distanceAt(f, cursor.xy);
        if (state.x < 0.5 || d > 1e8)
        {
            result[1] = float4(0.0);
            result[2] = float4(0.0);
            return;
        }
        float3 dir = rayDirection(f, cursor.xy * f.viewport.zw);
        float3 last = rayDirection(f, cursor.zw * f.viewport.zw);
        float3 hit = f.eye.xyz + dir * d;
        result[1] = float4(hit, 1.0);
        result[2] = float4(hit - (f.eye.xyz + last * d), 0.0);
    }
};

ParameterBlock<FrameBlock> frame;
ParameterBlock<WorldBlock> world;
