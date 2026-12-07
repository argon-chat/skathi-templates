// Lens flare (John Chapman's pseudo lens flare). Reads: a small level of the bloom pyramid, which holds
// only bright light. Writes: ghosts, the bright spots mirrored through the centre of the lens at several
// scales with coloured fringes, and a halo ring. The uber pass adds it to the frame.

import sk.gpu;

struct LensFlare : IFullscreenPass
{
    Texture2D<float4> source;
    SamplerState linear;
    /// x: ghost count, y: spacing, z: halo width, w: chromatic fringe.
    float4 ghosts;

    float3 fringed(float2 uv, float2 dir, float amount)
    {
        float2 o = dir * amount * 0.01;
        return float3(source.SampleLevel(linear, uv + o, 0.0).r, source.SampleLevel(linear, uv, 0.0).g,
            source.SampleLevel(linear, uv - o, 0.0).b);
    }

    float4 shade(PassInput input)
    {
        float2 uv = 1.0 - input.uv;
        float2 toCentre = (float2(0.5) - uv) * ghosts.y;
        float2 dir = normalize(toCentre + 1e-5);
        float3 sum = float3(0.0);
        int count = int(ghosts.x);
        for (int i = 0; i < 8; i++)
        {
            if (i >= count)
                break;
            float2 at = uv + toCentre * float(i);
            float fade = pow(1.0 - saturate(length(float2(0.5) - at) / 0.7071), 6.0);
            float3 tint = lerp(float3(1.0, 0.75, 0.55), float3(0.55, 0.75, 1.0), float(i) / max(float(count - 1), 1.0));
            sum += fringed(at, dir, ghosts.w) * fade * tint;
        }
        float2 haloAt = uv + dir * 0.45;
        float ring = pow(1.0 - saturate(abs(length(float2(0.5) - haloAt) - 0.35) / max(ghosts.z * 0.25, 1e-3)), 4.0);
        float inside = all(haloAt > 0.0) && all(haloAt < 1.0) ? 1.0 : 0.0;
        sum += fringed(haloAt, dir, ghosts.w * 2.0) * ring * ghosts.z * inside;
        return float4(sum, 1.0);
    }
};
