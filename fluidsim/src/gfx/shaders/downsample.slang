// One level of a colour pyramid. Reads: the level above. Writes: the next level, half its size, through
// the 13-tap filter of a blur pyramid. Transparent and rough refraction read the pyramid at a level
// that matches how blurred the scene behind them should look, as HDRP's colour pyramid is read.

import sk.gpu;
import sk.gpu.sample;

struct Downsample : IFullscreenPass
{
    Texture2D<float4> source;
    SamplerState linear;

    float4 shade(PassInput input)
    {
        return downsample13(TextureSource(source, linear), input.px * 2.0);
    }
};
