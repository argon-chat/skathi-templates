import sk.gpu;
import viewport;
import inking;

ParameterBlock<View> view;
ParameterBlock<Model> model;

[SkShader("vertex")]
Ink vs(StrokeVertex v)
{
    return inkVertex(view, model, v.position, v.attr, v.color, v.depth, v.along);
}

[SkShader("vertex")]
Ink vsDab(Dab d, uint vertex : SV_VertexID)
{
    float2 corners[6] = { float2(-1, -1), float2(1, -1), float2(-1, 1), float2(-1, 1), float2(1, -1), float2(1, 1) };
    float2 corner = corners[vertex];
    return inkVertex(view, model, d.center + corner * d.size.x, d.attr, d.color, d.depth, corner);
}

float4 pen(Ink i)
{
    return premultiply(i.color.rgb, coverage(i.edge) * i.color.a);
}

float4 brush(Ink i)
{
    float soft = 1.0 - smoothstep(0.7, 1.0, abs(i.edge));
    return premultiply(i.color.rgb, min(soft, coverage(i.edge)) * i.color.a);
}

float4 eraser(Ink i)
{
    return float4(0.0, 0.0, 0.0, coverage(i.edge) * i.color.a);
}

Layered layered(float4 color, Ink i)
{
    Layered o;
    o.color = color;
    o.depth = i.depth;
    return o;
}

[SkShader("fragment")]
float4 fsPen(Ink i) : SV_Target
{
    return pen(i);
}

[SkShader("fragment")]
float4 fsSpray(Ink i) : SV_Target
{
    return premultiply(i.color.rgb, coverage(length(i.along)) * i.color.a * i.density);
}

[SkShader("fragment")]
float4 fsAirbrush(Ink i) : SV_Target
{
    float r = length(i.along);
    float t = clamp((r - i.shade) / max(1.0 - i.shade, 0.001), 0.0, 1.0);
    float falloff = (exp(-4.0 * t * t) - exp(-4.0)) / (1.0 - exp(-4.0));
    return premultiply(i.color.rgb, falloff * coverage(r) * i.color.a * i.density);
}

[SkShader("fragment")]
float4 fsBrush(Ink i) : SV_Target
{
    return brush(i);
}

[SkShader("fragment")]
float4 fsEraser(Ink i) : SV_Target
{
    return eraser(i);
}

// Translucent strokes cover a sample once however often the ribbon overlaps itself.
[SkShader("fragment")]
Layered fsPenLayered(Ink i)
{
    return layered(pen(i), i);
}

[SkShader("fragment")]
Layered fsBrushLayered(Ink i)
{
    return layered(brush(i), i);
}

[SkShader("fragment")]
Layered fsEraserLayered(Ink i)
{
    return layered(eraser(i), i);
}

[SkShader("fragment")]
Layered fsMarker(Ink i)
{
    return layered(premultiply(i.color.rgb, i.color.a), i);
}

// On dark paper the marker screens what is under it, like a highlighter catching the light,
// rather than laying a translucent film of its colour over the paper.
[SkShader("fragment")]
Layered fsMarkerGlow(Ink i)
{
    float3 c = lerp(i.color.rgb, float3(1.0, 1.0, 1.0), 0.14);
    float a = min(1.0, i.color.a * 2.2);
    return layered(float4(c * a * 0.92, a * 0.1), i);
}

// Simplex noise (Gustavson, Ashima Arts), in [-1, 1].
float3 mod289(float3 x)
{
    return x - floor(x / 289.0) * 289.0;
}

float3 permute(float3 x)
{
    return mod289((x * 34.0 + 1.0) * x);
}

float simplex(float2 v)
{
    const float4 C = float4(0.211324865, 0.366025404, -0.577350269, 0.024390244);
    float2 i = floor(v + dot(v, C.yy));
    float2 x0 = v - i + dot(i, C.xx);
    float2 o = x0.x > x0.y ? float2(1.0, 0.0) : float2(0.0, 1.0);
    float2 x1 = x0 + C.xx - o;
    float2 x2 = x0 + C.zz;
    i = i - floor(i / 289.0) * 289.0;
    float3 p = permute(permute(i.y + float3(0.0, o.y, 1.0)) + i.x + float3(0.0, o.x, 1.0));
    float3 m = max(0.5 - float3(dot(x0, x0), dot(x1, x1), dot(x2, x2)), float3(0.0, 0.0, 0.0));
    m = m * m;
    m = m * m;
    float3 x = 2.0 * frac(p * C.www) - 1.0;
    float3 h = abs(x) - 0.5;
    float3 a0 = x - floor(x + 0.5);
    m *= 1.79284291 - 0.85373472 * (a0 * a0 + h * h);
    float3 g = float3(a0.x * x0.x + h.x * x0.y, a0.y * x1.x + h.y * x1.y, a0.z * x2.x + h.z * x2.y);
    return 130.0 * dot(m, g);
}

// Graphite: the paper's tooth, fixed in the document, with a fainter grain drawn out along the
// stroke. Pressure decides how much of the tooth the lead reaches; tilt lays the lead on its side.
[SkShader("fragment")]
Layered fsPencil(Ink i)
{
    float2 phase = float2(i.phase * 3.71, i.phase * 7.13);
    float tooth = simplex(i.doc * 0.42 + phase) * 0.6 + simplex(i.doc * 1.1 + float2(31.0, 7.0) + phase) * 0.4;
    float streak = simplex(float2(i.along.x * 0.1, i.along.y * 0.7));
    float mixed = lerp(tooth, streak, 0.25 + 0.35 * i.shade) * 0.5 + 0.5;
    float blur = clamp(length(fwidth(i.doc * 1.1)) - 0.7, 0.0, 1.0);
    float g = lerp(mixed, 0.5, blur);
    float reach = i.density * 1.1 - 0.05 - smoothstep(0.55, 1.0, abs(i.edge)) * 0.45;
    float lead = smoothstep(g - 0.12, g + 0.12, reach);
    float a = i.color.a * lead * (1.0 - 0.25 * i.shade);
    return layered(premultiply(i.color.rgb, a), i);
}
