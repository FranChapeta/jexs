/** Where the vertices of meshes that bend go: a matrix for each bone of each entity, in one texture the vertex shaders read. */

import { bendMatrices, findPose, findPosedBounds, type Bounds, type EntityStore, type EntrySkin } from "@jexs/physics";
import type { GpuMesh } from "./types.js";
import { PICTURE_UNITS } from "./lighting.js";
import { BONE_ATTRIBS, BONES_ACROSS } from "./shaders.js";

/** How many numbers a row of the texture holds, and how many a bone has. */
const ROW = BONES_ACROSS * 12, BONE = 12;

/** The bones of an entity in the table, and the pose they are in. */
interface Block {
  skin: EntrySkin;
  version: number;
  start: number;
}

export class BoneTable {
  /** Where the bones of each slot's entity start, counted in bones. */
  readonly starts: number[] = [];
  /** The pose each slot's entity is drawn in, a number that no other has. */
  readonly versions: number[] = [];
  private data = new Float32Array(0);
  /** What is in the table, one after the other. */
  private blocks: Block[] = [];
  private tex: WebGLTexture | null = null;
  /** How many rows it has. */
  private rows = 0;
  /** The box each slot's mesh was last found to be in, and for which pose of which skeleton. */
  private readonly boxes: ({ skin: EntrySkin; version: number; bounds: Bounds } | undefined)[] = [];

  constructor(private readonly gl: WebGL2RenderingContext) {}

  /** The box around a slot's mesh as it is bent. It is the same object for as long as that doesn't change. */
  findBounds(store: EntityStore, slot: number, skin: EntrySkin): Bounds | undefined {
    const pose = findPose(store, slot, skin.bones, true), known = this.boxes[slot];
    if (!pose) return undefined;
    if (known?.skin === skin && known.version === pose.version) return known.bounds;
    const bounds = findPosedBounds(pose, skin);
    this.boxes[slot] = { skin, version: pose.version, bounds };
    return bounds;
  }

  /** Have the bones of these slots in the table, as they are drawn in this frame. It is left bound to its unit. */
  fill(store: EntityStore, slots: [slot: number, skin: EntrySkin | undefined][]): void {
    const { gl, starts, versions, blocks } = this;
    let count = 0, bones = 0, low = Infinity, high = -1;
    const needed = slots.reduce((sum, [, skin]) => sum + (skin?.bones.length ?? 0), 0);
    if (needed === 0) return;
    if (needed * BONE > this.data.length) {
      const old = this.data;
      this.data = new Float32Array(Math.ceil(needed * 1.5 / BONES_ACROSS) * ROW);
      this.data.set(old);
    }
    for (const [slot, skin] of slots) {
      const pose = skin && findPose(store, slot, skin.bones, true);
      versions[slot] = pose?.version ?? 0;
      if (!skin || !pose) continue;
      const was = blocks[count];
      if (was?.skin !== skin || was.version !== pose.version || was.start !== bones) {
        bendMatrices(pose, skin, this.data, bones * BONE);
        blocks[count] = { skin, version: pose.version, start: bones };
        low = Math.min(low, bones);
        high = bones + skin.bones.length - 1;
      }
      starts[slot] = bones;
      bones += skin.bones.length;
      count++;
    }
    blocks.length = count;

    gl.activeTexture(gl.TEXTURE0 + PICTURE_UNITS.u_bones);
    const rows = this.data.length / ROW;
    if (this.rows === rows) gl.bindTexture(gl.TEXTURE_2D, this.tex);
    else {
      gl.deleteTexture(this.tex);
      this.tex = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, this.tex);
      gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA32F, BONES_ACROSS * 3, rows);
      for (const filter of [gl.TEXTURE_MIN_FILTER, gl.TEXTURE_MAG_FILTER]) gl.texParameteri(gl.TEXTURE_2D, filter, gl.NEAREST);
      this.rows = rows;
      low = 0;
      high = bones - 1;
    }
    if (high >= 0) {
      const first = Math.floor(low / BONES_ACROSS), last = Math.floor(high / BONES_ACROSS) + 1;
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, first, BONES_ACROSS * 3, last - first, gl.RGBA, gl.FLOAT, this.data, first * ROW);
    }
    gl.activeTexture(gl.TEXTURE0);
  }

  delete(): void {
    this.gl.deleteTexture(this.tex);
  }
}

/** What `follows` of a mesh holds: the bones of each vertex, and then how much it follows each. */
export function packFollows({ indices, weights }: NonNullable<EntrySkin["follows"]>): Uint16Array {
  const out = new Uint16Array(indices.length * 2);
  for (let i = 0; i < indices.length; i += 4) {
    out.set(indices.subarray(i, i + 4), i * 2);
    // What rounding leaves goes to the one it follows the most, as less or more than all would move the vertex
    let most = 0, left = 65535;
    for (let k = 0; k < 4; k++) {
      if (weights[i + k] > weights[i + most]) most = k;
      left -= out[i * 2 + 4 + k] = Math.round(weights[i + k] * 65535);
    }
    out[i * 2 + 4 + most] += left;
  }
  return out;
}

/** The same the other way. */
export function unpackFollows(packed: Uint16Array): NonNullable<EntrySkin["follows"]> {
  const indices = new Uint16Array(packed.length / 2), weights = new Float32Array(packed.length / 2);
  for (let i = 0; i < indices.length; i++) {
    const at = (i >> 2) * 8 + i % 4;
    indices[i] = packed[at];
    weights[i] = packed[at + 4] / 65535;
  }
  return { indices, weights };
}

/** Have the layout that is bound read what a mesh that bends has besides. Where the bones of each copy start is up to the caller. */
export function bindFollows(gl: WebGL2RenderingContext, { follows }: GpuMesh): void {
  if (!follows) return;
  const { a_bones, a_weights, a_firstBone } = BONE_ATTRIBS;
  gl.bindBuffer(gl.ARRAY_BUFFER, follows);
  gl.vertexAttribIPointer(a_bones, 4, gl.UNSIGNED_SHORT, 16, 0);
  gl.vertexAttribPointer(a_weights, 4, gl.UNSIGNED_SHORT, true, 16, 8);
  for (const at of [a_bones, a_weights, a_firstBone]) gl.enableVertexAttribArray(at);
  gl.vertexAttribDivisor(a_firstBone, 1);
}
