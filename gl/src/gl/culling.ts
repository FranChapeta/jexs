/**
 * Leaves out what is hidden behind something else.
 *
 * The big and simple things in view are drawn into a picture of how far they are, which is read
 * back once the card has made it, a frame or two later, so that nothing waits for it. What is
 * behind them in it isn't drawn. A picture that has something in it that has changed since isn't
 * used anymore. What is hidden is looked at again in each frame, for it never to be seen too late, and what is
 * seen in turns. Where little is found to be hidden, pictures are only taken now and then.
 */

import type { EntityMeta } from "@jexs/physics";
import type { GlInstance } from "./types.js";
import { setCameraMatrices } from "./camera.js";
import { CELL, CoverMap, ENCODE_DISTANCE, NOTHING, type CoverView } from "./coverMap.js";
import { drawSolids, findBounds, gatherSolids, inSight, readModel, viewPlanes } from "./entity3d.js";
import { countTriangles } from "./levels.js";
import { HIDES, MOVING, OVER, POSED } from "./looks.js";
import { POST_VERT_SRC } from "./shaders.js";
import { PixelReader } from "./pixelReader.js";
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

/** How many frames go by until the next picture after one that wasn't worth it, or that is still of what the camera sees: twice as many each time for that. */
const WAIT = 30;

/** Where reading a picture takes longer than this, in ms, as in Chrome 150 to 159, which waits for the card, the next one is asked for after `REST` times as long. */
const SLOW_MS = 4, REST = 50;

/** For how long something that moved isn't taken for one that hides others, in ms: twice as long each time, up to the most. */
const RESTLESS_MS = 500, MOST_RESTLESS_MS = 16_000;

/** In how many frames all that is seen is looked at again, a part of it in each. It is drawn until it is found to be hidden. */
const TURNS = 4;

/** What was found of a slot in the last frame. It is `NEW` when it wasn't in view, or is drawn all the same. */
const NEW = 0, SEEN = 1, HIDDEN = 2;

const CUBE_LOW =[0, 0, 0], CUBE_HIGH = [1, 1, 1];

const _model = new Float32Array(16);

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
  reader: PixelReader;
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
  private cells: { program: WebGLProgram; at: (name: string) => WebGLUniformLocation | null } | null | undefined;
  /** The last picture that was read, and the one that is on its way. */
  private map: CoverMap | null = null;
  private covers: Cover[] = [];
  private seen: number[] = [];
  /** How many frames the picture has been of just what the camera sees. */
  private age = 0;
  private asked: Picture | null = null;
  /** How many frames until the next picture. */
  private wait = 0;
  /** When the next picture may be asked for, for reading them to take little of the time. */
  private rested = 0;
  /** Until when something that hid others and moved isn't asked to again, and how long that was. */
  private readonly restless = new WeakMap<EntityMeta, { until: number; ms: number }>();
  /** What was found of each slot in the last frame, and what that went by. */
  private found = new Uint8Array(0);
  /** What `found` was the last time. */
  private before = new Uint8Array(0);
  private last: { map: CoverMap | null; seen: number[]; clock: number; version: number } = { map: null, seen: [], clock: 0, version: 0 };
  private turn = 0;
  /** How many entities were left out of the last frame. */
  hidden = 0;

  constructor(private readonly inst: GlInstance) {}

  delete(): void {
    const { gl } = this.inst;
    if (this.cells) gl.deleteProgram(this.cells.program);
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
    buffers.reader.delete();
    this.buffers = null;
  }

  /**
   * Have what is hidden be as far away as what is out of view, once everything is placed. What is in `kept` is drawn
   * all the same. It leaves another framebuffer and viewport when it takes a picture, which it gives whether it did.
   */
  run(kept: ReadonlySet<number>): boolean {
    const before = performance.now(), taken = this.take(), now = performance.now();
    if (taken && now - before > SLOW_MS) this.rested = now + (now - before) * REST;
    if (this.map && !this.isAsItWas(this.covers, now)) this.forget();
    const seen = describeView(this.inst), isSame = seen.every((x, i) => x === this.seen[i]);
    const load = this.leaveOut(kept, seen);
    // From elsewhere the picture may be off by a little, which isn't to stay when nothing moves anymore
    if (this.hidden > 0 && !isSame) this.inst.playing = true;
    if (load < WORTH_LOOKING) {
      this.forget();
      return false;
    }
    this.age = isSame ? this.age + 1 : 0;
    if (this.asked || now < this.rested || (this.age > 0 && (this.age % WAIT !== 0 || !Number.isInteger(Math.log2(this.age / WAIT))))) return false;
    if (!isSame && this.wait > 0) {
      this.wait--;
      return false;
    }
    return this.ask(now, seen);
  }

  /** Have the next picture be asked for as if there had been none. */
  private forget(): void {
    this.map = null;
    this.seen = [];
  }

  /** Whether all of what hid others in a picture still does, in the same place. */
  private isAsItWas(covers: Cover[], now: number): boolean {
    const { inst } = this, { store } = inst;
    const changed = covers.filter(cover => {
      const { meta, shape, unseen, model } = cover;
      // Its slot is another's when something else is removed
      if (store.meta[cover.slot] !== meta) cover.slot = store.slot(meta.id);
      const { slot } = cover;
      if (slot === -1 || store.meta[slot] !== meta || shape !== this.findKept(slot) || !this.canHide(slot)) return true;
      if (unseen !== this.findUnseen(slot)) return true;
      readModel(inst, slot, _model, 0);
      return _model.some((x, i) => x !== model[i]);
    });
    for (const { meta } of changed) {
      const ms = Math.min(MOST_RESTLESS_MS, (this.restless.get(meta)?.ms ?? RESTLESS_MS / 2) * 2);
      this.restless.set(meta, { until: now + ms, ms });
    }
    return changed.length === 0;
  }

  /** What has to stay the same for an entity to have the same shape. A simpler version of a mesh isn't seen to differ. */
  private findKept(slot: number): unknown {
    const { looks, store } = this.inst;
    return store.findMesh(slot)?.gpu ?? looks.looks.list[looks.numbers[slot]]?.shape;
  }

  private findUnseen(slot: number): number {
    const { looks } = this.inst;
    return looks.looks.list[looks.numbers[slot]]?.unseen ?? 0;
  }

  /** Whether nothing behind an entity can be seen through it. */
  private canHide(slot: number): boolean {
    const { looks, gone } = this.inst;
    return (looks.kinds[slot] & HIDES) !== 0 && gone[slot] === 0;
  }

  /** Read the picture that is on its way, if the card has made it. Gives whether it has. */
  private take(): boolean {
    const { asked, buffers } = this, cells = asked && buffers?.reader.take();
    if (!cells) return false;
    this.asked = null;
    this.map = new CoverMap(asked.view, cells);
    this.covers = asked.covers;
    this.seen = asked.seen;
    return true;
  }

  /** Leave out what the picture hides of what the camera sees, which `describeView` gave. Gives how much there is to draw without that, in triangles. */
  private leaveOut(kept: ReadonlySet<number>, seen: number[]): number {
    const { inst, last } = this, { store, distances, looks, spheres, camera: cam } = inst, { kinds, version } = looks, { clock, placed, lookTouched } = store;
    let map = this.map, load = 0, saved = 0, shift = 0, margin: number | null = null;
    this.hidden = 0;
    if (map && map.view.ortho === cam.ortho && map.view.near === cam.near) {
      const v = _viewM, { eye: before } = map.view, eye = [cam.x + cam.shakeX, cam.y + cam.shakeY, cam.z], along = (row: number, by: number) => [v[row] * by, v[row + 4] * by, v[row + 8] * by];
      shift = Math.hypot(...eye.map((x, k) => x - before[k]));
      margin = map.findMargin(eye, along(0, 1 / _projM[0]), along(1, 1 / _projM[5]), along(2, -1));
    }
    if (margin === null) map = this.map = null;
    if (this.found.length < store.count) [this.found, this.before] = [0, 1].map(() => new Uint8Array(store.count * 2));
    // What isn't in view is `NEW` the next time it is
    const before = this.found, found = this.before.fill(NEW);
    [this.found, this.before] = [found, before];
    const isStill = map === last.map && version === last.version && seen.every((x, i) => x === last.seen[i]);
    // Nothing is known of what the first picture hides
    if (!last.map) before.fill(NEW);
    this.turn = (this.turn + 1) % TURNS;
    for (const slot of looks.inView) {
      const was = before[slot];
      const look = looks.looks.list[looks.numbers[slot]], cost = ENTITY + (look?.mesh ? countTriangles(look.mesh) : 0);
      load += cost;
      if (!map || margin === null || spheres[slot * 4 + 3] === Infinity || kinds[slot] & OVER || (kept.size > 0 && kept.has(slot))) continue;
      // Drawn over what is nearer, or wider than it is
      if (!look || look.depthBias !== 0 || look.eitherWay) continue;
      found[slot] = SEEN;
      if (was === SEEN && slot % TURNS !== this.turn) continue;
      // What follows bones or is between two steps moves without being placed again
      const isSame = isStill && was === HIDDEN && placed[slot] <= last.clock && lookTouched[slot] <= last.clock && !(kinds[slot] & (MOVING | POSED));
      if (!isSame) {
        const bounds = findBounds(inst, slot);
        readModel(inst, slot, _model, 0);
        if (!map.hides(_model, 0, bounds?.min ?? CUBE_LOW, bounds?.max ?? CUBE_HIGH, shift, margin)) continue;
      }
      found[slot] = HIDDEN;
      distances[slot] = Infinity;
      saved += cost;
      this.hidden++;
    }
    if (map && saved < WORTH_LOOKING / 2 && !this.asked) {
      this.wait = WAIT;
      this.map = null;
    }
    this.last = { map: this.map, seen, clock, version };
    return load;
  }

  /** Have a picture taken of what is most likely to hide others: what is tall in view, the tallest first. */
  private ask(now: number, seen: number[]): boolean {
    const { inst } = this, { gl, store, spheres, looks, camera: cam, vpWidth, vpHeight } = inst;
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
    for (const slot of looks.near) {
      if (!this.canHide(slot)) continue;
      const s = slot * 4, radius = spheres[s + 3], meta = store.meta[slot];
      if (!meta || !(radius > 0) || !inSight(spheres, slot, planes)) continue;
      const away = cam.ortho ? 1 : Math.sqrt((spheres[s] - eye[0]) ** 2 + (spheres[s + 1] - eye[1]) ** 2 + (spheres[s + 2] - eye[2]) ** 2) - radius;
      const tall = away > 0 ? 2 * radius * pixels / away : Infinity;
      if (tall < TALL || now < (this.restless.get(meta)?.until ?? 0)) continue;
      found.push({ slot, tall });
    }
    found.sort((a, b) => b.tall - a.tall || a.slot - b.slot);
    const chosen: number[] = [];
    let triangles = 0;
    for (const { slot } of found) {
      const mesh = looks.looks.list[looks.numbers[slot]]?.mesh, many = ENTITY + (mesh ? countTriangles(mesh) : 0);
      if (many > MOST_EACH || triangles + many > MOST_TRIANGLES) continue;
      triangles += many;
      if (chosen.push(slot) === MOST_COVERS) break;
    }
    const buffers = chosen.length > 0 ? this.findBuffers(width, height) : null, cells = buffers && this.findCells();
    if (!buffers || !cells) {
      this.map = null;
      this.wait = WAIT;
      return false;
    }

    gl.bindFramebuffer(gl.FRAMEBUFFER, buffers.depth.fbo);
    gl.viewport(0, 0, width, height);
    gl.enable(gl.DEPTH_TEST);
    gl.clear(gl.DEPTH_BUFFER_BIT);
    const [solids] = gatherSolids(inst, 1, into => {
      into.set(chosen);
      return chosen.length;
    });
    drawSolids(inst, solids, inst.depthPrograms, at =>gl.uniformMatrix4fv(at.u_viewProjection, false, matrix));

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
    buffers.reader.ask();
    gl.bindTexture(gl.TEXTURE_2D, null);
    gl.enable(gl.BLEND);
    gl.enable(gl.DEPTH_TEST);

    this.asked = {
      seen,
      view: {
        matrix, eye, width, height, pixels, ortho: cam.ortho, near: cam.near,
        back: [_viewM[2], _viewM[6], _viewM[10], _viewM[14]],
      },
      covers: chosen.map(slot => {
        const model = new Float32Array(16);
        readModel(inst, slot, model, 0);
        return { slot, meta: store.meta[slot]!, shape: this.findKept(slot), unseen: this.findUnseen(slot), model };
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
    const cells = createFBO(gl, cols, rows), fbo = gl.createFramebuffer(), tex = gl.createTexture();
    if (!cells || !fbo || !tex) return null;
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texStorage2D(gl.TEXTURE_2D, 1, gl.DEPTH_COMPONENT24, width, height);
    for (const filter of [gl.TEXTURE_MIN_FILTER, gl.TEXTURE_MAG_FILTER]) gl.texParameteri(gl.TEXTURE_2D, filter, gl.NEAREST);
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.TEXTURE_2D, tex, 0);
    gl.drawBuffers([gl.NONE]);
    return this.buffers = { width, height, depth: { fbo, tex }, cells, reader: new PixelReader(gl, cols, rows) };
  }
}
