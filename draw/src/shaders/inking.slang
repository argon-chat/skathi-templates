// What the stroke and image shaders share: the stroke vertex, the layer's transform and the ink varyings.
import sk.gpu;
import viewport;

/// A stroke's vertex as ink.ts packs it, 28 bytes.
[SkVertex]
struct StrokeVertex
{
    float2 position;
    /// Edge, density, shade, and the pencil phase with the sign that says the colour is the theme's ink.
    [SkNormalized("snorm8x4")] float4 attr;
    [SkNormalized] float4 color;
    float depth;
    float2 along;
};

/// A spray or airbrush dab: the same bytes, one instance per vertex of the mesh.
[SkVertex]
[SkInstance]
struct Dab
{
    float2 center;
    [SkNormalized("snorm8x4")] float4 attr;
    [SkNormalized] float4 color;
    float depth;
    /// The radius in x.
    float2 size;
};

/// The affine transform of a layer's strokes: a, b, c, d, then e, f.
struct Model
{
    float4 m;
    float4 t;
};

struct Ink
{
    float4 position : SV_Position;
    float edge;
    float density;
    float shade;
    float4 color;
    float2 doc;
    nointerpolation float depth;
    float2 along;
    nointerpolation float phase;
};

/// A fragment that writes the stroke's own depth, so a translucent stroke covers a sample once.
struct Layered
{
    float4 color : SV_Target;
    float depth : SV_Depth;
};

Ink inkVertex(View view, Model model, float2 p, float4 attr, float4 color, float depth, float2 along)
{
    Ink o;
    float2 q = float2(model.m.x * p.x + model.m.z * p.y, model.m.y * p.x + model.m.w * p.y) + model.t.xy;
    o.position = view.clip(view.toScreen(q));
    o.edge = attr.x;
    o.density = attr.y;
    o.shade = attr.z;
    o.color = attr.w > 0.0 ? float4(view.ink.rgb, color.a) : color;
    o.phase = abs(round(attr.w * 127.0)) - (attr.w > 0.0 ? 1.0 : 0.0);
    o.doc = q;
    o.depth = depth;
    o.along = along;
    return o;
}

float coverage(float edge)
{
    float d = abs(edge);
    return clamp((1.0 - d) / max(fwidth(d), 1e-4) + 0.5, 0.0, 1.0);
}

float4 premultiply(float3 c, float a)
{
    return float4(c * a, a);
}
