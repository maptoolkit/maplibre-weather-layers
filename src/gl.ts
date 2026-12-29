import type { CustomRenderMethodInput } from "maplibre-gl";

export interface Program {
  program: WebGLProgram;
  /** The location of a uniform, looked up once. */
  uniform(name: string): WebGLUniformLocation | null;
}

function compile(gl: WebGL2RenderingContext, type: number, source: string): WebGLShader {
  const shader = gl.createShader(type)!;
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS) && !gl.isContextLost()) throw new Error(`weather shader: ${gl.getShaderInfoLog(shader)}`);
  return shader;
}

/** One program per projection: MapLibre hands out other shader code for the globe than for the flat map. */
export class Programs {
  private readonly programs = new Map<string, Program>();

  constructor(
    private readonly gl: WebGL2RenderingContext,
    private readonly vertex: string,
    private readonly fragment: string,
  ) {}

  get({ variantName, vertexShaderPrelude, define }: CustomRenderMethodInput["shaderData"]): Program {
    let entry = this.programs.get(variantName);
    if (!entry) {
      const { gl } = this;
      const program = gl.createProgram()!;
      const shaders = [
        compile(gl, gl.VERTEX_SHADER, `#version 300 es\nprecision highp float;\n${define}\n${vertexShaderPrelude}\n${this.vertex}`),
        compile(gl, gl.FRAGMENT_SHADER, `#version 300 es\nprecision highp float;\nprecision highp int;\nprecision highp usampler2D;\n${this.fragment}`),
      ];
      for (const shader of shaders) gl.attachShader(program, shader);
      gl.linkProgram(program);
      for (const shader of shaders) gl.deleteShader(shader);
      if (!gl.getProgramParameter(program, gl.LINK_STATUS) && !gl.isContextLost()) throw new Error(`weather shader: ${gl.getProgramInfoLog(program)}`);
      const locations = new Map<string, WebGLUniformLocation | null>();
      entry = {
        program,
        uniform: (name) => {
          if (!locations.has(name)) locations.set(name, gl.getUniformLocation(program, name));
          return locations.get(name)!;
        },
      };
      this.programs.set(variantName, entry);
    }
    return entry;
  }

  remove(): void {
    for (const { program } of this.programs.values()) this.gl.deleteProgram(program);
    this.programs.clear();
  }
}

/** Sets the uniforms of MapLibre's `projectTile()`, which then takes Web Mercator positions from 0 to 1. */
export function setProjection(gl: WebGL2RenderingContext, { uniform }: Program, data: CustomRenderMethodInput["defaultProjectionData"]): void {
  gl.uniformMatrix4fv(uniform("u_projection_matrix"), false, new Float32Array(data.mainMatrix));
  gl.uniformMatrix4fv(uniform("u_projection_fallback_matrix"), false, new Float32Array(data.fallbackMatrix));
  gl.uniform4fv(uniform("u_projection_tile_mercator_coords"), data.tileMercatorCoords);
  gl.uniform4fv(uniform("u_projection_clipping_plane"), data.clippingPlane);
  gl.uniform1f(uniform("u_projection_transition"), data.projectionTransition);
  // not in the first releases of MapLibre 6
  if (data.tileOrigin) gl.uniform4fv(uniform("u_projection_tile_origin"), data.tileOrigin);
  if (data.tileOriginPosition) gl.uniform2fv(uniform("u_projection_tile_origin_position"), data.tileOriginPosition);
}

export function bindTexture(gl: WebGL2RenderingContext, { uniform }: Program, unit: number, name: string, texture: WebGLTexture): void {
  gl.activeTexture(gl.TEXTURE0 + unit);
  gl.bindTexture(gl.TEXTURE_2D, texture);
  gl.uniform1i(uniform(name), unit);
}

/** Filter of the bound texture; nothing repeats at its edges. */
export function setSampling(gl: WebGL2RenderingContext, filter: number): void {
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, filter);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filter);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
}
