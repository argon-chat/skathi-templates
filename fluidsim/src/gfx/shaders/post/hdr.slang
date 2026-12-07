// HDR through an 8-bit canvas. A WebGPU canvas presents 8 bits per channel, so for HDR output the
// final pass packs light from 0 to `peak` × SDR white into 0..1 with an invertible curve that keeps most
// of the codes for the SDR range, and a CSS effect on the canvas unpacks it into the window's HDR target.

module hdr;

static const float HDR_KNEE = 1.0;

/// Light 0..peak to 0..1: x / (x + k), rescaled so that peak lands on 1.
public float3 hdrEncode(float3 c, float peak)
{
    float3 x = min(c, float3(peak));
    return x / (x + HDR_KNEE) * ((peak + HDR_KNEE) / peak);
}

public float3 hdrDecode(float3 e, float peak)
{
    float3 y = min(e * (peak / (peak + HDR_KNEE)), float3(0.9999));
    return HDR_KNEE * y / (1.0 - y);
}
