/**
 * Playing the animations of a mesh on the entities that have it.
 *
 * An animation has tracks, each for the place, rotation or size of a part by its name. As it plays, it
 * writes those of the entity's own parts, and leaves the others as they are. A new one takes over from
 * the pose the parts are in, all at once or over the time it fades in for.
 */

import { STRIDE, LOCAL, F_TX, F_QX, F_SX, F_FLAGS, FLAG_VISIBLE, type EntityMeta, type EntityStore } from "./EntityStore.js";
import type { MeshAnimation, Part } from "./Mesh.js";
import { partId } from "./parts.js";

export interface AnimationOptions {
  /** Null for none, which goes back to rest. The one that plays when absent. */
  name?: string | null;
  loop?: boolean;
  /** Seconds to go over to it from the pose before. */
  fade?: number;
  speed?: number;
  /** Seconds into it. */
  offset?: number;
  onEnd?: () => void;
}

/** What an entity plays. */
export interface Playing {
  name: string | null;
  loop: boolean;
  speed: number;
  /** Seconds into it, or null before it has started. */
  time: number | null;
  /** Whether it got to its end, where it stays. */
  ended: boolean;
  onEnd?: () => void;
  fade: number;
  /** What is left of the fade, in seconds. */
  left: number;
  /** The pose it fades from, taken when that starts. */
  from: Float64Array | null;
  /** The parts, and what of each animations have moved from where it rests: a bit for each kind of track. */
  parts: Part[];
  moved: Uint8Array;
  /** The entity each part is, and its slot. */
  metas: (EntityMeta | null)[];
  slots: number[];
  /** Seconds until its parts are moved again, see `playAnimations`, or -1 before the first time. */
  wait: number;
  /** The name that was said not to be there. */
  missing?: string;
}

/** Where the `locals` of the store have each part's place, size and rotation. A pose has them there too. */
const PLACES = {
  translation: { at: F_TX, length: 3, bit: 1 },
  scale: { at: F_SX, length: 3, bit: 2 },
  rotation: { at: F_QX, length: 4, bit: 4 },
} as const;
const KINDS = Object.values(PLACES);

interface Binding {
  /** What of each part it moves. */
  bits: Uint8Array;
  tracks: { track: MeshAnimation["tracks"][number]; at: number; length: number }[];
}

/** What is the same for all entities with these parts. */
interface Rig {
  rest: Float64Array;
  /** The place in the list of the one each is on, or -1. */
  parents: number[];
  bindings: WeakMap<MeshAnimation, Binding>;
}

const _rigs = new WeakMap<Part[], Rig>();

function findRig(parts: Part[]): Rig {
  let rig = _rigs.get(parts);
  if (!rig) {
    const places = new Map(parts.map(({ name }, i) => [name, i]));
    rig = {
      rest: Float64Array.from(parts.flatMap(({ translation, scale, rotation }) => [...translation, 0, ...rotation, ...scale, 0])),
      parents: parts.map(({ parent }) => parent === null ? -1 : places.get(parent) ?? -1),
      bindings: new WeakMap(),
    };
    _rigs.set(parts, rig);
  }
  return rig;
}

function findBinding({ bindings }: Rig, parts: Part[], animation: MeshAnimation): Binding {
  let binding = bindings.get(animation);
  if (!binding) {
    const places = new Map(parts.map(({ name }, i) => [name, i])), bits = new Uint8Array(parts.length);
    const tracks = animation.tracks.flatMap(track => {
      const part = places.get(track.bone), { at, length, bit } = PLACES[track.path];
      // A mesh that bends is where its bones are, whatever its own node does
      if (part === undefined || parts[part].bends || track.times.length === 0) return [];
      bits[part] |= bit;
      return { track, at: part * LOCAL + at, length };
    });
    bindings.set(animation, binding = { bits, tracks });
  }
  return binding;
}

/** Turn part of the way, the short one, from a rotation in `a` to one in `b`, both of which may be `out`. */
function slerp(a: ArrayLike<number>, i: number, b: ArrayLike<number>, j: number, part: number, out: Float64Array, o: number): void {
  const along = a[i] * b[j] + a[i + 1] * b[j + 1] + a[i + 2] * b[j + 2] + a[i + 3] * b[j + 3], near = Math.abs(along);
  let u = 1 - part, v = part;
  if (near < 0.9995) {
    const angle = Math.acos(near), sin = Math.sin(angle);
    u = Math.sin(u * angle) / sin;
    v = Math.sin(v * angle) / sin;
  }
  if (along < 0) v = -v;
  for (let k = 0; k < 4; k++) out[o + k] = a[i + k] * u + b[j + k] * v;
  normalize(out, o);
}

function normalize(q: Float64Array, at: number): void {
  // Much quicker than `Math.hypot`, and rotations are never too large or small for it
  const length = Math.sqrt(q[at] * q[at] + q[at + 1] * q[at + 1] + q[at + 2] * q[at + 2] + q[at + 3] * q[at + 3]) || 1;
  for (let k = 0; k < 4; k++) q[at + k] /= length;
}

/** Write what the tracks have at a time. */
function sample({ tracks }: Binding, time: number, out: Float64Array): void {
  let known: Float32Array | null = null, key = 0, part = 0, gap = 0;
  for (let i = 0; i < tracks.length; i++) {
    const { track: { times, values, interpolation }, at, length } = tracks[i];
    // Many in a row have the same times
    if (times !== known) {
      known = times;
      let low = 0, high = times.length - 1;
      while (low < high) {
        const middle = low + high + 1 >> 1;
        if (times[middle] <= time) low = middle;
        else high = middle - 1;
      }
      key = low;
      gap = key + 1 < times.length ? times[key + 1] - times[key] : 0;
      part = gap > 0 ? Math.max(0, (time - times[key]) / gap) : 0;
    }
    const curved = interpolation === "CUBICSPLINE";
    // Of the three values a curve has for each time, the middle one is its own
    const a = curved ? (key * 3 + 1) * length : key * length;
    if (part === 0 || interpolation === "STEP") {
      for (let k = 0; k < length; k++) out[at + k] = values[a + k];
    } else if (curved) {
      const t2 = part * part, t3 = t2 * part, end = 3 * t2 - 2 * t3, leave = (t3 - 2 * t2 + part) * gap, arrive = (t3 - t2) * gap;
      for (let k = 0; k < length; k++) {
        out[at + k] = (1 - end) * values[a + k] + leave * values[a + length + k] + end * values[a + 3 * length + k] + arrive * values[a + 2 * length + k];
      }
      if (length === 4) normalize(out, at);
    } else if (length === 4) slerp(values, a, values, a + 4, part, out, at);
    else for (let k = 0; k < length; k++) out[at + k] = values[a + k] + (values[a + length + k] - values[a + k]) * part;
  }
}

/** Have an entity play an animation of its mesh, or change how it plays the one it does. */
export function setAnimation(store: EntityStore, meta: EntityMeta, options: AnimationOptions): void {
  const { name, loop, fade = 0, speed, offset, onEnd } = options;
  let playing = meta.animation;
  if (!playing) {
    if (name == null) return;
    playing = meta.animation = {
      name: null, loop: false, speed: 1, time: null, ended: false, fade: 0, left: 0, from: null, parts: [], moved: new Uint8Array(0), metas: [], slots: [], wait: -1,
    };
  }
  if (name !== undefined) {
    if (name !== playing.name || playing.ended) {
      Object.assign(playing, { name, time: null, ended: false, fade, left: fade, from: null });
    }
    Object.assign(playing, { loop: loop ?? false, speed: speed ?? 1, onEnd });
  } else {
    // One that had ended goes on when there is more of it to play
    if (loop || (speed !== undefined && speed !== playing.speed)) playing.ended = false;
    if (loop !== undefined) playing.loop = loop;
    if (speed !== undefined) playing.speed = speed;
    if (onEnd) playing.onEnd = onEnd;
  }
  if (offset !== undefined) {
    playing.time = offset;
    playing.ended = false;
  }
  store.playing.add(meta);
}

/** Go on in time. Gives whether it got to its end. */
function advance(playing: Playing, { duration }: MeshAnimation, dt: number): boolean {
  const { speed, loop } = playing;
  if (playing.ended) return false;
  const time = playing.time === null ? speed < 0 ? duration : 0 : playing.time + dt * speed;
  if (loop) {
    playing.time = duration > 0 ? (time % duration + duration) % duration : 0;
    return false;
  }
  playing.time = Math.min(Math.max(time, 0), duration);
  return playing.ended = speed > 0 && time >= duration || speed < 0 && time <= 0;
}

let _pose = new Float64Array(0), _changed = new Uint8Array(0);

/** Write where the parts of an entity are now. Gives whether any is elsewhere than it was. */
function pose(store: EntityStore, playing: Playing, rig: Rig, binding: Binding | null): boolean {
  const { parts, moved, metas, slots, from, left, fade } = playing;
  if (_changed.length < parts.length) {
    _pose = new Float64Array(parts.length * LOCAL);
    _changed = new Uint8Array(parts.length);
  }
  _pose.set(rig.rest);
  if (binding && playing.time !== null) sample(binding, playing.time, _pose);

  const part = from ? 1 - left / fade : 1;
  let any = false;
  for (let i = 0; i < parts.length; i++) {
    const bits = moved[i] |= binding ? binding.bits[i] : 0, slot = slots[i];
    _changed[i] = 0;
    if (bits === 0 || metas[i] === null) continue;
    const p = i * LOCAL, own = store.ownNumbers(slot), b = store.ownBase(slot);
    for (let n = 0; n < KINDS.length; n++) {
      const { at, length, bit } = KINDS[n];
      if (!(bits & bit)) continue;
      if (from && length === 4) slerp(from, p + at, _pose, p + at, part, _pose, p + at);
      for (let k = at; k < at + length; k++) {
        const value = Math.fround(from && length === 3 ? from[p + k] + (_pose[p + k] - from[p + k]) * part : _pose[p + k]);
        if (own[b + k] === value) continue;
        own[b + k] = value;
        _changed[i] = 1;
        any = true;
      }
    }
  }
  if (!any) return false;
  for (let i = 0; i < parts.length; i++) {
    const above = rig.parents[i], slot = slots[i];
    // One on another that moved goes with that
    if (above !== -1 && _changed[above] !== 0 && store.parents[slot] === slots[above]) _changed[i] = 1;
    else if (_changed[i] !== 0) {
      store.place(slot);
      // It is drawn where it is now, not on its way there from the last step
      store.settle(slot, true);
    }
  }
  return true;
}

/** Find the entities that the parts are, which others may have taken the place of. */
function findParts(store: EntityStore, id: string, playing: Playing, parts: Part[]): void {
  if (playing.parts !== parts) {
    if (playing.moved.length !== parts.length) {
      playing.moved = new Uint8Array(parts.length);
      playing.from = null;
      playing.left = 0;
    }
    playing.parts = parts;
    playing.metas = parts.map(() => null);
    playing.slots = parts.map(() => -1);
  }
  const { metas, slots } = playing;
  for (let i = 0; i < parts.length; i++) {
    if (metas[i] !== null && store.meta[slots[i]] === metas[i]) continue;
    slots[i] = store.slot(partId(id, parts[i].name));
    metas[i] = store.meta[slots[i]] ?? null;
  }
}

/**
 * Move the parts of the entities that play an animation, by as many seconds as went by. Gives whether
 * anything is elsewhere than it was. One that has nothing more to do leaves the store's `playing`.
 * With `findGap`, which gives how many seconds may go by between two poses of an entity by its slot, those that are
 * hard to see are moved less often. Time goes by for them all the same, and the last pose of each is always there.
 */
export function playAnimations(store: EntityStore, dt: number, findGap?: (slot: number) => number): boolean {
  let any = false;
  const ends: (() => void)[] = [];
  for (const meta of store.playing) {
    const slot = store.slot(meta.id), playing = meta.animation, entry = meta.meshId ? store.meshes.get(meta.meshId) : undefined;
    // It is put back when it has its parts, see `fitParts`
    if (store.meta[slot] !== meta || !playing || !entry || !meta.parts) {
      store.playing.delete(meta);
      continue;
    }
    const { name } = playing, animation = name === null ? undefined : entry.animations?.[name];
    if (name !== null && !animation) {
      if (playing.missing !== name) console.warn(`'${meta.id}' has no animation '${name}': its mesh '${meta.meshId}' has ${Object.keys(entry.animations ?? {}).join(", ") || "none"}`);
      playing.missing = name;
      store.playing.delete(meta);
      continue;
    }

    findParts(store, meta.id, playing, meta.parts);
    const wasFading = playing.left > 0;
    if (wasFading) {
      if (playing.from) playing.left = Math.max(0, playing.left - dt);
      else {
        const from = playing.from = new Float64Array(meta.parts.length * LOCAL);
        playing.slots.forEach((part, i) => {
          if (part !== -1) from.set(store.ownNumbers(part).subarray(store.ownBase(part), store.ownBase(part) + LOCAL), i * LOCAL);
        });
      }
    }
    if (animation && advance(playing, animation, dt) && playing.onEnd) ends.push(playing.onEnd);

    const isLast = !animation || playing.ended || playing.speed === 0 || (wasFading && playing.left <= 0);
    if (findGap && !isLast) {
      const gap = findGap(slot);
      if (playing.wait === -1) playing.wait = gap * (slot % 8) / 8;
      else {
        playing.wait = Math.min(playing.wait, gap) - dt;
        if (playing.wait > 0) continue;
        // Each keeps its own turn, or all would have the same one after a long frame
        if (gap > 0) playing.wait += Math.ceil(-playing.wait / gap) * gap || gap;
      }
    }

    const rig = findRig(meta.parts), binding = animation ? findBinding(rig, meta.parts, animation) : null;
    const isVisible = (store.rows[slot * STRIDE + F_FLAGS] & FLAG_VISIBLE) !== 0;
    if (isVisible && pose(store, playing, rig, binding)) any = true;
    if (playing.left > 0) continue;
    playing.from = null;
    // What only the one before moved is at rest by now
    if (isVisible) playing.moved.set(binding ? binding.bits : new Uint8Array(meta.parts.length));
    if (!animation || playing.ended || playing.speed === 0) store.playing.delete(meta);
    if (!animation && isVisible) meta.animation = undefined;
  }
  // After all have moved, as these may have others play
  for (const end of ends) end();
  return any;
}
