// Whitewater. Reads: the whitewater particles the simulation carries, scene depth, fluid depth. Writes two
// things at two points of the frame. Before the fluid surface is shaded, foam riding on the water goes into
// the fluid's thickness target as soft patches in its foam channel, which the surface pass draws as a
// white layer that moves with the flow; bubbles add a paler cloud a little way under the surface. After
// it, over the lit frame, spray flies as soft droplets lit by the sun and sky, and one in four drags a
// wide, faint puff of mist that glows when the sun is behind it and fades where it meets the scene:
// HDRP's slot for particle effects, after the transparent surfaces.

import sk.gpu;
import "../../gfx/shaders/frame.slang";
import "../../gfx/shaders/sky.slang";
import "../../gfx/shaders/ssfr/splats.slang";
import "../../scene/shaders/world.slang";

struct WhitewaterParams
{
    /// x: droplet radius (m), y: foam patch radius (m), z: foam each patch adds, w: 0.
    float4 shape;
    /// The size of the target being drawn: width, height, 1 / width, 1 / height.
    float4 target;
};

struct WhitewaterBlock
{
    StructuredBuffer<WhitewaterParticle> particles;
    ConstantBuffer<WhitewaterParams> params;
    [SkUnfilterable] Texture2D<float> sceneDepth;
    [SkUnfilterable] Texture2D<float> fluidDepth;
};

ParameterBlock<FrameBlock> frame;
ParameterBlock<WorldBlock> world;
ParameterBlock<WhitewaterBlock> whitewater;

struct WhitewaterVarying
{
    float4 position : SV_Position;
    float2 corner;
    /// rgb: light (pre-exposed), a: opacity or foam amount.
    float4 colour;
    /// Linear distance from the eye.
    float distance;
    float depth;
};

WhitewaterVarying hidden(float2 c)
{
    WhitewaterVarying o;
    o.position = float4(0.0, 0.0, 2.0, 1.0);
    o.corner = c;
    o.colour = float4(0.0);
    o.distance = 0.0;
    o.depth = 1.0;
    return o;
}

/// A camera-facing quad around `centre`, drawn out along `flow` (world, cells per solver unit) the faster
/// it moves: foam streaks with the current, spray flies in sheets and streaks.
WhitewaterVarying quad(Frame f, float3 centre, float2 c, float radius, float4 colour, float3 flow, float pull)
{
    WhitewaterVarying o;
    float3 v = viewPos(f, centre);
    float2 along = transform(f.view, float4(flow, 0.0)).xy;
    float speed = length(along);
    float2 a = speed > 1e-4 ? along / speed : float2(1.0, 0.0);
    float2 b = float2(-a.y, a.x);
    float stretch = 1.0 + min(speed * pull, 3.0);
    float2 offset = (a * c.x * stretch + b * c.y) * radius;
    o.position = transform(f.proj, float4(v + float3(offset, 0.0), 1.0));
    o.corner = c;
    o.colour = colour;
    o.distance = length(centre - f.eye.xyz);
    float4 cc = transform(f.proj, float4(v, 1.0));
    o.depth = cc.z / cc.w;
    return o;
}

static const float2 CORNERS[6] = { float2(-1, -1), float2(1, -1), float2(1, 1), float2(-1, -1), float2(1, 1), float2(-1, 1) };

[SkFeature("float32-filterable")]
[SkShader("vertex")]
WhitewaterVarying sprayVertex(uint vertex : SV_VertexID, uint instance : SV_InstanceID)
{
    Frame f = frame.view;
    SceneLook look = world.look;
    WhitewaterParticle w = whitewater.particles[instance];
    float2 c = CORNERS[vertex];
    if (w.position.w <= 0.0 || uint(w.velocity.w + 0.5) != 0u)
        return hidden(c);
    float3 centre = look.domain.xyz + w.position.xyz * look.domain.w;
    float life = saturate(w.position.w * 4.0);
    float3 sunLux = sunIlluminance(frame);
    float3 sky = ambientIrradiance(frame.ambient, float3(0.0, 1.0, 0.0));
    float3 light = (sunLux * 0.6 + sky) / 3.14159 * 0.9;
    float radius = whitewater.params.shape.x * (0.6 + 0.8 * frac(float(instance) * 0.618));
    if (instance % 4u == 0u)
    {
        float3 view = normalize(centre - f.eye.xyz);
        float forward = 1.0 + 3.0 * pow(saturate(dot(view, f.sunDir.xyz)), 6.0);
        float3 mist = (sunLux * 0.25 * forward + sky) / 3.14159 * 0.8;
        float puff = 0.22 + 0.18 * frac(float(instance) * 0.381966);
        return quad(f, centre, c, puff, float4(mist * f.exposure.x, 0.07 * life), w.velocity.xyz, 0.6);
    }
    return quad(f, centre, c, radius, float4(light * f.exposure.x, 0.45 * life), w.velocity.xyz, 4.0);
}

[SkShader("fragment")]
float4 sprayFragment(WhitewaterVarying v) : SV_Target
{
    float r2 = dot(v.corner, v.corner);
    if (r2 > 1.0)
        discard;
    int2 px = int2(v.position.xy);
    float scene = whitewater.sceneDepth.Load(int3(px, 0));
    if (scene < v.depth)
        discard;
    Frame f = frame.view;
    float gap = viewDepth(f, scene) - viewDepth(f, v.depth);
    float soft = (1.0 - r2) * (1.0 - r2) * saturate(gap / 0.25);
    return float4(v.colour.rgb * soft * v.colour.a, v.colour.a * soft);
}

[SkShader("vertex")]
WhitewaterVarying foamVertex(uint vertex : SV_VertexID, uint instance : SV_InstanceID)
{
    Frame f = frame.view;
    SceneLook look = world.look;
    WhitewaterParticle w = whitewater.particles[instance];
    float2 c = CORNERS[vertex];
    uint kind = uint(w.velocity.w + 0.5);
    if (w.position.w <= 0.0 || kind == 0u)
        return hidden(c);
    float3 centre = look.domain.xyz + w.position.xyz * look.domain.w;
    float life = saturate(w.position.w * 2.0);
    float radius = whitewater.params.shape.y * (0.7 + 0.6 * frac(float(instance) * 0.754877));
    bool bubble = kind == 2u;
    float amount = whitewater.params.shape.z * life * (bubble ? 0.35 : 1.0);
    return quad(f, centre, c, radius * (bubble ? 0.6 : 1.0), float4(bubble ? 1.0 : 0.0, 0.0, 0.0, amount), w.velocity.xyz, bubble ? 0.0 : 3.0);
}

[SkShader("fragment")]
float4 foamFragment(WhitewaterVarying v) : SV_Target
{
    float r2 = dot(v.corner, v.corner);
    if (r2 > 1.0)
        discard;
    int2 full = int2(v.position.xy * frame.view.viewport.xy * whitewater.params.target.zw);
    if (whitewater.sceneDepth.Load(int3(full, 0)) < v.depth)
        discard;
    // Only foam at the fluid's visible surface counts, not foam hidden behind a wave; bubbles show as a
    // paler cloud a little way under it.
    float surface = whitewater.fluidDepth.Load(int3(full, 0));
    if (surface > 0.0 && v.distance > surface + (v.colour.r > 0.5 ? 0.6 : 0.25))
        discard;
    float soft = 1.0 - r2;
    return float4(0.0, v.colour.a * soft * soft, 0.0, 0.0);
}
