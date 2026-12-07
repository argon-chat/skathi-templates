import sk.gpu;
import layering;

/// A layer's pixels over the target at the layer's opacity, the target the same size as the layer.
struct Composite : IFullscreenPass
{
    Texture2D<float4> layer;
    ConstantBuffer<Blending> blending;

    float4 shade(PassInput input)
    {
        return layer.Load(int3(int2(input.px), 0)) * blending.opacity;
    }
};
