import { F_BONE, F_CR, F_FLAGS, F_OPACITY, F_PQX, F_PX, F_QX, F_SX, F_TX, F_U, FLAG_BILLBOARD, FLAG_EMISSIVE, FLAG_ORIGIN, STRIDE } from "@jexs/physics";

// ─── Shader auto-upgrade ─────────────────────────────────────────────────────

/** Convert a GLSL 100 es vertex shader to GLSL 300 es. */
export function upgradeVert(src: string): string {
  return "#version 300 es\n" + src
    .replace(/\battribute\b/g, "in")
    .replace(/\bvarying\b/g, "out");
}

/** Convert a GLSL 100 es fragment shader to GLSL 300 es. */
export function upgradeFrag(src: string): string {
  // Extract precision qualifier so it appears before any declarations in GLSL 300 es
  const precMatch = src.match(/precision\s+(lowp|mediump|highp)\s+float\s*;/);
  const prec = precMatch ? precMatch[1] : "mediump";
  let s = src
    .replace(/\bvarying\b/g, "in")
    .replace(/\btexture2D\b/g, "texture")
    .replace(/\bgl_FragColor\b/g, "_fragColor")
    .replace(/#extension GL_OES_standard_derivatives\s*:\s*enable\s*\n?/g, "")
    .replace(/precision\s+(lowp|mediump|highp)\s+float\s*;\n?/g, "");
  return `#version 300 es\nprecision ${prec} float;\nout vec4 _fragColor;\n` + s;
}

// ─── Shaders ────────────────────────────────────────────────────────────────

/**
 * The attributes a 3D vertex carries, each bound to its index here in every
 * program. WebGL otherwise picks the locations per program, and a custom shader
 * is fed through the default one's.
 */
export const VERTEX_ATTRIBS = ["a_position", "a_normal", "a_uv", "a_useTexture"];

/** What there is for each copy that is drawn: which entity it is, see `packCopy`. */
export const COPY_ATTRIB = 4;

/** What a mesh that bends has besides, in the shaders `bend` makes: the four bones each vertex follows and how much. */
export const BONE_ATTRIBS = { a_bones: 5, a_weights: 6 };

/** What the names of what a vertex carries start with as it is on the card, where a shader reads what is worked out from it. */
export const STILL = "still_";

/** How many bones a row of the texture of them holds, each in three texels. */
export const BONES_ACROSS = 341;

/** How many entities a row of their texture holds, and how many texels each has there. */
export const ROWS_ACROSS = 256, ROW_TEXELS = STRIDE / 4;

/** A copy is a slot in the lowest 23 bits, whether it shows a picture in the next, and how much of it is gone in the rest. */
const COPY_PICTURE = 23, COPY_GONE = 24, SLOTS = 2 ** COPY_PICTURE - 1;

export const packCopy = (slot: number, picture: boolean, gone: number): number =>
  (slot | (picture ? 1 << COPY_PICTURE : 0) | Math.round(gone * 252) << COPY_GONE) >>> 0;

/** Which texel of a row a field is in. */
export const texelOf = (field: number): number => field >> 2;

/** GLSL that reads the rows of entities, see `RowTable`. `Copies` is the same for all that a camera sees. */
export const READ_ROWS = `
layout(std140) uniform Copies {
  highp vec4 copy_facing; // where the camera is, or in ortho, with 1 after it, which way that is from everything
  highp vec3 copy_up;
  highp float copy_back; // how much of the way back to the step before
};
uniform highp sampler2D copy_rows;
highp vec4 copy_row(highp int slot, highp int texel) {
  return texelFetch(copy_rows, ivec2(slot % ${ROWS_ACROSS} * ${ROW_TEXELS} + texel, slot / ${ROWS_ACROSS}), 0);
}
highp vec4 copy_turn(highp vec4 turn, highp vec4 before) {
  if (copy_back == 0.0 || before == turn) return turn;
  // The short way round: a quaternion and its opposite are the same rotation
  if (dot(turn, before) < 0.0) before = -before;
  return normalize(turn + (before - turn) * copy_back);
}`;

/**
 * GLSL that reads the row of the entity a copy is of: where it is, on its way from where it was a step before, its
 * color and the part of its picture it shows.
 * All of its names start with `copy_`, for a custom shader to have any others.
 */
export const READ_COPY = `${READ_ROWS}
uniform highp vec4 copy_tint;
in highp uint a_copy;
highp vec4 copy_read(highp int texel) {
  return copy_row(int(a_copy & ${SLOTS}u), texel);
}
highp vec3 copy_unit(highp vec3 v) {
  highp float size = length(v);
  return size > 0.0 ? v / size : v;
}
highp int copy_flags() {
  return int(copy_read(${texelOf(F_FLAGS)}).w);
}
highp mat4 copy_model() {
  highp vec4 place = copy_read(${texelOf(F_TX)}), turn = copy_turn(copy_read(${texelOf(F_QX)}), copy_read(${texelOf(F_PQX)}));
  highp vec3 size = copy_read(${texelOf(F_SX)}).xyz, at = place.xyz + (copy_read(${texelOf(F_PX)}).xyz - place.xyz) * copy_back;
  highp int flags = int(place.w);
  highp mat3 m;
  if ((flags & ${FLAG_BILLBOARD}) != 0) {
    highp vec3 ahead = copy_unit(copy_facing.w > 0.5 ? copy_facing.xyz : copy_facing.xyz - at), right = copy_unit(cross(copy_up, ahead));
    m = mat3(right, cross(ahead, right), ahead);
  } else {
    highp vec3 twice = turn.xyz + turn.xyz;
    highp vec3 x = turn.x * twice, w = turn.w * twice;
    highp float yy = turn.y * twice.y, yz = turn.y * twice.z, zz = turn.z * twice.z;
    m = mat3(1.0 - yy - zz, x.y + w.z, x.z - w.y, x.y - w.z, 1.0 - x.x - zz, yz + w.x, x.z + w.y, yz - w.x, 1.0 - x.x - yy);
  }
  m[0] *= size.x;
  m[1] *= size.y;
  m[2] *= size.z == 0.0 ? 0.01 : size.z;
  // Its rotation turns it about its center
  if ((flags & ${FLAG_ORIGIN}) == 0) at += (size - m[0] - m[1] - (size.z == 0.0 ? vec3(0.0) : m[2])) * 0.5;
  return mat4(vec4(m[0], 0.0), vec4(m[1], 0.0), vec4(m[2], 0.0), vec4(at, 1.0));
}
highp vec4 copy_color() {
  highp vec4 color = copy_read(${texelOf(F_CR)}) * copy_tint;
  color.a *= copy_read(${texelOf(F_OPACITY)}).w;
  return color;
}
// A mesh, which turns about its origin, has its own places in its picture laid out
highp vec2 copy_uv(highp vec2 uv) {
  highp vec4 part = copy_read(${texelOf(F_U)});
  return (copy_flags() & ${FLAG_ORIGIN}) != 0 ? uv : part.xy + uv * part.zw;
}`;

/** The start of the main function of a GLSL source. */
const MAIN = /\bvoid\s+main\s*\(\s*(?:void\s*)?\)\s*\{/;

/**
 * Have a 3D vertex shader find the vertices of a mesh that bends where its bones have them. It reads `a_position`
 * and `a_normal` as before, which are worked out before all else it does.
 */
export function bend(vert: string): string {
  let assigns = "";
  return vert
    .replace(/\b(?:attribute|in)\s+(?:(?:lowp|mediump|highp)\s+)?(vec[34])\s+(a_position|a_normal)\s*;/g, (_, type: string, name: string) => {
      assigns += name === "a_normal" ? ` ${name} = mat3(bent) * ${STILL}${name};`
        : type === "vec4" ? ` ${name} = bent * ${STILL}${name};` : ` ${name} = (bent * vec4(${STILL}${name}, 1.0)).xyz;`;
      return `in ${type} ${STILL}${name}; ${type} ${name};`;
    })
    .replace(MAIN, main => `
uniform highp sampler2D u_bones;
in highp uvec4 a_bones;
in highp vec4 a_weights;
highp mat4 readBone(highp uint bone) {
  highp int at = int(copy_read(${texelOf(F_BONE)}).w) + int(bone);
  highp ivec2 texel = ivec2(at % ${BONES_ACROSS} * 3, at / ${BONES_ACROSS});
  return transpose(mat4(
    texelFetch(u_bones, texel, 0), texelFetch(u_bones, texel + ivec2(1, 0), 0), texelFetch(u_bones, texel + ivec2(2, 0), 0), vec4(0.0, 0.0, 0.0, 1.0)));
}
${main}
  highp mat4 bent = readBone(a_bones.x) * a_weights.x + readBone(a_bones.y) * a_weights.y + readBone(a_bones.z) * a_weights.z + readBone(a_bones.w) * a_weights.w;
 ${assigns}`);
}

/** How many numbers a row of the texture of `copy_list` holds, how many looks one of `copy_materials`, and how many texels each has there. */
export const LIST_ACROSS = 1024, MATERIALS_ACROSS = 256, MATERIAL_TEXELS = 3;

/**
 * Have a 3D shader draw copies of many shapes with one call, see `MultiDraw`: which copy a vertex is of is found by which
 * draw it is of. With `lit` so is the material, which then isn't in uniforms.
 */
export function drawMany(vert: string, frag: string, lit = false): { vert: string; frag: string } {
  const material = (texel: number) => `texelFetch(copy_materials, ivec2(look % ${MATERIALS_ACROSS} * ${MATERIAL_TEXELS} + ${texel}, look / ${MATERIALS_ACROSS}), 0)`;
  const vs = vert
    .replace("uniform highp vec4 copy_tint;", "highp vec4 copy_tint;")
    .replace("in highp uint a_copy;", `
highp uint a_copy;
uniform highp usampler2D copy_list;
uniform highp int copy_draws; // where in the list the draws of this call are
highp int copy_find(highp int at) {
  return int(texelFetch(copy_list, ivec2(at % ${LIST_ACROSS}, at / ${LIST_ACROSS}), 0).x);
}
${lit ? "uniform highp sampler2D copy_materials;\nflat out highp vec3 u_surface;\nflat out highp vec3 u_glow;" : ""}`)
    .replace(MAIN, main => `${main}
  highp int draw = copy_draws + gl_DrawID * 2;
  a_copy = uint(copy_find(copy_find(draw) + gl_InstanceID));
  ${lit ? `highp int look = copy_find(draw + 1);
  copy_tint = ${material(0)};
  u_surface = ${material(1)}.xyz;
  u_glow = ${material(2)}.xyz;` : ""}`);
  return { vert: `#extension GL_ANGLE_multi_draw : require\n${vs}`, frag: lit ? frag.replace(/\buniform (vec3 u_(?:surface|glow);)/g, "flat in highp $1") : frag };
}

/** The uniforms a custom 3D shader reads about its entity, and what works each out. */
const COPY_UNIFORMS: Record<string, string> = { u_model: "copy_model()", u_color: "copy_color()" };

/** Take what is about the entity out of the uniforms of a GLSL source without comments, with `declare` writing what each becomes. */
function takeCopyUniforms(src: string, declare: (type: string, name: string) => string): string {
  return src.replace(/\buniform\s+((?:(?:lowp|mediump|highp)\s+)?(?:mat4|vec4))\s+([^;]+);/g, (whole, type: string, list: string) => {
    const names = list.split(",").map(name => name.trim());
    const taken = names.filter(name => name in COPY_UNIFORMS);
    if (taken.length === 0) return whole;
    const rest = names.filter(name => !(name in COPY_UNIFORMS));
    return [...taken.map(name => declare(type, name)), ...rest.map(name => `uniform ${type} ${name};`)].join(" ");
  });
}

/**
 * Have a custom 3D shader read its entity's `u_model` and `u_color` per copy, for one draw to show many
 * entities, as it does `a_color` and the place `a_uv` in its picture. The vertex shader works them out
 * before all else it does, and hands on what the fragment shader reads.
 */
export function readPerCopy(vert: string, frag: string): { vert: string; frag: string } {
  const [vs, fs] = [vert, frag].map(src => src.replace(/\/\*[\s\S]*?\*\/|\/\/.*/g, comment => comment.replace(/.+/g, " ")));
  const handed = new Map<string, string>();
  const fragment = takeCopyUniforms(fs, (type, name) => {
    handed.set(name, type);
    return `flat in ${type} copy_${name};`;
  }).replace(/\bu_(model|color)\b/g, "copy_$&");

  let outputs = "", assigns = "";
  const vertex = takeCopyUniforms(vs, (type, name) => {
    assigns += ` ${name} = ${COPY_UNIFORMS[name]};`;
    return `${type} ${name};`;
  }).replace(/\b(?:attribute|in)\s+((?:(?:lowp|mediump|highp)\s+)?)(vec4\s+a_color|vec2\s+a_uv)\s*;/g, (_, precision: string, read: string) => {
    if (read.endsWith("a_color")) {
      assigns += " a_color = copy_color();";
      return `${precision}vec4 a_color;`;
    }
    assigns += ` a_uv = copy_uv(${STILL}a_uv);`;
    return `in ${precision}vec2 ${STILL}a_uv; ${precision}vec2 a_uv;`;
  });
  for (const [name, type] of handed) {
    outputs += `flat out ${type} copy_${name};\n`;
    assigns += ` copy_${name} = ${COPY_UNIFORMS[name]};`;
  }
  return { vert: vertex.replace(MAIN, main => `${READ_COPY}\n${outputs}${main}${assigns}`), frag: fragment };
}

export const VERT_SRC = `
attribute vec2 a_position;
uniform mat3 u_transform;
uniform mat3 u_projection;
uniform vec4 u_uvRect;
uniform float u_pointSize;
varying vec2 v_uv;
void main() {
  v_uv = u_uvRect.xy + a_position * u_uvRect.zw;
  vec3 pos = u_projection * u_transform * vec3(a_position, 1.0);
  gl_Position = vec4(pos.xy, 0.0, 1.0);
  gl_PointSize = u_pointSize;
}`;

export const FRAG_SRC = `
precision mediump float;
uniform vec4 u_color;
uniform sampler2D u_texture;
uniform bool u_useTexture;
varying vec2 v_uv;
void main() {
  if (u_useTexture) {
    gl_FragColor = texture2D(u_texture, v_uv) * u_color;
  } else {
    gl_FragColor = u_color;
  }
}`;

// ─── Post-process shaders ────────────────────────────────────────────────────

export const POST_VERT_SRC = `
attribute vec2 a_position;
varying vec2 v_uv;
void main() {
  v_uv = a_position * 0.5 + 0.5;
  gl_Position = vec4(a_position, 0.0, 1.0);
}`;

export const POST_FRAG_SRC = `
precision mediump float;
uniform sampler2D u_texture;
uniform float u_opacity;
varying vec2 v_uv;
void main() {
  gl_FragColor = texture2D(u_texture, v_uv) * u_opacity;
}`;

/** One direction of a blur, with what `findBlurReads` gives. It reads between pixels, so a place in the picture has to be exact. */
export const BLUR_FRAG_SRC = `
precision highp float;
uniform sampler2D u_texture;
uniform vec2 u_direction;
uniform vec2 u_reads[5];
varying vec2 v_uv;
void main() {
  vec4 sum = texture2D(u_texture, v_uv) * u_reads[0].y;
  for (int i = 1; i < 5; i++) {
    if (u_reads[i].y == 0.0) break;
    vec2 away = u_direction * u_reads[i].x;
    sum += (texture2D(u_texture, v_uv + away) + texture2D(u_texture, v_uv - away)) * u_reads[i].y;
  }
  gl_FragColor = sum;
}`;

// FXAA fragment shader (Nvidia FXAA 3.11 simplified)
export const FXAA_FRAG_SRC = `
precision mediump float;
uniform sampler2D u_texture;
uniform vec2 u_texelSize;
varying vec2 v_uv;
void main() {
  float FXAA_SPAN_MAX = 8.0;
  float FXAA_REDUCE_MUL = 1.0/8.0;
  float FXAA_REDUCE_MIN = 1.0/128.0;
  vec3 rgbNW = texture2D(u_texture, v_uv + vec2(-1.0, -1.0) * u_texelSize).rgb;
  vec3 rgbNE = texture2D(u_texture, v_uv + vec2( 1.0, -1.0) * u_texelSize).rgb;
  vec3 rgbSW = texture2D(u_texture, v_uv + vec2(-1.0,  1.0) * u_texelSize).rgb;
  vec3 rgbSE = texture2D(u_texture, v_uv + vec2( 1.0,  1.0) * u_texelSize).rgb;
  vec3 rgbM  = texture2D(u_texture, v_uv).rgb;
  vec3 luma = vec3(0.299, 0.587, 0.114);
  float lumaNW = dot(rgbNW, luma);
  float lumaNE = dot(rgbNE, luma);
  float lumaSW = dot(rgbSW, luma);
  float lumaSE = dot(rgbSE, luma);
  float lumaM  = dot(rgbM,  luma);
  float lumaMin = min(lumaM, min(min(lumaNW, lumaNE), min(lumaSW, lumaSE)));
  float lumaMax = max(lumaM, max(max(lumaNW, lumaNE), max(lumaSW, lumaSE)));
  vec2 dir;
  dir.x = -((lumaNW + lumaNE) - (lumaSW + lumaSE));
  dir.y =  ((lumaNW + lumaSW) - (lumaNE + lumaSE));
  float dirReduce = max((lumaNW + lumaNE + lumaSW + lumaSE) * 0.25 * FXAA_REDUCE_MUL, FXAA_REDUCE_MIN);
  float rcpDirMin = 1.0 / (min(abs(dir.x), abs(dir.y)) + dirReduce);
  dir = min(vec2(FXAA_SPAN_MAX), max(vec2(-FXAA_SPAN_MAX), dir * rcpDirMin)) * u_texelSize;
  vec4 near = 0.5 * (
    texture2D(u_texture, v_uv + dir * (1.0/3.0 - 0.5)) +
    texture2D(u_texture, v_uv + dir * (2.0/3.0 - 0.5)));
  vec4 wide = near * 0.5 + 0.25 * (
    texture2D(u_texture, v_uv + dir * -0.5) +
    texture2D(u_texture, v_uv + dir *  0.5));
  float lumaWide = dot(wide.rgb, luma);
  gl_FragColor = (lumaWide < lumaMin || lumaWide > lumaMax) ? near : wide;
}`;

/** What is bright enough to glow, at half the size: each of the four pixels that become one is told apart, or a small light would be lost among what is dark around it. */
export const BLOOM_BRIGHT_FRAG_SRC = `
precision highp float;
uniform sampler2D u_texture;
uniform vec2 u_texelSize;
uniform float u_threshold;
varying vec2 v_uv;
vec4 findBright(vec2 away) {
  vec4 c = texture2D(u_texture, v_uv + away * u_texelSize);
  return dot(c.rgb, vec3(0.2126, 0.7152, 0.0722)) > u_threshold ? c : vec4(0.0);
}
void main() {
  gl_FragColor = 0.25 * (findBright(vec2(-0.5)) + findBright(vec2(0.5, -0.5)) + findBright(vec2(-0.5, 0.5)) + findBright(vec2(0.5)));
}`;

// Bloom composite: add bloom texture on top of scene
export const BLOOM_COMPOSITE_FRAG_SRC = `
precision mediump float;
uniform sampler2D u_texture;
uniform sampler2D u_bloom;
uniform float u_intensity;
varying vec2 v_uv;
void main() {
  // Where the scene is clear, the glow is as solid as it is over what it glows from
  gl_FragColor = min(texture2D(u_texture, v_uv) + texture2D(u_bloom, v_uv) * u_intensity, 1.0);
}`;

/**
 * Turns a frame the right way up, from the top as picture files are, with its colors as they are in one:
 * not multiplied by how solid they are. What only adds light is as solid as it is bright.
 */
export const SNAPSHOT_FRAG_SRC = `
precision mediump float;
uniform sampler2D u_texture;
varying vec2 v_uv;
void main() {
  vec4 c = texture2D(u_texture, vec2(v_uv.x, 1.0 - v_uv.y));
  float solid = max(c.a, max(c.r, max(c.g, c.b)));
  gl_FragColor = solid > 0.0 ? vec4(c.rgb / solid, solid) : vec4(0.0);
}`;

export const POST_QUAD_VERTS = new Float32Array([-1, -1, 1, -1, -1, 1, 1, -1, 1, 1, -1, 1]);

// ─── Skybox atmospheric shaders ─────────────────────────────────────────────
export const SKYBOX_VERT_SRC = `
attribute vec2 a_position;
varying vec2 v_pos;
void main() {
  gl_Position = vec4(a_position, 1.0, 1.0);
  v_pos = a_position;
}`;

export const SKYBOX_FRAG_SRC = `
precision mediump float;
uniform vec3 u_skyTop;
uniform vec3 u_skyBottom;
uniform vec2 u_sunPos;
uniform float u_aspect;
varying vec2 v_pos;
void main() {
  vec2 p = v_pos;
  p.x *= u_aspect;
  vec2 sp = u_sunPos;
  sp.x *= u_aspect;
  float height = v_pos.y * 0.5 + 0.5;
  vec3 zenith = u_skyTop;
  vec3 horizon = mix(u_skyBottom, u_skyTop, 0.35);
  float hCurve = height * height;
  vec3 sky = mix(horizon, zenith, hCurve);
  float sunDist = length(p - sp);
  float glow = exp(-sunDist * sunDist * 2.5);
  float halo = exp(-sunDist * 0.8);
  float disc = smoothstep(0.08, 0.03, sunDist);
  sky = mix(sky, u_skyBottom, glow * 0.8);
  sky += u_skyBottom * halo * 0.25;
  sky += vec3(1.0, 0.97, 0.85) * disc;
  float horizonGlow = exp(-height * height * 8.0);
  sky = mix(sky, u_skyBottom * 0.5 + vec3(0.15), horizonGlow * 0.3);
  gl_FragColor = vec4(sky, 1.0);
}`;

// ─── 3D Shaders ─────────────────────────────────────────────────────────────

export const MESH_STRIDE = 8; // floats per vertex of a shape or mesh: position(3) + normal(3) + uv(2)
export const MESH_STRIDE_BYTES = MESH_STRIDE * 4;

/** How many of the point and spot lights have shadows at once, each in a tile of a picture this many pixels wide. */
export const MOST_TILES = 16, TILES_SIZE = 2048;
/** How many directional lights are on at once. */
export const MOST_SUNS = 8;

/**
 * What the 3D programs read alike in a frame, uploaded once for all of them, and the type of each.
 * One number follows what has three, as they share the room of four. See `SceneBlock` for what writes it.
 */
export const SCENE_FIELDS = {
  u_projection: "mat4",
  u_view: "mat4",
  // The shadows of the first directional light, in 3 cascades: what each shows, and how far along the view the first two reach
  u_lightViewProj: "mat4[3]",
  u_cascadeSplits: "vec3",
  u_shadowEnabled: "float",
  // Directional lights: the way each shines and its color, and how many are on. The first is the one with shadows
  u_sunDirs: `vec3[${MOST_SUNS}]`,
  u_sunColors: `vec3[${MOST_SUNS}]`,
  u_ambientColor: "vec3",
  u_suns: "int",
  // For each tile with the shadows of another light what it shows, and its corner and size in the picture and how wide a pixel of it is 1 away
  u_tileViews: `mat4[${MOST_TILES}]`,
  u_tiles: `vec4[${MOST_TILES}]`,
  // The 3D view: its corner, and 1 over its size, in pixels
  u_viewRect: "vec4",
  u_eyePos: "vec3",
  u_shadowBias: "float",
  // Which way the camera is from everything in ortho, 0 in perspective
  u_backward: "vec3",
  u_shadowTexelSize: "float",
  // What gives the slice of cells a distance along the view is in, once multiplied and added, of its logarithm unless in ortho
  u_cellSlices: "vec3",
  u_shadowSoftness: "float",
  u_fogColor: "vec3",
  u_fogNear: "float",
  u_fogFar: "float",
  u_ssaoEnabled: "float",
};
export type SceneField = keyof typeof SCENE_FIELDS;

const SCENE_BLOCK = `layout(std140) uniform Scene {
${Object.entries(SCENE_FIELDS).map(([name, type]) => `  ${type} ${name};`).join("\n")}
};`;

/**
 * Have a custom 3D shader read the scene as the built-in ones do. Both of its sources get the block, after any
 * `#version` and `#extension`, and what they declare of it themselves is left out. The two have to read it in the
 * same precision, so that is the highest, whatever they ask for.
 */
export function readScene(vert: string, frag: string): { vert: string; frag: string } {
  const [vs, fs] = [vert, frag].map(src => src
    .replace(/\bprecision\s+\w+\s+(?:float|int)\s*;/g, "")
    .replace(/\buniform\s+((?:(?:lowp|mediump|highp)\s+)?\w+)\s+([^;{]+);/g, (whole, type: string, list: string) => {
      const names = list.split(",").map(name => name.trim()), rest = names.filter(name => !(name.replace(/\s*\[.*/, "") in SCENE_FIELDS));
      return rest.length === names.length ? whole : rest.length > 0 ? `uniform ${type} ${rest.join(", ")};` : "";
    })
    .replace(/^(?:\s*#(?:version|extension)\b.*(?:\n|$))*/, first => `${first}precision highp float;\nprecision highp int;\n${SCENE_BLOCK}\n`));
  return { vert: vs, frag: fs };
}

export const VERT_3D_SRC = `
${SCENE_BLOCK}
${READ_COPY}
attribute vec3 a_position;
attribute vec3 a_normal;
attribute vec2 a_uv;
// Whether its triangles may go around either way, as those of an entity's own vertices
uniform float u_eitherWay;
varying vec2 v_uv;
varying vec4 v_color;
varying float v_useTexture;
varying vec3 v_normal;
varying vec3 v_worldPos;
varying float v_emissive;
varying float v_viewZ;
varying float v_front;
varying float v_gone;
void main() {
  mat4 model = copy_model();
  vec4 worldPos = model * vec4(a_position, 1.0);
  v_worldPos = worldPos.xyz;
  vec3 at = (u_view * worldPos).xyz;
  // Over its size along each axis squared, a parent's included
  mat3 m3 = mat3(model);
  vec3 sizes = vec3(dot(m3[0], m3[0]), dot(m3[1], m3[1]), dot(m3[2], m3[2]));
  v_normal = m3 * (a_normal / mix(sizes, vec3(1.0), equal(sizes, vec3(0.0))));
  if (u_eitherWay > 0.5) {
    // Its normal is turned to the viewer here
    if (dot(mat3(u_view) * v_normal, mix(-at, vec3(0.0, 0.0, 1.0), u_projection[3].w)) < 0.0) v_normal = -v_normal;
    v_front = 0.0;
  } else {
    // A mirrored shape shows its vertices going around the other way
    v_front = determinant(m3) < 0.0 ? -1.0 : 1.0;
  }
  v_uv = copy_uv(a_uv);
  v_color = copy_color();
  v_useTexture = float(a_copy >> ${COPY_PICTURE} & 1u);
  v_gone = float(a_copy >> ${COPY_GONE}) / 255.0;
  v_emissive = (copy_flags() & ${FLAG_EMISSIVE}) != 0 ? 1.0 : 0.0;
  v_viewZ = -at.z;
  gl_Position = u_projection * u_view * worldPos;
}`;

/** GLSL: a color in linear light, as the screen shows it. */
export const TO_SCREEN = `
vec3 toScreen(vec3 c) {
  return mix(c * 12.92, 1.055 * pow(c, vec3(1.0 / 2.4)) - 0.055, step(0.0031308, c));
}`;

/** How many cells the view is cut into to list the lights that reach each, see `lightCells.ts`. */
export const CELLS_ACROSS = 16, CELLS_UP = 9, CELLS_ALONG = 24;
export const CELL_COUNT = CELLS_ACROSS * CELLS_UP * CELLS_ALONG;
/** How many numbers a row of the lists' texture holds. */
export const CELL_ROW = 1024;
/** How many numbers a point or spot light has, 4 in each of its texels. */
export const LIGHT_STRIDE = 12;
/** How much a picture's alpha changes over the edge of what is cut out by it, at the least: it is all there half of this over the cutoff. */
export const CUT_EDGE = 1 / 16;

// The colors of the lights and the fog come in linear light. An entity's color and
// its texture are as the screen shows them.
//
// `HOLES` is for pictures that aren't solid all over: a program that may leave pixels out has the card
// work out what is hidden too. `LIGHT_SHADOWS` is for shadows of point and spot lights, which slow all
// of these lights down. `SMOOTH_CUTS` is for a target with several samples a pixel.
export const FRAG_3D_SRC = `
precision highp float;
precision highp int;
${SCENE_BLOCK}
uniform sampler2D u_texture;
// What of the picture is less solid than this isn't there and the rest is solid, all of it at 0. Under 0, it is as see-through as it is
uniform float u_alphaCutoff;
// How rough and how metallic the surface is, how much it reflects seen head-on, and the picture of the first two
uniform vec3 u_surface;
uniform sampler2D u_surfaceMap;
uniform float u_surfaceMapEnabled;
// Point and spot lights, a row each: where it is and how far it reaches, its color and the cosine of
// its cone (under -1 without one), and which way it points and 1 more than the tile its shadows are in
uniform highp sampler2D u_lights;
// The tiles with the shadows of those lights
uniform highp sampler2DShadow u_lightShadows;
// For each cell of the view, where its lights start in the lists times 512, plus how many it has. The lists follow, a byte for each light
uniform highp usampler2D u_lightCells;
// The cascades of the first directional light, side by side
uniform highp sampler2DShadow u_shadowMap;
// Normal mapping
uniform sampler2D u_normalMap;
uniform float u_normalMapEnabled;
uniform float u_normalScale;
// What the surface gives off itself, in linear light, and the picture of where
uniform vec3 u_glow;
uniform sampler2D u_glowMap;
uniform float u_glowMapEnabled;
// SSAO (sampled in screen space, multiplied into ambient)
uniform sampler2D u_ssaoMap;
varying vec2 v_uv;
varying vec4 v_color;
varying float v_useTexture;
varying vec3 v_normal;
varying vec3 v_worldPos;
varying float v_emissive;
varying float v_viewZ;
varying float v_front; // whether the front of a shape counts as its front: 1, or -1 when it is mirrored. 0 if its normal faces the viewer already
varying float v_gone; // how much of what is far away is gone

${TO_SCREEN}
vec3 toLinear(vec3 c) {
  return mix(c / 12.92, pow((c + 0.055) / 1.055, vec3(2.4)), step(0.04045, c));
}

// Poisson disk shadow sample with per-pixel rotation
float poissonShadow(vec2 base, vec2 offset, float r, float ca, float sa, float d, float ci) {
  vec2 o = vec2(ca * offset.x - sa * offset.y, sa * offset.x + ca * offset.y) * r;
  vec2 atlasUV = vec2((base.x + o.x + ci) / 3.0, base.y + o.y);
  return textureLod(u_shadowMap, vec3(atlasUV, d), 0.0);
}

// Cascaded shadow map with rotated Poisson disk PCF (8 samples)
float calcShadow(vec3 worldPos, vec3 normal, vec3 ld, float viewZ) {
  // Select cascade by view-space depth
  float ci;
  mat4 light;
  if (viewZ < u_cascadeSplits.x) {
    ci = 0.0;
    light = u_lightViewProj[0];
  } else if (viewZ < u_cascadeSplits.y) {
    ci = 1.0;
    light = u_lightViewProj[1];
  } else {
    ci = 2.0;
    light = u_lightViewProj[2];
  }
  // Softer shadows for further cascades (covers larger area)
  float r = u_shadowSoftness * u_shadowTexelSize * (1.0 + ci * 0.5);

  // A surface the light grazes is nearer to it a sample away, and would shadow itself: move off it by
  // as far as the samples reach, in the world, times the sine of the angle between its normal and the light
  float reach = r * 1.25 + u_shadowTexelSize * 0.75;
  float across = 2.0 / length(vec3(light[0].x, light[1].x, light[2].x));
  vec4 ls = light * vec4(worldPos + normal * (reach * across * length(cross(normal, ld))), 1.0);
  vec3 pc = ls.xyz / ls.w * 0.5 + 0.5;
  if (pc.x < 0.0 || pc.x > 1.0 || pc.y < 0.0 || pc.y > 1.0 || pc.z > 1.0) return 1.0;

  float d = pc.z - u_shadowBias;

  // Per-pixel Poisson disk rotation to reduce banding
  float n = fract(sin(dot(gl_FragCoord.xy, vec2(12.9898, 78.233))) * 43758.5453);
  float ca = cos(n * 6.283185), sa = sin(n * 6.283185);

  // 8-sample rotated Poisson disk PCF
  float s = 0.0;
  s += poissonShadow(pc.xy, vec2(-0.942, -0.399), r, ca, sa, d, ci);
  s += poissonShadow(pc.xy, vec2( 0.946, -0.769), r, ca, sa, d, ci);
  s += poissonShadow(pc.xy, vec2(-0.094, -0.929), r, ca, sa, d, ci);
  s += poissonShadow(pc.xy, vec2( 0.345,  0.294), r, ca, sa, d, ci);
  s += poissonShadow(pc.xy, vec2(-0.916,  0.458), r, ca, sa, d, ci);
  s += poissonShadow(pc.xy, vec2(-0.815, -0.879), r, ca, sa, d, ci);
  s += poissonShadow(pc.xy, vec2(-0.383,  0.277), r, ca, sa, d, ci);
  s += poissonShadow(pc.xy, vec2( 0.975,  0.756), r, ca, sa, d, ci);
  return s * 0.125;
}

// From the surface to the camera, or in ortho straight back to the plane the camera is in
vec3 toCamera() {
  vec3 away = u_eyePos - v_worldPos;
  return u_backward == vec3(0.0) ? away : max(dot(away, u_backward), 0.0001) * u_backward;
}

vec3 fogged(vec3 color) {
  if (u_fogFar <= 0.0) return color;
  float dist = length(toCamera());
  return mix(u_fogColor, color, clamp((u_fogFar - dist) / (u_fogFar - u_fogNear), 0.0, 1.0));
}

// The part of a light from l that the surface reflects to v (GGX, as glTF has it), where a white one
// facing the light gives back 1. f0 is what it reflects head-on, and a2 its roughness to the fourth
vec3 highlight(vec3 n, vec3 v, vec3 l, vec3 f0, float a2) {
  vec3 h = normalize(l + v);
  float nl = max(dot(n, l), 0.0), nv = max(dot(n, v), 0.0001), nh = max(dot(n, h), 0.0);
  float d = (nh * a2 - nh) * nh + 1.0;
  float seen = 0.5 / max(nl * sqrt(nv * nv * (1.0 - a2) + a2) + nv * sqrt(nl * nl * (1.0 - a2) + a2), 0.0001);
  float edge = min(dot(f0, vec3(16.5)), 1.0);
  vec3 f = f0 + (edge - f0) * pow(1.0 - max(dot(v, h), 0.0), 5.0);
  return f * (a2 / (d * d) * seen * nl);
}

uint readCells(int at) {
  return texelFetch(u_lightCells, ivec2(at % ${CELL_ROW}, at / ${CELL_ROW}), 0).r;
}

#ifdef LIGHT_SHADOWS
// How much of a light toward l and dist away reaches the pixel, by the tile its shadows are in
float lightShadow(int tile, vec3 normal, vec3 l, float dist) {
  vec4 place = u_tiles[tile];
  // Moved off the surface as far as is read around it, as in calcShadow, and a little to the light
  vec3 from = v_worldPos + (normal * (length(cross(normal, l)) * 2.2) + l * 0.5) * (place.w * dist);
  vec4 p = u_tileViews[tile] * vec4(from, 1.0);
  vec3 at = p.xyz / p.w * 0.5 + 0.5;
  const float pixel = 1.0 / ${TILES_SIZE}.0;
  vec2 uv = place.xy + clamp(at.xy * place.z, 1.5 * pixel, place.z - 1.5 * pixel);
  float seen = 0.0;
  for (int i = 0; i < 9; i++) {
    seen += textureLod(u_lightShadows, vec3(uv + vec2(i % 3 - 1, i / 3 - 1) * pixel, at.z), 0.0);
  }
  return seen / 9.0;
}
#endif

void main() {
  vec4 base = v_color;
  vec2 inView = (gl_FragCoord.xy - u_viewRect.xy) * u_viewRect.zw;
  if (v_useTexture > 0.5) {
    vec4 picture = texture2D(u_texture, v_uv);
    if (u_alphaCutoff == 0.0) picture.a = 1.0;
#ifdef HOLES
#ifdef SMOOTH_CUTS
    // The edge is a pixel wide, however large or small the picture is
    else if (u_alphaCutoff > 0.0) {
      picture.a = clamp((picture.a - u_alphaCutoff) / max(fwidth(picture.a), ${CUT_EDGE}) + 0.5, 0.0, 1.0);
      // One over 1 would make the edge hard again
      base.a = min(base.a, 1.0);
    }
#else
    else if (u_alphaCutoff > 0.0) picture.a = step(u_alphaCutoff, picture.a);
#endif
#endif
    base *= picture;
#ifdef HOLES
    // What is clear hides nothing behind it
    if (base.a < 0.01) discard;
#endif
  }
#ifdef HOLES
  // Gone a pixel at a time, spread evenly over each 4 by 4 of them, for what fades to be drawn along with the solids
  if (v_gone > 0.0) {
    ivec2 at = ivec2(gl_FragCoord.xy) & 3;
    const int order[16] = int[16](0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5);
    if ((float(order[at.y * 4 + at.x]) + 0.5) / 16.0 < v_gone) discard;
  }
#endif
  // Emissive: its color is what it shows, whatever the light
  if (v_emissive > 0.5) {
    gl_FragColor = vec4(toScreen(fogged(toLinear(base.rgb))), base.a);
    return;
  }
  // The back of a surface faces the other way than its front
  float side = v_front == 0.0 ? 1.0 : gl_FrontFacing ? v_front : -v_front;
  vec3 facing = normalize(v_normal) * side, n = facing;
  // Normal mapping: perturb n using screen-space tangent frame (dFdx/dFdy)
  if (u_normalMapEnabled > 0.5) {
    vec3 dp1 = dFdx(v_worldPos);
    vec3 dp2 = dFdy(v_worldPos);
    vec2 duv1 = dFdx(v_uv);
    vec2 duv2 = dFdy(v_uv);
    vec3 dp2perp = cross(dp2, n);
    vec3 dp1perp = cross(n, dp1);
    vec3 T = dp2perp * duv1.x + dp1perp * duv2.x;
    vec3 B = dp2perp * duv1.y + dp1perp * duv2.y;
    float most = max(dot(T, T), dot(B, B));
    // Where the picture isn't laid out there is no telling which way it goes
    if (most > 0.0) {
      // How far it points out follows from the other two, which are all that a compressed one has
      vec3 mapN = vec3(texture2D(u_normalMap, v_uv).xy * 2.0 - 1.0, 0.0);
      mapN.z = sqrt(max(1.0 - dot(mapN.xy, mapN.xy), 0.0));
      // Its green points up the picture, and v goes down it. A bump is a dent from behind
      mapN.xy *= vec2(u_normalScale, -u_normalScale) * side;
      n = normalize(mat3(T * inversesqrt(most), B * inversesqrt(most), n) * mapN);
    }
  }
  vec3 color = toLinear(base.rgb);
  vec2 surface = u_surface.xy;
  if (u_surfaceMapEnabled > 0.5) surface *= texture2D(u_surfaceMap, v_uv).gb;
  // The highlight of a perfect mirror is too small to see
  float a2 = pow(clamp(surface.x, 0.045, 1.0), 4.0);
  // Bumps too small for a pixel make it look rougher, where they would sparkle as they move
  vec3 bumpX = dFdx(n), bumpY = dFdy(n);
  a2 = min(a2 + min(0.5 * (dot(bumpX, bumpX) + dot(bumpY, bumpY)), 0.18), 1.0);
  float metal = clamp(surface.y, 0.0, 1.0);
  vec3 f0 = mix(vec3(u_surface.z), color, metal);
  vec3 viewDir = normalize(toCamera());
  // SSAO: attenuate ambient occlusion from screen-space texture
  float ao = 1.0;
  if (u_ssaoEnabled > 0.5) {
    ao = texture2D(u_ssaoMap, inView).r;
  }
  vec3 lit = vec3(0.0), shine = vec3(0.0);
  for (int i = 0; i < u_suns; i++) {
    vec3 ld = -u_sunDirs[i];
    if (dot(n, ld) <= 0.0) continue;
    vec3 sun = u_sunColors[i];
    if (i == 0 && u_shadowEnabled > 0.5) sun *= calcShadow(v_worldPos, facing, ld, v_viewZ);
    lit += sun * dot(n, ld);
    shine += sun * highlight(n, viewDir, ld, f0, a2);
  }
  // Point and spot lights: those listed for the cell of the view the pixel is in
  float slice = (u_cellSlices.z > 0.5 ? v_viewZ : log(v_viewZ)) * u_cellSlices.x + u_cellSlices.y;
  uint cell = 0u;
  if (slice >= 0.0 && slice < ${CELLS_ALONG}.0) {
    ivec2 at = clamp(ivec2(inView * vec2(${CELLS_ACROSS}, ${CELLS_UP})), ivec2(0), ivec2(${CELLS_ACROSS - 1}, ${CELLS_UP - 1}));
    cell = readCells((int(slice) * ${CELLS_UP} + at.y) * ${CELLS_ACROSS} + at.x);
  }
  int first = int(cell >> 9), last = first + int(cell & 511u);
  for (int i = first; i < last; i++) {
    int light = int((readCells(${CELL_COUNT} + i / 4) >> uint(i % 4 * 8)) & 255u);
    vec4 place = texelFetch(u_lights, ivec2(0, light), 0);
    vec3 toLight = place.xyz - v_worldPos;
    float dist = length(toLight);
    if (dist > place.w) continue;
    vec3 plD = toLight / dist;
    if (dot(n, plD) <= 0.0) continue;
    float atten = 1.0 - dist / place.w;
    atten = atten * atten;
    vec4 plColor = texelFetch(u_lights, ivec2(1, light), 0);
    float cosC = plColor.w;
    if (cosC >= -1.0) {
      vec4 aim = texelFetch(u_lights, ivec2(2, light), 0);
      float cosA = dot(-plD, aim.xyz);
      if (cosA < cosC) continue;
      // The soft rim takes up at most half of a narrow cone, so its middle is fully lit
      atten *= smoothstep(cosC, min(cosC + 0.15, (cosC + 1.0) * 0.5), cosA);
#ifdef LIGHT_SHADOWS
      if (aim.w > 0.0) atten *= lightShadow(int(aim.w) - 1, facing, plD, dist);
#endif
    }
    lit += plColor.rgb * dot(n, plD) * atten;
    shine += plColor.rgb * highlight(n, viewDir, plD, f0, a2) * atten;
  }
  vec3 glow = u_glow;
  if (u_glowMapEnabled > 0.5) glow *= toLinear(texture2D(u_glowMap, v_uv).rgb);
  // Ambient light comes from all around, so metal reflects it in its own color where the rest scatters it
  vec3 scattered = u_ambientColor * ao + lit * (1.0 - metal);
  gl_FragColor = vec4(toScreen(fogged(color * scattered + shine + glow)), base.a);
}`;

// ─── Shadow depth pass shaders ───────────────────────────────────────────────

/** Have the shaders of a depth pass leave out what isn't there of an entity's picture, see `alphaCutoff`. */
export function cutOut(vert: string, frag: string): { vert: string; frag: string } {
  return {
    vert: "attribute vec2 a_uv;\nvarying vec2 v_uv;\n" + vert.replace("void main() {", "void main() {\n  v_uv = copy_uv(a_uv);"),
    frag: "precision highp float;\nuniform sampler2D u_texture;\nuniform float u_alphaCutoff;\nvarying vec2 v_uv;\n"
      + frag.replace("void main() {", "void main() {\n  if (texture2D(u_texture, v_uv).a < u_alphaCutoff) discard;\n"),
  };
}

/** Draw nothing but depth, as a light sees it. */
export const DEPTH_VERT_SRC = `
${READ_COPY}
attribute vec3 a_position;
uniform mat4 u_viewProjection;
void main() {
  gl_Position = u_viewProjection * copy_model() * vec4(a_position, 1.0);
}`;
export const DEPTH_FRAG_SRC = `
void main() {}`;

/** Mark every pixel that is drawn, in the channels the color mask lets through. */
export const MARK_FRAG_SRC = `
void main() {
  gl_FragColor = vec4(1.0);
}`;

/**
 * For each pixel, the nearest one of its row that outlined entities cover: how far it is, how much of it they
 * cover, and how much of that is seen. The mask has what they cover in red and what of it is seen in green.
 */
export const OUTLINE_ROWS_FRAG_SRC = `
precision highp float;
uniform sampler2D u_texture;
uniform int u_reach;
void main() {
  ivec2 at = ivec2(gl_FragCoord.xy);
  float least = 1e6, covered = 0.0, seen = 0.0;
  int nearest = 0;
  for (int x = -u_reach; x <= u_reach; x++) {
    float mask = texelFetch(u_texture, at + ivec2(x, 0), 0).r, away = abs(float(x)) - mask;
    if (mask > 0.0 && away < least) {
      least = away;
      covered = mask;
      nearest = x;
    }
  }
  // By whether half of what is right around it is seen: along the ground a thing stands on, its last row is as near as the ground
  if (covered > 0.0) {
    vec2 around = vec2(0.0);
    for (int i = 0; i < 9; i++) around += texelFetch(u_texture, at + ivec2(nearest + i % 3 - 1, i / 3 - 1), 0).rg;
    seen = min(1.0, 2.0 * around.g / around.r);
  }
  gl_FragColor = vec4(abs(float(nearest)) / 255.0, covered, seen, 1.0);
}`;

/** Draw the line, from the nearest that each row of a column has. It is seen where what it goes around is. */
export const OUTLINE_FRAG_SRC = `
precision highp float;
uniform sampler2D u_texture;
uniform int u_reach;
uniform float u_width;
uniform vec4 u_color;
void main() {
  ivec2 at = ivec2(gl_FragCoord.xy);
  float least = 1e6, seen = 0.0;
  for (int y = -u_reach; y <= u_reach; y++) {
    vec3 found = texelFetch(u_texture, at + ivec2(0, y), 0).rgb;
    float away = length(vec2(found.r * 255.0, y)) - found.g;
    if (found.g > 0.0 && away < least) {
      least = away;
      seen = found.b;
    }
  }
  vec3 here = texelFetch(u_texture, at, 0).rgb;
  float inside = here.r == 0.0 ? here.g : 0.0;
  gl_FragColor = vec4(u_color.rgb, u_color.a * seen * clamp(u_width - least, 0.0, 1.0) * (1.0 - inside));
}`;

/**
 * The same with nothing cut off for being too near or too far, for a card that can't see to that
 * itself. It is all drawn flat and each pixel writes its own depth, which is slower.
 */
export const CLAMPED_DEPTH_VERT_SRC = `
${READ_COPY}
attribute vec3 a_position;
uniform mat4 u_viewProjection;
varying float v_depth;
void main() {
  gl_Position = u_viewProjection * copy_model() * vec4(a_position, 1.0);
  v_depth = gl_Position.z * 0.5 + 0.5;
  gl_Position.z = 0.0;
}`;
export const CLAMPED_DEPTH_FRAG_SRC = `
precision highp float;
varying float v_depth;
void main() {
  gl_FragDepth = clamp(v_depth, 0.0, 1.0);
}`;

// ─── GPU Particle shaders (stateless: position computed from initial conditions + time) ──

/** Per-instance data: 16 floats
 *  a_posLife:    (x, y, z, spawnTime)
 *  a_velSize:    (vx, vy, vz, sizeStart)
 *  a_colorStart: (r, g, b, a)
 *  a_colorEnd:   (r, g, b, sizeEnd)  — sizeEnd packed in .w
 */
export const GPU_PARTICLE_VERT_SRC = `
attribute vec2 a_corner;
attribute vec4 a_posLife;
attribute vec4 a_velSize;
attribute vec4 a_colorStart;
attribute vec4 a_colorEnd;
uniform mat4 u_projection;
uniform mat4 u_view;
uniform vec3 u_eyePos;
uniform float u_time;
uniform vec3 u_gravity;
uniform float u_lifetime;
varying vec4 v_color;
varying vec2 v_uv;
void main() {
  float spawnTime = a_posLife.w;
  float t = u_time - spawnTime;
  float lifeT = t / u_lifetime;
  if (lifeT > 1.0 || lifeT < 0.0) {
    gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
    return;
  }
  vec3 pos = a_posLife.xyz + a_velSize.xyz * t + 0.5 * u_gravity * t * t;
  float sizeEnd = a_colorEnd.w;
  float sz = mix(a_velSize.w, sizeEnd, lifeT);
  // Billboard facing camera, which in ortho is the same way from everything
  vec3 toCamera = u_projection[3][3] == 1.0 ? vec3(u_view[0][2], u_view[1][2], u_view[2][2]) : normalize(u_eyePos - pos);
  vec3 right = normalize(cross(vec3(u_view[0][1], u_view[1][1], u_view[2][1]), toCamera));
  vec3 up = cross(toCamera, right);
  vec3 worldPos = pos + (right * a_corner.x + up * a_corner.y) * sz;
  gl_Position = u_projection * u_view * vec4(worldPos, 1.0);
  v_color = vec4(mix(a_colorStart.rgb, a_colorEnd.rgb, lifeT),
                 mix(a_colorStart.a, 0.0, lifeT));
  v_uv = vec2(a_corner.x + 0.5, 0.5 - a_corner.y);
}`;

export const GPU_PARTICLE_FRAG_SRC = `
precision mediump float;
uniform sampler2D u_texture;
uniform float u_useTexture;
varying vec4 v_color;
varying vec2 v_uv;
void main() {
  if (v_color.a <= 0.0) discard;
  vec4 c = v_color;
  if (u_useTexture > 0.5) {
    c *= texture2D(u_texture, v_uv);
  }
  gl_FragColor = c;
}`;

export const GPU_PARTICLE_INST_STRIDE = 16; // floats per instance
export const GPU_PARTICLE_INST_BYTES = GPU_PARTICLE_INST_STRIDE * 4;

/** Works out where things are just as the 3D programs do, for their depth to be the same. */
export const SAME_DEPTH_VERT_SRC = `
${READ_COPY}
attribute vec3 a_position;
uniform mat4 u_projection;
uniform mat4 u_view;
void main() {
  vec4 worldPos = copy_model() * vec4(a_position, 1.0);
  gl_Position = u_projection * u_view * worldPos;
}`;

// ─── Occlusion ──────────────────────────────────────────────────────────────

/**
 * How much of the light around each pixel gets to it, in red, from the depth of the view: 16 points around where it
 * is, on the side its surface faces, are each behind what is seen there or not. Its distance is beside it, in green
 * and blue, for the blur to go by.
 */
export const SSAO_FRAG_SRC = `
precision highp float;
uniform highp sampler2D u_depth;
uniform vec2 u_texelSize;
uniform float u_radius;
uniform float u_bias;
uniform float u_intensity;
uniform mat4 u_projection;
uniform float u_far;
uniform float u_reach; // from how far away on there is none
varying vec2 v_uv;

// Where what is seen at a place of the view is, from the camera. In perspective w is -z, and in ortho 1
vec3 readPlace(vec2 uv) {
  float depth = texture2D(u_depth, uv).r * 2.0 - 1.0;
  float z = (u_projection[3][2] - depth * u_projection[3][3]) / (depth * u_projection[2][3] - u_projection[2][2]);
  float w = u_projection[2][3] * z + u_projection[3][3];
  return vec3((uv * 2.0 - 1.0) / vec2(u_projection[0][0], u_projection[1][1]) * w, z);
}

void main() {
  vec3 place = readPlace(v_uv);
  float away = clamp(-place.z / u_far, 0.0, 1.0) * 255.0;
  vec2 kept = vec2(floor(away) / 255.0, fract(away));
  if (away >= 254.7 || -place.z >= u_reach) { gl_FragColor = vec4(1.0, kept, 1.0); return; }
  vec3 normal = normalize(cross(readPlace(v_uv + vec2(u_texelSize.x, 0.0)) - place, readPlace(v_uv + vec2(0.0, u_texelSize.y)) - place));

  // Turned by another angle at each pixel
  float angle = fract(sin(dot(gl_FragCoord.xy, vec2(12.9898, 78.233))) * 43758.5453) * 6.2831853;
  vec3 aside = vec3(cos(angle), sin(angle), 0.0);
  vec3 tangent = normalize(aside - normal * dot(aside, normal));
  mat3 turn = mat3(tangent, cross(normal, tangent), normal);

  float occlusion = 0.0;
  for (int i = 0; i < 16; i++) {
    float n = float(i);
    vec3 to = normalize(vec3(fract(n * 0.5 + 0.5) * 2.0 - 1.0, fract(n * 0.333333 + 0.333333) * 2.0 - 1.0, fract(n * 0.2 + 0.1)));
    // More of them are close to it
    vec3 at = place + turn * to * mix(0.1, 1.0, (n / 16.0) * (n / 16.0)) * u_radius;
    vec4 shown = u_projection * vec4(at, 1.0);
    float seen = readPlace(shown.xy / shown.w * 0.5 + 0.5).z;
    // What is much nearer or farther than the surface doesn't stand around it
    float around = smoothstep(0.0, 1.0, u_radius / abs(place.z - seen));
    if (seen >= at.z + u_bias) occlusion += around;
  }
  // It fades out over the last quarter of the way there
  float shown = min((1.0 + place.z / u_reach) * 4.0, 1.0);
  gl_FragColor = vec4(1.0 - occlusion / 16.0 * u_intensity * shown, kept, 1.0);
}`;

/** Blur that along rows or columns, with what is about as far as the pixel. */
export const SSAO_BLUR_FRAG_SRC = `
precision highp float;
uniform sampler2D u_texture;
uniform ivec2 u_step;

float readDistance(vec4 found) {
  return found.g + found.b / 255.0;
}

void main() {
  ivec2 at = ivec2(gl_FragCoord.xy), last = textureSize(u_texture, 0) - 1;
  vec4 here = texelFetch(u_texture, at, 0);
  float sum = here.r, weights = 1.0;
  for (int i = -2; i <= 2; i++) {
    if (i == 0) continue;
    vec4 found = texelFetch(u_texture, clamp(at + u_step * i, ivec2(0), last), 0);
    float weight = 1.0 - smoothstep(0.0, 0.02, abs(readDistance(found) - readDistance(here)));
    sum += found.r * weight;
    weights += weight;
  }
  gl_FragColor = vec4(sum / weights, here.gba);
}`;
