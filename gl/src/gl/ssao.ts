/**
 * Screen-space ambient occlusion initialization.
 * Extracted from GlNode.ts for modularity.
 */

import type { CreateProgram, GlInstance } from "./types.js";
import { createFBO, initPostQuad } from "./postProcess.js";
import {
  POST_VERT_SRC,
  SSAO_DEPTH_VERT_SRC, SSAO_DEPTH_FRAG_SRC,
  SSAO_FRAG_SRC, SSAO_BLUR_FRAG_SRC, SSAO_COMPOSITE_FRAG_SRC,
} from "./shaders.js";
import { mat4Perspective, mat4Ortho, mat4LookAt, _projM } from "./math.js";
import { drawSolids } from "./entity3d.js";

/**
 * Render the SSAO depth + sampling + blur passes (before main 3D render).
 * Writes blurred AO into ssaoBlurTex. Restores GL state afterward.
 */
export function renderSsaoPass(
  inst: GlInstance, cw: number, ch: number,
  needsPost: boolean, clearColor: readonly [number, number, number, number],
): void {
  if (!inst.ssao || !inst.ssaoDepthProg || !inst.ssaoDepthLocs) return;
  if (inst.ssaoWidth !== cw || inst.ssaoHeight !== ch) resizeSsao(inst, cw, ch);
  if (!inst.ssaoDepthFbo) return;

  const gl = inst.gl;
  const hw = halfRes(cw), hh = halfRes(ch);
  const cam = inst.camera;
  const sdl = inst.ssaoDepthLocs;
  const camFar = cam.far;

  // 1. Depth-only pass: render all entities to ssaoDepthFbo
  gl.bindFramebuffer(gl.FRAMEBUFFER, inst.ssaoDepthFbo);
  gl.viewport(0, 0, cw, ch);
  gl.clearColor(1, 1, 1, 1);
  gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
  gl.enable(gl.DEPTH_TEST);
  gl.disable(gl.BLEND); // depth is packed into all four channels, alpha included

  gl.useProgram(inst.ssaoDepthProg);
  const aspect = cw / ch;
  if (inst.ortho) {
    const halfH = cam.fov / 2;
    const halfW = halfH * aspect;
    mat4Ortho(-halfW, halfW, -halfH, halfH, cam.near, camFar);
  } else {
    mat4Perspective(cam.fov, aspect, cam.near, camFar);
  }
  gl.uniformMatrix4fv(sdl.uProjection, false, _projM);
  gl.uniformMatrix4fv(sdl.uView, false, mat4LookAt(
    [cam.x + cam.shakeX, cam.y + cam.shakeY, cam.z], cam.lookAt, cam.up,
  ));
  gl.uniform1f(sdl.uFar, camFar);

  drawSolids(inst, sdl.aPosition, sdl.uModel, true);

  // 2. SSAO sampling pass (half-res)
  if (inst.ssaoProg && inst.ssaoLocs && inst.ssaoFbo && inst.ssaoDepthTex) {
    gl.bindFramebuffer(gl.FRAMEBUFFER, inst.ssaoFbo);
    gl.viewport(0, 0, hw, hh);
    gl.disable(gl.DEPTH_TEST);
    gl.useProgram(inst.ssaoProg);
    const sl = inst.ssaoLocs;
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, inst.ssaoDepthTex);
    gl.uniform1i(sl.uDepth, 0);
    gl.uniform2f(sl.uTexelSize, 1.0 / cw, 1.0 / ch);
    gl.uniform1f(sl.uRadius, inst.ssao.radius);
    gl.uniform1f(sl.uBias, inst.ssao.bias);
    gl.uniform1f(sl.uIntensity, inst.ssao.intensity);
    gl.uniformMatrix4fv(sl.uProjection, false, _projM);
    gl.uniform1f(sl.uFar, camFar);

    if (inst.postQuadBuf) {
      gl.bindBuffer(gl.ARRAY_BUFFER, inst.postQuadBuf);
      gl.enableVertexAttribArray(sl.aPosition);
      gl.vertexAttribPointer(sl.aPosition, 2, gl.FLOAT, false, 0, 0);
      gl.drawArrays(gl.TRIANGLES, 0, 6);
    }
  }

  // 3. Bilateral blur pass (half-res, edge-preserving)
  if (inst.ssaoBlurProg && inst.ssaoBlurLocs && inst.ssaoBlurFbo && inst.ssaoTex && inst.ssaoDepthTex) {
    gl.bindFramebuffer(gl.FRAMEBUFFER, inst.ssaoBlurFbo);
    gl.viewport(0, 0, hw, hh);
    gl.useProgram(inst.ssaoBlurProg);
    const bl = inst.ssaoBlurLocs;
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, inst.ssaoTex);
    gl.uniform1i(bl.uTexture, 0);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, inst.ssaoDepthTex);
    gl.uniform1i(bl.uDepth, 1);
    gl.uniform2f(bl.uTexelSize, 1.0 / hw, 1.0 / hh);
    gl.activeTexture(gl.TEXTURE0);

    if (inst.postQuadBuf) {
      gl.bindBuffer(gl.ARRAY_BUFFER, inst.postQuadBuf);
      gl.enableVertexAttribArray(bl.aPosition);
      gl.vertexAttribPointer(bl.aPosition, 2, gl.FLOAT, false, 0, 0);
      gl.drawArrays(gl.TRIANGLES, 0, 6);
    }
  }

  // Restore state for main render
  gl.enable(gl.BLEND);
  gl.bindFramebuffer(gl.FRAMEBUFFER, needsPost ? inst.fboA : null);
  gl.viewport(0, 0, cw, ch);
  gl.clearColor(clearColor[0], clearColor[1], clearColor[2], clearColor[3]);
  gl.enable(gl.DEPTH_TEST);
}

/** The size of the AO and blur buffers along one side of the canvas. */
function halfRes(size: number): number {
  return Math.max(1, size >> 1);
}

/** Make the SSAO buffers for a canvas of `w` by `h`, in place of any made for another size. */
function resizeSsao(inst: GlInstance, w: number, h: number): void {
  const gl = inst.gl;
  gl.deleteFramebuffer(inst.ssaoDepthFbo);
  gl.deleteTexture(inst.ssaoDepthTex);
  gl.deleteRenderbuffer(inst.ssaoDepthRb);
  gl.deleteFramebuffer(inst.ssaoFbo);
  gl.deleteTexture(inst.ssaoTex);
  gl.deleteFramebuffer(inst.ssaoBlurFbo);
  gl.deleteTexture(inst.ssaoBlurTex);
  inst.ssaoWidth = w;
  inst.ssaoHeight = h;

  // Full-res depth FBO
  const depthResult = createFBO(gl, w, h, gl.DEPTH_COMPONENT16);
  inst.ssaoDepthFbo = depthResult?.fbo ?? null;
  inst.ssaoDepthTex = depthResult?.tex ?? null;
  inst.ssaoDepthRb = depthResult?.depth ?? null;
  gl.bindTexture(gl.TEXTURE_2D, inst.ssaoDepthTex);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
  gl.bindTexture(gl.TEXTURE_2D, null);

  // Half-res SSAO FBO
  const ssaoResult = createFBO(gl, halfRes(w), halfRes(h));
  inst.ssaoFbo = ssaoResult?.fbo ?? null;
  inst.ssaoTex = ssaoResult?.tex ?? null;

  // Half-res blur FBO
  const blurResult = createFBO(gl, halfRes(w), halfRes(h));
  inst.ssaoBlurFbo = blurResult?.fbo ?? null;
  inst.ssaoBlurTex = blurResult?.tex ?? null;
}

/** Make the SSAO programs. The first pass makes the buffers, at the canvas size it finds. */
export function initSsao(inst: GlInstance, createProgram: CreateProgram): void {
  const gl = inst.gl;
  initPostQuad(inst);

  // Compile SSAO depth program (non-instanced)
  const dp = createProgram(gl, SSAO_DEPTH_VERT_SRC, SSAO_DEPTH_FRAG_SRC);
  if (dp) {
    inst.ssaoDepthProg = dp;
    inst.ssaoDepthLocs = {
      aPosition:   gl.getAttribLocation(dp, "a_position"),
      uProjection: gl.getUniformLocation(dp, "u_projection")!,
      uView:       gl.getUniformLocation(dp, "u_view")!,
      uModel:      gl.getUniformLocation(dp, "u_model")!,
      uFar:        gl.getUniformLocation(dp, "u_far")!,
    };
  }

  // SSAO sampling program
  const sp = createProgram(gl, POST_VERT_SRC, SSAO_FRAG_SRC);
  if (sp) {
    inst.ssaoProg = sp;
    inst.ssaoLocs = {
      aPosition:   gl.getAttribLocation(sp, "a_position"),
      uDepth:      gl.getUniformLocation(sp, "u_depth")!,
      uTexelSize:  gl.getUniformLocation(sp, "u_texelSize")!,
      uRadius:     gl.getUniformLocation(sp, "u_radius")!,
      uBias:       gl.getUniformLocation(sp, "u_bias")!,
      uIntensity:  gl.getUniformLocation(sp, "u_intensity")!,
      uProjection: gl.getUniformLocation(sp, "u_projection")!,
      uFar:        gl.getUniformLocation(sp, "u_far")!,
    };
  }

  // Bilateral blur program
  const bp = createProgram(gl, POST_VERT_SRC, SSAO_BLUR_FRAG_SRC);
  if (bp) {
    inst.ssaoBlurProg = bp;
    inst.ssaoBlurLocs = {
      aPosition:  gl.getAttribLocation(bp, "a_position"),
      uTexture:   gl.getUniformLocation(bp, "u_texture")!,
      uDepth:     gl.getUniformLocation(bp, "u_depth")!,
      uTexelSize: gl.getUniformLocation(bp, "u_texelSize")!,
    };
  }

  // Composite program
  const cp = createProgram(gl, POST_VERT_SRC, SSAO_COMPOSITE_FRAG_SRC);
  if (cp) {
    inst.ssaoCompProg = cp;
    inst.ssaoCompLocs = {
      aPosition: gl.getAttribLocation(cp, "a_position"),
      uScene:    gl.getUniformLocation(cp, "u_scene")!,
      uSsao:     gl.getUniformLocation(cp, "u_ssao")!,
    };
  }
}
