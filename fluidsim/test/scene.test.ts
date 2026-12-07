import { expect, test } from "bun:test";
import { EmitAccumulator, paddle, secondsPerUnit, speedCells } from "../src/fluid/units";
import { defaultVolume, VOLUME_SCHEMA, withOverrides, type Volume } from "../src/gfx/volume";
import { SCENES } from "../src/scene/scenes";
import { MAX_OBSTACLES, shapeFields } from "../src/scene/spec";

test("an emitter adds rate x time particles however finely the time is sliced", () => {
  const emit = new EmitAccumulator();
  let total = 0;
  for (let i = 0; i < 6000; i++) total += emit.take(2600, 1 / 2400);
  expect(Math.abs(total - 6500)).toBeLessThanOrEqual(1);
});

test("the paddle starts at rest at the margin and its speed is the derivative of its travel", () => {
  const cell = 0.1;
  const unit = secondsPerUnit(1 / 60, 4, 1);
  const start = paddle(0, 0.55, 4.2, cell, unit, 2);
  expect(start).toEqual({ x: 2, v: 0 });
  const t = 1.3;
  const h = 1e-4;
  const slope = (paddle(t + h, 0.55, 4.2, cell, unit, 2).x - paddle(t - h, 0.55, 4.2, cell, unit, 2).x) / (2 * h);
  expect(paddle(t, 0.55, 4.2, cell, unit, 2).v).toBeCloseTo(slope * unit, 3);
  expect(Math.max(...Array.from({ length: 100 }, (_, i) => paddle(i * 0.05, 0.55, 4.2, cell, unit, 2).x))).toBeCloseTo(
    2 + 0.55 / cell,
    1,
  );
  expect(speedCells(1, cell, unit)).toBeCloseTo(unit / cell, 9);
});

test("volume overrides leave the defaults and the scene untouched", () => {
  const base = defaultVolume();
  const overrides = { fog: { density: 0.02 }, bloom: { tint: [1, 0.5, 0.5] as [number, number, number] } };
  const out = withOverrides(base, overrides);
  expect(out.fog.density).toBe(0.02);
  expect(out.fog.albedo).toEqual(base.fog.albedo);
  out.bloom.tint[0] = 9;
  expect(overrides.bloom.tint[0]).toBe(1);
  expect(base.fog.density).toBe(defaultVolume().fog.density);
});

test("every scene override and settings field names a real Volume parameter within its slider range", () => {
  const defaults = defaultVolume();
  const known = (component: string, key: string) =>
    component in defaults && key in (defaults[component as keyof Volume] as object);
  for (const component of VOLUME_SCHEMA) {
    for (const param of component.params) expect(known(component.id, param.key)).toBe(true);
  }
  for (const scene of Object.values(SCENES)) {
    for (const [component, values] of Object.entries(scene.volume)) {
      for (const [key, value] of Object.entries(values as object)) {
        expect(`${scene.id}.${component}.${key}: ${known(component, key)}`).toBe(
          `${scene.id}.${component}.${key}: true`,
        );
        const param = VOLUME_SCHEMA.find((c) => c.id === component)?.params.find((p) => p.key === key);
        if (param?.kind === "number" && typeof value === "number") {
          expect(value).toBeGreaterThanOrEqual(param.min ?? -Infinity);
          expect(value).toBeLessThanOrEqual(param.max ?? Infinity);
        }
      }
    }
  }
});

test("the scene shape packs no more obstacles than the shader holds", () => {
  const obstacles = Array.from({ length: 12 }, () => ({ centre: [0, 0, 0] as [number, number, number], radius: 1 }));
  const f = shapeFields(SCENES.water.terrain, 0, { min: [0, 0, 0], max: [1, 1, 1] }, obstacles);
  expect(f.obstacles.length).toBe(MAX_OBSTACLES * 4);
  expect(f.counts[1]).toBe(MAX_OBSTACLES);
});
