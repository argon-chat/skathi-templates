import { expect, test } from "bun:test";
import { GraphError, RenderGraph, type PassDesc } from "../src/gfx/graph";
import { FramePacer } from "../src/gfx/pacer";

function fakeDevice() {
  const made: { label: string; destroyed: boolean }[] = [];
  const device = {
    createTexture(desc: { label?: string; format: string; mipLevelCount?: number }) {
      const record = { label: desc.label ?? "", destroyed: false };
      made.push(record);
      return {
        format: desc.format,
        mipLevelCount: desc.mipLevelCount ?? 1,
        createView: () => ({}),
        destroy: () => {
          record.destroyed = true;
        },
      };
    },
  };
  return { device: device as unknown as GPUDevice, made };
}

const encoder = {} as GPUCommandEncoder;

function pass(name: string, reads: string[], writes: string[], output = false, ran?: string[]): PassDesc {
  return { name, reads, writes, output, run: () => ran?.push(name) };
}

function frame(graph: RenderGraph, ran: string[]) {
  graph.begin(64, 32);
  graph.createTexture("a", { format: "rgba16float" });
  graph.createTexture("b", { format: "rgba16float" });
  graph.createTexture("c", { format: "rgba16float" });
  graph.createTexture("unused", { format: "r32float" });
  graph.addPass(pass("A", [], ["a"], false, ran));
  graph.addPass(pass("B", ["a"], ["b"], false, ran));
  graph.addPass(pass("Dead", ["a"], ["unused"], false, ran));
  graph.addPass(pass("C", ["b"], ["c"], false, ran));
  graph.addPass(pass("Present", ["c"], [], true, ran));
  graph.compile();
  graph.execute(encoder, null);
}

test("passes nobody reads are culled and never run", () => {
  const { device } = fakeDevice();
  const graph = new RenderGraph(device);
  const ran: string[] = [];
  frame(graph, ran);
  expect(ran).toEqual(["A", "B", "C", "Present"]);
  expect(graph.passes.filter((p) => p.culled).map((p) => p.name)).toEqual(["Dead"]);
});

test("a texture read before any pass writes it is an error", () => {
  const { device } = fakeDevice();
  const graph = new RenderGraph(device);
  graph.begin(8, 8);
  graph.createTexture("x", { format: "rgba8unorm" });
  graph.addPass(pass("Reader", ["x"], [], true));
  graph.addPass(pass("Writer", [], ["x"]));
  expect(() => graph.compile()).toThrow(GraphError);
});

test("transients alias within a frame and are reused across frames", () => {
  const { device, made } = fakeDevice();
  const graph = new RenderGraph(device);
  const ran: string[] = [];
  frame(graph, ran);
  // a dies after B, so C's target reuses it: two textures cover three transients.
  expect(made.length).toBe(2);
  for (let i = 0; i < 50; i++) frame(graph, ran);
  expect(graph.pool.made).toBe(2);
  expect(made.every((t) => !t.destroyed)).toBe(true);
});

test("pooled textures that stop being used are destroyed", () => {
  const { device, made } = fakeDevice();
  const graph = new RenderGraph(device);
  frame(graph, []);
  for (let i = 0; i < 5; i++) {
    graph.begin(64, 32);
    graph.compile();
    graph.execute(encoder, null);
  }
  expect(made.every((t) => t.destroyed)).toBe(true);
  expect(graph.pool.live).toBe(0);
});

test("the frame pacer holds frames until the GPU finishes one", async () => {
  const pending: (() => void)[] = [];
  const failing: (() => void)[] = [];
  const queue = {
    onSubmittedWorkDone: () =>
      new Promise<undefined>((resolve, reject) => {
        pending.push(() => resolve(undefined));
        failing.push(() => reject(new Error("lost")));
      }),
  };
  const pacer = new FramePacer(2);
  pacer.submitted(queue);
  pacer.submitted(queue);
  expect(pacer.ready).toBe(false);
  const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
  pending[0]!();
  await flush();
  expect(pacer.ready).toBe(true);
  pacer.submitted(queue);
  failing[1]!();
  await flush();
  expect(pacer.inFlight).toBe(1);
});
