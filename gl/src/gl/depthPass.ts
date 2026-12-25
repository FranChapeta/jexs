/** The programs of a pass that draws nothing but depth: what a light sees, or what occlusion is worked out from. */

import type { CreateProgram } from "./types.js";
import { cutOut, MODEL_ATTRIBS } from "./shaders.js";

export interface DepthProgram {
  program: WebGLProgram;
  aPosition: number;
  aModel: number[];
  aUv: number;
  /** Where each of its uniforms is, by name. */
  at: Record<string, WebGLUniformLocation | null>;
}

/** One program for whole shapes, and a slower one for those cut out by their picture. Each is made when it is first needed. */
export class DepthPass {
  private programs = new Map<boolean, DepthProgram | null>();

  constructor(
    private gl: WebGL2RenderingContext, private vert: string, private frag: string,
    private uniforms: string[], private createProgram: CreateProgram,
  ) {}

  findProgram(holes: boolean): DepthProgram | null {
    let found = this.programs.get(holes);
    if (found === undefined) {
      const { gl, vert, frag } = this, src = holes ? cutOut(vert, frag) : { vert, frag };
      const program = this.createProgram(gl, src.vert, src.frag);
      found = program && {
        program,
        aPosition: gl.getAttribLocation(program, "a_position"),
        aModel: MODEL_ATTRIBS.map(name => gl.getAttribLocation(program, name)),
        aUv: gl.getAttribLocation(program, "a_uv"),
        at: Object.fromEntries([...this.uniforms, "u_texture", "u_uvRect", "u_alphaCutoff"].map(name => [name, gl.getUniformLocation(program, name)])),
      };
      this.programs.set(holes, found);
    }
    return found;
  }

  delete(): void {
    for (const found of this.programs.values()) this.gl.deleteProgram(found?.program ?? null);
  }
}
