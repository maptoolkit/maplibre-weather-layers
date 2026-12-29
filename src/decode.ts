/** The size of a data tile in pixels. */
export const TILE_SIZE = 256;

/** The values of one place at one time. */
export interface WeatherValues {
  /** °C, full degrees from -63 to 63 */
  temperature: number;
  /** mm/h, one of 32 classes up to 50 */
  precipitation: number;
  /** m/s, 31 stands for everything above 30 */
  wind_speed: number;
  /** m/s, 31 stands for everything above 30 */
  wind_gusts: number;
  /** degrees the wind comes from (0 = north, 90 = east), in steps of 11.25 */
  wind_direction: number;
  /** weather code as in the Weather API docs */
  weather_code: number;
}

export type WeatherParameter = keyof WeatherValues;

/** mm/h for each of the 32 precipitation classes. */
export const PRECIPITATION = [0, 0.3, 0.6, 1, 1.2, 1.5, 1.7, 2, 2.3, 2.6, 3, 3.3, 3.6, 4, 4.5, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 20, 25, 30, 35, 40, 45, 50];

/** The weather code for each packed code; the packed codes 28 to 31 are not used. */
export const WEATHER_CODES = [0, 1, 2, 3, 4, 45, 48, 51, 53, 55, 56, 57, 61, 63, 65, 66, 67, 71, 73, 75, 77, 80, 81, 82, 85, 86, 95, 96];

/**
 * Reads the values out of the four bytes of a pixel, `null` for "no data".
 * 32 bits: 5 weather code, 5 wind direction, 5 gusts, 5 wind speed, 5 precipitation, 7 temperature.
 */
export function decodePixel(r: number, g: number, b: number, a: number): WeatherValues | null {
  const v = ((r << 24) | (g << 16) | (b << 8) | a) >>> 0;
  if (v === 0) return null;
  const code = v >>> 27;
  return {
    temperature: (v & 127) - 64,
    precipitation: PRECIPITATION[(v >>> 7) & 31],
    wind_speed: (v >>> 12) & 31,
    wind_gusts: (v >>> 17) & 31,
    wind_direction: ((v >>> 22) & 31) * 11.25,
    weather_code: WEATHER_CODES[code] ?? code,
  };
}

/** Eastward and northward part of a wind that comes from `direction`. */
export function windVector(speed: number, direction: number): [number, number] {
  const rad = (direction * Math.PI) / 180;
  return [-Math.sin(rad) * speed, -Math.cos(rad) * speed];
}

/** The values at a share `mix` (0 to 1) of the way from `a` to `b`; the weather code is the one of the nearer time. */
export function blendValues(a: WeatherValues | null, b: WeatherValues | null, mix: number): WeatherValues | null {
  if (!a || mix >= 1) return b ?? a;
  if (!b || mix <= 0) return a;
  const lerp = (p: WeatherParameter) => a[p] + (b[p] - a[p]) * mix;
  const [ua, va] = windVector(a.wind_speed, a.wind_direction);
  const [ub, vb] = windVector(b.wind_speed, b.wind_direction);
  const u = ua + (ub - ua) * mix;
  const v = va + (vb - va) * mix;
  const still = Math.hypot(u, v) < 1e-6;
  return {
    temperature: lerp("temperature"),
    precipitation: lerp("precipitation"),
    wind_speed: lerp("wind_speed"),
    wind_gusts: lerp("wind_gusts"),
    wind_direction: still ? (mix < 0.5 ? a : b).wind_direction : ((Math.atan2(-u, -v) * 180) / Math.PI + 360) % 360,
    weather_code: (mix < 0.5 ? a : b).weather_code,
  };
}

async function inflate(data: Uint8Array): Promise<Uint8Array> {
  const stream = new Blob([data as BlobPart]).stream().pipeThrough(new DecompressionStream("deflate"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

/**
 * Decodes an 8 bit RGBA PNG into its raw bytes.
 *
 * The alpha channel of the tiles carries data. A browser multiplies it into the other channels on the way through
 * a 2D canvas, which destroys them, and `createImageBitmap` needs an option for that which depends on the browser.
 * So the PNG is read here: the same bytes everywhere.
 */
export async function decodePng(png: ArrayBuffer): Promise<{ width: number; height: number; data: Uint8Array }> {
  const bytes = new Uint8Array(png);
  const view = new DataView(png);
  if (bytes.length < 33 || view.getUint32(0) !== 0x89504e47) throw new Error("weather tile is not a PNG");
  const width = view.getUint32(16);
  const height = view.getUint32(20);
  if (bytes[24] !== 8 || bytes[25] !== 6 || bytes[28] !== 0) throw new Error("weather tile is not an 8 bit RGBA PNG");

  const parts: Uint8Array[] = [];
  for (let pos = 8; pos + 8 <= bytes.length;) {
    const length = view.getUint32(pos);
    const type = view.getUint32(pos + 4);
    if (type === 0x49444154) parts.push(bytes.subarray(pos + 8, pos + 8 + length)); // IDAT
    pos += length + 12;
  }
  const packed = new Uint8Array(parts.reduce((sum, p) => sum + p.length, 0));
  let offset = 0;
  for (const p of parts) {
    packed.set(p, offset);
    offset += p.length;
  }
  const raw = await inflate(packed);

  const stride = width * 4;
  if (raw.length < (stride + 1) * height) throw new Error("weather tile is incomplete");
  const data = new Uint8Array(stride * height);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1;
    const dst = y * stride;
    for (let i = 0; i < stride; i++) {
      const left = i >= 4 ? data[dst + i - 4] : 0;
      const up = y ? data[dst + i - stride] : 0;
      let predicted = 0;
      if (filter === 1) predicted = left;
      else if (filter === 2) predicted = up;
      else if (filter === 3) predicted = (left + up) >> 1;
      else if (filter === 4) {
        const corner = i >= 4 && y ? data[dst + i - stride - 4] : 0;
        const dl = Math.abs(up - corner);
        const du = Math.abs(left - corner);
        const dc = Math.abs(left + up - 2 * corner);
        predicted = dl <= du && dl <= dc ? left : du <= dc ? up : corner;
      }
      data[dst + i] = raw[src + i] + predicted;
    }
  }
  return { width, height, data };
}
