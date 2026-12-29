import type { Map as MapLibreMap } from "maplibre-gl";
import { TILE_SIZE, blendValues, decodePixel, type WeatherValues } from "./decode";
import { setSampling } from "./gl";
import { bracket, type TileTimes } from "./times";
import type { WeatherData } from "./WeatherData";

/** Data tiles end here: their pixels are about as large as the data's own grid of 0.02°. */
export const MAX_ZOOM = 6;
const MAX_GRIDS = 4;
const MOVE_INTERVAL = 250;

/** A block of data tiles: zoom, first tile, number of tiles. */
export interface TileRange {
  z: number;
  x: number;
  y: number;
  nx: number;
  ny: number;
}

/** The tiles of a range at one step in one piece, so that sampling needs no tile borders. */
export interface Grid {
  key: string;
  data: Uint8Array;
  texture?: WebGLTexture;
}

/** What the layers draw: a range at the two steps around the time. */
export interface Frame {
  range: TileRange;
  stepA: number;
  stepB: number;
  a: Grid;
  b: Grid;
}

/** Web Mercator, 0 (west) to 1 (east). */
export function mercatorX(lng: number): number {
  return (lng + 180) / 360;
}

/** Web Mercator, 0 (north) to 1 (south). */
export function mercatorY(lat: number): number {
  const sin = Math.sin((lat * Math.PI) / 180);
  return 0.5 - Math.log((1 + sin) / (1 - sin)) / (4 * Math.PI);
}

/** The tiles that cover `view` (west, south, east, north), limited to the data. `null` if the data is out of view. */
export function tileRange(view: number[], bounds: number[], zoom: number, minzoom: number): TileRange | null {
  const west = Math.max(view[0], bounds[0]);
  const south = Math.max(view[1], bounds[1]);
  const east = Math.min(view[2], bounds[2]);
  const north = Math.min(view[3], bounds[3]);
  if (west >= east || south >= north) return null;
  // a map zoom counts tiles of 512 pixels, the data tiles have 256
  const z = Math.max(minzoom, Math.min(MAX_ZOOM, Math.round(zoom + 1)));
  const n = 2 ** z;
  const x = Math.floor(mercatorX(west) * n);
  const y = Math.floor(mercatorY(north) * n);
  return { z, x, y, nx: Math.ceil(mercatorX(east) * n) - x, ny: Math.ceil(mercatorY(south) * n) - y };
}

const covers = (outer: TileRange, inner: TileRange) =>
  outer.z === inner.z && outer.x <= inner.x && outer.y <= inner.y && outer.x + outer.nx >= inner.x + inner.nx && outer.y + outer.ny >= inner.y + inner.ny;

const tilesOf = ({ x, y, nx, ny }: TileRange) => Array.from({ length: nx * ny }, (_, i) => ({ x: x + (i % nx), y: y + Math.floor(i / nx) }));

/** Keeps the data for the view of one map: loads tiles as the map moves and the time changes, and hands out the last complete frame. */
export class Field {
  users = 0;
  frame?: Frame;
  private times?: TileTimes;
  private readonly grids = new Map<string, Grid>();
  private readonly garbage: WebGLTexture[] = [];
  private sequence = 0;
  private shown = 0;
  private requested = "";
  private moveTimer?: ReturnType<typeof setTimeout>;
  private readonly onMove = () => {
    this.moveTimer ??= setTimeout(() => {
      this.moveTimer = undefined;
      this.update();
    }, MOVE_INTERVAL);
  };

  constructor(
    private readonly weather: WeatherData,
    private readonly map: MapLibreMap,
  ) {
    map.on("move", this.onMove);
    map.on("resize", this.onMove);
    this.update();
  }

  /** How far the time of the weather is between the two steps of the frame. */
  mix(): number {
    if (!this.frame || this.frame.stepA === this.frame.stepB) return 0;
    const { stepA, stepB } = this.frame;
    return Math.max(0, Math.min(1, (this.weather.getTime().getTime() - stepA) / (stepB - stepA)));
  }

  /** The values of the frame at a place, `null` outside of it and where there is no data. */
  values(lng: number, lat: number): WeatherValues | null {
    if (!this.frame) return null;
    const { range, a, b } = this.frame;
    const n = 2 ** range.z;
    const x = Math.floor((mercatorX(lng) * n - range.x) * TILE_SIZE);
    const y = Math.floor((mercatorY(lat) * n - range.y) * TILE_SIZE);
    if (!(x >= 0 && y >= 0 && x < range.nx * TILE_SIZE && y < range.ny * TILE_SIZE)) return null;
    const i = (y * range.nx * TILE_SIZE + x) * 4;
    const read = ({ data }: Grid) => decodePixel(data[i], data[i + 1], data[i + 2], data[i + 3]);
    return blendValues(read(a), read(b), this.mix());
  }

  /** Loads what the view and the time need, if it is not there already. */
  update(): void {
    this.load().catch((error) => this.weather.emit("error", error));
    this.map.triggerRepaint();
  }

  /** The tiles the view needs. A range that still covers it stays, unless it holds much more than that. */
  private range(times: TileTimes): TileRange | null {
    const b = this.map.getBounds();
    const needed = tileRange([b.getWest(), b.getSouth(), b.getEast(), b.getNorth()], times.bounds, this.map.getZoom(), times.minzoom);
    const old = this.frame?.range;
    return needed && old && covers(old, needed) && old.nx * old.ny <= 2 * needed.nx * needed.ny + 8 ? old : needed;
  }

  async preload(from: number, to: number): Promise<void> {
    const times = await this.weather.loadTimes();
    const range = this.range(times);
    if (!range) return;
    const [first, last] = [bracket(times.steps, from).a, bracket(times.steps, to).b];
    // one step after the other: the first ones are needed first
    for (const step of times.steps.filter((s) => s >= first && s <= last)) {
      await Promise.all(tilesOf(range).map(({ x, y }) => this.weather.loadTile(times, step, range.z, x, y)));
    }
  }

  private async load(): Promise<void> {
    const times = await this.weather.loadTimes();
    if (!this.users) return;
    if (times !== this.times) {
      // new hours: a step may have newer data now
      this.times = times;
      this.requested = "";
      for (const grid of this.grids.values()) if (grid !== this.frame?.a && grid !== this.frame?.b) this.drop(grid);
      this.grids.clear();
    }
    const range = this.range(times);
    if (!range) return;

    const step = bracket(times.steps, this.weather.getTime().getTime());
    const keyOf = (s: number) => `${range.z}/${range.x}/${range.y}/${range.nx}/${range.ny}/${s}`;
    const request = `${keyOf(step.a)}|${step.b}`;
    if (request === this.requested) return;
    this.requested = request;

    const sequence = ++this.sequence;
    const gridA = this.loadGrid(times, range, step.a, keyOf(step.a));
    const [a, later] = await Promise.all([gridA, step.b === step.a ? gridA : this.loadGrid(times, range, step.b, keyOf(step.b))]);
    // a later request may have finished first
    if (!this.users || sequence < this.shown) return;
    this.shown = sequence;
    const before = this.frame;
    this.frame = { range, stepA: step.a, stepB: step.b, a, b: later };
    this.keep(a);
    this.keep(later);
    for (const grid of [before?.a, before?.b]) if (grid && grid !== a && grid !== later && this.grids.get(grid.key) !== grid) this.drop(grid);
    this.map.triggerRepaint();
    this.weather.emit("load", this.weather.getTime());

    // the step after these, so that a time that moves on finds it loaded
    const next = times.steps[times.steps.indexOf(step.b) + 1];
    if (next !== undefined && sequence === this.sequence) {
      for (const { x, y } of tilesOf(range)) this.weather.loadTile(times, next, range.z, x, y).catch(() => {});
    }
  }

  private keep(grid: Grid): void {
    this.grids.delete(grid.key);
    this.grids.set(grid.key, grid);
    for (const oldest of [...this.grids.values()]) {
      if (this.grids.size <= MAX_GRIDS) break;
      this.grids.delete(oldest.key);
      if (oldest !== this.frame?.a && oldest !== this.frame?.b) this.drop(oldest);
    }
  }

  private drop(grid: Grid): void {
    // textures are deleted while drawing, where the GL state is ours
    if (grid.texture) this.garbage.push(grid.texture);
    grid.texture = undefined;
  }

  private async loadGrid(times: TileTimes, range: TileRange, step: number, key: string): Promise<Grid> {
    const existing = this.grids.get(key);
    if (existing) return existing;
    const stride = range.nx * TILE_SIZE * 4;
    const data = new Uint8Array(stride * range.ny * TILE_SIZE);
    let error: Error | undefined;
    await Promise.all(
      tilesOf(range).map(async ({ x, y }) => {
        try {
          const tile = await this.weather.loadTile(times, step, range.z, x, y);
          const start = (y - range.y) * TILE_SIZE * stride + (x - range.x) * TILE_SIZE * 4;
          for (let row = 0; row < TILE_SIZE; row++) data.set(tile.subarray(row * TILE_SIZE * 4, (row + 1) * TILE_SIZE * 4), start + row * stride);
        } catch (e) {
          error = e as Error; // the tile stays empty, the others are shown
        }
      }),
    );
    // a grid with a hole is shown, but asked for again with the next move or time
    if (error) {
      this.requested = "";
      this.weather.emit("error", error);
      return { key: `${key}/incomplete`, data };
    }
    return { key, data };
  }

  /** The raw bytes of a grid as an integer texture. Only call this while drawing. */
  texture(gl: WebGL2RenderingContext, grid: Grid, { nx, ny }: TileRange): WebGLTexture {
    for (const texture of this.garbage.splice(0)) gl.deleteTexture(texture);
    if (!grid.texture) {
      grid.texture = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, grid.texture);
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
      gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
      setSampling(gl, gl.NEAREST);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8UI, nx * TILE_SIZE, ny * TILE_SIZE, 0, gl.RGBA_INTEGER, gl.UNSIGNED_BYTE, grid.data);
    }
    return grid.texture;
  }

  remove(gl: WebGL2RenderingContext): void {
    clearTimeout(this.moveTimer);
    this.map.off("move", this.onMove);
    this.map.off("resize", this.onMove);
    for (const grid of [...this.grids.values(), this.frame?.a, this.frame?.b]) if (grid) this.drop(grid);
    for (const texture of this.garbage.splice(0)) gl.deleteTexture(texture);
    this.grids.clear();
    this.frame = undefined;
  }
}
