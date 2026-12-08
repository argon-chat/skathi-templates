// Spray and embers. Reads: the splats, scene depth. Writes, blended over the frame: particles that left
// the body of the fluid drawn as small lit droplets (water, slime), and for lava, embers that rise and
// fade from the hottest particles. The particle-effects slot of the frame, after the fluid surface.

import sk.gpu;
import sk.noise;
import sk.color;
import "../../gfx/shaders/frame.slang";
import "../../gfx/shaders/sky.slang";
import "../../gfx/shaders/ssfr/splats.slang";
import "../../scene/shaders/world.slang";

ParameterBlock<FrameBlock> frame;
ParameterBlock<WorldBlock> world;
ParameterBlock<SplatBlock> fluid;

struct Occluder
{
    [SkUnfilterable] Texture2D<float> sceneDepth;
};
ParameterBlock<Occluder> occluder;

struct SprayVarying
{
    float4 position : SV_Position;
    float2 corner;
    float4 colour;
    float depth;
};

[SkFeature("float32-filterable")]
[SkShader("vertex")]
SprayVarying sprayVertex(uint vertex : SV_VertexID, uint instance : SV_InstanceID)
{
    Frame f = frame.view;
    SceneLook look = world.look;
    Splat s = fluid.splats[instance];
    const float2 corners[6] = { float2(-1, -1), float2(1, -1), float2(1, 1), float2(-1, -1), float2(1, 1), float2(-1, 1) };
    float2 c = corners[vertex];
    SprayVarying o;
    o.corner = c;
    o.position = float4(0.0, 0.0, 2.0, 1.0);
    o.colour = float4(0.0);
    o.depth = 1.0;
    if (s.position.w <= 0.0)
        return o;
    float3 centre = s.position.xyz;
    float radius;
    float3 light;
    float alpha;
    float seed = hash(float(instance) * 0.618);
    if (look.grid.w == 2u)
    {
        float hot = saturate(s.data.y);
        if (seed > 0.06 || hot < 0.7 || s.data.w > 1.05)
            return o;
        float phase = frac(f.eye.w * (0.25 + seed * 2.0) + seed * 37.0);
        float3 drift = float3(sin(phase * 9.0 + seed * 40.0), 0.0, cos(phase * 7.0 + seed * 23.0)) * 0.12 * phase;
        centre += float3(0.0, phase * (0.6 + seed * 6.0), 0.0) + drift;
        radius = 0.012 * (1.0 - phase * 0.6);
        float3 glow = pow(kelvinToSrgb(1300.0 + 600.0 * hot), float3(2.2));
        // An ember lights up only once it has left the melt; inside the flow it would add up to a glare.
        light = glow * look.lava.x * 1.6 * (1.0 - phase) * (1.0 - phase) * smoothstep(0.04, 0.2, phase);
        alpha = 0.0;
    }
    else
    {
        // Water's spray is the whitewater pass's.
        if (look.grid.w == 0u || s.data.w >= fluid.params.size.z)
            return o;
        radius = s.position.w * (look.grid.w == 0u ? 0.32 : 0.55);
        float3 sunLux = sunIlluminance(frame);
        float3 sky = ambientIrradiance(frame.ambient, float3(0.0, 1.0, 0.0));
        float3 tint = look.grid.w == 0u ? float3(0.9, 0.97, 1.0) : look.scatter.rgb;
        light = tint * (sunLux * 0.5 + sky) / 3.14159;
        alpha = look.grid.w == 0u ? 0.55 : 0.9;
    }
    float3 v = viewPos(f, centre);
    float4 clip = transform(f.proj, float4(v + float3(c * radius, 0.0), 1.0));
    o.position = clip;
    o.colour = float4(light * f.exposure.x, alpha);
    float4 cc = transform(f.proj, float4(v, 1.0));
    o.depth = cc.z / cc.w;
    return o;
}

[SkShader("fragment")]
float4 sprayFragment(SprayVarying v) : SV_Target
{
    float r2 = dot(v.corner, v.corner);
    if (r2 > 1.0)
        discard;
    if (occluder.sceneDepth.Load(int3(int2(v.position.xy), 0)) < v.depth)
        discard;
    float soft = 1.0 - r2;
    soft *= soft;
    return float4(v.colour.rgb * soft, v.colour.a * soft);
}
