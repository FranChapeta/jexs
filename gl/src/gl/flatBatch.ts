/**
 * Flat shapes drawn in one go, in the order they are added. Each copy says which entity it is of, whose row the vertex
 * shader reads, what kind of shape that has and which of the pictures at hand it shows, so neither another shape nor
 * another picture takes another draw. Nor does MSDF text, whose picture is an atlas of its font's letters that holds how
 * far each pixel is from their edges.
 *
 * What isn't an entity, such as the tiles of a map, is a record of where it is and how it looks instead.
 */

import { F_CR, F_PQX, F_PX, F_QX, F_SX, F_TX, F_U, FLAG_ORIGIN } from "@jexs/physics";
import { PICTURE_UNITS, bindShared } from "./lighting.js";
import type { MsdfFont, TextLayout } from "./msdfText.js";
import { COPY_ATTRIB, READ_ROWS, texelOf } from "./shaders.js";
import type { CreateProgram } from "./types.js";

/** How many pictures one draw can show: what every WebGL2 device has room for. */
const PICTURES = 16;

/** What kinds of shape there are, by what a copy or a record says of its own. */
export const KINDS = { quad: 0, triangle: 1, circle: 2, letter: 3, strip: 4 };
/** Above how many pictures a kind is, in the one number that holds both. */
const KIND = 32;
/** How many bits of a copy say which entity it is of, or which letter. What it looks like is in the rest. */
const SLOT_BITS = 24;

/** A letter is where it is in its text and how large, the part of the picture it shows, and the slot of the text, in three texels. */
const LETTER = 12, LETTERS_ACROSS = 256;

// A quad is two triangles, and the second of a triangle is all in one place. A circle is cut out
// of a quad a little larger than it is, for its edge to fade on all sides
const VERT = `
#ifdef ROWS
${READ_ROWS}
uniform highp sampler2D u_letters;
attribute highp uint a_copy;
#else
attribute vec4 a_axes;
attribute vec2 a_place;
attribute vec4 a_color;
attribute vec4 a_uvRect;
attribute float a_look;
#endif
uniform mat3 u_projection;
varying vec2 v_corner;
varying vec2 v_uv;
varying vec4 v_color;
flat varying int v_kind;
flat varying int v_picture;
void main() {
  int at = gl_VertexID;
#ifdef ROWS
  int look = int(a_copy >> ${SLOT_BITS}), slot = int(a_copy & ${2 ** SLOT_BITS - 1}u);
#else
  int look = int(a_look);
#endif
  v_kind = look / ${KIND};
  v_picture = look - v_kind * ${KIND};
#ifdef ROWS
  vec4 box = vec4(0.0, 0.0, 1.0, 1.0), part;
  if (v_kind == ${KINDS.letter}) {
    ivec2 from = ivec2(slot % ${LETTERS_ACROSS} * 3, slot / ${LETTERS_ACROSS});
    box = texelFetch(u_letters, from, 0);
    part = texelFetch(u_letters, from + ivec2(1, 0), 0);
    slot = int(texelFetch(u_letters, from + ivec2(2, 0), 0).x);
  } else part = copy_row(slot, ${texelOf(F_U)});
  vec4 row = copy_row(slot, ${texelOf(F_TX)}), size = copy_row(slot, ${texelOf(F_SX)});
  vec4 turn = copy_turn(copy_row(slot, ${texelOf(F_QX)}), copy_row(slot, ${texelOf(F_PQX)}));
  vec2 place = row.xy + (copy_row(slot, ${texelOf(F_PX)}).xy - row.xy) * copy_back;
  float cosine = turn.w * turn.w - turn.z * turn.z, sine = 2.0 * turn.z * turn.w;
  vec2 right = vec2(cosine, sine), down = vec2(-sine, cosine);
  // Its rotation turns it about its center
  if ((int(row.w) & ${FLAG_ORIGIN}) == 0) place += (size.xy - right * size.x - down * size.y) * 0.5;
  // The letters of a text are laid out as large as they are, and what is stretched is only its box
  if (v_kind != ${KINDS.letter}) box.zw = size.xy;
  place += right * box.x + down * box.y;
  vec4 axes = vec4(right * box.z, down * box.w), color = copy_row(slot, ${texelOf(F_CR)});
  color.a *= size.w;
#else
  vec4 axes = a_axes, part = a_uvRect, color = a_color;
  vec2 place = a_place;
#endif
  vec2 corner = vec2(at == 1 || at == 3 || at == 4, at == 2 || at == 4 || at == 5);
  if (v_kind == ${KINDS.triangle}) corner = at == 0 ? vec2(0.5, 0.0) : vec2(at == 1, 1.0);
  if (v_kind == ${KINDS.circle}) corner += (corner - 0.5) / 8.0;
  v_corner = corner;
  v_uv = part.xy + corner * part.zw;
  v_color = color;
  if (v_kind == ${KINDS.strip}) v_color.a *= mix(part.x, part.y, corner.x);
  vec3 pos = u_projection * vec3(axes.xy * corner.x + axes.zw * corner.y + place, 1.0);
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

/** A program that draws all of that, and where its uniforms are. */
interface FlatProgram {
  program: WebGLProgram;
  layout: WebGLVertexArrayObject;
  uProjection: WebGLUniformLocation | null;
  uRanges: WebGLUniformLocation | null;
  uFadeColor: WebGLUniformLocation | null;
}

/** Copies that are drawn at once. */
export interface FlatDraw {
  first: number;
  count: number;
  pictures: WebGLTexture[];
  /** How far the distances in each picture reach, in parts of it across and down, where it is an atlas of letters. */
  ranges: Float32Array;
}

const startDraw = (first: number): FlatDraw => ({ first, count: 0, pictures: [], ranges: new Float32Array(PICTURES * 2) });

/** The array, or a wider one with what it has, for this many numbers. */
function makeRoom<T extends Float32Array | Uint32Array>(old: T, Ctor: new (size: number) => T, needed: number): T {
  if (needed <= old.length) return old;
  const wide = new Ctor(needed * 2);
  wide.set(old);
  return wide;
}

export class FlatBatch {
  private readonly buffer: WebGLBuffer;
  /** What is bound where no picture is. */
  private readonly blank: WebGLTexture;
  /** The copies and letters of the frame, and the draw that is being put together. */
  private copies = new Uint32Array(1024);
  private count = 0;
  private letters = new Float32Array(0);
  private letterCount = 0;
  private lettersTex: WebGLTexture | null = null;
  /** How many rows that has. */
  private rows = 0;
  private open = startDraw(0);
  /** What this frame has bound so far. */
  private bound: (WebGLTexture | undefined)[] = [];

  /** The program of records, made once there are any, their buffer, and the one that its layout reads. */
  private recorded: FlatProgram | null | undefined;
  private readonly recordBuffer: WebGLBuffer;
  private read: WebGLBuffer | null = null;
  private records = new Float32Array(0);
  private recordCount = 0;

  private constructor(
    private readonly gl: WebGL2RenderingContext, private readonly program: FlatProgram, private readonly makeRecorded: () => FlatProgram | null,
  ) {
    this.buffer = gl.createBuffer();
    this.recordBuffer = gl.createBuffer();
    this.blank = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, this.blank);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([255, 255, 255, 255]));
    gl.bindTexture(gl.TEXTURE_2D, null);
    gl.bindVertexArray(program.layout);
    gl.enableVertexAttribArray(COPY_ATTRIB);
    gl.vertexAttribDivisor(COPY_ATTRIB, 1);
    gl.bindVertexArray(null);
  }

  static create(gl: WebGL2RenderingContext, samples: number, createProgram: CreateProgram): FlatBatch | null {
    const make = (parts: string): FlatProgram | null => {
      const program = createProgram(gl, parts + VERT, (samples > 0 ? "#define SMOOTH_EDGES\n" : "") + FRAG);
      if (!program) return null;
      bindShared(gl, program, { copy_rows: PICTURE_UNITS.copy_rows, u_letters: PICTURE_UNITS.u_letters });
      gl.uniform1iv(gl.getUniformLocation(program, "u_pictures"), Array.from({ length: PICTURES }, (_, i) => i));
      const [uProjection, uRanges, uFadeColor] = ["u_projection", "u_ranges", "u_fadeColor"].map(name => gl.getUniformLocation(program, name));
      return { program, layout: gl.createVertexArray(), uProjection, uRanges, uFadeColor };
    };
    const program = make("#define ROWS\n");
    return program && new FlatBatch(gl, program, () => make(""));
  }

  destroy(): void {
    const { gl } = this;
    for (const made of [this.program, this.recorded]) {
      if (!made) continue;
      gl.deleteProgram(made.program);
      gl.deleteVertexArray(made.layout);
    }
    for (const buffer of [this.buffer, this.recordBuffer]) gl.deleteBuffer(buffer);
    for (const tex of [this.blank, this.lettersTex]) gl.deleteTexture(tex);
  }

  // ── Entities ──

  /** Start over. What was bound since the last time is unknown. */
  start(): void {
    this.bound.length = 0;
    this.count = this.letterCount = 0;
    this.open = startDraw(0);
  }

  /** Whether a picture can be shown by the draw that is being put together, along with those it already does. */
  hasRoom(picture: WebGLTexture): boolean {
    const { pictures } = this.open;
    return pictures.length < PICTURES || pictures.includes(picture);
  }

  /** Which picture this is for that draw, from 1. */
  private pick(picture: WebGLTexture): number {
    const { pictures } = this.open;
    return pictures.lastIndexOf(picture) + 1 || pictures.push(picture);
  }

  /** Add the letters of a slot's text. */
  addText(slot: number, { quads }: TextLayout, font: MsdfFont, atlas: WebGLTexture): void {
    const which = this.pick(atlas), range = font.distanceRange || 2, look = (KINDS.letter * KIND + which) * 2 ** SLOT_BITS;
    this.open.ranges.set([range / font.scaleW, range / font.scaleH], which * 2 - 2);
    this.copies = makeRoom(this.copies, Uint32Array, this.count + quads.length);
    this.letters = makeRoom(this.letters, Float32Array, (this.letterCount + quads.length) * LETTER);
    const { copies, letters } = this;
    for (const { x, y, w, h, u0, v0, u1, v1 } of quads) {
      const at = this.letterCount * LETTER;
      letters[at] = x; letters[at + 1] = y; letters[at + 2] = w; letters[at + 3] = h;
      letters[at + 4] = u0; letters[at + 5] = v0; letters[at + 6] = u1 - u0; letters[at + 7] = v1 - v0;
      letters[at + 8] = slot;
      copies[this.count++] = look + this.letterCount++;
    }
  }

  /** Add a slot, as this one of the `KINDS`. */
  add(slot: number, kind: number, picture: WebGLTexture | undefined): void {
    this.copies = makeRoom(this.copies, Uint32Array, this.count + 1);
    this.copies[this.count++] = (kind * KIND + (picture ? this.pick(picture) : 0)) * 2 ** SLOT_BITS + slot;
  }

  /** What was added since the last time, to be drawn at once, if there is any. */
  close(): FlatDraw | null {
    const { open, count } = this;
    open.count = count - open.first;
    if (open.count === 0) return null;
    this.open = startDraw(count);
    return open;
  }

  /** Have all that was added on the card, for `draw`. */
  upload(): void {
    const { gl, letterCount } = this;
    gl.bindBuffer(gl.ARRAY_BUFFER, this.buffer);
    gl.bufferData(gl.ARRAY_BUFFER, this.copies.subarray(0, this.count), gl.DYNAMIC_DRAW);
    if (letterCount === 0) return;
    gl.activeTexture(gl.TEXTURE0 + PICTURE_UNITS.u_letters);
    const needed = Math.ceil(letterCount / LETTERS_ACROSS);
    // Whole rows are uploaded
    this.letters = makeRoom(this.letters, Float32Array, needed * LETTERS_ACROSS * LETTER);
    if (needed <= this.rows) gl.bindTexture(gl.TEXTURE_2D, this.lettersTex);
    else {
      gl.deleteTexture(this.lettersTex);
      this.lettersTex = gl.createTexture();
      this.rows = needed * 2;
      gl.bindTexture(gl.TEXTURE_2D, this.lettersTex);
      gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA32F, LETTERS_ACROSS * 3, this.rows);
      for (const filter of [gl.TEXTURE_MIN_FILTER, gl.TEXTURE_MAG_FILTER]) gl.texParameteri(gl.TEXTURE_2D, filter, gl.NEAREST);
    }
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, LETTERS_ACROSS * 3, needed, gl.RGBA, gl.FLOAT, this.letters);
    gl.activeTexture(gl.TEXTURE0);
  }

  /** Draw what `close` gave. `fadeColor` is for a blend mode where the color of what isn't there counts whatever its alpha. */
  draw({ first, count, pictures, ranges }: FlatDraw, projection: Float32Array, fadeColor: boolean): void {
    const { gl } = this;
    this.use(this.program, projection, pictures, fadeColor);
    gl.uniform2fv(this.program.uRanges, ranges);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.buffer);
    gl.vertexAttribIPointer(COPY_ATTRIB, 1, gl.UNSIGNED_INT, 4, first * 4);
    gl.drawArraysInstanced(gl.TRIANGLES, 0, 6, count);
    gl.bindVertexArray(null);
  }

  /** Get ready to draw with a program, whose layout is left bound. */
  private use({ program, layout, uProjection, uFadeColor }: FlatProgram, projection: Float32Array, pictures: WebGLTexture[], fadeColor: boolean): void {
    const { gl, bound } = this;
    gl.useProgram(program);
    gl.uniformMatrix3fv(uProjection, false, projection);
    gl.uniform1i(uFadeColor, fadeColor ? 1 : 0);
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
    gl.bindVertexArray(layout);
  }

  // ── Records ──

  /** Add a line `width` wide from one place to another, whose color is multiplied by how solid each of its ends is. */
  addStrip(x0: number, y0: number, x1: number, y1: number, width: number, color: ArrayLike<number>, solid0: number, solid1: number): void {
    const dx = x1 - x0, dy = y1 - y0, by = width / (Math.sqrt(dx * dx + dy * dy) || 1), ax = -dy * by, ay = dx * by;
    this.records = makeRoom(this.records, Float32Array, (this.recordCount + 1) * RECORD);
    this.records.set(
      [dx, dy, ax, ay, x0 - ax / 2, y0 - ay / 2, color[0], color[1], color[2], color[3], solid0, solid1, 0, 0, KINDS.strip * KIND],
      this.recordCount++ * RECORD,
    );
  }

  /** Draw the strips that were added. Gives how many draws that took. */
  drawStrips(projection: Float32Array): number {
    const { gl, recordCount } = this;
    if (recordCount === 0) return 0;
    gl.bindBuffer(gl.ARRAY_BUFFER, this.recordBuffer);
    gl.bufferData(gl.ARRAY_BUFFER, this.records.subarray(0, recordCount * RECORD), gl.DYNAMIC_DRAW);
    this.recordCount = 0;
    return this.drawBuffer(this.recordBuffer, recordCount, null, projection);
  }

  /** Draw records that are in a buffer, their only picture being the first. Gives how many draws that took. */
  drawBuffer(records: WebGLBuffer, count: number, picture: WebGLTexture | null, projection: Float32Array): number {
    const { gl } = this, made = this.recorded ??= this.makeRecorded();
    if (!made) return 0;
    this.use(made, projection, picture ? [picture] : [], false);
    if (this.read !== records) {
      this.read = records;
      gl.bindBuffer(gl.ARRAY_BUFFER, records);
      let offset = 0;
      for (const [name, size] of FIELDS) {
        const at = gl.getAttribLocation(made.program, name);
        gl.enableVertexAttribArray(at);
        gl.vertexAttribPointer(at, size, gl.FLOAT, false, RECORD * 4, offset);
        gl.vertexAttribDivisor(at, 1);
        offset += size * 4;
      }
    }
    gl.drawArraysInstanced(gl.TRIANGLES, 0, 6, count);
    gl.bindVertexArray(null);
    return 1;
  }
}
