// MLS-MPM (moving least squares material point method) on a uniform grid of nodes, one cell apart.
// Each substep: clear the grid, scatter particle mass and momentum to it (P2G), scatter the stress
// forces, update grid velocities (gravity, tools, collisions), then gather velocities back (G2P) and
// move the particles. One constitutive model covers the three fluids: an equation of state for pressure,
// viscosity from the strain rate, an elastic term on the deformation gradient for slime, and
// temperature-dependent viscosity and stiffness for lava.
//
// Units: positions in grid cells, time in solver units (`step.x` per substep). Particle mass is 1.

import sk.gpu;
import sk.noise;
import "../../scene/shaders/terrain.slang";
import "../../gfx/shaders/ssfr/splats.slang";

struct Particle
{
    /// xyz: position (cells); w: temperature (0 cold, 1 molten).
    float4 position;
    /// xyz: velocity (cells per unit); w: foam (0..1).
    float4 velocity;
    /// Rows of the affine velocity field C (APIC).
    float4 c0;
    float4 c1;
    float4 c2;
    /// Rows of the elastic deformation gradient F.
    float4 f0;
    float4 f1;
    float4 f2;
    /// x: alive (1) or a free slot (0); y: age; z: random seed; w: density over rest density.
    float4 state;
};

// sk reads struct layouts through a plain first field: a struct cannot start with an Atomic.
struct GridNode
{
    int stamp;
    Atomic<int> mass;
    Atomic<int> vx;
    Atomic<int> vy;
    Atomic<int> vz;
};

/// What the renderer knows of a grid column: its top (cells × 256) and its hottest particle
/// (temperature × 1000), and how high it reached lately. `stamp` pads it to 16 bytes and keeps sk's layout
/// probe happy.
struct Column
{
    int stamp;
    Atomic<int> top;
    Atomic<int> heat;
    /// The highest the fluid reached lately (cells × 256), sinking slowly as the surface dries.
    int wet;
};

/// `shed` counts the whitewater particles ever shed: the next goes to that slot modulo the capacity, over
/// the oldest.
struct Counters
{
    int stamp;
    Atomic<int> free;
    Atomic<int> highWater;
    Atomic<int> alive;
    int spare0;
    Atomic<int> shed;
    int spare1;
    int spare2;
};

struct SimParams
{
    /// Grid nodes x, y, z; particle capacity.
    uint4 grid;
    /// x: dt, y: gravity (cells per unit²), z: fixed-point scale, w: time (units).
    float4 step;
    /// x: rest density, y: stiffness, z: viscosity, w: cohesion (how far below zero pressure may pull).
    float4 fluid;
    /// x: shear modulus, y: plastic relaxation per step, z: viscosity of cold lava, w: crust stiffness.
    float4 elastic;
    /// x: surface cooling, y: cooling against rock, z: heating near the emitter, w: cells inside the +x
    /// wall past which the fluid flows out of the domain (0: none).
    float4 thermal;
    /// x: speed that whips up foam, y: strain that does, z: foam kept per step, w: impact foam.
    float4 foam;
    /// xyz: world position of node (0, 0, 0); w: cell size (m).
    float4 domain;
    /// x: wall margin (cells), y: friction against solids, z: paddle x (cells), w: paddle velocity.
    float4 walls;
    /// x: tool radius (cells), y: tool strength, z: mode (0 none, 1 stir, 2 pull, 3 pour, 4 drain), w: pour speed.
    float4 tool;
    /// xyz: emitter position (cells); w: radius (cells).
    float4 emitter;
    /// xyz: emitted velocity (cells per unit); w: emitted temperature.
    float4 emitterVel;
    /// x: particles to emit this step, y: random seed, z: material (0 water, 1 slime, 2 lava), w: emit from the tool.
    uint4 counts;
    /// x: whitewater shed per unit of foam per solver unit, y: the frame's step (solver units), z: whitewater
    /// lifetime (solver units), w: whitewater capacity.
    float4 whitewater;
    /// x: adhesion, the speed away from rock it holds back each step (cells per unit, 0 none); y: the
    /// largest stress a particle may carry (0 no limit).
    float4 contact;
};

struct Sim
{
    RWStructuredBuffer<Particle> particles;
    RWStructuredBuffer<GridNode> cells;
    RWStructuredBuffer<Counters> counters;
    RWStructuredBuffer<uint> freeList;
    RWStructuredBuffer<Splat> splats;
    RWStructuredBuffer<Column> columns;
    RWStructuredBuffer<WhitewaterParticle> whitewater;
    /// [0]: the camera's medium, [1]: pointer hit (world xyz, w 1 when it hit), [2]: pointer motion (world xyz).
    StructuredBuffer<float4> pick;
    Texture3D<float> sdf;
    SamplerState linear;
    ConstantBuffer<SceneShape> shape;
    /// One block of parameters per substep in one buffer, chosen by the dynamic offset.
    [SkDynamic] ConstantBuffer<SimParams> params;
};

ParameterBlock<Sim> sim;

int encode(float x)
{
    return int(x * sim.params.step.z);
}

float decode(int x)
{
    return float(x) / sim.params.step.z;
}

uint nodeIndex(int3 n)
{
    uint3 g = sim.params.grid.xyz;
    return (uint(n.z) * g.y + uint(n.y)) * g.x + uint(n.x);
}

bool inNodes(int3 n)
{
    return all(n >= int3(0)) && all(n < int3(sim.params.grid.xyz));
}

float3x3 rows(float4 a, float4 b, float4 c)
{
    return float3x3(a.xyz, b.xyz, c.xyz);
}

/// Quadratic B-spline weights of the three nodes around `p` along each axis, and the first node.
struct Stencil
{
    int3 base;
    float3 fx;
    float3 w[3];
};

Stencil stencil(float3 p)
{
    Stencil s;
    s.base = int3(floor(p - 0.5));
    s.fx = p - float3(s.base);
    s.w[0] = 0.5 * (1.5 - s.fx) * (1.5 - s.fx);
    s.w[1] = 0.75 - (s.fx - 1.0) * (s.fx - 1.0);
    s.w[2] = 0.5 * (s.fx - 0.5) * (s.fx - 0.5);
    return s;
}

float3 worldOf(float3 cells)
{
    return sim.params.domain.xyz + cells * sim.params.domain.w;
}

/// The solid's distance (cells) at a point given in cells: the baked terrain, then the obstacles.
float solidDistance(float3 cells)
{
    SceneShape s = sim.shape;
    float3 w = worldOf(cells);
    float d = sim.sdf.SampleLevel(sim.linear, saturate(volumeUvw(s, w)), 0.0);
    if (!insideVolume(s, w, 0.0))
        d = terrainDistance(s, w, 0.0);
    d = min(d, obstacleDistance(s, w));
    return d / sim.params.domain.w;
}

float3 solidNormal(float3 cells)
{
    const float e = 0.5;
    float3 g = float3(solidDistance(cells + float3(e, 0, 0)) - solidDistance(cells - float3(e, 0, 0)),
        solidDistance(cells + float3(0, e, 0)) - solidDistance(cells - float3(0, e, 0)),
        solidDistance(cells + float3(0, 0, e)) - solidDistance(cells - float3(0, 0, e)));
    return normalize(g + float3(0.0, 1e-5, 0.0));
}

float3 toCells(float3 world)
{
    return (world - sim.params.domain.xyz) / sim.params.domain.w;
}

// ---------------------------------------------------------------------------------------------

[SkShader("compute")]
[SkWorkgroup(64)]
void clearGrid(uint3 id : SV_DispatchThreadID)
{
    uint3 g = sim.params.grid.xyz;
    if (id.x >= g.x * g.y * g.z)
        return;
    sim.cells[id.x].mass.store(0);
    sim.cells[id.x].vx.store(0);
    sim.cells[id.x].vy.store(0);
    sim.cells[id.x].vz.store(0);
}

[SkShader("compute")]
[SkWorkgroup(64)]
void p2gMass(uint3 id : SV_DispatchThreadID)
{
    if (id.x >= sim.params.grid.w)
        return;
    Particle pt = sim.particles[id.x];
    if (pt.state.x < 0.5)
        return;
    float3 p = pt.position.xyz;
    float3 v = pt.velocity.xyz;
    float3x3 C = rows(pt.c0, pt.c1, pt.c2);
    Stencil s = stencil(p);
    for (int gz = 0; gz < 3; gz++)
        for (int gy = 0; gy < 3; gy++)
            for (int gx = 0; gx < 3; gx++)
            {
                int3 n = s.base + int3(gx, gy, gz);
                if (!inNodes(n))
                    continue;
                float w = s.w[gx].x * s.w[gy].y * s.w[gz].z;
                float3 dpos = float3(gx, gy, gz) - s.fx;
                float3 mv = w * (v + mul(C, dpos));
                uint i = nodeIndex(n);
                sim.cells[i].mass.add(encode(w));
                sim.cells[i].vx.add(encode(mv.x));
                sim.cells[i].vy.add(encode(mv.y));
                sim.cells[i].vz.add(encode(mv.z));
            }
}

[SkShader("compute")]
[SkWorkgroup(64)]
void p2gForce(uint3 id : SV_DispatchThreadID)
{
    if (id.x >= sim.params.grid.w)
        return;
    Particle pt = sim.particles[id.x];
    if (pt.state.x < 0.5)
        return;
    SimParams k = sim.params;
    float3 p = pt.position.xyz;
    Stencil s = stencil(p);
    float density = 0.0;
    for (int gz = 0; gz < 3; gz++)
        for (int gy = 0; gy < 3; gy++)
            for (int gx = 0; gx < 3; gx++)
            {
                int3 n = s.base + int3(gx, gy, gz);
                if (!inNodes(n))
                    continue;
                float w = s.w[gx].x * s.w[gy].y * s.w[gz].z;
                density += w * decode(sim.cells[nodeIndex(n)].mass.load());
            }
    density = max(density, 1e-3);
    float ratio = density / k.fluid.x;
    sim.particles[id.x].state.w = ratio;
    float volume = 1.0 / density;

    float temperature = pt.position.w;
    float heat = saturate(temperature);
    float cold = 1.0 - heat;
    bool lava = k.counts.z == 2u;
    float stiffness = k.fluid.y;
    float viscosity = k.fluid.z;
    float shear = k.elastic.x;
    if (lava)
    {
        viscosity = lerp(k.fluid.z, k.elastic.z, cold * cold);
        shear = k.elastic.w * cold * cold * cold;
    }

    float pressure = stiffness * (pow(ratio, 4.0) - 1.0);
    pressure = max(pressure, -k.fluid.w * stiffness);
    float3x3 C = rows(pt.c0, pt.c1, pt.c2);
    float3x3 strain = C + transpose(C);
    // The explicit step damps a velocity difference by viscosity × 4 × volume × dt each step: past about a
    // third it overshoots and the fluid blows up. Thick slime keeps its viscosity under that bound where
    // it is sparse, and its total stress is clamped, so it stays thick without going unstable.
    viscosity = min(viscosity, 0.3 / (volume * 4.0 * k.step.x));
    float3x3 stress = float3x3(-pressure, 0, 0, 0, -pressure, 0, 0, 0, -pressure) + viscosity * strain;
    if (shear > 0.0)
    {
        float3x3 F = rows(pt.f0, pt.f1, pt.f2);
        float J = max(determinant(F), 0.1);
        float3x3 b = mul(F, transpose(F));
        float3x3 I = float3x3(1, 0, 0, 0, 1, 0, 0, 0, 1);
        float3x3 e = b - I;
        float size = sqrt(dot(e[0], e[0]) + dot(e[1], e[1]) + dot(e[2], e[2]));
        stress += (shear / J) * e * min(1.0, 0.8 / max(size, 1e-6));
    }
    float magnitude = sqrt(dot(stress[0], stress[0]) + dot(stress[1], stress[1]) + dot(stress[2], stress[2]));
    if (k.contact.y > 0.0 && magnitude > k.contact.y)
        stress *= k.contact.y / magnitude;
    float3x3 term = stress * (-volume * 4.0 * k.step.x);
    for (int gz = 0; gz < 3; gz++)
        for (int gy = 0; gy < 3; gy++)
            for (int gx = 0; gx < 3; gx++)
            {
                int3 n = s.base + int3(gx, gy, gz);
                if (!inNodes(n))
                    continue;
                float w = s.w[gx].x * s.w[gy].y * s.w[gz].z;
                float3 dpos = float3(gx, gy, gz) - s.fx;
                float3 f = w * mul(term, dpos);
                uint i = nodeIndex(n);
                sim.cells[i].vx.add(encode(f.x));
                sim.cells[i].vy.add(encode(f.y));
                sim.cells[i].vz.add(encode(f.z));
            }
}

float falloff(float d, float r)
{
    float x = saturate(1.0 - d / max(r, 1e-3));
    return x * x * (3.0 - 2.0 * x);
}

[SkShader("compute")]
[SkWorkgroup(64)]
void updateGrid(uint3 id : SV_DispatchThreadID)
{
    uint3 g = sim.params.grid.xyz;
    if (id.x >= g.x * g.y * g.z)
        return;
    SimParams k = sim.params;
    float mass = decode(sim.cells[id.x].mass.load());
    if (mass <= 1e-6)
        return;
    float3 v = float3(decode(sim.cells[id.x].vx.load()), decode(sim.cells[id.x].vy.load()),
                   decode(sim.cells[id.x].vz.load()))
        / mass;
    int3 n = int3(id.x % g.x, (id.x / g.x) % g.y, id.x / (g.x * g.y));
    float3 node = float3(n);
    v.y += k.step.y * k.step.x;

    float4 hit = sim.pick[1];
    uint mode = uint(k.tool.z);
    if (hit.w > 0.5 && (mode == 1u || mode == 2u))
    {
        float3 at = toCells(hit.xyz);
        float d = length(node - at);
        float f = falloff(d, k.tool.x) * k.tool.y;
        if (mode == 1u)
        {
            float3 drag = sim.pick[2].xyz / sim.params.domain.w / max(k.step.x * 2.0, 1e-3);
            v = lerp(v, drag, saturate(f));
        }
        else
            v += normalize(at - node + 1e-4) * f * 0.6;
    }

    if (node.x < k.walls.z && v.x < k.walls.w)
        v.x = k.walls.w;

    float phi = solidDistance(node);
    if (phi < 1.5)
    {
        float3 nrm = solidNormal(node);
        float vn = dot(v, nrm);
        if (vn < 0.0 && phi < 1.0)
        {
            float3 vt = v - vn * nrm;
            float lt = length(vt);
            float keep = lt > 1e-6 ? max(0.0, 1.0 - k.walls.y * -vn / lt) : 0.0;
            v = vt * keep;
        }
        else if (k.contact.x > 0.0)
        {
            // Adhesion: up to a limit, fluid next to rock does not pull away from it, so slime clings,
            // coats and hangs under overhangs until its own weight tears a drip loose; sliding along
            // the rock it drags.
            float hold = k.contact.x * saturate(1.5 - phi);
            v -= nrm * clamp(vn, 0.0, hold);
            float3 vt = v - dot(v, nrm) * nrm;
            v -= vt * 0.12 * saturate(1.5 - phi);
        }
    }

    float m = k.walls.x;
    float3 hi = float3(g) - 1.0 - m;
    if (node.x < m && v.x < 0.0)
        v.x = 0.0;
    if (node.x > hi.x && v.x > 0.0)
        v.x = 0.0;
    if (node.y < m && v.y < 0.0)
        v.y = 0.0;
    if (node.y > hi.y && v.y > 0.0)
        v.y = 0.0;
    if (node.z < m && v.z < 0.0)
        v.z = 0.0;
    if (node.z > hi.z && v.z > 0.0)
        v.z = 0.0;

    sim.cells[id.x].vx.store(encode(v.x));
    sim.cells[id.x].vy.store(encode(v.y));
    sim.cells[id.x].vz.store(encode(v.z));
}

[SkShader("compute")]
[SkWorkgroup(64)]
void g2p(uint3 id : SV_DispatchThreadID)
{
    if (id.x >= sim.params.grid.w)
        return;
    Particle pt = sim.particles[id.x];
    if (pt.state.x < 0.5)
        return;
    SimParams k = sim.params;
    float dt = k.step.x;
    float3 p = pt.position.xyz;
    Stencil s = stencil(p);
    float3 v = float3(0.0);
    float3x3 B = float3x3(0, 0, 0, 0, 0, 0, 0, 0, 0);
    for (int gz = 0; gz < 3; gz++)
        for (int gy = 0; gy < 3; gy++)
            for (int gx = 0; gx < 3; gx++)
            {
                int3 n = s.base + int3(gx, gy, gz);
                if (!inNodes(n))
                    continue;
                float w = s.w[gx].x * s.w[gy].y * s.w[gz].z;
                float3 dpos = float3(gx, gy, gz) - s.fx;
                uint i = nodeIndex(n);
                float3 vn = float3(decode(sim.cells[i].vx.load()), decode(sim.cells[i].vy.load()),
                    decode(sim.cells[i].vz.load()));
                v += w * vn;
                B += float3x3(vn * dpos.x, vn * dpos.y, vn * dpos.z) * w;
            }
    // The sum above is the transpose of B = Σ w v dposᵀ; with quadratic weights C = 4 B.
    float3x3 C = transpose(B) * 4.0;

    uint material = k.counts.z;
    float ratio = pt.state.w;
    float temperature = pt.position.w;
    if (material != 0u)
    {
        float3x3 F = rows(pt.f0, pt.f1, pt.f2);
        float3x3 I = float3x3(1, 0, 0, 0, 1, 0, 0, 0, 1);
        F = mul(I + C * dt, F);
        float J = clamp(determinant(F), 0.2, 5.0);
        float relax = k.elastic.y;
        if (material == 2u)
            relax = lerp(1.0, k.elastic.y, pow(1.0 - saturate(temperature), 2.0));
        // Plastic flow: the shape relaxes towards its volume-preserving rest a little each step, and at
        // once back to the yield strain when stretched beyond it, so a stream that hits the blob flows
        // into it instead of storing a stress the explicit step cannot carry.
        float3x3 rest = I * pow(J, 1.0 / 3.0);
        float3x3 dev = F - rest;
        float stretch = sqrt(dot(dev[0], dev[0]) + dot(dev[1], dev[1]) + dot(dev[2], dev[2]));
        const float yieldStrain = 0.3;
        if (stretch > yieldStrain)
            relax = max(relax, 1.0 - yieldStrain / stretch);
        F = lerp(F, rest, saturate(relax));
        pt.f0 = float4(F[0], 0.0);
        pt.f1 = float4(F[1], 0.0);
        pt.f2 = float4(F[2], 0.0);
    }

    float phi = solidDistance(p);
    float surface = saturate(1.2 - ratio);
    if (material == 2u)
    {
        float cool = k.thermal.x * surface + k.thermal.y * saturate(1.5 - phi);
        float3 toVent = p - k.emitter.xyz;
        float vent = falloff(length(toVent), k.emitter.w * 2.5);
        temperature = clamp(temperature - cool * dt + vent * k.thermal.z * dt, 0.0, 1.2);
    }

    float speed = length(v);
    float strain = sqrt(dot(C[0], C[0]) + dot(C[1], C[1]) + dot(C[2], C[2]));
    float whip = smoothstep(k.foam.x, k.foam.x * 2.5, speed) * smoothstep(0.15, 0.7, surface)
        + smoothstep(k.foam.y, k.foam.y * 3.0, strain) * 0.6;
    float impact = phi < 1.6 ? saturate(-dot(v, solidNormal(p)) / max(k.foam.x, 1e-3)) * k.foam.w : 0.0;
    float foam = max(pt.velocity.w * k.foam.z, saturate(whip + impact));

    // No particle crosses more than a cell a step (the CFL limit of the explicit update).
    float fastest = 0.9 / dt;
    if (speed > fastest)
        v *= fastest / speed;
    p += v * dt;

    float d = solidDistance(p);
    if (d < 0.5)
    {
        float3 nrm = solidNormal(p);
        p += nrm * (0.5 - d);
        float vn = dot(v, nrm);
        if (vn < 0.0)
            v -= vn * nrm;
    }

    uint3 g = k.grid.xyz;
    float lo = k.walls.x;
    float3 hi = float3(g) - 1.0 - lo;
    float3 wallVel = v;
    const float wallStiffness = 0.3;
    float3 ahead = p + v * dt * 3.0;
    if (ahead.x < lo)
        wallVel.x += wallStiffness * (lo - ahead.x);
    if (ahead.x > hi.x)
        wallVel.x += wallStiffness * (hi.x - ahead.x);
    if (ahead.y > hi.y)
        wallVel.y += wallStiffness * (hi.y - ahead.y);
    if (ahead.z < lo)
        wallVel.z += wallStiffness * (lo - ahead.z);
    if (ahead.z > hi.z)
        wallVel.z += wallStiffness * (hi.z - ahead.z);
    v = wallVel;
    p = clamp(p, float3(lo * 0.5), float3(g) - 1.0 - lo * 0.5);
    if (p.x < k.walls.z)
    {
        p.x = k.walls.z;
        v.x = max(v.x, k.walls.w);
    }

    pt.position = float4(p, temperature);
    pt.velocity = float4(v, foam);
    pt.c0 = float4(C[0], 0.0);
    pt.c1 = float4(C[1], 0.0);
    pt.c2 = float4(C[2], 0.0);
    pt.state.y += dt;

    float4 hit = sim.pick[1];
    bool drained = uint(k.tool.z) == 4u && hit.w > 0.5 && length(p - toCells(hit.xyz)) < k.tool.x * 0.6;
    bool outflow = k.thermal.w > 0.0 && p.x > hi.x - k.thermal.w;
    if (drained || outflow)
    {
        pt.state.x = 0.0;
        int slot = sim.counters[0].free.add(1);
        sim.freeList[slot] = id.x;
        sim.counters[0].alive.add(-1);
    }
    sim.particles[id.x] = pt;
}

[SkShader("compute")]
[SkWorkgroup(64)]
void emit(uint3 id : SV_DispatchThreadID)
{
    SimParams k = sim.params;
    if (id.x >= k.counts.x)
        return;
    int k0 = sim.counters[0].free.add(-1);
    uint slot;
    if (k0 > 0)
        slot = sim.freeList[k0 - 1];
    else
    {
        sim.counters[0].free.add(1);
        int hw = sim.counters[0].highWater.add(1);
        if (hw >= int(k.grid.w))
            return;
        slot = uint(hw);
    }
    float3 r = hash3(float3(float(id.x), float(k.counts.y), 3.7));
    float a = r.x * 6.2831853;
    float rad = sqrt(r.y);
    float3 centre = k.emitter.xyz;
    float radius = k.emitter.w;
    float3 vel = k.emitterVel.xyz;
    if (k.counts.w == 1u)
    {
        float4 hit = sim.pick[1];
        centre = toCells(hit.xyz) + float3(0.0, k.tool.x * 0.9, 0.0);
        radius = k.tool.x * 0.35;
        vel = float3(0.0, -k.tool.w, 0.0);
    }
    float3 p = centre + float3(cos(a) * rad, (r.z - 0.5) * 0.8, sin(a) * rad) * radius;
    float3 g = float3(k.grid.xyz);
    p = clamp(p, float3(k.walls.x), g - 1.0 - k.walls.x);
    Particle pt;
    pt.position = float4(p, k.emitterVel.w);
    pt.velocity = float4(vel, 0.0);
    pt.c0 = float4(0.0);
    pt.c1 = float4(0.0);
    pt.c2 = float4(0.0);
    pt.f0 = float4(1, 0, 0, 0);
    pt.f1 = float4(0, 1, 0, 0);
    pt.f2 = float4(0, 0, 1, 0);
    pt.state = float4(1.0, 0.0, r.x, 1.0);
    sim.particles[slot] = pt;
    sim.counters[0].alive.add(1);
}

[SkShader("compute")]
[SkWorkgroup(64)]
void clearColumns(uint3 id : SV_DispatchThreadID)
{
    uint3 g = sim.params.grid.xyz;
    if (id.x >= g.x * g.z)
        return;
    int reached = sim.columns[id.x].top.load();
    // Water dries in seconds; slime's film stays much longer.
    int dry = sim.params.counts.z == 1u ? 0 : 2;
    if (sim.params.counts.z == 1u && (sim.params.counts.y & 7u) == 0u)
        dry = 1;
    sim.columns[id.x].wet = max(reached, sim.columns[id.x].wet - dry);
    sim.columns[id.x].top.store(-1);
    sim.columns[id.x].heat.store(0);
}

[SkShader("compute")]
[SkWorkgroup(64)]
void splat(uint3 id : SV_DispatchThreadID)
{
    SimParams k = sim.params;
    if (id.x >= k.grid.w)
        return;
    Particle pt = sim.particles[id.x];
    Splat o;
    if (pt.state.x < 0.5)
    {
        o.position = float4(0.0);
        o.data = float4(0.0);
        o.velocity = float4(0.0);
        sim.splats[id.x] = o;
        return;
    }
    float h = k.domain.w;
    o.position = float4(worldOf(pt.position.xyz), h * 0.5);
    float speed = length(pt.velocity.xyz) * h / max(k.step.x, 1e-4);
    o.data = float4(pt.velocity.w, pt.position.w, speed, pt.state.w);
    o.velocity = float4(pt.velocity.xyz * h / max(k.step.x, 1e-4), 0.0);
    sim.splats[id.x] = o;
    if (pt.state.w > 0.45)
    {
        uint3 g = k.grid.xyz;
        int2 c = clamp(int2(pt.position.xz), int2(0), int2(g.xz) - 1);
        uint column = uint(c.y) * g.x + uint(c.x);
        sim.columns[column].top.max(int(pt.position.y * 256.0));
        sim.columns[column].heat.max(int(saturate(pt.position.w) * 1000.0));
    }
}

/// Fills the particle buffer from seeds: xyz position in cells, w temperature; the rest are free slots.
[SkShader("compute")]
[SkWorkgroup(64)]
void seed(uint3 id : SV_DispatchThreadID)
{
    SimParams k = sim.params;
    if (id.x >= k.grid.w)
        return;
    Particle pt;
    pt.position = float4(0.0);
    pt.velocity = float4(0.0);
    pt.c0 = float4(0.0);
    pt.c1 = float4(0.0);
    pt.c2 = float4(0.0);
    pt.f0 = float4(1, 0, 0, 0);
    pt.f1 = float4(0, 1, 0, 0);
    pt.f2 = float4(0, 0, 1, 0);
    pt.state = float4(0.0);
    if (id.x < k.counts.x)
    {
        // At a reset the splats hold the seeds until this frame's `splat` writes them.
        float4 s = sim.splats[id.x].position;
        pt.position = s;
        pt.state = float4(1.0, 0.0, hash(float(id.x) * 1.37), 1.0);
    }
    sim.particles[id.x] = pt;
}

// Whitewater (after Ihmsen et al. 2012, simplified): once a frame, after the substeps, water particles
// shed diffuse particles in proportion to their foam (fast, sheared, thrown against rock or breaking at
// the surface), and every diffuse particle moves by what the grid around it holds: in the air it flies
// as spray under gravity, at the surface it rides the flow as foam, under water it follows the flow and
// rises as a bubble.

[SkShader("compute")]
[SkWorkgroup(64)]
void shedWhitewater(uint3 id : SV_DispatchThreadID)
{
    SimParams k = sim.params;
    if (id.x >= k.grid.w)
        return;
    Particle pt = sim.particles[id.x];
    if (pt.state.x < 0.5 || pt.velocity.w < 0.05)
        return;
    float chance = hash(float2(float(id.x), float(k.counts.y & 0xffffu)));
    int count = min(int(floor(pt.velocity.w * k.whitewater.x * k.whitewater.y + chance)), 3);
    uint capacity = uint(k.whitewater.w);
    for (int i = 0; i < count; i++)
    {
        uint slot = uint(sim.counters[0].shed.add(1)) % capacity;
        float3 jitter = hash3(float3(float(id.x), float(i), float(k.counts.y & 0xffffu))) - 0.5;
        WhitewaterParticle w;
        w.position = float4(pt.position.xyz + jitter * 0.9, k.whitewater.z * (0.5 + chance));
        w.velocity = float4(pt.velocity.xyz * (1.0 + jitter.y * 0.2) + jitter * length(pt.velocity.xyz) * 0.35, 0.0);
        sim.whitewater[slot] = w;
    }
}

[SkShader("compute")]
[SkWorkgroup(64)]
void moveWhitewater(uint3 id : SV_DispatchThreadID)
{
    SimParams k = sim.params;
    if (id.x >= uint(k.whitewater.w))
        return;
    WhitewaterParticle w = sim.whitewater[id.x];
    if (w.position.w <= 0.0)
        return;
    float dt = k.whitewater.y;
    float3 p = w.position.xyz;
    int3 base = int3(floor(p));
    float3 f = p - float3(base);
    float mass = 0.0;
    float3 flow = float3(0.0);
    float weight = 0.0;
    for (int c = 0; c < 8; c++)
    {
        int3 o = int3(c & 1, (c >> 1) & 1, (c >> 2) & 1);
        int3 n = base + o;
        if (!inNodes(n))
            continue;
        float3 t = lerp(1.0 - f, f, float3(o));
        float wn = t.x * t.y * t.z;
        uint i = nodeIndex(n);
        float m = decode(sim.cells[i].mass.load());
        mass += m * wn;
        if (m > 1e-6)
        {
            flow += float3(decode(sim.cells[i].vx.load()), decode(sim.cells[i].vy.load()), decode(sim.cells[i].vz.load())) * wn;
            weight += wn;
        }
    }
    flow /= max(weight, 1e-4);
    float fill = mass / max(k.fluid.x, 1e-3);
    float3 v = w.velocity.xyz;
    float kind;
    float decay;
    if (fill < 0.2)
    {
        v.y += k.step.y * dt;
        v *= 1.0 - 0.015 * dt;
        kind = 0.0;
        decay = 1.0;
    }
    else if (fill < 0.7)
    {
        v = float3(flow.x, min(flow.y, 0.0) * 0.5, flow.z);
        kind = 1.0;
        decay = 0.45;
    }
    else
    {
        v = flow + float3(0.0, -k.step.y * 0.04, 0.0);
        kind = 2.0;
        decay = 2.5;
    }
    p += v * dt;
    float life = w.position.w - dt * decay;
    float3 hi = float3(k.grid.xyz) - 1.5;
    if (any(p < float3(1.0)) || any(p > hi) || solidDistance(p) < 0.0)
        life = 0.0;
    w.position = float4(p, max(life, 0.0));
    w.velocity = float4(v, kind);
    sim.whitewater[id.x] = w;
}
