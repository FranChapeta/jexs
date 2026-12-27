/**
 * Pictures as textures. A smooth one is blended between its pixels, and has smaller
 * copies of itself for when it is drawn small: read pixel by pixel, one that shrinks
 * skips most of them, and others each time it moves, which shimmers.
 */

import type { TextureWrap } from "@jexs/physics";
import { compressTexture, type Holds } from "./compress.js";
import type { CreateProgram, GlInstance, TextureInfo } from "./types.js";
import { createProgram, setBlendMode } from "./program.js";
import { CUT_EDGE } from "./shaders.js";
import { stepAside } from "./stepAside.js";
import { runInSlice } from "./uploads.js";

type Picture = ImageBitmap | HTMLImageElement | HTMLCanvasElement;

/** The most samples taken along a surface that is seen at a slant. */
const SLANTED = 8;

/** In how many places across and down `keepCoverage` looks at a picture. An odd number, for them to be between its pixels as well as on them. */
const LOOKED_AT = 127;

const VERT = `#version 300 es
void main() {
  gl_Position = vec4(gl_VertexID == 1 ? 3.0 : -1.0, gl_VertexID == 2 ? 3.0 : -1.0, 0.0, 1.0);
}`;

// First, at level -1, the picture with its colors weighed by how solid they are, for
// its smaller copies not to take in the color of what isn't seen. Then each copy with
// its own colors back, and what isn't seen in the color of what is near it, as far as
// an edge is blended with, in this copy or the next smaller one. For `keepCoverage`, at
// level -2, an alpha to blend with that of a copy, or under 0 how a copy looks: -1 the first.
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
uniform float u_alpha;
out vec4 color;

// A cell's margin repeats the pixels at its edge
vec4 picture(ivec2 at) {
  ivec2 box = u_cell + 2 * u_margin, cell = at / box;
  vec2 inside = vec2(clamp(at - cell * box - u_margin, ivec2(0), u_cell - 1)) + 0.5;
  return texelFetch(u_picture, ivec2((vec2(cell) + inside / vec2(u_cell)) * vec2(textureSize(u_picture, 0)) / vec2(u_cells)), 0);
}

void main() {
  if (u_level == -2) { color = u_alpha < 0.0 ? textureLod(u_copies, mod(gl_FragCoord.xy, ${LOOKED_AT}.0) / ${LOOKED_AT}.0, -u_alpha - 1.0) : vec4(u_alpha); return; }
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
/** How many copies a texture has that `smoothTexture` made, itself included. The card would be waited for to tell. */
const _levels = new WeakMap<WebGLTexture, number>();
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

/** The most samples along a slant a card can take, once asked for, as it is waited for then. */
const _slants = new WeakMap<WebGL2RenderingContext, number>();

/** Have the bound texture stay sharp along a surface that is seen at a slant. */
export function smoothSlants(gl: WebGL2RenderingContext): void {
  const slanted = gl.getExtension("EXT_texture_filter_anisotropic");
  if (!slanted) return;
  const most: number = _slants.get(gl) ?? gl.getParameter(slanted.MAX_TEXTURE_MAX_ANISOTROPY_EXT);
  _slants.set(gl, most);
  gl.texParameterf(gl.TEXTURE_2D, slanted.TEXTURE_MAX_ANISOTROPY_EXT, Math.min(SLANTED, most));
}

/** Have the bound texture be read from its smaller copies, and blended between its pixels. */
function smoothBound(gl: WebGL2RenderingContext): void {
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  smoothSlants(gl);
}

/** Have a texture go on past its edges, across and down. */
export function setWrap(gl: WebGL2RenderingContext, tex: WebGLTexture, [across, down]: TextureWrap[]): void {
  const wraps = { repeat: gl.REPEAT, clamp: gl.CLAMP_TO_EDGE, mirror: gl.MIRRORED_REPEAT };
  gl.bindTexture(gl.TEXTURE_2D, tex);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, wraps[across]);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, wraps[down]);
  gl.bindTexture(gl.TEXTURE_2D, null);
}

/** Upload a picture as a texture of hard pixels, or a smooth one. The card makes the smaller copies of one that is `solid`: all colors in it are seen. */
export function uploadPicture(gl: WebGL2RenderingContext, picture: Picture, smooth: boolean, createProgram: CreateProgram, solid = false): WebGLTexture | null {
  const unit = gl.getParameter(gl.ACTIVE_TEXTURE);
  gl.activeTexture(gl.TEXTURE0);
  const bound = gl.getParameter(gl.TEXTURE_BINDING_2D), tex = makeTexture(gl);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, picture);
  if (smooth && solid) {
    gl.generateMipmap(gl.TEXTURE_2D);
    smoothBound(gl);
  }
  gl.bindTexture(gl.TEXTURE_2D, bound);
  gl.activeTexture(unit);
  if (!smooth || solid || !tex) return tex;
  const smoothed = smoothTexture(gl, tex, picture.width, picture.height, 1, 1, 0, createProgram);
  if (smoothed) gl.deleteTexture(tex);
  return smoothed ?? tex;
}

/** Make a texture of a picture, a smooth one unless told not to. */
export function createTexture(gl: WebGL2RenderingContext, picture: Picture, smooth = true, solid = false): WebGLTexture | null {
  return uploadPicture(gl, picture, smooth, createProgram, solid);
}

/** Have a texture that holds distances and not colors blended between its pixels, but not read from smaller copies, which mean nothing. */
export function smoothDistances(gl: WebGL2RenderingContext, tex: WebGLTexture): void {
  gl.bindTexture(gl.TEXTURE_2D, tex);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.bindTexture(gl.TEXTURE_2D, null);
}

/** Have a name stand for a picture, or for none, and free the one it stood for. */
export function setTexture({ gl, textures, msdfFonts }: GlInstance, name: string, info: TextureInfo | null): void {
  const old = textures.get(name);
  if (info) textures.set(name, info);
  else textures.delete(name);
  // That of a camera is the camera's to free
  if (!old || old.live || old.tex === info?.tex) return;
  for (const font of msdfFonts.values()) {
    if (!info || font.tex !== old.tex) continue;
    Object.assign(font, { tex: info.tex, w: info.w, h: info.h });
    smoothDistances(gl, info.tex);
  }
  gl.deleteTexture(old.tex);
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

  const goBack = stepAside(gl);
  const copies = makeTexture(gl);
  gl.texStorage2D(gl.TEXTURE_2D, levels, gl.RGBA8, w, h);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST_MIPMAP_NEAREST);
  const smooth = makeTexture(gl);
  gl.texStorage2D(gl.TEXTURE_2D, levels, gl.RGBA8, w, h);
  smoothBound(gl);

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
  goBack();
  if (smooth) _levels.set(smooth, levels);
  return smooth;
}

/**
 * Have the smaller copies of a picture that shapes are cut out by show as much of it as the picture
 * does. What is thin gets less solid the smaller it is, and would go missing once under the cutoff.
 * How much they show is told by the card, a frame or two later so as not to wait for it, and they stay as they are until then.
 */
export function keepCoverage(inst: GlInstance, texture: TextureInfo, cutoff: number): void {
  const { gl } = inst, copier = _copiers.get(gl);
  if (texture.cutoff !== undefined || texture.solid || texture.compressed || !copier) return;
  texture.cutoff = cutoff;
  // It can only be drawn to until it is compressed
  const { loose } = texture;
  texture.loose = false;
  const goBack = stepAside(gl), looked = makeTexture(gl);
  gl.bindTexture(gl.TEXTURE_2D, texture.tex);
  const levels = _levels.get(texture.tex) ?? 1;
  gl.useProgram(copier.program);
  gl.bindVertexArray(copier.vao);
  gl.bindFramebuffer(gl.FRAMEBUFFER, copier.fbo);
  gl.uniform1i(copier.at("u_copies"), 0);
  gl.uniform1i(copier.at("u_picture"), 1);
  gl.uniform1i(copier.at("u_level"), -2);

  // Every copy as it is drawn, blended between its pixels, where what is thin is less solid again. One above
  // another, to be read at once
  gl.bindTexture(gl.TEXTURE_2D, looked);
  gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA8, LOOKED_AT, LOOKED_AT * levels);
  gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, looked, 0);
  gl.bindTexture(gl.TEXTURE_2D, texture.tex);
  for (let level = 0; level < levels; level++) {
    gl.viewport(0, level * LOOKED_AT, LOOKED_AT, LOOKED_AT);
    gl.uniform1f(copier.at("u_alpha"), -1 - level);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }
  const size = LOOKED_AT * LOOKED_AT * levels * 4, read = gl.createBuffer();
  gl.bindBuffer(gl.PIXEL_PACK_BUFFER, read);
  gl.bufferData(gl.PIXEL_PACK_BUFFER, size, gl.STREAM_READ);
  gl.readPixels(0, 0, LOOKED_AT, LOOKED_AT * levels, gl.RGBA, gl.UNSIGNED_BYTE, 0);
  gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
  const sync = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
  gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, null, 0);
  gl.deleteTexture(looked);
  goBack();
  gl.flush();

  const finish = () => {
    if (inst.destroyed) return;
    if (sync && gl.clientWaitSync(sync, 0, 0) === gl.TIMEOUT_EXPIRED) {
      setTimeout(look, 4);
      return;
    }
    const pixels = new Uint8Array(size), names = [...inst.textures].filter(([, info]) => info.tex === texture.tex).map(([name]) => name);
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, read);
    // It may have been freed meanwhile
    if (names.length > 0) gl.getBufferSubData(gl.PIXEL_PACK_BUFFER, 0, pixels);
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
    gl.deleteBuffer(read);
    gl.deleteSync(sync);
    if (names.length === 0) return;
    let kept = texture;
    if (thicken(gl, copier, texture, cutoff, levels, pixels)) {
      // As another, for shadows that are kept to be drawn again with it
      kept = { ...texture };
      for (const name of names) inst.textures.set(name, kept);
      inst.store.onChange?.();
    }
    kept.loose = loose;
    void compressPicture(inst, kept, "clear");
  };
  const look = () => void runInSlice(finish).catch(error => { console.error("[GL] The smaller copies of a texture stay thinner than it:", error); });
  look();
}

/** Multiply the alpha of the smaller copies of a picture, for as much of each to show as of the first by what was read of them. Gives whether any was changed. */
function thicken(gl: WebGL2RenderingContext, copier: Copier, texture: TextureInfo, cutoff: number, levels: number, pixels: Uint8Array): boolean {
  const goBack = stepAside(gl);
  // What is drawn to can't be there to be read as well
  gl.bindTexture(gl.TEXTURE_2D, null);
  gl.useProgram(copier.program);
  gl.bindVertexArray(copier.vao);
  gl.bindFramebuffer(gl.FRAMEBUFFER, copier.fbo);
  gl.uniform1i(copier.at("u_level"), -2);
  gl.enable(gl.BLEND);

  let whole = 0, isChanged = false;
  for (let level = 0; level < levels; level++) {
    const counts = new Array<number>(256).fill(0), first = LOOKED_AT * LOOKED_AT * level * 4;
    for (let i = 3; i < LOOKED_AT * LOOKED_AT * 4; i += 4) counts[pixels[first + i]]++;
    /** How much of this copy shows, with its alpha multiplied, as the 3D shader has it. */
    const shown = (by: number) => counts.reduce((sum, count, alpha) =>
      sum + count * Math.min(1, Math.max(0, (alpha / 255 * by - cutoff) / CUT_EDGE + 0.5)), 0) / (LOOKED_AT * LOOKED_AT);
    if (level === 0) whole = shown(1);
    if (Math.abs(shown(1) - whole) < 0.002) continue;

    let least = 0, by = 16;
    for (let i = 0; i < 16; i++) {
      const middle = (least + by) / 2;
      if (shown(middle) < whole) least = middle;
      else by = middle;
    }
    isChanged = true;
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texture.tex, level);
    gl.viewport(0, 0, Math.max(1, texture.w >> level), Math.max(1, texture.h >> level));
    // Blending multiplies what is there by up to 1, or adds up to as much again
    for (let left = by; Math.abs(left - 1) > 0.001;) {
      const step = Math.min(left, 2);
      gl.blendFuncSeparate(gl.ZERO, gl.ONE, step < 1 ? gl.ZERO : gl.DST_ALPHA, step < 1 ? gl.SRC_ALPHA : gl.ONE);
      gl.uniform1f(copier.at("u_alpha"), step < 1 ? step : step - 1);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      left /= step;
    }
  }
  gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, null, 0);
  setBlendMode(gl, undefined);
  goBack();
  return isChanged;
}

/** How many bytes of pictures may wait to be compressed before no more are to be loaded. */
const MOST_WHOLE = 2 ** 28;

let _whole = 0;

/**
 * Have the card keep a picture compressed from now on, if it may be, once that is made. One that is being changed by
 * `keepCoverage` is after that. What loads pictures waits for what this gives, for not too many to be whole at once.
 */
export async function compressPicture(inst: GlInstance, texture: TextureInfo, holds: Holds): Promise<void> {
  if (!texture.loose) return;
  texture.loose = false;
  const size = texture.w * texture.h * 4;
  _whole += size;
  const work = replaceWhole(inst, texture, holds).finally(() => { _whole -= size; });
  if (_whole > MOST_WHOLE) await work;
}

async function replaceWhole(inst: GlInstance, texture: TextureInfo, holds: Holds): Promise<void> {
  const { gl } = inst, { tex: whole, w, h, wrap = ["clamp", "clamp"] } = texture;
  const sharing = () => [...inst.textures.values()].filter(({ tex }) => tex === whole);
  // It may have been freed meanwhile, or be the letters of a font, whose edges have to be exact
  const isWanted = () => !inst.destroyed && sharing().length > 0 && ![...inst.msdfFonts.values()].some(({ tex }) => tex === whole);
  try {
    const tex = await compressTexture(gl, whole, w, h, holds, isWanted);
    if (!tex) return;
    if (!isWanted()) {
      gl.deleteTexture(tex);
      return;
    }
    gl.bindTexture(gl.TEXTURE_2D, tex);
    smoothBound(gl);
    setWrap(gl, tex, wrap);
    for (const info of sharing()) Object.assign(info, { tex, compressed: true });
    gl.deleteTexture(whole);
  } catch (error) {
    console.error("[GL] A texture could not be compressed, and is kept as it is:", error);
  }
}
