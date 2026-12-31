/** The rows of the entity store on the card, just as the store has them for what is drawn, and what shaders need along with them to place entities. */

import { STRIDE, type EntityStore } from "@jexs/physics";
import type { GlInstance } from "./types.js";
import { DRAWN } from "./looks.js";
import { BLOCK_POINTS, PICTURE_UNITS } from "./lighting.js";
import { _viewM } from "./math.js";
import { ROWS_ACROSS, ROW_TEXELS } from "./shaders.js";

export class RowTable {
  private tex: WebGLTexture | null = null;
  /** How many entities it has room for. */
  private room = 0;
  /** What the clock of the store was when its rows were last uploaded. */
  private sent = -1;
  /** The first and the last slot in each row of the texture that changed since, the number of slots and -1 for none. */
  private firsts = new Int32Array(0);
  private lasts = new Int32Array(0);
  private readonly block: WebGLBuffer | null;
  /** What `Copies` in the shaders has. */
  readonly facing = new Float32Array(8);

  constructor(private readonly gl: WebGL2RenderingContext) {
    this.block = gl.createBuffer();
  }

  delete(): void {
    this.gl.deleteTexture(this.tex);
    this.gl.deleteBuffer(this.block);
  }

  /** Have the rows on the card be as they are in the store, only those of what is drawn if its `kinds` tell. The texture stays bound to its unit. */
  upload(store: EntityStore, kinds?: Uint32Array): void {
    const { gl } = this, { rows, touched, count, clock } = store;
    if (this.sent === clock || count === 0) return;
    gl.activeTexture(gl.TEXTURE0 + PICTURE_UNITS.copy_rows);
    if (count > this.room) {
      gl.deleteTexture(this.tex);
      this.tex = gl.createTexture();
      this.room = Math.ceil(Math.max(count, store.capacity) / ROWS_ACROSS) * ROWS_ACROSS;
      this.sent = -1;
      gl.bindTexture(gl.TEXTURE_2D, this.tex);
      gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA32F, ROWS_ACROSS * ROW_TEXELS, this.room / ROWS_ACROSS);
      for (const filter of [gl.TEXTURE_MIN_FILTER, gl.TEXTURE_MAG_FILTER]) gl.texParameteri(gl.TEXTURE_2D, filter, gl.NEAREST);
    }

    /** Upload the slots from one to before another, which are all in one row of the texture or take up whole ones. */
    const send = (from: number, to: number) => {
      const lines = Math.max(1, (to - from) / ROWS_ACROSS), across = lines > 1 ? ROWS_ACROSS : to - from;
      gl.texSubImage2D(gl.TEXTURE_2D, 0, from % ROWS_ACROSS * ROW_TEXELS, Math.floor(from / ROWS_ACROSS), across * ROW_TEXELS, lines, gl.RGBA, gl.FLOAT, rows, from * STRIDE);
    };
    const lines = Math.ceil(count / ROWS_ACROSS), { sent } = this, told = store.findTouched(sent);
    if (this.firsts.length < lines) [this.firsts, this.lasts] = [0, 1].map(() => new Int32Array(lines * 2));
    const firsts = this.firsts.fill(count), lasts = this.lasts.fill(-1);
    if (told) {
      for (const slot of told) {
        // One that comes to be drawn is told of again, and there are far more bones than what they bend
        if (slot >= count || (kinds && !(kinds[slot] & DRAWN))) continue;
        const line = Math.floor(slot / ROWS_ACROSS);
        if (slot < firsts[line]) firsts[line] = slot;
        if (slot > lasts[line]) lasts[line] = slot;
      }
    } else {
      for (let line = 0; line < lines; line++) {
        const start = line * ROWS_ACROSS, end = Math.min(start + ROWS_ACROSS, count);
        let first = start, last = end - 1;
        while (first < end && touched[first] <= sent) first++;
        if (first === end) continue;
        while (touched[last] <= sent) last--;
        firsts[line] = first;
        lasts[line] = last;
      }
    }
    // Rows of the texture that are next to each other and have something in them that changed go together
    let whole = -1;
    for (let line = 0; line < count; line += ROWS_ACROSS) {
      const first = firsts[line / ROWS_ACROSS], last = lasts[line / ROWS_ACROSS];
      if (last - first === ROWS_ACROSS - 1) {
        if (whole === -1) whole = line;
        continue;
      }
      if (whole !== -1) send(whole, line);
      whole = -1;
      if (last !== -1) send(first, last + 1);
    }
    if (whole !== -1) send(whole, Math.floor(count / ROWS_ACROSS) * ROWS_ACROSS);
    this.sent = clock;
    gl.activeTexture(gl.TEXTURE0);
  }

  /** Have entities placed as they are drawn in this frame, and those that face the camera face that of the scene, whose view is set. */
  face({ camera: cam, store }: GlInstance): void {
    const { gl, facing } = this;
    if (cam.ortho) for (let k = 0; k < 3; k++) facing[k] = _viewM[2 + k * 4];
    else {
      facing[0] = cam.x + cam.shakeX;
      facing[1] = cam.y + cam.shakeY;
      facing[2] = cam.z;
    }
    facing[3] = cam.ortho ? 1 : 0;
    facing.set(cam.up, 4);
    facing[7] = store.between ? 1 - store.interpolationAlpha : 0;
    gl.bindBufferBase(gl.UNIFORM_BUFFER, BLOCK_POINTS.Copies, this.block);
    gl.bufferData(gl.UNIFORM_BUFFER, facing, gl.DYNAMIC_DRAW);
  }
}
