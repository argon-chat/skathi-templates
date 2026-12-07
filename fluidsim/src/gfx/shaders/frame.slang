// The constants every pass of a frame reads: camera, viewport, exposure, sun, sky and fog, and the
// ambient probe (the sky's irradiance as order-2 spherical harmonics). Bound as `ParameterBlock<Frame>`,
// declared the same way in every shader, so one bind group serves every pipeline.
//
// Spaces: world (y up, metres), view (camera at the origin looking down -z), clip (WebGPU, depth 0..1),
// uv (0..1 from the top-left), px (pixel centres). Light values in targets are linear and pre-exposed:
// scene luminance in cd/m² times `exposure.x`.

module frame;

public struct Frame
{
    public float4x4 viewProj;
    public float4x4 invViewProj;
    public float4x4 view;
    public float4x4 proj;
    public float4x4 invProj;
    /// Last frame's view-projection without its jitter: where a world point was on screen a frame ago.
    public float4x4 prevViewProj;
    /// This frame's view-projection without its jitter.
    public float4x4 steadyViewProj;
    /// World to each of the sun's shadow cascades: orthographic views down the sun's direction.
    public float4x4 cascades[4];
    /// Far edge of each cascade (view distance, m).
    public float4 cascadeSplits;
    /// World size (m) of a texel of each cascade.
    public float4 cascadeTexels;
    /// xy: this frame's sub-pixel jitter in clip units; z: 1 when last frame's image can be reused; w: last frame's time (s).
    public float4 jitter;
    /// xyz: camera position in world space; w: time in seconds.
    public float4 eye;
    /// width, height, 1 / width, 1 / height.
    public float4 viewport;
    /// x: pre-exposure (1 / (1.2 · 2^EV100)), y: EV100, z: frame index, w: near plane.
    public float4 exposure;
    /// xyz: unit direction towards the sun; w: far plane.
    public float4 sunDir;
    /// rgb: sun illuminance above the atmosphere in lux, coloured by its temperature; w: disk radius in radians.
    public float4 sunLight;
    /// x: turbidity, y: sky intensity, z: below-horizon fade, w: cloud cover (0 to 1).
    public float4 sky;
    /// rgb: ground albedo for the lower hemisphere of the sky.
    public float4 ground;
    /// x: density (1/m), y: height falloff (1/m), z: base height (m), w: anisotropy (g).
    public float4 fog;
    /// rgb: fog albedo; w: whether fog is on.
    public float4 fogAlbedo;
};

/// Declared as `ParameterBlock<FrameBlock> frame;`: `frame.view.eye`, `ambientIrradiance(frame.ambient, n)`,
/// `skyRadiance(frame, dir)`.
public struct FrameBlock
{
    public ConstantBuffer<Frame> view;
    /// Nine RGB spherical-harmonic coefficients of the sky's radiance, xyz used.
    public StructuredBuffer<float4> ambient;
    /// The transmittance LUT over the split-sum BRDF (`atmosphere.slang`, `SKY_TABLES_SIZE`).
    public Texture2D<float4> skyTables;
    public Texture2D<float4> skyView;
    /// The sky's radiance prefiltered for GGX: mip k for roughness k / 5.
    public TextureCube<float4> environment;
    public SamplerState skySampler;
};

/// `m` applied to `v`. The struct writer stores matrices column by column, as WGSL reads them, so a
/// `float4x4` here is the same matrix the JS side built.
public float4 transform(float4x4 m, float4 v)
{
    return mul(m, v);
}

public float3 worldFromDepth(Frame f, float2 uv, float depth)
{
    float4 clip = float4(uv.x * 2.0 - 1.0, 1.0 - uv.y * 2.0, depth, 1.0);
    float4 w = transform(f.invViewProj, clip);
    return w.xyz / w.w;
}

/// The view-space distance along -z of a hardware depth value.
public float viewDepth(Frame f, float depth)
{
    float4 v = transform(f.invProj, float4(0.0, 0.0, depth, 1.0));
    return -v.z / v.w;
}

/// The hardware depth of a point at view distance `z` (positive).
public float depthOfView(Frame f, float z)
{
    float near = f.exposure.w;
    float far = f.sunDir.w;
    return far * (z - near) / (z * (far - near));
}

public float4 clipOf(Frame f, float3 world)
{
    return transform(f.viewProj, float4(world, 1.0));
}

public float3 viewPos(Frame f, float3 world)
{
    return transform(f.view, float4(world, 1.0)).xyz;
}

/// The unit world-space direction of the camera ray through `uv`.
public float3 rayDirection(Frame f, float2 uv)
{
    return normalize(worldFromDepth(f, uv, 1.0) - f.eye.xyz);
}

/// Irradiance (lux) arriving at a surface with normal `n` from the ambient probe.
public float3 ambientIrradiance(StructuredBuffer<float4> sh, float3 n)
{
    const float c1 = 0.429043;
    const float c2 = 0.511664;
    const float c3 = 0.743125;
    const float c4 = 0.886227;
    const float c5 = 0.247708;
    float3 e = c4 * sh[0].xyz + 2.0 * c2 * (sh[3].xyz * n.x + sh[1].xyz * n.y + sh[2].xyz * n.z)
        + c3 * sh[6].xyz * n.z * n.z - c5 * sh[6].xyz
        + 2.0 * c1 * (sh[4].xyz * n.x * n.y + sh[7].xyz * n.x * n.z + sh[5].xyz * n.y * n.z)
        + c1 * sh[8].xyz * (n.x * n.x - n.y * n.y);
    return max(e, float3(0.0));
}

/// Exponential height fog: the transmittance and the in-scattered light (pre-exposed) along a ray
/// from `from` to `to`, lit by the sun (`sunRadiance` already through the atmosphere) and the sky.
public float4 heightFog(Frame f, float3 from, float3 to, float3 sunLux, float3 skyLux)
{
    if (f.fogAlbedo.w < 0.5)
        return float4(0.0, 0.0, 0.0, 1.0);
    float3 d = to - from;
    float dist = length(d);
    float k = max(f.fog.y, 1e-4);
    float h0 = from.y - f.fog.z;
    float dh = d.y;
    float integral = abs(dh) > 1e-3 ? (exp(-k * h0) - exp(-k * (h0 + dh))) / (k * dh) : exp(-k * h0);
    float tau = f.fog.x * dist * integral;
    float t = exp(-tau);
    float g = f.fog.w;
    float mu = dot(normalize(d), f.sunDir.xyz);
    float hg = (1.0 - g * g) / (4.0 * 3.14159265 * pow(max(1.0 + g * g - 2.0 * g * mu, 1e-4), 1.5));
    float3 inscatter = f.fogAlbedo.rgb * (sunLux * hg + skyLux / (4.0 * 3.14159265)) * (1.0 - t);
    return float4(inscatter * f.exposure.x, t);
}
