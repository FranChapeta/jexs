/** What the 3D programs are told of a scene: the view, its lights, shadows and fog. */

import type { GlInstance } from "./types.js";
import { _projM, _viewM, toLinear } from "./math.js";
import { SCENE_FIELDS, type SceneField } from "./shaders.js";

/** The texture unit each picture is read from. Two kinds of picture can't be read from one, or nothing is drawn. */
export const PICTURE_UNITS = {
  u_texture: 0, u_shadowMap: 1, u_normalMap: 2, u_ssaoMap: 3, u_glowMap: 4, u_surfaceMap: 5, u_lightShadows: 6, u_lights: 8, u_lightCells: 9, u_bones: 10,
  // Past those that `FlatBatch` has its pictures in
  copy_rows: 16, u_letters: 17, copy_list: 18, copy_materials: 19,
};

/** Those that every shader that places entities may read. */
const { copy_rows, u_bones, copy_list } = PICTURE_UNITS;

/** Where each field of the block starts and how long the block is, in numbers, as std140 has it: a vector of three, a matrix and each of a list take up whole fours. */
function layOut(): { starts: Record<string, number>; size: number } {
  const starts: Record<string, number> = {};
  let size = 0;
  for (const [name, type] of Object.entries(SCENE_FIELDS)) {
    const [, kind, count] = /^(\w+)(?:\[(\d+)\])?$/.exec(type) ?? [], one = { mat4: 16, vec4: 4, vec3: 3 }[kind] ?? 1;
    if (one > 1 || count) size = Math.ceil(size / 4) * 4;
    starts[name] = size;
    size += count ? Math.ceil(one / 4) * 4 * Number(count) : one;
  }
  return { starts, size: Math.ceil(size / 4) * 4 };
}

export const SCENE_LAYOUT = layOut();

/** How much of the light that meets it head-on a surface that isn't metal reflects, whatever it is made of. */
const REFLECTANCE = 0.04;

/** `u_surface` for what a mesh's material says of its surface, and for the scene's `shininess` where it says nothing. */
export function surfaceUniform({ shininess }: GlInstance, roughness?: number, metalness = 0): [number, number, number] {
  return roughness !== undefined
    ? [roughness, metalness, REFLECTANCE]
    : [(2 / (shininess + 2)) ** 0.25, metalness, shininess > 0 ? REFLECTANCE : 0];
}

/** Where the blocks that programs share are bound. */
export const BLOCK_POINTS = { Scene: 0, Copies: 1 };

/** Have a program read the blocks it has, and these of its pictures, from where they are bound. It is in use after that. */
export function bindShared(
  gl: WebGL2RenderingContext, program: WebGLProgram, pictures: Record<string, number> = { copy_rows, u_bones, copy_list },
): void {
  gl.useProgram(program);
  for (const [name, point] of Object.entries(BLOCK_POINTS)) {
    const block = gl.getUniformBlockIndex(program, name);
    if (block !== gl.INVALID_INDEX) gl.uniformBlockBinding(program, block, point);
  }
  for (const [name, unit] of Object.entries(pictures)) gl.uniform1i(gl.getUniformLocation(program, name), unit);
}

/** The buffer of what the 3D programs read alike, uploaded once for them all. What differs between entities isn't in it: `ScenePass` sets that. */
export class SceneBlock {
  private readonly data = new Float32Array(SCENE_LAYOUT.size);
  private readonly ints = new Int32Array(this.data.buffer);
  private readonly buffer: WebGLBuffer | null;

  constructor(private readonly gl: WebGL2RenderingContext) {
    this.buffer = gl.createBuffer();
  }

  delete(): void {
    this.gl.deleteBuffer(this.buffer);
  }

  private write(name: SceneField, ...values: number[]): void {
    this.data.set(values, SCENE_LAYOUT.starts[name]);
  }

  /** Write a list of matrices or of vectors, `each` numbers long. */
  private writeList(name: SceneField, values: Float32Array, each: 3 | 4 | 16, count: number): void {
    const start = SCENE_LAYOUT.starts[name], step = Math.max(each, 4);
    for (let i = 0; i < count; i++) for (let k = 0; k < each; k++) this.data[start + i * step + k] = values[i * each + k];
  }

  /** Upload how the scene is seen and lit through `inst.camera`, whose matrices are set, and bind its pictures. Those of the lights are bound already. */
  upload(inst: GlInstance): void {
    const { gl } = this, { camera: cam, lights, shadow, target } = inst, { used, across, views, tiles } = lights.shadows;
    this.writeList("u_projection", _projM, 16, 1);
    this.writeList("u_view", _viewM, 16, 1);
    this.write("u_eyePos", cam.x + cam.shakeX, cam.y + cam.shakeY, cam.z);
    this.write("u_backward", ...cam.ortho ? [_viewM[2], _viewM[6], _viewM[10]] : [0, 0, 0]);
    this.write("u_viewRect", inst.vpOffsetX, target.height - inst.vpOffsetY - inst.vpHeight, 1 / inst.vpWidth, 1 / inst.vpHeight);

    this.ints[SCENE_LAYOUT.starts.u_suns] = lights.suns;
    this.writeList("u_sunDirs", lights.sunDirs, 3, lights.suns);
    this.writeList("u_sunColors", lights.sunColors, 3, lights.suns);
    this.write("u_ambientColor", ...inst.ambientColor.map(v => toLinear(v * inst.ambient)));
    this.write("u_fogColor", ...inst.fogColor.map(v => toLinear(v)));
    this.write("u_fogNear", inst.fogNear);
    this.write("u_fogFar", inst.fogFar);

    const sunShadow = shadow && inst.shadowTex;
    this.write("u_shadowEnabled", sunShadow ? 1 : 0);
    if (shadow) {
      this.writeList("u_lightViewProj", inst.shadowLightVP, 16, 3);
      this.write("u_cascadeSplits", ...inst.shadowCascadeSplits);
      this.write("u_shadowBias", shadow.bias);
      this.write("u_shadowTexelSize", 1 / shadow.resolution);
      this.write("u_shadowSoftness", shadow.softness);
    }
    // Which point and spot lights reach a pixel, and their shadows
    this.write("u_cellSlices", ...lights.slices);
    if (used.length > 0) {
      this.writeList("u_tileViews", views, 16, across * across);
      this.writeList("u_tiles", tiles, 4, across * across);
    }
    const occlusion = inst.ssao && target.effects ? inst.ssaoPass?.tex : null;
    this.write("u_ssaoEnabled", occlusion ? 1 : 0);

    gl.bindBufferBase(gl.UNIFORM_BUFFER, BLOCK_POINTS.Scene, this.buffer);
    gl.bufferData(gl.UNIFORM_BUFFER, this.data, gl.DYNAMIC_DRAW);
    // A program only draws with a picture of depth there: without shadows, that of the other lights
    gl.activeTexture(gl.TEXTURE0 + PICTURE_UNITS.u_shadowMap);
    gl.bindTexture(gl.TEXTURE_2D, sunShadow || lights.shadows.tex);
    if (occlusion) {
      gl.activeTexture(gl.TEXTURE0 + PICTURE_UNITS.u_ssaoMap);
      gl.bindTexture(gl.TEXTURE_2D, occlusion);
    }
    gl.activeTexture(gl.TEXTURE0);
  }

  /** Have what follows in the frame drawn without occlusion. */
  clearOcclusion(): void {
    const { gl, data } = this, at = SCENE_LAYOUT.starts.u_ssaoEnabled;
    if (data[at] === 0) return;
    data[at] = 0;
    gl.bufferSubData(gl.UNIFORM_BUFFER, at * 4, data, at, 1);
  }
}
