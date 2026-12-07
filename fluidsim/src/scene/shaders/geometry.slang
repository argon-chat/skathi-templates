// The scenery bake, run in the scene worker on its own device. `sampleField` evaluates the world's field
// (field.slang) at the nodes of a batch of blocks, for the mesh extraction and the collision volume.
// `bakeVertices` gives each extracted vertex what the renderer needs and cannot afford per frame: its
// normal from the field's gradient (so blocks join without seams), how much sky it sees and from which
// direction (rays traced through the collision volume, which holds the large-scale occlusion the screen
// cannot), how concave or convex the surface is around it, and which part of the world it belongs to.

import sk.gpu;
import sk.gpu.pack;
import sk.noise;
import "field.slang";

ParameterBlock<FieldBlock> field;

struct SampleJob
{
    /// x: node spacing (m).
    float4 cell;
    /// xyz: nodes on each axis of a block; w: blocks in this batch.
    uint4 dims;
};

struct Sampling
{
    ConstantBuffer<SampleJob> job;
    /// xyz: world position of each block's node (0, 0, 0).
    StructuredBuffer<float4> origins;
    RWStructuredBuffer<float> values;
};

ParameterBlock<Sampling> sampling;

[SkShader("compute")]
[SkWorkgroup(64)]
void sampleField(uint3 id : SV_DispatchThreadID)
{
    uint3 dims = sampling.job.dims.xyz;
    uint per = dims.x * dims.y * dims.z;
    uint block = id.y;
    if (id.x >= per || block >= sampling.job.dims.w)
        return;
    uint x = id.x % dims.x;
    uint y = (id.x / dims.x) % dims.y;
    uint z = id.x / (dims.x * dims.y);
    float3 p = sampling.origins[block].xyz + float3(float(x), float(y), float(z)) * sampling.job.cell.x;
    sampling.values[block * per + id.x] = sceneField(field, p);
}

struct VertexJob
{
    /// xyz: world position of the collision volume's voxel (0, 0, 0); w: its spacing (m).
    float4 coarseOrigin;
    /// xyz: voxels of the collision volume on each axis; w: vertices in this batch.
    uint4 coarseDims;
    /// x: gradient step (m), y: longest occlusion ray (m), z: rays per vertex, w: the first vertex's index.
    float4 options;
};

struct Vertices
{
    ConstantBuffer<VertexJob> job;
    StructuredBuffer<float> coarse;
    StructuredBuffer<float4> positions;
    /// Per vertex: x the normal and y the bent normal (octahedral, two snorm16 each), z four unorm8: sky
    /// visibility, curvature (0.5 flat), part (0 ground, 1 + rock kind) over 8, a random shade.
    RWStructuredBuffer<uint4> attributes;
};

ParameterBlock<Vertices> vertices;

float coarseAt(int3 i)
{
    uint3 n = vertices.job.coarseDims.xyz;
    int3 c = clamp(i, int3(0), int3(n) - 1);
    return vertices.coarse[(uint(c.z) * n.y + uint(c.y)) * n.x + uint(c.x)];
}

/// The redistanced world inside the collision volume, the ground beyond it.
float coarseDistance(float3 p)
{
    VertexJob j = vertices.job;
    float3 g = (p - j.coarseOrigin.xyz) / j.coarseOrigin.w;
    float3 n = float3(j.coarseDims.xyz) - 1.0;
    if (any(g < float3(0.0)) || any(g > n))
        return groundField(field, p) * 0.8;
    int3 i = int3(floor(g));
    float3 t = g - float3(i);
    float c00 = lerp(coarseAt(i), coarseAt(i + int3(1, 0, 0)), t.x);
    float c10 = lerp(coarseAt(i + int3(0, 1, 0)), coarseAt(i + int3(1, 1, 0)), t.x);
    float c01 = lerp(coarseAt(i + int3(0, 0, 1)), coarseAt(i + int3(1, 0, 1)), t.x);
    float c11 = lerp(coarseAt(i + int3(0, 1, 1)), coarseAt(i + int3(1, 1, 1)), t.x);
    return lerp(lerp(c00, c10, t.y), lerp(c01, c11, t.y), t.z);
}

uint packSnorm2(float2 v)
{
    int2 i = int2(round(clamp(v, float2(-1.0), float2(1.0)) * 32767.0));
    return (uint(i.x) & 0xffffu) | ((uint(i.y) & 0xffffu) << 16u);
}

uint packUnorm4(float4 v)
{
    uint4 b = uint4(round(saturate(v) * 255.0));
    return b.x | (b.y << 8u) | (b.z << 16u) | (b.w << 24u);
}

[SkShader("compute")]
[SkWorkgroup(64)]
void bakeVertices(uint3 id : SV_DispatchThreadID)
{
    VertexJob j = vertices.job;
    if (id.x >= j.coarseDims.w)
        return;
    float3 p = vertices.positions[id.x].xyz;

    // The field at eight points, through one call site so the compiled shader holds one copy of it: a
    // tetrahedron around the vertex for the normal, three points out along the normal for the curvature
    // (below their distance in a hollow, above it on a ridge or an edge), one just inside for the part.
    const float3 tetra[4] = { float3(1.0, -1.0, -1.0), float3(-1.0, -1.0, 1.0), float3(-1.0, 1.0, -1.0), float3(1.0, 1.0, 1.0) };
    const float radii[3] = { 0.025, 0.06, 0.14 };
    float3 gradient = float3(0.0, 1e-7, 0.0);
    float3 n = float3(0.0, 1.0, 0.0);
    float curve = 0.0;
    uint part = 0u;
    [loop]
    for (uint k = 0u; k < 8u; k++)
    {
        if (k == 4u)
            n = normalize(gradient);
        float3 q = k < 4u ? p + tetra[k] * j.options.x : (k < 7u ? p + n * radii[k - 4u] : p - n * 0.01);
        uint at;
        float v = sceneField(field, q, at);
        if (k < 4u)
            gradient += tetra[k] * v;
        else if (k < 7u)
            curve += (v - radii[k - 4u]) / radii[k - 4u];
        else
            part = at;
    }
    curve = clamp(curve / 3.0, -1.0, 1.0);

    // Sky visibility and the bent normal: cosine-distributed rays around the normal, each marched
    // through the collision volume until it hits the world or leaves it.
    float3 t1 = normalize(abs(n.y) < 0.9 ? cross(n, float3(0.0, 1.0, 0.0)) : cross(n, float3(1.0, 0.0, 0.0)));
    float3 t2 = cross(n, t1);
    uint rays = uint(j.options.z);
    float turn = hash(p * 31.7) * 6.2831853;
    float open = 0.0;
    float3 bent = float3(0.0);
    for (uint r = 0u; r < rays; r++)
    {
        float u = (float(r) + 0.5) / float(rays);
        float a = float(r) * 2.39996323 + turn;
        float s = sqrt(u);
        float3 dir = normalize(t1 * (cos(a) * s) + t2 * (sin(a) * s) + n * sqrt(max(1.0 - u, 0.0)));
        float t = 0.14;
        bool hit = false;
        for (int k = 0; k < 40 && t < j.options.y; k++)
        {
            float d = coarseDistance(p + dir * t);
            if (d < 0.025)
            {
                hit = true;
                break;
            }
            t += max(d * 0.9, 0.05);
        }
        if (!hit)
        {
            open += 1.0;
            bent += dir;
        }
    }
    float sky = open / float(rays);
    float3 bentN = open > 0.0 ? normalize(bent) : n;

    float kind = 0.0;
    float shade = hash(floor(p * 0.6) + 0.5);
    if (part > 0u)
    {
        RockInstance rock = field.rocks[part - 1u];
        kind = 1.0 + rock.kind.x;
        shade = float(pcg(asuint(rock.radii.w)) & 0xffffu) / 65535.0;
    }
    vertices.attributes[id.x] = uint4(packSnorm2(encodeOctahedral(n)), packSnorm2(encodeOctahedral(bentN)),
        packUnorm4(float4(sky, curve * 0.5 + 0.5, kind / 8.0, shade)), 0u);
}
