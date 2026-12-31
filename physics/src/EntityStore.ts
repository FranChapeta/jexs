/**
 * Struct-of-arrays entity storage.
 *
 * An entity is a row of 32-bit numbers in `rows`, laid out for a renderer to hand to the card as they
 * are: 7 texels of 4 numbers. What only physics reads is in `motion`, in 64 bits. What isn't a number
 * (id, type, group, mask, vertices) is in `meta`.
 *
 * A row has where its entity is in the world, attached to another or not. What an attached one has as
 * its own, from what it is attached to, is in `locals`, and `place` works out its row from that.
 *
 * Whoever writes to a row tells: `place` after its place, size or rotation, `touch` after a flag, a color
 * or the part of a picture, and `touchLook` after anything in `meta` that is drawn. What isn't told isn't
 * drawn, nor met by what moves.
 *
 * Removal moves the last entity to the slot of the one that goes, so slots are always without gaps.
 */

import type { Playing } from "./animate.js";
import type { Bounds, Collider, MeshEntry, ModelBody, Motion, Part } from "./Mesh.js";
import type { Constraint } from "./constraints.js";
import { rotateInto } from "./quat.js";
import { SlotLists } from "./SlotLists.js";

// ─── What a row has ──────────────────────────────────────────────────────────

export const STRIDE = 28;

export const F_TX = 0, F_TY = 1, F_TZ = 2;             // place
export const F_FLAGS = 3;
export const F_QX = 4, F_QY = 5, F_QZ = 6, F_QW = 7;   // rotation, as a quaternion
export const F_SX = 8, F_SY = 9, F_SZ = 10;            // size
export const F_OPACITY = 11;
export const F_CR = 12, F_CG = 13, F_CB = 14, F_CA = 15;
export const F_U = 16, F_V = 17, F_UW = 18, F_UH = 19; // the part of its picture it shows
export const F_PX = 20, F_PY = 21, F_PZ = 22;          // its place a step before
/** Where the bones of its mesh start in the table of a renderer. */
export const F_BONE = 23;
export const F_PQX = 24;                               // its rotation a step before

/** How far what was a step before is from what is now. */
const BEFORE = F_PX;

/** Numbers an entity has in `locals`: its own place, rotation and size, where a row has them. */
export const LOCAL = 12;
/** How many of the changes a store was told of last it keeps the slots of. */
const LOG = 16384;

// ─── What only physics reads ─────────────────────────────────────────────────

export const MOTION = 26;

export const M_VX = 0, M_VY = 1, M_VZ = 2;
export const M_AX = 3, M_AY = 4, M_AZ = 5;
/** How fast it turns about x, y and z, in radians a second. */
export const M_WX = 6, M_WY = 7, M_WZ = 8;
export const M_MASS = 9, M_INV_MASS = 10, M_RESTITUTION = 11, M_FRICTION = 12, M_DAMPING = 13;
export const M_MOVE_X = 14, M_MOVE_Y = 15;
/** The group of touching bodies it fell asleep with, which wake together. */
export const M_ISLAND = 16;
/** How much it moved of late, which sleep goes by. */
export const M_STIR = 17;
export const M_MOVE_Z = 18;
/** How high it steps up, or 0 if it doesn't walk, and how steep the ground it stands on may be, in degrees. */
export const M_STEP = 19, M_SLOPE = 20;
/** One more than the slot it stands on, or 0, and how fast that takes it along. */
export const M_STAND = 21, M_CARRY = 22;
/** How much there is of a trigger in as much room as 1 along each axis, for what is in it to float on. */
export const M_DENSITY = 25;

// ─── Flags ───────────────────────────────────────────────────────────────────

/** It is drawn: neither it nor one it is attached to is hidden. */
export const FLAG_VISIBLE = 1;
export const FLAG_PHYSICS = 2;
export const FLAG_FIXED = 4;
export const FLAG_POOLED = 8;
export const FLAG_SLEEPING = 16;
export const FLAG_TRIGGER = 32;
export const FLAG_CCD = 64;
export const FLAG_PINNED = 128;
export const FLAG_FIXED_ROTATION = 256;
/** It is hidden itself, by its own `visible`. */
export const FLAG_HIDDEN = 512;
/** It turns about its place and not about its center: a mesh turns about the origin it was modeled around, and a pivot about its own point. */
export const FLAG_ORIGIN = 1024;
export const FLAG_EMISSIVE = 2048;
export const FLAG_BILLBOARD = 4096;

/** Name to where a row has it, or `locals` for one that is attached. */
export const FIELD_OFFSETS: Record<string, number> = {
  tx: F_TX, ty: F_TY, tz: F_TZ,
  sx: F_SX, sy: F_SY, sz: F_SZ,
  qx: F_QX, qy: F_QY, qz: F_QZ, qw: F_QW,
  u: F_U, v: F_V, uW: F_UW, uH: F_UH,
  opacity: F_OPACITY,
};

/** Name to where `motion` has it. */
export const MOTION_OFFSETS: Record<string, number> = {
  vx: M_VX, vy: M_VY, vz: M_VZ,
  ax: M_AX, ay: M_AY, az: M_AZ,
  mass: M_MASS, invMass: M_INV_MASS,
  restitution: M_RESTITUTION, friction: M_FRICTION, damping: M_DAMPING,
};

/** What of a body a model may say and an entity too, each a bit of its `given`. */
export const GIVEN = { mass: 1, friction: 2, restitution: 4 } as const;

// ─── Metadata side table ─────────────────────────────────────────────────────

/** Every entity shape the store and the renderers understand. `EntityType`
 *  derives from it and EntityNode's `entityAdd` enum spreads it. */
export const ENTITY_TYPES = [
  "quad", "triangle", "points", "circle", "line", "line-strip",
  "sphere", "cylinder", "capsule", "cone", "light", "ramp", "pivot", "mesh",
] as const;

export type EntityType = (typeof ENTITY_TYPES)[number];

/** Blend modes a renderer may apply to an entity. */
export const BLEND_MODES = ["normal", "additive", "multiply", "screen"] as const;

export type BlendMode = (typeof BLEND_MODES)[number];

export interface OutlineLook {
  color: number[];
  /** In pixels of the page. */
  width: number;
  /** `false` for one that is seen through what is in front of it. */
  depthTest: boolean;
}

export interface EntityMeta {
  id: string;
  type: EntityType;
  group: string;
  /** The groups it collides with: all if left out. */
  mask?: string[];
  vertices?: number[];
  /** Reference into `EntityStore.meshes` (registered via MeshNode `meshRegister`). */
  meshId?: string | null;
  /** The entity whose bones its mesh follows, when they aren't its own. */
  skeleton?: string;
  /** What it has from its mesh as entities attached to it, see `fitParts`. */
  parts?: Part[];
  /** Whether its mesh is only made of those: it isn't drawn itself. */
  model?: boolean;
  /** The entity it is a part of. */
  owner?: string;
  /** What it is of a model that says how it collides, and whether it moves by itself. */
  collider?: Collider;
  motion?: Motion;
  /** Which of `GIVEN` it was given itself, which count for more than what its model says. */
  given: number;
  /** How the model it was last fitted to collides. */
  fitted?: ModelBody;
  /** The animation of its mesh that moves its parts, see `setAnimation`. */
  animation?: Playing;
  textureName?: string;
  normalMap?: string;
  normalScale?: number;
  /** What of its picture is less solid than this isn't there in 3D, and the rest is solid. As its mesh's material says when absent. */
  alphaCutoff?: number;
  /** Whether the back of its triangles is drawn too in 3D. As its mesh's material says when absent. */
  doubleSided?: boolean;
  lineWidth?: number;
  shader?: string;
  blend?: BlendMode;
  borderRadius?: number;
  emissive?: boolean;
  /** Whether it casts a shadow in 3D, `"only"` for one that isn't drawn itself. When absent, it does unless `emissive`. */
  castShadow?: boolean | "only";
  billboard?: boolean;
  /** `false` for one that nothing else in a 3D scene hides. */
  depthTest?: boolean;
  /** How much farther from the camera it counts as in 3D for what hides what, or nearer when it is under 0. */
  depthBias?: number;
  /** How far from the camera it is still drawn in 3D: so far, or this many times the radius of the ball around it, but at least so far. When absent, at any distance. */
  drawDistance?: number | { times: number; least?: number };
  /** The line around it in 3D, `false` for none even if what it is attached to has one. When absent, it is part of that. */
  outline?: OutlineLook | false;
  /** What the renderer reads for `type: "light"`. */
  directional?: boolean;
  shadow?: Record<string, unknown>;
  radius?: number;
  coneAngle?: number;
  dirX?: number;
  dirY?: number;
  dirZ?: number;
  /** The id of what it is attached to, be that there or not. `EntityStore.parents` has the slot. */
  parent?: string;
  custom: Record<string, unknown>;
  anim?: {
    frames: [number, number, number, number][];
    fps: number;
    loop: boolean;
    current: number;
    elapsed: number;
  };
  /** Another object each time any of it changes. */
  text?: {
    content: string;
    font: string;
    fill: string;
    /** Set when `font` names a registered MSDF font: render via the GL MSDF path
     *  (per frame, crisp at any scale) instead of a one-shot canvas texture. */
    msdf?: { font: string; size: number };
    /** Whether a renderer has made its picture. */
    drawn?: boolean;
  };
}

// ─── EntityStore ─────────────────────────────────────────────────────────────

const INITIAL_CAPACITY = 64;

// ─── Packed collision metadata ───────────────────────────────────────────────
// Collision filtering and shape dispatch read per-slot typed arrays, not the
// `meta` objects, so a worker can step the bodies from their numbers alone.

/** Shape enum packed per slot for narrowphase dispatch. */
export const SHAPE_RECT = 0;
export const SHAPE_CIRCLE = 1;
export const SHAPE_RAMP = 2;
export const SHAPE_MESH = 3;
export const SHAPE_SPHERE = 4;
export const SHAPE_CONE = 5;
export const SHAPE_CAPSULE = 6;
/** A body that is only made of others. */
export const SHAPE_NONE = 7;

/** What a node of a model is to physics, by which many entities may be the same: a shape within these bounds, and what is known of its mass. */
export interface Shape {
  type: number;
  bounds: Bounds;
  /** Whether it stands along y, where the shapes of entities stand along z. */
  alongY: boolean;
  /** The mesh whose triangles it is, or -1. */
  mesh: number;
  center?: Motion["center"];
  /** How hard it is to turn, for each unit of its mass, as `Motion` has it. */
  inertia?: Motion["inertia"];
  inertiaTurn?: Motion["inertiaTurn"];
}

const COLLIDER_SHAPES: Record<Collider["shape"], number> = {
  box: SHAPE_RECT, sphere: SHAPE_SPHERE, cylinder: SHAPE_CIRCLE, capsule: SHAPE_CAPSULE, cone: SHAPE_CONE, mesh: SHAPE_MESH,
};
const NOWHERE: Bounds = { min: [0, 0, 0], max: [0, 0, 0] };

/** Max distinct groups that bodies are in or have in their mask: each is one bit of a 32-bit mask. */
export const MAX_GROUPS = 32;

/** Reallocate a typed array to a new length, copying contents. */
function regrow<T extends { set(src: T): void }>(view: T, len: number, Ctor: new (n: number) => T): T {
  const next = new Ctor(len);
  next.set(view);
  return next;
}

/** Meshes by their id, which count how often one was added, replaced or removed. */
export class MeshMap extends Map<string, MeshEntry> {
  changes = 0;

  override set(id: string, entry: MeshEntry): this {
    this.changes++;
    return super.set(id, entry);
  }

  override delete(id: string): boolean {
    this.changes++;
    return super.delete(id);
  }
}

export class EntityStore {
  /** What each entity is, `STRIDE` numbers for every slot, see above. */
  rows = new Float32Array(0);
  /** What an attached entity has as its own, `LOCAL` numbers for every slot. Those of one that isn't attached mean nothing. */
  locals = new Float32Array(0);
  /** What only physics reads, `MOTION` numbers for every slot. */
  motion = new Float64Array(0);
  /** How long each entity has been at rest, as `sleepAtRest` counts it. */
  restTime = new Uint16Array(0);

  /** The slot of what each is attached to, or -1. */
  parents = new Int32Array(0);
  /** The first that is attached to each, and the next one attached to the same as it, or -1. */
  private firstChild = new Int32Array(0);
  private nextSibling = new Int32Array(0);

  /** Counts what was told, and what it was when each slot last had its row changed, its place, rotation or size, and its look. */
  clock = 0;
  touched = new Float64Array(0);
  placed = new Float64Array(0);
  lookTouched = new Float64Array(0);
  /** The slots it was told of last, each at what the clock was before that, modulo `LOG`, and from which time on they are all there. */
  private readonly log = new Int32Array(LOG);
  private logFrom = 0;
  /** Whether anything is elsewhere than a step before, so is drawn on its way. */
  between = false;
  /** Those that were placed since the last `snapshotPlaces`, once each, or null for any that may have been. */
  private displaced: number[] | null = null;
  private isDisplaced = new Uint8Array(0);
  /** Those a step goes by while it is under way, by their slot: see `carry`. */
  private carries = new Uint8Array(0);

  meta: (EntityMeta | null)[] = [];
  idToSlot: Map<string, number> = new Map();
  /** The slots of each group and of each type, see `findSlots`. */
  private readonly byGroup = new SlotLists();
  private readonly byType = new SlotLists();
  /** The ids of those that are to be attached to one that isn't there, by its id. */
  private readonly waiting = new Map<string, Set<string>>();
  count = 0;
  capacity = 0;
  width = 0;
  height = 0;
  virtualWidth = 0;
  virtualHeight = 0;
  /** The name the store is registered under: `entityInit`'s value, or the canvas selector `glInit` drew into. */
  name = "";
  /** Called after entity mutations. Set by renderer (e.g. GlNode). */
  onChange: (() => void) | null = null;
  /** Called after physics steps the store, whether that moves anything or not. Set by renderer (e.g. GlNode). */
  onStep: (() => void) | null = null;
  /** Called when a mesh in `meshes` goes, with the one that takes its place if any does. */
  onMeshReplaced: ((entry: MeshEntry | null, old: MeshEntry) => void) | null = null;
  /** Set by a renderer that draws the store in 3D before anything is in it, where a child is scaled by a flat parent too. */
  drawn3d = false;
  /** Entity pool free lists keyed by type (e.g. "quad", "circle"). Opt-in via `pooled: true`. */
  pool: Map<string, number[]> = new Map();
  static readonly POOL_MAX_PER_TYPE = 50;

  /**
   * Registered meshes (from GLB/GLTF imports). Keyed by mesh id.
   * Each entry holds whatever is needed by its consumers: GPU upload (`gpu`) for
   * rendering, BVH + positions/indices for collision. Populated via MeshNode `meshRegister`.
   */
  readonly meshes = new MeshMap();

  /** Those whose animation has something to do, see `playAnimations`. */
  playing = new Set<EntityMeta>();

  /** The bodies that have stood on something, whose `M_STAND` a removal has to see to. */
  stood = new Set<EntityMeta>();

  /** The most frames in a second that are taken, of those a screen shows, or 0 for all: see `takesFrame`. */
  maxFps = 0;
  private lastTaken = 0;
  private lastAsked = -1;
  private isTaken = true;

  /** Interpolation alpha [0..1] for drawing between the place a step before and the one now. */
  interpolationAlpha = 1;
  /** Entities marked for deferred removal (flushed after physics step). */
  deferredRemovals: string[] = [];
  /** When true, remove() defers instead of executing immediately. */
  deferringRemovals = false;

  /** Whether a `PhysicsNode` steps it on a worker. */
  threaded = false;
  /** The boxes of what has changed, or gone, since a worker was given the bodies to step. None are kept while it has none. */
  disturbed: Float64Array[] | null = null;

  // ── Packed collision metadata (one element per slot) ──
  /** Interned group id per slot (0..MAX_GROUPS-1). Means nothing for one without physics. */
  groupId = new Int32Array(0);
  /** 32-bit bitset of allowed groups per slot (`1<<groupId` of each mask entry). 0 for one without physics. */
  maskBits = new Int32Array(0);
  /** SHAPE_* enum per slot. */
  shapeType = new Uint8Array(0);
  /** Interned mesh id per slot, -1 if none (for mesh-collision dispatch). */
  meshIndex = new Int32Array(0);
  /** Which of `shapes` each is, or -1 for one that collides as what it is itself. */
  shapeIndex = new Int32Array(0);
  shapes: Shape[] = [];
  private readonly shapeNames = new Map<string, number>();
  /** What holds bodies to each other. */
  joints: Constraint[] = [];
  /** The id each `meshIndex` stands for. */
  readonly meshNames: string[] = [];
  private _groupIds = new Map<string, number>();
  private _meshIds = new Map<string, number>();

  constructor(capacity = INITIAL_CAPACITY) {
    this.grow(capacity);
  }

  /** Intern a group string into a stable 0-based id (one bit of the mask). */
  private internGroup(group: string): number {
    let id = this._groupIds.get(group);
    if (id === undefined) {
      id = this._groupIds.size;
      if (id >= MAX_GROUPS) throw new Error(`EntityStore: exceeded ${MAX_GROUPS} collision groups`);
      this._groupIds.set(group, id);
    }
    return id;
  }

  /** Intern a mesh id string into a stable 0-based index. */
  private internMesh(meshId: string): number {
    let idx = this._meshIds.get(meshId);
    if (idx === undefined) this._meshIds.set(meshId, idx = this.meshNames.push(meshId) - 1);
    return idx;
  }

  /** The mesh of a slot, if it has one and that is registered. */
  findMesh(slot: number): MeshEntry | undefined {
    const index = this.meshIndex[slot];
    return index === -1 ? undefined : this.meshes.get(this.meshNames[index]);
  }

  /** The mesh a slot collides as the triangles of. */
  findTriangles(slot: number): MeshEntry | undefined {
    const index = this.shapeIndex[slot];
    return index === -1 ? this.findMesh(slot) : this.meshes.get(this.meshNames[this.shapes[index].mesh]);
  }

  /** Whether a body is part of a model that says how it collides, so that what it weighs is all of it. */
  isModelled(slot: number): boolean {
    return this.shapeIndex[slot] !== -1;
  }

  /** Intern what a node of a model is to physics. */
  private internShape(collider: Collider | undefined, motion: Motion | undefined): number {
    const { mass = 1, center, inertia, inertiaTurn } = motion ?? {}, name = JSON.stringify([collider?.shape, collider?.size, collider?.mesh, mass, center, inertia, inertiaTurn]);
    let index = this.shapeNames.get(name);
    if (index !== undefined) return index;
    const [x, y, z] = collider?.size ?? [0, 0, 0], type = collider ? COLLIDER_SHAPES[collider.shape] : SHAPE_NONE;
    index = this.shapes.push({
      type, center, inertiaTurn, alongY: type === SHAPE_CIRCLE || type === SHAPE_CAPSULE || type === SHAPE_CONE,
      bounds: collider?.size ? { min: [-x / 2, -y / 2, -z / 2], max: [x / 2, y / 2, z / 2] } : NOWHERE,
      mesh: collider?.mesh === undefined ? -1 : this.internMesh(collider.mesh),
      inertia: inertia && [inertia[0] / mass, inertia[1] / mass, inertia[2] / mass],
    }) - 1;
    this.shapeNames.set(name, index);
    return index;
  }

  /**
   * Refresh a slot's packed collision arrays from its `meta` (group/mask/type/
   * meshId), and what `findSlots` finds it by. Call after `add()` and whenever
   * any of those fields change, or it gets `FLAG_PHYSICS`.
   */
  repackCollision(slot: number): void {
    const m = this.meta[slot];
    if (!m) return;
    this.list(slot);
    // Only bodies collide, so the groups of others don't count toward the most there can be
    const isBody = (this.rows[slot * STRIDE + F_FLAGS] & FLAG_PHYSICS) !== 0;
    // A part is in the group of what it is a part of, unless its model says otherwise
    const of = m.owner === undefined ? m : this.meta[this.slot(m.owner)] ?? m, { group = of.group, mask = of.mask } = m.collider ?? (m.motion ? {} : m);
    this.groupId[slot] = isBody ? this.internGroup(group) : 0;
    let bits = isBody && !mask ? -1 : 0;
    if (isBody && mask) for (const g of mask) bits |= 1 << this.internGroup(g);
    this.maskBits[slot] = bits;
    // Only `type: "mesh"` collides as its triangles: another shape drawn as a mesh is as big as it, and much cheaper
    this.shapeType[slot] =
      m.type === "circle" || m.type === "cylinder" ? SHAPE_CIRCLE :
      m.type === "sphere" ? SHAPE_SPHERE :
      m.type === "capsule" ? SHAPE_CAPSULE :
      m.type === "triangle" || m.type === "cone" ? SHAPE_CONE :
      m.type === "ramp" ? SHAPE_RAMP :
      (m.type === "mesh" && m.meshId) ? SHAPE_MESH : SHAPE_RECT;
    this.meshIndex[slot] = m.meshId ? this.internMesh(m.meshId) : -1;
    const modelled = m.collider !== undefined || m.motion !== undefined;
    this.shapeIndex[slot] = modelled ? this.internShape(m.collider, m.motion) : -1;
    if (modelled) this.shapeType[slot] = this.shapes[this.shapeIndex[slot]].type;
    const triangles = isBody && this.shapeType[slot] === SHAPE_MESH ? this.findTriangles(slot) : undefined;
    if (triangles) triangles.solid = true;
    this.touchBelow(slot);
    this.touchLook(slot);
  }

  // ── Telling what changed ──

  /** Tell that a row has other numbers. */
  touch(slot: number): void {
    this.touched[slot] = this.tell(slot);
  }

  /** Tell of an entity and all that is attached to it, which goes by whether that moves. */
  private touchBelow(slot: number): void {
    this.touch(slot);
    for (let i = this.firstChild[slot]; i !== -1; i = this.nextSibling[i]) this.touchBelow(i);
  }

  /** Count that something of a slot changed. Returns what the clock is then. */
  private tell(slot: number): number {
    this.log[this.clock % LOG] = slot;
    return ++this.clock;
  }

  /** The slots told of since the clock was `since`, any of them maybe more than once, or null if that is too long ago to know, or more than going through all takes. */
  findTouched(since: number): Int32Array | null {
    const { log, clock } = this, from = since % LOG, to = clock % LOG;
    if (since < this.logFrom || clock - since >= LOG || clock - since > this.count) return null;
    if (from <= to) return log.subarray(from, to);
    const found = new Int32Array(clock - since);
    found.set(log.subarray(from));
    found.set(log.subarray(0, to), LOG - from);
    return found;
  }

  private touchPlace(slot: number): void {
    this.placed[slot] = this.touched[slot] = this.tell(slot);
    this.noteDisplaced(slot);
  }

  private noteDisplaced(slot: number): void {
    if (this.displaced === null || this.isDisplaced[slot]) return;
    this.isDisplaced[slot] = 1;
    this.displaced.push(slot);
  }

  /** Tell that a slot has another entity, or none. */
  private touchAll(slot: number): void {
    this.placed[slot] = this.lookTouched[slot] = this.touched[slot] = this.tell(slot);
    this.noteDisplaced(slot);
  }

  /** Tell that what is drawn for an entity may be another shape, picture or kind of it. */
  touchLook(slot: number): void {
    const meta = this.meta[slot], at = slot * STRIDE + F_FLAGS;
    this.lookTouched[slot] = this.touched[slot] = this.tell(slot);
    if (!meta) return;
    const flags = this.rows[at], origin = meta.meshId || meta.type === "pivot" ? FLAG_ORIGIN : 0;
    this.rows[at] = flags & ~(FLAG_ORIGIN | FLAG_EMISSIVE | FLAG_BILLBOARD) | origin
      | (meta.emissive ? FLAG_EMISSIVE : 0) | (meta.billboard ? FLAG_BILLBOARD : 0);
    if ((flags & FLAG_ORIGIN) !== origin && (this.parents[slot] !== -1 || this.firstChild[slot] !== -1)) this.place(slot);
  }

  /** Set up a slot for a new entity: a new one, or with `pooled` a released one of its type if there is any. Returns the slot index. */
  add(
    id: string,
    type: EntityMeta["type"],
    group: string,
    mask: string[] | undefined,
    vertices: number[] | undefined,
    numerics: {
      translation?: [number, number, number];
      scale?: [number, number, number];
      rotation?: [number, number, number, number]; // quaternion [qx,qy,qz,qw]
      /** `[r, g, b, a]`, alpha 1 if left out. */
      color?: number[];
      vx?: number; vy?: number; vz?: number;
      ax?: number; ay?: number; az?: number;
      mass?: number; restitution?: number; friction?: number; damping?: number;
      moveX?: number | null; moveY?: number | null; moveZ?: number | null;
      stepHeight?: number; maxSlope?: number; density?: number;
      /** How fast it turns, in degrees a second. */
      spinX?: number; spinY?: number; spinZ?: number;
      visible?: boolean; physics?: boolean; fixed?: boolean; pinned?: boolean;
      trigger?: boolean; ccd?: boolean; fixedRotation?: boolean;
      uv?: [number, number, number, number];
    },
    pooled = false,
  ): number {
    this.renameRemoved(id);
    const reused = pooled ? this.pool.get(type)?.pop() : undefined;
    if (reused === undefined && this.count >= this.capacity) this.grow(this.capacity * 2);

    const slot = reused ?? this.count++;
    const d = this.rows, b = slot * STRIDE, m = this.motion, v = slot * MOTION;
    d.fill(0, b, b + STRIDE);
    m.fill(0, v, v + MOTION);

    d.set(numerics.translation ?? [0, 0, 0], b + F_TX);
    d.set(numerics.scale ?? [1, 1, 1], b + F_SX);
    d.set(numerics.rotation ?? [0, 0, 0, 1], b + F_QX);
    this.parents[slot] = this.firstChild[slot] = this.nextSibling[slot] = -1;
    this.settle(slot, true);

    const c = numerics.color ?? [1, 1, 1, 1];
    d[b + F_CR] = c[0]; d[b + F_CG] = c[1];
    d[b + F_CB] = c[2]; d[b + F_CA] = c[3] ?? 1;
    d.set(numerics.uv ?? [0, 0, 1, 1], b + F_U);
    d[b + F_OPACITY] = 1;

    m[v + M_VX] = numerics.vx ?? 0;
    m[v + M_VY] = numerics.vy ?? 0;
    m[v + M_VZ] = numerics.vz ?? 0;
    m[v + M_AX] = numerics.ax ?? 0;
    m[v + M_AY] = numerics.ay ?? 0;
    m[v + M_AZ] = numerics.az ?? 0;
    m[v + M_WX] = (numerics.spinX ?? 0) * Math.PI / 180;
    m[v + M_WY] = (numerics.spinY ?? 0) * Math.PI / 180;
    m[v + M_WZ] = (numerics.spinZ ?? 0) * Math.PI / 180;

    m[v + M_MASS] = numerics.mass ?? 1;
    m[v + M_RESTITUTION] = numerics.restitution ?? 0;
    m[v + M_FRICTION] = numerics.friction ?? 0.6;
    m[v + M_DAMPING] = numerics.damping ?? -1;

    m[v + M_MOVE_X] = numerics.moveX ?? NaN;
    m[v + M_MOVE_Y] = numerics.moveY ?? NaN;
    m[v + M_MOVE_Z] = numerics.moveZ ?? NaN;
    m[v + M_STEP] = numerics.stepHeight ?? 0;
    m[v + M_SLOPE] = numerics.maxSlope ?? 45;
    m[v + M_DENSITY] = numerics.density ?? 0;

    let flags = numerics.visible === false ? FLAG_HIDDEN : FLAG_VISIBLE;
    if (numerics.physics === true) flags |= FLAG_PHYSICS;
    if (numerics.fixed === true) flags |= FLAG_FIXED;
    if (numerics.trigger === true) flags |= FLAG_TRIGGER;
    if (numerics.ccd === true) flags |= FLAG_CCD;
    if (numerics.pinned === true) flags |= FLAG_PINNED;
    if (numerics.fixedRotation === true) flags |= FLAG_FIXED_ROTATION;
    d[b + F_FLAGS] = flags;
    this.repackMass(slot);
    this.restTime[slot] = 0;

    // With every field from the start, all are laid out alike, which makes them faster to read
    this.meta[slot] = {
      id, type, group, mask, vertices, custom: {},
      parent: undefined, meshId: undefined, skeleton: undefined, parts: undefined, model: undefined, owner: undefined, collider: undefined, motion: undefined, animation: undefined, textureName: undefined, normalMap: undefined, normalScale: undefined, alphaCutoff: undefined,
      lineWidth: undefined, shader: undefined, blend: undefined, borderRadius: undefined, emissive: undefined,
      castShadow: undefined, billboard: undefined, depthTest: undefined, depthBias: undefined, drawDistance: undefined, outline: undefined, anim: undefined, text: undefined,
      directional: undefined, shadow: undefined, radius: undefined, coneAngle: undefined, dirX: undefined, dirY: undefined, dirZ: undefined,
      given: (numerics.mass === undefined ? 0 : GIVEN.mass) | (numerics.friction === undefined ? 0 : GIVEN.friction) | (numerics.restitution === undefined ? 0 : GIVEN.restitution),
      fitted: undefined,
    };
    this.repackCollision(slot);
    this.touchAll(slot);
    this.idToSlot.set(id, slot);

    const waiting = this.waiting.get(id);
    if (waiting) {
      this.waiting.delete(id);
      for (const child of waiting) if (this.meta[this.slot(child)]?.parent === id) this.setParent(child, id);
    }
    return slot;
  }

  /** Give an entity that waits to be removed another id, so that a new one can have its own. */
  private renameRemoved(id: string): void {
    const at = this.deferredRemovals.indexOf(id), slot = this.slot(id), meta = this.meta[slot];
    if (at === -1 || !meta) return;
    const renamed = meta.id = this.deferredRemovals[at] = `${id} (removed ${slot})`;
    this.idToSlot.delete(id);
    this.idToSlot.set(renamed, slot);
    // Its family goes on being its own, not that of the new one
    for (const child of this.findChildren(slot)) this.meta[child]!.parent = renamed;
  }

  /** Flush all deferred removals. Call after physics step completes. */
  flushRemovals(): void {
    this.deferringRemovals = false;
    if (this.deferredRemovals.length === 0) return;
    const ids = this.deferredRemovals.splice(0);
    for (const id of ids) {
      this.remove(id);
    }
    this.onChange?.();
  }

  /** Remove by ID, with all that is attached to it. Defers automatically when inside a physics step. */
  remove(id: string): boolean {
    if (this.slot(id) === -1) return false;
    if (this.deferringRemovals) {
      if (!this.deferredRemovals.includes(id)) this.deferredRemovals.push(id);
      this.listFamily(this.slot(id));
      return true;
    }
    this.removeChildren(id);
    // Looked up only now: removing a child can move this entity to another slot
    const slot = this.slot(id), last = this.count - 1, meta = this.meta[slot];
    this.unlink(slot);
    if (meta) this.playing.delete(meta);
    this.idToSlot.delete(id);
    this.byGroup.drop(slot);
    this.byType.drop(slot);

    // What stood on it stands on nothing, and what stood on the last goes on doing so
    if (meta) this.stood.delete(meta);
    for (const walker of this.stood) {
      const its = this.slot(walker.id), at = its * MOTION + M_STAND;
      if (this.meta[its] !== walker) this.stood.delete(walker);
      else if (this.motion[at] === slot + 1) this.motion[at] = 0;
      else if (this.motion[at] === last + 1) this.motion[at] = slot + 1;
    }
    if (slot !== last) this.moveSlot(last, slot);
    this.meta[last] = null;
    this.count--;
    this.touchAll(last);
    return true;
  }

  /** Have the entity of a slot be at another one, which is free. */
  private moveSlot(from: number, to: number): void {
    for (const [array, size] of [
      [this.rows, STRIDE], [this.locals, LOCAL], [this.motion, MOTION], [this.restTime, 1],
      [this.groupId, 1], [this.maskBits, 1], [this.shapeType, 1], [this.meshIndex, 1], [this.shapeIndex, 1],
    ] as const) array.copyWithin(to * size, from * size, (from + 1) * size);

    const { parents, firstChild, nextSibling } = this, parent = parents[to] = parents[from];
    if (parent !== -1) {
      if (firstChild[parent] === from) firstChild[parent] = to;
      else for (let i = firstChild[parent]; i !== -1; i = nextSibling[i]) if (nextSibling[i] === from) nextSibling[i] = to;
    }
    nextSibling[to] = nextSibling[from];
    firstChild[to] = firstChild[from];
    for (let i = firstChild[to]; i !== -1; i = nextSibling[i]) parents[i] = to;

    this.byGroup.move(from, to);
    this.byType.move(from, to);
    const meta = this.meta[from]!;
    this.meta[to] = meta;
    if (this.rows[to * STRIDE + F_FLAGS] & FLAG_POOLED) {
      // A pooled slot has no entity: its free list is what points at it.
      const freeList = this.pool.get(meta.type)!;
      freeList[freeList.indexOf(from)] = to;
    } else {
      this.idToSlot.set(meta.id, to);
    }

    this.touchAll(to);
  }

  private removeChildren(id: string): void {
    const meta = this.meta[this.slot(id)], parts = meta?.parts;
    if (meta?.motion && this.joints.length > 0) this.joints = this.joints.filter(({ owner }) => owner !== id);
    for (const child of this.findChildren(this.slot(id)).map(slot => this.meta[slot]!.id)) this.remove(child);
    // Those that move by themselves aren't attached to it
    for (const { name, motion } of parts ?? []) if (motion) this.remove(`${id}/${name}`);
  }

  /** Remove by ID, children included, but keep the slot for `add` to reuse. Returns true if there was one. */
  poolRelease(id: string): boolean {
    const meta = this.meta[this.slot(id)];
    if (!meta) return false;

    const type = meta.type;
    let freeList = this.pool.get(type);
    if (!freeList) { freeList = []; this.pool.set(type, freeList); }

    // If pool is full for this type, truly remove
    if (freeList.length >= EntityStore.POOL_MAX_PER_TYPE) {
      this.remove(id);
      return true;
    }

    this.playing.delete(meta);
    this.setParent(id, undefined);
    this.removeChildren(id);

    // Looked up only now: removing a child can move this entity to another slot.
    const slot = this.slot(id);
    this.rows[slot * STRIDE + F_FLAGS] = FLAG_POOLED; // neither drawn nor simulated
    this.touchAll(slot);
    this.idToSlot.delete(id);
    this.byGroup.drop(slot);
    this.byType.drop(slot);
    freeList.push(slot);
    return true;
  }

  /** Clear all entities. */
  clear(): void {
    this.logFrom = ++this.clock;
    this.displaced = null;
    for (const stamps of [this.touched, this.placed, this.lookTouched]) stamps.fill(this.clock);
    this.count = 0;
    this.idToSlot.clear();
    this.byGroup.clear();
    this.byType.clear();
    this.waiting.clear();
    this.pool.clear();
    this.playing.clear();
    this.stood.clear();
    this.joints.length = 0;
    this.deferredRemovals.length = 0;
    this.deferringRemovals = false;
  }

  /** Get slot index by ID, or -1 if not found. */
  slot(id: string): number {
    return this.idToSlot.get(id) ?? -1;
  }

  /**
   * The slots of all entities, or of those of a group, a type, or both, in no order to count on. What waits to be removed
   * is left out. Go through them before anything is added, removed or changes group, as the list changes with it.
   */
  findSlots(group?: string, type?: string): readonly number[] {
    if (group === undefined) {
      if (type !== undefined) return this.byType.find(type);
      const all: number[] = [];
      for (let slot = 0; slot < this.count; slot++) if (this.byGroup.has(slot)) all.push(slot);
      return all;
    }
    const grouped = this.byGroup.find(group);
    if (type === undefined) return grouped;
    const typed = this.byType.find(type);
    return grouped.length < typed.length
      ? grouped.filter(slot => this.meta[slot]!.type === type)
      : typed.filter(slot => this.meta[slot]!.group === group);
  }

  /** Have `findSlots` find an entity by its group and type, unless it waits to be removed, by itself or with what it is attached to. */
  private list(slot: number): void {
    const { id, group, type } = this.meta[slot]!, parent = this.parents[slot];
    if (this.deferredRemovals.includes(id) || (parent !== -1 && !this.byGroup.has(parent))) {
      this.byGroup.drop(slot);
      this.byType.drop(slot);
    } else {
      this.byGroup.put(slot, group);
      this.byType.put(slot, type);
    }
  }

  /** `list` an entity and all that is attached to it. */
  private listFamily(slot: number): void {
    this.list(slot);
    for (const child of this.findChildren(slot)) this.listFamily(child);
  }

  // ── What is attached to what ──

  /** The slots of all that is attached to an entity itself. */
  findChildren(slot: number): number[] {
    const found: number[] = [];
    for (let i = this.firstChild[slot]; i !== -1; i = this.nextSibling[i]) found.push(i);
    return found;
  }

  /** Have the entity of a slot no longer be attached. */
  private unlink(slot: number): void {
    const { parents, firstChild, nextSibling } = this, parent = parents[slot];
    if (parent === -1) return;
    if (firstChild[parent] === slot) firstChild[parent] = nextSibling[slot];
    else for (let i = firstChild[parent]; i !== -1; i = nextSibling[i]) if (nextSibling[i] === slot) nextSibling[i] = nextSibling[slot];
    parents[slot] = nextSibling[slot] = -1;
  }

  private link(slot: number, parent: number): void {
    const { parents, firstChild, nextSibling } = this;
    parents[slot] = parent;
    let last = firstChild[parent];
    if (last === -1) { firstChild[parent] = slot; return; }
    while (nextSibling[last] !== -1) last = nextSibling[last];
    nextSibling[last] = slot;
  }

  /** Have the entities of these arrays, which have room for `capacity`, in place of its own. It can step them, but not add or remove any. */
  adopt(arrays: Pick<EntityStore, "rows" | "locals" | "motion" | "parents" | "groupId" | "maskBits" | "meshIndex" | "shapeIndex" | "restTime" | "shapeType" | "touched">, count: number, capacity: number): void {
    Object.assign(this, arrays, { count });
    this.displaced = null;
    this.logFrom = Infinity;
    if (this.capacity !== capacity) {
      this.isDisplaced = new Uint8Array(capacity);
      this.carries = new Uint8Array(capacity);
      this.firstChild = new Int32Array(capacity);
      this.nextSibling = new Int32Array(capacity);
      this.placed = new Float64Array(capacity);
      this.lookTouched = new Float64Array(capacity);
      this.capacity = capacity;
    }
    this.firstChild.fill(-1);
    this.nextSibling.fill(-1);
    for (let slot = 0; slot < count; slot++) if (this.parents[slot] !== -1) this.link(slot, this.parents[slot]);
  }

  /** Attach an entity to another, or to none. What it has as its own stays, and is from then on from what it is attached to. */
  setParent(childId: string, parentId: string | undefined): void {
    const slot = this.slot(childId), meta = this.meta[slot];
    if (!meta) return;
    const { rows, locals } = this, b = slot * STRIDE, l = slot * LOCAL;
    if (this.parents[slot] === -1) locals.set(rows.subarray(b, b + LOCAL), l);
    this.unlink(slot);
    meta.parent = parentId;

    let parent = parentId ? this.slot(parentId) : -1;
    // Nothing is attached to what is attached to it
    for (let i = parent; i !== -1; i = this.parents[i]) if (i === slot) parent = -1;
    if (parent !== -1) this.link(slot, parent);
    else {
      for (const at of [F_TX, F_TY, F_TZ, F_QX, F_QY, F_QZ, F_QW, F_SX, F_SY, F_SZ]) rows[b + at] = locals[l + at];
      if (parentId && this.slot(parentId) === -1) {
        const waiting = this.waiting.get(parentId);
        if (waiting) waiting.add(childId);
        else this.waiting.set(parentId, new Set([childId]));
      }
    }
    // From something that waits to be removed, or to it
    if (this.deferredRemovals.length > 0) this.listFamily(slot);
    // An outline goes around all that is attached
    this.touchLook(slot);
    this.place(slot);
    this.settle(slot, true);
    this.updateVisible(slot);
  }

  /** The array with what an entity has as its own of its place, rotation and size, at the offsets of a row from `ownBase` on. */
  ownNumbers(slot: number): Float32Array {
    return this.parents[slot] === -1 ? this.rows : this.locals;
  }

  ownBase(slot: number): number {
    return this.parents[slot] === -1 ? slot * STRIDE : slot * LOCAL;
  }

  /**
   * Take in that what an entity has as its own of its place, rotation or size was written: work out where it and all
   * that is attached to it are in the world.
   */
  place(slot: number): void {
    if (this.parents[slot] !== -1) this.compose(slot, 0);
    this.touchPlace(slot);
    this.between = true;
    for (let i = this.firstChild[slot]; i !== -1; i = this.nextSibling[i]) this.place(i);
  }

  /** Start a step, which goes by none yet of what is attached to its bodies. */
  openCarried(): void {
    if (this.carries.length < this.count) this.carries = new Uint8Array(this.capacity);
    else this.carries.fill(0, 0, this.count);
  }

  /** Have a step go by an entity, which has to be where what it is attached to takes it all through it. */
  needCarried(slot: number): void {
    for (let i = slot; i !== -1 && !this.carries[i]; i = this.parents[i]) this.carries[i] = 1;
  }

  /**
   * As `place`, while a step is under way: only what that goes by is taken along, and a renderer isn't told. When it is
   * done `endCarried` does both for all.
   */
  carry(slot: number): void {
    if (this.parents[slot] !== -1) this.compose(slot, 0);
    for (let i = this.firstChild[slot]; i !== -1; i = this.nextSibling[i]) if (this.carries[i]) this.carry(i);
  }

  /** Work out where all that is attached to these bodies is after a step moved them, and tell of what is elsewhere. */
  endCarried(slots: readonly number[]): void {
    for (const slot of slots) if (this.motion[slot * MOTION + M_INV_MASS] !== 0 && this.isBetween(slot)) this.bringAlong(slot);
  }

  private bringAlong(slot: number): void {
    if (this.parents[slot] !== -1) this.compose(slot, 0);
    if (this.isBetween(slot)) {
      this.touchPlace(slot);
      this.between = true;
    }
    for (let i = this.firstChild[slot]; i !== -1; i = this.nextSibling[i]) this.bringAlong(i);
  }

  /** Call `visit` with each that is attached to an entity itself, and that a step goes by if it `isStepping`. */
  eachChild(slot: number, visit: (child: number) => void, isStepping = false): void {
    for (let i = this.firstChild[slot]; i !== -1; i = this.nextSibling[i]) if (!isStepping || this.carries[i]) visit(i);
  }

  /**
   * Have an entity be drawn turned as it is now, not on its way there from the step before, as one is whose rotation was
   * set. What is attached goes with it, and what carries it still takes it along. With `whole` it is where it is now
   * too. Call it after `place`.
   */
  settle(slot: number, whole = false): void {
    const { rows } = this, b = slot * STRIDE;
    const x = rows[b + F_PX], y = rows[b + F_PY], z = rows[b + F_PZ];
    if (this.parents[slot] === -1) this.keepBefore(b);
    else this.compose(slot, BEFORE);
    if (!whole) { rows[b + F_PX] = x; rows[b + F_PY] = y; rows[b + F_PZ] = z; }
    this.carryBefore(slot);
  }

  /** Have all that is attached to an entity be where that took it a step before. */
  carryBefore(slot: number): void {
    for (let i = this.firstChild[slot]; i !== -1; i = this.nextSibling[i]) {
      this.compose(i, BEFORE);
      this.carryBefore(i);
    }
  }

  /**
   * Work out the row of an attached entity from its own numbers and the row of what it is attached to: where it is,
   * or with `BEFORE` for `at`, where it was a step before. As any other, its rotation turns it from there about its center.
   */
  private compose(slot: number, at: number): void {
    const { rows: d, locals } = this, parent = this.parents[slot], p = parent * STRIDE, b = slot * STRIDE, l = slot * LOCAL;
    const lsx = locals[l + F_SX], lsy = locals[l + F_SY], lsz = locals[l + F_SZ];
    const psx = d[p + F_SX], psy = d[p + F_SY], psz = d[p + F_SZ];
    // In 2D a child is drawn at its own size
    const own = psz === 0 && !this.drawn3d;
    const wsx = own ? lsx : psx * lsx, wsy = own ? lsy : psy * lsy, wsz = own ? lsz : psz * lsz;

    // Its own place, as large as what it is attached to is and turned as that is, from what that turns about to what it does
    const inPlace = d[b + F_FLAGS] & FLAG_ORIGIN ? 0 : 0.5, parentInPlace = d[p + F_FLAGS] & FLAG_ORIGIN ? 0 : 0.5;
    const cx = wsx * inPlace, cy = wsy * inPlace, cz = wsz * inPlace;
    const pcx = psx * parentInPlace, pcy = psy * parentInPlace, pcz = psz * parentInPlace;
    const slx = psx * locals[l + F_TX] + cx - pcx, sly = psy * locals[l + F_TY] + cy - pcy, slz = psz * locals[l + F_TZ] + cz - pcz;
    const pqx = d[p + at + F_QX], pqy = d[p + at + F_QY], pqz = d[p + at + F_QZ], pqw = d[p + at + F_QW];
    const x2 = pqx + pqx, y2 = pqy + pqy, z2 = pqz + pqz;
    const xx = pqx * x2, xy = pqx * y2, xz = pqx * z2;
    const yy = pqy * y2, yz = pqy * z2, zz = pqz * z2;
    const wx = pqw * x2, wy = pqw * y2, wz = pqw * z2;
    d[b + at + F_TX] = d[p + at + F_TX] + pcx - cx + (1 - yy - zz) * slx + (xy - wz) * sly + (xz + wy) * slz;
    d[b + at + F_TY] = d[p + at + F_TY] + pcy - cy + (xy + wz) * slx + (1 - xx - zz) * sly + (yz - wx) * slz;
    d[b + at + F_TZ] = d[p + at + F_TZ] + pcz - cz + (xz - wy) * slx + (yz + wx) * sly + (1 - xx - yy) * slz;

    const lqx = locals[l + F_QX], lqy = locals[l + F_QY], lqz = locals[l + F_QZ], lqw = locals[l + F_QW];
    d[b + at + F_QX] = pqw * lqx + pqx * lqw + pqy * lqz - pqz * lqy;
    d[b + at + F_QY] = pqw * lqy - pqx * lqz + pqy * lqw + pqz * lqx;
    d[b + at + F_QZ] = pqw * lqz + pqx * lqy - pqy * lqx + pqz * lqw;
    d[b + at + F_QW] = pqw * lqw - pqx * lqx - pqy * lqy - pqz * lqz;
    if (at === 0) { d[b + F_SX] = wsx; d[b + F_SY] = wsy; d[b + F_SZ] = wsz; }
  }

  // ── Between two steps ──

  /** Keep where every entity is and how it is turned as that of a step before. */
  snapshotPlaces(): void {
    this.between = false;
    const keep = (slot: number): void => {
      if (!this.isBetween(slot)) return;
      this.keepBefore(slot * STRIDE);
      this.placed[slot] = this.touched[slot] = this.tell(slot);
    };
    if (this.displaced === null) {
      if (this.isDisplaced.length < this.capacity) this.isDisplaced = new Uint8Array(this.capacity);
      this.isDisplaced.fill(0);
      this.displaced = [];
      for (let slot = 0; slot < this.count; slot++) keep(slot);
      return;
    }
    for (const slot of this.displaced) {
      this.isDisplaced[slot] = 0;
      if (slot < this.count) keep(slot);
    }
    this.displaced.length = 0;
  }

  private keepBefore(b: number): void {
    const d = this.rows;
    d[b + F_PX] = d[b]; d[b + F_PX + 1] = d[b + 1]; d[b + F_PX + 2] = d[b + 2];
    d[b + F_PQX] = d[b + F_QX]; d[b + F_PQX + 1] = d[b + F_QY]; d[b + F_PQX + 2] = d[b + F_QZ]; d[b + F_PQX + 3] = d[b + F_QW];
  }

  /** Tell of what isn't where it was at the last `snapshotPlaces`, among these or all. */
  touchMoved(slots?: readonly number[]): void {
    for (let i = 0; i < (slots ? slots.length : this.count); i++) {
      const slot = slots ? slots[i] : i;
      if (!this.isBetween(slot)) continue;
      this.touchPlace(slot);
      this.between = true;
    }
  }

  /** Whether an entity is elsewhere, or turned another way, than a step before. */
  isBetween(slot: number): boolean {
    const d = this.rows, b = slot * STRIDE;
    return d[b] !== d[b + F_PX] || d[b + 1] !== d[b + F_PX + 1] || d[b + 2] !== d[b + F_PX + 2]
      || d[b + F_QX] !== d[b + F_PQX] || d[b + F_QY] !== d[b + F_PQX + 1] || d[b + F_QZ] !== d[b + F_PQX + 2] || d[b + F_QW] !== d[b + F_PQX + 3];
  }

  /**
   * Whether something is to be done in the frame a screen shows at `time`, as `requestAnimationFrame` tells it. It is
   * the same for all who ask about a frame, so that a world moves in just those it is drawn in.
   */
  takesFrame(time: number): boolean {
    if (this.maxFps <= 0) return true;
    if (time !== this.lastAsked) {
      const gone = time - this.lastTaken;
      this.lastAsked = time;
      // A screen's frames are never quite as far apart as it says
      this.isTaken = gone < 0 || gone >= 1000 / this.maxFps - 1;
      if (this.isTaken) this.lastTaken = time;
    }
    return this.isTaken;
  }

  /** Read into `out` where an entity is drawn in this frame, between two steps, and how it is turned: 7 numbers. */
  readDrawn(slot: number, out: Float64Array): Float64Array {
    const d = this.rows, b = slot * STRIDE, back = 1 - this.interpolationAlpha;
    for (let k = 0; k < 3; k++) out[k] = d[b + k] + (d[b + F_PX + k] - d[b + k]) * back;
    const q = b + F_QX, p = b + F_PQX;
    // The short way round: a quaternion and its opposite are the same rotation
    const along = d[q] * d[p] + d[q + 1] * d[p + 1] + d[q + 2] * d[p + 2] + d[q + 3] * d[p + 3], old = along < 0 ? -back : back;
    let sum = 0;
    for (let k = 0; k < 4; k++) {
      const x = out[3 + k] = d[q + k] * (1 - back) + d[p + k] * old;
      sum += x * x;
    }
    const size = Math.sqrt(sum) || 1;
    for (let k = 3; k < 7; k++) out[k] /= size;
    return out;
  }

  /**
   * The box an entity takes up in the world, `[x, y, z, w, h, depth]`: its min corner
   * and size. A shape fills its scale from its translation; a mesh, whatever the type
   * drawn with it, fills its bounds × scale, placed where the mesh is drawn. The box of
   * a turned entity is given unturned about its center.
   *
   * Returns a shared array that the next call overwrites.
   */
  getBox(slot: number): Float64Array {
    const t = this.rows, b = slot * STRIDE;
    for (let k = 0; k < 3; k++) {
      _box[k] = t[b + F_TX + k];
      _box[k + 3] = t[b + F_SX + k];
    }
    return this.fitBox(slot, this.findMesh(slot)?.bounds);
  }

  /** As `getBox`, of what an entity collides as. */
  getSolidBox(slot: number): Float64Array {
    const index = this.shapeIndex[slot];
    if (index === -1) return this.getBox(slot);
    const { mesh, bounds } = this.shapes[index], b = slot * STRIDE;
    for (let k = 0; k < 3; k++) {
      _box[k] = this.rows[b + F_TX + k];
      _box[k + 3] = this.rows[b + F_SX + k];
    }
    return this.fitBox(slot, mesh === -1 ? bounds : this.meshes.get(this.meshNames[mesh])?.bounds ?? bounds);
  }

  /** Have `_box`, with an entity's place and size, be the one around these bounds. */
  private fitBox(slot: number, bounds: Bounds | undefined): Float64Array {
    if (!bounds) return _box;
    const t = this.rows, b = slot * STRIDE;

    const { min, max } = bounds, sx = _box[3], sy = _box[4], sz = _box[5];
    rotateInto(
      _middle,
      (min[0] + max[0]) / 2 * sx, (min[1] + max[1]) / 2 * sy, (min[2] + max[2]) / 2 * sz,
      t[b + F_QX], t[b + F_QY], t[b + F_QZ], t[b + F_QW],
    );
    _box[3] = (max[0] - min[0]) * Math.abs(sx);
    _box[4] = (max[1] - min[1]) * Math.abs(sy);
    _box[5] = (max[2] - min[2]) * Math.abs(sz);
    _box[0] += _middle[0] - _box[3] / 2;
    _box[1] += _middle[1] - _box[4] / 2;
    _box[2] += _middle[2] - _box[5] / 2;
    return _box;
  }

  /** Set how easily a body is moved from its mass and whether it is fixed. Call it after either changes. */
  repackMass(slot: number): void {
    const m = this.motion, v = slot * MOTION, mass = m[v + M_MASS], was = m[v + M_INV_MASS];
    m[v + M_INV_MASS] = mass === 0 || this.rows[slot * STRIDE + F_FLAGS] & FLAG_FIXED ? 0 : 1 / mass;
    if ((was === 0) !== (m[v + M_INV_MASS] === 0)) this.touchBelow(slot);
  }

  /** Whether an entity stays in place on the screen in 2D: it or one it is attached to is pinned. */
  isPinned(slot: number): boolean {
    for (let i = slot; i !== -1; i = this.parents[i]) if (this.rows[i * STRIDE + F_FLAGS] & FLAG_PINNED) return true;
    return false;
  }

  /** Work out whether an entity and what is attached to it are drawn. Call it after hiding or showing the entity itself. */
  updateVisible(slot: number): void {
    const meta = this.meta[slot];
    if (!meta) return;
    const flags = this.rows[slot * STRIDE + F_FLAGS], parent = this.parents[slot];
    const visible = !(flags & FLAG_HIDDEN) && (parent === -1 || (this.rows[parent * STRIDE + F_FLAGS] & FLAG_VISIBLE) !== 0);
    if (visible === ((flags & FLAG_VISIBLE) !== 0)) return;
    this.rows[slot * STRIDE + F_FLAGS] = flags ^ FLAG_VISIBLE;
    this.touchLook(slot);
    // Its parts weren't moved while it was hidden
    if (visible && meta.animation) this.playing.add(meta);
    for (let i = this.firstChild[slot]; i !== -1; i = this.nextSibling[i]) this.updateVisible(i);
  }

  /** Have room for this many entities. The arrays are other ones after it. */
  private grow(capacity: number): void {
    this.rows = regrow(this.rows, capacity * STRIDE, Float32Array);
    this.locals = regrow(this.locals, capacity * LOCAL, Float32Array);
    this.motion = regrow(this.motion, capacity * MOTION, Float64Array);
    this.restTime = regrow(this.restTime, capacity, Uint16Array);
    this.parents = regrow(this.parents, capacity, Int32Array);
    this.firstChild = regrow(this.firstChild, capacity, Int32Array);
    this.nextSibling = regrow(this.nextSibling, capacity, Int32Array);
    this.touched = regrow(this.touched, capacity, Float64Array);
    this.placed = regrow(this.placed, capacity, Float64Array);
    this.lookTouched = regrow(this.lookTouched, capacity, Float64Array);
    this.isDisplaced = regrow(this.isDisplaced, capacity, Uint8Array);
    this.carries = regrow(this.carries, capacity, Uint8Array);
    this.groupId = regrow(this.groupId, capacity, Int32Array);
    this.maskBits = regrow(this.maskBits, capacity, Int32Array);
    this.shapeType = regrow(this.shapeType, capacity, Uint8Array);
    this.meshIndex = regrow(this.meshIndex, capacity, Int32Array);
    this.shapeIndex = regrow(this.shapeIndex, capacity, Int32Array);
    this.meta.length = capacity;
    this.meta.fill(null, this.capacity);
    this.capacity = capacity;
  }
}

const _box = new Float64Array(6), _middle = new Float64Array(3);
