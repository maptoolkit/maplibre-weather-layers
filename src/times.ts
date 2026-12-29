/**
 * The only module that knows how a date becomes a tile URL.
 *
 * The path of a tile counts hours from "now": `.3.png` is three hours after `.0.png`, and `.0.png` moves on every hour.
 * The `date` parameter (`YYYYMMDD_HH`, UTC) names the hour itself and wins over the path. A server that does not know it
 * yet ignores it, so both are always set.
 */
export interface TileTimes {
  /** Valid times that exist, ascending, in ms. */
  steps: number[];
  /** `[west, south, east, north]` of the data. */
  bounds: [number, number, number, number];
  minzoom: number;
  tileUrl(step: number, z: number, x: number, y: number): string;
}

const HOUR = 3600_000;
/** How long the hour numbers are used before they are asked for again. */
export const MAX_AGE = 10 * 60_000;

/** `2026-12-29 08:00:00 UTC` as the API writes it. */
export function parseDate(date: string): number {
  const time = Date.parse(date.replace(" UTC", "Z").replace(" ", "T"));
  if (Number.isNaN(time)) throw new Error(`Weather API: unexpected date "${date}"`);
  return time;
}

/** `20261229_08` */
export function formatDate(time: number): string {
  return new Date(time).toISOString().slice(0, 13).replace(/-/g, "").replace("T", "_");
}

/** The URL of a tile for `step`, from the template in the TileJSON of the step `first`. */
export function tileUrl(template: string, first: number, step: number, z: number, x: number, y: number): string {
  const date = formatDate(step);
  const url = template
    .replace(/\{y\}\.\d+\.png/, `{y}.${Math.max(0, Math.round((step - first) / HOUR))}.png`)
    .replace("{z}", String(z))
    .replace("{x}", String(x))
    .replace("{y}", String(y));
  return /[?&]date=/.test(url) ? url.replace(/([?&]date=)[^&]*/, `$1${date}`) : `${url}${url.includes("?") ? "&" : "?"}date=${date}`;
}

/** Never puts the URL into the message: it contains the API key. */
export async function fetchOk(url: string, what: string): Promise<Response> {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Weather API: ${what} answered ${res.status}`);
  return res;
}

/** The TileJSON says which hour `.0.png` stands for, the point forecast lists the hours that exist. */
export async function loadTimes(baseUrl: string, model: string, apiKey: string): Promise<TileTimes> {
  const key = `api_key=${encodeURIComponent(apiKey)}`;
  const tilejson = await (await fetchOk(`${baseUrl}/raster/${model}.0.json?${key}`, "the TileJSON")).json();
  const [lng, lat] = tilejson.center;
  const forecast: { date: string }[] = await (await fetchOk(`${baseUrl}/forecast/${model}/?lng=${lng}&lat=${lat}&forecast=120&${key}`, "the forecast")).json();

  const first = parseDate((Object.values(tilejson.metadata) as { date: string }[])[0].date);
  const steps = [...new Set(forecast.map((f) => parseDate(f.date)))].filter((t) => t >= first).sort((a, b) => a - b);
  if (!steps.length) throw new Error("Weather API: no forecast hours");
  const template: string = tilejson.tiles[0];
  return {
    steps,
    bounds: tilejson.bounds,
    minzoom: tilejson.minzoom,
    tileUrl: (step, z, x, y) => tileUrl(template, first, step, z, x, y),
  };
}

/** The steps before and after `time` and how far `time` is between them (0 to 1). Outside of the steps the nearest one. */
export function bracket(steps: number[], time: number): { a: number; b: number; mix: number } {
  if (time <= steps[0]) return { a: steps[0], b: steps[0], mix: 0 };
  for (let i = 1; i < steps.length; i++) {
    if (time < steps[i]) return { a: steps[i - 1], b: steps[i], mix: (time - steps[i - 1]) / (steps[i] - steps[i - 1]) };
  }
  const last = steps[steps.length - 1];
  return { a: last, b: last, mix: 0 };
}
