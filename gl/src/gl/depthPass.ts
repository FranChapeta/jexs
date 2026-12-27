/** The programs of a pass that draws nothing but depth: what a light sees, or what occlusion is worked out from. */

import type { GpuMesh } from "./types.js";
import { PICTURE_UNITS } from "./lighting.js";
import { finishProgram, startProgram, type ProgramBuild } from "./program.js";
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

/**
 * One program for whole shapes, and a slower one for those cut out by their picture, and the same two for meshes that bend.
 * Each is made when it is first needed, or before that once it is started, while nothing waits for it.
 */
export class DepthPrograms {
  private readonly programs = new Map<string, { build: ProgramBuild | null; made: DepthProgram | null }>();
  /** Whether the browser tells when a program is made. */
  private readonly progress: KHR_parallel_shader_compile | null;

  constructor(private readonly gl: WebGL2RenderingContext, private readonly vert: string, private readonly frag: string, private readonly uniforms: string[]) {
    this.progress = gl.getExtension("KHR_parallel_shader_compile");
  }

  /** Have those for shapes that bend made, or for those that don't. */
  start(bent: boolean): void {
    for (const holes of [false, true]) this.startProgram(holes, bent);
  }

  /** Take in those made since the last frame. */
  finishReady(): void {
    const { gl, progress } = this;
    if (!progress) return;
    for (const [key, { build }] of this.programs) {
      if (build && gl.getProgramParameter(build.program, progress.COMPLETION_STATUS_KHR)) this.finish(key);
    }
  }

  find(holes: boolean, bent: boolean): DepthProgram | null {
    return this.finish(this.startProgram(holes, bent));
  }

  delete(): void {
    for (const { build, made } of this.programs.values()) this.gl.deleteProgram(build?.program ?? made?.program ?? null);
  }

  private startProgram(holes: boolean, bent: boolean): string {
    const key = `${holes} ${bent}`;
    if (!this.programs.has(key)) {
      const { gl, vert, frag } = this, src = holes ? cutOut(vert, frag) : { vert, frag };
      this.programs.set(key, { build: startProgram(gl, bent ? bend(src.vert) : src.vert, src.frag), made: null });
    }
    return key;
  }

  private finish(key: string): DepthProgram | null {
    const { gl } = this, found = this.programs.get(key);
    if (!found?.build) return found?.made ?? null;
    const program = finishProgram(gl, found.build);
    found.build = null;
    if (!program) return null;
    found.made = {
      program,
      at: Object.fromEntries([...this.uniforms, "u_texture", "u_uvRect", "u_alphaCutoff"].map(name => [name, gl.getUniformLocation(program, name)])),
    };
    const bones = gl.getUniformLocation(program, "u_bones");
    if (bones) {
      gl.useProgram(program);
      gl.uniform1i(bones, PICTURE_UNITS.u_bones);
    }
    return found.made;
  }
}

/** Something that draws depth with programs others may use too. */
export class DepthPass {
  /** How the copies of a shape are read in each view, and where in the instance buffer they start. */
  readonly layouts = new WeakMap<Float32Array | GpuMesh, { vao: WebGLVertexArrayObject; first: number }[]>();

  constructor(readonly programs: DepthPrograms) {}
}
