import type { Map as MapLibreMap } from "maplibre-gl";
import { TILE_SIZE, blendValues, decodePixel, decodePng, type WeatherValues } from "./decode";
import { Field, MAX_ZOOM, mercatorX, mercatorY } from "./Field";
import { MAX_AGE, bracket, fetchOk, loadTimes, type TileTimes } from "./times";

/** About 100 MB. Tiles that had to go come back out of the HTTP cache of the browser. */
const MAX_TILES = 400;

export interface WeatherDataOptions {
  apiKey: string;
  /** Default `https://weather.maptoolkit.net` */
  baseUrl?: string;
  /** Default `icon` */
  model?: string;
  /** The time to show first. Default: now */
  time?: Date;
}

export interface WeatherEvents {
  /** `setTime` was called. */
  change: Date;
  /** The layers of a map show new data. */
  load: Date;
  error: Error;
}

type Listener<T> = (value: T) => void;

/** Loads the weather tiles and holds the time that all layers show. */
export class WeatherData {
  private readonly options: { apiKey: string; baseUrl: string; model: string };
  private time: number;
  private times?: Promise<TileTimes>;
  private timesLoaded = 0;
  private queue: Promise<unknown> = Promise.resolve();
  private readonly tiles = new Map<string, Promise<Uint8Array>>();
  private readonly fields = new Map<MapLibreMap, Field>();
  private readonly listeners: { [K in keyof WeatherEvents]: Set<Listener<WeatherEvents[K]>> } = { change: new Set(), load: new Set(), error: new Set() };

  constructor({ apiKey, baseUrl = "https://weather.maptoolkit.net", model = "icon", time = new Date() }: WeatherDataOptions) {
    if (!apiKey) throw new Error("WeatherData needs an apiKey");
    this.options = { apiKey, baseUrl: baseUrl.replace(/\/$/, ""), model };
    this.time = toTime(time);
  }

  /** The points in time the API has data for. */
  async getTimes(): Promise<Date[]> {
    return (await this.loadTimes()).steps.map((t) => new Date(t));
  }

  getTime(): Date {
    return new Date(this.time);
  }

  /** Shows this time in all layers. Between two steps the values are blended, outside of them the nearest step is shown. */
  setTime(date: Date): this {
    this.time = toTime(date);
    this.emit("change", this.getTime());
    for (const field of this.fields.values()) field.update();
    return this;
  }

  /**
   * Loads the tiles of all steps from `from` to `to` for what the maps show now, so that an animation over this time
   * does not wait. Resolves when they are there.
   */
  async preload(from: Date, to: Date): Promise<void> {
    await Promise.all([...this.fields.values()].map((field) => field.preload(toTime(from), toTime(to))));
  }

  /** All values at a place for the current time, or for `date`. `null` where there is no data. */
  async getValues(lngLat: [number, number] | { lng: number; lat: number }, date: Date = this.getTime()): Promise<WeatherValues | null> {
    const [lng, lat] = Array.isArray(lngLat) ? lngLat : [lngLat.lng, lngLat.lat];
    const time = toTime(date);
    const times = await this.loadTimes();
    const [west, south, east, north] = times.bounds;
    if (!(lng >= west && lng < east && lat > south && lat <= north)) return null;
    const { a, b, mix } = bracket(times.steps, time);
    const x = mercatorX(lng) * 2 ** MAX_ZOOM;
    const y = mercatorY(lat) * 2 ** MAX_ZOOM;
    const read = async (step: number) => {
      const tile = await this.loadTile(times, step, MAX_ZOOM, Math.floor(x), Math.floor(y));
      const i = (Math.floor((y % 1) * TILE_SIZE) * TILE_SIZE + Math.floor((x % 1) * TILE_SIZE)) * 4;
      return decodePixel(tile[i], tile[i + 1], tile[i + 2], tile[i + 3]);
    };
    const [va, vb] = await Promise.all([read(a), read(b)]);
    return blendValues(va, vb, mix);
  }

  on<K extends keyof WeatherEvents>(type: K, listener: Listener<WeatherEvents[K]>): this {
    this.listeners[type].add(listener);
    return this;
  }

  off<K extends keyof WeatherEvents>(type: K, listener: Listener<WeatherEvents[K]>): this {
    this.listeners[type].delete(listener);
    return this;
  }

  /** @internal */
  emit<K extends keyof WeatherEvents>(type: K, value: WeatherEvents[K]): void {
    if (type === "error" && !this.listeners.error.size) console.error(value);
    for (const listener of [...this.listeners[type]]) listener(value);
  }

  /** @internal The hours that exist and their URLs; asked for again after a while, as the API counts hours from now. */
  loadTimes(): Promise<TileTimes> {
    if (!this.times || Date.now() - this.timesLoaded > MAX_AGE) {
      const { baseUrl, model, apiKey } = this.options;
      const previous = this.times;
      const next = loadTimes(baseUrl, model, apiKey);
      this.times = next;
      this.timesLoaded = Date.now();
      // a failed refresh keeps the old hours until the next try; a failed first load is tried again on the next call
      next.catch(() => {
        if (this.times === next) this.times = previous;
      });
    }
    return this.times;
  }

  /** @internal The raw bytes of a tile. */
  loadTile(times: TileTimes, step: number, z: number, x: number, y: number): Promise<Uint8Array> {
    const url = times.tileUrl(step, z, x, y);
    const cached = this.tiles.get(url);
    if (cached) {
      this.tiles.delete(url); // a Map iterates in insertion order: first = least recently used
      this.tiles.set(url, cached);
      return cached;
    }
    const tile = (async () => {
      const file = await (await fetchOk(url, `tile ${z}/${x}/${y}`)).arrayBuffer();
      const png = await this.inTurn(() => decodePng(file));
      if (png.width !== TILE_SIZE || png.height !== TILE_SIZE) throw new Error("Weather API: unexpected tile size");
      return png.data;
    })();
    tile.catch(() => this.tiles.delete(url));
    this.tiles.set(url, tile);
    for (const oldest of this.tiles.keys()) {
      if (this.tiles.size <= MAX_TILES) break;
      this.tiles.delete(oldest);
    }
    return tile;
  }

  /**
   * One tile at a time, with a pause after each: decoding takes a few ms, and the tiles of a view arrive together.
   * Without the pauses the map stops for all of them.
   */
  private inTurn<T>(task: () => Promise<T>): Promise<T> {
    const result = this.queue.then(task);
    const pause = () => new Promise<void>((resolve) => setTimeout(resolve));
    this.queue = result.then(pause, pause);
    return result;
  }

  /** @internal The data in view of a map, shared by its layers. */
  acquireField(map: MapLibreMap): Field {
    let field = this.fields.get(map);
    if (!field) this.fields.set(map, (field = new Field(this, map)));
    field.users++;
    return field;
  }

  /** @internal */
  releaseField(map: MapLibreMap, gl: WebGL2RenderingContext): void {
    const field = this.fields.get(map);
    if (field && --field.users === 0) {
      field.remove(gl);
      this.fields.delete(map);
    }
  }
}

function toTime(date: Date): number {
  const time = date.getTime();
  if (Number.isNaN(time)) throw new Error("WeatherData: invalid date");
  return time;
}
