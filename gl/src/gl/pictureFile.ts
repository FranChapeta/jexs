/** Decoding a picture's file, and what its first bytes tell of it before. */

/** Whether a picture has no part that can be seen through, as its format has none or it says so. False where that isn't known. */
export async function isSolidPicture(file: Blob): Promise<boolean> {
  const bytes = new Uint8Array(await file.slice(0, 32).arrayBuffer());
  const says = (text: string, at: number) => [...text].every((letter, i) => bytes[at + i] === letter.charCodeAt(0));
  if (bytes[0] === 0xff && bytes[1] === 0xd8) return true;
  if (says("RIFF", 0) && says("WEBP", 8)) {
    if (says("VP8 ", 12)) return true;
    if (says("VP8X", 12)) return (bytes[20] & 0x10) === 0;
    return says("VP8L", 12) && (bytes[24] & 0x10) === 0;
  }
  // In a PNG of gray or of colors, one of those may still be marked as clear, before the pixels
  if (says("PNG", 1) && says("IHDR", 12) && (bytes[25] === 0 || bytes[25] === 2)) return !(await hasClearColor(file));
  return false;
}

/** Whether a PNG has a color that stands for nothing being there. */
async function hasClearColor(file: Blob): Promise<boolean> {
  const data = new DataView(await file.arrayBuffer());
  for (let at = 8; at + 8 <= data.byteLength; at += data.getUint32(at) + 12) {
    const name = data.getUint32(at + 4);
    if (name === 0x74524e53) return true; // tRNS
    if (name === 0x49444154) return false; // IDAT
  }
  return true;
}

/**
 * Decode a picture without holding up the frames, with colors as they are in the file: blending is what applies alpha to
 * them. Firefox decodes for `createImageBitmap` on the main thread, even when a worker asks, but not for `ImageDecoder`.
 * That one doesn't turn a photo by what its file says though, and may lose the colors of what is all clear, so a picture
 * with such parts goes there only if its `clearColors` aren't needed.
 */
export async function decodePicture(file: Blob, clearColors: boolean, options?: ImageBitmapOptions): Promise<ImageBitmap | VideoFrame> {
  if (typeof ImageDecoder === "function" && !clearColors && (file.type === "image/png" || file.type === "image/webp")) {
    try {
      const { colorSpaceConversion } = options ?? {};
      const decoder = new ImageDecoder({ data: await file.arrayBuffer(), type: file.type, colorSpaceConversion });
      try {
        return (await decoder.decode()).image;
      } finally {
        decoder.close();
      }
    } catch {
      // It may still be read the other way
    }
  }
  return createImageBitmap(file, { premultiplyAlpha: "none", ...options });
}

/** How many pixels a decoded picture has across and down. */
export const sizeOf = (picture: Exclude<TexImageSource, ImageData | HTMLVideoElement | OffscreenCanvas>): { width: number; height: number } =>
  "displayWidth" in picture ? { width: picture.displayWidth, height: picture.displayHeight } : picture;
