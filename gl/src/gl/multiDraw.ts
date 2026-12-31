/** Draws copies of many different shapes of one layout with one call, where the browser can. */

import type { GlInstance, GpuShape } from "./types.js";
import { bindLayout } from "./entity3d.js";
import { PICTURE_UNITS, surfaceUniform } from "./lighting.js";
import type { Look } from "./looks.js";
import { LIST_ACROSS, MATERIALS_ACROSS, MATERIAL_TEXELS } from "./shaders.js";

/** Copies of one shape, from the `first` of those that are uploaded on. */
export interface ShapeCopies {
  shape: GpuShape;
  first: number;
  count: number;
  /** The id of the look they have, for a pass that draws more than depth. */
  look: number;
}

/** What one call draws: which of the draws, and from where to where in the list the shaders find what they need to know of them. */
export interface ManyDraws {
  from: number;
  count: number;
  at: number;
  end: number;
}

/** How many numbers of the list each draw takes: where its copies start, and the look they have. */
const WORDS = 2;

const WHITE = [1, 1, 1, 1], NO_GLOW = [0, 0, 0];

export class MultiDraw {
  private counts = new Int32Array(64);
  private offsets = new Int32Array(64);
  private copies = new Int32Array(64);
  private used = 0;
  private readonly list: WebGLTexture | null;
  private rows = 0;
  private readonly materials: WebGLTexture | null;
  /** What the materials on the card were written by. */
  private written = "";
  /** The materials as they are on the card, which has room for `room` of them. */
  private table = new Float32Array(0);
  private room = 0;

  private constructor(private readonly gl: WebGL2RenderingContext, private readonly multi: WEBGL_multi_draw) {
    this.list = gl.createTexture();
    this.materials = gl.createTexture();
  }

  /** Null where the browser can't, or doesn't tell when the programs for it are made. */
  static create(gl: WebGL2RenderingContext): MultiDraw | null {
    const multi = gl.getExtension("WEBGL_multi_draw");
    return multi && gl.getExtension("KHR_parallel_shader_compile") && new MultiDraw(gl, multi);
  }

  delete(): void {
    this.gl.deleteTexture(this.list);
    this.gl.deleteTexture(this.materials);
  }

  /** Whether copies of two shapes can be drawn with one call, when all else they are drawn with is the same. */
  static canJoin(a: GpuShape, b: GpuShape): boolean {
    return a.layout === b.layout && a.layout.ibo !== null && a.indexType === b.indexType;
  }

  /** Forget the draws of the last pass. */
  start(): void {
    this.used = 0;
  }

  /** Take in what one call is to draw, and write what the shaders need to know of it into the list of copies, from `at` on. */
  take(parts: ShapeCopies[], list: Uint32Array, at: number): ManyDraws {
    const from = this.used, count = parts.length;
    this.used += count;
    if (this.used > this.counts.length) {
      [this.counts, this.offsets, this.copies] = [this.counts, this.offsets, this.copies].map(old => {
        const wide = new Int32Array(this.used * 2);
        wide.set(old);
        return wide;
      });
    }
    const size = parts[0].shape.indexType === this.gl.UNSIGNED_INT ? 4 : 2;
    parts.forEach(({ shape, first, count, look }, i) => {
      this.counts[from + i] = shape.indexCount;
      this.offsets[from + i] = shape.firstIndex * size;
      this.copies[from + i] = count;
      list[at + i * WORDS] = first;
      list[at + i * WORDS + 1] = look;
    });
    return { from, count, at, end: at + count * WORDS };
  }

  /** How many numbers a list has room for that may have `copies` copies and as many draws. */
  static roomFor(copies: number): number {
    return Math.ceil(copies * (1 + WORDS) / LIST_ACROSS) * LIST_ACROSS;
  }

  /** Upload the first `count` numbers of a list, which has room for whole rows. The texture stays bound to its unit. */
  upload(list: Uint32Array, count: number): void {
    const { gl } = this, rows = Math.ceil(count / LIST_ACROSS);
    gl.activeTexture(gl.TEXTURE0 + PICTURE_UNITS.copy_list);
    gl.bindTexture(gl.TEXTURE_2D, this.list);
    if (rows > this.rows) {
      this.rows = rows * 2;
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.R32UI, LIST_ACROSS, this.rows, 0, gl.RED_INTEGER, gl.UNSIGNED_INT, null);
      this.readWhole();
    }
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, LIST_ACROSS, rows, gl.RED_INTEGER, gl.UNSIGNED_INT, list, 0);
    gl.activeTexture(gl.TEXTURE0);
  }

  private readWhole(): void {
    const { gl } = this;
    for (const filter of [gl.TEXTURE_MIN_FILTER, gl.TEXTURE_MAG_FILTER]) gl.texParameteri(gl.TEXTURE_2D, filter, gl.NEAREST);
  }

  /** Have the materials on the card be those that looks have. */
  uploadMaterials(inst: GlInstance): void {
    const { gl } = this, { looks: { looks: { list }, version, made }, shininess } = inst, by = `${version} ${shininess}`;
    const isWhole = by !== this.written || list.length > this.room;
    if (!isWhole && made.length === 0) return;
    this.written = by;
    if (list.length > this.room) {
      this.room = Math.ceil(list.length * 2 / MATERIALS_ACROSS) * MATERIALS_ACROSS;
      this.table = new Float32Array(this.room * MATERIAL_TEXELS * 4);
    }
    const { table } = this;
    const write = (id: number): boolean => {
      const look = list[id];
      if (!look) return false;
      const { tint, surface, glow } = findMaterial(inst, look), at = id * MATERIAL_TEXELS * 4;
      table.set(tint, at);
      table.set(surface, at + 4);
      table.set(glow, at + 8);
      return true;
    };
    gl.activeTexture(gl.TEXTURE0 + PICTURE_UNITS.copy_materials);
    gl.bindTexture(gl.TEXTURE_2D, this.materials);
    if (isWhole) {
      for (let id = 0; id < list.length; id++) write(id);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32F, MATERIALS_ACROSS * MATERIAL_TEXELS, this.room / MATERIALS_ACROSS, 0, gl.RGBA, gl.FLOAT, table);
      this.readWhole();
    } else for (const id of made) {
      if (!write(id)) continue;
      gl.texSubImage2D(gl.TEXTURE_2D, 0, id % MATERIALS_ACROSS * MATERIAL_TEXELS, Math.floor(id / MATERIALS_ACROSS), MATERIAL_TEXELS, 1, gl.RGBA, gl.FLOAT, table, id * MATERIAL_TEXELS * 4);
    }
    made.length = 0;
    gl.activeTexture(gl.TEXTURE0);
  }

  /** Draw what was taken in, with the program in use, whose `copy_draws` is `where`. */
  draw(inst: GlInstance, { layout, indexType }: GpuShape, mode: number, { from, count, at }: ManyDraws, where: WebGLUniformLocation | null): void {
    bindLayout(inst, layout);
    this.gl.uniform1i(where, at);
    this.multi.multiDrawElementsInstancedWEBGL(mode, this.counts, from, indexType, this.offsets, from, this.copies, from, count);
  }
}

/** What a mesh's material has as numbers, as the shaders are told it. */
export function findMaterial(inst: GlInstance, { mesh }: Look): { tint: number[]; surface: [number, number, number]; glow: number[]; glowTex?: WebGLTexture; surfaceTex?: WebGLTexture } {
  const glowTex = mesh?.glowMap ? inst.textures.get(mesh.glowMap)?.tex : undefined, surfaceTex = mesh?.surfaceMap ? inst.textures.get(mesh.surfaceMap)?.tex : undefined;
  return {
    tint: mesh?.color ?? WHITE,
    // Nor is one metal until the picture of where is loaded
    surface: surfaceUniform(inst, mesh?.roughness, mesh?.surfaceMap && !surfaceTex ? 0 : mesh?.metalness),
    // A mesh with a picture of its glow has none until that is loaded, or it would light up all over
    glow: mesh?.glow && (glowTex || !mesh.glowMap) ? mesh.glow : NO_GLOW,
    glowTex, surfaceTex,
  };
}
