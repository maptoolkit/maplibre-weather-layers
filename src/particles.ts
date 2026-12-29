import { TILE_SIZE, windVector } from "./decode";
import type { Grid, TileRange } from "./Field";

/** Eastward and northward wind for every packed direction and speed, `[direction * 32 + speed]`. */
const WIND = Array.from({ length: 32 * 32 }, (_, i) => windVector(i & 31, (i >> 5) * 11.25));

/**
 * The wind in m/s at a pixel position of a grid, from the four pixels around it. `false` where there is no data.
 * Writes eastward and northward part into `out`.
 */
export function sampleWind({ data }: Pick<Grid, "data">, { nx, ny }: Pick<TileRange, "nx" | "ny">, px: number, py: number, out: number[]): boolean {
  const width = nx * TILE_SIZE;
  const height = ny * TILE_SIZE;
  const x0 = Math.floor(px - 0.5);
  const y0 = Math.floor(py - 0.5);
  const fx = px - 0.5 - x0;
  const fy = py - 0.5 - y0;
  let u = 0;
  let v = 0;
  let sum = 0;
  for (let i = 0; i < 4; i++) {
    const x = Math.max(0, Math.min(width - 1, x0 + (i & 1)));
    const y = Math.max(0, Math.min(height - 1, y0 + (i >> 1)));
    const p = (y * width + x) * 4;
    const r = data[p];
    const g = data[p + 1];
    const b = data[p + 2];
    if (!(r | g | b | data[p + 3])) continue;
    const weight = (i & 1 ? fx : 1 - fx) * (i >> 1 ? fy : 1 - fy);
    // speed: bits 12 to 16, direction: bits 22 to 26
    const wind = WIND[((((r & 7) << 2) | (g >> 6)) << 5) | ((g & 1) << 4) | (b >> 4)];
    u += wind[0] * weight;
    v += wind[1] * weight;
    sum += weight;
  }
  if (sum < 0.5) return false;
  out[0] = u / sum;
  out[1] = v / sum;
  return true;
}

/** Part of the mercator world; north is smaller than south. */
export interface Box {
  west: number;
  north: number;
  east: number;
  south: number;
}

/**
 * Moves particles with the wind and remembers their last positions.
 *
 * Positions are Web Mercator from 0 to 1, so that a trail stays in its place while the map moves. `rows` is a ring of
 * `length` rows with `count` particles each: x, y, speed in m/s, and the number of the particle's life. A particle
 * that starts anew leaves its old trail behind, which then fades like any other.
 */
export class Particles {
  readonly rows: Float32Array;
  /** The row with the current positions. */
  head = 0;
  private readonly left: Float32Array;
  private life = 0;

  constructor(
    readonly count: number,
    readonly length: number,
    private readonly random: () => number = Math.random,
  ) {
    this.rows = new Float32Array(count * length * 4).fill(-1);
    this.left = new Float32Array(count);
  }

  reset(): void {
    this.rows.fill(-1);
    this.left.fill(0);
  }

  /** Starts a new row; the last one becomes part of the trails. */
  push(): void {
    const from = this.head * this.count * 4;
    this.head = (this.head + 1) % this.length;
    this.rows.copyWithin(this.head * this.count * 4, from, from + this.count * 4);
  }

  /**
   * Moves the current positions by `seconds`; `scale` is mercator units per second at 1 m/s. Only the first `active`
   * particles start anew, the others run out.
   */
  move(seconds: number, scale: number, box: Box, wind: (x: number, y: number, out: number[]) => boolean, active = this.count): void {
    const { rows, count, left, random } = this;
    const out = [0, 0];
    for (let i = 0; i < count; i++) {
      const p = (this.head * count + i) * 4;
      let x = rows[p];
      let y = rows[p + 1];
      left[i] -= seconds;
      if (left[i] <= 0 || x < box.west || x > box.east || y < box.north || y > box.south || !wind(x, y, out)) {
        x = box.west + random() * (box.east - box.west);
        y = box.north + random() * (box.south - box.north);
        const found = i < active && wind(x, y, out);
        this.life = (this.life + 1) % 1e6;
        left[i] = found ? 1.5 + random() * 4 : 0;
        rows[p + 3] = found ? this.life : -1;
      } else {
        x += out[0] * scale * seconds;
        y -= out[1] * scale * seconds;
      }
      rows[p] = x;
      rows[p + 1] = y;
      rows[p + 2] = Math.hypot(out[0], out[1]);
    }
  }
}
