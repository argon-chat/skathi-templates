// Procedural surfaces: albedo, roughness, emission and fine relief of the ground, rocks, obstacles and the
// land on the horizon, from noise in world space. Rock gets broad colour variation, sedimentary bands, thin
// cracks and moss or lichen on the faces that look up; the bed gets sand grains, ripples and pebbles. The
// distance field is too coarse to hold relief finer than a few centimetres, so `bumpNormal` adds it to the
// shading normal from gradient noise, fading each octave out once a pixel covers its wavelength.

module materials;

import sk.noise;
import "terrain.slang";
import "world.slang";

public struct SurfaceSample
{
    public float3 albedo;
    public float roughness;
    /// Luminance the surface emits, cd/m².
    public float3 emission;
    /// Cavities darken ambient light: 1 open, 0 deep in a crack.
    public float cavity;
    /// How strongly `bumpNormal` roughens the shading normal.
    public float relief;
};

float triplanar(float3 p, float3 n, float scale, float octaves)
{
    float3 w = pow(abs(n), float3(4.0));
    w /= (w.x + w.y + w.z);
    return fbm<Perlin>(p.yz * scale, octaves) * w.x + fbm<Perlin>(p.xz * scale, octaves) * w.y
        + fbm<Perlin>(p.xy * scale, octaves) * w.z;
}

/// Thin cracks on the plane that faces `n` most: Worley cell edges, broken up so they don't tile.
float cracksAt(float3 p, float3 n, float scale)
{
    float3 a = abs(n);
    float2 q = a.x > a.y && a.x > a.z ? p.zy : (a.y > a.z ? p.xz : p.xy);
    float e = worleyEdge(q * scale + Perlin.at(q * scale * 0.5) * 0.6);
    float gaps = smoothstep(0.3, 0.6, Perlin.at(q * scale * 0.23 + 5.0));
    return smoothstep(0.035, 0.0, e) * gaps;
}

/// The shading normal with relief from gradient noise at four scales, 4 cm to 2 m; `footprint` is the
/// width of the pixel on the surface (m).
public float3 bumpNormal(float3 p, float3 n, float footprint, float relief)
{
    if (relief <= 0.0)
        return n;
    float3 g = float3(0.0);
    float freq = 0.6;
    float amp = 0.55;
    for (int i = 0; i < 5; i++)
    {
        float fade = saturate(1.6 - footprint * freq * 3.0);
        if (fade <= 0.0)
            break;
        g += Perlin.derivatives(p * freq + float(i) * 17.3).yzw * amp * fade;
        freq *= 2.6;
        amp *= 0.62;
    }
    g -= n * dot(g, n);
    return normalize(n - g * relief);
}

public SurfaceSample surface(SceneLook look, SceneShape shape, uint material, float3 p, float3 n)
{
    SurfaceSample s;
    s.emission = float3(0.0);
    s.cavity = 1.0;
    s.relief = 0.0;
    uint style = look.grid.w;
    if (material == MATERIAL_OBSTACLE)
    {
        float veins = abs(triplanar(p, n, 3.0, 3.0));
        s.albedo = lerp(float3(0.78, 0.76, 0.72), float3(0.52, 0.5, 0.48), smoothstep(0.02, 0.0, veins - 0.04));
        s.roughness = 0.22;
        s.relief = 0.05;
        return s;
    }
    float large = triplanar(p, n, 0.45, 3.0);
    float fine = triplanar(p, n, 3.2, 4.0);
    float far = length(p.xz);
    if (far > 60.0)
    {
        // Land on the horizon: scrub and trees on the gentle slopes, bare rock on the steep ones.
        float scrub = smoothstep(0.55, 0.8, n.y) * (0.75 + 0.25 * large);
        float3 bare = look.rock.rgb * 1.2;
        float3 green = style == 0u ? float3(0.07, 0.1, 0.05) : look.rock.rgb * 0.8;
        s.albedo = lerp(bare, green, scrub) * (0.8 + 0.3 * fine);
        s.roughness = 0.9;
        return s;
    }
    float sea = shape.far.x;
    if (material == MATERIAL_ROCK || (material == MATERIAL_GROUND && n.y < 0.72))
    {
        float bands = sin(p.y * 9.0 + large * 3.0 + fine * 0.8);
        float strata = smoothstep(0.75, 1.0, bands);
        float3 base = lerp(look.rock.rgb, look.rock.rgb * float3(1.15, 1.05, 0.92), saturate(large * 0.8 + 0.5));
        base *= 1.0 - strata * 0.28;
        float up = smoothstep(0.45, 0.85, n.y);
        float accent = smoothstep(0.55 - look.rockAccent.w * 0.5, 0.75, large * 0.5 + 0.5 + fine * 0.3) * up;
        base = lerp(base, look.rockAccent.rgb, accent * look.rockAccent.w);
        float crack = cracksAt(p, n, 2.4);
        base *= 1.0 - saturate(crack) * 0.45;
        if (style == 0u)
        {
            // The splash zone: dark wet rock with green weed just above the water, pale barnacles in it.
            float splash = smoothstep(sea + 0.9, sea + 0.15, p.y) * smoothstep(sea - 0.6, sea - 0.1, p.y);
            float weed = splash * smoothstep(0.1, 0.6, Perlin.at(p.xz * 6.0 + p.y * 3.0) + 0.3);
            base = lerp(base, float3(0.05, 0.075, 0.035), weed * 0.8);
            float3 shell = p * 38.0;
            float barnacle = step(0.8, hash(floor(shell))) * smoothstep(0.42, 0.25, length(frac(shell) - 0.5)) * splash * (1.0 - weed);
            base = lerp(base, float3(0.55, 0.53, 0.48), barnacle * 0.7);
        }
        s.albedo = base * (0.8 + 0.35 * fine);
        s.roughness = look.rock.w;
        s.cavity = saturate(0.6 + fine * 1.2) * (1.0 - saturate(crack) * 0.5);
        s.relief = 0.75;
    }
    else
    {
        float ripples = sin(dot(p.xz, float2(5.3, 2.1)) + fine * 3.0) * 0.5 + 0.5;
        float grains = hash(floor(p.xz * 90.0));
        float3 base = look.bed.rgb * (0.82 + 0.12 * ripples + 0.18 * fine + 0.1 * grains);
        // Pebbles: a scatter of Worley cells, each its own shade, darker in the gaps between them.
        Cell3 c = worley(float3(p.xz * 13.0, 0.0));
        float present = step(0.55, float(c.id & 0xffffu) / 65535.0) * smoothstep(-0.2, 0.3, large);
        float pebble = smoothstep(0.35, 0.15, c.f1) * present;
        float shade = float(c.id >> 16u) / 65535.0;
        float3 stone = lerp(look.rock.rgb, look.bed.rgb, shade * 0.5) * (0.55 + 0.8 * frac(shade * 7.3));
        base = lerp(base, stone, pebble);
        // Each pebble sits in a little hollow of its own shadow.
        float ring = present * smoothstep(0.42, 0.3, c.f1) * (1.0 - pebble);
        s.albedo = base;
        s.roughness = look.bed.w;
        s.cavity = saturate(0.8 + fine) * (1.0 - ring * 0.35);
        s.relief = 0.35 + pebble * 0.4;
    }
    if (style == 2u && material == MATERIAL_GROUND && look.cracks.w > 0.0)
    {
        float crack = cracksAt(p, n, 1.3);
        float hotSpots = smoothstep(0.45, 0.8, large * 0.5 + 0.5);
        crack *= look.cracks.w * saturate(n.y * 1.5) * hotSpots;
        s.emission = look.cracks.rgb * crack * (0.6 + 0.4 * fine);
        s.albedo *= 1.0 - crack * 0.7;
    }
    return s;
}
