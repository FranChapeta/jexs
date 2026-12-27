/**
 * Textures the card keeps compressed, a quarter of the size or less. The card makes them itself out of
 * those it has, 4 by 4 pixels at a time, in the formats it can read: BC7 and BC5 on computers, and ETC2 on phones.
 */

import { finishProgram, startProgram, whenMade } from "./program.js";
import { stepAside } from "./stepAside.js";
import { runInSlice } from "./uploads.js";

/** What a texture holds: colors, colors that can be seen through, or which way a surface faces, of which the first two of three numbers are kept. */
export type Holds = "solid" | "clear" | "normals";

/** How wide what blocks are drawn to is: a pixel for each one, or for two of the small ones. */
const ROOM = 256;

/**
 * And how tall, which is what is made at once, for frames to be drawn in between: a texture of 1024 by 1024 pixels
 * and all its smaller copies, or many small ones. Reading blocks back takes the card longer than making them, however few.
 */
const TALL = 360;

/** How often that much is given to the card before it is done with the first. */
const MOST_SENT = 2;

const VERT = `#version 300 es
void main() {
  gl_Position = vec4(gl_VertexID == 1 ? 3.0 : -1.0, gl_VertexID == 2 ? 3.0 : -1.0, 0.0, 1.0);
}`;

// A block's pixels are in rows. Its bits are written from the first one of the first number on
const COMMON = `#version 300 es
precision highp float;
precision highp int;
precision highp sampler2D;
uniform sampler2D u_picture;
uniform int u_level;
uniform int u_across;
uniform int u_first;
out uvec4 block;

vec4 readPixel(int index, int i) {
  ivec2 at = ivec2(index % u_across, index / u_across) * 4 + ivec2(i & 3, i >> 2);
  return floor(texelFetch(u_picture, min(at, textureSize(u_picture, u_level) - 1), u_level) * 255.0 + 0.5);
}

int blockIndex() {
  return int(gl_FragCoord.y) * ${ROOM} + int(gl_FragCoord.x);
}
`;

/** The pixels of a block, for what goes over them many times. */
const PIXELS = `
vec4 px[16];

void readPixels(int index) {
  for (int i = 0; i < 16; i++) px[i] = readPixel(index, i);
}

`;

// Two ends of a line through the block's colors, and how far along it each pixel is. Mode 6 has one line
// for all four channels. Mode 5 has a coarser one for three, and the fourth, which can be any, has its own.
const BC7 = `${COMMON}
// Which channel is in the place of alpha: 0 for itself, or red, green or blue
int alone = 0;

// Kept in an array they would take D3D seconds to compile
vec4 pixel(int i) {
  vec4 color = readPixel(u_first + blockIndex(), i);
  return alone == 0 ? color : alone == 1 ? color.agbr : alone == 2 ? color.rabg : color.rgab;
}

/** The two ends of the line that is nearest to the pixels, in the channels of \`taken\`. */
void findLine(vec4 taken, out vec4 from, out vec4 to) {
  vec4 mean = vec4(0.0), low = vec4(255.0), high = vec4(0.0);
  for (int i = 0; i < 16; i++) {
    vec4 color = pixel(i) * taken;
    mean += color / 16.0;
    low = min(low, color);
    high = max(high, color);
  }
  mat4 spread = mat4(0.0);
  for (int i = 0; i < 16; i++) {
    vec4 color = pixel(i) * taken - mean;
    spread += outerProduct(color, color);
  }
  vec4 axis = spread * (high - low + 0.001);
  for (int i = 0; i < 6; i++) axis = spread * (axis / max(max(max(abs(axis.x), abs(axis.y)), max(abs(axis.z), abs(axis.w))), 1e-6));
  axis = length(axis) > 1e-6 ? normalize(axis) : vec4(0.5);
  vec2 ends = vec2(1e9, -1e9);
  for (int i = 0; i < 16; i++) {
    float along = dot(pixel(i) * taken - mean, axis);
    ends = vec2(min(ends.x, along), max(ends.y, along));
  }
  from = mean + axis * ends.x;
  to = mean + axis * ends.y;
}

/** An end in 7 bits a channel and one more that they share. */
vec4 roundEnd(vec4 end) {
  end = clamp(end, 0.0, 255.0);
  vec4 even = clamp(floor(end / 2.0 + 0.5), 0.0, 127.0) * 2.0, odd = clamp(floor((end - 1.0) / 2.0 + 0.5), 0.0, 127.0) * 2.0 + 1.0;
  // What is solid stays so
  return end.a >= 254.5 || dot(odd - end, odd - end) < dot(even - end, even - end) ? odd : even;
}

/** How far along, of 64, each of 16 steps is. */
float weigh(float at) { return floor(at * 64.0 / 15.0 + 0.5); }

void main() {
  vec4 from, to, first = vec4(0.0), last = vec4(0.0), missed = vec4(0.0);
  findLine(vec4(1.0), from, to);
  float best = 1e18;
  // Each time, the ends that suit best where along the line the pixels were found to be
  for (int pass = 0; pass < 3; pass++) {
    vec4 start = roundEnd(from), end = roundEnd(to), line = end - start, off = vec4(0.0), toA = vec4(0.0), toB = vec4(0.0);
    vec3 sums = vec3(0.0);
    for (int i = 0; i < 16; i++) {
      float w = weigh(floor(clamp(dot(pixel(i) - start, line) / max(dot(line, line), 1e-6), 0.0, 1.0) * 15.0 + 0.5));
      vec4 miss = floor(((64.0 - w) * start + w * end + 32.0) / 64.0) - pixel(i);
      off += miss * miss;
      w /= 64.0;
      sums += vec3((1.0 - w) * (1.0 - w), (1.0 - w) * w, w * w);
      toA += (1.0 - w) * pixel(i);
      toB += w * pixel(i);
    }
    float all = dot(off, vec4(1.0)), det = sums.x * sums.z - sums.y * sums.y;
    if (all < best) {
      best = all;
      missed = off;
      first = start;
      last = end;
    }
    if (abs(det) > 1e-4) {
      from = (toA * sums.z - toB * sums.y) / det;
      to = (toB * sums.x - toA * sums.y) / det;
    }
  }
  // The first pixel is nearer to the first end, which saves a bit
  if (dot(pixel(0) - first, last - first) * 2.0 > dot(last - first, last - first)) {
    vec4 other = first;
    first = last;
    last = other;
  }
  uvec4 a = uvec4(first) >> 1u, b = uvec4(last) >> 1u, bits = uvec4(
    64u | a.r << 7u | b.r << 14u | a.g << 21u | b.g << 28u,
    b.g >> 4u | a.b << 3u | b.b << 10u | a.a << 17u | b.a << 24u | (uint(first.r) & 1u) << 31u, uint(last.r) & 1u, 0u);
  vec4 line = last - first;
  for (int i = 0; i < 16; i++) {
    uint along = uint(clamp(dot(pixel(i) - first, line) / max(dot(line, line), 1e-6), 0.0, i == 0 ? 0.46 : 1.0) * 15.0 + 0.5);
    if (i < 8) bits.z |= along << uint(i == 0 ? 1 : i * 4);
    else bits.w |= along << uint(i * 4 - 32);
  }
  block = bits;
  // Where one line is near enough, no other is looked for
  if (best <= 32.0) return;

  // The channel that was the farthest off is on its own, in the place of alpha
  float most = max(max(missed.r, missed.g), max(missed.b, missed.a));
  alone = missed.a == most ? 0 : missed.r == most ? 1 : missed.g == most ? 2 : 3;
  vec2 ends = vec2(255.0, 0.0);
  for (int i = 0; i < 16; i++) {
    float own = pixel(i).a;
    ends = vec2(min(ends.x, own), max(ends.y, own));
  }
  findLine(vec4(1.0, 1.0, 1.0, 0.0), from, to);
  a = uvec4(clamp(floor(from * 127.0 / 255.0 + 0.5), 0.0, 127.0));
  b = uvec4(clamp(floor(to * 127.0 / 255.0 + 0.5), 0.0, 127.0));
  vec3 start = vec3(a.rgb << 1u | a.rgb >> 6u), end = vec3(b.rgb << 1u | b.rgb >> 6u);
  if (dot(pixel(0).rgb - start, end - start) * 2.0 > dot(end - start, end - start)) {
    uvec4 other = a;
    a = b;
    b = other;
    vec3 swapped = start;
    start = end;
    end = swapped;
  }
  if ((pixel(0).a - ends.x) * 2.0 > ends.y - ends.x) ends = ends.yx;
  vec3 slope = end - start;
  float off = 0.0;
  uvec2 steps = uvec2(0u);
  for (int i = 0; i < 16; i++) {
    float along = dot(pixel(i).rgb - start, slope) / max(dot(slope, slope), 1e-6), own = ends.x == ends.y ? 0.0 : (pixel(i).a - ends.x) / (ends.y - ends.x);
    // The first is in one bit
    vec2 step = floor(clamp(vec2(along, own), 0.0, i == 0 ? 0.49 : 1.0) * 3.0 + 0.5), w = floor(step * 64.0 / 3.0 + 0.5);
    vec4 miss = floor((vec4(start, ends.x) * (64.0 - w.xxxy) + vec4(end, ends.y) * w.xxxy + 32.0) / 64.0) - pixel(i);
    off += dot(miss, miss);
    steps |= uvec2(step) << uint(i == 0 ? 0 : i * 2 - 1);
  }
  if (off >= best) return;
  block = uvec4(
    32u | uint(alone) << 6u | a.r << 8u | b.r << 15u | a.g << 22u | b.g << 29u,
    b.g >> 3u | a.b << 4u | b.b << 11u | uint(ends.x) << 18u | uint(ends.y) << 26u,
    uint(ends.y) >> 6u | steps.x << 2u, steps.x >> 30u | steps.y << 1u);
}`;

// Two channels, each with the highest and lowest of the block and which of 8 steps between them a pixel is at
const BC5 = `${COMMON}${PIXELS}uvec2 makeChannel(int channel) {
  float low = 255.0, high = 0.0;
  for (int i = 0; i < 16; i++) {
    low = min(low, px[i][channel]);
    high = max(high, px[i][channel]);
  }
  uvec2 bits = uvec2(uint(high) | uint(low) << 8u, 0u);
  if (high == low) return bits;
  for (int i = 0; i < 16; i++) {
    uint down = uint((high - px[i][channel]) / (high - low) * 7.0 + 0.5), code = down == 0u ? 0u : down == 7u ? 1u : down + 1u;
    int at = 16 + i * 3;
    if (at < 32) bits.x |= code << uint(at);
    if (at >= 32) bits.y |= code << uint(at - 32);
    else if (at > 29) bits.y |= code >> uint(32 - at);
  }
  return bits;
}

void main() {
  readPixels(u_first + blockIndex());
  block = uvec4(makeChannel(0), makeChannel(1));
}`;

// The numbers of these are written from the last bit to the first, and their pixels are in columns
const ETC = `${COMMON}${PIXELS}uvec2 turned(uvec2 bits) {
  return bits >> 24u | (bits >> 8u & 0xff00u) | (bits << 8u & 0xff0000u) | bits << 24u;
}
`;

// Each half of a block, side by side or one above the other, has a color that its pixels are lighter or darker than.
// A block that goes evenly from one color to others has three instead, at its corners.
const ETC_COLOR = `
const vec2 LIGHTER[8] = vec2[8](vec2(2, 8), vec2(5, 17), vec2(9, 29), vec2(13, 42), vec2(18, 60), vec2(24, 80), vec2(33, 106), vec2(47, 183));

/** How far off half of a block is with a color, the table that is nearest and the bits of its pixels. */
float fitHalf(vec3 color, bool isBelow, int half_, out uint table, out uint codes) {
  float best = 1e18;
  for (int t = 0; t < 8; t++) {
    float off = 0.0;
    uint found = 0u;
    for (int i = 0; i < 8; i++) {
      ivec2 at = isBelow ? ivec2(i & 3, (i >> 2) + half_ * 2) : ivec2((i >> 2) + half_ * 2, i & 3);
      vec3 pixel = px[at.y * 4 + at.x].rgb;
      float nearest = 1e18;
      uint code = 0u;
      for (int k = 0; k < 4; k++) {
        float by = (k & 1) == 0 ? LIGHTER[t].x : LIGHTER[t].y;
        vec3 miss = clamp(color + (k > 1 ? -by : by), 0.0, 255.0) - pixel;
        float far = dot(miss, miss);
        if (far < nearest) {
          nearest = far;
          code = uint(k);
        }
      }
      off += nearest;
      int place = at.x * 4 + at.y;
      found |= (code & 1u) << uint(place) | (code >> 1u) << uint(place + 16);
    }
    if (off < best) {
      best = off;
      table = uint(t);
      codes = found;
    }
  }
  return best;
}

vec3 widen5(ivec3 c) { return vec3(c << 3 | c >> 2); }

float tryHalves(bool isBelow, float best, inout uvec2 bits) {
  vec3 mean[2] = vec3[2](vec3(0.0), vec3(0.0));
  for (int i = 0; i < 16; i++) mean[isBelow ? i >> 3 : (i & 3) >> 1] += px[i].rgb / 8.0;
  ivec3 a = ivec3(mean[0] * 31.0 / 255.0 + 0.5), b = ivec3(mean[1] * 31.0 / 255.0 + 0.5), apart = b - a;
  bool isNear = all(greaterThanEqual(apart, ivec3(-4))) && all(lessThanEqual(apart, ivec3(3)));
  uint colors;
  vec3 first, second;
  if (isNear) {
    first = widen5(a);
    second = widen5(b);
    uvec3 base = uvec3(a), delta = uvec3(apart & 7);
    colors = base.r << 27u | delta.r << 24u | base.g << 19u | delta.g << 16u | base.b << 11u | delta.b << 8u | 2u;
  } else {
    uvec3 c = uvec3(mean[0] / 17.0 + 0.5), d = uvec3(mean[1] / 17.0 + 0.5);
    first = vec3(c * 17u);
    second = vec3(d * 17u);
    colors = c.r << 28u | d.r << 24u | c.g << 20u | d.g << 16u | c.b << 12u | d.b << 8u;
  }
  uint firstTable, secondTable, firstCodes, secondCodes;
  float off = fitHalf(first, isBelow, 0, firstTable, firstCodes) + fitHalf(second, isBelow, 1, secondTable, secondCodes);
  if (off >= best) return best;
  bits = uvec2(colors | firstTable << 5u | secondTable << 2u | (isBelow ? 1u : 0u), firstCodes | secondCodes);
  return off;
}

const vec3 FINEST = vec3(63.0, 127.0, 63.0);

vec3 widen(uvec3 c) { return vec3(c.r << 2u | c.r >> 4u, c.g << 1u | c.g >> 6u, c.b << 2u | c.b >> 4u); }

float trySlope(float best, inout uvec2 bits) {
  vec3 mean = vec3(0.0), right = vec3(0.0), down = vec3(0.0);
  for (int i = 0; i < 16; i++) {
    mean += px[i].rgb / 16.0;
    right += px[i].rgb * (float(i & 3) - 1.5) / 20.0;
    down += px[i].rgb * (float(i >> 2) - 1.5) / 20.0;
  }
  vec3 corner = mean - 1.5 * (right + down);
  uvec3 o = uvec3(clamp(corner / 255.0, 0.0, 1.0) * FINEST + 0.5);
  uvec3 h = uvec3(clamp((corner + 4.0 * right) / 255.0, 0.0, 1.0) * FINEST + 0.5), v = uvec3(clamp((corner + 4.0 * down) / 255.0, 0.0, 1.0) * FINEST + 0.5);
  vec3 from = widen(o), across = widen(h) - from, along = widen(v) - from;
  float off = 0.0;
  for (int i = 0; i < 16; i++) {
    vec3 miss = clamp(floor((float(i & 3) * across + float(i >> 2) * along + 4.0 * from + 2.0) / 4.0), 0.0, 255.0) - px[i].rgb;
    off += dot(miss, miss);
  }
  if (off >= best) return best;

  uint high = o.r << 25u | (o.g >> 6u) << 24u | (o.g & 63u) << 17u | (o.b >> 5u) << 16u | (o.b >> 3u & 3u) << 11u | (o.b & 7u) << 7u
    | (h.r >> 1u) << 2u | 2u | (h.r & 1u);
  // It is told from halves by a blue that would be out of range, and a red and green that wouldn't
  if (int(high >> 27u & 15u) + (int(high << 5u) >> 29) < 0) high |= 1u << 31u;
  if (int(high >> 19u & 15u) + (int(high << 13u) >> 29) < 0) high |= 1u << 23u;
  high |= (high >> 11u & 3u) + (high >> 8u & 3u) < 4u ? 1u << 10u : 7u << 13u;
  bits = uvec2(high, h.g << 25u | h.b << 19u | v.r << 13u | v.g << 6u | v.b);
  return off;
}

uvec2 makeColor() {
  uvec2 bits = uvec2(0u);
  float off = trySlope(1e18, bits);
  off = tryHalves(false, off, bits);
  tryHalves(true, off, bits);
  return turned(bits);
}
`;

// One channel: a number, and which of a table's 8 steps from it a pixel is at
const ETC_CHANNEL = `
const int STEPS[128] = int[128](
  -3, -6, -9, -15, 2, 5, 8, 14,  -3, -7, -10, -13, 2, 6, 9, 12,  -2, -5, -8, -13, 1, 4, 7, 12,  -2, -4, -6, -13, 1, 3, 5, 12,
  -3, -6, -8, -12, 2, 5, 7, 11,  -3, -7, -9, -11, 2, 6, 8, 10,  -4, -7, -8, -11, 3, 6, 7, 10,  -3, -5, -8, -11, 2, 4, 7, 10,
  -2, -6, -8, -10, 1, 5, 7, 9,  -2, -5, -8, -10, 1, 4, 7, 9,  -2, -4, -8, -10, 1, 3, 7, 9,  -2, -5, -7, -10, 1, 4, 6, 9,
  -3, -4, -7, -10, 2, 3, 6, 9,  -1, -2, -3, -10, 0, 1, 2, 9,  -4, -6, -8, -9, 3, 5, 7, 8,  -3, -5, -7, -9, 2, 4, 6, 8);

/** \`isFine\` for one of 11 bits rather than 8. */
uvec2 makeChannel(int channel, bool isFine) {
  float low = 255.0, high = 0.0, best = 1e18, scale = isFine ? 2040.0 / 2047.0 : 1.0, add = isFine ? 0.5 * scale : 0.0;
  for (int i = 0; i < 16; i++) {
    low = min(low, px[i][channel]);
    high = max(high, px[i][channel]);
  }
  uvec2 bits = uvec2(0u);
  for (int t = 0; t < 16 && best > 0.0; t++) {
    float least = float(STEPS[t * 8 + 3]), most = float(STEPS[t * 8 + 7]), times = floor((high - low) / (most - least));
    for (int more = 0; more < 2; more++) {
      float by = clamp(times + float(more), 1.0, 15.0), base = clamp(floor((high + low - by * (most + least)) / 2.0 + 0.5), 0.0, 255.0), off = 0.0;
      uvec2 found = uvec2(uint(base) << 24u | uint(by) << 20u | uint(t) << 16u, 0u);
      for (int i = 0; i < 16; i++) {
        float nearest = 1e18;
        uint code = 0u;
        for (int k = 0; k < 8; k++) {
          float far = abs(clamp((base + float(STEPS[t * 8 + k]) * by) * scale + add, 0.0, 255.0) - px[i][channel]);
          if (far < nearest) {
            nearest = far;
            code = uint(k);
          }
        }
        off += nearest * nearest;
        int at = 45 - ((i & 3) * 4 + (i >> 2)) * 3;
        if (at >= 32) found.x |= code << uint(at - 32);
        else {
          found.y |= code << uint(at);
          if (at > 29) found.x |= code >> uint(32 - at);
        }
      }
      if (off < best) {
        best = off;
        bits = found;
      }
    }
  }
  return turned(bits);
}
`;

const ETC_SOLID = `${ETC}${ETC_COLOR}
void main() {
  readPixels(u_first + blockIndex() * 2);
  block.xy = makeColor();
  readPixels(u_first + blockIndex() * 2 + 1);
  block.zw = makeColor();
}`;

const ETC_CLEAR = `${ETC}${ETC_COLOR}${ETC_CHANNEL}
void main() {
  readPixels(u_first + blockIndex());
  block = uvec4(makeChannel(3, false), makeColor());
}`;

const ETC_NORMALS = `${ETC}${ETC_CHANNEL}
void main() {
  readPixels(u_first + blockIndex());
  block = uvec4(makeChannel(0, true), makeChannel(1, true));
}`;

/** How a card makes and reads the textures that hold one kind of thing. */
interface Format { frag: string; format: number; /** How many bytes a block takes. */ size: 8 | 16 }

/** The formats a card can read, or null where it has none. Those of phones are only as a last resort elsewhere, where they may be unpacked again. */
function findFormats(gl: WebGL2RenderingContext): Record<Holds, Format> | null {
  const bc7 = gl.getExtension("EXT_texture_compression_bptc"), bc5 = gl.getExtension("EXT_texture_compression_rgtc");
  if (bc7 && bc5) {
    const color: Format = { frag: BC7, format: bc7.COMPRESSED_RGBA_BPTC_UNORM_EXT, size: 16 };
    return { solid: color, clear: color, normals: { frag: BC5, format: bc5.COMPRESSED_RED_GREEN_RGTC2_EXT, size: 16 } };
  }
  const etc = gl.getExtension("WEBGL_compressed_texture_etc");
  return etc && {
    solid: { frag: ETC_SOLID, format: etc.COMPRESSED_RGB8_ETC2, size: 8 },
    clear: { frag: ETC_CLEAR, format: etc.COMPRESSED_RGBA8_ETC2_EAC, size: 16 },
    normals: { frag: ETC_NORMALS, format: etc.COMPRESSED_RG11_EAC, size: 16 },
  };
}

/** A texture to make a compressed copy of. */
interface Job {
  picture: WebGLTexture;
  width: number;
  height: number;
  format: Format;
  program: WebGLProgram;
  isWanted: () => boolean;
  copy: WebGLTexture | null;
  /** Which rows of blocks of which copy are still to be drawn. */
  parts: { level: number; row: number; rows: number }[];
  done: (copy: WebGLTexture | null) => void;
  fail: (error: unknown) => void;
}

/** What blocks are made with, and where they are until they are in a texture. */
interface Maker {
  formats: Record<Holds, Format>;
  programs: Map<string, Promise<WebGLProgram | null>>;
  fbo: WebGLFramebuffer;
  vao: WebGLVertexArrayObject;
  buffer: WebGLBuffer;
  jobs: Job[];
  isRunning: boolean;
}

const _makers = new WeakMap<WebGL2RenderingContext, Maker | null>();

function findMaker(gl: WebGL2RenderingContext): Maker | null {
  let maker = _makers.get(gl);
  if (maker === undefined) {
    const formats = findFormats(gl);
    maker = formats && { formats, programs: new Map(), fbo: gl.createFramebuffer(), vao: gl.createVertexArray(), buffer: gl.createBuffer(), jobs: [], isRunning: false };
    _makers.set(gl, maker);
    if (!maker) return null;
    const blocks = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, blocks);
    gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA32UI, ROOM, TALL);
    gl.bindFramebuffer(gl.FRAMEBUFFER, maker.fbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, blocks, 0);
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, maker.buffer);
    gl.bufferData(gl.PIXEL_PACK_BUFFER, ROOM * TALL * 16, gl.STREAM_COPY);
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
  }
  return maker;
}

/** The program that makes blocks of a format, once it is made. */
function findProgram(gl: WebGL2RenderingContext, { programs }: Maker, { frag }: Format): Promise<WebGLProgram | null> {
  let found = programs.get(frag);
  if (!found) {
    const build = startProgram(gl, VERT, frag);
    programs.set(frag, found = whenMade(gl, build).then(() => runInSlice(() => finishProgram(gl, build))));
  }
  return found;
}

/** Until the card is done with what it was given. */
async function waitForCard(gl: WebGL2RenderingContext, sync: WebGLSync | null): Promise<void> {
  while (sync && !gl.isContextLost() && gl.clientWaitSync(sync, 0, 0) === gl.TIMEOUT_EXPIRED) await new Promise(done => setTimeout(done, 2));
  gl.deleteSync(sync);
}

/**
 * A compressed copy of a smooth texture and of its smaller copies, without the way it is read, made a part at a time between frames.
 * Null where the card has no format for one of its size, or it isn't wanted any more, which is asked before each part.
 */
export async function compressTexture(
  gl: WebGL2RenderingContext, picture: WebGLTexture, width: number, height: number, holds: Holds, isWanted: () => boolean,
): Promise<WebGLTexture | null> {
  // What is small is often a ramp or a palette, and takes little room
  if (width % 4 !== 0 || height % 4 !== 0 || Math.min(width, height) < 64) return null;
  const maker = await runInSlice(() => {
    const goBack = stepAside(gl), found = findMaker(gl);
    goBack();
    return found;
  });
  if (!maker) return null;
  const format = maker.formats[holds], program = isWanted() ? await findProgram(gl, maker, format) : null;
  if (!program) return null;

  const parts: Job["parts"] = [];
  for (let level = 0; level <= Math.log2(Math.max(width, height)); level++) {
    const { across, down } = countBlocks(width, height, level), rows = Math.floor(ROOM * TALL * 16 / format.size / across);
    for (let row = 0; row < down; row += rows) parts.push({ level, row, rows: Math.min(rows, down - row) });
  }
  return new Promise((done, fail) => {
    maker.jobs.push({ picture, width, height, format, program, isWanted, copy: null, parts, done, fail });
    if (!maker.isRunning) void runJobs(gl, maker);
  });
}

/** How many blocks a copy of a picture is across and down. */
function countBlocks(width: number, height: number, level: number): { across: number; down: number } {
  return { across: Math.ceil(Math.max(1, width >> level) / 4), down: Math.ceil(Math.max(1, height >> level) / 4) };
}

/** Make all textures that are asked for, however many come meanwhile. */
async function runJobs(gl: WebGL2RenderingContext, maker: Maker): Promise<void> {
  maker.isRunning = true;
  const sent: Promise<void>[] = [];
  while (maker.jobs.length > 0) {
    try {
      const { sync, made } = await runInSlice(() => makeBlocks(gl, maker));
      sent.push(waitForCard(gl, sync).then(() => { for (const { done, copy } of made) done(copy); }));
    } catch (error) {
      for (const { fail } of maker.jobs.splice(0)) fail(error);
    }
    if (sent.length >= MOST_SENT) await sent.shift();
  }
  maker.isRunning = false;
}

/** Make as many blocks as there is room for, of as many textures as that takes. Gives those that were finished, and what tells when the card is done. */
function makeBlocks(gl: WebGL2RenderingContext, { jobs, fbo, vao, buffer }: Maker): { sync: WebGLSync | null; made: Job[] } {
  const goBack = stepAside(gl), made: Job[] = [], uploads: (() => void)[] = [];
  gl.bindVertexArray(vao);
  gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
  let used = 0;
  while (jobs.length > 0) {
    const job = jobs[0], { picture, width, height, format, program, parts } = job;
    if (!job.isWanted()) {
      gl.deleteTexture(job.copy);
      job.done(null);
      jobs.shift();
      continue;
    }
    const { level, row, rows } = parts[0], { across } = countBlocks(width, height, level);
    const count = across * rows, tall = Math.ceil(count * format.size / 16 / ROOM), from = used;
    if (from + tall > TALL) break;
    if (!job.copy) {
      job.copy = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, job.copy);
      gl.texStorage2D(gl.TEXTURE_2D, 1 + Math.floor(Math.log2(Math.max(width, height))), format.format, width, height);
    }
    gl.useProgram(program);
    gl.bindTexture(gl.TEXTURE_2D, picture);
    gl.uniform1i(gl.getUniformLocation(program, "u_picture"), 0);
    gl.uniform1i(gl.getUniformLocation(program, "u_level"), level);
    gl.uniform1i(gl.getUniformLocation(program, "u_across"), across);
    // The shader counts blocks from the first row of all
    gl.uniform1i(gl.getUniformLocation(program, "u_first"), row * across - from * ROOM * 16 / format.size);
    gl.viewport(0, from, ROOM, tall);
    gl.drawArrays(gl.TRIANGLES, 0, 3);

    uploads.push(() => {
      gl.bindTexture(gl.TEXTURE_2D, job.copy);
      gl.compressedTexSubImage2D(gl.TEXTURE_2D, level, 0, row * 4, Math.max(1, width >> level), Math.min(rows * 4, Math.max(1, height >> level) - row * 4),
        format.format, count * format.size, from * ROOM * 16);
    });
    used += tall;
    parts.shift();
    if (parts.length === 0) made.push(jobs.shift()!);
  }

  if (used > 0) {
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, buffer);
    gl.readPixels(0, 0, ROOM, used, gl.RGBA_INTEGER, gl.UNSIGNED_INT, 0);
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
    gl.bindBuffer(gl.PIXEL_UNPACK_BUFFER, buffer);
    for (const upload of uploads) upload();
    gl.bindBuffer(gl.PIXEL_UNPACK_BUFFER, null);
  }
  goBack();
  const sync = used > 0 ? gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0) : null;
  gl.flush();
  return { sync, made };
}
