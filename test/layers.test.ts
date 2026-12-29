import { describe, expect, it } from "vitest";
import { DEFAULT_COLORS, LUT_SIZE, buildLut, parseColor } from "../src/colors";
import { TILE_SIZE, type WeatherParameter } from "../src/decode";
import { Field } from "../src/Field";
import { Particles, sampleWind } from "../src/particles";

describe("colors", () => {
  it("multiplies by alpha", () => {
    expect(parseColor("#fff")).toEqual([1, 1, 1, 1]);
    expect(parseColor("#ff000080")).toEqual([128 / 255, 0, 0, 128 / 255]);
    expect(() => parseColor("red")).toThrow("red");
  });

  it("has valid defaults for all values", () => {
    for (const parameter of Object.keys(DEFAULT_COLORS) as WeatherParameter[]) expect(buildLut(parameter, DEFAULT_COLORS[parameter]).data).toHaveLength(4096);
  });

  it("starts and ends with the outer colors, and has one pixel per weather code", () => {
    const { data, min, max } = buildLut("temperature", [
      [-10, "#0000ff"],
      [10, "#ff0000"],
    ]);
    expect([min, max]).toEqual([-10, 10]);
    expect([...data.subarray(0, 4)]).toEqual([0, 0, 255, 255]);
    expect([...data.subarray((LUT_SIZE - 1) * 4)]).toEqual([255, 0, 0, 255]);
    expect([...buildLut("weather_code", [[45, "#010203"]]).data.subarray(20, 24)]).toEqual([1, 2, 3, 255]); // 45 is packed as 5
  });
});

/** One tile with the same wind everywhere, `direction` in steps of 11.25° */
function grid(speed: number, direction: number) {
  const v = ((direction << 22) | (speed << 12) | 64) >>> 0;
  const data = new Uint8Array(TILE_SIZE * TILE_SIZE * 4);
  for (let i = 0; i < data.length; i += 4) data.set([v >>> 24, (v >>> 16) & 255, (v >>> 8) & 255, v & 255], i);
  return { data };
}

describe("sampleWind", () => {
  it("reads speed and direction out of the bytes", () => {
    const out = [0, 0];
    expect(sampleWind(grid(20, 24), { nx: 1, ny: 1 }, 10.3, 20.7, out)).toBe(true); // from 270°
    expect(out[0]).toBeCloseTo(20);
    expect(out[1]).toBeCloseTo(0);
    expect(sampleWind({ data: new Uint8Array(TILE_SIZE * TILE_SIZE * 4) }, { nx: 1, ny: 1 }, 10, 10, out)).toBe(false);
  });
});

describe("Field", () => {
  it("reads the shown values at a place, blended to the time", () => {
    const weather = { getTime: () => new Date(500), loadTimes: () => new Promise(() => {}), emit() {} };
    const map = { on() {}, off() {}, triggerRepaint() {} };
    const field = new Field(weather as never, map as never);
    expect(field.values(10, 50)).toBeNull(); // nothing is loaded
    const [a, b] = [grid(10, 24), grid(20, 24)].map((g, i) => ({ ...g, key: String(i) }));
    field.frame = { range: { z: 3, x: 4, y: 2, nx: 1, ny: 1 }, stepA: 0, stepB: 1000, a, b };
    expect(field.values(10, 50)).toMatchObject({ temperature: 0, wind_speed: 15, wind_direction: 270 });
    expect(field.values(-10, 50)).toBeNull(); // west of the tile
  });
});

describe("Particles", () => {
  const box = { west: 0.4, north: 0.3, east: 0.6, south: 0.5 };
  const north = (_x: number, _y: number, out: number[]) => {
    out[0] = 0;
    out[1] = 10; // blows to the north
    return true;
  };

  it("move with the wind and leave their last position in the trail", () => {
    const particles = new Particles(1, 4, () => 0.5);
    particles.move(0.01, 0.001, box, north); // starts in the middle of the box
    expect(particles.rows[0]).toBeCloseTo(0.5);
    particles.push();
    particles.move(1, 0.001, box, north);
    const [x, y, speed, life] = particles.rows.subarray(4, 8);
    expect([x, y, speed]).toEqual([expect.closeTo(0.5), expect.closeTo(0.39), 10]);
    expect(particles.rows[1]).toBeCloseTo(0.4);
    expect(particles.rows[3]).toBe(life);
  });

  it("run out above the active number", () => {
    const particles = new Particles(3, 4);
    particles.move(0.01, 0.001, box, north, 1);
    expect([3, 7, 11].map((i) => particles.rows[i] >= 0)).toEqual([true, false, false]);
  });

  it("start a new life outside of the box", () => {
    const particles = new Particles(1, 4, () => 0.5);
    particles.move(0.01, 0.001, box, north);
    particles.push();
    particles.move(1, 1, box, north); // far out
    particles.push();
    particles.move(0.01, 0.001, box, north);
    expect(particles.rows[9]).toBeCloseTo(0.4);
    expect(particles.rows[11]).not.toBe(particles.rows[7]);
  });
});
