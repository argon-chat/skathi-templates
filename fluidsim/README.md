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
| `src/fluid/`      | The MLS-MPM simulation and the fluid's own passes (surface, spray, pick).                         |
| `src/scene/`      | Scene specs, the procedural terrain, the scenery passes, and the bake worker with its disk cache. |
| `src/components/` | The editor UI: settings panel, Volume panel, frame debugger.                                      |
| `shaders/`        | The `hdr-canvas` effect that unpacks HDR light from the canvas into the window's HDR target.      |
| `test/`           | Unit tests for the graph, pool, pacer, bake format, half floats, seeding, units and scene data.   |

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
   rocks and obstacles, writes albedo and roughness, normals, emission and scene depth.
4. **Sun shadows** (`shadows.slang`): a soft shadow marched through the same field toward the sun.
5. **Deferred lighting** (`lighting.slang`): GGX specular and Lambert diffuse under the sun (lux) and the SH
   ambient, with caustics under water and wet darkening at the waterline. Values are pre-exposed: luminance
   in cd/m² times `1 / (1.2 · 2^EV100)`.
6. **Sky** (`sky-pass.slang`): single Rayleigh and Mie scattering in physical units (sun in lux, sky in
   cd/m²) behind the scenery.
7. **Colour pyramid** (`gfx/pyramid.ts`): the lit frame with a full mip chain, what refraction and rough
   reflections read.
8. **Fluid depth, thickness, smoothing** (`gfx/ssfr.ts`): screen-space fluid rendering. Splats render as
   sphere impostors into a depth target and additively into thickness; a narrow-range filter smooths depth
   into one surface.
9. **Fluid surface** (`fluid/passes.ts`, `composite.slang`): the refractive transparent. Normals come from
   the smoothed depth. Water refracts the pyramid, absorbs by Beer-Lambert over its thickness, scatters
   cyan in the shallows, reflects the sky by Fresnel and foams where the flow is fast. Slime scatters light
   through itself with two specular lobes. Lava emits by temperature under a cooling crust.
10. **Spray and embers** (`spray.slang`): particles that left the bulk, drawn as soft sprites.
11. **Fog** (`gfx/fog.ts`): height fog with sun in-scattering, over the scenery and the fluid.
12. **Pick**: reads depth under the pointer for next frame's tools.
13. **Post** (`gfx/post/`), in order: distortion (heat haze, underwater), god rays, bloom (prefilter, a
    down chain, an up chain), lens flare, then **Uber post** (bloom composite, colour grading, vignette and
    tonemapping with ACES, AgX or neutral) and **Final** (film grain, dither, sRGB or HDR encode).

Every post effect can be turned off and has a strength. The settings come from a typed `Volume`
(`gfx/volume.ts`): each scene overrides the defaults per component, and the panel edits the result.

### HDR

With an HDR display, the HDR button keeps light above SDR white. The canvas itself is 8-bit, so `Final`
packs light up to the display's peak into it and the `hdr-canvas` effect in `shaders/` unpacks it into the
window's HDR target. On SDR, the tonemapper maps the same frame to display white.

### Differences from HDRP

- The scenery is ray-marched from a distance field, not rasterised meshes, so the G-buffer is one fullscreen
  pass and shadows are marched instead of shadow maps.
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
