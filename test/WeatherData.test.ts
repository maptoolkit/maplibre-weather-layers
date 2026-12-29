import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { tileRange } from "../src/Field";
import { WeatherData } from "../src/WeatherData";

const png = readFileSync(new URL("./fixtures/tile.png", import.meta.url));
const bounds = [-23, 29, 62, 71];
let urls: string[];
let status: number;

beforeEach(() => {
  urls = [];
  status = 200;
  vi.stubGlobal("fetch", async (url: string) => {
    urls.push(url);
    if (status !== 200) return new Response("Access denied!", { status });
    if (url.includes(".png")) return new Response(png);
    if (url.includes("/forecast/")) {
      return Response.json([{ date: "2026-12-29 08:00:00 UTC" }, { date: "2026-12-29 09:00:00 UTC" }, { date: "2026-12-29 12:00:00 UTC" }]);
    }
    return Response.json({
      tiles: ["https://weather.test/raster/icon/{z}/{x}/{y}.0.png?api_key=secret&time=1"],
      metadata: { temperature: { date: "2026-12-29 08:00:00 UTC" } },
      center: [13, 44, 6],
      minzoom: 3,
      bounds,
    });
  });
});
afterEach(() => vi.unstubAllGlobals());

describe("WeatherData", () => {
  it("lists the times and asks for them once", async () => {
    const weather = new WeatherData({ apiKey: "secret" });
    const times = await weather.getTimes();
    expect(times.map((t) => t.toISOString().slice(11, 13))).toEqual(["08", "09", "12"]);
    await weather.getTimes();
    expect(urls).toHaveLength(2);
  });

  it("reads the values of a place from the tiles around the time", async () => {
    const weather = new WeatherData({ apiKey: "secret", time: new Date("2026-12-29T10:30:00Z") });
    const values = await weather.getValues([18, 48]);
    expect(Object.keys(values!)).toHaveLength(6);
    const tiles = urls.filter((u) => u.includes(".png"));
    expect(tiles.map((u) => u.match(/6\/35\/\d+\.\d+/)?.[0]).sort()).toEqual(["6/35/22.1", "6/35/22.4"]);
    expect(await weather.getValues([100, 48])).toBeNull();
  });

  it("tells about a new time and rejects an invalid one", () => {
    const weather = new WeatherData({ apiKey: "secret" });
    const change = vi.fn();
    weather.on("change", change).setTime(new Date("2026-12-29T09:00:00Z"));
    expect(change).toHaveBeenCalledWith(new Date("2026-12-29T09:00:00Z"));
    expect(() => weather.setTime(new Date("nonsense"))).toThrow("invalid date");
  });

  it("keeps the key out of errors and tries again", async () => {
    const weather = new WeatherData({ apiKey: "secret" });
    status = 403;
    const error = await weather.getTimes().catch((e: Error) => e);
    expect(String(error)).toContain("403");
    expect(String(error)).not.toContain("secret");
    status = 200;
    expect(await weather.getTimes()).toHaveLength(3);
  });
});

describe("tileRange", () => {
  it("limits the tiles to the data and the zoom to 6", () => {
    expect(tileRange([-180, -85, 180, 85], bounds, 2, 3)).toEqual({ z: 3, x: 3, y: 1, nx: 3, ny: 3 });
    expect(tileRange([16.3, 48.1, 16.5, 48.3], bounds, 12, 3)).toEqual({ z: 6, x: 34, y: 22, nx: 1, ny: 1 });
    expect(tileRange([100, 10, 120, 20], bounds, 5, 3)).toBeNull();
  });
});
