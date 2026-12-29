import { describe, expect, it } from "vitest";
import { bracket, formatDate, parseDate, tileUrl } from "../src/times";

const first = parseDate("2026-12-29 22:00:00 UTC");
const hours = (n: number) => first + n * 3600_000;

describe("dates", () => {
  it("reads and writes UTC", () => {
    expect(new Date(first).toISOString()).toBe("2026-12-29T22:00:00.000Z");
    expect(formatDate(hours(3))).toBe("20261230_01");
    expect(() => parseDate("tomorrow")).toThrow("unexpected date");
  });
});

describe("tileUrl", () => {
  it("adds the date to a template without one and keeps the hour in the path", () => {
    expect(tileUrl("https://w/raster/icon/{z}/{x}/{y}.0.png?api_key=k&time=1", first, hours(3), 6, 35, 22)).toBe(
      "https://w/raster/icon/6/35/22.3.png?api_key=k&time=1&date=20261230_01",
    );
  });

  it("replaces the date of a template that has one", () => {
    expect(tileUrl("https://w/raster/icon/{z}/{x}/{y}.0.png?api_key=k&date=20261229_22&time=1", first, hours(12), 3, 4, 2)).toBe(
      "https://w/raster/icon/3/4/2.12.png?api_key=k&date=20261230_10&time=1",
    );
  });
});

describe("bracket", () => {
  const steps = [hours(0), hours(1), hours(4)];

  it("finds the steps around a time, also when they are not evenly spaced", () => {
    expect(bracket(steps, hours(1))).toEqual({ a: hours(1), b: hours(4), mix: 0 });
    expect(bracket(steps, hours(2.5))).toEqual({ a: hours(1), b: hours(4), mix: 0.5 });
  });

  it("stays at the ends", () => {
    expect(bracket(steps, hours(-5))).toEqual({ a: hours(0), b: hours(0), mix: 0 });
    expect(bracket(steps, hours(99))).toEqual({ a: hours(4), b: hours(4), mix: 0 });
  });
});
