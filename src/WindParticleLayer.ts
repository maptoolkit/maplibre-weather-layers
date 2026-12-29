import type { CustomLayerInterface, CustomRenderMethodInput, Map as MapLibreMap } from "maplibre-gl";
import { parseColor } from "./colors";
import { TILE_SIZE } from "./decode";
import { mercatorX, mercatorY, type Field, type Frame } from "./Field";
import { Programs, bindTexture, setProjection } from "./gl";
import { Particles, sampleWind, type Box } from "./particles";
import type { WeatherData } from "./WeatherData";

/** Positions per trail and seconds between them. */
const TRAIL = 24;
const ROW_SECONDS = 1 / 30;
/** Pixels on the screen per second at a wind of 1 m/s. */
const PIXELS_PER_SECOND = 5;

const VERTEX = `
uniform highp sampler2D u_rows;
uniform int u_head;
uniform int u_count;
uniform float u_part; // how far the newest piece of the trails has grown, 0 to 1
uniform vec2 u_viewport;
uniform float u_width;
out float v_alpha;
out float v_side;

vec4 row(int particle, int age) {
  return texelFetch(u_rows, ivec2(particle, (u_head - age + ${TRAIL}) % ${TRAIL}), 0);
}

void main() {
  int particle = gl_InstanceID % u_count;
  int age = gl_InstanceID / u_count;
  int corner = gl_VertexID;
  bool isTail = corner == 2 || corner == 3 || corner == 5;
  float side = corner == 0 || corner == 2 || corner == 3 ? -1.0 : 1.0;
  vec4 front = row(particle, age);
  vec4 back = row(particle, age + 1);
  gl_Position = vec4(2.0, 2.0, 2.0, 1.0); // out of view
  v_alpha = 0.0;
  v_side = side;
  // the piece between two lives of a particle is not part of a trail
  if (front.w < 0.0 || front.w != back.w) return;
  vec4 a = projectTile(front.xy);
  vec4 b = projectTile(back.xy);
  if (a.w <= 0.0 || b.w <= 0.0) return;
  vec2 along = (a.xy / a.w - b.xy / b.w) * u_viewport;
  float size = length(along);
  if (size < 1e-4) return;
  vec2 across = vec2(-along.y, along.x) / size;
  vec4 end = isTail ? b : a;
  // one pixel more on both sides for the soft edge
  end.xy += across * side * (u_width + 2.0) / u_viewport * end.w;
  gl_Position = end;
  v_side = side * (u_width + 2.0) * 0.5;
  float trail = isTail ? float(age) + u_part : max(0.0, float(age) - 1.0 + u_part);
  v_alpha = max(0.0, 1.0 - trail / ${TRAIL - 1}.0) * clamp(0.35 + front.z / 8.0, 0.0, 1.0);
}`;

const FRAGMENT = `
uniform vec4 u_color;
uniform float u_width;
in float v_alpha;
in float v_side;
out vec4 fragColor;
void main() {
  fragColor = u_color * v_alpha * clamp(u_width * 0.5 + 0.5 - abs(v_side), 0.0, 1.0);
}`;

export interface WindParticleLayerOptions {
  id: string;
  weather: WeatherData;
  /** Number of particles on a map full of data, 1 to 4096, default 3000 */
  count?: number;
  /** Factor for the speed on the screen, default 1 */
  speed?: number;
  /** `#rgb`, `#rrggbb` or `#rrggbbaa`, default white */
  color?: string;
  /** Line width in pixels, default 1.5 */
  width?: number;
  /** `false` draws still trails. Default: moving, unless the user asked their system for reduced motion */
  animate?: boolean;
}

/** Particles that drift with the wind. Their speed on the screen depends on the wind, not on the zoom. */
export class WindParticleLayer implements CustomLayerInterface {
  readonly id: string;
  readonly type = "custom" as const;
  readonly renderingMode = "2d" as const;
  private readonly weather: WeatherData;
  private readonly animate: boolean;
  private particles!: Particles;
  private speed = 1;
  private color: number[];
  private readonly width: number;
  private map?: MapLibreMap;
  private field?: Field;
  private programs?: Programs;
  private vao: WebGLVertexArrayObject | null = null;
  private texture: WebGLTexture | null = null;
  private last = 0;
  private part = 0;
  private still = "";

  constructor({ id, weather, count = 3000, speed = 1, color = "#ffffff", width = 1.5, animate }: WindParticleLayerOptions) {
    this.id = id;
    this.weather = weather;
    this.color = parseColor(color);
    this.width = width;
    this.animate = animate ?? !globalThis.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    this.setCount(count);
    this.setSpeed(speed);
  }

  setCount(count: number): this {
    // the particles are one row of a texture, and 4096 pixels fit practically everywhere
    this.particles = new Particles(Math.max(1, Math.min(4096, Math.round(count))), TRAIL);
    this.still = "";
    this.map?.triggerRepaint();
    return this;
  }

  setSpeed(speed: number): this {
    this.speed = Math.max(0, speed);
    this.still = "";
    this.map?.triggerRepaint();
    return this;
  }

  setColor(color: string): this {
    this.color = parseColor(color);
    this.map?.triggerRepaint();
    return this;
  }

  onAdd(map: MapLibreMap, gl: WebGL2RenderingContext): void {
    this.map = map;
    this.field = this.weather.acquireField(map);
    this.programs = new Programs(gl, VERTEX, FRAGMENT);
    this.vao = gl.createVertexArray();
    this.texture = gl.createTexture();
    this.last = 0;
    this.still = "";
    this.particles.reset();
  }

  onRemove(map: MapLibreMap, gl: WebGL2RenderingContext): void {
    this.weather.releaseField(map, gl);
    this.programs?.remove();
    gl.deleteVertexArray(this.vao);
    gl.deleteTexture(this.texture);
    this.map = this.field = this.programs = undefined;
  }

  /** The part of the data in view, in mercator units. */
  private box({ range }: Frame, map: MapLibreMap): Box {
    const n = 2 ** range.z;
    const b = map.getBounds();
    return {
      west: Math.max(range.x / n, mercatorX(b.getWest())),
      north: Math.max(range.y / n, mercatorY(Math.min(85, b.getNorth()))),
      east: Math.min((range.x + range.nx) / n, mercatorX(b.getEast())),
      south: Math.min((range.y + range.ny) / n, mercatorY(Math.max(-85, b.getSouth()))),
    };
  }

  /** Moves the particles by `seconds`. */
  private step(frame: Frame, mix: number, map: MapLibreMap, seconds: number): void {
    const { range } = frame;
    const box = this.box(frame, map);
    if (box.west >= box.east || box.north >= box.south) return this.particles.reset();
    const n = 2 ** range.z;
    const later = [0, 0];
    const wind = (x: number, y: number, out: number[]) => {
      const px = (x * n - range.x) * TILE_SIZE;
      const py = (y * n - range.y) * TILE_SIZE;
      if (mix <= 0) return sampleWind(frame.a, range, px, py, out);
      if (mix >= 1) return sampleWind(frame.b, range, px, py, out);
      if (!sampleWind(frame.a, range, px, py, out) || !sampleWind(frame.b, range, px, py, later)) return false;
      out[0] += (later[0] - out[0]) * mix;
      out[1] += (later[1] - out[1]) * mix;
      return true;
    };
    const world = 512 * 2 ** map.getZoom(); // pixels
    const scale = (PIXELS_PER_SECOND * this.speed) / world;
    // fewer particles where the data fills only a part of the map, for the same density
    const { clientWidth, clientHeight } = map.getCanvas();
    const share = Math.min(1, ((box.east - box.west) * (box.south - box.north) * world * world) / (clientWidth * clientHeight || 1));
    const active = Math.ceil(this.particles.count * share);
    // in pieces of a row, so that a trail has the same length at every frame rate
    for (let rest = seconds; rest > 1e-6;) {
      const piece = Math.min(rest, (1 - this.part) * ROW_SECONDS);
      this.particles.move(piece, scale, box, wind, active);
      this.part += piece / ROW_SECONDS;
      rest -= piece;
      if (this.part > 0.999) {
        this.particles.push();
        this.part = 0;
      }
    }
  }

  render(gl: WebGL2RenderingContext, input: CustomRenderMethodInput): void {
    const { field, programs, map, particles } = this;
    const frame = field?.frame;
    if (!field || !frame || !programs || !map || !this.texture) return;

    const mix = field.mix();
    if (this.animate) {
      const now = performance.now();
      // a pause, e.g. a hidden tab, is not caught up on
      this.step(frame, mix, map, this.last ? Math.min(0.1, (now - this.last) / 1000) : 0);
      this.last = now;
      map.triggerRepaint();
    } else {
      const { lng, lat } = map.getCenter();
      const key = [lng, lat, map.getZoom(), map.getBearing(), map.getPitch(), frame.a.key, frame.b.key, mix].join();
      if (key !== this.still) {
        this.still = key;
        particles.reset();
        this.part = 0;
        this.step(frame, mix, map, TRAIL * ROW_SECONDS);
      }
    }

    const { count, rows, head } = particles;
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.texture);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32F, count, TRAIL, 0, gl.RGBA, gl.FLOAT, rows);

    const program = programs.get(input.shaderData);
    const { uniform } = program;
    gl.useProgram(program.program);
    setProjection(gl, program, input.defaultProjectionData);
    bindTexture(gl, program, 0, "u_rows", this.texture);
    gl.uniform1i(uniform("u_head"), head);
    gl.uniform1i(uniform("u_count"), count);
    gl.uniform1f(uniform("u_part"), this.part);
    const ratio = map.getPixelRatio();
    gl.uniform2f(uniform("u_viewport"), gl.drawingBufferWidth / ratio, gl.drawingBufferHeight / ratio);
    gl.uniform1f(uniform("u_width"), this.width);
    gl.uniform4fv(uniform("u_color"), this.color);
    gl.bindVertexArray(this.vao);
    gl.disable(gl.CULL_FACE);
    gl.drawArraysInstanced(gl.TRIANGLES, 0, 6, count * (TRAIL - 1));
    gl.bindVertexArray(null);
  }
}
