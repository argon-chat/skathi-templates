// Procedural surfaces: albedo, roughness and emission of the ground, rocks and obstacles, from noise in
// world space. Triplanar where a surface can face any way, so nothing stretches.

module materials;

import sk.noise;
import "world.slang";

public struct SurfaceSample
{
    public float3 albedo;
    public float roughness;
    /// Luminance the surface emits, cd/m².
    public float3 emission;
    /// Cavities darken ambient light: 1 open, 0 deep in a crack.
    public float cavity;
};

float triplanar(float3 p, float3 n, float scale, float octaves)
{
    float3 w = pow(abs(n), float3(4.0));
    w /= (w.x + w.y + w.z);
    return fbm<Perlin>(p.yz * scale, octaves) * w.x + fbm<Perlin>(p.xz * scale, octaves) * w.y
        + fbm<Perlin>(p.xy * scale, octaves) * w.z;
}

public SurfaceSample surface(SceneLook look, uint material, float3 p, float3 n)
{
    SurfaceSample s;
    s.emission = float3(0.0);
    s.cavity = 1.0;
    uint style = look.grid.w;
    if (material == MATERIAL_OBSTACLE)
    {
        float veins = abs(triplanar(p, n, 3.0, 3.0));
        s.albedo = lerp(float3(0.78, 0.76, 0.72), float3(0.52, 0.5, 0.48), smoothstep(0.02, 0.0, veins - 0.04));
        s.roughness = 0.22;
        return s;
    }
    float large = triplanar(p, n, 0.45, 3.0);
    float fine = triplanar(p, n, 3.2, 4.0);
    float cells = worleyEdge(p.xz * 1.7 + float2(p.y * 0.4, 0.0));
    if (material == MATERIAL_ROCK || (material == MATERIAL_GROUND && n.y < 0.72))
    {
        float strata = sin(p.y * 7.0 + large * 4.0 + fine * 1.5) * 0.5 + 0.5;
        float3 base = lerp(look.rock.rgb, look.rock.rgb * float3(1.08, 0.98, 0.9), strata);
        float accent = smoothstep(0.55 - look.rockAccent.w * 0.5, 0.75, large * 0.5 + 0.5 + fine * 0.3);
        base = lerp(base, look.rockAccent.rgb, accent * look.rockAccent.w);
        s.albedo = base * (0.82 + 0.3 * fine);
        s.roughness = look.rock.w;
        s.cavity = saturate(0.55 + fine * 1.4);
    }
    else
    {
        float ripples = sin(dot(p.xz, float2(5.3, 2.1)) + fine * 3.0) * 0.5 + 0.5;
        float grains = hash(floor(p.xz * 90.0));
        s.albedo = look.bed.rgb * (0.84 + 0.12 * ripples + 0.2 * fine + 0.08 * grains);
        s.roughness = look.bed.w;
        s.cavity = saturate(0.8 + fine);
    }
    if (style == 2u && material == MATERIAL_GROUND && look.cracks.w > 0.0)
    {
        float crack = smoothstep(0.035, 0.0, cells) * smoothstep(0.5, 0.8, large * 0.5 + 0.5);
        crack *= look.cracks.w * saturate(n.y * 1.5);
        s.emission = look.cracks.rgb * crack * (0.6 + 0.4 * fine);
        s.albedo *= 1.0 - crack * 0.7;
    }
    return s;
}
