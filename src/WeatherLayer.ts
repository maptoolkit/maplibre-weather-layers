import type { CustomLayerInterface, CustomRenderMethodInput, Map as MapLibreMap } from "maplibre-gl";
import { DEFAULT_COLORS, LUT_SIZE, buildLut, type ColorStops, type Lut } from "./colors";
import { PRECIPITATION, TILE_SIZE, type WeatherParameter, type WeatherValues } from "./decode";
import type { Field, Frame } from "./Field";
import { Programs, bindTexture, setProjection, setSampling } from "./gl";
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

const READ = `
uniform usampler2D u_a;
uniform usampler2D u_b;
uniform float u_mix;
uint read(usampler2D grid, ivec2 pixel) {
  uvec4 c = texelFetch(grid, clamp(pixel, ivec2(0), textureSize(grid, 0) - 1), 0);
  return (c.r << 24) | (c.g << 16) | (c.b << 8) | c.a;
}`;

/** Draws the decoded values at the time to show, one pixel per pixel of the data. */
const VALUES_VERTEX = `
void main() {
  gl_Position = vec4(gl_VertexID == 1 ? 3.0 : -1.0, gl_VertexID == 2 ? 3.0 : -1.0, 0.0, 1.0);
}`;
const VALUES_FRAGMENT = `${READ}
uniform int u_parameter;
out vec4 fragColor;

const float PRECIPITATION[32] = float[](${PRECIPITATION.map((p) => p.toFixed(1)).join(", ")});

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

void main() {
  ivec2 pixel = ivec2(gl_FragCoord.xy);
  vec3 a = decode(read(u_a, pixel));
  vec3 b = decode(read(u_b, pixel));
  fragColor = vec4(a.z == 0.0 ? b : b.z == 0.0 ? a : mix(a, b, u_mix), 0.0);
}`;

const FRAGMENT = `
uniform sampler2D u_values;
uniform sampler2D u_colors;
uniform int u_parameter;
uniform vec2 u_range;
uniform vec2 u_size;
uniform float u_opacity;
in vec2 v_pixel;
out vec4 fragColor;

// Weighted mean of 3 x 3 pixels (quadratic B-spline) out of 2 x 2 reads between the pixels, which the GPU blends.
// Unlike the bilinear mean of 2 x 2 pixels it has no creases, which show between the full degrees and m/s of the data
// when the map is zoomed in.
vec3 sampleSmooth() {
  vec2 center = floor(v_pixel) + 0.5;
  vec2 f = v_pixel - center;
  vec2 w0 = 0.5 * (0.5 - f) * (0.5 - f);
  vec2 w1 = 0.75 - f * f;
  vec2 w2 = 0.5 * (0.5 + f) * (0.5 + f);
  // the middle pixel belongs half to the read before and half to the one after it
  vec2 before = w0 + 0.5 * w1;
  vec2 after = w2 + 0.5 * w1;
  vec2 p = (center - w0 / before) / u_size;
  vec2 q = (center + w2 / after) / u_size;
  vec3 sum = before.y * (before.x * textureLod(u_values, p, 0.0).xyz + after.x * textureLod(u_values, vec2(q.x, p.y), 0.0).xyz)
    + after.y * (before.x * textureLod(u_values, vec2(p.x, q.y), 0.0).xyz + after.x * textureLod(u_values, q, 0.0).xyz);
  return sum.z < 0.5 ? vec3(0.0) : vec3(sum.xy / sum.z, 1.0);
}

void main() {
  vec3 value = sampleSmooth();
  if (value.z == 0.0) discard;
  float v = u_parameter == 4 ? mod(degrees(atan(value.x, value.y)) + 360.0, 360.0) : value.x;
  float t = clamp((v - u_range.x) / (u_range.y - u_range.x), 0.0, 1.0);
  fragColor = textureLod(u_colors, vec2((t * ${LUT_SIZE - 1}.0 + 0.5) / ${LUT_SIZE}.0, 0.5), 0.0) * u_opacity;
}`;

/** The weather code has nothing to blend: the color of the pixel at the nearer step. */
const CODE_FRAGMENT = `${READ}
uniform sampler2D u_colors;
uniform float u_opacity;
in vec2 v_pixel;
out vec4 fragColor;
void main() {
  ivec2 pixel = ivec2(floor(v_pixel));
  uint v = u_mix < 0.5 ? read(u_a, pixel) : read(u_b, pixel);
  if (v == 0u) discard;
  fragColor = texelFetch(u_colors, ivec2(v >> 27, 0), 0) * u_opacity;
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
  private codePrograms?: Programs;
  private values?: ValuePass;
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

  /**
   * All values at a place as the layer shows them now, out of the loaded data: for many places at once, e.g. labels.
   * The pixels are as fine as the view needs, `WeatherData.getValues` always reads the finest ones. `null` outside of
   * the view, without data and while nothing is loaded.
   */
  queryValues(lngLat: [number, number] | { lng: number; lat: number }): WeatherValues | null {
    const [lng, lat] = Array.isArray(lngLat) ? lngLat : [lngLat.lng, lngLat.lat];
    return this.field?.values(lng, lat) ?? null;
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
    this.codePrograms = new Programs(gl, VERTEX, CODE_FRAGMENT);
    this.values = new ValuePass(gl);
    this.vao = gl.createVertexArray();
    this.lutTexture = gl.createTexture();
    this.lutChanged = true;
  }

  onRemove(map: MapLibreMap, gl: WebGL2RenderingContext): void {
    this.weather.releaseField(map, gl);
    this.programs?.remove();
    this.codePrograms?.remove();
    this.values?.remove();
    gl.deleteVertexArray(this.vao);
    gl.deleteTexture(this.lutTexture);
    this.map = this.field = this.programs = this.codePrograms = this.values = undefined;
  }

  /** Decodes the data once per time and value, instead of for every pixel of the screen in every frame. */
  prerender(gl: WebGL2RenderingContext): void {
    const { field, values } = this;
    const frame = field?.frame;
    if (field && values && frame && this.parameter !== "weather_code") values.update(gl, field, frame, PARAMETERS.indexOf(this.parameter));
  }

  render(gl: WebGL2RenderingContext, input: CustomRenderMethodInput): void {
    const { field, lut, values } = this;
    const frame = field?.frame;
    const isCode = this.parameter === "weather_code";
    const programs = isCode ? this.codePrograms : this.programs;
    if (!field || !programs || !frame || !this.lutTexture) return;
    if (!isCode && !values?.ready(frame)) return;
    const { range } = frame;
    gl.activeTexture(gl.TEXTURE0);
    if (this.lutChanged) {
      this.lutChanged = false;
      gl.bindTexture(gl.TEXTURE_2D, this.lutTexture);
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
      gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
      setSampling(gl, gl.LINEAR);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, LUT_SIZE, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, lut.data);
    }
    const a = isCode ? field.texture(gl, frame.a, range) : null;
    const b = isCode ? field.texture(gl, frame.b, range) : null;

    const program = programs.get(input.shaderData);
    const { uniform } = program;
    gl.useProgram(program.program);
    setProjection(gl, program, input.defaultProjectionData);
    bindTexture(gl, program, 0, "u_colors", this.lutTexture);
    if (a && b) {
      bindTexture(gl, program, 1, "u_a", a);
      bindTexture(gl, program, 2, "u_b", b);
      gl.uniform1f(uniform("u_mix"), field.mix());
    } else {
      bindTexture(gl, program, 1, "u_values", values!.texture);
      gl.uniform1i(uniform("u_parameter"), PARAMETERS.indexOf(this.parameter));
      gl.uniform2f(uniform("u_range"), lut.min, lut.max);
    }
    const n = 2 ** range.z;
    gl.uniform4f(uniform("u_area"), range.x / n, range.y / n, range.nx / n, range.ny / n);
    gl.uniform2f(uniform("u_size"), range.nx * TILE_SIZE, range.ny * TILE_SIZE);
    gl.uniform1f(uniform("u_opacity"), this.opacity);
    gl.bindVertexArray(this.vao);
    gl.disable(gl.CULL_FACE);
    gl.drawArrays(gl.TRIANGLES, 0, MESH * MESH * 6);
    gl.bindVertexArray(null);
  }
}

/** The decoded values of one frame as a texture that the GPU can blend. */
class ValuePass {
  readonly texture: WebGLTexture;
  private readonly framebuffer: WebGLFramebuffer;
  private readonly programs: Programs;
  private readonly vao: WebGLVertexArrayObject;
  private size = "";
  private key = "";
  private frame?: Frame;

  constructor(private readonly gl: WebGL2RenderingContext) {
    // either of them allows to draw into half floats
    if (!gl.getExtension("EXT_color_buffer_float") && !gl.getExtension("EXT_color_buffer_half_float") && !gl.isContextLost()) {
      throw new Error("WeatherLayer needs a GPU that can draw into half float textures");
    }
    this.texture = gl.createTexture()!;
    this.framebuffer = gl.createFramebuffer()!;
    this.vao = gl.createVertexArray()!;
    this.programs = new Programs(gl, VALUES_VERTEX, VALUES_FRAGMENT);
  }

  /** The texture holds the values of this frame, in its place and size. */
  ready(frame: Frame): boolean {
    return this.frame === frame;
  }

  update(gl: WebGL2RenderingContext, field: Field, frame: Frame, parameter: number): void {
    const mix = field.mix();
    const key = [parameter, mix].join();
    if (this.frame === frame && this.key === key) return;
    this.frame = frame;
    this.key = key;
    const { range } = frame;
    const width = range.nx * TILE_SIZE;
    const height = range.ny * TILE_SIZE;
    gl.activeTexture(gl.TEXTURE0);
    const a = field.texture(gl, frame.a, range);
    const b = field.texture(gl, frame.b, range);
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.framebuffer);
    if (this.size !== `${width}/${height}`) {
      this.size = `${width}/${height}`;
      gl.bindTexture(gl.TEXTURE_2D, this.texture);
      setSampling(gl, gl.LINEAR);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA16F, width, height, 0, gl.RGBA, gl.HALF_FLOAT, null);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, this.texture, 0);
    }
    gl.viewport(0, 0, width, height);
    for (const state of [gl.BLEND, gl.DEPTH_TEST, gl.STENCIL_TEST, gl.CULL_FACE, gl.SCISSOR_TEST]) gl.disable(state);
    gl.colorMask(true, true, true, true);
    const program = this.programs.get({ variantName: "values", vertexShaderPrelude: "", define: "" });
    gl.useProgram(program.program);
    bindTexture(gl, program, 0, "u_a", a);
    bindTexture(gl, program, 1, "u_b", b);
    gl.uniform1f(program.uniform("u_mix"), mix);
    gl.uniform1i(program.uniform("u_parameter"), parameter);
    gl.bindVertexArray(this.vao);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    gl.bindVertexArray(null);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  }

  remove(): void {
    const { gl } = this;
    this.programs.remove();
    gl.deleteTexture(this.texture);
    gl.deleteFramebuffer(this.framebuffer);
    gl.deleteVertexArray(this.vao);
  }
}
