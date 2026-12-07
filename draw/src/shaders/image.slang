import sk.gpu;
import sk.gpu.pack;
import viewport;
import inking;

struct Raster
{
    /// Width, height and flags, then a plane of RGBA8 texels for light paper, one for dark paper with flag 1,
    /// and a coverage plane with flag 2.
    StructuredBuffer<uint> raster;
};

ParameterBlock<View> view;
ParameterBlock<Model> model;
ParameterBlock<Raster> raster;

[SkShader("vertex")]
Ink vs(StrokeVertex v)
{
    return inkVertex(view, model, v.position, v.attr, v.color, v.depth, v.along);
}

[SkShader("fragment")]
float4 fsImage(Ink i) : SV_Target
{
    uint2 dim = uint2(raster.raster[0], raster.raster[1]);
    uint2 p = min(uint2(max(i.along, float2(0.0, 0.0))), dim - 1u);
    uint k = p.y * dim.x + p.x;
    uint count = dim.x * dim.y;
    uint flags = raster.raster[2];
    if ((flags & 2u) != 0u)
    {
        uint offset = 3u + count + ((flags & 1u) != 0u ? count : 0u);
        uint first = raster.raster[offset + k] & 16777215u;
        if (first == 0u || float(first) > i.depth)
            discard;
    }
    uint shadeOffset = (flags & 1u) != 0u && view.darkPaper() ? count : 0u;
    float4 c = unpackRgba8(raster.raster[3u + shadeOffset + k]);
    return premultiply(c.rgb, c.a * i.color.a);
}
