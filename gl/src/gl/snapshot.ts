/** Turning a frame that was drawn into a texture into a picture file. */

import type { CreateProgram, GlInstance } from "./types.js";
import { POST_VERT_SRC, SNAPSHOT_FRAG_SRC } from "./shaders.js";
import { PixelReader } from "./pixelReader.js";
import { createFBO, drawFullscreenQuad } from "./postProcess.js";

export const SNAPSHOT_FORMATS = ["png", "jpeg", "webp"] as const;

export type SnapshotFormat = (typeof SNAPSHOT_FORMATS)[number];

/** The longest side of a picture the card can draw. */
export function findMostPixels(gl: WebGL2RenderingContext): number {
  return Math.min(gl.getParameter(gl.MAX_TEXTURE_SIZE), gl.getParameter(gl.MAX_RENDERBUFFER_SIZE), ...gl.getParameter(gl.MAX_VIEWPORT_DIMS));
}

/** The width and height of a snapshot of a view: a side that isn't given follows from the other and the view's shape. */
export function sizeSnapshot([viewWidth, viewHeight]: [number, number], width?: number, height?: number): [number, number] {
  const shape = viewWidth / viewHeight;
  const w = width ?? (height === undefined ? viewWidth : height * shape);
  return [w, height ?? w / shape].map(side => Math.max(1, Math.round(side))) as [number, number];
}

/** With this many pixels, the card may have too little memory for a picture. */
const LARGE = 2048 * 2048;

/**
 * The pixels of a frame drawn into `frame`, from the top left, their color no longer multiplied by how solid they are.
 * They are read once the card has them, for nothing to wait for it.
 */
export async function readFrame(inst: GlInstance, frame: WebGLTexture, width: number, height: number, createProgram: CreateProgram): Promise<ImageData> {
  const { gl } = inst;
  const program = inst.snapshotProg ??= createProgram(gl, POST_VERT_SRC, SNAPSHOT_FRAG_SRC);
  const turned = createFBO(gl, width, height);
  if (!program || !turned) throw new Error("$glSnapshot could not draw the picture");
  gl.bindFramebuffer(gl.FRAMEBUFFER, turned.fbo);
  gl.viewport(0, 0, width, height);
  gl.disable(gl.BLEND);
  gl.activeTexture(gl.TEXTURE0);
  gl.bindTexture(gl.TEXTURE_2D, frame);
  drawFullscreenQuad(inst, program, gl.getAttribLocation(program, "a_position"));
  const reader = new PixelReader(gl, width, height);
  reader.ask();
  gl.enable(gl.BLEND);
  gl.bindTexture(gl.TEXTURE_2D, null);
  gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  gl.deleteFramebuffer(turned.fbo);
  gl.deleteTexture(turned.tex);
  try {
    // This does wait for the card
    if (width * height >= LARGE && gl.getError() === gl.OUT_OF_MEMORY) throw new Error(`$glSnapshot: the device has too little memory for a picture of ${width} by ${height}`);
    let pixels = reader.take();
    while (!pixels) {
      await new Promise(done => setTimeout(done, 4));
      if (inst.destroyed) throw new Error("$glSnapshot: the scene was gone before the picture was there");
      pixels = reader.take();
    }
    return new ImageData(new Uint8ClampedArray(pixels.buffer), width, height);
  } finally {
    reader.delete();
  }
}

/** A picture as a file. A browser that can't write a format writes a PNG instead, as the file's type says. */
export function encodePicture(image: ImageData, format: SnapshotFormat, quality: number | undefined): Promise<Blob> {
  const canvas = document.createElement("canvas");
  canvas.width = image.width;
  canvas.height = image.height;
  // Kept in memory, as from the card it would have to be read back again
  canvas.getContext("2d", { willReadFrequently: true })?.putImageData(image, 0, 0);
  return new Promise((done, fail) => canvas.toBlob(
    blob => blob ? done(blob) : fail(new Error(`$glSnapshot: the browser could not write a picture of ${image.width} by ${image.height}`)),
    `image/${format}`, quality,
  ));
}
