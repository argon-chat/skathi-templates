// The post-processing stack in HDRP's order, on linear HDR light:
//
//   exposure (fixed: applied as pre-exposure while lighting) → distortion and underwater → god rays →
//   bloom → lens flare → uber (chromatic aberration, bloom, flare and rays added, post exposure, white
//   balance, colour filter, contrast, saturation, vignette, tonemapping, lift/gamma/gain) → final (grain,
//   dither, encoding) → canvas.

import type { FrameConstants } from "../frame";
import type { RenderGraph } from "../graph";
import type { Volume } from "../volume";
import { Bloom } from "./bloom";
import { Distortion } from "./distortion";
import { FinalPass } from "./final";
import { GodRays } from "./god-rays";
import { LensFlare } from "./lens-flare";
import { UberPost } from "./uber";

export interface PostInputs {
  /** The lit frame, pre-exposed linear HDR. */
  color: string;
  depth: string;
  /** The canvas or another 8-bit target. */
  output: string;
  /** False when the frame debugger shows something else: the stack is then kept only as far as it is read. */
  present: boolean;
  /** Its first float4 is the camera's medium: x 1 under water, y depth below the surface (m). */
  medium: GPUBuffer;
  /** The sun on screen, for god rays. */
  sun: { uv: [number, number]; visible: boolean };
  /** World height heat haze rises from. */
  hazeBase: number;
  hdr: { on: boolean; peak: number };
  frameIndex: number;
}

export class PostStack {
  readonly distortion: Distortion;
  readonly godRays: GodRays;
  readonly bloom: Bloom;
  readonly lensFlare: LensFlare;
  readonly uber: UberPost;
  readonly final: FinalPass;

  constructor(device: GPUDevice, frame: FrameConstants) {
    this.distortion = new Distortion(device, frame);
    this.godRays = new GodRays(device);
    this.bloom = new Bloom(device);
    this.lensFlare = new LensFlare(device);
    this.uber = new UberPost(device);
    this.final = new FinalPass(device);
  }

  add(graph: RenderGraph, io: PostInputs, volume: Volume) {
    const distorted = "Distorted";
    this.distortion.add(
      graph,
      { source: io.color, depth: io.depth, target: distorted, medium: io.medium },
      volume,
      io.hazeBase,
    );

    const raysOn = volume.godRays.enabled && io.sun.visible && volume.godRays.intensity > 0;
    if (raysOn) {
      this.godRays.add(
        graph,
        { source: distorted, depth: io.depth, target: "God rays" },
        volume.godRays,
        io.sun,
        graph.width / graph.height,
      );
    }

    const bloomOn = volume.bloom.enabled && volume.bloom.intensity > 0;
    if (bloomOn) this.bloom.add(graph, { source: distorted, down: "Bloom down", up: "Bloom up" }, volume.bloom);

    const flareOn = bloomOn && volume.lensFlare.enabled && volume.lensFlare.intensity > 0;
    if (flareOn) this.lensFlare.add(graph, { bloom: "Bloom down", level: 1, target: "Lens flare" }, volume.lensFlare);

    this.uber.add(
      graph,
      {
        source: distorted,
        bloom: bloomOn ? "Bloom up" : null,
        flare: flareOn ? "Lens flare" : null,
        rays: raysOn ? "God rays" : null,
        target: "Display",
      },
      volume,
      io.hdr,
    );
    this.final.add(
      graph,
      { source: "Display", target: io.output },
      volume.filmGrain,
      io.frameIndex,
      io.hdr.on ? io.hdr.peak : 0,
      io.present,
    );
  }
}
