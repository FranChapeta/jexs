/**
 * Pure entity store operations — no DOM, no WebGL, no rendering.
 * Safe for server-side and client-side use.
 *
 * On the client, GlNode sets store.onChange to trigger rendering.
 * On the server, use entity-* keys directly for authoritative game state.
 *
 * Supported operations:
 * - { "$entityInit": "store-id", "width": 800, "height": 600 }
 * - { "$entityAdd": id, type, group, mask, translation, scale, ... }
 * - { "$entityRemove": id | ids }
 * - { "$entityMove": id | ids, translation, angle }
 * - { "$entityUpdate": id | entity | a list of them, ... }
 * - { "$entityClear": true }
 * - { "$entityList": group | true, type, where, near, within, limit, prop }
 * - { "$entityNearest": group | true, x, y, z, type, where, within, prop }
 * - { "$entityGet": id, prop }         — single property, or an object with those of a list
 * - { "$entityGet": id }               — full entity object
 */

import { Node, Context, getNestedValue, getResolver, isObject, isOwnedKey, isStep, resolve, runStepsDetached, toBooleanValue, toVec, SPACE_DIMS, type Vec } from "@jexs/core";
import {
  EntityStore, EntityMeta, FIELD_OFFSETS, MOTION_OFFSETS, GIVEN,
  ENTITY_TYPES, BLEND_MODES,
  STRIDE, F_TX, F_SX, F_QX, F_CR, F_U, F_OPACITY, F_FLAGS,
  MOTION, M_VX, M_WX, M_WY, M_WZ, M_MASS, M_MOVE_X, M_MOVE_Y, M_MOVE_Z, M_STEP, M_SLOPE, M_STAND, M_DENSITY,
  FLAG_HIDDEN, FLAG_ORIGIN, FLAG_PHYSICS, FLAG_SLEEPING, FLAG_FIXED, FLAG_TRIGGER, FLAG_CCD, FLAG_PINNED, FLAG_FIXED_ROTATION,
} from "../EntityStore.js";
import { setAnimation } from "../animate.js";
import { carryLoose, fitParts, partId, passBody, passLooks, setAsleep } from "../parts.js";
import { LOOKS, isLook, setLook } from "../looks.js";
import { wakeAround } from "../sleep.js";
import { compileWhere } from "../where.js";
import type { JexsNodeSchema, JexsPropertySchema, Step } from "@jexs/core";

type P = JexsPropertySchema;

/** A numeric vector sibling; the arity lives in the description. */
const vec = (description: string): P => ({ type: "array", items: { type: "number" }, description });
/** A position or direction in space. */
const point = (description: string): P => ({ $ref: "#/$defs/_point", description });

/** The sibling every op that acts on an entity store takes to name it. */
export const STORE_SIBLING: P = {
  type: "string",
  description: "The entity store to act on, by the name `entityInit` gave it or the canvas selector `glInit` drew into. Needed when there are several; with one, that one is used.",
};

/** The value of an op that takes the id of an entity, or of several. */
const IDS = { type: ["string", "array"], items: { type: "string" } } satisfies P;

/** The siblings of the ops that look for entities. */
const FILTERS: Record<string, P> = {
  type: { type: "string", enum: [...ENTITY_TYPES], description: "Only look at entities of this shape." },
  where: { type: "object", description: "Only look at entities whose properties are as this query says, `{ property: value }`, as `$storage` takes one: any property `$entityGet` takes, your own included, or a path into one, such as `stats.hp` or `translation.0`. A value is a number, text, `true`, `false`, or `null` for one it hasn't. `{ min, max, above, below }` is a range (`min` and `max` include the bound, `above` and `below` don't), and `{ has: item }` finds a list that holds the item. All of them have to be so." },
  within: { type: "number", description: "Only look at entities at most this far from the point." },
};

/** What makes a store shared, for the ops that make one. */
export const SHARED_SIBLING: P = {
  type: "boolean",
  description: "Step the store's physics on a worker thread, so a heavy step doesn't hold up this one (default `false`). A step is worked out ahead of when it is due, so what is changed meanwhile, as a velocity, counts from the one after. Collision handlers still run on this thread.",
};

/**
 * Every writable field on an entity, shared by `entityAdd` and `entityUpdate`.
 * Declared before the class because the static schema initializer reads it and a
 * `const` is not hoisted. Anything not listed here (nor in `KNOWN_KEYS`) is kept
 * verbatim on the entity's `custom` metadata rather than rejected.
 */
const ENTITY_FIELDS: Record<string, P> = {
  group:    { type: "string", description: "The group it is in (default `\"default\"`), which `$entityList` and `$entityNearest` find it by, and the `mask` of others. There can be any number, but bodies with `physics` can only use 32, in their `group` and `mask`." },
  mask:     { type: ["array", "null"], items: { type: "string" }, description: "The groups its body collides with: every one if left out or `null`, none if `[]`. Two bodies collide only if each has the group of the other in its `mask`, or has none given." },
  mesh:     { type: ["string", "null"], description: "Id of a mesh registered in the store, or `null` for none. An entity of `type: \"mesh\"` also collides as it; any other type draws it and collides as its own shape, as big as the mesh. The mesh of a whole file gives the entity all that is in it as parts: entities attached to it and named after both, such as `boat/motor` or the bone `anna/head`, in the group `parts`. Move or change those with `$entityUpdate`. The entity's color, picture, shader and such count for all of them, a ray that hits one hits the entity, and it collides as one body, as the file was made. A file that says itself how it collides, with the glTF extension `KHR_physics_rigid_bodies`, does so with any `type`: with the shapes it has, the mass of each, and what of it moves by itself, as the wheels of a car." },
  vertices: { type: "array", items: { type: "number" }, description: "Flat vertex list, for the `line`, `line-strip` and `points` types." },
  skeleton: { type: ["string", "null"], description: "Id of an entity whose bones this one's mesh follows, as the clothes on a body do, in place of its own. Attach it to that one with `parent` for it to be in the same place. `null` gives it its own." },
  animation: { $ref: "#/$defs/_play", lazy: true, description: "The animation of its mesh that the entity plays, as `{ name, loop, fade, speed, offset, onEnd }`, or `null` for none. It moves the parts it has tracks for, and the others are yours to move. `$entityGet` with the `prop` `animation` gives what plays: its `name`, `loop`, `speed`, `offset` and whether it has `ended`." },
  parent:   { type: "string", description: "Id of a parent entity, which may be a part of another, such as the bone `anna/hand.R`: this entity's transform becomes relative to it. It never collides with its parent, and with `fixed: true` or `mass: 0` it is part of a parent that moves: what it hits stops the parent. Pass an empty value to detach." },

  translation: point("Position `[x, y, z]` (default `[0, 0, 0]`), or `[x, y]` to leave z as it is (0 on a new entity): the lowest corner of its box before it is turned, whatever its shape, or the origin of a `mesh` or `pivot`. `$entityGet` gives its center as `worldCenter`. This is the position field; there is no `x`/`y`."),
  scale:       point("Size `[sx, sy, sz]` (default `[1, 1, 1]`), or `[sx, sy]` to leave the depth as it is (0, flat, on a new entity). This is the size field; there is no `w`/`h`. A mesh already has a size, which this multiplies: `[1, 1, 1]` is the size it was modeled at, and `[sx, sy]` keeps its depth."),
  rotation:    vec("Rotation quaternion `[qx, qy, qz, qw]` (default `[0, 0, 0, 1]`)."),
  angle:       { type: "number", description: "Z-axis rotation in degrees, converted to `rotation` for you. An entity turns about its center, and a mesh about the origin it was modeled around." },
  rx:          { type: "number", description: "X-axis rotation in degrees, converted to `rotation` for you." },
  ry:          { type: "number", description: "Y-axis rotation in degrees, converted to `rotation` for you." },
  "rotation-velocity": point("Derive `rotation` from a velocity vector `[x, y, z]`, so the entity faces the way it travels."),

  vx: { type: "number", description: "Velocity along X." },
  vy: { type: "number", description: "Velocity along Y." },
  vz: { type: "number", description: "Velocity along Z." },
  spinX: { type: "number", description: "How fast it turns about the x axis, in degrees a second." },
  spinY: { type: "number", description: "How fast it turns about the y axis, in degrees a second." },
  spinZ: { type: "number", description: "How fast it turns about the z axis, in degrees a second: the way `angle` grows, and the only way a body turns in 2D." },
  ax: { type: "number", description: "Constant acceleration along X, added to gravity each step." },
  ay: { type: "number", description: "Constant acceleration along Y, added to gravity each step." },
  az: { type: "number", description: "Constant acceleration along Z, added to gravity each step." },

  mass:        { type: "number", description: "Body mass (default `1`). `0` makes it infinitely heavy, so collisions never move it." },
  restitution: { type: "number", description: "Bounciness from 0 (dead stop, the default) to 1 (no energy lost). Of two bodies that meet, the bouncier one counts." },
  friction:    { type: "number", description: "How much a body holds on to what it touches, from 0 (ice) up (default `0.6`). Two bodies hold by the square root of theirs multiplied." },
  damping:     { type: "number", description: "How much of its velocity and spin it loses, from 0 to 1, overriding the world's `damping`." },
  moveX:       { type: ["number", "null"], description: "Pin the X velocity each step, after gravity and damping, for driven (character-style) movement. A driven body stays upright: what it hits doesn't turn it. Pass `null` to hand the axis back to the simulation." },
  moveY:       { type: ["number", "null"], description: "Pin the Y velocity each step, after gravity and damping, for driven (character-style) movement. Pass `null` to hand the axis back to the simulation." },
  moveZ:       { type: ["number", "null"], description: "Pin the Z velocity each step, after gravity and damping, for driven (character-style) movement. Pass `null` to hand the axis back to the simulation." },
  stepHeight:  { type: "number", description: "Have a body walk, as a character does: how high it goes up a step without jumping (default `0`: it doesn't walk). It goes over what is lower, down steps and slopes without leaving the ground, and along with what it stands on, to which its `moveX`, `moveY` and `moveZ` are relative. It has to stand upright, as a box, a cylinder or a capsule does, and be taller than that. `$entityGet` with the `prop` `standsOn` gives the id of what it stands on, or `null` in the air." },
  maxSlope:    { type: "number", description: "How steep the ground a body with a `stepHeight` stands on may be, in degrees (default `45`). It slides down what is steeper." },
  density:     { type: "number", description: "How heavy a `trigger` is that bodies float in, as a lake is: the mass of as much of it as is 1 along each axis (`1000` for water, in meters and kilograms; default `0`: none float). It carries a body by as much of it as that takes the place of, so one that is lighter for its size floats, and slows it. A box, a ball or another shape, not a mesh, whose bottom may be far below the ground." },

  physics: { type: "boolean", description: "Simulate this entity. Without it the entity is drawn but never stepped." },
  fixed:   { type: "boolean", description: "Immovable body, as a wall or a floor is: things collide with it, but neither they nor gravity move it, whatever its `mass`." },
  fixedRotation: { type: "boolean", description: "Keep a body from being turned by what it touches, as a character that shouldn't fall over. It still turns by the rotation and the spin it is given." },
  pinned:  { type: "boolean", description: "Keep this entity in place on the screen in 2D, whatever the camera does, as a score or a menu is. Its children stay with it." },
  visible: { type: "boolean", description: "Draw this entity (default `true`). While it is hidden, so is all attached to it, whatever its own `visible`." },
  trigger: { type: "boolean", description: "Report collisions without resolving them, so the entity is a sensor rather than a solid." },
  ccd:     { type: "boolean", description: "Continuous collision detection, for a body fast enough to tunnel through a wall in one step." },
  asleep:  { type: "boolean", description: "Whether the body is at rest. One you add `asleep` stays where it is, and costs nothing, until something touches it or takes away what it lies on. Bodies fall asleep by themselves too, once they lie still." },

  color:        { $ref: "#/$defs/_color", description: "RGBA `[r, g, b, a]`, each 0 to 1, alpha 1 if left out (default `[1, 1, 1, 1]`)." },
  uv:           vec("Texture sub-rect `[u, v, w, h]`, for drawing one frame out of an atlas. A `w` of 4 has a texture that repeats (`wrap` on `glTexture`) go across four times."),
  opacity:      { type: "number", description: "Opacity from 0 to 1." },
  texture:      { type: ["string", "null"], description: "Name of a texture loaded with `glTexture`. Pass `null` to take it off, which gives an imported mesh its own back. A box shows the whole of it on every side. A sphere, a cylinder or a cone has it wrapped around, its middle at the front and its top at the top: that of a cylinder or a cone, which run along z, once turned up with `rx: -90`." },
  normalMap:    { type: ["string", "null"], description: "Name of a texture to light the surface with as a normal map, its green pointing up (the OpenGL kind). An imported mesh has its own by default, which `null` gives it back." },
  normalScale:  { type: ["number", "null"], description: "How strongly the normal map perturbs the surface. By default, or once `null`, it is 1, or what the mesh's material says." },
  alphaCutoff:  { type: ["number", "null"], description: "Cuts the entity out by its texture in 3D, as leaves and fences are: what is less solid than this, from 0 to 1, isn't there, and the rest is solid. Its shadow has the same holes. `0.5` suits most, and `0` makes all of it solid. An imported mesh is cut out as its material says. Without it, or once `null`, the entity is as see-through as its texture." },
  doubleSided:  { type: ["boolean", "null"], description: "Draw the entity's triangles from behind too in 3D, as thin things such as leaves and cloth need, or a box or a sphere to be seen from the inside. By default, or once `null`, only their front is drawn, unless an imported mesh's material says otherwise. Shapes without depth, and those with their own `vertices`, always show both sides." },
  lineWidth:    { type: "number", description: "Line width in pixels, read for the `line` and `line-strip` shapes." },
  borderRadius: { type: "number", description: "Corner radius in pixels, rounding the box an entity with depth (`scale[2]` above 0) is drawn as. It replaces the shape's geometry outright, so it is for a quad." },
  shader:       { type: ["string", "null"], description: "Name of a custom shader registered with `glShader`, or `null` for the built-in one." },
  blend:        { type: "string", enum: [...BLEND_MODES], description: "Blend mode (default `\"normal\"`)." },
  emissive:     { type: "boolean", description: "Draw at full color, unlit by the scene's lights." },
  castShadow:   { type: ["boolean", "string", "null"], enum: [true, false, "only", null], description: "Cast a shadow in 3D from every light that has shadows (default `true`, or `false` for an entity that is `emissive` or see-through, by its `opacity`, `color`, `blend` or texture; `null` goes back to it). `\"only\"` casts one without drawing the entity, such as a simple shape that stands in for a detailed one with this `false`. However high something is, it casts one, so set this to `false` on a sky or clouds drawn as a shape over the scene. On a `light`, `true` gives it shadows (default `false`): a `directional` one, the brightest if there are several, or one with a `coneAngle` up to 75. Of the latter up to 16 in view have them at once, those that light the most of it, and up to 4 are the sharpest." },
  billboard:    { type: "boolean", description: "Keep the entity turned to face the camera." },
  depthTest:    { type: "boolean", description: "`false` draws the entity over the rest of a 3D scene, whatever is in front of it, as a marker or a name tag is (default `true`). Of several, the nearer hide the others. It still casts a shadow, unless `castShadow` is `false`." },
  depthBias:    { type: "number", description: "Settles which of two surfaces in the same place is seen in 3D, where they would flicker: `-1` puts the entity over the other, as a poster on a wall or a line on a road is, and `1` under it (default `0`). Of several, the lowest is on top. It moves nothing, and has no effect on the `line`, `line-strip` and `points` types." },
  drawDistance: {
    type: ["number", "object", "null"],
    description: "How far from the camera the entity is still drawn in 3D: it fades out over the last tenth of that, and past it is neither drawn nor casts a shadow, as grass and small things far away needn't. `{ times, least }` goes by how large it is instead: so many times the radius of the ball around it, and at least `least` (default 0). With a whole file as its `mesh`, each of its parts goes by its own size. Zoomed in, with a `fov` under 60, it is drawn as much further as it looks larger. `null`, the default, draws it at any distance. It still collides, and is hit by rays. It has no effect on a `light` or in ortho, and what has a `shader` goes at once.",
  },
  outline:      { type: ["object", "boolean", "null"], description: "Draw a line around the entity in 3D, as what is selected or can be picked up has: `{ color, width, depthTest }` (defaults `[1, 1, 1, 1]`, 3, `true`), or `true` for the defaults. `width` is in pixels of the page, however far the entity is, and `depthTest: false` shows the line through what is in front of it. All that is attached to the entity is within the line too, so a `pivot` can have one around a group, unless it has an `outline` of its own, `false` for none. `null` goes back to that. Entities with the same line share it where they meet on the screen. Text drawn with `msdf` and the `line`, `line-strip` and `points` types have none." },

  // A `light` entity's own inputs, which `collectLights` reads per frame.
  directional: { type: "boolean", description: "Make a `light` shine on everything from one direction, as the sun does, wherever it stands. Up to 8 are on at once, the brightest ones." },
  shadow:    { type: "object", description: "How the shadows of a `directional` light with `castShadow` look: `{ resolution, bias, softness, far }` (defaults 1024, 0.001, 2, 100). A higher `bias` clears grain from surfaces that shadow themselves, but moves shadows away from what casts them. `far` is how far from the camera they go." },
  radius:    { type: "number", description: "How far a `light` reaches, in world units (default `30`)." },
  coneAngle: { type: "number", description: "Angle in degrees from the middle of a `light`'s cone to its edge, so `30` makes a cone 60 degrees wide. `0`, the default, leaves it a point light shining every way." },
  dirX:      { type: "number", description: "X of the direction a `light` shines in (default `0`), turned with the light and its parent. Read only when `directional` or `coneAngle` is set." },
  dirY:      { type: "number", description: "Y of the direction a `light` shines in (default `0`), turned with the light and its parent. Read only when `directional` or `coneAngle` is set." },
  dirZ:      { type: "number", description: "Z of the direction a `light` shines in (default `-1`), turned with the light and its parent. Read only when `directional` or `coneAngle` is set." },
};

/** The fields only one shape reads, which `entityAdd` scopes to that `type`; the
 *  rest apply to every shape. `entityUpdate` has no `type`, so it takes them all. */
const { lineWidth, directional, shadow, radius, coneAngle, dirX, dirY, dirZ, ...SHARED_FIELDS } = ENTITY_FIELDS;

/**
 * Every sibling the entity ops act on themselves. Derived from `ENTITY_FIELDS` so
 * a newly declared field is recognised by the same edit, plus the `entityUpdate`
 * extras that are not shared fields. Anything outside this set, other than the
 * `$` keys the resolver owns (the op and the global step keys), is kept verbatim
 * on the entity's `custom` metadata.
 */
const KNOWN_KEYS = new Set([
  ...Object.keys(ENTITY_FIELDS),
  "type", "pooled", "text", "store",
]);

/** Convert a Z-axis angle (degrees) to a quaternion [qx,qy,qz,qw]. */
function angleToQuat(deg: number): [number, number, number, number] {
  const r = (deg * Math.PI) / 360; // half-angle in radians
  return [0, 0, Math.sin(r), Math.cos(r)];
}

/** Convert an X-axis angle (degrees) to a quaternion [qx,qy,qz,qw]. */
function rxToQuat(deg: number): [number, number, number, number] {
  const r = (deg * Math.PI) / 360;
  return [Math.sin(r), 0, 0, Math.cos(r)];
}

/** Convert a Y-axis angle (degrees) to a quaternion [qx,qy,qz,qw]. */
function ryToQuat(deg: number): [number, number, number, number] {
  const r = (deg * Math.PI) / 360;
  return [0, Math.sin(r), 0, Math.cos(r)];
}

/** Quaternion that rotates [0,0,1] to point along the given velocity direction. */
function quatFromVelocity(vx: number, vy: number, vz: number): [number, number, number, number] {
  const len = Math.sqrt(vx*vx + vy*vy + vz*vz);
  if (len < 1e-6) return [0, 0, 0, 1];
  const nx = vx/len, ny = vy/len, nz = vz/len;
  if (nz < -0.9999) return [1, 0, 0, 0]; // 180° around X
  const qw = Math.sqrt((1 + nz) / 2);
  const s = 1 / (2 * qw);
  return [-ny * s, nx * s, 0, qw];
}

/** Resolve rotation from a resolved param object: "rotation" array, or "angle"/"rx"/"ry"/"rotation-velocity" convenience. */
export function resolveRotation(r: Record<string, unknown>): [number, number, number, number] | undefined {
  if (r["rotation"] !== undefined) return r["rotation"] as [number, number, number, number];
  if (r["rotation-velocity"] !== undefined) {
    const v = r["rotation-velocity"] as number[];
    return quatFromVelocity(v[0], v[1], v[2] ?? 0);
  }
  if (r["angle"] !== undefined) return angleToQuat(Number(r["angle"]));
  if (r["rx"] !== undefined) return rxToQuat(Number(r["rx"]));
  if (r["ry"] !== undefined) return ryToQuat(Number(r["ry"]));
  return undefined;
}

/** The fields that can set a body at rest moving. */
const MOTION_FIELDS = new Set([
  "translation", "scale", "rotation", "angle", "rx", "ry", "parent", "mesh", "group", "mask",
  "vx", "vy", "vz", "ax", "ay", "az", "moveX", "moveY", "moveZ", "stepHeight", "maxSlope", "density", "mass", "physics", "fixed", "trigger",
  "spinX", "spinY", "spinZ", "fixedRotation",
]);

/** Degrees in a radian, which the store keeps spins in. */
const DEGREES = 180 / Math.PI;

/** Whether a field is one that counts for more than what a model says, once given. */
const isGiven = (key: string): key is keyof typeof GIVEN => Object.hasOwn(GIVEN, key);

/** A number of a row as it was written: the digits that 32 bits keep of it. */
function short(value: number): number {
  // A whole number of up to 7 digits is kept as it is
  const whole = value | 0;
  if (whole === value && whole < 1e7 && whole > -1e7) return whole;
  const size = Math.abs(value);
  // Making text of it is slow. One of 32 bits times a power of 10 this small is exact, so it rounds to the same digits
  if (size < 1e-6 || size >= 1e7 || Math.fround(value) !== value) return Number(value.toPrecision(7));
  let scale = 1;
  while (size * scale < 1e6) scale *= 10;
  return Math.sign(value) * Math.floor(size * scale + 0.5) / scale;
}

/** `many` numbers of what an entity has as its own, from one of its place, rotation or size on. */
function readOwn(store: EntityStore, slot: number, at: number, many: number): number[] {
  const own = store.ownNumbers(slot), b = store.ownBase(slot) + at, numbers: number[] = [];
  for (let k = 0; k < many; k++) numbers.push(short(own[b + k]));
  return numbers;
}

/** Write `many` numbers from `at` on. One that is left out stays as it is. */
function write(to: Float32Array, at: number, values: number[], many: number): void {
  for (let k = 0; k < many; k++) if (values[k] !== undefined) to[at + k] = values[k];
}

/**
 * Make an entity's own fields quick to read and copy, after it got new ones. V8 keeps an object that is given many keys
 * one by one as a dictionary, which is slow to copy, as each `$entityGet` does. A copy of it is an ordinary object again.
 */
function packOwn(meta: EntityMeta): void {
  meta.custom = { ...meta.custom };
}

/** Build a plain object from entity slot. */
function entityToObject(store: EntityStore, slot: number): Record<string, unknown> {
  const { motion } = store, v = slot * MOTION;
  const m = store.meta[slot]!;
  return {
    id: m.id, group: m.group, type: m.type,
    translation: readOwn(store, slot, F_TX, 3),
    scale: readOwn(store, slot, F_SX, 3),
    rotation: readOwn(store, slot, F_QX, 4),
    vx: motion[v + M_VX], vy: motion[v + M_VX + 1], vz: motion[v + M_VX + 2],
    spinX: motion[v + M_WX] * DEGREES, spinY: motion[v + M_WY] * DEGREES, spinZ: motion[v + M_WZ] * DEGREES,
    mass: motion[v + M_MASS],
    ...m.custom,
  };
}

/**
 * The middle of what an entity takes up in the world, in the first 3 numbers of a shared array that the next call
 * overwrites. A pivot is only a point, as is one whose mesh isn't registered.
 */
function findCenter(store: EntityStore, slot: number): Float64Array {
  const box = store.getBox(slot);
  if (store.rows[slot * STRIDE + F_FLAGS] & FLAG_ORIGIN && !store.findMesh(slot)) return box;
  for (let k = 0; k < 3; k++) box[k] += box[k + 3] / 2;
  return box;
}

type Read = (store: EntityStore, slot: number) => unknown;

const _drawn = new Float64Array(7);

const readMeta = (read: (meta: EntityMeta) => unknown): Read => (store, slot) => read(store.meta[slot]!);
const readFlag = (flag: number): Read => (store, slot) => (store.rows[slot * STRIDE + F_FLAGS] & flag) !== 0;
const readMotion = (at: number): Read => (store, slot) => store.motion[slot * MOTION + at];
const readSpin = (at: number): Read => (store, slot) => store.motion[slot * MOTION + at] * DEGREES;
const readPace = (at: number): Read => (store, slot) => {
  const pace = store.motion[slot * MOTION + at];
  return Number.isNaN(pace) ? null : pace;
};
const readRow = (at: number): Read => (store, slot) => short(store.rows[slot * STRIDE + at]);
/** An attached entity has its place, rotation and size as its own, and the rest as any other. */
const readNumber = (at: number): Read => at < F_OPACITY ? (store, slot) => short(store.ownNumbers(slot)[store.ownBase(slot) + at]) : readRow(at);
const readNumbers = (at: number, many: number): Read => at < F_OPACITY
  ? (store, slot) => readOwn(store, slot, at, many)
  : (store, slot) => Array.from(store.rows.subarray(slot * STRIDE + at, slot * STRIDE + at + many), short);

/** The properties that are a list of numbers: where the first is, and how many there are. */
const LISTS: [prop: string, at: number, many: number][] = [
  ["translation", F_TX, 3], ["scale", F_SX, 3], ["rotation", F_QX, 4], ["color", F_CR, 4], ["uv", F_U, 4],
];

/** What reads each number of those by its path, such as `translation.0`, without the rest of the list. */
const ITEM_READERS = new Map(LISTS.flatMap(([prop, at, many]) =>
  Array.from({ length: many }, (_, k): [string, Read] => [`${prop}.${k}`, readNumber(at + k)])));

/**
 * What reads a single number by a short name, such as `tx` or `v`, and what an entity has of its mesh.
 * An entity's own field of that name goes before it.
 */
const SHORT_READERS = new Map<string, Read>([
  ...Object.entries(FIELD_OFFSETS).map(([prop, at]): [string, Read] => [prop, readNumber(at)]),
  ["parts", readMeta(meta => (meta.parts ?? []).map(({ name }) => partId(meta.id, name)))],
  ["bounds", (store, slot) => {
    const { bounds } = store.findMesh(slot) ?? {};
    return bounds ? { min: Array.from(bounds.min), max: Array.from(bounds.max) } : null;
  }],
]);

/** What reads each property an entity has besides its own fields, which can't have these names. */
const READERS = new Map<string, Read>([
  ...Object.entries(MOTION_OFFSETS).map(([prop, at]): [string, Read] => [prop, readMotion(at)]),
  ...LISTS.map(([prop, at, many]): [string, Read] => [prop, readNumbers(at, many)]),
  ...Object.entries<Read>({
    id: readMeta(meta => meta.id),
    type: readMeta(meta => meta.type),
    group: readMeta(meta => meta.group),
    mask: readMeta(meta => meta.mask ?? null),
    vertices: readMeta(meta => meta.vertices ?? null),
    mesh: readMeta(meta => meta.meshId ?? null),
    skeleton: readMeta(meta => meta.skeleton ?? null),
    animation: readMeta(({ animation }) => {
      if (!animation?.name) return null;
      const { name, loop, speed, time, ended } = animation;
      return { name, loop, speed, offset: time ?? 0, ended };
    }),
    texture: readMeta(meta => meta.textureName ?? null),
    normalMap: readMeta(meta => meta.normalMap ?? null),
    normalScale: readMeta(meta => meta.normalScale ?? 1),
    alphaCutoff: readMeta(meta => meta.alphaCutoff ?? null),
    doubleSided: readMeta(meta => meta.doubleSided ?? null),
    depthTest: readMeta(meta => meta.depthTest ?? true),
    depthBias: readMeta(meta => meta.depthBias ?? 0),
    drawDistance: readMeta(meta => meta.drawDistance ?? null),
    outline: readMeta(meta => meta.outline ?? null),
    lineWidth: readMeta(meta => meta.lineWidth ?? null),
    shader: readMeta(meta => meta.shader ?? null),
    blend: readMeta(meta => meta.blend ?? "normal"),
    directional: readMeta(meta => !!meta.directional),
    shadow: readMeta(meta => meta.shadow ?? null),
    radius: readMeta(meta => meta.radius ?? null),
    coneAngle: readMeta(meta => meta.coneAngle ?? null),
    dirX: readMeta(meta => meta.dirX ?? null),
    dirY: readMeta(meta => meta.dirY ?? null),
    dirZ: readMeta(meta => meta.dirZ ?? null),
    visible: (store, slot) => !(store.rows[slot * STRIDE + F_FLAGS] & FLAG_HIDDEN),
    physics: readFlag(FLAG_PHYSICS),
    fixed: readFlag(FLAG_FIXED),
    trigger: readFlag(FLAG_TRIGGER),
    ccd: readFlag(FLAG_CCD),
    asleep: readFlag(FLAG_SLEEPING),
    fixedRotation: readFlag(FLAG_FIXED_ROTATION),
    pinned: readFlag(FLAG_PINNED),
    opacity: readRow(F_OPACITY),
    moveX: readPace(M_MOVE_X),
    moveY: readPace(M_MOVE_Y),
    moveZ: readPace(M_MOVE_Z),
    stepHeight: readMotion(M_STEP),
    maxSlope: readMotion(M_SLOPE),
    density: readMotion(M_DENSITY),
    standsOn: (store, slot) => {
      const on = store.motion[slot * MOTION + M_STAND], meta = on > 0 ? store.meta[on - 1] : null;
      return meta ? meta.owner ?? meta.id : null;
    },
    spinX: readSpin(M_WX),
    spinY: readSpin(M_WY),
    spinZ: readSpin(M_WZ),
    angle: (store, slot) => {
      const own = store.ownNumbers(slot), q = store.ownBase(slot) + F_QX;
      return short(2 * Math.atan2(own[q + 2], own[q + 3]) * DEGREES);
    },
    worldX: readRow(F_TX),
    worldY: readRow(F_TX + 1),
    worldZ: readRow(F_TX + 2),
    worldCenter: (store, slot) => Array.from(findCenter(store, slot).subarray(0, 3), short),
    drawn: (store, slot) => Array.from(store.readDrawn(slot, _drawn).subarray(0, 3), short),
    drawnRotation: (store, slot) => Array.from(store.readDrawn(slot, _drawn).subarray(3, 7), short),
  }),
]);

/** The names an editor offers for a property, which may also be one of the entity's own fields. */
const PROP_NAMES = [...new Set([...READERS.keys(), ...SHORT_READERS.keys()])];

/** The `prop` of an op that reads entities: a property, or several. */
const PROPS = { type: ["string", "array"], items: { type: "string", examples: PROP_NAMES }, examples: PROP_NAMES } satisfies P;

/** One property of an entity, or `null` if it has none of that name. */
function readProp(store: EntityStore, slot: number, prop: string): unknown {
  const read = READERS.get(prop);
  if (read) return read(store, slot);
  const { custom } = store.meta[slot]!;
  return prop in custom ? custom[prop] : SHORT_READERS.get(prop)?.(store, slot) ?? null;
}

/**
 * What a step gets of an entity: all of it, the property its `prop` names, or an object with those a list of them names.
 * One that measured how far away the entity is gives that as its `distance`.
 */
function readAsked(store: EntityStore, slot: number, step: Step, prop: unknown, distance?: number): unknown {
  if (!("prop" in step)) {
    const entity = entityToObject(store, slot);
    if (distance !== undefined) entity.distance = distance;
    return entity;
  }
  if (!Array.isArray(prop)) return prop === "distance" && distance !== undefined ? distance : readProp(store, slot, String(prop));
  const asked: Record<string, unknown> = {};
  for (const name of prop) asked[name] = readAsked(store, slot, step, name, distance);
  return asked;
}

/** What reads a property, or with a path, such as `stats.hp`, what is there in it. It is found once, to read many entities with. */
function findReader(field: string): Read {
  const item = ITEM_READERS.get(field);
  if (item) return item;
  const [prop] = field.split(".", 1), path = field.slice(prop.length + 1);
  const read = READERS.get(prop) ?? (SHORT_READERS.has(prop) ? (store, slot) => readProp(store, slot, prop) : readMeta(({ custom }) => custom[prop]));
  return path === "" ? read : (store, slot) => getNestedValue(read(store, slot), path);
}

/** How far the center of an entity is from a point in the world, which counts z only if it has one. */
function measure(store: EntityStore, slot: number, point: Vec): number {
  const center = findCenter(store, slot);
  const dx = center[0] - point[0], dy = center[1] - point[1], dz = point.length > 2 ? center[2] - point[2] : 0;
  return Math.sqrt(dx * dx + dy * dy + dz * dz);
}

/** The `within` of a step: how far to look, which is anywhere without it. */
function readReach(op: string, step: Step, within: unknown): number {
  if (!("within" in step)) return Infinity;
  if (typeof within === "number" && within >= 0) return within;
  throw new Error(`$${op}: \`within\` is how far to look, a number from 0 up, not ${String(within)}`);
}

/** What is read of an entity besides its own fields: all that `entityToObject` gives, and where it is in the world. */
const GIVEN_KEYS = new Set([
  "id", "group", "type", "translation", "scale", "rotation", "vx", "vy", "vz", "spinX", "spinY", "spinZ", "mass",
  "worldX", "worldY", "worldZ", "worldCenter",
]);

/** Keep the own fields of an entity as they are in an object that was read of it. The rest may have changed since, so that isn't. */
function saveOwn(store: EntityStore, read: Record<string, unknown>, id: string): void {
  const meta = store.meta[store.slot(id)]!, { custom } = meta;
  let hasNew = false;
  for (const key in read) {
    const value = read[key];
    // Most of it is as it was
    if (custom[key] === value && value !== undefined) continue;
    // A search adds how far away it is
    if (GIVEN_KEYS.has(key) || isOwnedKey(key) || (key === "distance" && !Object.hasOwn(custom, key))) continue;
    if (KNOWN_KEYS.has(key)) throw new Error(`$entityUpdate: only an entity's own fields are saved from what was read of it, so give \`${key}\` beside \`$entityUpdate\``);
    hasNew ||= !Object.hasOwn(custom, key);
    custom[key] = value;
  }
  if (hasNew) packOwn(meta);
}

/** Have entities play what a step's `animation` says, which is as it was written. */
function animate(store: EntityStore, ids: string[], step: Step, context: Context): unknown {
  const written = step.animation;
  const { onEnd, ...options }: Record<string, unknown> = isObject(written) && !isStep(written) ? written : {};
  return resolve(isStep(written) || written === null ? written : options, context, given => {
    if (given === undefined) return null;
    const { name, loop, fade, speed, offset } = isObject(given) ? given : { name: null };
    for (const id of ids) {
      const meta = store.meta[store.slot(id)];
      if (meta) setAnimation(store, meta, {
        name: name == null ? name : String(name),
        loop: loop == null ? undefined : toBooleanValue(loop),
        fade: fade == null ? undefined : Number(fade),
        speed: speed == null ? undefined : Number(speed),
        offset: offset == null ? undefined : Number(offset),
        onEnd: onEnd === undefined ? undefined : () => { void runStepsDetached(onEnd, context, { step, logAs: "Error in the `onEnd` of an animation:" }); },
      });
    }
    store.onChange?.();
    return null;
  });
}

/**
 * Have an entity whose place, size or rotation was set be drawn as it is now, not on its way there from the step before.
 * Only a body goes there, as a platform does that is moved a bit in each step: nothing else goes on in steps.
 */
function settleSet(store: EntityStore, slot: number, isTurned: boolean): void {
  const isBody = (store.rows[slot * STRIDE + F_FLAGS] & FLAG_PHYSICS) !== 0;
  if (isTurned || !isBody) store.settle(slot, !isBody);
}

export class EntityNode extends Node {

  static schemaDefs = {
    // A `_vec` of 2 or 3 components, so a vector op's result fits one; its
    // length is checked when the op that takes it runs.
    _point: {
      anyOf: [{ $ref: "#/$defs/_vec", minItems: 2, maxItems: 3 }],
      description: "A point in space, `[x, y]`, or `[x, y, z]` in 3D. A 2D point meets a 3D one at `z = 0`.",
    },
    _play: {
      anyOf: [{ type: "null" }, {
        type: "object",
        properties: {
          name:   { anyOf: [{ type: "null" }, { $ref: "#/$defs/strOrExpr" }], description: "The animation, by its name in the file. The one that plays already goes on, and one that has ended plays again. `null` goes back to the pose the mesh was made in. Without it, only the others that are given change." },
          loop:   { $ref: "#/$defs/boolOrExpr", description: "Play it again and again (default `false`: once, staying as it ends)." },
          fade:   { $ref: "#/$defs/numOrExpr", description: "Seconds to go over to it from the pose before (default `0`, at once)." },
          speed:  { $ref: "#/$defs/numOrExpr", description: "How fast it plays (default `1`): `2` for twice as fast, `-1` for backwards, `0` to hold it." },
          offset: { $ref: "#/$defs/numOrExpr", description: "Seconds into it to play from. `0` starts it over." },
          onEnd:  { $ref: "#/$defs/steps", description: "Steps run when it gets to its end. Not run for one with `loop`, nor when another takes over." },
        },
        additionalProperties: false,
      }],
      description: "Which animation an entity plays, and how.",
    },
    _entity: {
      type: "object",
      description: "An entity as `$entityGet`, `$entityList` and `$entityNearest` give it: its own fields, then any others it was given.",
      properties: {
        id: { type: "string", description: "Its id." },
        group: { type: "string", description: "Its collision group." },
        type: { type: "string", description: "Its shape." },
        translation: { type: "array", items: { type: "number" }, minItems: 3, maxItems: 3, description: "Its position, `[x, y, z]`, relative to its parent." },
        scale: { type: "array", items: { type: "number" }, minItems: 3, maxItems: 3, description: "Its size, `[x, y, z]`, or for a mesh what its geometry is multiplied by." },
        rotation: { type: "array", items: { type: "number" }, minItems: 4, maxItems: 4, description: "Its rotation as a quaternion, `[x, y, z, w]`." },
        vx: { type: "number", description: "Its velocity along x." },
        vy: { type: "number", description: "Its velocity along y." },
        vz: { type: "number", description: "Its velocity along z." },
        spinX: { type: "number", description: "How fast it turns about x, in degrees a second." },
        spinY: { type: "number", description: "How fast it turns about y, in degrees a second." },
        spinZ: { type: "number", description: "How fast it turns about z, in degrees a second." },
        mass: { type: "number", description: "Its mass." },
      },
    },
  };

  static schema: JexsNodeSchema = {
    entityInit: {
      type: "string",
      output: "null",
      markdownDescription: "Creates an entity store under the name in `entityInit`, replacing one already there. Entity, physics and gl ops act on it: by that name in their `store` sibling, or on their own when it is the only store.\nPass `width` and `height` to define the world bounds.",
      examples: [
        "{ \"$entityInit\": \"world\", \"width\": 800, \"height\": 600 }",
      ],
      siblings: {
        width: {
          type: "number",
          description: "World width in pixels (default `800`).",
        },
        height: {
          type: "number",
          description: "World height in pixels (default `600`).",
        },
        shared: SHARED_SIBLING,
      },
    },
    entityAdd: {
      type: "string",
      output: "null",
      markdownDescription: "Adds an entity to the store, under the id in `entityAdd`. One that has the id already is removed first, along with its children.\nThe transform is `translation` / `scale` / `rotation` (there is no `x`/`y`/`w`/`h`); `angle`, `rx`, `ry` and `rotation-velocity` are shorthands that build the quaternion for you.\nSet `physics: true` to simulate it and `fixed: true` for an immovable body, and `pooled: true` to reuse a pooled slot.\nAny sibling not listed here is kept verbatim on the entity's `custom` metadata.",
      examples: [
        "{ \"$entityAdd\": \"player\", \"type\": \"quad\", \"translation\": [100, 100, 0], \"scale\": [32, 32, 1], \"color\": [1,0,0,1] }",
      ],
      siblings: {
        type: {
          type: "string",
          enum: [...ENTITY_TYPES],
          default: "quad",
          markdownDescription: "Entity shape (default `\"quad\"`). A shape with depth (`scale[2]` above 0) is drawn solid and flat otherwise, so a `circle` is a disc or a cylinder and a `triangle` a triangle or a cone. A `cylinder`, a `capsule` (a cylinder with round ends) and a `cone` run along z. It collides as the shape it is drawn as, turned as it is.\n`line`, `line-strip` and `points` take their geometry from `vertices`; `mesh` draws the mesh named by `mesh`, its geometry multiplied by `scale`, and collides against its triangles, or as its bounding box against another mesh; `light` and `pivot` are never drawn. Up to 256 lights are on in view at once.",
          variants: {
            light: {
              siblings: { radius },
              // A direction means nothing to a light that shines every way.
              variants: {
                directional: { ...directional, siblings: { dirX, dirY, dirZ, shadow } },
                coneAngle: { ...coneAngle, siblings: { dirX, dirY, dirZ } },
              },
            },
            line: { siblings: { lineWidth } },
            "line-strip": { siblings: { lineWidth } },
          },
        },
        ...SHARED_FIELDS,
        // A new entity starts from the defaults; `entityUpdate` leaves an omitted field as it is.
        blend: { ...SHARED_FIELDS.blend, default: "normal" },
        pooled: {
          type: "boolean",
          description: "Reuse a pooled slot for this entity.",
        },
        store: STORE_SIBLING,
      },
    },
    entityRemove: {
      ...IDS,
      output: "null",
      markdownDescription: "Removes an entity from the store by id, or each of a list of ids, and its children with it. With `pooled: true` its slot is kept for the next `entityAdd` of the same `type` that is also `pooled`.",
      examples: [
        "{ \"$entityRemove\": \"bullet-1\" }",
        "{ \"$entityRemove\": { \"$entityList\": \"bullets\", \"prop\": \"id\" } }",
      ],
      siblings: {
        pooled: {
          type: "boolean",
          description: "Release to pool instead of removing (default `false`).",
        },
        store: STORE_SIBLING,
      },
    },
    entityMove: {
      ...IDS,
      output: "null",
      markdownDescription: "Moves and/or turns an entity, or each of a list of ids to the same place: its `translation`, and its `rotation` or one of the shorthands that build it. Cheaper than `entityUpdate` for transform-only changes.",
      examples: [
        "{ \"$entityMove\": \"player\", \"translation\": { \"$vectorAdd\": [{ \"$entityGet\": \"player\", \"prop\": \"translation\" }, [4, 0]] } }",
      ],
      siblings: {
        translation: ENTITY_FIELDS.translation,
        rotation: ENTITY_FIELDS.rotation,
        angle: ENTITY_FIELDS.angle,
        rx: ENTITY_FIELDS.rx,
        ry: ENTITY_FIELDS.ry,
        "rotation-velocity": ENTITY_FIELDS["rotation-velocity"],
        store: STORE_SIBLING,
      },
    },
    entityUpdate: {
      type: ["string", "array", "object"],
      items: { type: ["string", "object"] },
      output: "null",
      markdownDescription: "Updates writable fields on an existing entity, by its id. Every field `entityAdd` takes (except `type` and `pooled`, both fixed once a slot is allocated), plus `text`. Nothing happens when no entity has that id.\n\nIt also takes an entity as `$entityGet`, `$entityList` or `$entityNearest` gave it, and saves all of your own fields as they are in it now, such as `hp` after `$setVars` of `h.hp`. What the engine keeps, such as `translation`, `rotation` or `vx`, may have changed since it was read, so that is only written when given beside `$entityUpdate`.\n\nA list updates each of the entities in it, with the same values: a list or an object given as one is shared by them.",
      examples: [
        "{ \"$entityUpdate\": \"player\", \"translation\": [{ \"$var\": \"x\" }, 0, 0], \"color\": [1, 0, 0, 1] }",
        "[{ \"$entityGet\": \"horse\", \"$as\": \"h\" }, { \"$setVars\": { \"h.hp\": { \"$subtract\": [{ \"$var\": \"h.hp\" }, 5] }, \"h.scared\": true } }, { \"$entityUpdate\": { \"$var\": \"h\" } }]",
        "{ \"$entityUpdate\": [\"rain\", \"glow\"], \"visible\": false }",
        "{ \"$entityUpdate\": { \"$entityList\": \"built\", \"where\": { \"kind\": \"bed\" }, \"prop\": \"id\" }, \"taken\": false }",
      ],
      siblings: {
        ...ENTITY_FIELDS,
        text: {
          description: "Text to draw on the entity: `{ content, font, fill }`, or a bare string for the content alone. What is left out stays as it is, or starts as `16px sans-serif` in white.",
        },
        store: STORE_SIBLING,
      },
    },
    entityClear: {
      output: "null",
      markdownDescription: "Removes all entities from the store and triggers a re-render.",
      siblings: { store: STORE_SIBLING },
    },
    entityList: {
      type: ["string", "boolean"],
      enum: [true],
      output: { type: "array", items: { $ref: "#/$defs/_entity" } },
      markdownDescription: "Lists the entities of a group, or with `true` those of all groups, in no order to count on.\n`type` narrows it to one shape, `where` to those with certain properties, and `near` with `within` to those around a point, the nearest first. `prop` gives only that property of each, or an object with those of a list, which is much faster for many entities.",
      examples: [
        "{ \"$entityList\": \"enemies\" }",
        "{ \"$entityList\": true, \"type\": \"light\", \"prop\": \"id\" }",
        "{ \"$entityList\": \"enemies\", \"where\": { \"state\": \"asleep\", \"hp\": { \"above\": 0 } } }",
        "{ \"$entityList\": \"enemies\", \"near\": { \"$entityGet\": \"player\", \"prop\": \"worldCenter\" }, \"within\": 150, \"limit\": 5 }",
        "{ \"$foreach\": { \"$entityList\": \"enemies\", \"prop\": [\"id\", \"hp\"] }, \"item\": \"e\", \"do\": { \"$entityUpdate\": { \"$var\": \"e.id\" }, \"visible\": { \"$gt\": [{ \"$var\": \"e.hp\" }, 0] } } }",
      ],
      siblings: {
        ...FILTERS,
        near: point("A point in the world to list them from, the nearest first, each with its `distance` from it. It goes by the center of each, which `$entityGet` gives as `worldCenter`: that of a mesh is the middle of its bounds, and a `pivot` is a point. With `[x, y]`, how far away things are along z doesn't count."),
        limit: { type: "number", description: "Give at most this many." },
        store: STORE_SIBLING,
      },
      variantBy: "sibling",
      variants: {
        prop: {
          ...PROPS,
          output: "array",
          description: "The property to give of each, any that `$entityGet` takes, and with `near` its `distance` too. With a list, such as `[\"id\", \"hp\"]`, each is an object with those. Omit it for the full entity objects.",
          outputDescription: "That property of each entity, or an object with those of the list.",
        },
      },
    },
    entityNearest: {
      type: ["string", "boolean"],
      enum: [true],
      output: { $ref: "#/$defs/_entity" },
      outputDescription: "The nearest entity, with its `distance` from the point, or `null` when there is none.",
      markdownDescription: "Returns the entity of a group, or with `true` of all groups, closest to a point in the world, with an added `distance` field. It goes by the center of each, which `$entityGet` gives as `worldCenter`. For several, `$entityList` takes `near`.",
      examples: [
        "{ \"$entityNearest\": \"enemies\", \"x\": 400, \"y\": 300, \"within\": 200, \"where\": { \"hp\": { \"above\": 0 } } }",
        "[{ \"$entityGet\": \"player\", \"prop\": \"worldCenter\", \"$as\": \"at\" }, { \"$entityNearest\": \"enemies\", \"x\": { \"$var\": \"at.0\" }, \"y\": { \"$var\": \"at.1\" } }]",
      ],
      siblings: {
        x: {
          type: "number",
          description: "X of the point.",
        },
        y: {
          type: "number",
          description: "Y of the point.",
        },
        z: {
          type: "number",
          description: "Z of the point. Without it, how far away things are along z doesn't count.",
        },
        ...FILTERS,
        store: STORE_SIBLING,
      },
      variantBy: "sibling",
      variants: {
        prop: {
          ...PROPS,
          output: "any",
          description: "The property to give of it, any that `$entityGet` takes, or its `distance`. With a list, such as `[\"id\", \"distance\"]`, it gives an object with those. Omit it for the full entity object.",
          outputDescription: "That property's value, or an object with those of the list. `null` when there is no entity.",
        },
      },
    },
    entityGet: {
      type: "string",
      markdownDescription: "Gets a single property, several, or the full object for an entity. Pass `id` as the value and `prop` for a single field, or a list of them for an object with those.\nOmit `prop` to get the full entity object. Supports the fields of `$entityAdd`, your own included, plus `id`, `worldX`, `worldY`, `worldZ`, and `worldCenter`, the `[x, y, z]` of its center. `drawn` is where it is drawn in this frame, `[x, y, z]`: a body goes on in steps, and is drawn between two of them, so what follows it on the screen, as a camera, goes by that. `drawnRotation` is how it is turned there, `[x, y, z, w]`.\nSingle numbers have short names: `tx`, `ty`, `tz` of `translation`, `sx`, `sy`, `sz` of `scale`, `qx`, `qy`, `qz`, `qw` of `rotation`, and `u`, `v`, `uW`, `uH` of `uv`. `parts` is the ids of what it has of its mesh, such as `boat1/motor`, and `bounds` the box of that mesh as it was made, `{ min, max }`. A field of your own with one of those names goes before it.",
      output: { $ref: "#/$defs/_entity" },
      outputDescription: "The entity, or `null` for an id the store doesn't have.",
      examples: [
        "{ \"$entityGet\": \"player\", \"prop\": \"translation\" }",
        "{ \"$entityGet\": \"player\", \"prop\": [\"id\", \"hp\"] }",
      ],
      siblings: {
        store: STORE_SIBLING,
      },
      variants: {
        prop: {
          ...PROPS,
          output: "any",
          description: "Property name to get, or a list of them for an object with each (omit to return the full entity object).",
          outputDescription: "That property's value, or an object with those of the list.",
        },
      },
    },
  };

  /** This resolver's entity stores, by the name `entityInit` or `glInit` gave each. */
  readonly stores = new Map<string, EntityStore>();

  /** The resolver's EntityNode, which holds its stores. Static, since every
   *  method on a Node registers as an op. */
  private static of(context: Context): EntityNode {
    const node = getResolver(context).getNode("entityInit");
    if (!(node instanceof EntityNode)) throw new Error("Entity stores need the EntityNode registered: it comes with @jexs/physics");
    return node;
  }

  /** Registers a store under a name, replacing one already there: `glInit`'s. */
  static addStore(context: Context, name: string, store: EntityStore): void {
    store.name = name;
    EntityNode.of(context).stores.set(name, store);
  }

  static removeStore(context: Context, name: string): void {
    EntityNode.of(context).stores.delete(name);
  }

  /** The store a step names in its `store` sibling, or the only one when it names none. */
  static getStore(context: Context, name: unknown): EntityStore {
    const stores = EntityNode.of(context).stores;
    if (name !== undefined && name !== null) {
      const store = stores.get(String(name));
      if (!store) throw new Error(`No entity store named "${String(name)}": entityInit or glInit makes one`);
      return store;
    }
    if (stores.size === 1) return stores.values().next().value!;
    throw new Error(stores.size === 0
      ? "No entity store: entityInit or glInit makes one"
      : `There are ${stores.size} entity stores (${[...stores.keys()].join(", ")}): name one with \`store\``);
  }


  // ── entityInit ──────────────────────────────────────────────────────

  entityInit(value: string, r: Readonly<Record<string, unknown>>, context: Context): unknown {
    const id = value;
    const store = new EntityStore();
    store.threaded = r["shared"] === true;
    store.width  = r["width"]  !== undefined ? Number(r["width"])  : 800;
    store.height = r["height"] !== undefined ? Number(r["height"]) : 600;
    store.virtualWidth  = store.width;
    store.virtualHeight = store.height;
    EntityNode.addStore(context, id, store);
    return null;
  }

  // ── entityAdd ───────────────────────────────────────────────────────

  entityAdd(value: string, r: Readonly<Record<string, unknown>>, context: Context, def: Step): unknown {
    const store = EntityNode.getStore(context, r.store);
    const keys = Object.keys(def);

    const id     = value;
    const type   = (r["type"] ? String(r["type"]) : "quad") as EntityMeta["type"];
    const pooled = r["pooled"] !== undefined && toBooleanValue(r["pooled"]);

    const meshId = r["mesh"] != null ? String(r["mesh"]) : null;

    // A 2D `[x, y]` puts a new entity at z 0 and keeps it flat; a mesh's scale
    // multiplies its geometry, so without z it keeps the mesh's own depth.
    let translation: [number, number, number] | undefined;
    if (r["translation"] !== undefined) {
      const t = r["translation"] as number[];
      translation = [t[0], t[1], t[2] ?? 0];
    }

    let scale: [number, number, number] | undefined;
    if (r["scale"] !== undefined) {
      const s = r["scale"] as number[];
      scale = [s[0], s[1], s[2] ?? (type === "mesh" ? 1 : 0)];
    }

    const old = store.slot(id);
    if (old !== -1) {
      wakeAround(store, old);
      store.remove(id);
    }

    const slot = store.add(
      id, type,
      r["group"] ? String(r["group"]) : "default",
      r["mask"]  ? r["mask"]  as string[] : undefined,
      r["vertices"] ? r["vertices"] as number[] : undefined,
      {
        translation,
        scale,
        rotation:    resolveRotation(r),
        color:       (r["color"] ?? undefined) as number[] | undefined,
        vx:          r["vx"]          !== undefined ? Number(r["vx"])          : undefined,
        vy:          r["vy"]          !== undefined ? Number(r["vy"])          : undefined,
        vz:          r["vz"]          !== undefined ? Number(r["vz"])          : undefined,
        spinX:       r["spinX"]       !== undefined ? Number(r["spinX"])       : undefined,
        spinY:       r["spinY"]       !== undefined ? Number(r["spinY"])       : undefined,
        spinZ:       r["spinZ"]       !== undefined ? Number(r["spinZ"])       : undefined,
        ax:          r["ax"]          !== undefined ? Number(r["ax"])          : undefined,
        ay:          r["ay"]          !== undefined ? Number(r["ay"])          : undefined,
        az:          r["az"]          !== undefined ? Number(r["az"])          : undefined,
        mass:        r["mass"]        !== undefined ? Number(r["mass"])        : undefined,
        restitution: r["restitution"] !== undefined ? Number(r["restitution"]) : undefined,
        friction:    r["friction"]    !== undefined ? Number(r["friction"])    : undefined,
        damping:     r["damping"]     !== undefined ? Number(r["damping"])     : undefined,
        moveX:       r["moveX"]       != null ? Number(r["moveX"])       : null,
        moveY:       r["moveY"]       != null ? Number(r["moveY"])       : null,
        moveZ:       r["moveZ"]       != null ? Number(r["moveZ"])       : null,
        stepHeight:  r["stepHeight"]  != null ? Number(r["stepHeight"])  : undefined,
        maxSlope:    r["maxSlope"]    != null ? Number(r["maxSlope"])    : undefined,
        density:     r["density"]     != null ? Number(r["density"])     : undefined,
        visible: r["visible"] !== undefined ? toBooleanValue(r["visible"]) : undefined,
        physics: r["physics"] !== undefined ? toBooleanValue(r["physics"]) : undefined,
        fixed:   r["fixed"]   !== undefined ? toBooleanValue(r["fixed"])   : undefined,
        trigger: r["trigger"] !== undefined ? toBooleanValue(r["trigger"]) : undefined,
        ccd:     r["ccd"]     !== undefined ? toBooleanValue(r["ccd"])     : undefined,
        pinned:  r["pinned"]  !== undefined ? toBooleanValue(r["pinned"])  : undefined,
        fixedRotation: r["fixedRotation"] !== undefined ? toBooleanValue(r["fixedRotation"]) : undefined,
        uv:      r["uv"] ? r["uv"] as [number, number, number, number] : undefined,
      },
      pooled,
    );

    const meta = store.meta[slot]!;
    if (meshId)                         meta.meshId       = meshId;
    if (r["skeleton"])                  meta.skeleton     = String(r["skeleton"]);
    for (const key of Object.keys(LOOKS)) if (isLook(key) && r[key] != null) setLook(meta, key, r[key]);
    if (r["lineWidth"])                 meta.lineWidth    = Number(r["lineWidth"]);
    if (r["opacity"]      !== undefined) store.rows[slot * STRIDE + F_OPACITY] = Number(r["opacity"]);
    if (r["borderRadius"] !== undefined) meta.borderRadius = Number(r["borderRadius"]);
    if (r["billboard"]    !== undefined) meta.billboard   = !!r["billboard"];
    if (r["directional"]  !== undefined) meta.directional = toBooleanValue(r["directional"]);
    if (isObject(r["shadow"]))           meta.shadow      = r["shadow"];
    if (r["radius"]       !== undefined) meta.radius      = Number(r["radius"]);
    if (r["coneAngle"]    !== undefined) meta.coneAngle   = Number(r["coneAngle"]);
    if (r["dirX"]         !== undefined) meta.dirX        = Number(r["dirX"]);
    if (r["dirY"]         !== undefined) meta.dirY        = Number(r["dirY"]);
    if (r["dirZ"]         !== undefined) meta.dirZ        = Number(r["dirZ"]);

    for (const key of keys) {
      if (!KNOWN_KEYS.has(key) && !isOwnedKey(key)) meta.custom[key] = r[key];
    }
    packOwn(meta);

    // `add` packed the collision arrays before the mesh was set.
    store.repackCollision(slot);

    if (r["parent"] !== undefined) {
      store.setParent(id, r["parent"] ? String(r["parent"]) : undefined);
    }
    fitParts(store, id);
    if (toBooleanValue(r["asleep"])) setAsleep(store, id, true);

    store.onChange?.();
    return "animation" in def ? animate(store, [id], def, context) : null;
  }

  // ── entityRemove ────────────────────────────────────────────────────

  entityRemove(value: string | string[], r: Readonly<Record<string, unknown>>, context: Context): unknown {
    const store = EntityNode.getStore(context, r.store);
    const pooled = r["pooled"] !== undefined && toBooleanValue(r["pooled"]);
    for (const id of [value].flat()) {
      const slot = store.slot(id);
      if (slot !== -1) wakeAround(store, slot);
      if (pooled) store.poolRelease(id);
      else store.remove(id);
    }
    store.onChange?.();
    return null;
  }

  // ── entityMove ──────────────────────────────────────────────────────

  entityMove(value: string | string[], r: Readonly<Record<string, unknown>>, context: Context): unknown {
    const store = EntityNode.getStore(context, r.store);
    const slots = [value].flat().map(id => store.slot(id)).filter(slot => slot !== -1);
    if (slots.length === 0) return null;

    const rot = resolveRotation(r);
    for (const slot of slots) {
      const own = store.ownNumbers(slot), b = store.ownBase(slot);
      wakeAround(store, slot);

      carryLoose(store, store.meta[slot]!.id, () => {
        if (r["translation"] !== undefined) write(own, b + F_TX, r["translation"] as number[], 3);
        if (rot) write(own, b + F_QX, rot, 4);
        store.place(slot);
      });
      settleSet(store, slot, rot !== undefined);
    }
    store.onChange?.();
    return null;
  }

  // ── entityUpdate ────────────────────────────────────────────────────

  entityUpdate(value: unknown, r: Readonly<Record<string, unknown>>, context: Context, def: Step): unknown {
    const store = EntityNode.getStore(context, r.store), updated: string[] = [];
    for (const target of Array.isArray(value) ? value : [value]) {
      const given = isObject(target) ? target.id : target;
      if (isObject(target) && typeof given !== "string") throw new Error("$entityUpdate takes an id, or an entity as `$entityGet` gives it, not an object without an `id`");
      const id = String(given ?? "");
      if (store.slot(id) === -1) continue;
      if (isObject(target)) saveOwn(store, target, id);
      EntityNode.updateFields(store, id, r, def);
      updated.push(id);
    }
    if (updated.length === 0) return null;
    store.onChange?.();
    return "animation" in def ? animate(store, updated, def, context) : null;
  }

  /** Write the fields a step gives to an entity that is there. */
  private static updateFields(store: EntityStore, id: string, r: Readonly<Record<string, unknown>>, def: Step): void {
    const slot = store.slot(id);
    const d    = store.rows, b = slot * STRIDE;
    const m    = store.motion, w = slot * MOTION;
    const meta = store.meta[slot]!;
    if (Object.keys(def).some(key => MOTION_FIELDS.has(key))) wakeAround(store, slot);

    let isPlaced = false, isTurned = false, isRedrawn = false, hasNew = false;
    /** Write some of what it has as its own, which is elsewhere once it gets a parent. */
    const setOwn = (at: number, values: number[], many: number): void => {
      write(store.ownNumbers(slot), store.ownBase(slot) + at, values, many);
      isPlaced = true;
    };
    const turn = (q: number[]): void => { setOwn(F_QX, q, 4); isTurned = true; };

    const given = Object.keys(def).filter(key => !isOwnedKey(key) && key !== "store" && key !== "animation");
    const setAll = (): void => { for (const key of given) {
      const v = r[key];
      if (isLook(key)) {
        setLook(meta, key, v);
        isRedrawn = true;
        continue;
      }
      switch (key) {
        case "translation": setOwn(F_TX, v as number[], 3); break;
        case "scale":    setOwn(F_SX, v as number[], 3); break;
        case "rotation": turn(v as number[]); break;
        case "angle":    turn(angleToQuat(Number(v))); break;
        case "rx":       turn(rxToQuat(Number(v))); break;
        case "ry":       turn(ryToQuat(Number(v))); break;
        case "vx": case "vy": case "vz": case "ax": case "ay": case "az":
        case "restitution": case "friction": case "damping": m[w + MOTION_OFFSETS[key]] = Number(v); break;
        case "spinX": m[w + M_WX] = Number(v) / DEGREES; break;
        case "spinY": m[w + M_WY] = Number(v) / DEGREES; break;
        case "spinZ": m[w + M_WZ] = Number(v) / DEGREES; break;
        case "color": {
          const [red, green, blue, alpha = 1] = v as number[];
          d.set([red, green, blue, alpha], b + F_CR);
          isRedrawn = true;
          break;
        }
        case "uv": write(d, b + F_U, v as number[], 4); store.touch(slot); break;
        case "mass": {
          m[w + M_MASS] = Number(v);
          store.repackMass(slot);
          break;
        }
        case "moveX": m[w + M_MOVE_X] = v == null ? NaN : Number(v); break;
        case "moveY": m[w + M_MOVE_Y] = v == null ? NaN : Number(v); break;
        case "moveZ": m[w + M_MOVE_Z] = v == null ? NaN : Number(v); break;
        case "stepHeight": m[w + M_STEP] = Number(v ?? 0); break;
        case "maxSlope": m[w + M_SLOPE] = Number(v ?? 45); break;
        case "density": m[w + M_DENSITY] = Number(v ?? 0); break;
        case "visible": {
          if (toBooleanValue(v)) d[b + F_FLAGS] &= ~FLAG_HIDDEN;
          else                   d[b + F_FLAGS] |= FLAG_HIDDEN;
          store.updateVisible(slot);
          break;
        }
        case "physics": {
          if (toBooleanValue(v)) d[b + F_FLAGS] |= FLAG_PHYSICS;
          else                   d[b + F_FLAGS] &= ~FLAG_PHYSICS;
          store.repackCollision(slot);
          break;
        }
        case "fixed": {
          if (toBooleanValue(v)) d[b + F_FLAGS] |= FLAG_FIXED;
          else                   d[b + F_FLAGS] &= ~FLAG_FIXED;
          store.repackMass(slot);
          store.touch(slot);
          break;
        }
        case "trigger": {
          if (toBooleanValue(v)) d[b + F_FLAGS] |= FLAG_TRIGGER;
          else                   d[b + F_FLAGS] &= ~FLAG_TRIGGER;
          store.touch(slot);
          break;
        }
        case "fixedRotation": {
          if (toBooleanValue(v)) {
            // What it was turned by until now
            if (!(d[b + F_FLAGS] & FLAG_FIXED_ROTATION)) ["spinX", "spinY", "spinZ"].forEach((name, k) => { if (!(name in def)) m[w + M_WX + k] = 0; });
            d[b + F_FLAGS] |= FLAG_FIXED_ROTATION;
          } else {
            d[b + F_FLAGS] &= ~FLAG_FIXED_ROTATION;
          }
          store.touch(slot);
          break;
        }
        case "ccd": {
          if (toBooleanValue(v)) d[b + F_FLAGS] |= FLAG_CCD;
          else                   d[b + F_FLAGS] &= ~FLAG_CCD;
          store.touch(slot);
          break;
        }
        // Once all else is written, some of which would wake it
        case "asleep": break;
        case "pinned": {
          if (toBooleanValue(v)) d[b + F_FLAGS] |= FLAG_PINNED;
          else                   d[b + F_FLAGS] &= ~FLAG_PINNED;
          isRedrawn = true;
          break;
        }
        case "vertices":    meta.vertices    = v as number[]; isRedrawn = true; break;
        case "group": {
          meta.group = String(v);
          store.repackCollision(slot);
          // Its parts are in it too
          for (const { name } of meta.parts ?? []) {
            const part = store.slot(partId(id, name));
            if (part === -1) continue;
            store.repackCollision(part);
            store.touch(part);
          }
          break;
        }
        case "mask":        meta.mask        = v ? v as string[] : undefined; store.repackCollision(slot); break;
        case "mesh":        meta.meshId      = v ? String(v) : undefined; store.repackCollision(slot); break;
        case "skeleton":    meta.skeleton    = v ? String(v) : undefined; isRedrawn = true; break;
        case "lineWidth":   meta.lineWidth   = Number(v); isRedrawn = true; break;
        case "opacity":     d[b + F_OPACITY] = Number(v); isRedrawn = true; break;
        case "borderRadius": meta.borderRadius = Number(v); isRedrawn = true; break;
        case "billboard":   meta.billboard = !!v; isRedrawn = true; break;
        case "directional": meta.directional = toBooleanValue(v); isRedrawn = true; break;
        case "shadow":      meta.shadow    = isObject(v) ? v : undefined; isRedrawn = true; break;
        case "radius":      meta.radius    = Number(v); isRedrawn = true; break;
        case "coneAngle":   meta.coneAngle = Number(v); isRedrawn = true; break;
        case "dirX":        meta.dirX      = Number(v); isRedrawn = true; break;
        case "dirY":        meta.dirY      = Number(v); isRedrawn = true; break;
        case "dirZ":        meta.dirZ      = Number(v); isRedrawn = true; break;
        case "parent":     store.setParent(id, v ? String(v) : undefined); break;
        case "text": {
          const { content, font, fill } = isObject(v) ? v : { content: v };
          const { text } = meta;
          meta.text = {
            content: String(content ?? text?.content ?? ""),
            font:    String(font ?? text?.font ?? "16px sans-serif"),
            fill:    String(fill ?? text?.fill ?? "#ffffff"),
            // A CSS font takes the place of an MSDF one
            msdf:    font == null ? text?.msdf : undefined,
          };
          isRedrawn = true;
          break;
        }
        default:
          hasNew ||= !Object.hasOwn(meta.custom, key);
          meta.custom[key] = v;
          break;
      }
    } };
    carryLoose(store, id, () => {
      setAll();
      if (isPlaced) store.place(slot);
    });
    if (hasNew) packOwn(meta);

    for (const key of given) if (isGiven(key)) meta.given |= GIVEN[key];
    if (isRedrawn) store.touchLook(slot);
    if (isPlaced) settleSet(store, slot, isTurned);
    if ("mesh" in def || "skeleton" in def) fitParts(store, id);
    passLooks(store, id, Object.keys(def));
    passBody(store, id, given);
    if (r["asleep"] !== undefined) setAsleep(store, id, toBooleanValue(r["asleep"]));
  }

  // ── entityClear ─────────────────────────────────────────────────────

  entityClear(_value: unknown, { store: name }: Readonly<Record<string, unknown>>, context: Context): unknown {
    const store = EntityNode.getStore(context, name);
    store.clear();
    store.onChange?.();
    return null;
  }

  // ── entityList ──────────────────────────────────────────────────────

  entityList(value: string | boolean, { type, where, near, within, limit, prop, store: name }: Readonly<Record<string, unknown>>, context: Context, def: Step): unknown {
    const store = EntityNode.getStore(context, name);
    const isWanted = "where" in def ? compileWhere("entityList", where, findReader) : null;
    const point = "near" in def ? toVec(near, SPACE_DIMS) : null, reach = readReach("entityList", def, within);
    if (!point && "within" in def) throw new Error("$entityList: `within` is how far from `near`, which it needs");
    if ("limit" in def && !(Number.isInteger(limit) && Number(limit) > 0)) throw new Error(`$entityList: \`limit\` is how many to give at most, a whole number from 1 up, not ${String(limit)}`);
    const most = "limit" in def ? Number(limit) : Infinity;

    const found: { slot: number; distance: number }[] = [];
    for (const slot of store.findSlots(value === true || value === "" ? undefined : String(value), type == null ? undefined : String(type))) {
      if (!point && found.length === most) break;
      const distance = point ? measure(store, slot, point) : 0;
      if (distance <= reach && (!isWanted || isWanted(store, slot))) found.push({ slot, distance });
    }
    if (point) found.sort((a, b) => a.distance - b.distance);
    if (found.length > most) found.length = most;

    return found.map(({ slot, distance }) => readAsked(store, slot, def, prop, point ? distance : undefined));
  }

  // ── entityNearest ───────────────────────────────────────────────────

  entityNearest(value: string | boolean, { x, y, z, type, where, within, prop, store: name }: Readonly<Record<string, unknown>>, context: Context, def: Step): unknown {
    const store = EntityNode.getStore(context, name);
    const isWanted = "where" in def ? compileWhere("entityNearest", where, findReader) : null, reach = readReach("entityNearest", def, within);
    const point = z == null ? [Number(x), Number(y)] : [Number(x), Number(y), Number(z)];
    let nearest = -1, distance = Infinity;
    for (const slot of store.findSlots(value === true ? undefined : String(value), type == null ? undefined : String(type))) {
      const far = measure(store, slot, point);
      if (far < distance && far <= reach && (!isWanted || isWanted(store, slot))) { distance = far; nearest = slot; }
    }
    return nearest === -1 ? null : readAsked(store, nearest, def, prop, distance);
  }

  // ── entityGet ───────────────────────────────────────────────────────

  entityGet(id: string, { store: name, prop }: Readonly<Record<string, unknown>>, context: Context, def: Step): unknown {
    const store = EntityNode.getStore(context, name);
    const slot = store.slot(id);
    return slot === -1 ? null : readAsked(store, slot, def, prop);
  }
}
