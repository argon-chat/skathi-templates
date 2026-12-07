/// How a layer joins the layers below it; one buffer per layer, which the composite and the blend pass both read.
struct Blending
{
    float opacity;
    /// An index into BLEND_MODES of model.ts.
    uint mode;
    /// 1 when the layer is clipped to the alpha of the one below it.
    uint clipping;
};
