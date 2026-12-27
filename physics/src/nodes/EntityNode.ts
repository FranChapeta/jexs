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
 * - { "$entityRemove": id }
 * - { "$entityMove": id, x, y, angle }
 * - { "$entityUpdate": id, ... }
 * - { "$entityClear": true }
 * - { "$entityList": group | true }
 * - { "$entityNearest": group, x, y }
 * - { "$entityGet": id, prop }         — single property
 * - { "$entityGet": id }               — full entity object
 */

import { Node, Context, getResolver, isObject, isOwnedKey, isStep, resolve, runStepsDetached, toBooleanValue, toVec } from "@jexs/core";
import {
  EntityStore, EntityMeta, OutlineLook, FIELD_OFFSETS,
  ENTITY_TYPES, BLEND_MODES,
  STRIDE,
  F_TX, F_TY, F_TZ,
  F_SX, F_SY, F_SZ,
  F_QX, F_QY, F_QZ, F_QW,
  F_CR, F_CG, F_CB, F_CA,
  F_VX, F_VY, F_VZ, F_AX, F_AY, F_AZ, F_WX, F_WY, F_WZ,
  F_MASS, F_RESTITUTION, F_FRICTION, F_DAMPING,
  F_MOVE_X, F_MOVE_Y, F_FLAGS, F_U, F_V, F_UW, F_UH, F_OPACITY,
  FLAG_HIDDEN, FLAG_PHYSICS, FLAG_FIXED, FLAG_POOLED, FLAG_TRIGGER, FLAG_CCD, FLAG_PINNED, FLAG_FIXED_ROTATION,
  DIRTY_TRANSFORM, DIRTY_VISUAL, DIRTY_TEXT, DIRTY_Z,
} from "../EntityStore.js";
import { setAnimation } from "../animate.js";
import { fitParts, passLooks } from "../parts.js";
import { wakeAround } from "../sleep.js";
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
  group:    { type: "string", description: "Collision group name (default `\"default\"`)." },
  mask:     { type: "array", items: { type: "string" }, description: "Collision groups this entity is tested against (default `[\"default\"]`)." },
  mesh:     { type: ["string", "null"], description: "Id of a mesh registered in the store, or `null` for none. An entity of `type: \"mesh\"` also collides as it; any other type draws it and collides as its own shape, as big as the mesh. The mesh of a whole file gives the entity all that is in it as parts: entities attached to it and named after both, such as `boat/motor` or the bone `anna/head`, in the group `parts`. Move or change those with `$entityUpdate`. The entity's color, picture, shader and such count for all of them, a ray that hits one hits the entity, and it collides as one body, as the file was made." },
  vertices: { type: "array", items: { type: "number" }, description: "Flat vertex list, for the `line`, `line-strip` and `points` types." },
  skeleton: { type: ["string", "null"], description: "Id of an entity whose bones this one's mesh follows, as the clothes on a body do, in place of its own. Attach it to that one with `parent` for it to be in the same place. `null` gives it its own." },
  animation: { $ref: "#/$defs/_play", lazy: true, description: "The animation of its mesh that the entity plays, as `{ name, loop, fade, speed, offset, onEnd }`, or `null` for none. It moves the parts it has tracks for, and the others are yours to move. `$entityGet` with the `prop` `animation` gives what plays: its `name`, `loop`, `speed`, `offset` and whether it has `ended`." },
  parent:   { type: "string", description: "Id of a parent entity, which may be a part of another, such as the bone `anna/hand.R`: this entity's transform becomes relative to it. It never collides with its parent, and with `fixed: true` or `mass: 0` it is part of a parent that moves: what it hits stops the parent. Pass an empty value to detach." },

  translation: point("Position `[x, y, z]` (default `[0, 0, 0]`), or `[x, y]` to leave z as it is (0 on a new entity). This is the position field; there is no `x`/`y`."),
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

  physics: { type: "boolean", description: "Simulate this entity. Without it the entity is drawn but never stepped." },
  fixed:   { type: "boolean", description: "Immovable body, as a wall or a floor is: things collide with it, but neither they nor gravity move it, whatever its `mass`." },
  fixedRotation: { type: "boolean", description: "Keep a body from turning, whatever hits it, as a character that shouldn't fall over. It still turns when told to." },
  pinned:  { type: "boolean", description: "Keep this entity in place on the screen in 2D, whatever the camera does, as a score or a menu is. Its children stay with it." },
  visible: { type: "boolean", description: "Draw this entity (default `true`). While it is hidden, so is all attached to it, whatever its own `visible`." },
  trigger: { type: "boolean", description: "Report collisions without resolving them, so the entity is a sensor rather than a solid." },
  ccd:     { type: "boolean", description: "Continuous collision detection, for a body fast enough to tunnel through a wall in one step." },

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
  drawDistance: { type: ["number", "null"], description: "How far from the camera the entity is still drawn in 3D: it fades out over the last tenth of that, and past it is neither drawn nor casts a shadow, as grass and small things far away needn't. Zoomed in, with a `fov` under 60, it is drawn as much further as it looks larger. `null`, the default, draws it at any distance. It still collides, and is hit by rays. It has no effect on a `light` or in ortho, and what has a `shader` goes at once." },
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
  "vx", "vy", "vz", "ax", "ay", "az", "moveX", "moveY", "mass", "physics", "fixed", "trigger",
  "spinX", "spinY", "spinZ", "fixedRotation",
]);

/** Degrees in a radian, which the store keeps spins in. */
const DEGREES = 180 / Math.PI;

/** An `outline` as it was given, with what was left out filled in. */
function parseOutline(v: unknown): OutlineLook | false {
  if (!isObject(v) && !toBooleanValue(v)) return false;
  const { color, width, depthTest } = isObject(v) ? v : {};
  const [red, green, blue, alpha = 1] = toVec(color ?? [1, 1, 1], [3, 4]);
  return { color: [red, green, blue, alpha], width: Number(width ?? 3), depthTest: depthTest == null || toBooleanValue(depthTest) };
}

/** Build a plain object from entity slot (shared by entityList, entityNearest, entityGet). */
function entityToObject(store: EntityStore, slot: number): Record<string, unknown> {
  const d = store.data;
  const b = slot * STRIDE;
  const m = store.meta[slot]!;
  const t = [d[b + F_TX], d[b + F_TY], d[b + F_TZ]];
  const entry: Record<string, unknown> = {
    id: m.id, group: m.group, type: m.type,
    translation: t,
    scale: [d[b + F_SX], d[b + F_SY], d[b + F_SZ]],
    rotation: [d[b + F_QX], d[b + F_QY], d[b + F_QZ], d[b + F_QW]],
    vx: d[b + F_VX], vy: d[b + F_VY], vz: d[b + F_VZ],
    spinX: d[b + F_WX] * DEGREES, spinY: d[b + F_WY] * DEGREES, spinZ: d[b + F_WZ] * DEGREES,
    mass: d[b + F_MASS],
    ...m.custom,
  };
  return entry;
}

/** Have an entity play what a step's `animation` says, which is as it was written. */
function animate(store: EntityStore, id: string, step: Step, context: Context): unknown {
  const written = step.animation;
  const { onEnd, ...options }: Record<string, unknown> = isObject(written) && !isStep(written) ? written : {};
  return resolve(isStep(written) || written === null ? written : options, context, given => {
    const meta = store.meta[store.slot(id)];
    if (!meta || given === undefined) return null;
    const { name, loop, fade, speed, offset } = isObject(given) ? given : { name: null };
    setAnimation(store, meta, {
      name: name == null ? name : String(name),
      loop: loop == null ? undefined : toBooleanValue(loop),
      fade: fade == null ? undefined : Number(fade),
      speed: speed == null ? undefined : Number(speed),
      offset: offset == null ? undefined : Number(offset),
      onEnd: onEnd === undefined ? undefined : () => { void runStepsDetached(onEnd, context, { step, logAs: "Error in the `onEnd` of an animation:" }); },
    });
    store.onChange?.();
    return null;
  });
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
          markdownDescription: "Entity shape (default `\"quad\"`). A shape with depth (`scale[2]` above 0) is drawn solid and flat otherwise, so a `circle` is a disc or a cylinder and a `triangle` a triangle or a cone. It collides as the shape it is drawn as, turned as it is.\n`line`, `line-strip` and `points` take their geometry from `vertices`; `mesh` draws the mesh named by `mesh`, its geometry multiplied by `scale`, and collides against its triangles, or as its bounding box against another mesh; `light` and `pivot` are never drawn. Up to 256 lights are on in view at once.",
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
      type: "string",
      output: "null",
      markdownDescription: "Removes an entity from the store by id, and its children with it. With `pooled: true` its slot is kept for the next `entityAdd` of the same `type` that is also `pooled`.",
      examples: [
        "{ \"$entityRemove\": \"bullet-1\" }",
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
      type: "string",
      output: "null",
      markdownDescription: "Moves and/or turns an entity: its `translation`, and its `rotation` or one of the shorthands that build it. Cheaper than `entityUpdate` for transform-only changes.",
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
      type: "string",
      output: "null",
      markdownDescription: "Updates writable fields on an existing entity, by the id in `entityUpdate`. Every field `entityAdd` takes (except `type` and `pooled`, both fixed once a slot is allocated), plus `text`.\nA no-op when no entity has that id.",
      examples: [
        "{ \"$entityUpdate\": \"player\", \"translation\": [{ \"$var\": \"x\" }, 0, 0], \"color\": [1, 0, 0, 1] }",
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
      markdownDescription: "Returns all entities in the store as an array of plain objects.\nPass a group name to filter, or `true` to return all groups.",
      examples: [
        "{ \"$entityList\": \"enemies\" }",
      ],
      siblings: { store: STORE_SIBLING },
    },
    entityNearest: {
      type: "string",
      output: { $ref: "#/$defs/_entity" },
      outputDescription: "The nearest entity, with its `distance` from the point, or `null` when the group has none.",
      markdownDescription: "Returns the entity in `group` closest to the given `x`, `y` point, with an added `distance` field.",
      examples: [
        "{ \"$entityNearest\": \"enemies\", \"x\": { \"$var\": \"player.x\" }, \"y\": { \"$var\": \"player.y\" } }",
      ],
      siblings: {
        x: {
          type: "number",
          description: "Reference X coordinate.",
        },
        y: {
          type: "number",
          description: "Reference Y coordinate.",
        },
        store: STORE_SIBLING,
      },
    },
    entityGet: {
      type: "string",
      markdownDescription: "Gets a single property or the full object for an entity. Pass `id` as the value and `prop` for a single field.\nOmit `prop` to get the full entity object. Supports all data fields plus `worldX`, `worldY`, `worldZ`.",
      output: { $ref: "#/$defs/_entity" },
      outputDescription: "The entity, or `null` for an id the store doesn't have.",
      examples: [
        "{ \"$entityGet\": \"player\", \"prop\": \"x\" }",
      ],
      siblings: {
        store: STORE_SIBLING,
      },
      variants: {
        prop: {
          type: "string",
          output: "any",
          description: "Property name to get (omit to return the full entity object).",
          outputDescription: "That property's value.",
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
      r["mask"]  ? r["mask"]  as string[] : ["default"],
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
    if (r["texture"])                   meta.textureName  = String(r["texture"]);
    if (r["normalMap"])                 meta.normalMap    = String(r["normalMap"]);
    if (r["normalScale"] != null)       meta.normalScale  = Number(r["normalScale"]);
    if (r["alphaCutoff"] != null)       meta.alphaCutoff  = Number(r["alphaCutoff"]);
    if (r["doubleSided"]  != null)       meta.doubleSided = toBooleanValue(r["doubleSided"]);
    if (r["lineWidth"])                 meta.lineWidth    = Number(r["lineWidth"]);
    if (r["shader"])                    meta.shader       = String(r["shader"]);
    if (r["blend"])                     meta.blend        = String(r["blend"]) as EntityMeta["blend"];
    if (r["opacity"]      !== undefined) store.data[slot * STRIDE + F_OPACITY] = Number(r["opacity"]);
    if (r["borderRadius"] !== undefined) meta.borderRadius = Number(r["borderRadius"]);
    if (r["emissive"]     !== undefined) meta.emissive    = !!r["emissive"];
    if (r["castShadow"]   != null)       meta.castShadow  = r["castShadow"] === "only" ? "only" : toBooleanValue(r["castShadow"]);
    if (r["billboard"]    !== undefined) meta.billboard   = !!r["billboard"];
    if (r["depthTest"]    != null)       meta.depthTest   = toBooleanValue(r["depthTest"]);
    if (r["depthBias"]    != null)       meta.depthBias   = Number(r["depthBias"]);
    if (r["drawDistance"] != null)       meta.drawDistance = Number(r["drawDistance"]);
    if (r["outline"]      != null)       meta.outline     = parseOutline(r["outline"]);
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

    // `add` packed the collision arrays before the mesh was set.
    store.repackCollision(slot);

    meta.dirty = DIRTY_TRANSFORM | DIRTY_VISUAL;
    if (r["translation"] !== undefined) {
      const tz = (r["translation"] as number[])[2];
      if (tz !== undefined) { meta.dirty |= DIRTY_Z; store.zDirty = true; store.zDirtyCount++; }
    }

    if (r["parent"] !== undefined) {
      store.setParent(id, r["parent"] ? String(r["parent"]) : undefined);
    }
    fitParts(store, id);

    store.onChange?.();
    return "animation" in def ? animate(store, id, def, context) : null;
  }

  // ── entityRemove ────────────────────────────────────────────────────

  entityRemove(value: string, r: Readonly<Record<string, unknown>>, context: Context): unknown {
    const store = EntityNode.getStore(context, r.store);
    const id     = value;
    const pooled = r["pooled"] !== undefined && toBooleanValue(r["pooled"]);
    const slot = store.slot(id);
    if (slot !== -1) wakeAround(store, slot);
    if (pooled) store.poolRelease(id);
    else store.remove(id);
    store.onChange?.();
    return null;
  }

  // ── entityMove ──────────────────────────────────────────────────────

  entityMove(value: string, r: Readonly<Record<string, unknown>>, context: Context): unknown {
    const store = EntityNode.getStore(context, r.store);
    const slot = store.slot(value);
    if (slot === -1) return null;

    const d = store.data, b = slot * STRIDE;
    const meta = store.meta[slot]!;
    wakeAround(store, slot);

    if (r["translation"] !== undefined) {
      const t = r["translation"] as number[];
      d[b + F_TX] = t[0]; d[b + F_TY] = t[1];
      if (t[2] !== undefined) { d[b + F_TZ] = t[2]; meta.dirty |= DIRTY_Z; store.zDirty = true; store.zDirtyCount++; }
    }
    const rot = resolveRotation(r);
    if (rot) {
      d[b + F_QX] = rot[0]; d[b + F_QY] = rot[1]; d[b + F_QZ] = rot[2]; d[b + F_QW] = rot[3];
    }

    meta.dirty |= DIRTY_TRANSFORM;
    store.invalidateWorldTransform(slot);
    store.onChange?.();
    return null;
  }

  // ── entityUpdate ────────────────────────────────────────────────────

  entityUpdate(value: string, r: Readonly<Record<string, unknown>>, context: Context, def: Step): unknown {
    const store = EntityNode.getStore(context, r.store);
    const id   = value;
    const slot = store.slot(id);
    if (slot === -1) return null;

    const d    = store.data, b = slot * STRIDE;
    const meta = store.meta[slot]!;
    if (Object.keys(def).some(key => MOTION_FIELDS.has(key))) wakeAround(store, slot);

    for (const key of Object.keys(def)) {
      if (isOwnedKey(key) || key === "store" || key === "animation") continue;
      const v = r[key];
      switch (key) {
        case "translation": {
          const t = v as number[];
          d[b + F_TX] = t[0]; d[b + F_TY] = t[1];
          meta.dirty |= DIRTY_TRANSFORM;
          if (t[2] !== undefined) { d[b + F_TZ] = t[2]; meta.dirty |= DIRTY_Z; store.zDirty = true; store.zDirtyCount++; }
          break;
        }
        case "scale": {
          const s = v as number[];
          d[b + F_SX] = s[0]; d[b + F_SY] = s[1];
          if (s[2] !== undefined) d[b + F_SZ] = s[2];
          meta.dirty |= DIRTY_TRANSFORM;
          break;
        }
        case "rotation": {
          const q = v as [number, number, number, number];
          d[b + F_QX] = q[0]; d[b + F_QY] = q[1]; d[b + F_QZ] = q[2]; d[b + F_QW] = q[3];
          meta.dirty |= DIRTY_TRANSFORM;
          break;
        }
        case "angle": {
          const q = angleToQuat(Number(v));
          d[b + F_QX] = q[0]; d[b + F_QY] = q[1]; d[b + F_QZ] = q[2]; d[b + F_QW] = q[3];
          meta.dirty |= DIRTY_TRANSFORM;
          break;
        }
        case "rx": {
          const q = rxToQuat(Number(v));
          d[b + F_QX] = q[0]; d[b + F_QY] = q[1]; d[b + F_QZ] = q[2]; d[b + F_QW] = q[3];
          meta.dirty |= DIRTY_TRANSFORM;
          break;
        }
        case "ry": {
          const q = ryToQuat(Number(v));
          d[b + F_QX] = q[0]; d[b + F_QY] = q[1]; d[b + F_QZ] = q[2]; d[b + F_QW] = q[3];
          meta.dirty |= DIRTY_TRANSFORM;
          break;
        }
        case "vx":    d[b + F_VX]    = Number(v); meta.dirty |= DIRTY_TRANSFORM; break;
        case "vy":    d[b + F_VY]    = Number(v); meta.dirty |= DIRTY_TRANSFORM; break;
        case "vz":    d[b + F_VZ]    = Number(v); meta.dirty |= DIRTY_TRANSFORM; break;
        case "spinX": d[b + F_WX]    = Number(v) / DEGREES; break;
        case "spinY": d[b + F_WY]    = Number(v) / DEGREES; break;
        case "spinZ": d[b + F_WZ]    = Number(v) / DEGREES; break;
        case "ax":    d[b + F_AX]    = Number(v); meta.dirty |= DIRTY_TRANSFORM; break;
        case "ay":    d[b + F_AY]    = Number(v); meta.dirty |= DIRTY_TRANSFORM; break;
        case "az":    d[b + F_AZ]    = Number(v); meta.dirty |= DIRTY_TRANSFORM; break;
        case "restitution": d[b + F_RESTITUTION] = Number(v); break;
        case "friction":    d[b + F_FRICTION]    = Number(v); break;
        case "damping":     d[b + F_DAMPING]     = Number(v); break;
        case "color": {
          const c = v as number[];
          d[b + F_CR] = c[0]; d[b + F_CG] = c[1]; d[b + F_CB] = c[2]; d[b + F_CA] = c[3] ?? 1;
          meta.dirty |= DIRTY_VISUAL;
          break;
        }
        case "uv": {
          const uv = v as [number, number, number, number];
          d[b + F_U] = uv[0]; d[b + F_V] = uv[1]; d[b + F_UW] = uv[2]; d[b + F_UH] = uv[3];
          meta.dirty |= DIRTY_VISUAL;
          break;
        }
        case "mass": {
          d[b + F_MASS] = Number(v);
          store.repackMass(slot);
          break;
        }
        case "moveX": d[b + F_MOVE_X] = v == null ? NaN : Number(v); break;
        case "moveY": d[b + F_MOVE_Y] = v == null ? NaN : Number(v); break;
        case "visible": {
          if (toBooleanValue(v)) d[b + F_FLAGS] &= ~FLAG_HIDDEN;
          else                   d[b + F_FLAGS] |= FLAG_HIDDEN;
          store.updateVisible(slot);
          break;
        }
        case "physics": {
          if (toBooleanValue(v)) d[b + F_FLAGS] |= FLAG_PHYSICS;
          else                   d[b + F_FLAGS] &= ~FLAG_PHYSICS;
          break;
        }
        case "fixed": {
          if (toBooleanValue(v)) d[b + F_FLAGS] |= FLAG_FIXED;
          else                   d[b + F_FLAGS] &= ~FLAG_FIXED;
          store.repackMass(slot);
          break;
        }
        case "trigger": {
          if (toBooleanValue(v)) d[b + F_FLAGS] |= FLAG_TRIGGER;
          else                   d[b + F_FLAGS] &= ~FLAG_TRIGGER;
          break;
        }
        case "fixedRotation": {
          if (toBooleanValue(v)) d[b + F_FLAGS] |= FLAG_FIXED_ROTATION;
          else                   d[b + F_FLAGS] &= ~FLAG_FIXED_ROTATION;
          break;
        }
        case "ccd": {
          if (toBooleanValue(v)) d[b + F_FLAGS] |= FLAG_CCD;
          else                   d[b + F_FLAGS] &= ~FLAG_CCD;
          break;
        }
        case "pinned": {
          if (toBooleanValue(v)) d[b + F_FLAGS] |= FLAG_PINNED;
          else                   d[b + F_FLAGS] &= ~FLAG_PINNED;
          meta.dirty |= DIRTY_VISUAL;
          break;
        }
        case "vertices":    meta.vertices    = v as number[]; meta.dirty |= DIRTY_VISUAL; break;
        case "group":       meta.group       = String(v); store.repackCollision(slot); break;
        case "mask":        meta.mask        = v as string[]; store.repackCollision(slot); break;
        case "mesh":        meta.meshId      = v ? String(v) : undefined; meta.dirty |= DIRTY_VISUAL; store.repackCollision(slot); break;
        case "skeleton":    meta.skeleton    = v ? String(v) : undefined; meta.dirty |= DIRTY_VISUAL; break;
        case "texture":     meta.textureName = v ? String(v) : undefined; meta.dirty |= DIRTY_VISUAL; break;
        case "normalMap":   meta.normalMap   = v ? String(v) : undefined; meta.dirty |= DIRTY_VISUAL; break;
        case "normalScale": meta.normalScale = v == null ? undefined : Number(v); meta.dirty |= DIRTY_VISUAL; break;
        case "alphaCutoff": meta.alphaCutoff = v == null ? undefined : Number(v); meta.dirty |= DIRTY_VISUAL; break;
        case "doubleSided": meta.doubleSided = v == null ? undefined : toBooleanValue(v); meta.dirty |= DIRTY_VISUAL; break;
        case "lineWidth":   meta.lineWidth   = Number(v); meta.dirty |= DIRTY_VISUAL; break;
        case "shader":      meta.shader      = v ? String(v) : undefined; meta.dirty |= DIRTY_VISUAL; break;
        case "blend":       meta.blend       = String(v) as EntityMeta["blend"]; meta.dirty |= DIRTY_VISUAL; break;
        case "opacity":     d[b + F_OPACITY] = Number(v); meta.dirty |= DIRTY_VISUAL; break;
        case "borderRadius": meta.borderRadius = Number(v); meta.dirty |= DIRTY_VISUAL; break;
        case "emissive":    meta.emissive  = !!v; meta.dirty |= DIRTY_VISUAL; break;
        case "castShadow":  meta.castShadow = v == null ? undefined : v === "only" ? "only" : toBooleanValue(v); meta.dirty |= DIRTY_VISUAL; break;
        case "billboard":   meta.billboard = !!v; meta.dirty |= DIRTY_VISUAL; break;
        case "depthTest":   meta.depthTest = v == null || toBooleanValue(v); meta.dirty |= DIRTY_VISUAL; break;
        case "depthBias":   meta.depthBias = Number(v ?? 0); meta.dirty |= DIRTY_VISUAL; break;
        case "drawDistance": meta.drawDistance = v == null ? undefined : Number(v); meta.dirty |= DIRTY_VISUAL; break;
        case "outline":     meta.outline = v == null ? undefined : parseOutline(v); meta.dirty |= DIRTY_VISUAL; break;
        // Read fresh from the store each frame, so no dirty flag.
        case "directional": meta.directional = toBooleanValue(v); break;
        case "shadow":      meta.shadow    = isObject(v) ? v : undefined; break;
        case "radius":      meta.radius    = Number(v); break;
        case "coneAngle":   meta.coneAngle = Number(v); break;
        case "dirX":        meta.dirX      = Number(v); break;
        case "dirY":        meta.dirY      = Number(v); break;
        case "dirZ":        meta.dirZ      = Number(v); break;
        case "parent":      store.setParent(id, v ? String(v) : undefined); break;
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
          meta.dirty |= DIRTY_TEXT;
          break;
        }
        default:
          meta.custom[key] = v;
          break;
      }
    }

    if (meta.dirty & DIRTY_TRANSFORM) store.invalidateWorldTransform(slot);
    if ("mesh" in def || "skeleton" in def) fitParts(store, id);
    passLooks(store, id, Object.keys(def));
    store.onChange?.();
    return "animation" in def ? animate(store, id, def, context) : null;
  }

  // ── entityClear ─────────────────────────────────────────────────────

  entityClear(_value: unknown, { store: name }: Readonly<Record<string, unknown>>, context: Context): unknown {
    const store = EntityNode.getStore(context, name);
    store.clear();
    store.onChange?.();
    return null;
  }

  // ── entityList ──────────────────────────────────────────────────────

  entityList(val: string | boolean, { store: name }: Readonly<Record<string, unknown>>, context: Context): unknown {
    const store = EntityNode.getStore(context, name);
    const groupFilter = val === true ? null : String(val);
    const d = store.data;
    const results: Record<string, unknown>[] = [];
    for (let i = 0; i < store.count; i++) {
      const m = store.meta[i];
      if (!m) continue;
      if (d[i * STRIDE + F_FLAGS] & FLAG_POOLED) continue;
      if (groupFilter && m.group !== groupFilter) continue;
      results.push(entityToObject(store, i));
    }
    return results as unknown as unknown;
  }

  // ── entityNearest ───────────────────────────────────────────────────

  entityNearest(value: string, r: Readonly<Record<string, unknown>>, context: Context): unknown {
    const store = EntityNode.getStore(context, r.store);
    const group = value;
    const px    = Number(r["x"]);
    const py    = Number(r["y"]);
    const d = store.data;
    let bestSlot = -1;
    let bestD2   = Infinity;
    for (let i = 0; i < store.count; i++) {
      const m = store.meta[i];
      if (!m || m.group !== group) continue;
      const b = i * STRIDE;
      if (d[b + F_FLAGS] & FLAG_POOLED) continue;
      const dx = d[b + F_TX] - px, dy = d[b + F_TY] - py;
      const d2 = dx * dx + dy * dy;
      if (d2 < bestD2) { bestD2 = d2; bestSlot = i; }
    }
    if (bestSlot < 0) return null;
    const result = entityToObject(store, bestSlot);
    result.distance = Math.sqrt(bestD2);
    return result as unknown as unknown;
  }

  // ── entityGet ───────────────────────────────────────────────────────

  entityGet(id: string, { store: name, prop: propVal }: Readonly<Record<string, unknown>>, context: Context, def: Step): unknown {
    const store = EntityNode.getStore(context, name);
    const slot = store.slot(id);
    if (slot === -1) return null;

    if (!("prop" in def)) return entityToObject(store, slot) as unknown;

    const prop   = String(propVal);
    const offset = FIELD_OFFSETS[prop];
    if (offset !== undefined) {
      const val = store.data[slot * STRIDE + offset];
      if (prop === "moveX" || prop === "moveY") return val === val ? val : null;
      return val;
    }

    const meta = store.meta[slot]!;
    if (prop === "id")        return meta.id;
    if (prop === "type")      return meta.type;
    if (prop === "group")     return meta.group;
    if (prop === "mask")      return meta.mask as unknown as unknown;
    if (prop === "vertices")  return (meta.vertices ?? null) as unknown;
    if (prop === "mesh")      return meta.meshId ?? null;
    if (prop === "skeleton")  return meta.skeleton ?? null;
    if (prop === "animation") {
      if (!meta.animation?.name) return null;
      const { name, loop, speed, time, ended } = meta.animation;
      return { name, loop, speed, offset: time ?? 0, ended };
    }
    if (prop === "texture")   return meta.textureName ?? null;
    if (prop === "normalMap") return meta.normalMap ?? null;
    if (prop === "normalScale") return meta.normalScale ?? 1.0;
    if (prop === "alphaCutoff") return meta.alphaCutoff ?? null;
    if (prop === "doubleSided") return meta.doubleSided ?? null;
    if (prop === "depthTest") return meta.depthTest ?? true;
    if (prop === "depthBias") return meta.depthBias ?? 0;
    if (prop === "drawDistance") return meta.drawDistance ?? null;
    if (prop === "outline")   return meta.outline ?? null;
    if (prop === "lineWidth") return meta.lineWidth ?? null;
    if (prop === "shader")    return meta.shader ?? null;
    if (prop === "blend")     return meta.blend ?? "normal";
    if (prop === "directional") return !!meta.directional;
    if (prop === "shadow")    return meta.shadow ?? null;
    if (prop === "radius")    return meta.radius ?? null;
    if (prop === "coneAngle") return meta.coneAngle ?? null;
    if (prop === "dirX")      return meta.dirX ?? null;
    if (prop === "dirY")      return meta.dirY ?? null;
    if (prop === "dirZ")      return meta.dirZ ?? null;

    const b = slot * STRIDE;
    const d = store.data;
    if (prop === "visible") return !(d[b + F_FLAGS] & FLAG_HIDDEN);
    if (prop === "physics") return !!(d[b + F_FLAGS] & FLAG_PHYSICS);
    if (prop === "fixed")   return !!(d[b + F_FLAGS] & FLAG_FIXED);
    if (prop === "trigger") return !!(d[b + F_FLAGS] & FLAG_TRIGGER);
    if (prop === "ccd")     return !!(d[b + F_FLAGS] & FLAG_CCD);
    if (prop === "spinX")   return d[b + F_WX] * DEGREES;
    if (prop === "spinY")   return d[b + F_WY] * DEGREES;
    if (prop === "spinZ")   return d[b + F_WZ] * DEGREES;
    if (prop === "fixedRotation") return !!(d[b + F_FLAGS] & FLAG_FIXED_ROTATION);
    if (prop === "pinned")  return !!(d[b + F_FLAGS] & FLAG_PINNED);
    if (prop === "color")   return [d[b + F_CR], d[b + F_CG], d[b + F_CB], d[b + F_CA]] as unknown as unknown;
    if (prop === "uv")      return [d[b + F_U], d[b + F_V], d[b + F_UW], d[b + F_UH]] as unknown as unknown;
    if (prop === "translation") return [d[b + F_TX], d[b + F_TY], d[b + F_TZ]] as unknown as unknown;
    if (prop === "scale")       return [d[b + F_SX], d[b + F_SY], d[b + F_SZ]] as unknown as unknown;
    if (prop === "rotation")    return [d[b + F_QX], d[b + F_QY], d[b + F_QZ], d[b + F_QW]] as unknown as unknown;

    if (prop === "tx") return d[b + F_TX];
    if (prop === "ty") return d[b + F_TY];
    if (prop === "tz") return d[b + F_TZ];
    if (prop === "sx") return d[b + F_SX];
    if (prop === "sy") return d[b + F_SY];
    if (prop === "sz") return d[b + F_SZ];
    if (prop === "qx") return d[b + F_QX];
    if (prop === "qy") return d[b + F_QY];
    if (prop === "qz") return d[b + F_QZ];
    if (prop === "qw") return d[b + F_QW];
    if (prop === "angle") return 2 * Math.atan2(d[b + F_QZ], d[b + F_QW]) * (180 / Math.PI);

    if (prop === "worldX") return store.getWorldTransform(slot)[0];
    if (prop === "worldY") return store.getWorldTransform(slot)[1];
    if (prop === "worldZ") return store.getWorldTransform(slot)[2];

    if (meta.custom && prop in meta.custom) return meta.custom[prop] as unknown;
    return null;
  }
}
