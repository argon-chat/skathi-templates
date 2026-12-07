import sk.gpu;
import sk.gpu.fullscreen;
import viewport;

ParameterBlock<View> view;

/// Overlay marks in CSS pixels, 40 bytes each.
[SkVertex]
struct Mark
{
    float2 position;
    float2 local;
    [SkNormalized] float4 color;
    [SkNormalized] float4 fill;
    float4 params;
};

struct MarkVarying
{
    float4 position : SV_Position;
    float2 local;
    float4 color;
    float4 fill;
    float4 params;
};

[SkShader("vertex")]
FullscreenVarying cover(uint id : SV_VertexID)
{
    return fullscreenVertex(id);
}

float rule(float d, float px)
{
    return clamp(0.5 * px + 0.5 - d, 0.0, 1.0);
}

[SkShader("fragment")]
float4 fsGrid(float4 pos : SV_Position) : SV_Target
{
    float scale = length(view.xform.xy);
    float unit = view.grid.y;
    float spacing = unit * scale;
    float2 doc = view.toDoc(pos.xy);
    float px = view.size.z;
    float2 f = (frac(doc / unit + 0.5) - 0.5) * spacing;
    float a = 0.0;
    if (view.grid.z < 1.5)
    {
        float r = 1.1 * px;
        a = 1.0 - smoothstep(r - 0.7, r + 0.7, length(f));
    }
    else if (view.grid.z < 2.5)
    {
        a = rule(abs(f.y), px) * 0.7;
    }
    else
    {
        a = max(rule(abs(f.x), px), rule(abs(f.y), px)) * 0.5;
    }
    a *= smoothstep(5.0 * px, 14.0 * px, spacing) * view.grid.x;
    return float4(view.ink.rgb * a, a);
}

[SkShader("vertex")]
float4 vsRing(uint i : SV_VertexID) : SV_Position
{
    float2 corners[6] = { float2(-1.0, -1.0), float2(1.0, -1.0), float2(-1.0, 1.0), float2(-1.0, 1.0), float2(1.0, -1.0), float2(1.0, 1.0) };
    return view.clip(view.cursor.xy + corners[i] * (view.cursor.z + 4.0 * view.size.z));
}

[SkShader("fragment")]
float4 fsRing(float4 pos : SV_Position) : SV_Target
{
    float d = length(pos.xy - view.cursor.xy);
    float r = view.cursor.z;
    float px = view.size.z;
    float dark = (1.0 - smoothstep(0.35 * px, 0.35 * px + 1.0, abs(d - r))) * 0.8 * view.cursor.w;
    float light = (1.0 - smoothstep(0.35 * px, 0.35 * px + 1.0, abs(d - r - 1.4 * px))) * 0.75 * view.cursor.w * (1.0 - dark);
    return float4(view.ink.rgb * dark + view.paper.rgb * light, dark + light);
}

[SkShader("vertex")]
MarkVarying vsMark(Mark m)
{
    MarkVarying o;
    o.position = view.clip(m.position * view.size.z);
    o.local = m.local;
    o.color = m.color;
    o.fill = m.fill;
    o.params = m.params;
    return o;
}

// Lines: local is (along, across), params (0, half width, dash). Discs: local is the offset from
// the centre, params (1, radius, ring). Squares: (2, half side, ring).
[SkShader("fragment")]
float4 fsMark(MarkVarying i) : SV_Target
{
    float px = view.size.z;
    float kind = i.params.x;
    if (kind < 0.5)
    {
        float a = clamp((i.params.y - abs(i.local.y)) * px + 0.5, 0.0, 1.0);
        if (i.params.z > 0.0 && frac(i.local.x / i.params.z) > 0.5)
            a = 0.0;
        return float4(i.color.rgb, 1.0) * i.color.a * a;
    }
    float d = length(i.local);
    if (kind > 1.5)
    {
        float2 q = abs(i.local) - (i.params.y - 2.0);
        d = length(max(q, float2(0.0, 0.0))) + min(max(q.x, q.y), 0.0) + 2.0;
    }
    float outer = clamp((i.params.y - d) * px + 0.5, 0.0, 1.0);
    float inner = clamp((i.params.y - i.params.z - d) * px + 0.5, 0.0, 1.0);
    float4 ring = float4(i.color.rgb, 1.0) * i.color.a;
    float4 fill = float4(i.fill.rgb, 1.0) * i.fill.a;
    return lerp(ring, fill, inner) * outer;
}
