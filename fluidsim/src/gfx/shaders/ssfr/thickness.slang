// Fluid thickness. Reads: the splats, scene depth. Writes, additively at half resolution: how much
// fluid each pixel looks through (x, metres), and the foam, temperature and speed carried by it,
// weighted by that thickness (y, z, w), so the surface pass can average them.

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
SplatVarying splatThicknessVertex(uint vertex : SV_VertexID, uint instance : SV_InstanceID)
{
    return splatVertex(frame.view, fluid.splats[instance], fluid.params, vertex, false);
}

[SkShader("fragment")]
float4 splatThicknessFragment(SplatVarying v) : SV_Target
{
    float r2 = dot(v.corner, v.corner);
    if (r2 > 1.0)
        discard;
    Frame f = frame.view;
    float nz = sqrt(1.0 - r2);
    float3 p = v.centre.xyz + float3(v.corner * v.centre.w, nz * v.centre.w);
    float4 clip = transform(f.proj, float4(p, 1.0));
    float2 full = v.position.xy * f.viewport.xy * fluid.params.target.zw;
    if (occluder.sceneDepth.Load(int3(int2(full), 0)) < clip.z / clip.w)
        discard;
    float t = 2.0 * nz * v.centre.w * fluid.params.size.y;
    return float4(t, v.data.x * t, v.data.y * t, v.data.z * t);
}
