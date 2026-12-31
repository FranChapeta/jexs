/**
 * Which bodies of a store are in the way of a ray, or at a place, found without going through all of them.
 *
 * It is a tree of boxes with one body at the end of each branch, taken in as it is asked for: what moved since is
 * fitted anew from its end up, and what is new is kept aside until there is enough of it to make the tree again.
 * What moved in a group that isn't asked for waits until it is: the limbs of a crowd that walks all move in each frame.
 */
import { EntityStore, STRIDE, F_FLAGS, FLAG_PHYSICS, FLAG_TRIGGER, SHAPE_MESH, SHAPE_NONE, type EntityMeta } from "./EntityStore.js";
import { rayBody, type BodyHit, type RayHit } from "./Raycast.js";
import { eachShape } from "./bodies.js";
import { touchTriangles } from "./collision.js";
import { makeSolid, readBounds, readSolid, readSolidBounds, touchSolids, type Solid } from "./shapes.js";

/** How many new bodies are gone through one by one at most, besides a part of those in the tree. */
const MOST_NEW = 32, MOST_NEW_PART = 1 / 8;
/** How much larger all boxes together may get, as things move, than when the tree was made. */
const MOST_GROWN = 2;
/** Where a body is that isn't in the tree. */
const NOWHERE = -1, ASIDE = -2;

const _trees = new WeakMap<EntityStore, BodyTree>();

/** The tree of a store's bodies, with those of these groups, or of all, as they are now. */
function openTree(store: EntityStore, groups: ReadonlySet<string> | null): BodyTree {
  let tree = _trees.get(store);
  if (!tree) _trees.set(store, tree = new BodyTree(store));
  tree.refresh(groups);
  return tree;
}

class BodyTree {
  /** The box of each node: its lowest x, y and z, then its highest. */
  private boxes = new Float64Array(0);
  /** The first of the two nodes below each, the second right after it, or for an end -1 less the slot of its body. */
  private below = new Int32Array(0);
  private above = new Int32Array(0);
  private size = 0;
  /** The box of each body, by its slot, and the node it is at, or one of the numbers above. */
  private bounds = new Float64Array(0);
  private node = new Int32Array(0);
  /** What the store's `touched` had for each slot when it was last read. */
  private seen = new Float64Array(0);
  private aside: number[] = [];
  /** The slots that changed since their group was last asked for, by its name. */
  private waiting = new Map<string, number[]>();
  /** The name of the one each slot is in, by its slot. */
  private waitsIn: (string | undefined)[] = [];
  /** How many slots there were, what the store's clock was, and how large all boxes are together, now and as the tree was made. */
  private count = 0;
  private clock = -1;
  /** How often the store's meshes had changed. */
  private meshChanges = -1;
  private cost = 0;
  private made = 0;

  constructor(private readonly store: EntityStore) {}

  /** Take in what changed of these groups, or of all, since they were last asked for. */
  refresh(groups: ReadonlySet<string> | null): void {
    this.note(groups);
    for (const group of groups ?? this.waiting.keys()) {
      const slots = this.waiting.get(group);
      if (!slots) continue;
      for (let i = 0; i < slots.length; i++) {
        this.waitsIn[slots[i]] = undefined;
        this.take(slots[i]);
      }
      slots.length = 0;
    }
    if (this.aside.length > MOST_NEW + this.size / 2 * MOST_NEW_PART || this.cost > this.made * MOST_GROWN) this.build();
  }

  /** Go through what changed since the last time: take it in, or have it wait for its group to be asked for. */
  private note(groups: ReadonlySet<string> | null): void {
    const { store } = this, { touched, count, clock, meshes } = store, hasNewMeshes = meshes.changes !== this.meshChanges;
    if (clock === this.clock && count === this.count && !hasNewMeshes) return;
    this.meshChanges = meshes.changes;
    if (this.node.length < count) {
      const many = count * 2, grown = { bounds: new Float64Array(many * 6), node: new Int32Array(many).fill(NOWHERE), seen: new Float64Array(many).fill(NaN) };
      grown.bounds.set(this.bounds); grown.node.set(this.node); grown.seen.set(this.seen);
      Object.assign(this, grown);
    }
    const told = hasNewMeshes ? null : store.findTouched(this.clock), many = told ? told.length : Math.max(count, this.count);
    for (let i = 0; i < many; i++) {
      const slot = told ? told[i] : i;
      if (slot >= this.node.length) continue;
      // A mesh may be registered after the entity that is drawn with it
      if (slot < count && this.seen[slot] === touched[slot] && !(hasNewMeshes && store.meshIndex[slot] !== -1)) continue;
      this.seen[slot] = slot < count ? touched[slot] : NaN;
      const group = groups && this.isBody(slot) ? groupOf(store, slot) : null;
      if (!groups || group === null || groups.has(group)) this.take(slot);
      else if (this.waitsIn[slot] !== group) {
        this.waitsIn[slot] = group;
        const slots = this.waiting.get(group);
        if (slots) slots.push(slot);
        else this.waiting.set(group, [slot]);
      }
    }
    this.count = count;
    this.clock = clock;
  }

  private isBody(slot: number): boolean {
    const { store } = this;
    return slot < store.count && store.shapeType[slot] !== SHAPE_NONE && (store.rows[slot * STRIDE + F_FLAGS] & FLAG_PHYSICS) !== 0;
  }

  /** Have the tree be as a slot is now. */
  private take(slot: number): void {
    const at = this.node[slot];
    if (this.isBody(slot)) {
      readBounds(this.store, slot, this.bounds, slot * 6);
      if (at === NOWHERE) { this.node[slot] = ASIDE; this.aside.push(slot); }
    } else if (at === ASIDE) {
      this.node[slot] = NOWHERE;
      this.aside.splice(this.aside.indexOf(slot), 1);
    } else if (at !== NOWHERE) {
      // Its end stays for what may get its slot, around nothing
      this.bounds.fill(Infinity, slot * 6, slot * 6 + 3);
      this.bounds.fill(-Infinity, slot * 6 + 3, slot * 6 + 6);
    }
    if (at >= 0) this.fit(slot, at);
  }

  /** Have the box of an end be that of its body, and those above it be around it. */
  private fit(slot: number, at: number): void {
    const { boxes, below, above, bounds } = this;
    this.cost -= readSides(boxes, at * 6);
    for (let k = 0; k < 6; k++) boxes[at * 6 + k] = bounds[slot * 6 + k];
    this.cost += readSides(boxes, at * 6);
    for (let i = above[at]; i !== -1; i = above[i]) {
      const o = i * 6, was = readSides(boxes, o);
      if (!join(boxes, o, below[i] * 6)) return;
      this.cost += readSides(boxes, o) - was;
    }
  }

  /** Make the tree again, of all bodies there are. */
  private build(): void {
    const { node, bounds } = this, slots: number[] = [];
    for (let slot = 0; slot < this.count; slot++) {
      if (node[slot] !== NOWHERE && bounds[slot * 6] !== Infinity) slots.push(slot);
      else node[slot] = NOWHERE;
    }
    node.fill(NOWHERE, this.count);
    this.aside.length = this.size = this.cost = this.made = 0;
    if (slots.length === 0) return;
    const most = slots.length * 2;
    if (this.below.length < most) {
      this.boxes = new Float64Array(most * 6);
      this.below = new Int32Array(most);
      this.above = new Int32Array(most);
    }
    const { boxes, below, above } = this, order = Int32Array.from(slots), mid = (slot: number, k: number) => bounds[slot * 6 + k] + bounds[slot * 6 + k + 3];
    this.size = 1;
    above[0] = -1;
    // Of each node still to be made: which it is, and which of `order` it has
    const open = [0, 0, order.length];
    while (open.length > 0) {
      const to = open.pop()!, from = open.pop()!, at = open.pop()!, o = at * 6;
      if (to - from === 1) {
        const slot = order[from];
        below[at] = -1 - slot;
        node[slot] = at;
        for (let k = 0; k < 6; k++) boxes[o + k] = bounds[slot * 6 + k];
        continue;
      }
      // Half of the way along what their middles are the most spread out on
      let axis = 0, low = 0, high = -Infinity;
      for (let k = 0; k < 3; k++) {
        let least = Infinity, most = -Infinity;
        for (let i = from; i < to; i++) { const m = mid(order[i], k); if (m < least) least = m; if (m > most) most = m; }
        if (most - least > high - low) { axis = k; low = least; high = most; }
      }
      const half = (low + high) / 2;
      let split = from;
      for (let i = from; i < to; i++) if (mid(order[i], axis) < half) { const slot = order[i]; order[i] = order[split]; order[split++] = slot; }
      if (split === from || split === to) split = (from + to) >> 1;
      const next = this.size;
      this.size += 2;
      below[at] = next;
      above[next] = above[next + 1] = at;
      open.push(next, from, split, next + 1, split, to);
    }
    // Those below a node come after it
    for (let at = this.size - 1; at >= 0; at--) {
      if (below[at] >= 0) join(boxes, at * 6, below[at] * 6);
      this.cost += readSides(boxes, at * 6);
    }
    this.made = this.cost;
  }

  /** Call `visit` with each body whose box `meets` says is met, by a list of boxes and where in it one is. */
  visit(meets: (boxes: Float64Array, at: number) => boolean, visit: (slot: number) => void): void {
    const { boxes, below, bounds } = this;
    for (const slot of this.aside) if (meets(bounds, slot * 6)) visit(slot);
    if (this.size === 0) return;
    const open = [0];
    for (let at = open.pop(); at !== undefined; at = open.pop()) {
      if (!meets(boxes, at * 6)) continue;
      if (below[at] < 0) visit(-1 - below[at]);
      else open.push(below[at], below[at] + 1);
    }
  }
}

/** Half of how much there is of the sides of a box, or 0 for one around nothing. */
function readSides(boxes: Float64Array, o: number): number {
  const x = boxes[o + 3] - boxes[o], y = boxes[o + 4] - boxes[o + 1], z = boxes[o + 5] - boxes[o + 2];
  return x >= 0 && x < Infinity ? x * y + y * z + z * x : 0;
}

/** Have the box at `o` be around the two from `from` on. Returns whether it is another one than it was. */
function join(boxes: Float64Array, o: number, from: number): boolean {
  let changed = false;
  for (let k = 0; k < 6; k++) {
    const a = boxes[from + k], b = boxes[from + 6 + k], v = k < 3 ? Math.min(a, b) : Math.max(a, b);
    if (boxes[o + k] !== v) { boxes[o + k] = v; changed = true; }
  }
  return changed;
}

/** The entity a body is or is a part of, its slot, and the name of the part. */
function nameBody(store: EntityStore, slot: number): { of: EntityMeta; at: number; part?: string } | null {
  const meta = store.meta[slot];
  if (!meta) return null;
  const at = meta.owner === undefined ? -1 : store.slot(meta.owner), of = store.meta[at];
  return of ? { of, at, part: meta.id.slice(of.id.length + 1) } : { of: meta, at: slot };
}

/** The group a body is found by, or null for a slot without an entity. */
function groupOf(store: EntityStore, slot: number): string | null {
  const meta = store.meta[slot];
  if (!meta) return null;
  return meta.collider?.group ?? (meta.owner === undefined ? meta.group : store.meta[store.slot(meta.owner)]?.group ?? meta.group);
}

/** Whether what asks for these groups, or for any, is told of a body: one that is a trigger only if its own is named. */
function isAsked(store: EntityStore, slot: number, groups: ReadonlySet<string> | null): boolean {
  const group = groupOf(store, slot);
  if (group === null) return false;
  return groups ? groups.has(group) : (store.rows[slot * STRIDE + F_FLAGS] & FLAG_TRIGGER) === 0;
}

const _hit: BodyHit = { t: 0, nx: 0, ny: 0, nz: 0 };

/**
 * The entities whose bodies a ray meets, the nearest first, each once and where it is met first: `limit` of them at
 * most, no farther than `far` lengths of (dx, dy, dz). With `oz` not a number it goes through a flat world.
 */
export function raycastBodies(
  store: EntityStore, ox: number, oy: number, oz: number, dx: number, dy: number, dz: number,
  groups: ReadonlySet<string> | null = null, far = Infinity, limit = Infinity,
): RayHit[] {
  const hits: RayHit[] = [];
  if (!(limit > 0) || (dx === 0 && dy === 0 && dz === 0)) return hits;
  let reach = far;
  openTree(store, groups).visit(
    (boxes, o) => {
      // One around nothing
      if (boxes[o] > boxes[o + 3]) return false;
      let enter = 0, leave = reach;
      for (let k = 0; k < 3; k++) {
        const from = k === 0 ? ox : k === 1 ? oy : oz, d = k === 0 ? dx : k === 1 ? dy : dz, low = boxes[o + k], high = boxes[o + k + 3];
        if (d === 0) {
          // Through a flat world it goes at every depth
          if (from < low || from > high) return false;
          continue;
        }
        const a = (low - from) / d, b = (high - from) / d;
        enter = Math.max(enter, Math.min(a, b));
        leave = Math.min(leave, Math.max(a, b));
      }
      // As much as rounding may take from what is met right at the end of it
      return enter <= leave * (1 + 1e-9) + 1e-12;
    },
    slot => {
      if (!isAsked(store, slot, groups) || !rayBody(store, slot, ox, oy, oz, dx, dy, dz, reach, _hit)) return;
      const named = nameBody(store, slot);
      if (!named) return;
      const { t, nx, ny, nz } = _hit, { of: { id }, at, part } = named, known = hits.findIndex(hit => hit.id === id);
      if (known !== -1) {
        if (hits[known].distance <= t) return;
        hits.splice(known, 1);
      }
      // A ray through a flat world is at the depth of each it meets
      const hit: RayHit = { id, slot: at, distance: t, point: [ox + dx * t, oy + dy * t, (_hit.z ?? 0) + dz * t], normal: [nx, ny, nz] };
      if (part !== undefined) hit.part = part;
      const place = hits.findIndex(({ distance }) => distance > t);
      hits.splice(place === -1 ? hits.length : place, 0, hit);
      if (hits.length > limit) hits.pop();
      if (hits.length === limit) reach = hits[limit - 1].distance;
    },
  );
  return hits;
}

/** An entity whose body is at a place, and how deep it is in what was asked with. */
export interface Overlap { id: string; slot: number; part?: string; depth: number }

const _other = makeSolid(), _box = new Float64Array(6);

/** The entities whose bodies are in one of these solids, the deepest first, each once. Not one of `except`, by its slot. */
export function overlapBodies(store: EntityStore, solids: Iterable<Solid>, groups: ReadonlySet<string> | null = null, except?: (slot: number) => boolean): Overlap[] {
  const found = new Map<string, Overlap>(), tree = openTree(store, groups);
  for (const solid of solids) {
    readSolidBounds(solid, _box);
    const dims = solid.flat ? 2 : 3;
    tree.visit(
      (b, o) => { for (let k = 0; k < dims; k++) if (!(b[o + k] <= _box[k + 3] && b[o + k + 3] >= _box[k])) return false; return true; },
      slot => {
        if (!isAsked(store, slot, groups) || except?.(slot)) return;
        const mesh = store.shapeType[slot] === SHAPE_MESH ? store.findTriangles(slot) : undefined;
        const depth = mesh ? touchTriangles(store, slot, solid, mesh)
          : touchSolids(solid, readSolid(store, slot, _other), solid.flat, 0)?.depth ?? 0;
        const named = depth > 0 ? nameBody(store, slot) : null;
        if (!named || depth <= (found.get(named.of.id)?.depth ?? 0)) return;
        found.set(named.of.id, { id: named.of.id, slot: named.at, ...named.part !== undefined && { part: named.part }, depth });
      },
    );
  }
  return [...found.values()].sort((a, b) => b.depth - a.depth);
}

/** The solids a body collides as, as they are now. Those of triangles count as the boxes around them. */
export function solidsOf(store: EntityStore, body: number): Solid[] {
  const solids: Solid[] = [];
  eachShape(store, body, slot => solids.push(readSolid(store, slot, makeSolid())));
  return solids;
}
