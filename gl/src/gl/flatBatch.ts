/**
 * Flat entities drawn in one go, in the order they are added. Each is a record of where it is, how
 * it looks and what kind of shape it has, whose corners the vertex shader puts in place, and says which of
 * the pictures at hand it shows, so neither another shape nor another picture takes another draw. Nor does
 * MSDF text, whose picture is an atlas of its font's letters that holds how far each pixel is from their edges.
 */

import type { MsdfFont, TextLayout } from "./msdfText.js";
import type { CreateProgram } from "./types.js";

/** How many pictures one draw can show: what every WebGL2 device has room for. */
const PICTURES = 16;

/** What kinds of shape there are, by what a record says of its own. */
const KINDS = { quad: 0, triangle: 1, circle: 2, letter: 3, strip: 4 };
/** Above how many pictures a record's kind is, in the one number that holds both. */
const KIND = 32;

// A quad is two triangles, and the second of a triangle is all in one place. A circle is cut out
// of a quad a little larger than it is, for its edge to fade on all sides
const VERT = `
attribute vec4 a_axes;
attribute vec2 a_place;
attribute vec4 a_color;
attribute vec4 a_uvRect;
attribute float a_look;
uniform mat3 u_projection;
varying vec2 v_corner;
varying vec2 v_uv;
varying vec4 v_color;
flat varying int v_kind;
flat varying int v_picture;
void main() {
  int look = int(a_look), at = gl_VertexID;
  v_kind = look / ${KIND};
  v_picture = look - v_kind * ${KIND};
  vec2 corner = vec2(at == 1 || at == 3 || at == 4, at == 2 || at == 4 || at == 5);
  if (v_kind == ${KINDS.triangle}) corner = at == 0 ? vec2(0.5, 0.0) : vec2(at == 1, 1.0);
  if (v_kind == ${KINDS.circle}) corner += (corner - 0.5) / 8.0;
  v_corner = corner;
  v_uv = a_uvRect.xy + corner * a_uvRect.zw;
  v_color = a_color;
  if (v_kind == ${KINDS.strip}) v_color.a *= mix(a_uvRect.x, a_uvRect.y, corner.x);
  vec3 pos = u_projection * vec3(a_axes.xy * corner.x + a_axes.zw * corner.y + a_place, 1.0);
  gl_Position = vec4(pos.xy, 0.0, 1.0);
}`;

// A picture can only be named by a constant, and how small it is drawn has to be read
// before branching, where the pixels next to this one take the same way. The edges of
// letters and circles fade over one pixel of the screen, whatever size they end up at
const FRAG = `
precision highp float;
uniform sampler2D u_pictures[${PICTURES}];
uniform vec2 u_ranges[${PICTURES}];
uniform bool u_fadeColor;
varying vec2 v_corner;
varying vec2 v_uv;
varying vec4 v_color;
flat varying int v_kind;
flat varying int v_picture;
void main() {
  vec2 dx = dFdx(v_uv), dy = dFdy(v_uv);
  float away = length(v_corner - 0.5) - 0.5, pixel = length(vec2(dFdx(away), dFdy(away)));
  vec4 color = vec4(1.0);
${Array.from({ length: PICTURES }, (_, i) => `  ${i > 0 ? "else " : ""}if (v_picture == ${i + 1}) color = textureGrad(u_pictures[${i}], v_uv, dx, dy);`).join("\n")}
  float there = 1.0;
  if (v_kind == ${KINDS.letter}) {
    float inside = max(min(color.r, color.g), min(max(color.r, color.g), color.b)) - 0.5;
    float range = dot(u_ranges[v_picture - 1], inversesqrt(dx * dx + dy * dy)) / 2.0;
    there = clamp(inside * max(range, 1.0) + 0.5, 0.0, 1.0);
    color = vec4(1.0);
  } else if (v_kind == ${KINDS.circle}) {
#ifdef SMOOTH_EDGES
    there = clamp(0.5 - away / max(pixel, 1e-6), 0.0, 1.0);
#else
    there = away <= 0.0 ? 1.0 : 0.0;
#endif
  }
  color *= v_color;
  gl_FragColor = vec4(u_fadeColor ? color.rgb * there : color.rgb, color.a * there);
}`;

/**
 * The numbers of a record: its x and y axes, where its first corner is, its color, the part of its picture it
 * shows, and what `KINDS` and pictures it has, the latter from 1, or 0 for none. A strip has how solid it is at its ends
 * for a part.
 */
export const RECORD = 15;
const FIELDS = [["a_axes", 4], ["a_place", 2], ["a_color", 4], ["a_uvRect", 4], ["a_look", 1]] as const;

/** A tile of a map, with the part `uv` of its only picture. */
export function writeTile(records: Float32Array, at: number, x: number, y: number, w: number, h: number, uv: ArrayLike<number>): void {
  records.set([w, 0, 0, h, x, y, 1, 1, 1, 1, uv[0], uv[1], uv[2], uv[3], 1], at * RECORD);
}

/** How many frames in a row have to need less than a quarter of the room there is for it to be given back. */
const SPARE_FRAMES = 120;
const LEAST_RECORDS = 1024;

export class FlatBatch {
  private readonly buffer: WebGLBuffer;
  private readonly layout: WebGLVertexArrayObject;
  /** The buffer that `layout` reads. */
  private read: WebGLBuffer | null = null;
  /** What is bound where no picture is. */
  private readonly blank: WebGLTexture;
  private readonly attribs: { at: number; size: number }[];
  private readonly uProjection: WebGLUniformLocation | null;
  private readonly uRanges: WebGLUniformLocation | null;
  private readonly uFadeColor: WebGLUniformLocation | null;
  /** How far the distances in each picture reach, in parts of it across and down, where it is an atlas of letters. */
  private readonly ranges = new Float32Array(PICTURES * 2);

  private data = new Float32Array(LEAST_RECORDS * RECORD);
  private count = 0;
  private pictures: WebGLTexture[] = [];
  /** What this frame has bound so far. */
  private bound: (WebGLTexture | undefined)[] = [];
  /** The most records a draw of this frame had, and for how many frames that was few. */
  private most = 0;
  private spare = 0;

  private constructor(private readonly gl: WebGL2RenderingContext, private readonly program: WebGLProgram) {
    this.buffer = gl.createBuffer()!;
    this.layout = gl.createVertexArray();
    this.blank = gl.createTexture()!;
    gl.bindTexture(gl.TEXTURE_2D, this.blank);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([255, 255, 255, 255]));
    gl.bindTexture(gl.TEXTURE_2D, null);
    this.attribs = FIELDS.map(([name, size]) => ({ at: gl.getAttribLocation(program, name), size }));
    this.uProjection = gl.getUniformLocation(program, "u_projection");
    this.uRanges = gl.getUniformLocation(program, "u_ranges");
    this.uFadeColor = gl.getUniformLocation(program, "u_fadeColor");
    gl.useProgram(program);
    gl.uniform1iv(gl.getUniformLocation(program, "u_pictures"), Array.from({ length: PICTURES }, (_, i) => i));
  }

  static create(gl: WebGL2RenderingContext, createProgram: CreateProgram): FlatBatch | null {
    const program = createProgram(gl, VERT, (gl.getParameter(gl.SAMPLES) > 0 ? "#define SMOOTH_EDGES\n" : "") + FRAG);
    return program && new FlatBatch(gl, program);
  }

  destroy(): void {
    const { gl } = this;
    gl.deleteProgram(this.program);
    gl.deleteBuffer(this.buffer);
    gl.deleteVertexArray(this.layout);
    gl.deleteTexture(this.blank);
  }

  /** Start a frame. What was bound since the last one is unknown. */
  open(): void {
    this.bound.length = 0;
    if (this.most * 4 * RECORD < this.data.length && this.data.length > LEAST_RECORDS * RECORD) this.spare++;
    else this.spare = 0;
    if (this.spare > SPARE_FRAMES) {
      this.spare = 0;
      this.data = new Float32Array(Math.max(LEAST_RECORDS, this.most * 2) * RECORD);
    }
    this.most = 0;
  }

  /** Whether a picture can be shown by the next draw, along with those it already does. */
  hasRoom(picture: WebGLTexture): boolean {
    return this.pictures.length < PICTURES || this.pictures.includes(picture);
  }

  /** Which picture this is for the next draw, from 1. */
  private pick(picture: WebGLTexture): number {
    return this.pictures.lastIndexOf(picture) + 1 || this.pictures.push(picture);
  }

  /** Add the letters of a text, put in place by the mat3 `m`. */
  addText({ quads }: TextLayout, m: Float32Array, color: ArrayLike<number>, font: MsdfFont, atlas: WebGLTexture): void {
    const which = this.pick(atlas), range = font.distanceRange || 2;
    this.ranges[which * 2 - 2] = range / font.scaleW;
    this.ranges[which * 2 - 1] = range / font.scaleH;
    this.makeRoom(quads.length);
    for (const { x, y, w, h, u0, v0, u1, v1 } of quads) {
      this.write(
        m[0] * w, m[1] * w, m[3] * h, m[4] * h, m[0] * x + m[3] * y + m[6], m[1] * x + m[4] * y + m[7],
        color, u0, v0, u1 - u0, v1 - v0, KINDS.letter * KIND + which,
      );
    }
  }

  /** Add a shape, put in place by the mat3 `m`, that shows the part `uv` of a picture. */
  add(kind: "quad" | "triangle" | "circle", m: Float32Array, color: ArrayLike<number>, uv: ArrayLike<number>, picture: WebGLTexture | null): void {
    this.makeRoom(1);
    this.write(
      m[0], m[1], m[3], m[4], m[6], m[7],
      color, uv[0], uv[1], uv[2], uv[3], KINDS[kind] * KIND + (picture ? this.pick(picture) : 0),
    );
  }

  /** Add a line `width` wide from one place to another, whose color is multiplied by how solid each of its ends is. */
  addStrip(x0: number, y0: number, x1: number, y1: number, width: number, color: ArrayLike<number>, solid0: number, solid1: number): void {
    const dx = x1 - x0, dy = y1 - y0, by = width / (Math.sqrt(dx * dx + dy * dy) || 1), ax = -dy * by, ay = dx * by;
    this.makeRoom(1);
    this.write(dx, dy, ax, ay, x0 - ax / 2, y0 - ay / 2, color, solid0, solid1, 0, 0, KINDS.strip * KIND);
  }

  private write(
    xx: number, xy: number, yx: number, yy: number, x: number, y: number,
    color: ArrayLike<number>, u: number, v: number, uw: number, vh: number, look: number,
  ): void {
    const { data } = this, at = this.count++ * RECORD;
    data[at] = xx; data[at + 1] = xy; data[at + 2] = yx; data[at + 3] = yy;
    data[at + 4] = x; data[at + 5] = y;
    data[at + 6] = color[0]; data[at + 7] = color[1]; data[at + 8] = color[2]; data[at + 9] = color[3];
    data[at + 10] = u; data[at + 11] = v; data[at + 12] = uw; data[at + 13] = vh;
    data[at + 14] = look;
  }

  private makeRoom(records: number): void {
    const needed = (this.count + records) * RECORD;
    if (needed <= this.data.length) return;
    const more = new Float32Array(needed * 2);
    more.set(this.data);
    this.data = more;
  }

  /** Get ready to draw records from a buffer. */
  private use(records: WebGLBuffer, projection: Float32Array, pictures: WebGLTexture[], fadeColor: boolean): void {
    const { gl, bound } = this;
    gl.useProgram(this.program);
    gl.uniformMatrix3fv(this.uProjection, false, projection);
    gl.uniform1i(this.uFadeColor, fadeColor ? 1 : 0);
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
    gl.bindBuffer(gl.ARRAY_BUFFER, records);
    gl.bindVertexArray(this.layout);
    if (this.read === records) return;
    this.read = records;
    let offset = 0;
    for (const { at, size } of this.attribs) {
      gl.enableVertexAttribArray(at);
      gl.vertexAttribPointer(at, size, gl.FLOAT, false, RECORD * 4, offset);
      gl.vertexAttribDivisor(at, 1);
      offset += size * 4;
    }
  }

  /**
   * Draw what was added. Returns how many draws that took. `fadeColor` is for a blend mode where the color of
   * what isn't there counts whatever its alpha.
   */
  flush(projection: Float32Array, fadeColor = false): number {
    if (this.count === 0) return 0;
    const { gl } = this;
    this.use(this.buffer, projection, this.pictures, fadeColor);
    gl.uniform2fv(this.uRanges, this.ranges);
    gl.bufferData(gl.ARRAY_BUFFER, this.data.subarray(0, this.count * RECORD), gl.DYNAMIC_DRAW);
    gl.drawArraysInstanced(gl.TRIANGLES, 0, 6, this.count);
    gl.bindVertexArray(null);
    this.most = Math.max(this.most, this.count);
    this.count = this.pictures.length = 0;
    return 1;
  }

  /** Draw records that are in a buffer of their own, their only picture being the first. */
  drawBuffer(records: WebGLBuffer, count: number, picture: WebGLTexture | null, projection: Float32Array): void {
    this.use(records, projection, picture ? [picture] : [], false);
    this.gl.drawArraysInstanced(this.gl.TRIANGLES, 0, 6, count);
    this.gl.bindVertexArray(null);
  }
}
