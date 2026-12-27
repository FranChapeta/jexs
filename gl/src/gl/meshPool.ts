/** Buffers that many small meshes share, for different ones to be drawn with one call, see `MultiDraw`. */

import type { GpuShape, Layout } from "./types.js";

/** How many vertices a page has at the most: 65535 as an index has a meaning of its own. */
const PAGE = 65535;

/** A mesh of more vertices than this is worth buffers and a call of its own. */
const MOST = 4096;

/** How many bytes a buffer starts with. */
const START = 65536;

/** Which parts of a buffer are taken. */
class Room {
  /** Those that aren't, in order and none next to another. */
  private readonly free: { from: number; size: number }[];

  constructor(private readonly size: number) {
    this.free = [{ from: 0, size }];
  }

  get isEmpty(): boolean {
    return this.free[0]?.size === this.size;
  }

  /** Take the first part that is free, and give where it is. -1 when there is none. */
  take(size: number): number {
    const at = this.free.findIndex(part => part.size >= size);
    if (at === -1) return -1;
    const part = this.free[at], { from } = part;
    part.from += size;
    part.size -= size;
    if (part.size === 0) this.free.splice(at, 1);
    return from;
  }

  give(from: number, size: number): void {
    const found = this.free.findIndex(part => part.from > from), at = found === -1 ? this.free.length : found;
    this.free.splice(at, 0, { from, size });
    for (const i of [at, at - 1]) {
      const part = this.free[i], next = this.free[i + 1];
      if (!part || !next || part.from + part.size !== next.from) continue;
      part.size += next.size;
      this.free.splice(i + 1, 1);
    }
  }
}

/** Meshes whose vertices are kept the same way, in the same two buffers. */
class MeshPage implements Layout {
  vbo: WebGLBuffer | null = null;
  ibo: WebGLBuffer | null = null;
  vao: WebGLVertexArrayObject | null = null;
  first = -1;
  readonly vertices = new Room(PAGE);
  readonly indices = new Room(PAGE * 6);
  private readonly sizes = { vbo: 0, ibo: 0 };

  constructor(private readonly gl: WebGL2RenderingContext, readonly stride: number) {}

  delete(): void {
    this.gl.deleteVertexArray(this.vao);
    this.gl.deleteBuffer(this.vbo);
    this.gl.deleteBuffer(this.ibo);
  }

  /** Write to a buffer from byte `at` on, moving what it has to a larger one if it is too small. */
  write(name: "vbo" | "ibo", at: number, data: Float32Array | Uint16Array): void {
    const { gl, sizes } = this, target = name === "vbo" ? gl.ARRAY_BUFFER : gl.ELEMENT_ARRAY_BUFFER, end = at + data.byteLength;
    // Its indices would become those of the layout that is bound
    gl.bindVertexArray(null);
    if (end > sizes[name]) {
      const old = this[name], size = Math.max(START, sizes[name] * 2, end);
      this[name] = gl.createBuffer();
      gl.bindBuffer(target, this[name]);
      gl.bufferData(target, size, gl.STATIC_DRAW);
      if (old) {
        gl.bindBuffer(gl.COPY_READ_BUFFER, old);
        gl.copyBufferSubData(gl.COPY_READ_BUFFER, target, 0, 0, sizes[name]);
        gl.bindBuffer(gl.COPY_READ_BUFFER, null);
        gl.deleteBuffer(old);
      }
      sizes[name] = size;
      gl.deleteVertexArray(this.vao);
      this.vao = null;
      this.first = -1;
    }
    gl.bindBuffer(target, this[name]);
    gl.bufferSubData(target, at, data);
  }
}

export class MeshPool {
  private pages: MeshPage[] = [];

  constructor(private readonly gl: WebGL2RenderingContext) {}

  delete(): void {
    for (const page of this.pages) page.delete();
    this.pages = [];
  }

  /** Put a mesh along with others. Gives null for one that is too large to. */
  add(vertices: Float32Array, stride: number, indices: Uint16Array | Uint32Array | undefined): GpuShape | null {
    const vertCount = vertices.byteLength / stride, indexCount = indices?.length ?? vertCount;
    if (vertCount === 0 || indexCount === 0 || vertCount > MOST || indexCount > MOST * 6) return null;
    for (let i = 0; ; i++) {
      const page = this.pages[i] ??= new MeshPage(this.gl, stride);
      if (page.stride !== stride) continue;
      const firstVertex = page.vertices.take(vertCount);
      if (firstVertex === -1) continue;
      const firstIndex = page.indices.take(indexCount);
      if (firstIndex === -1) {
        page.vertices.give(firstVertex, vertCount);
        continue;
      }
      page.write("vbo", firstVertex * stride, vertices);
      page.write("ibo", firstIndex * 2, Uint16Array.from({ length: indexCount }, (_, k) => firstVertex + (indices ? indices[k] : k)));
      return { layout: page, firstVertex, vertCount, firstIndex, indexCount, indexType: this.gl.UNSIGNED_SHORT };
    }
  }

  /** Take a shape off the card if it is here. Gives whether it was. */
  remove({ layout, firstVertex, vertCount, firstIndex, indexCount }: GpuShape): boolean {
    const page = this.pages.find(page => page === layout);
    if (!page) return false;
    page.vertices.give(firstVertex, vertCount);
    page.indices.give(firstIndex, indexCount);
    if (page.vertices.isEmpty) {
      page.delete();
      this.pages.splice(this.pages.indexOf(page), 1);
    }
    return true;
  }
}
