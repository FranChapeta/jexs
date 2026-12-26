/** Screen-space ambient occlusion: how much of the light from all around what is near keeps from each pixel. */

import type { CreateProgram, GlInstance } from "./types.js";
import { createFBO, drawFullscreenQuad, initPostQuad } from "./postProcess.js";
import { DEPTH_FRAG_SRC, DEPTH_VERT_SRC, POST_VERT_SRC, SSAO_BLUR_FRAG_SRC, SSAO_FRAG_SRC } from "./shaders.js";
import { DepthPass } from "./depthPass.js";
import { _projM, _viewM, mat4Multiply } from "./math.js";
import { setCameraMatrices } from "./camera.js";
import { drawSolids, gatherSolids } from "./entity3d.js";

type Buffer = NonNullable<ReturnType<typeof createFBO>>;

/** The depth of a view, and two pictures half as wide and tall, for each to be blurred into the other. */
interface Buffers {
  width: number;
  height: number;
  depth: { fbo: WebGLFramebuffer | null; tex: WebGLTexture };
  halves: [Buffer, Buffer];
}

export class SsaoPass {
  private buffers: Buffers | null = null;

  private constructor(
    private readonly inst: GlInstance, private readonly depth: DepthPass,
    /** What works out the occlusion, and what blurs it one way. */
    private readonly sample: WebGLProgram, private readonly blur: WebGLProgram,
  ) {}

  static create(inst: GlInstance, createProgram: CreateProgram): SsaoPass | null {
    const { gl } = inst;
    initPostQuad(inst);
    const sample = createProgram(gl, POST_VERT_SRC, SSAO_FRAG_SRC), blur = createProgram(gl, POST_VERT_SRC, SSAO_BLUR_FRAG_SRC);
    return sample && blur && new SsaoPass(inst, new DepthPass(gl, DEPTH_VERT_SRC, DEPTH_FRAG_SRC, ["u_viewProjection"], createProgram), sample, blur);
  }

  /** What the last `render` made, as the red of a picture. */
  get tex(): WebGLTexture | null {
    return this.buffers?.halves[0].tex ?? null;
  }

  delete(): void {
    const { gl } = this.inst;
    this.depth.delete();
    gl.deleteProgram(this.sample);
    gl.deleteProgram(this.blur);
    this.deleteBuffers();
  }

  private deleteBuffers(): void {
    const { inst: { gl }, buffers } = this;
    if (!buffers) return;
    for (const { fbo, tex } of [buffers.depth, ...buffers.halves]) {
      gl.deleteFramebuffer(fbo);
      gl.deleteTexture(tex);
    }
    this.buffers = null;
  }

  /** The buffers for a view of this size. */
  private findBuffers(width: number, height: number): Buffers | null {
    if (this.buffers?.width === width && this.buffers.height === height) return this.buffers;
    this.deleteBuffers();
    const { gl } = this.inst, half = [width, height].map(size => Math.max(1, size >> 1));
    const a = createFBO(gl, half[0], half[1]), b = createFBO(gl, half[0], half[1]);
    if (!a || !b) return null;

    const tex = gl.createTexture(), fbo = gl.createFramebuffer();
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texStorage2D(gl.TEXTURE_2D, 1, gl.DEPTH_COMPONENT24, width, height);
    // Depth can't be read any other way
    for (const filter of [gl.TEXTURE_MIN_FILTER, gl.TEXTURE_MAG_FILTER]) gl.texParameteri(gl.TEXTURE_2D, filter, gl.NEAREST);
    for (const wrap of [gl.TEXTURE_WRAP_S, gl.TEXTURE_WRAP_T]) gl.texParameteri(gl.TEXTURE_2D, wrap, gl.CLAMP_TO_EDGE);
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.TEXTURE_2D, tex, 0);
    gl.drawBuffers([gl.NONE]);
    return this.buffers = { width, height, depth: { fbo, tex }, halves: [a, b] };
  }

  /** Work out the occlusion of the view the scene is about to be drawn in. It leaves the state as it was, but for the viewport. */
  render(): void {
    const { inst } = this, { gl, ssao, vpWidth: width, vpHeight: height } = inst;
    const buffers = this.findBuffers(width, height);
    if (!buffers || !ssao) return;
    const { depth, halves: [a, b] } = buffers;

    gl.bindFramebuffer(gl.FRAMEBUFFER, depth.fbo);
    gl.viewport(0, 0, width, height);
    gl.enable(gl.DEPTH_TEST);
    gl.clear(gl.DEPTH_BUFFER_BIT);
    setCameraMatrices(inst);
    const view = mat4Multiply(_projM, _viewM);
    // What is drawn over the scene isn't in it
    const solids = gatherSolids(inst, slot => inst.distances[slot] === Infinity || inst.store.meta[slot]?.depthTest === false ? 0 : 1);
    drawSolids(inst, solids, 0, this.depth, at => gl.uniformMatrix4fv(at.u_viewProjection, false, view));

    gl.disable(gl.DEPTH_TEST);
    // They have a depth in what is otherwise how see-through a picture is
    gl.disable(gl.BLEND);
    gl.viewport(0, 0, Math.max(1, width >> 1), Math.max(1, height >> 1));
    this.drawPass(this.sample, depth.tex, a, at => {
      gl.uniform2f(at("u_texelSize"), 1 / width, 1 / height);
      gl.uniform1f(at("u_radius"), ssao.radius);
      gl.uniform1f(at("u_bias"), ssao.bias);
      gl.uniform1f(at("u_intensity"), ssao.intensity);
      gl.uniform1f(at("u_far"), inst.camera.far);
      gl.uniformMatrix4fv(at("u_projection"), false, _projM);
    });
    this.drawPass(this.blur, a.tex, b, at => gl.uniform2i(at("u_step"), 1, 0));
    this.drawPass(this.blur, b.tex, a, at => gl.uniform2i(at("u_step"), 0, 1));

    gl.enable(gl.BLEND);
    gl.enable(gl.DEPTH_TEST);
    gl.bindFramebuffer(gl.FRAMEBUFFER, inst.drawnTo);
  }

  /** Draw all of `to` with a program that reads `from`. */
  private drawPass(program: WebGLProgram, from: WebGLTexture, to: Buffer, setUp: (at: (name: string) => WebGLUniformLocation | null) => void): void {
    const { inst } = this, { gl } = inst;
    gl.bindFramebuffer(gl.FRAMEBUFFER, to.fbo);
    gl.bindTexture(gl.TEXTURE_2D, from);
    gl.useProgram(program);
    setUp(name => gl.getUniformLocation(program, name));
    drawFullscreenQuad(inst, program, gl.getAttribLocation(program, "a_position"));
  }
}
