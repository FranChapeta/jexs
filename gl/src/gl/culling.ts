/**
 * Leaves out what is hidden behind something else.
 *
 * The big and simple things in view are drawn into a picture of how far they are, which is read
 * back once the card has made it, a frame or two later, so that nothing waits for it. What is
 * behind them in it isn't drawn. A picture that has something in it that has changed since isn't
 * used anymore. Where little is found to be hidden, pictures are only taken now and then.
 */

import { STRIDE, F_FLAGS, FLAG_VISIBLE, DIRTY_TEXT, type EntityMeta } from "@jexs/physics";
import type { GlInstance } from "./types.js";
import { setCameraMatrices } from "./camera.js";
import { CELL, CoverMap, ENCODE_DISTANCE, NOTHING, type CoverView } from "./coverMap.js";
import { DepthPass } from "./depthPass.js";
import { drawSolids, findBounds, findCutoff, findSeeThrough, findUnseen, gatherSolids, inSight, isOutline, meshOf, pictureOf, viewPlanes } from "./entity3d.js";
import { countTriangles } from "./levels.js";
import { DEPTH_FRAG_SRC, DEPTH_VERT_SRC, POST_VERT_SRC } from "./shaders.js";
import { createFBO, drawFullscreenQuad, initPostQuad } from "./postProcess.js";
import { createProgram } from "./program.js";
import { _projM, _viewM, mat4Multiply } from "./math.js";

/** How much there has to be to draw, in triangles, for it to be worth finding out what is hidden. An entity counts as some more than it has. */
const WORTH_LOOKING = 100_000, ENTITY = 300;

/** How many triangles what hides others may have, each and all together, how many of them there may be, and how tall each has to be, in pixels. */
const MOST_EACH = 20_000, MOST_TRIANGLES = 100_000, MOST_COVERS = 400, TALL = 40;

/** What is seen around the view, as a part of its size, for the camera to turn that far. */
const AROUND = 0.1;

/** A picture has no more pixels than this, or is made at half the size. */
const MOST_PIXELS = 3_000_000;

/** How many frames go by until the next picture after one that wasn't worth it, or that is still of what the camera sees. */
const WAIT = 30;

/** For how long something that moved isn't taken for one that hides others, in ms: twice as long each time, up to the most. */
const RESTLESS_MS = 500, MOST_RESTLESS_MS = 16_000;

const CUBE_LOW = [0, 0, 0], CUBE_HIGH = [1, 1, 1];

/** Something that hides others, as it was in a picture. */
interface Cover {
  slot: number;
  meta: EntityMeta;
  shape: unknown;
  /** The side of its triangles that isn't drawn. */
  unseen: number;
  model: Float32Array;
}

interface Picture {
  view: CoverView;
  /** What `describeView` gave for it. */
  seen: number[];
  covers: Cover[];
}

interface Buffers {
  width: number;
  height: number;
  depth: { fbo: WebGLFramebuffer; tex: WebGLTexture };
  cells: { fbo: WebGLFramebuffer; tex: WebGLTexture };
  read: WebGLBuffer;
}

/** The nearest and farthest distance in each cell, as the numbers `CoverMap` reads. */
const CELLS_FRAG_SRC = `
precision highp float;
precision highp int;
uniform highp sampler2D u_depth;
uniform vec2 u_range;
uniform bool u_ortho;

float encode(float z, float side) {
  if (z >= 1.0) return ${NOTHING}.0;
  float d = u_ortho ? z * (u_range.y - u_range.x) + 1.0 : u_range.x * u_range.y / (u_range.y - z * (u_range.y - u_range.x));
  // Depth is less exact the further it is
  d *= 1.0 + side * (0.001 + (u_ortho ? 0.0 : d / u_range.x * 3e-7));
  return clamp(floor(${ENCODE_DISTANCE} + side), 0.0, ${NOTHING - 1}.0);
}

void main() {
  ivec2 from = ivec2(gl_FragCoord.xy) * ${CELL}, last = textureSize(u_depth, 0) - 1;
  float near = 1.0, far = 0.0;
  for (int y = 0; y < ${CELL}; y++) {
    for (int x = 0; x < ${CELL}; x++) {
      float z = texelFetch(u_depth, min(from + ivec2(x, y), last), 0).r;
      near = min(near, z);
      far = max(far, z);
    }
  }
  float a = encode(near, -1.0), b = encode(far, 1.0);
  gl_FragColor = vec4(floor(a / 256.0), mod(a, 256.0), floor(b / 256.0), mod(b, 256.0)) / 255.0;
}`;

/** What the camera sees, as numbers that are the same only for the same view. */
function describeView({ vpWidth, vpHeight }: GlInstance): number[] {
  return [...mat4Multiply(_projM, _viewM), vpWidth, vpHeight];
}

export class Culling {
  private buffers: Buffers | null = null;
  private readonly depth: DepthPass;
  private cells: { program: WebGLProgram; at: (name: string) => WebGLUniformLocation | null } | null | undefined;
  /** The last picture that was read, and the one that is on its way. */
  private map: CoverMap | null = null;
  private covers: Cover[] = [];
  private seen: number[] = [];
  /** How many frames the picture has been of just what the camera sees. */
  private age = 0;
  private asked: (Picture & { sync: WebGLSync }) | null = null;
  /** How many frames until the next picture. */
  private wait = 0;
  /** Until when something that hid others and moved isn't asked to again, and how long that was. */
  private readonly restless = new WeakMap<EntityMeta, { until: number; ms: number }>();
  /** How many entities were left out of the last frame. */
  hidden = 0;

  constructor(private readonly inst: GlInstance) {
    this.depth = new DepthPass(inst.gl, DEPTH_VERT_SRC, DEPTH_FRAG_SRC, ["u_viewProjection"], createProgram);
  }

  delete(): void {
    const { gl } = this.inst;
    this.depth.delete();
    if (this.cells) gl.deleteProgram(this.cells.program);
    if (this.asked) gl.deleteSync(this.asked.sync);
    this.asked = this.map = null;
    this.deleteBuffers();
  }

  private deleteBuffers(): void {
    const { inst: { gl }, buffers } = this;
    if (!buffers) return;
    for (const { fbo, tex } of [buffers.depth, buffers.cells]) {
      gl.deleteFramebuffer(fbo);
      gl.deleteTexture(tex);
    }
    gl.deleteBuffer(buffers.read);
    this.buffers = null;
  }

  /**
   * Have what is hidden be as far away as what is out of view, once everything is placed. What is in `kept` is drawn
   * all the same. It leaves another framebuffer and viewport when it takes a picture, which it gives whether it did.
   */
  run(kept: Set<number>): boolean {
    this.take();
    const now = performance.now();
    if (this.map && !this.isAsItWas(this.covers, now)) this.map = null;
    const seen = describeView(this.inst), isSame = seen.every((x, i) => x === this.seen[i]);
    const load = this.leaveOut(kept);
    // From elsewhere the picture may be off by a little, which isn't to stay when nothing moves anymore
    if (this.hidden > 0 && !isSame) this.inst.playing = true;
    if (load < WORTH_LOOKING) {
      this.map = null;
      return false;
    }
    this.age = this.map && isSame ? this.age + 1 : 0;
    if (this.asked || (this.age > 0 && this.age % WAIT !== 0)) return false;
    if (this.wait > 0) {
      this.wait--;
      return false;
    }
    return this.ask(now, seen);
  }

  /** Whether all of what hid others in a picture still does, in the same place. */
  private isAsItWas(covers: Cover[], now: number): boolean {
    const { store, models } = this.inst;
    const changed = covers.filter(cover => {
      const { meta, shape, unseen, model } = cover;
      // Its slot is another's when something else is removed
      if (store.meta[cover.slot] !== meta) cover.slot = store.slot(meta.id);
      const { slot } = cover;
      if (slot === -1 || store.meta[slot] !== meta || shape !== this.findShape(meta) || !this.canHide(slot, meta)) return true;
      if (unseen !== findUnseen(this.inst, slot, meta, meshOf(this.inst, slot))) return true;
      for (let i = 0; i < 16; i++) if (models[slot * 16 + i] !== model[i]) return true;
      return false;
    });
    for (const { meta } of changed) {
      const ms = Math.min(MOST_RESTLESS_MS, (this.restless.get(meta)?.ms ?? RESTLESS_MS / 2) * 2);
      this.restless.set(meta, { until: now + ms, ms });
    }
    return changed.length === 0;
  }

  /** What has to stay the same for an entity to have the same shape. A simpler version of a mesh isn't seen to differ. */
  private findShape(meta: EntityMeta): unknown {
    return meta.meshId ? this.inst.store.meshes.get(meta.meshId)?.gpu : meta.type;
  }

  /** Whether nothing behind an entity can be seen through it. */
  private canHide(slot: number, meta: EntityMeta): boolean {
    const { store, gone } = this.inst, d = store.data, b = slot * STRIDE;
    if (!(d[b + F_FLAGS] & FLAG_VISIBLE) || gone[slot] > 0 || meta.shader || meta.text?.msdf || meta.vertices || meta.billboard || isOutline(meta)) return false;
    if (meta.depthTest === false || meta.depthBias || meta.castShadow === "only") return false;
    const mesh = meshOf(this.inst, slot);
    // What bends is never still for long
    if (mesh?.skin) return false;
    if (meta.meshId ? !mesh : meta.type === "light" || meta.type === "pivot") return false;
    if (findSeeThrough(this.inst, slot, meta, mesh)) return false;
    const cutoff = findCutoff(meta, mesh), picture = pictureOf(this.inst, meta, mesh);
    return !picture || cutoff === 0 || (cutoff === undefined && picture.clear === false);
  }

  /** Read the picture that is on its way, if the card has made it. */
  private take(): void {
    const { inst: { gl }, asked, buffers } = this;
    if (!asked || !buffers) return;
    const state = gl.clientWaitSync(asked.sync, 0, 0);
    if (state !== gl.ALREADY_SIGNALED && state !== gl.CONDITION_SATISFIED) return;
    gl.deleteSync(asked.sync);
    this.asked = null;
    const cells = new Uint8Array(Math.ceil(asked.view.width / CELL) * Math.ceil(asked.view.height / CELL) * 4);
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, buffers.read);
    gl.getBufferSubData(gl.PIXEL_PACK_BUFFER, 0, cells);
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
    this.map = new CoverMap(asked.view, cells);
    this.covers = asked.covers;
    this.seen = asked.seen;
  }

  /** Leave out what the picture hides. Gives how much there is to draw without that, in triangles. */
  private leaveOut(kept: Set<number>): number {
    const { inst } = this, { store, distances, models, spheres, camera: cam } = inst;
    let map = this.map, load = 0, saved = 0, shift = 0, margin: number | null = null;
    this.hidden = 0;
    if (map && map.view.ortho === cam.ortho && map.view.near === cam.near) {
      const v = _viewM, { eye: before } = map.view, eye = [cam.x + cam.shakeX, cam.y + cam.shakeY, cam.z], along = (row: number, by: number) => [v[row] * by, v[row + 4] * by, v[row + 8] * by];
      shift = Math.hypot(...eye.map((x, k) => x - before[k]));
      margin = map.findMargin(eye, along(0, 1 / _projM[0]), along(1, 1 / _projM[5]), along(2, -1));
    }
    if (margin === null) map = this.map = null;
    for (let slot = 0; slot < store.count; slot++) {
      const meta = store.meta[slot];
      if (distances[slot] === Infinity || !meta || meta.type === "light" || meta.type === "pivot") continue;
      const cost = this.countCost(slot, meta);
      load += cost;
      if (!map || margin === null || spheres[slot * 4 + 3] === Infinity || meta.depthTest === false || kept.has(slot)) continue;
      // Drawn over what is nearer, wider than it is, or of another size once its text is measured
      if (meta.depthBias || isOutline(meta) || (meta.text && meta.dirty & DIRTY_TEXT)) continue;
      const bounds = findBounds(inst, slot);
      if (!map.hides(models, slot * 16, bounds?.min ?? CUBE_LOW, bounds?.max ?? CUBE_HIGH, shift, margin)) continue;
      distances[slot] = Infinity;
      saved += cost;
      this.hidden++;
    }
    if (map && saved < WORTH_LOOKING / 2 && !this.asked) {
      this.wait = WAIT;
      this.map = null;
    }
    return load;
  }

  private countCost(slot: number, meta: EntityMeta): number {
    const mesh = meta.meshId ? meshOf(this.inst, slot) : undefined;
    return ENTITY + (mesh ? countTriangles(mesh) : 0);
  }

  /** Have a picture taken of what is most likely to hide others: what is tall in view, the tallest first. */
  private ask(now: number, seen: number[]): boolean {
    const { inst } = this, { gl, store, spheres, models, camera: cam, vpWidth, vpHeight } = inst;
    const scale = vpWidth * vpHeight * (1 + 2 * AROUND) ** 2 > MOST_PIXELS ? 0.5 : 1;
    const inner = [vpWidth, vpHeight].map(size => Math.max(1, Math.round(size * scale))), around = inner.map(size => Math.round(size * AROUND));
    const [width, height] = inner.map((size, i) => size + 2 * around[i]);

    setCameraMatrices(inst);
    const wide = _projM.slice(), pixels = _projM[5] * inner[1] / 2;
    // Its pixels are those of the canvas, with more of them around, for a gap that is seen to be in it
    wide[0] *= inner[0] / width;
    wide[5] *= inner[1] / height;
    const matrix = mat4Multiply(wide, _viewM).slice(), planes = viewPlanes(matrix);
    const eye: [number, number, number] = [cam.x + cam.shakeX, cam.y + cam.shakeY, cam.z];

    const found: { slot: number; tall: number }[] = [];
    for (let slot = 0; slot < store.count; slot++) {
      const s = slot * 4, radius = spheres[s + 3], meta = store.meta[slot];
      if (!meta || !(radius > 0) || !inSight(spheres, slot, planes)) continue;
      const away = cam.ortho ? 1 : Math.sqrt((spheres[s] - eye[0]) ** 2 + (spheres[s + 1] - eye[1]) ** 2 + (spheres[s + 2] - eye[2]) ** 2) - radius;
      const tall = away > 0 ? 2 * radius * pixels / away : Infinity;
      if (tall < TALL || !this.canHide(slot, meta) || now < (this.restless.get(meta)?.until ?? 0)) continue;
      found.push({ slot, tall });
    }
    found.sort((a, b) => b.tall - a.tall || a.slot - b.slot);
    const chosen = new Set<number>();
    let triangles = 0;
    for (const { slot } of found) {
      const many = this.countCost(slot, store.meta[slot]!);
      if (many > MOST_EACH || triangles + many > MOST_TRIANGLES) continue;
      triangles += many;
      chosen.add(slot);
      if (chosen.size === MOST_COVERS) break;
    }
    const buffers = chosen.size > 0 ? this.findBuffers(width, height) : null, cells = buffers && this.findCells();
    if (!buffers || !cells) {
      this.map = null;
      this.wait = WAIT;
      return false;
    }

    gl.bindFramebuffer(gl.FRAMEBUFFER, buffers.depth.fbo);
    gl.viewport(0, 0, width, height);
    gl.enable(gl.DEPTH_TEST);
    gl.clear(gl.DEPTH_BUFFER_BIT);
    drawSolids(inst, gatherSolids(inst, slot => chosen.has(slot) ? 1 : 0), 0, this.depth, at => gl.uniformMatrix4fv(at.u_viewProjection, false, matrix));

    const cols = Math.ceil(width / CELL), rows = Math.ceil(height / CELL);
    gl.disable(gl.DEPTH_TEST);
    gl.disable(gl.BLEND);
    gl.bindFramebuffer(gl.FRAMEBUFFER, buffers.cells.fbo);
    gl.viewport(0, 0, cols, rows);
    gl.bindTexture(gl.TEXTURE_2D, buffers.depth.tex);
    gl.useProgram(cells.program);
    gl.uniform2f(cells.at("u_range"), cam.near, cam.far);
    gl.uniform1i(cells.at("u_ortho"), cam.ortho ? 1 : 0);
    drawFullscreenQuad(inst, cells.program, gl.getAttribLocation(cells.program, "a_position"));
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, buffers.read);
    gl.readPixels(0, 0, cols, rows, gl.RGBA, gl.UNSIGNED_BYTE, 0);
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
    gl.bindTexture(gl.TEXTURE_2D, null);
    gl.enable(gl.BLEND);
    gl.enable(gl.DEPTH_TEST);

    const sync = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
    if (!sync) return true;
    gl.flush();
    this.asked = {
      sync, seen,
      view: {
        matrix, eye, width, height, pixels, ortho: cam.ortho, near: cam.near,
        back: [_viewM[2], _viewM[6], _viewM[10], _viewM[14]],
      },
      covers: [...chosen].map(slot => {
        const meta = store.meta[slot]!;
        return { slot, meta, shape: this.findShape(meta), unseen: findUnseen(inst, slot, meta, meshOf(inst, slot)), model: models.slice(slot * 16, slot * 16 + 16) };
      }),
    };
    return true;
  }

  private findCells(): NonNullable<typeof this.cells> | null {
    if (this.cells !== undefined) return this.cells;
    const { gl } = this.inst;
    initPostQuad(this.inst);
    const program = createProgram(gl, POST_VERT_SRC, CELLS_FRAG_SRC), places = new Map<string, WebGLUniformLocation | null>();
    return this.cells = program && {
      program,
      at: name => {
        if (!places.has(name)) places.set(name, gl.getUniformLocation(program, name));
        return places.get(name) ?? null;
      },
    };
  }

  /** The buffers for a picture of this size. */
  private findBuffers(width: number, height: number): Buffers | null {
    if (this.buffers?.width === width && this.buffers.height === height) return this.buffers;
    this.deleteBuffers();
    const { gl } = this.inst, cols = Math.ceil(width / CELL), rows = Math.ceil(height / CELL);
    const cells = createFBO(gl, cols, rows), read = gl.createBuffer(), fbo = gl.createFramebuffer(), tex = gl.createTexture();
    if (!cells || !read || !fbo || !tex) return null;
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, read);
    gl.bufferData(gl.PIXEL_PACK_BUFFER, cols * rows * 4, gl.STREAM_READ);
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texStorage2D(gl.TEXTURE_2D, 1, gl.DEPTH_COMPONENT24, width, height);
    for (const filter of [gl.TEXTURE_MIN_FILTER, gl.TEXTURE_MAG_FILTER]) gl.texParameteri(gl.TEXTURE_2D, filter, gl.NEAREST);
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.TEXTURE_2D, tex, 0);
    gl.drawBuffers([gl.NONE]);
    return this.buffers = { width, height, depth: { fbo, tex }, cells, read };
  }
}
