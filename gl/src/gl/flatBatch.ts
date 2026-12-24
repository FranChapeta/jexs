/**
 * Flat entities drawn in one go, in the order they are added. Their corners are put in
 * place here, and each says which of the pictures at hand it shows, so neither another
 * shape nor another picture takes another draw.
 */

import type { FlatShape } from "./geometry.js";
import type { CreateProgram } from "./types.js";

/** How many pictures one draw can show: what every WebGL2 device has room for. */
const PICTURES = 16;

const VERT = `
attribute vec2 a_position;
attribute vec4 a_color;
attribute vec2 a_uv;
attribute float a_useTexture;
uniform mat3 u_projection;
varying vec2 v_uv;
varying vec4 v_color;
varying float v_picture;
void main() {
  v_uv = a_uv;
  v_color = a_color;
  v_picture = a_useTexture;
  vec3 pos = u_projection * vec3(a_position, 1.0);
  gl_Position = vec4(pos.xy, 0.0, 1.0);
}`;

// A picture can only be named by a constant, and how small it is drawn has to be read
// before branching, where the pixels next to this one take the same way
const FRAG = `
precision highp float;
uniform sampler2D u_pictures[${PICTURES}];
varying vec2 v_uv;
varying vec4 v_color;
varying float v_picture;
void main() {
  int picture = int(v_picture + 0.5);
  vec2 dx = dFdx(v_uv), dy = dFdy(v_uv);
  vec4 color = vec4(1.0);
${Array.from({ length: PICTURES }, (_, i) => `  ${i > 0 ? "else " : ""}if (picture == ${i + 1}) color = textureGrad(u_pictures[${i}], v_uv, dx, dy);`).join("\n")}
  gl_FragColor = color * v_color;
}`;

/** The numbers of a corner: its place, its color, its place in the picture, and which picture that is, from 1, or 0 for none. */
export const CORNER = 9;
const CORNER_BYTES = CORNER * 4;

/** How many frames in a row have to need less than a quarter of the room there is for it to be given back. */
const SPARE_FRAMES = 120;
const LEAST_CORNERS = 4096;

export class FlatBatch {
  private readonly corners: WebGLBuffer;
  private readonly indexes: WebGLBuffer;
  /** What is bound where no picture is. */
  private readonly blank: WebGLTexture;
  private readonly attribs: { at: number; size: number }[];
  private readonly uProjection: WebGLUniformLocation | null;

  private data = new Float32Array(LEAST_CORNERS * CORNER);
  private order = new Uint32Array(LEAST_CORNERS * 3);
  private cornerCount = 0;
  private indexCount = 0;
  private pictures: WebGLTexture[] = [];
  /** What this frame has bound so far. */
  private bound: (WebGLTexture | undefined)[] = [];
  /** The most corners a draw of this frame had, and for how many frames that was few. */
  private most = 0;
  private spare = 0;

  private constructor(private readonly gl: WebGL2RenderingContext, private readonly program: WebGLProgram) {
    this.corners = gl.createBuffer()!;
    this.indexes = gl.createBuffer()!;
    this.blank = gl.createTexture()!;
    gl.bindTexture(gl.TEXTURE_2D, this.blank);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([255, 255, 255, 255]));
    gl.bindTexture(gl.TEXTURE_2D, null);
    this.attribs = [["a_position", 2], ["a_color", 4], ["a_uv", 2], ["a_useTexture", 1]].map(([name, size]) => (
      { at: gl.getAttribLocation(program, String(name)), size: Number(size) }
    ));
    this.uProjection = gl.getUniformLocation(program, "u_projection");
    gl.useProgram(program);
    gl.uniform1iv(gl.getUniformLocation(program, "u_pictures"), Array.from({ length: PICTURES }, (_, i) => i));
  }

  static create(gl: WebGL2RenderingContext, createProgram: CreateProgram): FlatBatch | null {
    const program = createProgram(gl, VERT, FRAG);
    return program && new FlatBatch(gl, program);
  }

  destroy(): void {
    const { gl } = this;
    gl.deleteProgram(this.program);
    gl.deleteBuffer(this.corners);
    gl.deleteBuffer(this.indexes);
    gl.deleteTexture(this.blank);
  }

  /** Start a frame. What was bound since the last one is unknown. */
  open(): void {
    this.bound.length = 0;
    if (this.most * 4 * CORNER < this.data.length && this.data.length > LEAST_CORNERS * CORNER) this.spare++;
    else this.spare = 0;
    if (this.spare > SPARE_FRAMES) {
      this.spare = 0;
      this.data = new Float32Array(Math.max(LEAST_CORNERS, this.most * 2) * CORNER);
      this.order = new Uint32Array(this.data.length / CORNER * 3);
    }
    this.most = 0;
  }

  /** Whether a picture can be shown by the next draw, along with those it already does. */
  hasRoom(picture: WebGLTexture): boolean {
    return this.pictures.length < PICTURES || this.pictures.includes(picture);
  }

  /** Add a shape, put in place by the mat3 `m`, that shows the part `uv` of a picture. */
  add(shape: FlatShape, m: Float32Array, color: ArrayLike<number>, uv: ArrayLike<number>, picture: WebGLTexture | null): void {
    const { corners, indexes } = shape, count = corners.length / 2;
    let which = 0;
    if (picture) {
      which = this.pictures.lastIndexOf(picture) + 1;
      if (which === 0) which = this.pictures.push(picture);
    }
    this.makeRoom(count, indexes.length);
    const { data, order, cornerCount } = this, r = color[0], g = color[1], b = color[2], a = color[3];
    for (let i = 0, at = cornerCount * CORNER; i < count; i++, at += CORNER) {
      const x = corners[i * 2], y = corners[i * 2 + 1];
      data[at] = m[0] * x + m[3] * y + m[6];
      data[at + 1] = m[1] * x + m[4] * y + m[7];
      data[at + 2] = r; data[at + 3] = g; data[at + 4] = b; data[at + 5] = a;
      data[at + 6] = uv[0] + x * uv[2];
      data[at + 7] = uv[1] + y * uv[3];
      data[at + 8] = which;
    }
    for (let i = 0; i < indexes.length; i++) order[this.indexCount + i] = cornerCount + indexes[i];
    this.cornerCount += count;
    this.indexCount += indexes.length;
  }

  /** Add four corners in place, `[x, y]` each, the first two with one color and the last two with another. */
  addStrip(corners: ArrayLike<number>, from: ArrayLike<number>, to: ArrayLike<number>): void {
    this.makeRoom(4, 6);
    const { data, order, cornerCount } = this;
    for (let i = 0; i < 4; i++) {
      const at = (cornerCount + i) * CORNER, color = i < 2 ? from : to;
      data[at] = corners[i * 2]; data[at + 1] = corners[i * 2 + 1];
      for (let k = 0; k < 4; k++) data[at + 2 + k] = color[k];
      data.fill(0, at + 6, at + CORNER);
    }
    order.set([cornerCount, cornerCount + 1, cornerCount + 2, cornerCount + 1, cornerCount + 3, cornerCount + 2], this.indexCount);
    this.cornerCount += 4;
    this.indexCount += 6;
  }

  private makeRoom(corners: number, indexes: number): void {
    const needed = (this.cornerCount + corners) * CORNER, neededOrder = this.indexCount + indexes;
    if (needed > this.data.length) {
      const more = new Float32Array(needed * 2);
      more.set(this.data);
      this.data = more;
    }
    if (neededOrder > this.order.length) {
      const more = new Uint32Array(neededOrder * 2);
      more.set(this.order);
      this.order = more;
    }
  }

  /** Get ready to draw corners from a buffer. */
  private use(corners: WebGLBuffer, projection: Float32Array, pictures: WebGLTexture[]): void {
    const { gl, bound } = this;
    gl.useProgram(this.program);
    gl.uniformMatrix3fv(this.uProjection, false, projection);
    // All get one, as nothing is drawn while any still has what is being drawn to. The
    // first is bound anew each time: whatever else draws binds its own there
    for (let i = 0; i < PICTURES; i++) {
      const picture = pictures[i] ?? (i > 0 ? bound[i] : undefined) ?? this.blank;
      if (i > 0 && bound[i] === picture) continue;
      gl.activeTexture(gl.TEXTURE0 + i);
      gl.bindTexture(gl.TEXTURE_2D, picture);
      bound[i] = picture;
    }
    gl.activeTexture(gl.TEXTURE0);
    gl.bindBuffer(gl.ARRAY_BUFFER, corners);
    let offset = 0;
    for (const { at, size } of this.attribs) {
      gl.enableVertexAttribArray(at);
      gl.vertexAttribPointer(at, size, gl.FLOAT, false, CORNER_BYTES, offset);
      offset += size * 4;
    }
  }

  /** Draw what was added. Returns how many draws that took. */
  flush(projection: Float32Array): number {
    if (this.indexCount === 0) return 0;
    const { gl } = this;
    this.use(this.corners, projection, this.pictures);
    gl.bufferData(gl.ARRAY_BUFFER, this.data.subarray(0, this.cornerCount * CORNER), gl.DYNAMIC_DRAW);
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.indexes);
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, this.order.subarray(0, this.indexCount), gl.DYNAMIC_DRAW);
    gl.drawElements(gl.TRIANGLES, this.indexCount, gl.UNSIGNED_INT, 0);
    this.most = Math.max(this.most, this.cornerCount);
    this.cornerCount = this.indexCount = 0;
    this.pictures.length = 0;
    return 1;
  }

  /** Draw triangles whose corners are in a buffer of their own, their only picture being the first. */
  drawBuffer(corners: WebGLBuffer, count: number, picture: WebGLTexture | null, projection: Float32Array): void {
    this.use(corners, projection, picture ? [picture] : []);
    this.gl.drawArrays(this.gl.TRIANGLES, 0, count);
  }

  /** Let go of what only this draws with. */
  release(): void {
    for (const { at } of this.attribs.slice(1)) this.gl.disableVertexAttribArray(at);
  }
}
