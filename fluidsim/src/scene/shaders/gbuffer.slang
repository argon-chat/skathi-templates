// The G-buffer every opaque pass writes, and the motion of a surface point for temporal anti-aliasing.
//
//   0  albedo        rgba8unorm-srgb  rgb albedo, a: ambient occlusion of the material
//   1  normals       rgba16float      xy: octahedral normal, z: roughness, w: material id
//   2  emission      rgba16float      rgb: emitted light (pre-exposed), a: porosity (how much wetting darkens)
//   3  occlusion     rgba8unorm       xy: bent normal (octahedral, 0..1), z: sky visibility, w: specular f0 scale
//   4  motion        rg16float        where the point was on screen last frame minus where it is (uv)

module gbuffer;

import sk.gpu.pack;
import "../../gfx/shaders/frame.slang";

public struct GBufferOut
{
    public float4 albedo : SV_Target0;
    public float4 normal : SV_Target1;
    public float4 emission : SV_Target2;
    public float4 occlusion : SV_Target3;
    public float2 motion : SV_Target4;
};

public float2 uvOfPoint(float4x4 m, float3 p)
{
    float4 c = transform(m, float4(p, 1.0));
    return float2(c.x / c.w * 0.5 + 0.5, 0.5 - c.y / c.w * 0.5);
}

/// The screen motion of a point that is at `now` this frame and was at `before` last frame.
public float2 motionOf(Frame f, float3 now, float3 before)
{
    return uvOfPoint(f.prevViewProj, before) - uvOfPoint(f.steadyViewProj, now);
}

/// The occlusion target's texel for a bent normal and a sky visibility.
public float4 packOcclusion(float3 bent, float sky)
{
    return float4(encodeOctahedral(bent) * 0.5 + 0.5, sky, 1.0);
}
