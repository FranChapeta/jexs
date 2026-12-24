/**
 * Pictures as textures. A smooth one is blended between its pixels, and has smaller
 * copies of itself for when it is drawn small: read pixel by pixel, one that shrinks
 * skips most of them, and others each time it moves, which shimmers.
 */

import type { CreateProgram } from "./types.js";

type Picture = ImageBitmap | HTMLImageElement | HTMLCanvasElement;

/** The most samples taken along a surface that is seen at a slant. */
const SLANTED = 8;

const VERT = `#version 300 es
void main() {
  gl_Position = vec4(gl_VertexID == 1 ? 3.0 : -1.0, gl_VertexID == 2 ? 3.0 : -1.0, 0.0, 1.0);
}`;

// First, at level -1, the picture with its colors weighed by how solid they are, for
// its smaller copies not to take in the color of what isn't seen. Then each copy with
// its own colors back, and what isn't seen in the color of what is near it, as far as
// an edge is blended with, in this copy or the next smaller one.
const FRAG = `#version 300 es
precision highp float;
precision highp int;
precision highp sampler2D;
uniform sampler2D u_picture;
uniform sampler2D u_copies;
uniform ivec2 u_cells;
uniform ivec2 u_cell;
uniform int u_margin;
uniform int u_level;
out vec4 color;

// A cell's margin repeats the pixels at its edge
vec4 picture(ivec2 at) {
  ivec2 box = u_cell + 2 * u_margin, cell = at / box;
  vec2 inside = vec2(clamp(at - cell * box - u_margin, ivec2(0), u_cell - 1)) + 0.5;
  return texelFetch(u_picture, ivec2((vec2(cell) + inside / vec2(u_cell)) * vec2(textureSize(u_picture, 0)) / vec2(u_cells)), 0);
}

void main() {
  ivec2 at = ivec2(gl_FragCoord.xy);
  vec4 own = u_level > 0 ? vec4(0.0) : picture(at);
  if (u_level < 0) { color = vec4(own.rgb * own.a, own.a); return; }
  vec4 c = texelFetch(u_copies, at, u_level);
  if (c.a > 0.0) { color = vec4(u_level == 0 ? own.rgb : c.rgb / c.a, c.a); return; }
  vec4 near = vec4(0.0);
  ivec2 last = textureSize(u_copies, u_level) - 1;
  for (int i = 0; i < 49; i++) near += texelFetch(u_copies, clamp(at + ivec2(i % 7, i / 7) - 3, ivec2(0), last), u_level);
  color = vec4(near.a > 0.0 ? near.rgb / near.a : own.rgb, 0.0);
}`;

interface Copier { program: WebGLProgram; fbo: WebGLFramebuffer; vao: WebGLVertexArrayObject; at: (name: string) => WebGLUniformLocation | null }
const _copiers = new WeakMap<WebGL2RenderingContext, Copier | null>();

function findCopier(gl: WebGL2RenderingContext, createProgram: CreateProgram): Copier | null {
  let copier = _copiers.get(gl);
  if (copier === undefined) {
    const program = createProgram(gl, VERT, FRAG), fbo = gl.createFramebuffer(), vao = gl.createVertexArray();
    copier = program && fbo && vao ? { program, fbo, vao, at: (name) => gl.getUniformLocation(program, name) } : null;
    _copiers.set(gl, copier);
  }
  return copier;
}

function makeTexture(gl: WebGL2RenderingContext): WebGLTexture | null {
  const tex = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, tex);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
  return tex;
}

/** Upload a picture as a texture of hard pixels, or a smooth one. */
export function uploadPicture(gl: WebGL2RenderingContext, picture: Picture, smooth: boolean, createProgram: CreateProgram): WebGLTexture | null {
  const unit = gl.getParameter(gl.ACTIVE_TEXTURE);
  gl.activeTexture(gl.TEXTURE0);
  const bound = gl.getParameter(gl.TEXTURE_BINDING_2D), tex = makeTexture(gl);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, picture);
  gl.bindTexture(gl.TEXTURE_2D, bound);
  gl.activeTexture(unit);
  if (!smooth || !tex) return tex;
  const smoothed = smoothTexture(gl, tex, picture.width, picture.height, 1, 1, 0, createProgram);
  if (smoothed) gl.deleteTexture(tex);
  return smoothed ?? tex;
}

/** The frames of a sheet as a smooth texture that has margins between them, or they would run into each other, and where each is in it. */
export function smoothFrames(
  gl: WebGL2RenderingContext, sheet: WebGLTexture, width: number, height: number, cols: number, rows: number, createProgram: CreateProgram,
): { tex: WebGLTexture; w: number; h: number; frames: [number, number, number, number][] } | null {
  const cw = Math.max(1, Math.round(width / cols)), ch = Math.max(1, Math.round(height / rows));
  const margin = Math.min(16, 2 ** Math.max(1, Math.floor(Math.log2(Math.min(cw, ch) / 4))));
  const w = cols * (cw + 2 * margin), h = rows * (ch + 2 * margin);
  if (Math.max(w, h) > gl.getParameter(gl.MAX_TEXTURE_SIZE)) return null;
  const tex = smoothTexture(gl, sheet, width, height, cols, rows, margin, createProgram);
  if (!tex) return null;
  const frames: [number, number, number, number][] = [];
  for (let i = 0; i < cols * rows; i++) {
    const x = (i % cols) * (cw + 2 * margin) + margin, y = Math.floor(i / cols) * (ch + 2 * margin) + margin;
    frames.push([x / w, y / h, cw / w, ch / h]);
  }
  return { tex, w, h, frames };
}

/** A smooth copy of a texture of hard pixels, with a margin around each cell of it. It leaves all that is being drawn as it was. */
function smoothTexture(
  gl: WebGL2RenderingContext, picture: WebGLTexture, width: number, height: number, cols: number, rows: number, margin: number, createProgram: CreateProgram,
): WebGLTexture | null {
  const copier = findCopier(gl, createProgram);
  if (!copier) return null;
  const cw = Math.max(1, Math.round(width / cols)), ch = Math.max(1, Math.round(height / rows));
  const w = cols * (cw + 2 * margin), h = rows * (ch + 2 * margin);
  // A copy half the size again reaches twice as far across the margins
  const levels = 1 + Math.floor(Math.log2(margin > 0 ? margin / 2 : Math.max(w, h)));

  const program = gl.getParameter(gl.CURRENT_PROGRAM), vao = gl.getParameter(gl.VERTEX_ARRAY_BINDING), fbo = gl.getParameter(gl.FRAMEBUFFER_BINDING);
  const viewport = gl.getParameter(gl.VIEWPORT), mask = gl.getParameter(gl.COLOR_WRITEMASK), unit = gl.getParameter(gl.ACTIVE_TEXTURE);
  const on = [gl.BLEND, gl.DEPTH_TEST, gl.SCISSOR_TEST, gl.CULL_FACE, gl.STENCIL_TEST].filter(cap => gl.isEnabled(cap));
  gl.activeTexture(gl.TEXTURE1);
  const bound1 = gl.getParameter(gl.TEXTURE_BINDING_2D);
  gl.activeTexture(gl.TEXTURE0);
  const bound0 = gl.getParameter(gl.TEXTURE_BINDING_2D);

  const copies = makeTexture(gl);
  gl.texStorage2D(gl.TEXTURE_2D, levels, gl.RGBA8, w, h);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST_MIPMAP_NEAREST);
  const smooth = makeTexture(gl);
  gl.texStorage2D(gl.TEXTURE_2D, levels, gl.RGBA8, w, h);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  const slanted = gl.getExtension("EXT_texture_filter_anisotropic");
  if (slanted) gl.texParameterf(gl.TEXTURE_2D, slanted.TEXTURE_MAX_ANISOTROPY_EXT, Math.min(SLANTED, gl.getParameter(slanted.MAX_TEXTURE_MAX_ANISOTROPY_EXT)));

  for (const cap of on) gl.disable(cap);
  gl.colorMask(true, true, true, true);
  gl.useProgram(copier.program);
  gl.bindVertexArray(copier.vao);
  gl.bindFramebuffer(gl.FRAMEBUFFER, copier.fbo);
  gl.uniform1i(copier.at("u_picture"), 0);
  gl.uniform1i(copier.at("u_copies"), 1);
  gl.uniform2i(copier.at("u_cells"), cols, rows);
  gl.uniform2i(copier.at("u_cell"), cw, ch);
  gl.uniform1i(copier.at("u_margin"), margin);
  gl.bindTexture(gl.TEXTURE_2D, picture);
  gl.activeTexture(gl.TEXTURE1);
  gl.bindTexture(gl.TEXTURE_2D, null);
  for (let level = -1; level < levels; level++) {
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, level < 0 ? copies : smooth, Math.max(0, level));
    gl.viewport(0, 0, Math.max(1, w >> Math.max(0, level)), Math.max(1, h >> Math.max(0, level)));
    gl.uniform1i(copier.at("u_level"), level);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    if (level >= 0) continue;
    gl.bindTexture(gl.TEXTURE_2D, copies);
    gl.generateMipmap(gl.TEXTURE_2D);
  }
  gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, null, 0);
  gl.deleteTexture(copies);

  gl.bindTexture(gl.TEXTURE_2D, bound1);
  gl.activeTexture(gl.TEXTURE0);
  gl.bindTexture(gl.TEXTURE_2D, bound0);
  gl.activeTexture(unit);
  gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
  gl.bindVertexArray(vao);
  gl.useProgram(program);
  gl.colorMask(mask[0], mask[1], mask[2], mask[3]);
  gl.viewport(viewport[0], viewport[1], viewport[2], viewport[3]);
  for (const cap of on) gl.enable(cap);
  return smooth;
}
