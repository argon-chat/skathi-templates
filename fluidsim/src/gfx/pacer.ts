/**
 * Keeps the CPU at most `limit` frames ahead of the GPU. Animation frames come at the display's rate
 * whether or not the GPU keeps up, and every submitted frame holds its command buffers and uploads until
 * the GPU finishes it: without a limit a frame slower on the GPU than the display queues work, and memory,
 * without end.
 */
export class FramePacer {
  #inFlight = 0;

  constructor(readonly limit = 2) {}

  /** Whether a new frame may be recorded now. */
  get ready(): boolean {
    return this.#inFlight < this.limit;
  }

  get inFlight(): number {
    return this.#inFlight;
  }

  /** Call right after `queue.submit()`. */
  submitted(queue: Pick<GPUQueue, "onSubmittedWorkDone">) {
    this.#inFlight++;
    const done = () => {
      this.#inFlight--;
    };
    queue.onSubmittedWorkDone().then(done, done);
  }
}
