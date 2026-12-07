// The open sea around the cove: a wave field of thirty directional wave trains whose wavelengths span
// 60 m swell to 5 cm ripples, each with peaked crests, amplitudes following a deep-water spectrum and
// directions spreading wider as they get shorter. Heights and slopes are analytic. Each train fades out
// once a pixel covers less than a few of its wavelengths, and the slope variance it carried moves into
// the surface's roughness instead, so the sea stays sharp close up, does not shimmer far off, and the
// sun's glitter path widens toward the horizon the way a real one does.

module ocean;

import sk.noise;

static const int TRAINS = 30;
static const float TAU = 6.2831853;

public struct OceanSample
{
    /// Height above the still sea level (m).
    public float height;
    public float3 normal;
    /// GGX roughness, with the filtered-out slopes folded in.
    public float roughness;
    /// How far up a crest of the long waves the point is, 0 to 1: whitecaps and light through them.
    public float crest;
};

float trainHash(float i)
{
    return frac(sin(i * 91.3458) * 47453.5453);
}

/// The sea at `xz`, `time` seconds in; `footprint` is the width of a pixel on the water (m). Waves run
/// toward `heading` (a unit vector), `strength` scales them.
public OceanSample oceanAt(float2 xz, float time, float footprint, float2 heading, float strength)
{
    float height = 0.0;
    float2 slope = float2(0.0);
    float variance = 0.0;
    float crest = 0.0;
    float crestWeight = 0.0;
    float baseAngle = atan2(heading.y, heading.x);
    for (int i = 0; i < TRAINS; i++)
    {
        float fi = float(i);
        float wavelength = 60.0 * pow(0.775, fi);
        float k = TAU / wavelength;
        float omega = sqrt(9.81 * k);
        float spread = (0.25 + 1.4 * fi / float(TRAINS)) * (trainHash(fi) - 0.5) * 2.0;
        float angle = baseAngle + spread;
        float2 d = float2(cos(angle), sin(angle));
        // Steepness (amplitude times wavenumber): a little more for the swell, the rest an even spectrum.
        float steep = (i < 4 ? 0.05 : 0.028) * strength;
        float a = steep / k;
        float phase = k * dot(d, xz) - omega * time + trainHash(fi + 17.0) * TAU;
        // Peaked crests: exp(sin) is round in the troughs and sharp on top.
        float s = sin(phase);
        float e = exp(s - 1.0);
        float h = a * (2.0 * e - 1.0);
        float dh = a * 2.0 * e * cos(phase) * k;
        float fade = saturate((wavelength / max(footprint, 1e-4) - 3.0) / 5.0);
        height += h * (i < 12 ? 1.0 : fade);
        slope += d * dh * fade;
        // What a filtered-out train would have added to the slopes' spread.
        float rms = steep * 1.2;
        variance += rms * rms * (1.0 - fade * fade);
        if (i < 8)
        {
            crest += e * steep;
            crestWeight += steep;
        }
    }
    OceanSample o;
    o.height = height;
    o.normal = normalize(float3(-slope.x, 1.0, -slope.y));
    o.roughness = sqrt(sqrt(0.0016 + 2.0 * variance));
    o.crest = saturate((crest / max(crestWeight, 1e-4) - 0.45) / 0.55);
    return o;
}
