/** Reading what the card drew without waiting for it. */

/**
 * Reads a framebuffer's pixels into memory, a frame or two after it is asked to.
 *
 * They go through two buffers. Reading one that pixels were read into makes the browser wait for all the
 * card has to do, even once they are there. Only one that was copied to is read from a copy at hand.
 */
export class PixelReader {
  private readonly drawn: WebGLBuffer;
  private readonly copy: WebGLBuffer;
  private sync: WebGLSync | null = null;

  constructor(private readonly gl: WebGL2RenderingContext, private readonly width: number, private readonly height: number) {
    const makeBuffer = (usage: number) => {
      const buffer = gl.createBuffer();
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, buffer);
      gl.bufferData(gl.PIXEL_PACK_BUFFER, width * height * 4, usage);
      return buffer;
    };
    this.drawn = makeBuffer(gl.STREAM_COPY);
    this.copy = makeBuffer(gl.STREAM_READ);
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
  }

  /** Ask for the pixels of the framebuffer that is bound, from its corner on. */
  ask(): void {
    const { gl, width, height } = this;
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, this.drawn);
    gl.readPixels(0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, 0);
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
    gl.bindBuffer(gl.COPY_READ_BUFFER, this.drawn);
    gl.bindBuffer(gl.COPY_WRITE_BUFFER, this.copy);
    gl.copyBufferSubData(gl.COPY_READ_BUFFER, gl.COPY_WRITE_BUFFER, 0, 0, width * height * 4);
    gl.bindBuffer(gl.COPY_READ_BUFFER, null);
    gl.bindBuffer(gl.COPY_WRITE_BUFFER, null);
    gl.deleteSync(this.sync);
    this.sync = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
    gl.flush();
  }

  /** The pixels that were asked for last, or null while they are on their way. */
  take(): Uint8Array<ArrayBuffer> | null {
    const { gl, sync } = this;
    if (sync && gl.clientWaitSync(sync, 0, 0) === gl.TIMEOUT_EXPIRED) return null;
    gl.deleteSync(sync);
    this.sync = null;
    const pixels = new Uint8Array(this.width * this.height * 4);
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, this.copy);
    gl.getBufferSubData(gl.PIXEL_PACK_BUFFER, 0, pixels);
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
    return pixels;
  }

  delete(): void {
    const { gl } = this;
    gl.deleteSync(this.sync);
    gl.deleteBuffer(this.drawn);
    gl.deleteBuffer(this.copy);
  }
}
