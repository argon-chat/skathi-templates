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
| `src/gfx/`        | The app-agnostic renderer: render graph, texture pool, camera, sky, SSFR, GTAO, TAA, fog, post.   |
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

The explicit step goes unstable once viscosity damps a velocity difference by more than about a third per
step, so `p2gForce` keeps each particle's viscosity under that bound where the fluid is sparse and clamps
its total stress; slime can then be thick and elastic without blowing up. Slime also clings: next to rock,
`updateGrid` holds back motion away from it up to a multiple of its weight (the material's adhesion) and
drags motion along it, so slime coats a rock, hangs under an overhang and tears off in drips when enough of
it pulls. Each grid column also remembers how high the fluid last reached (`clearColumns`), lowering it
slowly: lighting turns that into wet rock and sand for water and a glossy film for slime.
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
   it marches the analytic ground, one headland across the bay and the open sea out to the horizon. The
   sea (`ocean.slang`) is thirty wave trains from 60 m down to centimetres with peaked crests; each fades
   out once a pixel covers its wavelength and its slope goes into the roughness instead, so it is sharp up
   close and does not shimmer toward the horizon. Next to the simulated water it eases to that water's
   level and calms, so the two meet at one height.
4. **Props** (`scene/props.ts`, `props.slang`): palms, shrubs, ferns, grass, pebbles and shells,
   driftwood, mushrooms, stalagmites and basalt columns, rasterized as instanced meshes into the same
   G-buffer with a depth test against the marched scenery. Every leaflet of a palm frond or fern is its own
   folded strip of geometry with its own shade, and palms carry coconuts and dry old fronds. Plants sway
   in gusts that cross the scene and their leaves flutter.
5. **Sun shadow map (props)** (`propShadowVertex`): the props' depth seen from the sun, 2048² over 22 m
   around the scene, orthographic.
6. **Sun shadows** (`shadows.slang`): a soft shadow marched through the distance field toward the sun for
   the scenery, the props' shadow map filtered with percentage-closer soft shadows (a blocker search sets
   the penumbra from the sun's size, a rotated Vogel disc filters it), then contact shadows: a short march
   toward the sun through the depth buffer. The open sea receives them too.
7. **Ambient occlusion** and **Ambient occlusion blur** (`gfx/ao.ts`, `ao.slang`, `ao-blur.slang`):
   ground-truth ambient occlusion (GTAO, Jimenez et al. 2016): three slices of eight steps a side, turned
   every frame, integrate the visible arc against the cosine and return a bent normal, then a depth-aware
   blur. Lighting takes ambient light from the bent normal, multiplies the occlusion with the cavity the
   materials store, and derives specular occlusion from it.
8. **Deferred lighting** (`lighting.slang`): GGX specular and Lambert diffuse under the sun (lux) and the SH
   ambient, sky reflections that blur toward the probe with roughness, caustics under water, wet sand and
   rock below where the water last reached, slime's film, sunlight through leaves from behind, and the
   lava's glow on the rock around it. The open sea is shaded with the simulated water's model: sunlight
   absorbed on its slant down to the sand, the sand absorbed back up along the bent view, in-scattering
   between, deep blue offshore, light through backlit crests, sky and sun glitter by Fresnel and foam.
   Values are pre-exposed: luminance in cd/m² times `1 / (1.2 · 2^EV100)`.
9. **Sky** (`sky-pass.slang`): single Rayleigh and Mie scattering in physical units (sun in lux, sky in
   cd/m²) and a layer of clouds behind the scenery.
10. **Colour pyramid** (`gfx/pyramid.ts`): the lit frame with a full mip chain, what refraction and rough
    reflections read.
11. **Fluid depth, thickness, smoothing** (`gfx/ssfr.ts`): screen-space fluid rendering. Splats render as
    sphere impostors into a depth target and additively into thickness; lone particles shrink so they don't
    show as balls. A narrow-range filter smooths depth into one surface: later rounds compare taps with the
    plane along the local slope, so water seen at a grazing angle smooths instead of breaking into terraces,
    and taps behind it, or far in front of it, fade out softly rather than at a hard cut.
12. **Whitewater foam** (`whitewater.slang`): foam particles splat into the thickness target's foam
    channel, drawn out along the flow the faster it moves, bubbles into it more faintly, so the surface pass
    draws them as a streaked layer that moves with the current.
13. **Fluid surface** (`fluid/passes.ts`, `composite.slang`): the refractive transparent. Normals come from
    the smoothed depth, with fine ripples added. Water refracts the pyramid, absorbs by Beer-Lambert over
    its thickness, scatters cyan in the shallows, reflects the sky and rocks (screen-space) by Fresnel,
    glints in the sun and foams where the flow is fast. Slime is a cloudy body that hides more of the scene
    the thicker it is, with bubbles in it, a subsurface glow and two specular lobes. Lava emits by a
    blackbody ramp under a crust of plates whose seams widen where the melt is hotter.
14. **Spray and embers** (`spray.slang`): slime droplets that left the bulk, and lava embers.
15. **Whitewater spray** (`whitewater.slang`): spray droplets as soft lit sprites, streaked along their
    flight, over the frame.
16. **Fog** (`gfx/fog.ts`): height fog with sun in-scattering, over the scenery and the fluid, and aerial
    perspective: far away, everything fades toward the sky's colour at the horizon, blue sooner than red.
17. **Pick**: reads depth under the pointer for next frame's tools.
18. **Temporal anti-aliasing** (`gfx/taa.ts`, `taa.slang`): the projection is jittered on a Halton (2, 3)
    sequence; each pixel finds where it was last frame from its depth (the scenery's or the fluid's,
    whichever is nearer), samples the history there with a Catmull-Rom filter, clips it to the
    neighbourhood's colour box in YCoCg and blends a tenth of the new frame in (a fifth over the fluid).
19. **Post** (`gfx/post/`), in order: distortion (heat haze, underwater), god rays, bloom (prefilter, a
    down chain, an up chain), lens flare, then **Uber post** (bloom composite, colour grading, vignette and
    tonemapping with ACES, AgX or neutral) and **Final** (film grain, dither, sRGB or HDR encode).

GPU time per pass on the default scenes, high quality at 1440 × 900 on a desktop GPU, averaged over ten
seconds:

| Pass                       | Water   | Slime   | Lava    |
| -------------------------- | ------- | ------- | ------- |
| G-buffer (scenery)         | 7.7 ms  | 5.2 ms  | 7.3 ms  |
| Fluid simulation           | 2.5 ms  | 2.2 ms  | 2.5 ms  |
| Sun shadows (with contact) | 1.7 ms  | 0.6 ms  | 1.5 ms  |
| Sun shadow map (props)     | 0.22 ms | 0.01 ms | 0.01 ms |
| Props                      | 0.30 ms | 0.05 ms | 0.45 ms |
| Ambient occlusion + blur   | 0.61 ms | 0.65 ms | 0.62 ms |
| Fluid smoothing            | 0.51 ms | 0.79 ms | 0.25 ms |
| Whitewater foam + spray    | 0.08 ms | –       | –       |
| Temporal anti-aliasing     | 0.07 ms | 0.06 ms | 0.05 ms |
| Whole frame                | 17.9 ms | 14.0 ms | 16.5 ms |

### Materials

Textures are procedural, computed in world space where they are shaded (`materials.slang`): broad colour
variation, sedimentary bands, thin cracks, moss and lichen on faces that look up, a splash zone of weed and
barnacles on the water's rocks, sand ripples, grains, pebbles and shells on the bed, glowing cracks on the
lava's ground. Rock and sand are layered rather than switched: rock shows on steep ground, sand settles on
low ledges, and where they meet the rock's own relief decides, so the edge follows its bumps. The rocks'
shape itself carries creases, strata and weathered ledges in the distance field. The distance field is too coarse to hold relief finer than a few centimetres, so `bumpNormal`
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
  pass and the scenery's shadows are marched; only the props have a shadow map, and one map, not cascades,
  since the scene fits in 22 m.
- TAA reprojects from depth, without per-object motion vectors: swaying leaves and the fluid lean on the
  colour clipping instead.
- No screen-space global illumination: indirect light is the SH sky probe through the bent normal plus a
  rough bounce from the sunlit ground.
- No screen-space reflections on the opaque scenery; the fluid reflects the colour pyramid, everything else
  reflects the sky. The ambient probe is one global SH probe, not a probe volume, and there are no
  reflection probes.
- Exposure is fixed per scene (EV100 in the Volume) rather than automatic.
- Fog is analytic height fog with aerial perspective, not a froxel volume, so there are no volumetric
  shafts beyond the god-rays post effect.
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
