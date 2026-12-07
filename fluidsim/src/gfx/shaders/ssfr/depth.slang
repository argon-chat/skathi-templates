// Fluid depth. Reads: the splats, scene depth. Writes: the nearest fluid surface as linear view
// distance (r32float, 0 where there is none), with hardware depth to keep the nearest sphere. Each
// particle is a camera-facing quad shaded as a sphere; a sphere behind the opaque scene is discarded.

import sk.gpu;
import "../frame.slang";
import "splats.slang";

ParameterBlock<FrameBlock> frame;
ParameterBlock<SplatBlock> fluid;

struct Occluder
{
    [SkUnfilterable] Texture2D<float> sceneDepth;
};
ParameterBlock<Occluder> occluder;

[SkShader("vertex")]
SplatVarying splatDepthVertex(uint vertex : SV_VertexID, uint instance : SV_InstanceID)
{
    return splatVertex(frame.view, fluid.splats[instance], fluid.params, vertex, false);
}

struct DepthOut
{
    float distance : SV_Target0;
    float depth : SV_Depth;
};

[SkShader("fragment")]
DepthOut splatDepthFragment(SplatVarying v)
{
    float r2 = dot(v.corner, v.corner);
    if (r2 > 1.0)
        discard;
    Frame f = frame.view;
    float3 p = v.centre.xyz + float3(v.corner * v.centre.w, sqrt(1.0 - r2) * v.centre.w);
    float4 clip = transform(f.proj, float4(p, 1.0));
    float depth = clip.z / clip.w;
    if (occluder.sceneDepth.Load(int3(int2(v.position.xy), 0)) < depth)
        discard;
    DepthOut o;
    o.distance = -p.z;
    o.depth = depth;
    return o;
}
