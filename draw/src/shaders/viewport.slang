// The view every pass draws through: bind group `view`, one buffer the renderer writes each frame.

struct View
{
    /// Zoom times device pixel ratio as a rotation (cos, sin), then the offset in device pixels.
    float4 xform;
    /// Target width, height, device pixel ratio.
    float4 size;
    float4 ink;
    float4 paper;
    /// x, y, radius in device pixels, opacity.
    float4 cursor;
    /// Opacity, spacing in document units, pattern (1 dots, 2 ruled, 3 squared).
    float4 grid;

    float4 clip(float2 px)
    {
        return float4(px.x / size.x * 2.0 - 1.0, 1.0 - px.y / size.y * 2.0, 0.0, 1.0);
    }

    float2 toScreen(float2 p)
    {
        float2 r = xform.xy;
        return float2(r.x * p.x - r.y * p.y, r.y * p.x + r.x * p.y) + xform.zw;
    }

    float2 toDoc(float2 px)
    {
        float2 r = xform.xy;
        float2 q = px - xform.zw;
        return float2(r.x * q.x + r.y * q.y, r.x * q.y - r.y * q.x) / dot(r, r);
    }

    bool darkPaper()
    {
        return dot(paper.rgb, float3(0.299, 0.587, 0.114)) < 0.5;
    }
};
