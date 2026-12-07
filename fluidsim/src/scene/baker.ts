import type { BakeMessage, BakeProgress, BakeReply, BakeRequest, BakeResult } from "./bake-protocol";

type Waiting =
  | { kind: "bake"; resolve(r: BakeResult): void; reject(e: Error): void; progress?: (p: BakeProgress) => void }
  | { kind: "clear"; resolve(freed: number): void; reject(e: Error): void };

/** The page's side of the scene worker: requests answered by id, progress reported on the way. */
export class SceneBaker {
  readonly #worker: Worker<BakeMessage, BakeReply>;
  readonly #pending = new Map<number, Waiting>();
  #next = 1;

  constructor() {
    this.#worker = new Worker<BakeMessage, BakeReply>(new URL("./bake.worker.ts", import.meta.url), { type: "module" });
    this.#worker.onmessage = (event) => {
      const reply = event.data;
      const waiting = this.#pending.get(reply.id);
      if (!waiting) return;
      if ("stage" in reply) {
        if (waiting.kind === "bake") waiting.progress?.(reply);
        return;
      }
      this.#pending.delete(reply.id);
      if ("error" in reply) waiting.reject(new Error(reply.error));
      else if ("cleared" in reply) {
        if (waiting.kind === "clear") waiting.resolve(reply.cleared);
      } else if (waiting.kind === "bake") waiting.resolve(reply);
    };
  }

  bake(request: Omit<BakeRequest, "id">, progress?: (p: BakeProgress) => void): Promise<BakeResult> {
    const id = this.#next++;
    return new Promise((resolve, reject) => {
      this.#pending.set(id, { kind: "bake", resolve, reject, ...(progress ? { progress } : {}) });
      this.#worker.postMessage({ ...request, id });
    });
  }

  /** Empties the bake cache; answers the bytes freed. */
  clearCache(): Promise<number> {
    const id = this.#next++;
    return new Promise((resolve, reject) => {
      this.#pending.set(id, { kind: "clear", resolve, reject });
      this.#worker.postMessage({ id, clear: true });
    });
  }

  terminate() {
    this.#worker.terminate();
    for (const p of this.#pending.values()) p.reject(new Error("The scene worker stopped"));
    this.#pending.clear();
  }
}
