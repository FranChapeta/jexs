/**
 * What each entity of a 3D scene is drawn as: its shape, picture and all else that copies drawn together share.
 *
 * That is only found again for what tells it may have another, see `EntityStore`. A frame goes by the few numbers
 * there are here for each slot, and by the rows of the store, which are on the card as they are.
 */

import { F_CA, F_FLAGS, F_OPACITY, F_SX, F_SY, F_SZ, F_TX, FLAG_VISIBLE, STRIDE, type EntityMeta, type EntrySkin } from "@jexs/physics";
import type { DrawnPart } from "./depthMaps.js";
import type { CustomShader } from "./customShader.js";
import type { GlInstance, GpuMesh, GpuShape, MeshVersions, TextureInfo } from "./types.js";
import { entityDrawMode, entityGeometry, findCutoff, findShape, findUnseen, inSight, isOutline, meshOf, pictureOf, placeSphere, showMesh, versionOf, viewPlanes } from "./entity3d.js";
import { SHAPE_3D, findCapsuleEnd } from "./geometry.js";
import { eyeOf, pickLevel, settleVersions, type Eye } from "./levels.js";
import { _projM, _viewM, mat4Multiply } from "./math.js";
import { findOutlined, type Outlined } from "./outlines.js";
import { measureText } from "./textRendering.js";
import { compressPicture, keepCoverage } from "./textures.js";

// ─── What kind of thing a slot has ───────────────────────────────────────────

/** It is drawn, unless one of the others says otherwise. A slot with none of these has nothing to draw. */
export const DRAWN = 1;
export const CASTS = 2;
/** It is see-through: all of it, or only the clear parts of its picture. One that is cut out by its picture isn't. */
export const CLEAR_ALL = 4;
export const CLEAR_PARTS = 8;
/** Nothing in the scene hides it. */
export const OVER = 16;
/** It isn't drawn itself. */
export const ONLY_SHADOW = 32;
/** It is drawn in the order of the store, as flat shapes, outlines and what has a shader of its own are. */
export const LAID = 64;
/** MSDF text, which is over the whole scene. */
export const TEXT = 128;
/** Nothing behind it can be seen through it. */
export const HIDES = 256;
/** Its mesh has simpler versions. */
export const LEVELS = 512;
/** What it is drawn as follows bones. */
export const BENDS = 1024;
/** It isn't drawn from far away. */
export const FAR = 2048;
/** It is so far from every camera that it isn't drawn, nor casts a shadow. */
export const BEYOND = 4096;
export const FACES = 8192;
export const ANIMATED = 16384;
export const OUTLINED = 32768;
/** It is drawn on its way from where it was a step before. */
export const MOVING = 65536;
/** Its mesh isn't there. */
export const MISSING = 131072;
/** Its shadow is cut out by a picture that another camera draws. */
export const LIVE = 262144;
/** Its shadow is cut out by a picture. */
export const CUT = 524288;
/** It can be drawn anywhere: vertices of its own can put it there. */
export const ANYWHERE = 1048576;
/** Its mesh follows bones, so the box around it is another in each pose. */
export const POSED = 2097152;
/** Its shape may be drawn along with others that look the same, though it is `LAID`. */
export const ALONG = 4194304;
/** It has depth, and its size turns it inside out. Both change what it is drawn as. */
const DEEP = 8388608, MIRRORED = 16777216, FORM = DEEP | MIRRORED;
/** It is a light, which isn't drawn. */
const LIGHT = 33554432;

const findForm = (rows: Float32Array, b: number): number =>
  (rows[b + F_SZ] > 0 ? DEEP : 0) | (rows[b + F_SX] * rows[b + F_SY] * (rows[b + F_SZ] || 0.01) < 0 ? MIRRORED : 0);

/** How round the ends of a capsule of a row's size are, see `findCapsuleEnd`. */
const findEnd = (rows: Float32Array, b: number): number => findCapsuleEnd(rows[b + F_SX], rows[b + F_SY], rows[b + F_SZ]);

const casts = (kind: number): boolean => (kind & (CASTS | BEYOND)) === CASTS;

// ─── What copies share ───────────────────────────────────────────────────────

interface Kept {
  /** Where it is in the list of them. */
  id: number;
  users: number;
  shape: GpuShape;
  /** The vertices, for one whose shape is an entity's own. */
  own: Float32Array | undefined;
  mesh: GpuMesh | undefined;
  /** How its vertices are joined. */
  mode: number;
  picture: TextureInfo | undefined;
  /** What of its picture isn't there, as the shaders have it: under 0 for none, and all of it is solid at 0. */
  cutoff: number;
  /** The side of its triangles that isn't drawn, see `findUnseen`. */
  unseen: number;
}

/** What copies that a pass that draws depth draws together share. It only has the picture that it is cut out by. */
export type Solid = Kept;

/** What copies that the scene is drawn with together share. */
export interface Look extends Kept {
  shader: CustomShader | undefined;
  /** None for `normal`. */
  blend: string | undefined;
  /** Whether it is cut out with smooth edges. */
  smoothCut: boolean;
  /** Whether parts of it may not be there, by its picture. */
  holes: boolean;
  normalMap: TextureInfo | undefined;
  normalScale: number;
  depthBias: number;
  lineWidth: number;
  /** Whether its triangles may go around either way. */
  eitherWay: boolean;
}

const isSameSolid = (a: Kept, b: Kept): boolean =>
  a.shape === b.shape && a.mode === b.mode && a.picture === b.picture && a.cutoff === b.cutoff && a.unseen === b.unseen;

const isSameLook = (a: Look, b: Look): boolean =>
  isSameSolid(a, b) && a.shader === b.shader && a.blend === b.blend && a.smoothCut === b.smoothCut && a.holes === b.holes
  && a.normalMap === b.normalMap && a.normalScale === b.normalScale && a.depthBias === b.depthBias && a.lineWidth === b.lineWidth
  && a.eitherWay === b.eitherWay;

/** Things that slots have by their id, each once for all that have the same. */
class Shared<T extends Kept> {
  /** There is none with id 0. */
  readonly list: (T | undefined)[] = [undefined];
  private readonly free: number[] = [];
  /** Those of one picture, or of one shape without any. */
  private readonly groups = new Map<object, T[]>();

  constructor(private readonly isSame: (a: T, b: T) => boolean, private readonly onChange: (one: T, by: 1 | -1) => void) {}

  /** The id of one like this, for a slot that had `last`. */
  take(like: T, last: number): number {
    const had = this.list[last];
    if (had && this.isSame(had, like)) return last;
    const key = like.picture ?? like.shape;
    let group = this.groups.get(key);
    if (!group) this.groups.set(key, group = []);
    let found = group.find(one => this.isSame(one, like));
    if (!found) {
      found = { ...like, id: this.free.pop() ?? this.list.length, users: 0 };
      this.list[found.id] = found;
      group.push(found);
      this.onChange(found, 1);
    }
    found.users++;
    this.drop(last);
    return found.id;
  }

  /** Have a slot not have it anymore. It is gone with the last that did. */
  drop(id: number): void {
    const one = this.list[id];
    if (!one || --one.users > 0) return;
    const key = one.picture ?? one.shape, group = this.groups.get(key) ?? [];
    group.splice(group.indexOf(one), 1);
    if (group.length === 0) this.groups.delete(key);
    this.list[id] = undefined;
    this.free.push(id);
    this.onChange(one, -1);
  }
}

/** What of a see-through picture casts a shadow, for one that is told to: what is more solid than this. */
const CLEAR_CUTOFF = 0.5;

const NO_SLOTS = new Uint32Array(0);

/** Over which part of the distance it is drawn to an entity fades out. */
const FADE = 0.1;

/** How far a camera goes before the lists of what may be drawn are made again, as a part of the farthest that anything is drawn at. */
const MARGIN = 0.05;

/** How far a camera goes before what depends on the distance of things is settled again, as a part of that, and in how many frames it is in any case, for what moves by itself. */
const NUDGE = 0.007, SETTLE_FRAMES = 4;

/** Slots in a list that is filled again in the same memory, as garbage has a frame wait now and then. */
class SlotList {
  slots = new Uint32Array(0);
  private room = this.slots;
  private many = 0;

  /** Start anew, with room for this many. */
  open(most: number): void {
    if (this.room.length < most) this.room = new Uint32Array(most * 2);
    this.many = 0;
  }

  add(slot: number): void {
    this.room[this.many++] = slot;
  }

  close(): void {
    this.slots = this.room.subarray(0, this.many);
  }
}

/** An array with room for more, and what the old one had. */
function widen<T extends Float32Array | Uint32Array | Uint8Array>(old: T, Ctor: new (size: number) => T, size: number): T {
  const wide = new Ctor(size);
  wide.set(old);
  return wide;
}

/** The lines around entities, and the slots of all that is within any. */
interface Outlines {
  outlined: Outlined[];
  within: ReadonlySet<number>;
}

export const NO_OUTLINES: Outlines = { outlined: [], within: new Set() };

/** The sphere an entity was in, before it is placed. */
const _before = new Float32Array(4);

/** What bends is moved in each frame when it is this part of the height of the picture or more, and else after so many seconds. One out of view may have a shadow in it. */
const SMALL = 0.25, SMALL_GAP = 1 / 60;
const TINY = 0.06, TINY_GAP = 1 / 40;
const UNSEEN_GAP = 1 / 30;
const _around = new Float32Array(4);

export class Looks {
  /** What each slot has, of the kinds above, and what any of them does. */
  kinds = new Uint32Array(0);
  all = 0;
  /** The ids of the look of each slot and of its solid, 0 for none. */
  numbers = new Uint32Array(0);
  solidIds = new Uint32Array(0);
  /** How far away each slot that is `FAR` is drawn: so far at least, and this many times its radius. */
  private limits = new Float32Array(0);
  private reaches = new Float32Array(0);
  /** What `findEnd` gave for each slot that is drawn as a capsule with depth, 0 for others: another size may need other vertices. */
  private ends = new Uint8Array(0);
  /** How many entities have their own vertices on the card, by those. */
  private readonly ownUsers = new Map<GpuShape, number>();
  /** The cameras of the frame: what each sees is within its planes, and how large at a distance of 1. */
  private readonly views: { planes: Float32Array; eye: Eye }[] = [];
  /** How often what looks are drawn with may have changed, and the ids of those that were made since their materials were last written. */
  version = 0;
  readonly made: number[] = [];
  private readonly keepOwn = ({ shape, own }: Kept, by: 1 | -1): void => {
    if (!own) return;
    const users = (this.ownUsers.get(shape) ?? 0) + by, { gl, shapes } = this.inst;
    if (users > 0) {
      this.ownUsers.set(shape, users);
      return;
    }
    this.ownUsers.delete(shape);
    shapes.delete(own);
    gl.deleteBuffer(shape.layout.vbo);
    gl.deleteVertexArray(shape.layout.vao);
  };
  readonly looks = new Shared<Look>(isSameLook, (look, by) => {
    if (by === 1 && this.inst.multiDraw) this.made.push(look.id);
    this.keepOwn(look, by);
  });
  readonly solids = new Shared<Solid>(isSameSolid, this.keepOwn);

  /**
   * The slots a frame goes through instead of all of them, each list in the order of the store: what is drawn and not
   * `away`, and what of that is of a kind. What changes without being told of, `posed` and `live`, is in one at any distance.
   * They are made again once one changes kind, or a camera went further than `margin`.
   */
  private readonly lists = { near: new SlotList(), far: new SlotList(), levels: new SlotList(), bends: new SlotList(), casters: new SlotList(), posed: new SlotList(), live: new SlotList() };
  private readonly moving = new Set<number>();
  /** Those of `near` that the camera of a pass sees, which culling may still leave out by their distance. */
  readonly inView: number[] = [];
  /** Whether a slot was left out of the lists for being too far away. */
  private away = new Uint8Array(0);
  private isOld = true;
  /** The cameras and the scale of distances that the lists were made for. */
  private listedFor: Eye[] = [];
  private listedScale = 1;
  private margin = 0;
  /** The cameras that what depends on how far away things are was last settled for, how many frames ago, and whether it has to be anew. */
  private settledFor: Eye[] = [];
  private frames = 0;
  private unsettled = true;
  /** The versions of the mesh of each slot that is `LEVELS`. */
  private readonly versions: (MeshVersions | undefined)[] = [];
  private readonly picked: MeshVersions[] = [];
  /** What bends in this frame, and its skins. */
  private readonly bent = new SlotList();
  private readonly skins: (EntrySkin | undefined)[] = [];
  private readonly spoilBent = (slot: number): void => {
    if (casts(this.kinds[slot])) this.spoil(this.inst.spheres, slot);
  };
  /** In which update each slot was last taken in. */
  private turns = new Uint32Array(0);
  private turnNumber = 0;

  /** What was gone by the last time: the clock of the store, how many entities it had, how far between two steps it was, and how often pictures, meshes, shaders and fonts had changed. */
  private seen = -1;
  private count = 0;
  private alpha = 1;
  private changes = -1;
  /** What `RowTable` had `facing` be when shadows were last drawn. */
  private readonly faced = new Float32Array(7);
  /** The parts of shadow maps that are as they would be drawn. */
  private fresh: DrawnPart[] = [];
  private readonly missing = new Set<string>();
  /** Null once anything changes that they go by. */
  private outlines: Outlines | null = null;

  constructor(private readonly inst: GlInstance) {}

  private makeRoom(): void {
    const { inst } = this, { count } = inst.store;
    if (count <= this.kinds.length) return;
    const room = count * 2;
    this.kinds = widen(this.kinds, Uint32Array, room);
    this.numbers = widen(this.numbers, Uint32Array, room);
    this.solidIds = widen(this.solidIds, Uint32Array, room);
    this.limits = widen(this.limits, Float32Array, room);
    this.reaches = widen(this.reaches, Float32Array, room);
    this.ends = widen(this.ends, Uint8Array, room);
    this.away = widen(this.away, Uint8Array, room);
    this.turns = widen(this.turns, Uint32Array, room);
    inst.spheres = widen(inst.spheres, Float32Array, room * 4);
    inst.distances = widen(inst.distances, Float32Array, room);
    inst.gone = widen(inst.gone, Float32Array, room);
    inst.levels = widen(inst.levels, Uint8Array, room);
  }

  private findFresh(): void {
    const { shadowDrawn, lights } = this.inst;
    this.fresh = [...shadowDrawn, ...lights.shadows.drawn].filter(part => part.fresh);
  }

  /** Have the parts of shadow maps that a sphere is in be drawn again. */
  private spoil(spheres: Float32Array, slot: number): void {
    let spoiled = false;
    for (const part of this.fresh) {
      if (!inSight(spheres, slot, part.planes)) continue;
      part.fresh = false;
      spoiled = true;
    }
    if (spoiled) this.fresh = this.fresh.filter(part => part.fresh);
  }

  /** Take in what has changed in the store, or in what it is drawn with. Do it before anything of a frame is drawn. */
  update(): void {
    const { inst } = this, { store } = inst, { lookTouched, interpolationAlpha } = store;
    this.makeRoom();

    if (store.clock !== this.seen) {
      const told = store.findTouched(this.seen), many = told ? told.length : store.count, texts: number[] = [];
      for (let i = 0; i < many; i++) {
        const slot = told ? told[i] : i;
        if (slot >= store.count || lookTouched[slot] <= this.seen || !(store.rows[slot * STRIDE + F_FLAGS] & FLAG_VISIBLE)) continue;
        if (store.meta[slot]?.text) texts.push(slot);
      }
      // Measuring one tells of it too
      for (const slot of texts) {
        const meta = store.meta[slot];
        if (meta?.text && !meta.text.drawn) measureText(inst, slot, meta, meta.text);
      }
    }

    const { textures, shaders, msdfFonts, meshChanges } = inst, changes = textures.changes + shaders.changes + msdfFonts.changes + meshChanges;
    const { seen, kinds } = this, { clock, count } = store, again = changes !== this.changes, turned = interpolationAlpha !== this.alpha;
    if (clock === seen && !again && !(turned && this.moving.size > 0) && this.lists.live.slots.length === 0) return;
    if (again) this.version++;
    this.findFresh();
    // While the lists are old, there may be one that moves without being told of that isn't in them
    const told = again || this.isOld ? null : store.findTouched(seen);
    if (told) {
      this.turnNumber++;
      for (const slots of [told, this.lists.posed.slots, this.lists.live.slots, turned ? Uint32Array.from(this.moving) : NO_SLOTS]) {
        this.takeAll(slots, turned);
      }
    } else for (let slot = 0; slot < count; slot++) this.take(slot, again, turned);
    for (let slot = count; slot < this.count; slot++) {
      if (casts(kinds[slot])) this.spoil(inst.spheres, slot);
      if (kinds[slot] & LIGHT) inst.lightsDirty = true;
      if (kinds[slot] !== 0) this.isOld = true;
      this.moving.delete(slot);
      kinds[slot] = this.forget(slot);
      this.outlines = null;
    }
    this.seen = clock;
    this.count = count;
    this.alpha = interpolationAlpha;
    this.changes = changes;
  }

  /** Take in what has changed of these slots, but for those that were in this update. */
  private takeAll(slots: ArrayLike<number>, turned: boolean): void {
    const { turns, turnNumber, kinds, seen } = this, { count, lookTouched } = this.inst.store;
    for (let i = 0; i < slots.length; i++) {
      const slot = slots[i];
      if (slot >= count || turns[slot] === turnNumber) continue;
      // Where something is that isn't drawn, as a bone, matters to nothing here
      if (!(kinds[slot] & DRAWN) && lookTouched[slot] <= seen) continue;
      turns[slot] = turnNumber;
      this.take(slot, false, turned);
    }
  }

  /** Take in what has changed of a slot since the last time, or all of it `again`. */
  private take(slot: number, again: boolean, turned: boolean): void {
    const { inst, seen, kinds } = this, { store, spheres } = inst, { lookTouched, placed, touched } = store;
    const was = kinds[slot], solid = this.solidIds[slot], isPlaced = placed[slot] > seen;
    const looked = again || lookTouched[slot] > seen || (isPlaced && (was & DRAWN) !== 0 && ((was & FORM) !== findForm(store.rows, slot * STRIDE)
      || (this.ends[slot] !== 0 && this.ends[slot] !== findEnd(store.rows, slot * STRIDE))));
    let kind = looked ? this.findKind(slot, store.meta[slot]) : was;
    if (looked) {
      this.outlines = null;
      this.unsettled = true;
    }
    if (isPlaced) kind = store.isBetween(slot) ? kind | MOVING : kind & ~MOVING;
    if (!(kind & DRAWN)) kind &= LIGHT | OUTLINED;
    if ((was ^ kind) & LIGHT) inst.lightsDirty = true;
    if ((was ^ kind) & MOVING) {
      if (kind & MOVING) this.moving.add(slot);
      else this.moving.delete(slot);
    }
    if ((was ^ kind) & ~(MOVING | BEYOND)) this.isOld = true;
    kinds[slot] = kind;
    if (!(kind & DRAWN)) {
      if (casts(was)) this.spoil(spheres, slot);
      if (was & DRAWN) spheres[slot * 4 + 3] = -Infinity;
      inst.distances[slot] = Infinity;
      return;
    }
    const moves = isPlaced || (turned && (kind & MOVING) !== 0), watched = this.fresh.length > 0 && (casts(was) || casts(kind));
    if (watched) for (let k = 0; k < 4; k++) _before[k] = spheres[slot * 4 + k];
    const differs = (moves || looked || (kind & POSED) !== 0) && placeSphere(inst, slot, (kind & ANYWHERE) !== 0);
    if (this.away[slot] && !this.isAway(slot)) this.isOld = true;
    if (!watched || !(
      differs || moves || casts(was) !== casts(kind) || solid !== this.solidIds[slot] || kind & LIVE || (kind & CUT && touched[slot] > seen)
    )) return;
    if (casts(was)) this.spoil(_before, 0);
    if (casts(kind)) this.spoil(spheres, slot);
  }

  /** Have a slot be drawn as nothing. */
  private forget(slot: number): 0 {
    this.looks.drop(this.numbers[slot]);
    this.solids.drop(this.solidIds[slot]);
    this.numbers[slot] = this.solidIds[slot] = 0;
    this.versions[slot] = undefined;
    return 0;
  }

  /** Find what kind of thing a slot has now, and what it looks like. */
  private findKind(slot: number, meta: EntityMeta | null): number {
    const { inst } = this, { gl, store, textures, shaders, gone } = inst, { rows } = store, b = slot * STRIDE;
    const isVisible = (rows[b + F_FLAGS] & FLAG_VISIBLE) !== 0;
    this.ends[slot] = 0;
    // It goes around all that is attached to it, whether or not it is drawn itself
    const outlined = isVisible && meta?.outline && meta.outline.width > 0 ? OUTLINED : 0;
    if (meta?.type === "light") return this.forget(slot) | LIGHT | outlined;
    // A pivot isn't drawn, whatever is attached to it, and of a whole file its parts are
    if (!meta || !isVisible || meta.type === "pivot" || meta.model) return this.forget(slot) | outlined;

    let kind = DRAWN | outlined | findForm(rows, b) | this.kinds[slot] & MOVING;
    if (meta.depthTest === false) kind |= OVER;
    if (meta.castShadow === "only") kind |= ONLY_SHADOW;
    if (meta.drawDistance !== undefined) {
      kind |= FAR | this.kinds[slot] & BEYOND;
      const { times, least = 0 } = typeof meta.drawDistance === "number" ? { times: 0, least: meta.drawDistance } : meta.drawDistance;
      this.limits[slot] = least;
      this.reaches[slot] = times;
    } else gone[slot] = 0;
    if (meta.billboard) kind |= FACES;
    if (meta.anim) kind |= ANIMATED;
    if (meta.vertices || meta.text?.msdf) kind |= ANYWHERE;
    if (meta.text?.msdf) {
      this.forget(slot);
      return kind | TEXT;
    }
    const entry = store.findMesh(slot);
    if (entry && !entry.gpu) showMesh(inst, entry);
    const mesh = meta.meshId ? meshOf(inst, slot) : undefined;
    if (entry?.skin) kind |= POSED;
    if (meta.meshId && !mesh) {
      this.forget(slot);
      return kind | MISSING;
    }
    if (mesh?.skin) kind |= BENDS;
    if (this.versions[slot] = (entry?.gpu as GpuMesh | undefined)?.versions) kind |= LEVELS;

    const shader = meta.shader ? shaders.get(meta.shader) : undefined, picture = pictureOf(inst, meta, mesh);
    const told = findCutoff(meta, mesh), alpha = rows[b + F_CA] * rows[b + F_OPACITY] * (mesh?.color[3] ?? 1);
    const blend = meta.blend === "normal" ? undefined : meta.blend;
    if (alpha < 1 || blend) kind |= CLEAR_ALL;
    else if (told === undefined && picture?.clear) kind |= CLEAR_PARTS;
    const isClear = (kind & (CLEAR_ALL | CLEAR_PARTS)) !== 0, line = !mesh && isOutline(meta), free = !mesh && !!meta.vertices;
    // The first of the flat shapes in one plane is the one that is seen
    const isPlain = !line && !free && (!!mesh || (kind & DEEP) !== 0);
    if (!isPlain || shader) kind |= LAID;
    if (isPlain) kind |= ALONG;
    if (isPlain && !isClear && !shader && !(kind & (OVER | ONLY_SHADOW | FACES | BENDS)) && !meta.depthBias
      && (!picture || told === 0 || (told === undefined && picture.clear === false))) kind |= HIDES;

    if (picture && told !== undefined && told > 0) keepCoverage(inst, picture, told);
    if (picture?.loose) void compressPicture(inst, picture, picture.solid || picture.clear === false ? "solid" : "clear");
    // A custom shader isn't given a normal map
    const normalName = shader ? undefined : meta.normalMap ?? mesh?.normalMap, normalMap = normalName ? textures.get(normalName) : undefined;
    // Only two of its colors are kept, which doesn't do for one that is also shown
    if (normalMap?.loose && !store.meta.some(other => other?.textureName === normalName)) void compressPicture(inst, normalMap, "normals");

    if (!mesh && meta.type === "capsule" && rows[b + F_SZ] > 0) this.ends[slot] = findEnd(rows, b);
    const geometry = mesh ? undefined : entityGeometry(meta, rows[b + F_SZ], this.ends[slot]);
    const shape = mesh ?? findShape(inst, geometry!, line || free), mode = mesh ? gl.TRIANGLES : entityDrawMode(gl, meta);
    // One without a picture isn't cut out
    const cutoff = shader || !picture ? -1 : told ?? -1, unseen = findUnseen(inst, slot, meta, mesh), own = free ? geometry : undefined;
    this.numbers[slot] = this.looks.take({
      id: 0, users: 0, shape, own, mesh, mode, picture, cutoff, unseen, shader, blend,
      // One that fades is blended instead
      smoothCut: cutoff > 0 && inst.samples > 0 && alpha >= 1 && !blend,
      // Where it isn't known whether a picture can be seen through, it may be
      holes: !!picture && cutoff !== 0 && (cutoff > 0 || picture.clear !== false),
      normalMap, normalScale: normalMap ? meta.normalScale ?? mesh?.normalScale ?? 1 : 1,
      depthBias: meta.depthBias ?? 0, lineWidth: line ? meta.lineWidth ?? 0 : 0, eitherWay: line || free,
    }, this.numbers[slot]);

    if (!mesh && !SHAPE_3D[meta.type]) {
      this.solids.drop(this.solidIds[slot]);
      this.solidIds[slot] = 0;
      return kind;
    }
    const cut = told ?? (picture?.clear ? CLEAR_CUTOFF : 0), cutBy = cut > 0 ? picture : undefined;
    this.solidIds[slot] = this.solids.take({ id: 0, users: 0, shape, own, mesh, mode, picture: cutBy, cutoff: cutBy ? cut : 0, unseen }, this.solidIds[slot]);
    if (meta.castShadow ?? (!meta.emissive && !isClear)) kind |= CASTS;
    if (cutBy) kind |= cutBy.live ? CUT | LIVE : CUT;
    return kind;
  }

  /** How much of an entity is gone for an eye, as it is no longer drawn at its limit from there, or further when that is zoomed in. */
  private findGone(slot: number, { x, y, z, ortho, zoom }: Eye): number {
    if (ortho) return 0;
    const { limits, reaches, inst: { spheres, distanceScale } } = this, s = slot * 4, dx = spheres[s] - x, dy = spheres[s + 1] - y, dz = spheres[s + 2] - z;
    const away = Math.sqrt(dx * dx + dy * dy + dz * dz);
    const limit = Math.max(limits[slot], reaches[slot] && reaches[slot] * spheres[s + 3]);
    return Math.min(Math.max((away / (limit * distanceScale * zoom) - 1 + FADE) / FADE, 0), 1);
  }

  /** The slots of what may be drawn, see `lists`. */
  get near(): Uint32Array {
    return this.lists.near.slots;
  }

  /** How far away a slot that is `FAR` is drawn at the usual zoom. */
  private findLimit(slot: number): number {
    return Math.max(this.limits[slot], this.reaches[slot] && this.reaches[slot] * this.inst.spheres[slot * 4 + 3]) * this.inst.distanceScale;
  }

  /** Whether a slot is too far to be drawn for the cameras the lists were made for, wherever they go within `margin`. */
  private isAway(slot: number): boolean {
    const { spheres } = this.inst, s = slot * 4, limit = this.findLimit(slot);
    return (this.kinds[slot] & FAR) !== 0 && this.listedFor.length > 0 && this.listedFor.every(({ x, y, z, ortho, zoom }) => {
      const dx = spheres[s] - x, dy = spheres[s + 1] - y, dz = spheres[s + 2] - z;
      return !ortho && Math.sqrt(dx * dx + dy * dy + dz * dz) > limit * zoom + this.margin * 1.001;
    });
  }

  /** Whether what the lists leave out is too far away for all of the cameras as they are now. */
  private isListed(): boolean {
    const { inst: { eyes, distanceScale }, listedFor, margin } = this;
    return !this.isOld && this.listedScale === distanceScale && eyes.length === listedFor.length && eyes.every(({ x, y, z, ortho, zoom }, i) => {
      const was = listedFor[i];
      return ortho === was.ortho && zoom === was.zoom && Math.hypot(x - was.x, y - was.y, z - was.z) <= margin;
    });
  }

  /** Whether how much of things is gone and which versions of meshes do can stay for this frame: they were settled a few ago, and no camera moved by more than is seen. */
  private isSettled(): boolean {
    const { inst: { eyes }, settledFor, margin } = this;
    return !this.unsettled && ++this.frames < SETTLE_FRAMES && eyes.length === 1 && settledFor.length === 1 && eyes.every(({ x, y, z, ortho, zoom, pixels }, i) => {
      const was = settledFor[i];
      return ortho === was.ortho && zoom === was.zoom && pixels === was.pixels && Math.hypot(x - was.x, y - was.y, z - was.z) <= margin * NUDGE;
    });
  }

  /** Make the lists of slots again that a frame goes through, each in the order of the store. */
  private list(): void {
    const { inst, kinds, away } = this, { store: { count }, spheres, gone, distances } = inst;
    this.listedFor = inst.eyes.slice();
    this.listedScale = inst.distanceScale;
    let farthest = 0;
    this.all = 0;
    for (let slot = 0; slot < count; slot++) {
      this.all |= kinds[slot];
      if (!(kinds[slot] & FAR)) continue;
      const limit = this.findLimit(slot);
      if (limit > farthest && limit < Infinity) farthest = limit;
    }
    this.margin = farthest * MARGIN;

    const { lists } = this, { near, far, levels, bends, casters, posed, live } = lists;
    for (const list of Object.values(lists)) list.open(count);
    for (let slot = 0; slot < count; slot++) {
      const kind = kinds[slot];
      away[slot] = 0;
      if (!(kind & DRAWN)) continue;
      if (kind & POSED) posed.add(slot);
      if (kind & LIVE) live.add(slot);
      if (this.isAway(slot)) {
        away[slot] = gone[slot] = 1;
        kinds[slot] |= BEYOND;
        if (casts(kind)) this.spoil(spheres, slot);
        continue;
      }
      near.add(slot);
      if (kind & FAR) far.add(slot);
      if (kind & LEVELS) levels.add(slot);
      if (kind & BENDS) bends.add(slot);
      if (kind & CASTS) casters.add(slot);
    }
    for (const list of Object.values(lists)) list.close();
    distances.fill(Infinity, 0, count);
    this.isOld = false;
    this.unsettled = true;
  }

  /** Settle what depends on all of the cameras of a frame, once `eyes` has them: what is too far from every one, which version of a mesh does, and the bones of what bends. */
  settle(): void {
    this.views.length = 0;
    // The pictures of cameras may be new
    this.update();
    const { inst, kinds } = this, { eyes, spheres, gone } = inst;
    this.findFresh();
    if (!this.isListed()) this.list();
    if (this.isSettled()) {
      // What moved meanwhile is seen to in one of the next frames, also if nothing else changes
      inst.playing = true;
      this.settleBones();
      return;
    }
    this.settledFor = eyes.slice();
    this.frames = 0;
    this.unsettled = false;
    const only = eyes.length === 1 ? eyes[0] : null;
    const { slots: far } = this.lists.far;
    for (let i = 0; i < far.length; i++) {
      const slot = far[i], was = kinds[slot];
      // For a single camera, what is gone for it is known from here on
      const isBeyond = only ? (gone[slot] = this.findGone(slot, only)) === 1 : eyes.every(eye => this.findGone(slot, eye) === 1);
      kinds[slot] = isBeyond ? was | BEYOND : was & ~BEYOND;
      if (casts(was) !== casts(kinds[slot])) this.spoil(spheres, slot);
    }
    if (this.lists.levels.slots.length > 0) this.settleLevels();
    // Another version may be another kind of thing
    if (this.isOld) this.list();
    this.settleBones();
  }

  /** Have the bones of what bends on the card. */
  private settleBones(): void {
    const { inst, kinds } = this, { store, bones } = inst;
    this.all = this.all & ~MOVING | (this.moving.size > 0 ? MOVING : 0);
    if (this.lists.bends.slots.length === 0) return;
    const { bent, skins } = this, { slots } = this.lists.bends;
    bent.open(slots.length);
    skins.length = 0;
    for (let i = 0; i < slots.length; i++) {
      const slot = slots[i];
      if (kinds[slot] & BEYOND) continue;
      bent.add(slot);
      skins.push(this.looks.list[this.numbers[slot]]?.mesh?.skin);
    }
    bent.close();
    bones.fill(store, bent.slots, skins, this.spoilBent);
  }

  private settleLevels(): void {
    const { inst, kinds, versions, picked } = this, { store, spheres, levels } = inst, { slots } = this.lists.levels;
    picked.length = 0;
    for (let i = 0; i < slots.length; i++) {
      const slot = slots[i], own = versions[slot];
      if (own && !(kinds[slot] & BEYOND) && pickLevel(inst, slot, own)) picked.push(own);
    }
    for (const own of picked) settleVersions(own);
    for (let i = 0; i < slots.length; i++) {
      const slot = slots[i], own = versions[slot];
      if (!own || this.looks.list[this.numbers[slot]]?.mesh === versionOf(own, levels[slot])) continue;
      const was = kinds[slot];
      kinds[slot] = this.findKind(slot, store.meta[slot]);
      if (kinds[slot] !== was) this.isOld = true;
      if (casts(kinds[slot])) this.spoil(spheres, slot);
    }
  }

  /** Have the shadows of what faces the camera drawn again when it faces another way. */
  turn(): void {
    const { inst: { rowTable: { facing }, spheres }, faced, kinds } = this;
    if (!(this.all & FACES) || faced.every((x, i) => x === facing[i])) return;
    faced.set(facing.subarray(0, 7));
    this.findFresh();
    for (const slot of this.lists.casters.slots) if (kinds[slot] & FACES && casts(kinds[slot])) this.spoil(spheres, slot);
  }

  /** Find what the camera whose matrices are set sees, and how far along the view that is. */
  findInView(): void {
    const { inst, kinds, inView } = this, { store, spheres, distances, gone, camera, eyes } = inst, eye = eyes.length === 1 ? null : eyeOf(camera, inst.vpHeight);
    const planes = viewPlanes(mat4Multiply(_projM, _viewM));
    this.views.push({ planes, eye: eye ?? eyes[0] });
    const x = _viewM[2], y = _viewM[6], z = _viewM[10], back = _viewM[14];
    inView.length = 0;
    const { slots } = this.lists.near;
    for (let i = 0; i < slots.length; i++) {
      const slot = slots[i], kind = kinds[slot], s = slot * 4;
      if (eye && kind & FAR) gone[slot] = this.findGone(slot, eye);
      distances[slot] = Infinity;
      if ((kind & (DRAWN | ONLY_SHADOW | BEYOND)) !== DRAWN || gone[slot] === 1 || !inSight(spheres, slot, planes)) continue;
      if (kind & MISSING) this.tellMissing(store.meta[slot]);
      else {
        distances[slot] = -(x * spheres[s] + y * spheres[s + 1] + z * spheres[s + 2] + back);
        inView.push(slot);
      }
    }
  }

  /** How many seconds may go by between two poses of an entity whose mesh bends, by how large it was on screen in the last frame. */
  findPoseGap = (slot: number): number => {
    const { views, inst: { store: { rows, meta, meshes } } } = this, bounds = meshes.get(meta[slot]?.meshId ?? "")?.bounds;
    if (views.length === 0 || !bounds) return 0;
    const b = slot * STRIDE, { min, max } = bounds;
    let reach = 0;
    for (let k = 0; k < 3; k++) reach = Math.max(reach, Math.abs(min[k] * rows[b + F_SX + k]), Math.abs(max[k] * rows[b + F_SX + k]));
    // Room for a pose that reaches out farther than the mesh as it was made
    _around.set([rows[b + F_TX], rows[b + F_TX + 1], rows[b + F_TX + 2], reach * 1.5]);
    let share = 0;
    for (const { planes, eye } of views) {
      if (!inSight(_around, 0, planes)) continue;
      const away = eye.ortho ? 1 : Math.max(eye.near, Math.hypot(_around[0] - eye.x, _around[1] - eye.y, _around[2] - eye.z));
      share = Math.max(share, reach * eye.tall / away);
    }
    return share === 0 ? UNSEEN_GAP : share < TINY ? TINY_GAP : share < SMALL ? SMALL_GAP : 0;
  };

  /** Say once that a mesh isn't there. */
  private tellMissing(meta: EntityMeta | null): void {
    if (!meta?.meshId || this.missing.has(meta.meshId)) return;
    this.missing.add(meta.meshId);
    console.warn(`[GL] '${meta.id}' isn't drawn: no mesh '${meta.meshId}' (register it with $glRegisterMesh)`);
  }

  /** Find the lines around entities, once they are up to date. */
  findOutlines(): Outlines {
    if (!(this.all & OUTLINED)) return NO_OUTLINES;
    if (this.outlines) return this.outlines;
    const outlined = findOutlined(this.inst.store);
    return this.outlines = { outlined, within: new Set(outlined.flatMap(({ slots }) => slots)) };
  }

  /** Write the slots of what casts a shadow within planes, and give how many there are. */
  listCasters(into: Uint32Array, planes: Float32Array): number {
    const { kinds, inst: { spheres } } = this;
    let found = 0;
    for (const slot of this.lists.casters.slots) if (casts(kinds[slot]) && inSight(spheres, slot, planes)) into[found++] = slot;
    return found;
  }
}
