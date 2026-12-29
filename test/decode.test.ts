import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { PRECIPITATION, blendValues, decodePixel, decodePng, windVector, type WeatherValues } from "../src/decode";

// tile.png is a tile of the Weather API. tile.json was made without this package: sharp decoded the PNG, and the
// functions of the weather service (weather.js) decoded the pixels.
const png = readFileSync(new URL("./fixtures/tile.png", import.meta.url));
const expected = JSON.parse(readFileSync(new URL("./fixtures/tile.json", import.meta.url), "utf8")) as {
  sha256: string;
  pixels: { index: number; values: WeatherValues | null }[];
};
const buffer = png.buffer.slice(png.byteOffset, png.byteOffset + png.length) as ArrayBuffer;

describe("decodePng", () => {
  it("reads the same bytes as sharp", async () => {
    const { width, height, data } = await decodePng(buffer);
    expect([width, height]).toEqual([256, 256]);
    expect(createHash("sha256").update(data).digest("hex")).toBe(expected.sha256);
  });

  it("rejects what is not a tile", async () => {
    await expect(decodePng(new TextEncoder().encode("Access denied!".repeat(5)).buffer as ArrayBuffer)).rejects.toThrow("not a PNG");
  });
});

describe("decodePixel", () => {
  it("reads the same values as the weather service", async () => {
    const { data } = await decodePng(buffer);
    for (const { index, values } of expected.pixels) {
      const [r, g, b, a] = data.subarray(index * 4, index * 4 + 4);
      expect(decodePixel(r, g, b, a)).toEqual(values);
    }
  });

  it("knows no data and the highest bits", () => {
    expect(decodePixel(0, 0, 0, 0)).toBeNull();
    // code 27, direction 31, gusts 31, speed 31, precipitation 31, temperature 127
    expect(decodePixel(0b11011111, 0b11111111, 0xff, 0xff)).toEqual({
      temperature: 63,
      precipitation: PRECIPITATION[31],
      wind_speed: 31,
      wind_gusts: 31,
      wind_direction: 348.75,
      weather_code: 96,
    });
  });
});

describe("blendValues", () => {
  const values = (over: Partial<WeatherValues>): WeatherValues => ({
    temperature: 0,
    precipitation: 0,
    wind_speed: 10,
    wind_gusts: 10,
    wind_direction: 0,
    weather_code: 0,
    ...over,
  });

  it("goes through north from north-west to north-east", () => {
    const blended = blendValues(values({ wind_direction: 337.5 }), values({ wind_direction: 22.5 }), 0.5)!;
    expect(Math.min(blended.wind_direction, 360 - blended.wind_direction)).toBeCloseTo(0);
  });

  it("blends numbers and takes the nearer weather code", () => {
    const a = values({ temperature: 2, weather_code: 3 });
    const b = values({ temperature: 6, weather_code: 61 });
    expect(blendValues(a, b, 0.25)).toMatchObject({ temperature: 3, weather_code: 3 });
    expect(blendValues(a, b, 0.75)).toMatchObject({ temperature: 5, weather_code: 61 });
  });

  it("takes the other side where one has no data", () => {
    expect(blendValues(null, values({}), 0.2)).toEqual(values({}));
    expect(blendValues(values({}), null, 0.8)).toEqual(values({}));
    expect(blendValues(null, null, 0.5)).toBeNull();
  });
});

describe("windVector", () => {
  it("points where the wind blows to", () => {
    const [u, v] = windVector(5, 270); // from the west
    expect(u).toBeCloseTo(5);
    expect(v).toBeCloseTo(0);
  });
});
