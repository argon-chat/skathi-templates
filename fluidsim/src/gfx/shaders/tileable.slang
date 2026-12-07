// Noise that repeats over the unit square, for textures that tile: every function takes a point in
// [0, 1)² and a whole number of features across the tile, and offsets by whole cells to vary the pattern.

module tileable;

import sk.noise;

/// Fractal gradient noise, about -1 to 1, `frequency` cells across the tile at the first octave.
public float tileFbm(float2 uv, float frequency, int octaves, float gain, float offset)
{
    float sum = 0.0;
    float amp = 1.0;
    float norm = 0.0;
    float f = round(frequency);
    for (int i = 0; i < octaves; i++)
    {
        float2 shift = float2(offset * 17.0 + float(i) * 31.0, offset * 7.0 + float(i) * 13.0);
        sum += Perlin.tiled(uv * f + shift, float2(f)) * amp;
        norm += amp;
        amp *= gain;
        f *= 2.0;
    }
    return sum / norm * 1.6;
}

/// Ridged fractal noise, 0 to 1, high along thin crests.
public float tileRidged(float2 uv, float frequency, int octaves, float offset)
{
    float sum = 0.0;
    float amp = 0.5;
    float weight = 1.0;
    float f = round(frequency);
    for (int i = 0; i < octaves; i++)
    {
        float2 shift = float2(offset * 11.0 + float(i) * 23.0, offset * 5.0 + float(i) * 29.0);
        float n = 1.0 - abs(Perlin.tiled(uv * f + shift, float2(f)) * 1.4);
        n = n * n * weight;
        weight = saturate(n * 2.0);
        sum += n * amp;
        amp *= 0.5;
        f *= 2.0;
    }
    return sum;
}

/// Cellular noise with `cells` features across the tile.
public Cell tileCells(float2 uv, float cells, float jitter, float offset)
{
    float c = round(cells);
    return worley(uv * c + float2(round(offset * 7.0), round(offset * 3.0)) * c, jitter, float2(c));
}

/// `uv` displaced by tiling noise, `amount` of the tile at most, still tiling.
public float2 tileWarp(float2 uv, float frequency, float amount, float offset)
{
    float2 d = float2(tileFbm(uv, frequency, 3, 0.5, offset), tileFbm(uv, frequency, 3, 0.5, offset + 5.0));
    return uv + d * amount;
}
