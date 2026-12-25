/**
 * Post-processing pipeline: FBO management, bloom, blur, FXAA, transitions.
 * Extracted from GlNode.ts for modularity.
 */

import type { CreateProgram, GlInstance, SceneFBO } from "./types.js";
import {
  POST_VERT_SRC, POST_FRAG_SRC, BLUR_FRAG_SRC, FXAA_FRAG_SRC,
  BLOOM_BRIGHT_FRAG_SRC, BLOOM_COMPOSITE_FRAG_SRC,
  POST_QUAD_VERTS,
} from "./shaders.js";

/** Whether what is on the canvas goes through any effect once it is drawn. */
export function hasEffects(inst: GlInstance): boolean {
  return inst.blur !== null || inst.transition !== null || inst.fxaa || inst.bloom !== null;
}

/** Let go of the FBOs, which are made again when they are next needed. */
export function deleteFBOs(inst: GlInstance): void {
  const { gl } = inst;
  for (const fbo of [inst.fboA, inst.fboB, ...inst.bloomFbos.map(half => half.fbo)]) gl.deleteFramebuffer(fbo);
  for (const tex of [inst.fboTexA, inst.fboTexB, ...inst.bloomFbos.map(half => half.tex)]) gl.deleteTexture(tex);
  if (inst.fboMask) deleteSceneFBO(gl, inst.fboMask);
  if (inst.fboScene) deleteSceneFBO(gl, inst.fboScene);
  inst.fboMask = inst.fboScene = inst.fboA = inst.fboB = null;
  inst.fboTexA = inst.fboTexB = null;
  inst.bloomFbos = [];
}

/** A framebuffer to draw a scene into that is like the canvas, as smooth at its edges and with 24 bits of depth, or that of another scene of its size. */
export function createSceneFBO(gl: WebGL2RenderingContext, width: number, height: number, shared?: WebGLRenderbuffer): SceneFBO | null {
  const fbo = gl.createFramebuffer(), color = gl.createRenderbuffer(), depth = shared ?? gl.createRenderbuffer();
  if (!fbo || !color || !depth) return null;
  gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  const samples = gl.getParameter(gl.SAMPLES);
  gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
  for (const [buffer, format, attachment] of [
    [color, gl.RGBA8, gl.COLOR_ATTACHMENT0], [depth, gl.DEPTH_COMPONENT24, gl.DEPTH_ATTACHMENT],
  ] as const) {
    gl.bindRenderbuffer(gl.RENDERBUFFER, buffer);
    if (buffer !== shared) gl.renderbufferStorageMultisample(gl.RENDERBUFFER, samples, format, width, height);
    gl.framebufferRenderbuffer(gl.FRAMEBUFFER, attachment, gl.RENDERBUFFER, buffer);
  }
  gl.bindRenderbuffer(gl.RENDERBUFFER, null);
  gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  return { fbo, color, depth };
}

export function deleteSceneFBO(gl: WebGL2RenderingContext, { fbo, color, depth }: SceneFBO): void {
  gl.deleteFramebuffer(fbo);
  gl.deleteRenderbuffer(color);
  gl.deleteRenderbuffer(depth);
}

/** Rebuild the post-processing FBOs at the given size. Returns true if they are ready. */
function resizeFBOs(inst: GlInstance, w: number, h: number): boolean {
  const gl = inst.gl;
  deleteFBOs(inst);

  const a = createFBO(gl, w, h);
  const b = createFBO(gl, w, h);
  if (!a || !b) return false;

  inst.fboA = a.fbo; inst.fboTexA = a.tex;
  inst.fboB = b.fbo; inst.fboTexB = b.tex;
  inst.fboWidth = w; inst.fboHeight = h;

  // Turning an effect on brings neither jagged edges nor z-fighting
  inst.fboScene = createSceneFBO(gl, w, h);
  return true;
}

/** Make the quad every full-screen pass draws, once for the post effects and SSAO alike. */
export function initPostQuad(inst: GlInstance): void {
  if (inst.postQuadBuf) return;
  const gl = inst.gl;
  inst.postQuadBuf = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, inst.postQuadBuf);
  gl.bufferData(gl.ARRAY_BUFFER, POST_QUAD_VERTS, gl.STATIC_DRAW);
}

/**
 * Ensure post-processing FBOs exist and match the size of what is drawn to, and that every effect
 * now on has its programs: one can be turned on long after the FBOs were made.
 * Returns true if FBOs are ready.
 */
export function ensureFBOs(inst: GlInstance, createProgramFn: CreateProgram): boolean {
  const gl = inst.gl;
  const { width: w, height: h } = inst.target;
  const sized = inst.fboA && inst.fboWidth === w && inst.fboHeight === h;
  if (!sized && !resizeFBOs(inst, w, h)) return false;

  // Lazy-init post-process programs and quad buffer
  if (!inst.postProg) {
    const pp = createProgramFn(gl, POST_VERT_SRC, POST_FRAG_SRC);
    const bp = createProgramFn(gl, POST_VERT_SRC, BLUR_FRAG_SRC);
    inst.postProg = pp;
    inst.blurProg = bp;
    if (pp) inst.postLocs = {
      uTexture: gl.getUniformLocation(pp, "u_texture")!, uOpacity: gl.getUniformLocation(pp, "u_opacity")!,
      aPosition: gl.getAttribLocation(pp, "a_position"),
    };
    if (bp) inst.blurLocs = {
      uTexture: gl.getUniformLocation(bp, "u_texture")!, uDirection: gl.getUniformLocation(bp, "u_direction")!,
      uReads: gl.getUniformLocation(bp, "u_reads")!, aPosition: gl.getAttribLocation(bp, "a_position"),
    };
    initPostQuad(inst);
  }
  // FXAA program
  if (!inst.fxaaProg && inst.fxaa) {
    const fp = createProgramFn(gl, POST_VERT_SRC, FXAA_FRAG_SRC);
    inst.fxaaProg = fp;
    if (fp) inst.fxaaLocs = {
      uTexture: gl.getUniformLocation(fp, "u_texture")!,
      uTexelSize: gl.getUniformLocation(fp, "u_texelSize")!,
      aPosition: gl.getAttribLocation(fp, "a_position"),
    };
  }
  // Bloom programs
  if (!inst.bloomBrightProg && inst.bloom) {
    const bbp = createProgramFn(gl, POST_VERT_SRC, BLOOM_BRIGHT_FRAG_SRC);
    inst.bloomBrightProg = bbp;
    if (bbp) inst.bloomBrightLocs = {
      uTexture: gl.getUniformLocation(bbp, "u_texture")!,
      uTexelSize: gl.getUniformLocation(bbp, "u_texelSize")!,
      uThreshold: gl.getUniformLocation(bbp, "u_threshold")!,
      aPosition: gl.getAttribLocation(bbp, "a_position"),
    };
    const bcp = createProgramFn(gl, POST_VERT_SRC, BLOOM_COMPOSITE_FRAG_SRC);
    inst.bloomCompProg = bcp;
    if (bcp) inst.bloomCompLocs = {
      uTexture: gl.getUniformLocation(bcp, "u_texture")!,
      uBloom: gl.getUniformLocation(bcp, "u_bloom")!,
      uIntensity: gl.getUniformLocation(bcp, "u_intensity")!,
      aPosition: gl.getAttribLocation(bcp, "a_position"),
    };
  }
  if (inst.bloom && inst.bloomFbos.length === 0) {
    const half = () => createFBO(gl, Math.max(1, w >> 1), Math.max(1, h >> 1)) ?? [];
    inst.bloomFbos = [half(), half()].flat();
  }
  return true;
}

export function parseBloom(raw: unknown): { threshold: number; intensity: number; radius: number } | null {
  if (raw && typeof raw === "object") {
    return {
      threshold: Number((raw as Record<string, unknown>)["threshold"] ?? 0.8),
      intensity: Number((raw as Record<string, unknown>)["intensity"] ?? 0.5),
      radius: Number((raw as Record<string, unknown>)["radius"] ?? 4),
    };
  }
  return raw ? { threshold: 0.8, intensity: 0.5, radius: 4 } : null;
}

/**
 * A framebuffer drawing into a texture. A pass that depth-tests what it draws
 * needs `depthFormat`, for a depth buffer beside it: with none attached, every
 * fragment passes the test. The fullscreen passes go without.
 */
export function createFBO(
  gl: WebGL2RenderingContext, w: number, h: number, depthFormat?: number,
): { fbo: WebGLFramebuffer; tex: WebGLTexture; depth: WebGLRenderbuffer | null } | null {
  const fbo = gl.createFramebuffer();
  const tex = gl.createTexture();
  if (!fbo || !tex) return null;
  gl.bindTexture(gl.TEXTURE_2D, tex);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
  gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
  let depth: WebGLRenderbuffer | null = null;
  if (depthFormat !== undefined) {
    depth = gl.createRenderbuffer();
    gl.bindRenderbuffer(gl.RENDERBUFFER, depth);
    gl.renderbufferStorage(gl.RENDERBUFFER, depthFormat, w, h);
    gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.RENDERBUFFER, depth);
    gl.bindRenderbuffer(gl.RENDERBUFFER, null);
  }
  gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  gl.bindTexture(gl.TEXTURE_2D, null);
  return { fbo, tex, depth };
}

export function drawFullscreenQuad(inst: GlInstance, prog: WebGLProgram, aPos: number): void {
  const gl = inst.gl;
  gl.useProgram(prog);
  gl.bindBuffer(gl.ARRAY_BUFFER, inst.postQuadBuf);
  gl.enableVertexAttribArray(aPos);
  gl.vertexAttribPointer(aPos, 2, gl.FLOAT, false, 0, 0);
  gl.drawArrays(gl.TRIANGLES, 0, 6);
}

/**
 * Where a blur of `radius` reads along a line, up to 8 steps away: for each read how many steps from the middle it is,
 * and its weight. Those but the first are read on both sides. Each is between two steps, where the card gives both
 * as one, mixed by how near they are. A step beyond `reach` has no weight.
 */
export function findBlurReads(radius: number, reach: number): Float32Array {
  const weigh = (step: number) => step > reach ? 0 : Math.exp(-0.5 * step * step / (radius * radius));
  const reads = new Float32Array(10);
  let total = 1;
  for (let step = 1; step < 8; step += 2) {
    const near = weigh(step), far = weigh(step + 1), both = near + far;
    if (both > 0) reads.set([step + far / both, both], step + 1);
    total += both * 2;
  }
  reads[1] = 1;
  for (let i = 1; i < 10; i += 2) reads[i] /= total;
  return reads;
}

/**
 * Run the full post-processing chain (bloom → blur → FXAA → transition → blit).
 * Returns the number of draw calls issued.
 */
export function applyPostProcessing(inst: GlInstance, cw: number, ch: number): number {
  const gl = inst.gl;
  const output = inst.target.fbo;
  // A pixel of the canvas in what is drawn to, as far as the blurs go
  const pixel = inst.vpHeight / inst.canvasViewHeight, pixelX = pixel / cw, pixelY = pixel / ch;
  let drawCalls = 0;

  // The samples of each pixel of the scene become one, in a texture the passes can read
  gl.bindFramebuffer(gl.READ_FRAMEBUFFER, inst.drawnTo);
  gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, inst.fboA);
  gl.blitFramebuffer(0, 0, cw, ch, 0, 0, cw, ch, gl.COLOR_BUFFER_BIT, gl.NEAREST);
  gl.invalidateFramebuffer(gl.READ_FRAMEBUFFER, [gl.COLOR_ATTACHMENT0, gl.DEPTH_ATTACHMENT]);

  // Disable blending for post-process passes
  gl.disable(gl.BLEND);

  type Picture = GlInstance["bloomFbos"][number];
  /** What the frame is in so far, and what the next pass draws it into: a texture can't be read while it is drawn into. */
  let shown: Picture = { fbo: inst.fboA!, tex: inst.fboTexA! }, next: Picture = { fbo: inst.fboB!, tex: inst.fboTexB! };

  /** Blur `from` along both directions, by way of `over` and back into it. A step is as many pixels of the canvas. */
  const blur = (from: Picture, over: Picture, radius: number, reach: number, step: number) => {
    const bl = inst.blurLocs!;
    gl.useProgram(inst.blurProg);
    gl.activeTexture(gl.TEXTURE0);
    gl.uniform1i(bl.uTexture, 0);
    gl.uniform2fv(bl.uReads, findBlurReads(radius, reach));
    for (const [{ tex }, { fbo }, x, y] of [[from, over, pixelX * step, 0], [over, from, 0, pixelY * step]] as const) {
      gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
      gl.clear(gl.COLOR_BUFFER_BIT);
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.uniform2f(bl.uDirection, x, y);
      drawFullscreenQuad(inst, inst.blurProg!, bl.aPosition);
      drawCalls++;
    }
  };

  // Bloom: extract bright → blur → composite
  const [glow, over] = inst.bloomFbos;
  if (inst.bloom && inst.bloomBrightProg && inst.bloomBrightLocs && inst.bloomCompProg && inst.bloomCompLocs && inst.blurProg && over) {
    const bloom = inst.bloom;
    const bbl = inst.bloomBrightLocs, bcl = inst.bloomCompLocs;

    // 1. Extract bright pixels, at half the size
    gl.viewport(0, 0, Math.max(1, cw >> 1), Math.max(1, ch >> 1));
    gl.bindFramebuffer(gl.FRAMEBUFFER, glow.fbo);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, shown.tex);
    gl.useProgram(inst.bloomBrightProg);
    gl.uniform1i(bbl.uTexture, 0);
    gl.uniform2f(bbl.uTexelSize, 1 / cw, 1 / ch);
    gl.uniform1f(bbl.uThreshold, bloom.threshold);
    drawFullscreenQuad(inst, inst.bloomBrightProg, bbl.aPosition);
    drawCalls++;

    // 2. Blur them, as far as `glBlur` does
    blur(glow, over, bloom.radius / 2, 4, 2);
    gl.viewport(0, 0, cw, ch);

    // 3. Composite: scene + bloom
    gl.bindFramebuffer(gl.FRAMEBUFFER, next.fbo);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.useProgram(inst.bloomCompProg);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, shown.tex); // scene
    gl.uniform1i(bcl.uTexture, 0);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, glow.tex); // bloom
    gl.uniform1i(bcl.uBloom, 1);
    gl.uniform1f(bcl.uIntensity, bloom.intensity);
    drawFullscreenQuad(inst, inst.bloomCompProg, bcl.aPosition);
    gl.activeTexture(gl.TEXTURE0); // restore
    drawCalls++;

    [shown, next] = [next, shown];
  }

  // Blur: two-pass separable Gaussian (horizontal then vertical)
  if (inst.blur && inst.blurProg) blur(shown, next, inst.blur.radius, 8, 1);

  // FXAA: anti-aliasing pass
  if (inst.fxaa && inst.fxaaProg && inst.fxaaLocs) {
    const fl = inst.fxaaLocs;
    const hasMore = !!(inst.transition);
    gl.bindFramebuffer(gl.FRAMEBUFFER, hasMore ? next.fbo : output);
    if (hasMore) gl.clear(gl.COLOR_BUFFER_BIT);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, shown.tex);
    gl.useProgram(inst.fxaaProg);
    gl.uniform1i(fl.uTexture, 0);
    gl.uniform2f(fl.uTexelSize, 1 / cw, 1 / ch);
    drawFullscreenQuad(inst, inst.fxaaProg, fl.aPosition);
    drawCalls++;
    if (hasMore) [shown, next] = [next, shown];
  }

  // Transition: fade
  if (inst.transition && inst.postProg && inst.postLocs) {
    gl.bindFramebuffer(gl.FRAMEBUFFER, output);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, shown.tex);
    const pp = inst.postProg, pl = inst.postLocs;
    gl.useProgram(pp);
    gl.uniform1i(pl.uTexture, 0);
    const t = Math.min(inst.transition.elapsed / inst.transition.duration, 1);
    gl.uniform1f(pl.uOpacity, t);
    drawFullscreenQuad(inst, pp, pl.aPosition);
    drawCalls++;
  } else if (!inst.fxaa || !inst.fxaaProg) {
    // If no FXAA and no transition, copy the frame as it is
    gl.bindFramebuffer(gl.FRAMEBUFFER, output);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, shown.tex);
    const pp = inst.postProg!, pl = inst.postLocs!;
    gl.useProgram(pp);
    gl.uniform1i(pl.uTexture, 0);
    gl.uniform1f(pl.uOpacity, 1.0);
    drawFullscreenQuad(inst, pp, pl.aPosition);
    drawCalls++;
  }

  // Restore blend state
  gl.enable(gl.BLEND);
  gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA);

  return drawCalls;
}
