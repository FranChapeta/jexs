/**
 * What each entity of a 3D scene is drawn as: its shape, picture and all else that copies drawn together share.
 *
 * That is only found again for what tells it may have another, see `EntityStore`. A frame goes by the few numbers
 * there are here for each slot, and by the rows of the store, which are on the card as they are.
 */

import { F_CA, F_FLAGS, F_OPACITY, F_SX, F_SY, F_SZ, FLAG_VISIBLE, STRIDE, type EntityMeta, type EntrySkin } from "@jexs/physics";
import type { DrawnPart } from "./depthMaps.js";
import type { CustomShader } from "./customShader.js";
import type { GlInstance, GpuMesh, GpuShape, TextureInfo } from "./types.js";
import { entityDrawMode, entityGeometry, findCutoff, findShape, findUnseen, inSight, isOutline, meshOf, pictureOf, placeSphere, viewPlanes } from "./entity3d.js";
import { SHAPE_3D } from "./geometry.js";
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

/** Over which part of the distance it is drawn to an entity fades out. */
const FADE = 0.1;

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

export class Looks {
  /** What each slot has, of the kinds above, and what any of them does. */
  kinds = new Uint32Array(0);
  all = 0;
  /** The ids of the look of each slot and of its solid, 0 for none. */
  numbers = new Uint32Array(0);
  solidIds = new Uint32Array(0);
  /** How far away each slot that is `FAR` is drawn. */
  private limits = new Float32Array(0);
  /** How many entities have their own vertices on the card, by those. */
  private readonly ownUsers = new Map<GpuShape, number>();
  /** How often there was another look, or what one is drawn with may have changed. */
  version = 0;
  private readonly keepOwn = ({ shape, own }: Kept, by: 1 | -1): void => {
    this.version++;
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
  readonly looks = new Shared<Look>(isSameLook, this.keepOwn);
  readonly solids = new Shared<Solid>(isSameSolid, this.keepOwn);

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
    const { inst } = this, { store } = inst, { count, lookTouched, placed, touched, interpolationAlpha } = store;
    this.makeRoom();
    const { kinds } = this, { spheres } = inst;

    if (store.clock !== this.seen) {
      for (let slot = 0; slot < count; slot++) {
        if (lookTouched[slot] <= this.seen || !(store.rows[slot * STRIDE + F_FLAGS] & FLAG_VISIBLE)) continue;
        const meta = store.meta[slot];
        if (meta?.text && !meta.text.drawn) measureText(inst, slot, meta, meta.text);
      }
    }

    const { textures, shaders, msdfFonts, meshChanges } = inst, changes = textures.changes + shaders.changes + msdfFonts.changes + meshChanges;
    const { seen } = this, { clock } = store, again = changes !== this.changes, turned = interpolationAlpha !== this.alpha;
    if (clock === seen && !again && !(turned && this.all & MOVING) && !(this.all & LIVE)) return;
    if (again) this.version++;
    this.findFresh();
    this.all = 0;
    for (let slot = 0; slot < count; slot++) {
      const was = kinds[slot], solid = this.solidIds[slot], isPlaced = placed[slot] > seen;
      const looked = again || lookTouched[slot] > seen || (isPlaced && (was & DRAWN) !== 0 && (was & FORM) !== findForm(store.rows, slot * STRIDE));
      let kind = looked ? this.findKind(slot, store.meta[slot]) : was;
      if (looked) this.outlines = null;
      if (isPlaced) kind = store.isBetween(slot) ? kind | MOVING : kind & ~MOVING;
      if (!(kind & DRAWN)) kind &= LIGHT | OUTLINED;
      if ((was ^ kind) & LIGHT) inst.lightsDirty = true;
      kinds[slot] = kind;
      this.all |= kind;
      if (!(kind & DRAWN)) {
        if (casts(was)) this.spoil(spheres, slot);
        if (was & DRAWN) spheres[slot * 4 + 3] = -Infinity;
        continue;
      }
      const moves = isPlaced || (turned && (kind & MOVING) !== 0), watched = this.fresh.length > 0 && (casts(was) || casts(kind));
      if (watched) for (let k = 0; k < 4; k++) _before[k] = spheres[slot * 4 + k];
      const differs = (moves || looked || (kind & POSED) !== 0) && placeSphere(inst, slot, (kind & ANYWHERE) !== 0);
      if (!watched || !(
        differs || moves || casts(was) !== casts(kind) || solid !== this.solidIds[slot] || kind & LIVE || (kind & CUT && touched[slot] > seen)
      )) continue;
      if (casts(was)) this.spoil(_before, 0);
      if (casts(kind)) this.spoil(spheres, slot);
    }
    for (let slot = count; slot < this.count; slot++) {
      if (casts(kinds[slot])) this.spoil(spheres, slot);
      if (kinds[slot] & LIGHT) inst.lightsDirty = true;
      kinds[slot] = this.forget(slot);
      this.outlines = null;
    }
    this.seen = clock;
    this.count = count;
    this.alpha = interpolationAlpha;
    this.changes = changes;
  }

  /** Have a slot be drawn as nothing. */
  private forget(slot: number): 0 {
    this.looks.drop(this.numbers[slot]);
    this.solids.drop(this.solidIds[slot]);
    this.numbers[slot] = this.solidIds[slot] = 0;
    return 0;
  }

  /** Find what kind of thing a slot has now, and what it looks like. */
  private findKind(slot: number, meta: EntityMeta | null): number {
    const { inst } = this, { gl, store, textures, shaders, gone } = inst, { rows } = store, b = slot * STRIDE;
    const isVisible = (rows[b + F_FLAGS] & FLAG_VISIBLE) !== 0;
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
      this.limits[slot] = meta.drawDistance;
    } else gone[slot] = 0;
    if (meta.billboard) kind |= FACES;
    if (meta.anim) kind |= ANIMATED;
    if (meta.vertices || meta.text?.msdf) kind |= ANYWHERE;
    if (meta.text?.msdf) {
      this.forget(slot);
      return kind | TEXT;
    }
    const entry = store.findMesh(slot), mesh = meta.meshId ? meshOf(inst, slot) : undefined;
    if (entry?.skin) kind |= POSED;
    if (meta.meshId && !mesh) {
      this.forget(slot);
      return kind | MISSING;
    }
    if (mesh?.skin) kind |= BENDS;
    if ((entry?.gpu as GpuMesh | undefined)?.versions) kind |= LEVELS;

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

    const geometry = mesh ? undefined : entityGeometry(meta, rows[b + F_SZ]);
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
    const { limits, inst: { spheres, distanceScale } } = this, s = slot * 4, dx = spheres[s] - x, dy = spheres[s + 1] - y, dz = spheres[s + 2] - z;
    const away = Math.sqrt(dx * dx + dy * dy + dz * dz);
    return Math.min(Math.max((away / (limits[slot] * distanceScale * zoom) - 1 + FADE) / FADE, 0), 1);
  }

  /** Settle what depends on all of the cameras of a frame, once `eyes` has them: what is too far from every one, which version of a mesh does, and the bones of what bends. */
  settle(): void {
    // The pictures of cameras may be new
    this.update();
    const { inst, kinds } = this, { store, eyes, spheres, gone, bones } = inst;
    if (!(this.all & (FAR | LEVELS | BENDS))) return;
    this.findFresh();
    if (this.all & FAR) {
      const only = eyes.length === 1 ? eyes[0] : null;
      for (let slot = 0; slot < store.count; slot++) {
        const was = kinds[slot];
        if (!(was & FAR)) continue;
        // For a single camera, what is gone for it is known from here on
        const isBeyond = only ? (gone[slot] = this.findGone(slot, only)) === 1 : eyes.every(eye => this.findGone(slot, eye) === 1);
        kinds[slot] = isBeyond ? was | BEYOND : was & ~BEYOND;
        if (casts(was) !== casts(kinds[slot])) this.spoil(spheres, slot);
      }
    }
    if (this.all & LEVELS) this.settleLevels();
    if (!(this.all & BENDS)) return;
    const bent: [slot: number, skin: EntrySkin | undefined][] = [], before: number[] = [];
    for (let slot = 0; slot < store.count; slot++) {
      if ((kinds[slot] & (BENDS | BEYOND)) !== BENDS) continue;
      bent.push([slot, this.looks.list[this.numbers[slot]]?.mesh?.skin]);
      before.push(bones.versions[slot]);
    }
    bones.fill(store, bent);
    bent.forEach(([slot], i) => {
      if (casts(kinds[slot]) && bones.versions[slot] !== before[i]) this.spoil(spheres, slot);
    });
  }

  private settleLevels(): void {
    const { inst, kinds } = this, { store, spheres } = inst;
    const picked: NonNullable<GpuMesh["versions"]>[] = [];
    for (let slot = 0; slot < store.count; slot++) {
      if ((kinds[slot] & (LEVELS | BEYOND)) !== LEVELS) continue;
      const versions = (store.findMesh(slot)?.gpu as GpuMesh | undefined)?.versions;
      if (versions && pickLevel(inst, slot, versions)) picked.push(versions);
    }
    picked.forEach(settleVersions);
    for (let slot = 0; slot < store.count; slot++) {
      if (!(kinds[slot] & LEVELS) || this.looks.list[this.numbers[slot]]?.mesh === meshOf(inst, slot)) continue;
      kinds[slot] = this.findKind(slot, store.meta[slot]);
      this.all |= kinds[slot];
      if (casts(kinds[slot])) this.spoil(spheres, slot);
    }
  }

  /** Have the shadows of what faces the camera drawn again when it faces another way. */
  turn(): void {
    const { inst: { rowTable: { facing }, store, spheres }, faced, kinds } = this;
    if (!(this.all & FACES) || faced.every((x, i) => x === facing[i])) return;
    faced.set(facing.subarray(0, 7));
    this.findFresh();
    for (let slot = 0; slot < store.count; slot++) if (kinds[slot] & FACES && casts(kinds[slot])) this.spoil(spheres, slot);
  }

  /** Find what the camera whose matrices are set sees, and how far along the view that is. */
  findInView(): void {
    const { inst, kinds } = this, { store, spheres, distances, gone, camera, eyes } = inst, eye = eyes.length === 1 ? null : eyeOf(camera, inst.vpHeight);
    const planes = viewPlanes(mat4Multiply(_projM, _viewM)), x = _viewM[2], y = _viewM[6], z = _viewM[10], back = _viewM[14];
    for (let slot = 0, s = 0; slot < store.count; slot++, s += 4) {
      const kind = kinds[slot];
      if (eye && kind & FAR) gone[slot] = this.findGone(slot, eye);
      distances[slot] = Infinity;
      if ((kind & (DRAWN | ONLY_SHADOW | BEYOND)) !== DRAWN || gone[slot] === 1 || !inSight(spheres, slot, planes)) continue;
      if (kind & MISSING) this.tellMissing(store.meta[slot]);
      else distances[slot] = -(x * spheres[s] + y * spheres[s + 1] + z * spheres[s + 2] + back);
    }
  }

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
    const { kinds, inst: { spheres, store: { count } } } = this;
    let found = 0;
    for (let slot = 0; slot < count; slot++) if (casts(kinds[slot]) && inSight(spheres, slot, planes)) into[found++] = slot;
    return found;
  }
}
