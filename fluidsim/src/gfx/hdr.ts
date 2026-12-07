import { appWindow } from "skathi:app";

/** What the display under the window can show, from an `<sk-surface>`'s `surfacedisplaychange`. */
export interface DisplayInfo {
  /** The display is in HDR mode. */
  hdr: boolean;
  /** The window draws HDR now. */
  outputHdr: boolean;
  /** How many times SDR white the display shows now, and at most. */
  headroom: number;
  potentialHeadroom: number;
}

function numberField(e: Event, key: string, fallback: number): number {
  const v = (e as unknown as Record<string, unknown>)[key];
  return typeof v === "number" && Number.isFinite(v) ? v : fallback;
}

function booleanField(e: Event, key: string): boolean {
  return (e as unknown as Record<string, unknown>)[key] === true;
}

/**
 * HDR output for a WebGPU canvas. Asks the window for an HDR target while on, and reports whether the
 * window draws HDR and how bright it may go; the renderer then packs light above SDR white into the canvas
 * for the `hdr-canvas` effect to unpack.
 */
export class HdrOutput {
  requested = false;
  display: DisplayInfo = { hdr: false, outputHdr: false, headroom: 1, potentialHeadroom: 1 };

  request(on: boolean) {
    this.requested = on;
    appWindow.hdrOutput = on;
  }

  /** Feed it the `surfacedisplaychange` events of any `<sk-surface>` in the window. */
  displayChanged(e: Event) {
    this.display = {
      hdr: booleanField(e, "hdr"),
      outputHdr: booleanField(e, "outputHdr"),
      headroom: numberField(e, "headroom", 1),
      potentialHeadroom: numberField(e, "potentialHeadroom", 1),
    };
  }

  /** Whether frames should be packed for HDR now. */
  get active(): boolean {
    return this.requested && this.display.outputHdr;
  }

  /** The brightest light to pack, in multiples of SDR white. */
  get peak(): number {
    return Math.min(
      16,
      Math.max(
        1,
        this.display.headroom,
        this.display.potentialHeadroom > 1 ? Math.min(this.display.potentialHeadroom, 8) : 1,
      ),
    );
  }
}
