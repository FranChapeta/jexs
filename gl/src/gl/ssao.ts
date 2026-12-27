/** Screen-space ambient occlusion: how much of the light from all around what is near keeps from each pixel. */

import type { CreateProgram, GlInstance } from "./types.js";
import { createFBO, drawFullscreenQuad, initPostQuad } from "./postProcess.js";
import { DEPTH_FRAG_SRC, DEPTH_VERT_SRC, POST_VERT_SRC, SSAO_BLUR_FRAG_SRC, SSAO_FRAG_SRC } from "./shaders.js";
import { DepthPass } from "./depthPass.js";
import { _projM, _viewM, mat4Multiply } from "./math.js";
import { setCameraMatrices } from "./camera.js";
import { drawSolids, findSeeThrough, gatherSolids } from "./entity3d.js";

/** Under how many pixels of its pictures the radius is too small for the occlusion to be seen. */
const SMALLEST = 6;

type Buffer = NonNullable<ReturnType<typeof createFBO>>;

/**
 * The depth of a view, and two pictures for each to be blurred into the other. All are half as wide and tall as the
 * view, which is enough for what is blurred, and faster to draw.
 */
interface Buffers {
  width: number;
  height: number;
  depth: { fbo: WebGLFramebuffer | null; tex: WebGLTexture };
  pictures: [Buffer, Buffer];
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
    return this.buffers?.pictures[0].tex ?? null;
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
    for (const { fbo, tex } of [buffers.depth, ...buffers.pictures]) {
      gl.deleteFramebuffer(fbo);
      gl.deleteTexture(tex);
    }
    this.buffers = null;
  }

  /** The buffers of this size. */
  private findBuffers(width: number, height: number): Buffers | null {
    if (this.buffers?.width === width && this.buffers.height === height) return this.buffers;
    this.deleteBuffers();
    const { gl } = this.inst, a = createFBO(gl, width, height), b = createFBO(gl, width, height);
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
    return this.buffers = { width, height, depth: { fbo, tex }, pictures: [a, b] };
  }

  /** Work out the occlusion of the view the scene is about to be drawn in. It leaves the state as it was, but for the viewport. */
  render(): void {
    const { inst } = this, { gl, ssao } = inst, [width, height] = [inst.vpWidth, inst.vpHeight].map(size => Math.max(1, size >> 1));
    const buffers = this.findBuffers(width, height);
    if (!buffers || !ssao) return;
    const { depth, pictures: [a, b] } = buffers;

    gl.bindFramebuffer(gl.FRAMEBUFFER, depth.fbo);
    gl.viewport(0, 0, width, height);
    gl.enable(gl.DEPTH_TEST);
    gl.clear(gl.DEPTH_BUFFER_BIT);
    setCameraMatrices(inst);
    const view = mat4Multiply(_projM, _viewM), { distances, spheres, camera } = inst;
    // From how far away on it can't be seen. In ortho nothing gets smaller
    const reach = camera.ortho ? Infinity : ssao.radius * _projM[5] * height / 2 / SMALLEST;
    // What is drawn over the scene isn't in it, nor what is see-through, which would darken itself and not what is seen behind it
    const solids = gatherSolids(inst, slot => {
      const meta = inst.store.meta[slot];
      return !meta || distances[slot] === Infinity || distances[slot] - spheres[slot * 4 + 3] > reach || meta.depthTest === false || findSeeThrough(inst, slot, meta) ? 0 : 1;
    });
    drawSolids(inst, solids, 0, this.depth, at => gl.uniformMatrix4fv(at.u_viewProjection, false, view));

    gl.disable(gl.DEPTH_TEST);
    // They have a depth in what is otherwise how see-through a picture is
    gl.disable(gl.BLEND);
    this.drawPass(this.sample, depth.tex, a, at => {
      gl.uniform2f(at("u_texelSize"), 1 / width, 1 / height);
      gl.uniform1f(at("u_radius"), ssao.radius);
      gl.uniform1f(at("u_bias"), ssao.bias);
      gl.uniform1f(at("u_intensity"), ssao.intensity);
      gl.uniform1f(at("u_far"), camera.far);
      gl.uniform1f(at("u_reach"), Math.min(reach, camera.far * 2));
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
