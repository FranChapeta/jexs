/** The programs that apps give with `glShader`. */

import { PICTURE_UNITS, bindShared } from "./lighting.js";
import { createProgram, finishProgram, startProgram, whenMade, type ProgramBuild } from "./program.js";
import { bend } from "./shaders.js";

/** A program, and where the uniforms it is given are. One it doesn't have is null. */
export interface CustomProgram {
  program: WebGLProgram;
  uniforms: Record<string, WebGLUniformLocation | null>;
  aPosition: number;
}

const UNIFORMS = [
  "copy_tint", "u_transform", "u_projection", "u_color", "u_uvRect", "u_useTexture", "u_pointSize", "u_texture", "u_time", "u_resolution", "u_view", "u_lightDir", "u_ambient",
];

/**
 * A custom shader, made while the app goes on, so those that are given one after another are made at the same time.
 * One that can't be made leaves the one it was to replace in use.
 */
export class CustomShader {
  private build: ProgramBuild | null;
  private made: CustomProgram | null = null;
  /** The same for meshes that bend, made when one is first drawn with it. Null where it can't be. */
  private bent: CustomProgram | null | undefined;

  constructor(
    private readonly gl: WebGL2RenderingContext,
    private readonly name: string,
    private readonly vert: string,
    private readonly frag: string,
    /** Whether it reads the lights and the fog of the scene. */
    private readonly scene: boolean,
    private before: CustomShader | undefined,
  ) {
    this.build = startProgram(gl, vert, frag);
  }

  async whenMade(): Promise<void> {
    if (this.build) await whenMade(this.gl, this.build);
  }

  /** Its program, which is waited for if it isn't made yet. Null if it can't be. */
  find(bends = false): CustomProgram | null {
    const { gl, build } = this;
    if (build) {
      this.build = null;
      this.made = this.setUp(finishProgram(gl, build));
      if (this.made) {
        this.before?.delete();
        this.before = undefined;
      } else console.error("[GL] Failed to compile shader:", this.name);
    }
    if (!this.made) return this.before?.find(bends) ?? null;
    if (bends && this.bent === undefined) this.bent = this.setUp(createProgram(gl, bend(this.vert), this.frag));
    return (bends && this.bent) || this.made;
  }

  delete(): void {
    this.before?.delete();
    for (const program of [this.build?.program, this.made?.program, this.bent?.program]) if (program) this.gl.deleteProgram(program);
    this.build = null;
  }

  private setUp(program: WebGLProgram | null): CustomProgram | null {
    if (!program) return null;
    const { gl } = this;
    bindShared(gl, program, this.scene ? PICTURE_UNITS : undefined);
    return { program, uniforms: Object.fromEntries(UNIFORMS.map(name => [name, gl.getUniformLocation(program, name)])), aPosition: gl.getAttribLocation(program, "a_position") };
  }
}
