# fluidsim

A 3D fluid sandbox: water breaking into a rocky cove, a pour of glossy slime, and lava flowing down a
channel, all simulated and rendered on the GPU. Pour, stir, pull, drain and drop obstacles into the fluid,
change its material while it runs, and step through the frame in the frame debugger.

```bash
bun install
bun run dev
bun test
```

## Layout

| Folder            | What it holds                                                                                     |
| ----------------- | ------------------------------------------------------------------------------------------------- |
| `src/gfx/`        | The app-agnostic renderer: render graph, texture pool, camera, sky, SSFR, fog, post, Volume.      |
| `src/fluid/`      | The MLS-MPM simulation and the fluid's own passes (surface, spray, whitewater, pick).             |
| `src/scene/`      | Scene specs, the procedural terrain and props, the scenery passes, the bake worker and its cache. |
| `src/components/` | The editor UI: settings panel, Volume panel, frame debugger.                                      |
| `shaders/`        | The `hdr-canvas` effect that unpacks HDR light from the canvas into the window's HDR target.      |
| `test/`           | Unit tests for the graph, pool, pacer, bake format, half floats, seeding, units, scenes, props.   |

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

Each substep is `clearGrid`, `p2gMass` and `p2gForce` (mass, momentum and stress, as an integer fixed-point
scatter because WGSL has no float atomics), `updateGrid` (gravity, tools, wave paddle, SDF collisions with friction), `g2p` (new
velocity, affine matrix, deformation gradient with yield, temperature), then `emit` for pours and vents.
`splat` writes the particles the renderer draws. Quality sets the cell size, and the particle budget follows:
64k (low), 120k (medium), 200k (high), 320k (ultra).

Water also carries whitewater, as secondary particles in a ring buffer of 65,536. `shedWhitewater` lets
fast, foaming particles shed a few each; `moveWhitewater` sorts them by how full the grid is around them
into spray (falls ballistically with drag), foam (rides the surface flow) and bubbles (rise inside the
body), and ages them out. Lava drains through an outflow at the far end of its channel, and the vent slows
once the solver holds three quarters of its budget, so the particle count settles (about 105k on high
after a minute) instead of growing until the budget runs out.

## The frame

The renderer follows HDRP's order: opaque G-buffer, lighting, sky, the colour pyramid, refractive
transparents that read it, then volumetrics and post. Each pass is a class with a short header and one
shader; `src/renderer.ts` declares them on a `RenderGraph` with what each reads and writes, and the graph
culls what nobody reads and recycles transient textures once their last reader has run. Every target below
can be shown on its own with the frame debugger (the layers button in the title bar, or `F`).

1. **Fluid simulation** (`fluid/simulation.ts`, `mpm.slang`): the substeps above, then the splat buffer.
2. **Ambient probe** (`gfx/sky.ts`, `ambient.slang`): integrates the sky into L2 spherical harmonics, only
   when the sky changes.
3. **G-buffer (scenery)** (`scene/passes.ts`, `gbuffer.slang`): ray-marches the baked distance field plus the
   rocks and obstacles, writes albedo and roughness, normals, emission and scene depth. Past the volume
   it marches the analytic ground, the open sea and distant islands out to the horizon.
4. **Props** (`scene/props.ts`, `props.slang`): palms, shrubs, grass, driftwood, mushrooms, roots,
   stalagmites and basalt columns, rasterized as instanced meshes into the same G-buffer with a depth test
   against the marched scenery. Fronds and grass blades are cut into leaflets in the fragment shader and
   sway in the wind.
5. **Sun shadows** (`shadows.slang`): a soft shadow marched through the same field toward the sun, then
   contact shadows: a short march toward the sun through the depth buffer, which also casts the props'
   shadows.
6. **Ambient occlusion** and **Ambient occlusion blur** (`gfx/ao.ts`, `ao.slang`, `ao-blur.slang`):
   screen-space occlusion from twelve depth taps around each pixel, then a separable depth-aware blur. Lighting
   multiplies it into the ambient term with the cavity the materials store.
7. **Deferred lighting** (`lighting.slang`): GGX specular and Lambert diffuse under the sun (lux) and the SH
   ambient, with caustics under water, wet darkening at the waterline, sunlight through leaves from behind,
   and the lava's glow on the rock around it. Values are pre-exposed: luminance in cd/m² times
   `1 / (1.2 · 2^EV100)`.
8. **Sky** (`sky-pass.slang`): single Rayleigh and Mie scattering in physical units (sun in lux, sky in
   cd/m²) and a layer of clouds behind the scenery.
9. **Colour pyramid** (`gfx/pyramid.ts`): the lit frame with a full mip chain, what refraction and rough
   reflections read.
10. **Fluid depth, thickness, smoothing** (`gfx/ssfr.ts`): screen-space fluid rendering. Splats render as
    sphere impostors into a depth target and additively into thickness; lone particles shrink so they don't
    show as balls. A narrow-range filter smooths depth into one surface: later rounds compare taps with the
    plane along the local slope, so water seen at a grazing angle smooths instead of breaking into terraces,
    and taps behind it fade out softly rather than at a hard cut.
11. **Whitewater foam** (`whitewater.slang`): foam particles splat into the thickness target's foam
    channel, bubbles into it more faintly, so the surface pass draws them as a layer that moves with the
    flow.
12. **Fluid surface** (`fluid/passes.ts`, `composite.slang`): the refractive transparent. Normals come from
    the smoothed depth, with fine ripples added. Water refracts the pyramid, absorbs by Beer-Lambert over
    its thickness, scatters cyan in the shallows, reflects the sky and rocks (screen-space) by Fresnel,
    glints in the sun and foams where the flow is fast. Slime is a cloudy body that hides more of the scene
    the thicker it is, with bubbles in it, a subsurface glow and two specular lobes. Lava emits by a
    blackbody ramp under a crust of plates whose seams widen where the melt is hotter.
13. **Spray and embers** (`spray.slang`): slime droplets that left the bulk, and lava embers.
14. **Whitewater spray** (`whitewater.slang`): spray droplets as soft lit sprites over the frame.
15. **Fog** (`gfx/fog.ts`): height fog with sun in-scattering, over the scenery and the fluid.
16. **Pick**: reads depth under the pointer for next frame's tools.
17. **Post** (`gfx/post/`), in order: distortion (heat haze, underwater), god rays, bloom (prefilter, a
    down chain, an up chain), lens flare, then **Uber post** (bloom composite, colour grading, vignette and
    tonemapping with ACES, AgX or neutral) and **Final** (film grain, dither, sRGB or HDR encode).

GPU time per pass on the default scenes, high quality at 1440 × 900 on a desktop GPU, averaged over ten
seconds:

| Pass                       | Water   | Slime   | Lava    |
| -------------------------- | ------- | ------- | ------- |
| G-buffer (scenery)         | 7.0 ms  | 5.0 ms  | 7.0 ms  |
| Fluid simulation           | 2.2 ms  | 3.5 ms  | 2.4 ms  |
| Sun shadows (with contact) | 1.3 ms  | 0.9 ms  | 1.5 ms  |
| Props                      | 0.06 ms | 0.03 ms | 0.45 ms |
| Ambient occlusion + blur   | 0.19 ms | 0.22 ms | 0.21 ms |
| Fluid smoothing            | 0.39 ms | 0.43 ms | 0.23 ms |
| Whitewater foam + spray    | 0.07 ms | –       | –       |
| Whole frame                | 14.6 ms | 13.5 ms | 15.0 ms |

### Materials

Textures are procedural, computed in world space where they are shaded (`materials.slang`): broad colour
variation, sedimentary bands, thin cracks, moss and lichen on faces that look up, a splash zone of weed and
barnacles on the water's rocks, sand ripples, grains and pebbles on the bed, glowing cracks on the lava's
ground. The distance field is too coarse to hold relief finer than a few centimetres, so `bumpNormal`
perturbs the shading normal with five octaves of gradient noise, fading each octave out once a pixel covers
its wavelength, which keeps close-ups sharp without shimmering in the distance.

Every post effect can be turned off and has a strength. The settings come from a typed `Volume`
(`gfx/volume.ts`): each scene overrides the defaults per component, and the panel edits the result.

### HDR

With an HDR display, the HDR button keeps light above SDR white. The canvas itself is 8-bit, so `Final`
packs light up to the display's peak into it and the `hdr-canvas` effect in `shaders/` unpacks it into the
window's HDR target. On SDR, the tonemapper maps the same frame to display white.

### Differences from HDRP

- The scenery is ray-marched from a distance field, not rasterised meshes, so the G-buffer is one fullscreen
  pass and shadows are marched instead of shadow maps. Props are meshes drawn after it; they cast shadows
  only through contact shadows, so a palm's shadow is lost where it falls off screen.
- No temporal anti-aliasing, motion vectors or reprojection; the fluid moves too much between frames for a
  small sample to reproject cleanly.
- The ambient probe is one global SH probe, not a probe volume; there are no reflection probes, so rough
  reflections come from the sky and the colour pyramid.
- Exposure is fixed per scene (EV100 in the Volume) rather than automatic.
- Fog is analytic height fog, not a froxel volume.
- Post is folded the way HDRP folds it: the per-pixel effects meet in one uber pass.

## The bake

Each scene's distance field (128 × 64 × 112) and its particle seeds are baked by `scene/bake.worker.ts` on
the worker's own GPU device, only for the scene being shown, in slabs so it doesn't stall the window. The
results are cached in the app's cache folder (`dirs.cache`/bakes) as GPU-ready bytes behind a small checked
header (`scene/bake-format.ts`): a later run reads the file and uploads it. The file name holds the bake
version, scene and kind and a hash of every input, so changing a scene simply misses the cache. A file whose
header, length or checksum is wrong is deleted and rebaked. The cache keeps itself small: writing an entry
drops the scene's older entries, and entries from other versions, unused for 14 days, or beyond 64 MB are
removed. Losing it costs one rebake. The settings panel has **Rebake scene** and **Clear cache**.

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

The perf button in the title bar shows each pass's GPU time, measured with timestamp queries.
