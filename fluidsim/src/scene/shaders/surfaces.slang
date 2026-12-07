// The scene's surface textures, baked in the scene worker (`surfaces.ts` holds the recipes). Two passes
// per layer over one tiling square: `bakeSurface` draws its albedo, height and roughness from noise;
// `bakeTexels` derives the normal and the cavity occlusion from the height, both wrapping at the edges,
// and packs the two rgba8 texels the renderer samples (albedo in sRGB and height; normal xy, roughness,
// occlusion). Mips are made on the CPU afterwards.

import sk.gpu;
import sk.noise;
import "../../gfx/shaders/tileable.slang";

static const uint SURFACE_ROCK = 0u;
static const uint SURFACE_ROCK_WET = 1u;
static const uint SURFACE_SAND = 2u;
static const uint SURFACE_GRAVEL = 3u;
static const uint SURFACE_COVER = 4u;
static const uint SURFACE_BARK = 5u;
static const uint SURFACE_LEAF = 6u;
static const uint SURFACE_BASALT = 7u;
static const uint SURFACE_ASH = 8u;
static const uint SURFACE_CRUST = 9u;

struct Recipe
{
    /// x: kind, y: seed.
    uint4 kind;
    /// rgb: main albedo (linear); w: roughness.
    float4 base;
    /// rgb: second albedo; w: how much of it.
    float4 accent;
    /// rgb: albedo of crevices, stains or what lies between; w: how much.
    float4 shadow;
    /// x: large features across the tile, y: small features across the tile, z: relief (m) of height 0
    /// to 1, w: the tile's size (m).
    float4 shape;
};

struct SurfaceJob
{
    /// x: texels on a side.
    uint4 size;
};

struct Surfaces
{
    ConstantBuffer<SurfaceJob> job;
    ConstantBuffer<Recipe> recipe;
    /// Per texel: rgb albedo (linear), a height 0 to 1.
    RWStructuredBuffer<float4> colour;
    /// Per texel: x roughness, y translucency.
    RWStructuredBuffer<float4> material;
    /// Per texel: the packed albedo and height, and the packed normal, roughness and occlusion.
    RWStructuredBuffer<uint2> texels;
};

ParameterBlock<Surfaces> surfaces;

struct Texel
{
    float3 albedo;
    float height;
    float roughness;
    float translucency;
};

float rand(uint id, uint k)
{
    return float(pcg(uint2(id, k)) & 0xffffu) / 65535.0;
}

Texel rock(Recipe r, float2 uv, float s, bool wet)
{
    float2 w = tileWarp(uv, 3.0, 0.035, s);
    float broad = tileFbm(w, 3.0, 5, 0.5, s);
    float grain = tileFbm(uv, 64.0, 3, 0.6, s + 1.0);
    Cell blocks = tileCells(w, r.shape.x, 1.0, s + 2.0);
    float crack = (1.0 - smoothstep(0.0, 0.018, blocks.f2 - blocks.f1)) * smoothstep(-0.1, 0.25, tileFbm(uv, 5.0, 3, 0.5, s + 10.0));
    Cell crystals = tileCells(uv, r.shape.y, 1.0, s + 3.0);
    float bands = sin((w.y * 7.0 + broad * 0.35) * 6.2831853) * 0.5 + 0.5;
    float flakes = smoothstep(0.55, 0.75, tileRidged(w, 6.0, 4, s + 8.0));

    Texel t;
    t.height = saturate(0.55 + 0.22 * broad + 0.05 * grain + 0.05 * (1.0 - crystals.f1) - 0.4 * crack - 0.06 * flakes);
    float3 albedo = r.base.rgb * (0.82 + 0.36 * rand(crystals.id, 1u)) * (0.92 + 0.16 * grain);
    float stains = smoothstep(-0.15, 0.45, tileFbm(uv, 4.0, 4, 0.5, s + 4.0));
    albedo = lerp(albedo, r.accent.rgb * (0.85 + 0.3 * bands), stains * r.accent.w);
    albedo = lerp(albedo, r.shadow.rgb, r.shadow.w * saturate(crack * 0.7 + saturate(0.35 - t.height) * 1.5));
    t.roughness = saturate(r.base.w + 0.08 * grain + 0.1 * flakes);
    t.translucency = 0.0;
    if (wet)
    {
        // Between the tides: a film of algae over the low ground, and barnacles in colonies.
        float algae = smoothstep(-0.25, 0.35, tileFbm(uv, 5.0, 5, 0.55, s + 7.0) - t.height * 0.4 + 0.2);
        albedo = lerp(albedo, r.shadow.rgb * (0.8 + 0.4 * grain), algae * 0.85);
        t.roughness = lerp(t.roughness, 0.35, algae);
        Cell b = tileCells(uv, r.shape.y * 0.9, 0.9, s + 6.0);
        float colony = smoothstep(0.15, 0.55, tileFbm(uv, 6.0, 3, 0.5, s + 9.0)) * (1.0 - algae * 0.6);
        if (rand(b.id, 7u) < r.accent.w * colony)
        {
            float size = 0.3 + 0.12 * rand(b.id, 8u);
            float cone = saturate(1.0 - b.f1 / size);
            float mouth = smoothstep(size * 0.32, size * 0.18, b.f1);
            t.height = max(t.height, t.height * 0.6 + 0.45 * pow(cone, 1.4) - 0.25 * mouth);
            albedo = lerp(albedo, float3(0.36, 0.34, 0.31) * (0.75 + 0.35 * rand(b.id, 9u)), smoothstep(0.0, 0.2, cone) * (1.0 - mouth * 0.8));
            t.roughness = lerp(t.roughness, 0.75, smoothstep(0.0, 0.15, cone));
        }
    }
    t.albedo = albedo;
    return t;
}

Texel sand(Recipe r, float2 uv, float s)
{
    float2 w = tileWarp(uv, 2.0, 0.06, s);
    float wave = frac(w.x * r.shape.x + tileFbm(uv, 3.0, 3, 0.5, s + 1.0) * 0.35);
    float ripple = smoothstep(0.0, 0.7, wave) * smoothstep(1.0, 0.75, wave);
    float broad = tileFbm(uv, 3.0, 4, 0.5, s + 2.0);
    float grains = ValueNoise.tiled(uv * 512.0, float2(512.0)) * 0.6 + ValueNoise.tiled(uv * 256.0 + 3.0, float2(256.0)) * 0.4;
    Cell specks = tileCells(uv, 160.0, 1.0, s + 3.0);
    Cell shells = tileCells(uv, r.shape.y, 1.0, s + 4.0);

    Texel t;
    t.height = saturate(0.45 + 0.18 * ripple + 0.08 * broad + 0.06 * grains);
    float3 albedo = r.base.rgb * (0.88 + 0.24 * grains) * (0.94 + 0.12 * broad);
    albedo = lerp(albedo, r.shadow.rgb, r.shadow.w * step(rand(specks.id, 1u), 0.08) * step(specks.f1, 0.3));
    float shell = step(rand(shells.id, 2u), r.accent.w) * smoothstep(0.16, 0.1, shells.f1);
    albedo = lerp(albedo, r.accent.rgb * (0.85 + 0.3 * rand(shells.id, 3u)), shell);
    t.height = max(t.height, t.height + shell * 0.08);
    t.albedo = albedo;
    t.roughness = saturate(r.base.w - shell * 0.3);
    t.translucency = 0.0;
    return t;
}

Texel gravel(Recipe r, float2 uv, float s)
{
    float fine = tileFbm(uv, 96.0, 3, 0.6, s);
    Texel t;
    t.height = 0.12 + 0.05 * fine;
    t.albedo = r.shadow.rgb * (0.85 + 0.3 * fine);
    t.roughness = 0.92;
    t.translucency = 0.0;
    [ForceUnroll]
    for (int layer = 0; layer < 2; layer++)
    {
        float cells = layer == 0 ? r.shape.x : r.shape.y;
        Cell c = tileCells(tileWarp(uv, 4.0, 0.01, s + float(layer)), cells, 0.85, s + 2.0 + float(layer));
        float radius = 0.38 + 0.12 * rand(c.id, 1u);
        float dome = sqrt(saturate(1.0 - (c.f1 / radius) * (c.f1 / radius)));
        float h = dome * (layer == 0 ? 0.85 : 0.55) * (0.8 + 0.3 * rand(c.id, 2u)) + 0.04 * fine;
        if (dome > 0.0 && h > t.height)
        {
            t.height = h;
            float3 tone = lerp(r.base.rgb, r.accent.rgb, rand(c.id, 3u));
            t.albedo = tone * (0.7 + 0.55 * rand(c.id, 4u)) * (0.92 + 0.16 * fine);
            t.roughness = lerp(0.45, 0.75, rand(c.id, 5u));
        }
    }
    return t;
}

Texel cover(Recipe r, float2 uv, float s)
{
    float broad = tileFbm(uv, 3.0, 5, 0.55, s);
    float moss = smoothstep(-0.05, 0.3, tileFbm(uv, 3.0, 5, 0.55, s + 1.0));
    float fibres = tileFbm(uv, 80.0, 3, 0.7, s + 2.0);
    Texel t;
    t.height = 0.35 + 0.1 * broad + moss * (0.25 + 0.15 * fibres);
    t.albedo = lerp(r.shadow.rgb * (0.8 + 0.4 * broad), r.base.rgb * (0.65 + 0.6 * (fibres * 0.5 + 0.5)), moss);
    t.roughness = lerp(0.88, r.base.w, moss);
    t.translucency = 0.0;
    // Fallen leaves lying flat, overlapping.
    for (int k = 0; k < 2; k++)
    {
        Cell c = tileCells(uv, r.shape.x * (1.0 + float(k) * 0.6), 1.0, s + 3.0 + float(k));
        if (rand(c.id, 1u) > r.accent.w)
            continue;
        float a = rand(c.id, 2u) * 6.2831853;
        float2 d = float2(cos(a) * c.toNearest.x + sin(a) * c.toNearest.y, -sin(a) * c.toNearest.x + cos(a) * c.toNearest.y);
        float e = (d.x / 0.38) * (d.x / 0.38) + (d.y / 0.16) * (d.y / 0.16);
        float h = 0.62 + 0.08 * float(k) + 0.04 * rand(c.id, 3u);
        if (e < 1.0 && h > t.height)
        {
            t.height = h + 0.03 * (1.0 - e);
            t.albedo = r.accent.rgb * (0.65 + 0.6 * rand(c.id, 4u)) * (1.0 - 0.3 * smoothstep(0.02, 0.0, abs(d.y)));
            t.roughness = 0.6;
        }
    }
    return t;
}

Texel bark(Recipe r, float2 uv, float s)
{
    float ring = frac(uv.y * r.shape.x + tileFbm(uv, 3.0, 2, 0.5, s) * 0.15);
    float ridge = smoothstep(0.0, 0.12, ring) * smoothstep(1.0, 0.55, ring);
    float fibres = Perlin.tiled(uv * float2(96.0, 6.0), float2(96.0, 6.0)) * 0.6
        + Perlin.tiled(uv * float2(192.0, 12.0) + 5.0, float2(192.0, 12.0)) * 0.4;
    float patches = smoothstep(0.2, 0.5, tileFbm(uv, 4.0, 4, 0.5, s + 1.0));
    Texel t;
    t.height = saturate(0.3 + 0.4 * ridge + 0.12 * fibres);
    t.albedo = lerp(r.shadow.rgb, r.base.rgb, ridge) * (0.85 + 0.3 * fibres);
    t.albedo = lerp(t.albedo, r.accent.rgb, patches * r.accent.w);
    t.roughness = r.base.w;
    t.translucency = 0.0;
    return t;
}

Texel leaf(Recipe r, float2 uv, float s)
{
    // u along the leaf, v across it.
    float across = uv.y * 2.0 - 1.0;
    float rib = smoothstep(0.07, 0.0, abs(across));
    float vein = smoothstep(0.08, 0.0, abs(frac(uv.x * r.shape.x - abs(across) * 1.5) - 0.5) - 0.42) * (1.0 - rib);
    float blotch = tileFbm(uv, 6.0, 4, 0.55, s);
    float cells = tileCells(uv, r.shape.y, 1.0, s + 1.0).f1;
    Texel t;
    t.height = 0.5 + 0.12 * rib + 0.05 * vein - 0.03 * cells;
    t.albedo = r.base.rgb * (0.85 + 0.25 * blotch) * (0.95 + 0.1 * cells);
    t.albedo = lerp(t.albedo, r.accent.rgb, max(rib * 0.8, vein * 0.35));
    t.albedo = lerp(t.albedo, r.shadow.rgb, smoothstep(0.75, 1.0, abs(across)) * r.shadow.w);
    t.roughness = r.base.w;
    t.translucency = 0.55 - 0.35 * rib;
    return t;
}

Texel basalt(Recipe r, float2 uv, float s)
{
    float2 w = tileWarp(uv, 2.0, 0.05, s);
    float broad = tileFbm(w, 3.0, 5, 0.5, s);
    float bands = sin((w.y * r.shape.x + broad * 0.6) * 6.2831853) * 0.5 + 0.5;
    Cell pores = tileCells(uv, r.shape.y, 1.0, s + 1.0);
    float pore = step(rand(pores.id, 1u), 0.45) * smoothstep(0.3, 0.12, pores.f1);
    float grain = tileFbm(uv, 96.0, 3, 0.6, s + 2.0);
    Texel t;
    t.height = saturate(0.55 + 0.2 * broad + 0.05 * bands + 0.04 * grain - 0.35 * pore);
    t.albedo = r.base.rgb * (0.85 + 0.3 * grain) * (0.9 + 0.2 * bands);
    t.albedo = lerp(t.albedo, r.accent.rgb, smoothstep(0.1, 0.6, broad) * r.accent.w);
    t.albedo = lerp(t.albedo, r.shadow.rgb, pore * r.shadow.w);
    t.roughness = saturate(r.base.w + 0.1 * grain);
    t.translucency = 0.0;
    return t;
}

Texel ash(Recipe r, float2 uv, float s)
{
    float grains = ValueNoise.tiled(uv * 384.0, float2(384.0));
    float broad = tileFbm(uv, 4.0, 4, 0.5, s);
    Cell clumps = tileCells(uv, r.shape.x, 0.9, s + 1.0);
    float clump = step(rand(clumps.id, 1u), r.accent.w) * sqrt(saturate(1.0 - clumps.f1 / 0.4));
    Cell specks = tileCells(uv, 200.0, 1.0, s + 2.0);
    Texel t;
    t.height = saturate(0.35 + 0.1 * broad + 0.05 * grains + 0.4 * clump);
    t.albedo = r.base.rgb * (0.8 + 0.4 * grains);
    t.albedo = lerp(t.albedo, r.accent.rgb * (0.8 + 0.4 * grains), step(0.01, clump));
    t.albedo = lerp(t.albedo, r.shadow.rgb, step(rand(specks.id, 2u), 0.05) * step(specks.f1, 0.25) * r.shadow.w);
    t.roughness = r.base.w;
    t.translucency = 0.0;
    return t;
}

Texel crust(Recipe r, float2 uv, float s)
{
    float2 w = tileWarp(uv, 2.0, 0.09, s);
    float rope = sin((w.x * r.shape.x + tileFbm(w, 3.0, 3, 0.5, s + 1.0) * 1.2) * 6.2831853);
    float folds = pow(abs(rope), 0.6);
    Cell cracks = tileCells(w, r.shape.y, 1.0, s + 2.0);
    float crack = 1.0 - smoothstep(0.0, 0.05, cracks.f2 - cracks.f1);
    float grain = tileFbm(uv, 96.0, 3, 0.6, s + 3.0);
    Texel t;
    t.height = saturate(0.5 + 0.25 * folds + 0.04 * grain - 0.4 * crack);
    t.albedo = r.base.rgb * (0.85 + 0.3 * grain);
    t.albedo = lerp(t.albedo, r.accent.rgb, (1.0 - folds) * r.accent.w);
    t.albedo = lerp(t.albedo, r.shadow.rgb, crack * r.shadow.w);
    t.roughness = saturate(r.base.w + 0.25 * (1.0 - folds));
    t.translucency = 0.0;
    return t;
}

[SkShader("compute")]
[SkWorkgroup(64)]
void bakeSurface(uint3 id : SV_DispatchThreadID)
{
    uint n = surfaces.job.size.x;
    if (id.x >= n * n)
        return;
    float2 uv = (float2(float(id.x % n), float(id.x / n)) + 0.5) / float(n);
    Recipe r = surfaces.recipe;
    float s = float(r.kind.y);
    Texel t;
    switch (r.kind.x)
    {
    case SURFACE_ROCK_WET: t = rock(r, uv, s, true); break;
    case SURFACE_SAND: t = sand(r, uv, s); break;
    case SURFACE_GRAVEL: t = gravel(r, uv, s); break;
    case SURFACE_COVER: t = cover(r, uv, s); break;
    case SURFACE_BARK: t = bark(r, uv, s); break;
    case SURFACE_LEAF: t = leaf(r, uv, s); break;
    case SURFACE_BASALT: t = basalt(r, uv, s); break;
    case SURFACE_ASH: t = ash(r, uv, s); break;
    case SURFACE_CRUST: t = crust(r, uv, s); break;
    default: t = rock(r, uv, s, false); break;
    }
    surfaces.colour[id.x] = float4(t.albedo, saturate(t.height));
    surfaces.material[id.x] = float4(t.roughness, t.translucency, 0.0, 0.0);
}

float heightAt(int2 p, int n)
{
    int2 q = ((p % n) + n) % n;
    return surfaces.colour[uint(q.y * n + q.x)].a;
}

float toSrgb(float c)
{
    return c <= 0.0031308 ? c * 12.92 : 1.055 * pow(c, 1.0 / 2.4) - 0.055;
}

uint packUnorm4(float4 v)
{
    uint4 b = uint4(round(saturate(v) * 255.0));
    return b.x | (b.y << 8u) | (b.z << 16u) | (b.w << 24u);
}

[SkShader("compute")]
[SkWorkgroup(64)]
void bakeTexels(uint3 id : SV_DispatchThreadID)
{
    int n = int(surfaces.job.size.x);
    if (id.x >= uint(n * n))
        return;
    Recipe r = surfaces.recipe;
    int2 p = int2(int(id.x) % n, int(id.x) / n);
    float texel = r.shape.w / float(n);
    float relief = r.shape.z;
    float h = heightAt(p, n);

    // Sobel gradient of the height, in metres per metre.
    float tl = heightAt(p + int2(-1, -1), n), t = heightAt(p + int2(0, -1), n), tr = heightAt(p + int2(1, -1), n);
    float l = heightAt(p + int2(-1, 0), n), rr = heightAt(p + int2(1, 0), n);
    float bl = heightAt(p + int2(-1, 1), n), b = heightAt(p + int2(0, 1), n), br = heightAt(p + int2(1, 1), n);
    float dx = ((tr + 2.0 * rr + br) - (tl + 2.0 * l + bl)) / 8.0;
    float dy = ((bl + 2.0 * b + br) - (tl + 2.0 * t + tr)) / 8.0;
    float3 normal = normalize(float3(-dx * relief / texel, -dy * relief / texel, 1.0));

    // Cavity: how far the height around rises above this texel, over growing rings.
    float occluded = 0.0;
    [ForceUnroll]
    for (int ring = 0; ring < 4; ring++)
    {
        int radius = 2 << ring;
        float rise = 0.0;
        for (int k = 0; k < 8; k++)
        {
            float a = float(k) * 0.785398 + float(ring) * 0.39;
            int2 o = int2(round(float2(cos(a), sin(a)) * float(radius)));
            rise += saturate((heightAt(p + o, n) - h) * relief / (float(radius) * texel));
        }
        occluded += rise / 8.0;
    }
    float ao = saturate(1.0 - occluded * 0.45);

    float4 c = surfaces.colour[id.x];
    float4 m = surfaces.material[id.x];
    float last = r.kind.x == SURFACE_LEAF ? m.y : ao;
    surfaces.texels[id.x] = uint2(packUnorm4(float4(toSrgb(c.r), toSrgb(c.g), toSrgb(c.b), h)),
        packUnorm4(float4(normal.xy * 0.5 + 0.5, m.x, last)));
}
