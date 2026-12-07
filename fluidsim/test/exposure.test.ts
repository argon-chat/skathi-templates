import { expect, test } from "bun:test";
import { EXPOSURE_HISTOGRAM, histogramLog2Mean } from "../src/gfx/exposure";

const { bins, low, range } = EXPOSURE_HISTOGRAM;
const centre = (i: number) => low + ((i + 0.5) / bins) * range;

test("a histogram in one bin averages to that bin", () => {
  const counts = new Array<number>(bins).fill(0);
  counts[30] = 500;
  expect(histogramLog2Mean(counts)).toBeCloseTo(centre(30), 6);
});

test("the darkest 40% and brightest 10% do not move the exposure", () => {
  const counts = new Array<number>(bins).fill(0);
  counts[2] = 39;
  counts[40] = 50;
  counts[63] = 10;
  expect(histogramLog2Mean(counts)).toBeCloseTo(centre(40), 1);
});

test("an empty histogram measures nothing", () => {
  expect(histogramLog2Mean(new Array<number>(bins).fill(0))).toBeNull();
});
