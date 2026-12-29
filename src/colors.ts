import type { WeatherParameter } from "./decode";
import { WEATHER_CODES } from "./decode";

/** `[value, color]`, ascending by value. Colors are `#rgb`, `#rrggbb` or `#rrggbbaa`. For `weather_code` every code has its own color. */
export type ColorStops = [number, string][];

export const LUT_SIZE = 1024;

const WIND: ColorStops = [
  [0, "#e3f1f500"],
  [3, "#a9d9dd"],
  [5, "#6fc3a8"],
  [10, "#d9d650"],
  [15, "#f2933a"],
  [20, "#d94a3d"],
  [31, "#7a1f6b"],
];

export const DEFAULT_COLORS: Record<WeatherParameter, ColorStops> = {
  temperature: [
    [-30, "#5b2a86"],
    [-20, "#3b3fa8"],
    [-10, "#2f7fd1"],
    [-5, "#4fb0e6"],
    [0, "#a5dcf0"],
    [5, "#8fd19e"],
    [10, "#57b26a"],
    [15, "#c5d84f"],
    [20, "#fbd13c"],
    [25, "#f79a2e"],
    [30, "#e5532d"],
    [35, "#b71f35"],
    [40, "#6e1031"],
  ],
  precipitation: [
    [0, "#7cc4f000"],
    [0.1, "#7cc4f000"],
    [0.4, "#7cc4f0"],
    [1, "#4a9be0"],
    [2, "#2a6fd0"],
    [4, "#2447a6"],
    [7, "#4b2f9e"],
    [10, "#7d2ea0"],
    [20, "#c0308f"],
    [30, "#e8486b"],
    [50, "#ffb03b"],
  ],
  wind_speed: WIND,
  wind_gusts: WIND,
  // a full circle: 0 and 360 are both north
  wind_direction: [
    [0, "#3b7dd8"],
    [90, "#4cb87a"],
    [180, "#f0b93a"],
    [270, "#d9518c"],
    [360, "#3b7dd8"],
  ],
  weather_code: [
    [0, "#ffd45900"],
    [1, "#ffd45940"],
    [2, "#c9ced680"],
    [3, "#9aa3b0"],
    [4, "#9aa3b0"], // served by mistake for overcast with wind from due north
    [45, "#d8d3c4"],
    [48, "#c9c0a8"],
    [51, "#a9d8f2"],
    [53, "#8cc8ec"],
    [55, "#6fb6e4"],
    [56, "#a7b8ee"],
    [57, "#8f9fe4"],
    [61, "#5a9fe0"],
    [63, "#3478cc"],
    [65, "#1f51a3"],
    [66, "#8a7fdc"],
    [67, "#6a5cc4"],
    [71, "#f2f6ff"],
    [73, "#dfe8fb"],
    [75, "#c6d5f5"],
    [77, "#d3dcf0"],
    [80, "#4db6d6"],
    [81, "#2c93b8"],
    [82, "#176c8f"],
    [85, "#cfe3fa"],
    [86, "#b0cdf2"],
    [95, "#e0457b"],
    [96, "#b0205c"],
  ],
};

/** `[r, g, b, a]` from 0 to 1, colors multiplied by alpha as MapLibre blends them. */
export function parseColor(color: string): [number, number, number, number] {
  let hex = /^#([0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i.exec(color)?.[1];
  if (!hex) throw new Error(`weather layer: color "${color}" is not #rgb, #rrggbb or #rrggbbaa`);
  if (hex.length === 3) hex = [...hex].map((c) => c + c).join("");
  const [r, g, b, a = 1] = hex.match(/../g)!.map((h) => parseInt(h, 16) / 255);
  return [r * a, g * a, b * a, a];
}

export interface Lut {
  /** RGBA bytes, `LUT_SIZE` pixels */
  data: Uint8Array;
  /** The values of the first and the last pixel. */
  min: number;
  max: number;
}

/** The colors as one row of pixels: over the range of values, or for the weather code one pixel per packed code. */
export function buildLut(parameter: WeatherParameter, stops: ColorStops): Lut {
  if (!stops.length) throw new Error("weather layer: no colors");
  for (let i = 1; i < stops.length; i++) if (stops[i][0] <= stops[i - 1][0]) throw new Error("weather layer: colors must ascend by value");
  const colors = stops.map(([value, color]) => ({ value, color: parseColor(color) as number[] }));
  const data = new Uint8Array(LUT_SIZE * 4);
  const write = (i: number, color: number[]) => color.forEach((c, k) => (data[i * 4 + k] = Math.round(c * 255)));

  if (parameter === "weather_code") {
    WEATHER_CODES.forEach((code, i) => write(i, colors.find((c) => c.value === code)?.color ?? [0, 0, 0, 0]));
    return { data, min: 0, max: LUT_SIZE - 1 };
  }
  const min = colors[0].value;
  const max = colors.length > 1 ? colors[colors.length - 1].value : min + 1;
  for (let i = 0; i < LUT_SIZE; i++) {
    const value = min + ((max - min) * i) / (LUT_SIZE - 1);
    const next = colors.findIndex((c) => c.value >= value);
    if (next <= 0) {
      write(i, colors[next < 0 ? colors.length - 1 : 0].color);
      continue;
    }
    const [a, b] = [colors[next - 1], colors[next]];
    const t = (value - a.value) / (b.value - a.value);
    const mixed = a.color.map((c, k) => c + (b.color[k] - c) * t);
    write(i, mixed);
  }
  return { data, min, max };
}
