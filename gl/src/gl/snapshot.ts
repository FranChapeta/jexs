/** Turning a frame that was drawn into a texture into a picture file. */

import type { CreateProgram, GlInstance } from "./types.js";
import { POST_VERT_SRC, SNAPSHOT_FRAG_SRC } from "./shaders.js";
import { createFBO, drawFullscreenQuad } from "./postProcess.js";

export const SNAPSHOT_FORMATS = ["png", "jpeg", "webp"] as const;

export type SnapshotFormat = (typeof SNAPSHOT_FORMATS)[number];

/** The longest side of a picture the card can draw. */
export function findMostPixels(gl: WebGL2RenderingContext): number {
  return Math.min(gl.getParameter(gl.MAX_TEXTURE_SIZE), gl.getParameter(gl.MAX_RENDERBUFFER_SIZE), ...gl.getParameter(gl.MAX_VIEWPORT_DIMS));
}

/** The width and height of a snapshot of a canvas: a side that isn't given follows from the other and the canvas's shape. */
export function sizeSnapshot(canvas: { width: number; height: number }, width?: number, height?: number): [number, number] {
  const shape = canvas.width / canvas.height;
  const w = width ?? (height === undefined ? canvas.width : height * shape);
  return [w, height ?? w / shape].map(side => Math.max(1, Math.round(side))) as [number, number];
}

/** The pixels of a frame drawn into `frame`, from the top left, their color no longer multiplied by how solid they are. */
export function readFrame(inst: GlInstance, frame: WebGLTexture, width: number, height: number, createProgram: CreateProgram): ImageData {
  const { gl } = inst;
  const program = inst.snapshotProg ??= createProgram(gl, POST_VERT_SRC, SNAPSHOT_FRAG_SRC);
  const turned = createFBO(gl, width, height);
  if (!program || !turned) throw new Error("$glSnapshot could not draw the picture");
  const image = new ImageData(width, height);
  gl.bindFramebuffer(gl.FRAMEBUFFER, turned.fbo);
  gl.viewport(0, 0, width, height);
  gl.disable(gl.BLEND);
  gl.activeTexture(gl.TEXTURE0);
  gl.bindTexture(gl.TEXTURE_2D, frame);
  drawFullscreenQuad(inst, program, gl.getAttribLocation(program, "a_position"));
  gl.readPixels(0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, image.data);
  gl.enable(gl.BLEND);
  gl.bindTexture(gl.TEXTURE_2D, null);
  gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  gl.deleteFramebuffer(turned.fbo);
  gl.deleteTexture(turned.tex);
  if (gl.getError() === gl.OUT_OF_MEMORY) throw new Error(`$glSnapshot: the device has too little memory for a picture of ${width} by ${height}`);
  return image;
}

/** A picture as a file. A browser that can't write a format writes a PNG instead, as the file's type says. */
export function encodePicture(image: ImageData, format: SnapshotFormat, quality: number | undefined): Promise<Blob> {
  const canvas = document.createElement("canvas");
  canvas.width = image.width;
  canvas.height = image.height;
  canvas.getContext("2d")?.putImageData(image, 0, 0);
  return new Promise((done, fail) => canvas.toBlob(
    blob => blob ? done(blob) : fail(new Error(`$glSnapshot: the browser could not write a picture of ${image.width} by ${image.height}`)),
    `image/${format}`, quality,
  ));
}
