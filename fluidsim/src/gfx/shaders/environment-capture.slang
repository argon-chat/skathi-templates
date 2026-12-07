// Environment: capture. Reads: the sky (LUTs, clouds, ground). Writes: the sky's radiance into the six
// faces of a cube, the source the specular prefilter and the ambient probe integrate. Runs when the sky
// changes.

import sk.gpu;
import "frame.slang";
import "sky.slang";
import "cube.slang";

struct Capture
{
    [SkFormat("rgba16float")] WTexture2DArray<float4> faces;
};

ParameterBlock<FrameBlock> frame;
ParameterBlock<Capture> capture;

[SkShader("compute")]
[SkWorkgroup(8, 8, 1)]
void captureEnvironment(uint3 id : SV_DispatchThreadID)
{
    uint w, h, layers;
    capture.faces.GetDimensions(w, h, layers);
    if (id.x >= w || id.y >= h || id.z >= 6u)
        return;
    float3 dir = cubeDirection(id.z, (float2(id.xy) + 0.5) / float2(float(w), float(h)));
    capture.faces.Store(id, float4(min(skyRadiance(frame, dir), float3(60000.0)), 1.0));
}
