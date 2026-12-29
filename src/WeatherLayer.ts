import type { CustomLayerInterface, CustomRenderMethodInput, Map as MapLibreMap } from "maplibre-gl";
import { DEFAULT_COLORS, LUT_SIZE, buildLut, type ColorStops, type Lut } from "./colors";
import { PRECIPITATION, TILE_SIZE, type WeatherParameter } from "./decode";
import type { Field } from "./Field";
import { Programs, bindTexture, setProjection } from "./gl";
import type { WeatherData } from "./WeatherData";

/** Cells per side of the mesh: enough for the curve of the globe. */
const MESH = 64;

/** The numbers of the parameters in the shader. */
const PARAMETERS: WeatherParameter[] = ["temperature", "precipitation", "wind_speed", "wind_gusts", "wind_direction", "weather_code"];

const VERTEX = `
uniform vec4 u_area; // position and size of the grid in the mercator world
uniform vec2 u_size; // of the grid in pixels
out vec2 v_pixel;
const vec2 CORNERS[6] = vec2[](vec2(0, 0), vec2(1, 0), vec2(0, 1), vec2(0, 1), vec2(1, 0), vec2(1, 1));
void main() {
  int cell = gl_VertexID / 6;
  vec2 uv = (vec2(cell % ${MESH}, cell / ${MESH}) + CORNERS[gl_VertexID % 6]) / ${MESH}.0;
  v_pixel = uv * u_size;
  gl_Position = projectTile(u_area.xy + uv * u_area.zw);
}`;

const FRAGMENT = `
uniform usampler2D u_a;
uniform usampler2D u_b;
uniform sampler2D u_colors;
uniform float u_mix;
uniform int u_parameter;
uniform vec2 u_range;
uniform float u_opacity;
in vec2 v_pixel;
out vec4 fragColor;

const float PRECIPITATION[32] = float[](${PRECIPITATION.map((p) => p.toFixed(1)).join(", ")});

uint read(usampler2D grid, ivec2 pixel) {
  uvec4 c = texelFetch(grid, clamp(pixel, ivec2(0), textureSize(grid, 0) - 1), 0);
  return (c.r << 24) | (c.g << 16) | (c.b << 8) | c.a;
}

// the value (for the wind direction a vector) in xy, 1 in z; all 0 where there is no data
vec3 decode(uint v) {
  if (v == 0u) return vec3(0.0);
  if (u_parameter == 0) return vec3(float(v & 127u) - 64.0, 0.0, 1.0);
  if (u_parameter == 1) return vec3(PRECIPITATION[(v >> 7) & 31u], 0.0, 1.0);
  float speed = float((v >> 12) & 31u);
  if (u_parameter == 2) return vec3(speed, 0.0, 1.0);
  if (u_parameter == 3) return vec3(float((v >> 17) & 31u), 0.0, 1.0);
  float direction = radians(float((v >> 22) & 31u) * 11.25);
  return vec3(vec2(sin(direction), cos(direction)) * (speed + 0.1), 1.0);
}

// Weighted mean of the decoded values of 3 x 3 pixels (quadratic B-spline). Unlike the bilinear mean of 2 x 2 it has
// no creases, which show between the full degrees and m/s of the data when the map is zoomed in.
vec3 sampleSmooth(usampler2D grid) {
  ivec2 center = ivec2(floor(v_pixel));
  vec2 f = fract(v_pixel) - 0.5;
  vec2 w[3] = vec2[](0.5 * (0.5 - f) * (0.5 - f), 0.75 - f * f, 0.5 * (0.5 + f) * (0.5 + f));
  vec3 sum = vec3(0.0);
  for (int y = 0; y < 3; y++)
    for (int x = 0; x < 3; x++) sum += w[x].x * w[y].y * decode(read(grid, center + ivec2(x, y) - 1));
  return sum.z < 0.5 ? vec3(0.0) : vec3(sum.xy / sum.z, 1.0);
}

void main() {
  if (u_parameter == 5) {
    ivec2 pixel = ivec2(floor(v_pixel));
    uint v = u_mix < 0.5 ? read(u_a, pixel) : read(u_b, pixel);
    if (v == 0u) discard;
    fragColor = texelFetch(u_colors, ivec2(v >> 27, 0), 0) * u_opacity;
    return;
  }
  vec3 value = u_mix < 1.0 ? sampleSmooth(u_a) : vec3(0.0);
  if (u_mix > 0.0) {
    vec3 later = sampleSmooth(u_b);
    value = value.z == 0.0 ? later : later.z == 0.0 ? value : mix(value, later, u_mix);
  }
  if (value.z == 0.0) discard;
  float v = u_parameter == 4 ? mod(degrees(atan(value.x, value.y)) + 360.0, 360.0) : value.x;
  float t = clamp((v - u_range.x) / (u_range.y - u_range.x), 0.0, 1.0);
  fragColor = textureLod(u_colors, vec2((t * ${LUT_SIZE - 1}.0 + 0.5) / ${LUT_SIZE}.0, 0.5), 0.0) * u_opacity;
}`;

export interface WeatherLayerOptions {
  id: string;
  weather: WeatherData;
  /** Default `temperature` */
  parameter?: WeatherParameter;
  /** 0 to 1, default 0.7 */
  opacity?: number;
  /** Colors per parameter, instead of the default ones. */
  colors?: Partial<Record<WeatherParameter, ColorStops>>;
}

/** Colors the map by one of the weather values. */
export class WeatherLayer implements CustomLayerInterface {
  readonly id: string;
  readonly type = "custom" as const;
  readonly renderingMode = "2d" as const;
  private readonly weather: WeatherData;
  private readonly colors: Record<WeatherParameter, ColorStops>;
  private parameter: WeatherParameter = "temperature";
  private opacity = 0.7;
  private lut!: Lut;
  private lutChanged = true;
  private map?: MapLibreMap;
  private field?: Field;
  private programs?: Programs;
  private vao: WebGLVertexArrayObject | null = null;
  private lutTexture: WebGLTexture | null = null;

  constructor({ id, weather, parameter = "temperature", opacity = 0.7, colors = {} }: WeatherLayerOptions) {
    this.id = id;
    this.weather = weather;
    this.colors = { ...DEFAULT_COLORS, ...colors };
    this.setParameter(parameter);
    this.setOpacity(opacity);
  }

  getParameter(): WeatherParameter {
    return this.parameter;
  }

  /** Shows another value. The tiles contain all of them, so nothing is loaded. */
  setParameter(parameter: WeatherParameter): this {
    if (!PARAMETERS.includes(parameter)) throw new Error(`WeatherLayer: unknown parameter "${parameter}"`);
    this.parameter = parameter;
    return this.updateLut();
  }

  setOpacity(opacity: number): this {
    this.opacity = Math.max(0, Math.min(1, opacity));
    this.map?.triggerRepaint();
    return this;
  }

  getColors(parameter: WeatherParameter = this.parameter): ColorStops {
    return this.colors[parameter];
  }

  setColors(parameter: WeatherParameter, colors: ColorStops): this {
    buildLut(parameter, colors); // throws before anything is changed
    this.colors[parameter] = colors;
    return this.updateLut();
  }

  private updateLut(): this {
    this.lut = buildLut(this.parameter, this.colors[this.parameter]);
    this.lutChanged = true;
    this.map?.triggerRepaint();
    return this;
  }

  onAdd(map: MapLibreMap, gl: WebGL2RenderingContext): void {
    this.map = map;
    this.field = this.weather.acquireField(map);
    this.programs = new Programs(gl, VERTEX, FRAGMENT);
    this.vao = gl.createVertexArray();
    this.lutTexture = gl.createTexture();
    this.lutChanged = true;
  }

  onRemove(map: MapLibreMap, gl: WebGL2RenderingContext): void {
    this.weather.releaseField(map, gl);
    this.programs?.remove();
    gl.deleteVertexArray(this.vao);
    gl.deleteTexture(this.lutTexture);
    this.map = this.field = this.programs = undefined;
  }

  render(gl: WebGL2RenderingContext, input: CustomRenderMethodInput): void {
    const { field, programs, lut } = this;
    const frame = field?.frame;
    if (!field || !programs || !frame || !this.lutTexture) return;
    const { range } = frame;
    gl.activeTexture(gl.TEXTURE0);
    const a = field.texture(gl, frame.a, range);
    const b = field.texture(gl, frame.b, range);
    if (this.lutChanged) {
      this.lutChanged = false;
      gl.bindTexture(gl.TEXTURE_2D, this.lutTexture);
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
      gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, LUT_SIZE, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, lut.data);
    }

    const program = programs.get(input.shaderData);
    const { uniform } = program;
    gl.useProgram(program.program);
    setProjection(gl, program, input.defaultProjectionData);
    bindTexture(gl, program, 0, "u_a", a);
    bindTexture(gl, program, 1, "u_b", b);
    bindTexture(gl, program, 2, "u_colors", this.lutTexture);
    const n = 2 ** range.z;
    gl.uniform4f(uniform("u_area"), range.x / n, range.y / n, range.nx / n, range.ny / n);
    gl.uniform2f(uniform("u_size"), range.nx * TILE_SIZE, range.ny * TILE_SIZE);
    gl.uniform1f(uniform("u_mix"), field.mix());
    gl.uniform1i(uniform("u_parameter"), PARAMETERS.indexOf(this.parameter));
    gl.uniform2f(uniform("u_range"), lut.min, lut.max);
    gl.uniform1f(uniform("u_opacity"), this.opacity);
    gl.bindVertexArray(this.vao);
    gl.disable(gl.CULL_FACE);
    gl.drawArrays(gl.TRIANGLES, 0, MESH * MESH * 6);
    gl.bindVertexArray(null);
  }
}
