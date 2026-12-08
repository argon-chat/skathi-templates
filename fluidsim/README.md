# fluidsim

A 3D fluid sandbox: water breaking into a rocky cove, a pour of glossy slime, and lava flowing down a
channel, all simulated and rendered on the GPU. Pour, stir, pull, drain and drop obstacles into the fluid,
change its material while it runs, trace the sun, the sky's occlusion and the water's reflections with ray
queries where the GPU has them, and step through the frame in the frame debugger.

```bash
bun install
bun run dev
bun test
```

## Layout

| Folder            | What it holds                                                                                               |
| ----------------- | ----------------------------------------------------------------------------------------------------------- |
| `src/gfx/`        | The app-agnostic renderer: graph, pool, sky, IBL, shadows, ray tracing, meshing, SSFR, GTAO, TAA, exposure. |
| `src/fluid/`      | The MLS-MPM simulation and the fluid's own passes (surface, spray, whitewater, pick).                       |
| `src/scene/`      | Scene specs, the procedural terrain and props, the scenery passes, the bake worker and its cache.           |
| `src/components/` | The editor UI: settings panel, Volume panel, frame debugger.                                                |
| `shaders/`        | The `hdr-canvas` effect that unpacks HDR light from the canvas into the window's HDR target.                |
| `test/`           | Unit tests for the graph, pool, pacer, bake format, meshing, exposure, seeding, scenes, props.              |

The renderer needs `float32-filterable` (the scene's height field is an `r32float` texture sampled with a
linear filter). Ray tracing needs `wgpu-ray-query`, which on Windows means shader model 6.5: the app's
`sk.config.json` asks for it with `"windows": { "shaderModel": "6.5" }`. The wireframe view needs `wgpu-polygon-mode-line`.
Each shader set that needs a feature says so with `[SkFeature]`, so a device without it never loads it.

## The simulation

The fluid is an MLS-MPM simulation (moving least squares material point method, Hu et al. 2018) on a
uniform grid. Particles carry mass, velocity, an affine velocity matrix, a deformation gradient and a
temperature; each substep scatters them to the grid, updates the grid and gathers velocities back. MPM fits
this sandbox better than SPH because one solver covers all three fluids: water is an equation of state with
a little viscosity, slime adds an elastic term on the deformation gradient that relaxes over time (with a
plastic yield so it strings and tears rather than explodes), and lava makes viscosity and stiffness depend on
temperature so its crust stiffens as it cools. Collisions are against the scene's signed distance field,
which the grid update samples per node. Neighbour search is the grid itself, so cost is linear in particles
with no sorting.

Each substep is `clearGrid`, `p2gMass` and `p2gForce` (mass, momentum and stress, scattered in fixed point
into `Atomic<int>` grid fields because WGSL has no float atomics), `updateGrid` (gravity, tools, wave paddle, SDF collisions with friction), `g2p` (new
velocity, affine matrix, deformation gradient with yield, temperature), then `emit` for pours and vents.

The explicit step goes unstable once viscosity damps a velocity difference by more than about a third per
step, so `p2gForce` keeps each particle's viscosity under that bound where the fluid is sparse and clamps
its total stress; slime can then be thick and elastic without blowing up. Slime also clings: next to rock,
`updateGrid` holds back motion away from it up to a multiple of its weight (the material's adhesion) and
drags motion along it, so slime coats a rock, hangs under an overhang and tears off in drips when enough of
it pulls. Each grid column also remembers how high the fluid last reached (`clearColumns`), lowering it
slowly: lighting turns that into wet rock and sand for water and a glossy film for slime.
`splat` writes the particles the renderer draws. Quality sets the cell size (100, 85, 70 and 56 mm), and the
particle budget follows: 80k (low), 140k (medium), 240k (high), 420k (ultra). The water scene starts with
about 117k particles at high.

Water also carries whitewater, as secondary particles in a ring buffer of 65,536. `shedWhitewater` lets
fast, foaming particles shed a few each; `moveWhitewater` sorts them by how full the grid is around them
into spray (falls ballistically with drag), foam (rides the surface flow) and bubbles (rise inside the
body), and ages them out. Lava drains through an outflow at the far end of its channel, and the vent slows
once the solver holds three quarters of its budget, so the particle count settles instead of growing
until the budget runs out.

## The frame

The renderer follows HDRP's order: opaque G-buffer, lighting, sky, the colour pyramid, refractive
transparents that read it, then volumetrics and post. Each pass is a class with a short header and one
shader; `src/renderer.ts` declares them on a `RenderGraph` with what each reads and writes, and the graph
culls what nobody reads and recycles transient textures once their last reader has run. Every target below
can be shown on its own with the frame debugger (the layers button in the title bar, or `F`). With
**Ray tracing** on, three passes trace rays in place of the cascades, GTAO and the fluid's screen-space
reflections (see [Ray tracing](#ray-tracing)).

1. **Fluid simulation** (`fluid/simulation.ts`, `mpm.slang`): the substeps above, then the splats (position,
   radius, foam, temperature, speed, density and velocity).
2. **Sky LUTs and environment** (`gfx/sky.ts`), only when the sky changes: Hillaire's atmosphere (2020)
   as a transmittance LUT (`sky-transmittance.slang`), a multiple-scattering LUT (`sky-multiscatter.slang`)
   and a sky-view LUT (`sky-view.slang`) in physical units; the sky with its clouds captured into a cube
   (`environment-capture.slang`), prefiltered for GGX into its mips (`environment-filter.slang`, mip k for
   roughness k/5) and projected to L2 spherical harmonics (`ambient.slang`). The split-sum BRDF LUT
   (`brdf-lut.slang`) is made once and shares a texture with the transmittance LUT.
3. **Depth prepass** and **G-buffer (scenery meshes)** (`scene/passes.ts`, `scenery.slang`): the baked
   meshes (see the bake below), culled per block against the view, depth first, then albedo, normals and
   roughness, emission, the surfaces' baked occlusion (bent normal, sky visibility) and motion. Rock, sand,
   gravel and cover come from baked texture sets (`scene/surfaces.ts`, `surfaces.slang`): colour, normal,
   height, roughness and occlusion with mips whose roughness grows where the normals they average
   disagree (Toksvig). They are sampled triplanar with whiteout normal blending and layered by height:
   slope, height above the water, curvature and wetness decide where sand settles on rock and where weed
   and barnacles grow, and each layer's height map decides the seam.
4. **Props** (`scene/props.ts`, `props.slang`): palms, shrubs, ferns, grass, pebbles and shells, driftwood,
   mushrooms, stalagmites and basalt columns, instanced into the same G-buffer. Leaves and bark sample their
   own baked texture sets. Plants sway in gusts and their leaves flutter.
5. **G-buffer (open sea, obstacles)** (`open-sea.slang`): thirty wave trains from 60 m down to
   centimetres out to the horizon, drawn only where a flood fill from the world's border says the sea
   reaches, and easing to the simulated water's level where they meet it.
6. **Sun shadow cascades**: four 2048² cascades of the meshes and props, each a bounding sphere of its
   slice of the view snapped to its texels so shadows do not crawl as the camera moves. With ray tracing,
   **Ray-traced sun visibility** runs here instead.
7. **Sun shadows** (`shadows.slang`): the cascades filtered with percentage-closer soft shadows (a blocker
   search sets the penumbra from the sun's size, a rotated Vogel disc filters it) with a slope-scaled bias
   per tap and a blend between cascades, the opaque fluid's shadow marched through its height field, and
   contact shadows marched through the depth buffer. With ray tracing, the traced visibility replaces the
   cascades and the contact shadows; the fluid's shadow stays.
8. **Ambient occlusion** and **blur** (`gfx/ao.ts`, `ao.slang`, `ao-blur.slang`): GTAO (Jimenez et al.
   2016), three slices of eight steps a side, turned every frame, returning a bent normal, then a
   depth-aware blur. With ray tracing, **Ray-traced ambient occlusion** writes the same bent normal and
   visibility, and the same blur follows.
9. **Deferred lighting** (`lighting.slang`): GGX specular and Lambert diffuse under the sun, which reaches
   the ground through the transmittance LUT; the sky as split-sum image-based light (prefiltered cube and
   BRDF LUT) with Lagarde's specular occlusion and a horizon fade; diffuse sky from the SH probe along the
   bent normal, with Jimenez's multi-bounce occlusion and light bounced up from the sunlit ground;
   screen-space reflections on wet and polished surfaces, marched through the depth buffer and read from
   last frame's resolved image; caustics under water, wet rock and sand below where the water last
   reached, slime's film, light through leaves and the lava's glow on the rock around it. Values are
   pre-exposed: luminance in cd/m² times `1 / (1.2 · 2^EV100)`.
10. **Sky** (`sky-pass.slang`): the sky-view LUT, the sun's limb-darkened disc and the clouds behind the
    scenery.
11. **Colour pyramid** (`gfx/pyramid.ts`): the lit frame with a full mip chain for refraction.
12. **Fluid depth, thickness, smoothing** (`gfx/ssfr.ts`): screen-space fluid rendering. Splats render as
    sphere impostors into a depth target, and additively at full resolution into thickness and a flow
    target (velocity weighted by thickness); lone particles shrink so they don't show as balls. A
    narrow-range filter smooths the depth, later rounds against the plane along the local slope so grazing
    water doesn't break into terraces. With ray tracing, **Ray-traced reflections** follows, tracing the
    surface's reflections from the smoothed depth.
13. **Whitewater foam** (`whitewater.slang`): foam particles splat into the thickness target's foam channel.
14. **Fluid surface** (`fluid/passes.ts`, `composite.slang`): the refractive transparent. Normals come from
    the smoothed depth; ripples and finer capillary waves ride on it through a two-phase flow map, and the
    capillaries calm where the water runs fast. Water refracts the pyramid, absorbs by Beer-Lambert,
    scatters cyan in the shallows, reflects the scene (marched in screen space, or the traced hits) and sky
    by Fresnel and glints in the sun. Foam is
    lace and patches carried by the same flow map, thickening with the particles' churn. Slime is a cloudy
    body with bubbles and two specular lobes; lava emits by a blackbody ramp under a crust of plates.
15. **Spray and embers** (`spray.slang`) and **Whitewater spray** (`whitewater.slang`): droplets, embers and
    spray as soft lit sprites over the frame; one spray particle in four drags a faint puff of mist that
    glows with the sun behind it.
16. **Fog** (`gfx/fog.ts`): height fog with sun in-scattering, and aerial perspective from the atmosphere.
17. **Pick**: reads depth under the pointer for next frame's tools.
18. **Temporal anti-aliasing** (`gfx/taa.ts`): Halton jitter, reprojection from depth, a Catmull-Rom
    history clipped to the neighbourhood in YCoCg.
19. **Exposure histogram** (`gfx/auto-exposure.ts`, `exposure-histogram.slang`): 64 bins of log luminance
    over the resolved frame, read back a few frames late; the exposure eases (3/s brighter, 1/s darker)
    toward the EV that puts the 40th to 90th percentile at middle grey, within the scene's limits.
20. **Post** (`gfx/post/`), in order: distortion (heat haze, underwater), god rays, bloom, lens flare, then
    **Uber post** (bloom composite, grading, vignette, ACES, AgX or neutral tonemapping) and **Final**
    (film grain, dither, sRGB or HDR encode).

GPU time per pass without ray tracing, high quality at 1440 × 900 on a desktop GPU, averaged over ten
seconds:

| Pass                          | Water   | Slime   | Lava    |
| ----------------------------- | ------- | ------- | ------- |
| Fluid simulation              | 3.45 ms | 1.34 ms | 1.53 ms |
| G-buffer (scenery meshes)     | 1.15 ms | 1.02 ms | 1.31 ms |
| Sun shadow cascades + shadows | 1.06 ms | 0.75 ms | 1.17 ms |
| Ambient occlusion + blur      | 0.70 ms | 0.70 ms | 0.82 ms |
| Fluid depth + thickness       | 1.03 ms | 0.88 ms | 0.35 ms |
| Fluid smoothing               | 0.29 ms | 0.33 ms | 0.13 ms |
| Fluid surface                 | 0.55 ms | 0.36 ms | 0.20 ms |
| Whitewater foam + spray       | 0.43 ms | –       | –       |
| Deferred lighting             | 0.24 ms | 0.21 ms | 0.19 ms |
| Props                         | 0.16 ms | 0.03 ms | 0.47 ms |
| Exposure histogram            | 0.09 ms | 0.11 ms | 0.09 ms |
| First pass to last            | 9.9 ms  | 6.3 ms  | 6.9 ms  |

The sky's LUTs, cube and SH run only on the frame the sky changes.

### Ray tracing

On a GPU with ray queries, the **Ray tracing** switch in the settings panel's Fluid tab traces
the scene where the frame otherwise estimates it: sun shadows, ambient occlusion and the scenery in the
liquid's reflections, each with a switch of its own. Without ray queries the switch is disabled with the
reason under it, and the frame keeps the cascades, GTAO and screen-space reflections.

`gfx/raytracing.ts` keeps one bottom-level acceleration structure (BLAS) per mesh and one top-level
structure (TLAS) that places them, which is what the shaders bind as a `RaytracingAccelerationStructure`.
The near and far scenery meshes go in straight from their vertex and index buffers. The props are posed
in the world first: a compute pass (`prop-pose.slang`) places every instance with the same code the props
pass draws with (`prop-shape.slang`), at rest. The structures are built in an **Acceleration structures**
pass on the first frame after a scene loads and not again until the next load, since nothing in them
moves: about 2.2 million triangles for water, 1.6 million for slime and 2.4 million for lava. The fluid is
not in them; its shadow is still marched through its height field.

The passes are in `gfx/shaders/traced/`, each a shader set marked `[SkFeature("wgpu-ray-query")]` that
traces with an inline `RayQuery` from a full-screen pass:

- **Ray-traced sun visibility** (`sun-visibility.slang`): two rays a pixel toward points spread over the
  sun's disc, each stopping at the first hit, so the penumbra widens with the distance to the caster. Where
  the sun grazes a surface, the rays start about a facet's length out, so the meshes' flat facets do not
  shadow their neighbours in a sawtooth.
- **Ray-traced ambient occlusion** (`occlusion.slang`): four cosine-weighted rays a pixel within the AO
  radius, which grows with the distance from the camera; a ray that hits occludes more the closer the
  hit, and the open rays average into the bent normal GTAO would return. Unlike GTAO it sees what the
  screen does not, such as the underside of an overhang or a rock behind a palm.
- **Ray-traced reflections** (`reflections.slang`): after the fluid's depth is smoothed, a ray from each
  pixel of the surface along its reflection finds the scenery it hits, and writes the distance, the hit's
  normal and whether the sun reaches it. **Fluid surface** reads the lit frame at the hit where the hit is
  on screen and unhidden; elsewhere it lights the hit itself with the sun and the sky probe, so rocks
  behind the camera still show in the water.

The rays turn every frame and temporal anti-aliasing averages them. GPU time of the passes each mode
runs, in the same conditions as the table above:

| Passes                                                       | Water   | Slime   | Lava    |
| ------------------------------------------------------------ | ------- | ------- | ------- |
| Cascades, sun shadows, GTAO, blur                            | 1.76 ms | 1.45 ms | 1.99 ms |
| Traced sun, sun shadows, traced AO, blur, traced reflections | 1.62 ms | 1.30 ms | 1.56 ms |
| The frame without the simulation, ray tracing off            | 6.5 ms  | 5.0 ms  | 5.4 ms  |
| The frame without the simulation, ray tracing on             | 6.3 ms  | 4.9 ms  | 5.0 ms  |

### Frame debugger

The layers button in the title bar (or `F`) opens the frame debugger. On the left is every texture the
frame writes, in order; picking one shows it instead of the final image, and the graph then runs only the
passes it depends on. On the right is every pass the frame runs, with its GPU time from timestamp queries
and a bar against the slowest. **Wireframe** draws the scenery meshes and the props as lines
(`polygonMode: "line"`) in their albedo, hidden behind the frame's opaque depth; it is made only for the
debugger, so it runs only while it is shown.

### Volume

Every post effect can be turned off and has a strength. The settings come from a typed `Volume`
(`gfx/volume.ts`): each scene overrides the defaults per component, and the panel edits the result.
Exposure is automatic by default, or fixed at an EV100.

### HDR

With an HDR display, the HDR button keeps light above SDR white. The canvas itself is 8-bit, so `Final`
packs light up to the display's peak into it and the `hdr-canvas` effect in `shaders/` unpacks it into the
window's HDR target. On SDR, the tonemapper maps the same frame to display white.

### Differences from HDRP

- No screen-space global illumination: indirect light is the SH sky probe through the bent normal,
  multi-bounce occlusion and a bounce term from the sunlit ground.
- One global sky probe and cube, no probe volume or local reflection probes; screen-space reflections fill
  in what the sky cube cannot see, and with ray tracing the liquid's reflections are traced instead.
- The aerial perspective comes from the sky-view LUT scaled by the air's optical depth, not a froxel
  volume, so there are no volumetric shafts beyond the god-rays post effect.
- TAA reprojects from depth; swaying leaves and the fluid lean on colour clipping.
- Fluid splats are spheres, not anisotropic ellipsoids.

## The bake

Nothing heavy is in the repository: every mesh and texture is generated on the first run and cached.
`scene/bake.worker.ts` builds, on its own thread and GPU device and only for the scene being opened:

- **land**: a height field of ridged noise, thermal and droplet hydraulic erosion, the basin the fluid
  sits in restored afterwards, and the sea's flood fill (`scene/landscape.ts`, `gfx/mesh/heightfield.ts`).
- **near**: the rocks and the ground of the near box as one signed distance field on the GPU (`field.slang`:
  faceted, worn-edged boulders with varied bedding, columnar basalt, cracks, pits and weathering) sampled
  block by block where the surface passes, meshed by surface nets with each vertex relaxed onto the sharp
  features (a QEF on cell-local gradients, so neighbouring blocks agree), then per-vertex normal, sky
  visibility, bent normal, curvature and part baked on the GPU (`geometry.slang`). About 1.1 to 1.9 million
  triangles at high quality.
- **far**: the land around it, meshed from the height field (0.4 to 0.5 million triangles).
- **volume**: the collision field the fluid and the props read, sampled from the same source and
  redistanced (`gfx/mesh/distance.ts`).
- **surfaces**: the texture sets above, tileable noise baked per scene and slot, with their mips.
- **seeds**: the fluid's starting particles.

Each product is written to the app's cache folder (`dirs.cache`/bakes) as GPU-ready bytes behind a checked
header (`scene/bake-format.ts`); its name holds the bake version, the scene and a hash of every input,
generator versions included, so a change to a generator misses the cache once. A damaged file is deleted
and rebaked; entries of other versions, unused for 14 days or beyond 1 GB are removed. Measured at high
quality: water bakes in about 18 s cold (11 s of it compiling the worker's pipelines) and loads in 1 s
warm; slime 6 s and 0.8 s; lava 7 s and 0.9 s; the three scenes take about 350 MB of cache. The settings
panel has **Rebake scene** and **Clear cache**.

## Editor

| Input                       | Does                                     |
| --------------------------- | ---------------------------------------- |
| Left drag                   | The current tool (orbit, by default)     |
| Right drag / Alt + left     | Orbit                                    |
| Middle drag / Shift + right | Pan                                      |
| Wheel                       | Zoom                                     |
| 1 – 6                       | Orbit, stir, pull, pour, drain, obstacle |
| Ctrl + 1 – 3                | Water, slime, lava                       |
| Space, S, R                 | Pause, step a frame, reset               |
| [ ]                         | Tool radius                              |
| Tab                         | Settings                                 |
| F, Shift + F                | Next and previous debug view             |
| H                           | HDR output                               |

The perf button in the title bar shows the slowest passes' GPU time; the frame debugger lists them all in
frame order.
