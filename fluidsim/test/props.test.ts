import { expect, test } from "bun:test";
import { buildPropMesh, INSTANCE_FLOATS, PROP_KINDS, scatterProps, VERTEX_FLOATS } from "../src/scene/props";
import { SCENES } from "../src/scene/scenes";

test("every prop kind is whole triangles with finite positions and unit normals", () => {
  const mesh = buildPropMesh();
  for (const kind of PROP_KINDS) {
    const { first, count } = mesh.ranges[kind];
    expect(count).toBeGreaterThan(0);
    expect(count % 3).toBe(0);
    for (let v = first; v < first + count; v++) {
      const o = v * VERTEX_FLOATS;
      const [x, y, z, , nx, ny, nz] = mesh.vertices.subarray(o, o + 7);
      expect(Number.isFinite(x! + y! + z!)).toBe(true);
      expect(Math.hypot(nx!, ny!, nz!)).toBeCloseTo(1, 3);
    }
  }
  expect(mesh.vertices.length).toBe((mesh.ranges.column.first + mesh.ranges.column.count) * VERTEX_FLOATS);
});

test("scattered props are grouped by kind so each kind draws as one contiguous range", () => {
  for (const spec of Object.values(SCENES)) {
    const props = scatterProps(spec.props, spec.terrain.seed);
    let next = 0;
    for (const kind of PROP_KINDS) {
      const { first, count } = props.ranges[kind];
      expect(first).toBe(next);
      const wanted = spec.props.filter((c) => c.kind === kind).reduce((n, c) => n + c.count, 0);
      expect(count).toBe(wanted);
      next += count;
    }
    expect(props.data.length).toBe(next * INSTANCE_FLOATS);
    expect(scatterProps(spec.props, spec.terrain.seed).data).toEqual(props.data);
  }
});
