/** The programs of a pass that draws nothing but depth: what a light sees, or what occlusion is worked out from. */

import type { CreateProgram, GpuMesh } from "./types.js";
import { PICTURE_UNITS } from "./lighting.js";
import { bend, cutOut } from "./shaders.js";

export interface DepthProgram {
  program: WebGLProgram;
  /** Where each of its uniforms is, by name. */
  at: Record<string, WebGLUniformLocation | null>;
}

/** Make a picture of depth for a `sampler2DShadow`, which gives whether what is read is as far as a depth or further. It is left bound. */
export function createDepthMap(gl: WebGL2RenderingContext, width: number, height: number, filter: number): WebGLTexture {
  const tex = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, tex);
  gl.texStorage2D(gl.TEXTURE_2D, 1, gl.DEPTH_COMPONENT24, width, height);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, filter);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filter);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_COMPARE_MODE, gl.COMPARE_REF_TO_TEXTURE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_COMPARE_FUNC, gl.LEQUAL);
  return tex;
}

/** One program for whole shapes, and a slower one for those cut out by their picture, and the same two for meshes that bend. Each is made when it is first needed. */
export class DepthPass {
  private programs = new Map<string, DepthProgram | null>();
  /** How the copies of a shape are read in each view, and where in the instance buffer they start. */
  readonly layouts = new WeakMap<Float32Array | GpuMesh, { vao: WebGLVertexArrayObject; first: number }[]>();

  constructor(
    private gl: WebGL2RenderingContext, private vert: string, private frag: string,
    private uniforms: string[], private createProgram: CreateProgram,
  ) {}

  findProgram(holes: boolean, bent: boolean): DepthProgram | null {
    const key = `${holes} ${bent}`;
    let found = this.programs.get(key);
    if (found === undefined) {
      const { gl, vert, frag } = this, src = holes ? cutOut(vert, frag) : { vert, frag };
      const program = this.createProgram(gl, bent ? bend(src.vert) : src.vert, src.frag);
      found = program && {
        program,
        at: Object.fromEntries([...this.uniforms, "u_texture", "u_uvRect", "u_alphaCutoff"].map(name => [name, gl.getUniformLocation(program, name)])),
      };
      if (program && bent) {
        gl.useProgram(program);
        gl.uniform1i(gl.getUniformLocation(program, "u_bones"), PICTURE_UNITS.u_bones);
      }
      this.programs.set(key, found);
    }
    return found;
  }

  delete(): void {
    for (const found of this.programs.values()) this.gl.deleteProgram(found?.program ?? null);
  }
}
