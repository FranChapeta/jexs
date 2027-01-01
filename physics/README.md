# @jexs/physics

Entity store, physics simulation, collision detection, raycasting, and GLB/GLTF mesh loading for **Jexs**. The vector expressions (`vectorAdd`, `vectorDot`, ...) are in `@jexs/core`.

Environment-agnostic — runs in browser or Node.js. Used by [@jexs/gl](https://github.com/FranChapeta/jexs/tree/master/gl) for rendering and by [@jexs/client](https://github.com/FranChapeta/jexs/tree/master/client) for in-browser physics.

> Part of [Jexs](https://github.com/FranChapeta/jexs).

## Install

```bash
npm install @jexs/physics @jexs/core
```

## What's inside

**EntityStore**: a row of numbers for each entity, with where it is in the world, how it is turned, its size, color and flags. It is laid out as a graphics card reads it, and `@jexs/gl` uploads it as it is. How each moves (velocity, mass, friction) is kept beside it.

**Nodes**:

| Node | Keys | Purpose |
|---|---|---|
| `EntityNode` | `entityInit`, `entityAdd`, `entityRemove`, `entityMove`, `entityUpdate`, `entityList`, `entityNearest`, `entityGet`, `entityClear` | Manage entities |
| `PhysicsNode` | `physicsInit`, `physicsStep`, `physicsPause`, `physicsResume`, `physicsApply`, `physicsRaycast`, `physicsDestroy` | Fixed-timestep simulation |
| `CollisionNode` | `collisionOn`, `collisionOff` | Register collision handlers |
| `JointNode` | `jointAdd`, `jointUpdate`, `jointRemove` | Constraints between entities |
| `MeshNode` | `parseGLB`, `parseGLTF`, `meshRegister`, `meshRemove` | Load 3D meshes, with their skeletons and animations; auto-builds a BVH |

Adding something under an id in use replaces it: an entity (with its children), a mesh, a joint, or a collision handler for the same groups.

**Utilities** — `physicsStep`, `applyImpulse`, `wakeBody`, `raycastStore`, `rayAABB`, `buildBvh`, `queryAabb`, `raycastBvh`, `rayTriangle`, `computeBounds`.

## Quick example

```json
[
  { "$entityInit": "world", "width": 800, "height": 600 },
  { "$physicsInit": true, "gravity": [0, 980], "start": false },

  { "$entityAdd": "ball",  "type": "circle", "group": "ball",
    "translation": [400, 40], "scale": [32, 32],
    "physics": true, "mass": 1, "restitution": 0.8 },
  { "$entityAdd": "floor", "group": "floor",
    "translation": [0, 560], "scale": [800, 40],
    "physics": true, "fixed": true },

  { "$collisionOn": true, "groups": ["ball", "floor"], "do": [
    { "$entityUpdate": { "$var": "collisionA" }, "color": [1, 0.4, 0.2, 1] }
  ] },

  { "$physicsStep": true, "dt": 0.016 }
]
```

## What collides with what

A body collides with every other, whatever their groups. A `mask` limits it to the groups it names, and `"mask": []` to none:

```json
[
  { "$entityAdd": "wall", "group": "walls", "physics": true, "fixed": true },
  { "$entityAdd": "ghost", "group": "ghosts", "mask": ["players"], "physics": true },
  { "$entityAdd": "hero", "group": "players", "physics": true }
]
```

- Both bodies have to allow it: the ghost goes through the wall, though the wall has no `mask`. So a `mask` needs every group its body is to meet, those of triggers too.
- `{ "$entityUpdate": "ghost", "mask": null }` takes the `mask` off.

## Finding entities

`$entityList` gives the entities of a `group`, of a `type`, or of both, and `$entityNearest` the one of those closest to a point in the world. Neither goes through the rest of the store.

```json
[
  { "$entityList": "enemies" },
  { "$entityList": true, "type": "light" },
  { "$entityList": "enemies", "type": "sphere", "prop": "id" },
  { "$entityNearest": "enemies", "x": 400, "y": 300 }
]
```

Both also take `where`, a query by any property `$entityGet` takes, your own included, written as `$storage` of `@jexs/client` takes one. `near` lists what is around a point, the nearest first, each with its `distance`:

```json
[
  { "$entityList": "enemies", "where": { "state": "asleep", "stats.hp": { "min": 1, "below": 20 } } },
  { "$entityList": true, "where": { "tags": { "has": "loot" }, "visible": true } },
  { "$entityList": "enemies", "near": [400, 300], "within": 150, "limit": 5 },
  { "$entityNearest": "enemies", "x": 400, "y": 300, "within": 200, "where": { "hp": { "above": 0 } } }
]
```

- A path goes into objects by name and into lists by index: `{ "translation.0": { "min": 100 } }`.
- All of a `where` has to be so. `min` and `max` include the bound, and `above` and `below` don't. `null` finds those without the property.
- How far away an entity is goes by its center, not by its `translation` or its edge. That of a mesh is the middle of its bounds, and a `pivot` is a point. z only counts when the point has one.
- For what is around another entity, use its center: `"near": { "$entityGet": "player", "prop": "worldCenter" }`. In 2D with things at several z, give only its x and y.
- With `prop` you get that property of each and not the whole entity, which is much faster for many. With a list of them, as `$entityGet` takes too, each is an object with those: `"prop": ["id", "hp"]` gives `{ id, hp }`. After a search near a point, `distance` is one as well.
- Without `near` they come in no order to count on.
- There can be any number of groups, but bodies with `physics` can only use 32, in their `group` and `mask`.

## Changing entities

`$entityUpdate` takes an id and the fields to change. After changing an entity you read, give it the entity to save all of your own fields at once:

```json
[
  { "$entityGet": "horse", "$as": "h" },
  { "$setVars": { "h.hp": { "$subtract": [{ "$var": "h.hp" }, 5] }, "h.scared": true } },
  { "$entityUpdate": { "$var": "h" } }
]
```

- What you read is a copy, but an object or a list in one of your fields is the one the entity has: `h.stats.hp` changes the entity at once, and `h.hp` only when it is saved.
- What the engine keeps, such as `translation`, `rotation`, `vx` or `mass`, isn't saved from it, as physics may have changed it since. Give those beside `$entityUpdate`.
- One of your own fields that something else changed since you read the entity is overwritten. To save only some, read only those, with the `id`: `{ "$entityGet": "horse", "prop": ["id", "hp"] }`.

`$entityUpdate`, `$entityMove` and `$entityRemove` also take a list of ids, and do the same to each:

```json
[
  { "$entityUpdate": ["rain", "glow"], "visible": false },
  { "$entityRemove": { "$entityList": "bullets", "prop": "id" } }
]
```

A list or an object given as a field is then shared by all of them.

## Whole files

Register a parsed file as one mesh, and an entity with it gets everything in the file, bones included:

```json
[
  { "$meshRegister": "boat", "scene": { "$parseGLB": { "$var": "buf" } } },
  { "$entityAdd": "boat1", "mesh": "boat" },
  { "$entityUpdate": "boat1/motor", "ry": 20 },
  { "$entityAdd": "lamp", "type": "sphere", "parent": "boat1/mast" }
]
```

- Each thing in the file is an entity named after both, in the group `parts`. They go when the entity is removed.
- With `"type": "mesh"` the entity collides as the triangles of all of it, and with any other type as its own shape around it. Either way it is one body.
- A ray that hits a part hits the entity. It goes by the mesh as it is bent, and a body by the mesh as it was made.
- Its animations play with `animation`: `{ "$entityUpdate": "anna", "animation": { "name": "walk", "loop": true } }`. A scene of `@jexs/gl` plays them as it is drawn, and a world without one as it steps.
- The file's meshes are registered too, such as `boat/hull/0`. Of a file that is a set of things, `node` registers one of them as a mesh of its own: `{ "$meshRegister": "boat", "scene": { "$var": "harbour" }, "node": "boat" }`. Its meshes are then named as its parts, such as `boat/hull`.
- The parts look as the entity does: its `color`, `castShadow`, `drawDistance` and so on are passed on to them. A mesh with `looks` in the scene keeps those, as tires that stay black on a painted car: `{ "$setVars": { "scene.meshes.harbour/boat:rubber/0.looks": { "color": [1, 1, 1, 1] } } }`.
- `$entityGet` gives the ids of an entity's `parts`, for a change that is to be of all of them whatever their meshes say, and the `bounds` of its mesh as that was made.

### Models that say how they collide

A glTF file can say how what is in it collides, with the extensions `KHR_physics_rigid_bodies` and `KHR_implicit_shapes`, which editors such as Blender write with an add-on. An entity with such a mesh and `"physics": true` has all of it:

```json
[
  { "$meshRegister": "car", "scene": { "$parseGLB": { "$var": "buf" } } },
  { "$entityAdd": "car1", "mesh": "car", "physics": true, "translation": [0, 1, 0] },
  { "$jointUpdate": ["car1/axleL", "car1/axleR"], "drives": [{ "type": "angular", "axis": 0, "velocityTarget": 900, "maxForce": 400 }] }
]
```

- A node with a `collider` collides where it is, as a box, a sphere, a cylinder, a cone, a capsule, or the triangles of a mesh. Those that don't move by themselves are one body, which weighs and turns as all of them together.
- A node with a `motion` below another is a body of its own, as a wheel. It goes along when the entity is moved, hidden or removed with `$entityUpdate`, `$entityMove` and `$entityRemove`. It still moves when the entity is `fixed`, as a door in its frame.
- A `joint` has the id of its node, such as `car1/axleL`.
- A `trigger` only tells. The systems of a collision filter are groups: what a node is in is its `group`, and what it collides with its `mask`.
- What the entity says of its `mass`, `friction` and `restitution` counts for more than what the file does.
- `"node": "can"` on `$meshRegister` takes one thing of a file that is a set of them, with all below it.
- Not read are `convexHull`, planes, `gravityFactor`, cylinders of two widths and joint limits that give several axes one range other than 0. A file with one of these is refused, by the name of the node.

## On a worker

With `"shared": true` on `$entityInit`, or on `$glInit`, a world steps on a worker thread, so a heavy step doesn't hold up the page or the server. It needs no headers and no setup, and collision handlers run on your thread as always. A step is worked out ahead of when it is due, so a velocity you set counts from the step after.

What a player steers is a few frames late that way. Where that is felt, as in a game seen through someone's eyes, keep the world on the page's thread for as long as its steps are short, and have it step with the frames.

## In step with the frames

A world steps 60 times a second, and between two steps its bodies are drawn where they would be. With `"everyFrame": true` on `$physicsInit` it takes a step in each frame instead, as long as that frame, so bodies are drawn where they are:

```json
{ "$physicsInit": true, "gravity": [0, -9.8, 0], "everyFrame": true }
```

- A frame longer than 1/60 s is divided into steps, so a slow one loses nothing.
- What happens then depends a little on the frame rate. Leave it out where it has to come out the same each time.
- It does nothing for a world on a worker.

## Bodies

A body moves and turns as a real one of its shape and `mass` would: it tips off an edge, rolls down a slope, and spins when it is hit off its center. Bodies that lie on each other fall asleep together once they rest, and cost nothing until something wakes them.

- `spinX`, `spinY` and `spinZ` are how fast it turns, in degrees a second.
- `fixedRotation` keeps what it touches from turning it, as a character that shouldn't fall over. It still turns by the `rotation` and the `spinX`, `spinY` and `spinZ` it is given. One driven by `moveX` or `moveY` never turns by itself.
- `fixed` keeps it from being moved at all, as a floor.
- `asleep` tells whether it rests. A body added with `"asleep": true` stays where it is put, at no cost, until something touches it or takes away what it lies on, as the things in a room do.
- `friction` is how much it holds on to what it touches: `0.6` unless you set it, `0` for ice. `restitution` is how much it bounces: `0` unless you set it, `1` to lose nothing. Where two bodies meet, the bouncier one counts.
- `damping` slows a body as air would: it is how much of its speed it loses every 1/60 of a second. After a second, `0.01` leaves it about half its speed and `0.1` almost none. There is none unless you set it, on the body or for all of them on `$physicsInit`.
- With a `gravity` of x and y the world is flat, and bodies turn only in its plane. With one of x, y and z they turn any way.

`$physicsApply` pushes a body by as much speed as `impulse` says, whatever its mass, and turns it too when the push is `at` a point off its center:

```json
{ "$physicsApply": "crate", "impulse": [0, -200], "at": [420, 300] }
```

Bodies go on in steps of 1/60 s, and are drawn between two of them. What isn't a body is drawn where it was put. `$entityGet` with the `prop` `drawn` gives where that is in this frame, and `drawnRotation` how it is turned, for a camera or a label that follows one.

## Walking

A body with a `stepHeight` walks, as a character does. Set how fast it goes and it finds its own way over the ground:

```json
[
  { "$entityAdd": "anna", "type": "capsule", "scale": [0.6, 0.6, 1.8], "rx": -90,
    "physics": true, "mass": 70, "stepHeight": 0.35, "moveX": 0, "moveZ": 0 },
  { "$entityUpdate": "anna", "moveX": 1.4 },
  { "$physicsApply": "anna", "impulse": [0, 4.5, 0] }
]
```

- It goes over what is lower than its `stepHeight`, and down as much without leaving the ground. What is higher stops it.
- It stands on ground no steeper than its `maxSlope`, 45 degrees unless you set it, and slides down what is.
- It goes along with what it stands on, to which `moveX`, `moveY` and `moveZ` are relative, and weighs on it. In the air it keeps the speed that gave it.
- `$entityGet` with the `prop` `standsOn` gives what it stands on, or `null` in the air.
- It has to stand upright: a box, a `cylinder` or a `capsule`, each taller than its step. The last two run along z, so turn them up. Up is against gravity, in a flat world too.

## Contacts

`$collisionOn` runs steps when bodies of two groups touch: `on` the `start`, at the `end`, or in every step they `stay` in touch, which it does unless told:

```json
{ "$collisionOn": true, "groups": ["car", "walker"], "on": "start", "do": [
  { "$if": { "$gt": [{ "$var": "collisionSpeed" }, 3] },
    "then": { "$entityUpdate": { "$var": "collisionB" }, "hurt": { "$var": "collisionImpulse" } } }
] }
```

- `collisionA` and `collisionB` are the two, in the order of `groups`, and `collisionPartA` and `collisionPartB` which part of a model it was.
- `collisionPoint` is where, `collisionNx`, `collisionNy` and `collisionNz` the way from A to B, `collisionSpeed` how fast they met and `collisionImpulse` how hard.
- Each time has a scope of its own, in the one the handler was set up in. A write that is to stay takes `"$bubble": true`.

`$physicsStep` goes through a `dt` over 1/60 in several steps, so a server that ticks 20 times a second simulates as closely as a page does. No more than a second is simulated at once: what is longer is left out.

## Rays and places

`$physicsRaycast` gives what is drawn along a ray, and with `bodies` what collides there, which is found quickly among thousands:

```json
[
  { "$physicsRaycast": true, "from": [0, 1.6, 0], "dir": [0, 0, -1], "bodies": true, "far": 40, "limit": 1, "mask": ["walker", "land"] },
  { "$physicsOverlap": true, "at": [4, 1, 2], "radius": 3, "mask": ["walker"] },
  { "$physicsOverlap": "crate" }
]
```

- A hit names the `part` of a model, has the `point` and how far along it is, and for a body the `normal`, the way it faces there.
- Hidden bodies are hit, one the ray begins in isn't, and a `trigger` only when `mask` names its group.
- `$physicsOverlap` gives what is in a ball, a box of a `size` or at a point, or what the body of an entity is in, each with how deep.

## Water

A `trigger` with a `density` carries what is in it by as much of it as that takes the place of, and slows it:

```json
[
  { "$entityAdd": "lake", "type": "quad", "translation": [-50, -10, -50], "scale": [100, 10, 100],
    "physics": true, "fixed": true, "trigger": true, "density": 1000, "mask": ["boat"] },
  { "$entityAdd": "canoe", "group": "boat", "mesh": "canoe", "physics": true, "mass": 40, "translation": [0, 0.2, 0] }
]
```

What is lighter than that much of it floats, as deep in it as it is heavy, and rights itself. What is long goes farther along than across.

## Joints

| `type` | Holds |
|---|---|
| `distance` | two anchors at `restLength` from each other, as a rod |
| `spring` | nothing, but pulls them toward `restLength` |
| `ball` | them together, free to turn any way |
| `hinge` | them together, free to turn only about `axis`, between `minAngle` and `maxAngle` |
| `general` | what its `limits` and `drives` say, axis by axis |

```json
{ "$jointAdd": "door", "type": "hinge", "a": "frame", "b": "panel",
  "anchorB": [0, 0.5, 10], "axis": [0, 0, 1], "minAngle": 0, "maxAngle": 100 }
```

A `general` joint is described as those of a glTF file are. The axes are A's own (0 for x, 1 for y, 2 for z), and B is free along and about each that nothing is said of. A limit with a `stiffness` is a spring, and a drive is a motor, a brake or a spring too. A wheel is a `cylinder` on one: held sideways, sprung up and down, and turned by a motor.

```json
{ "$jointAdd": "axle", "type": "general", "a": "car/axle", "b": "wheel/hub",
  "limits": [
    { "linearAxes": [0, 2], "max": 0 },
    { "linearAxes": [1], "min": 0, "max": 0, "stiffness": 35000, "damping": 3500 },
    { "angularAxes": [1, 2], "max": 0 }
  ],
  "drives": [{ "type": "angular", "axis": 0, "velocityTarget": 0, "maxForce": 0 }] }
```

`$jointUpdate` changes a joint while it holds, which is how such a car is driven. What isn't given stays, and a limit or drive given with `"remove": true` is taken away:

```json
{ "$jointUpdate": ["axleL", "axleR"], "drives": [{ "type": "angular", "axis": 0, "velocityTarget": 900, "maxForce": 400 }] }
```

- B turns from A about A's y, then about z, then about its own x. So a wheel steers about y and spins about x.
- Without `a` or `b`, a `general` joint holds the other to the world. Without `a` its axes are the world's: a drive about 2 then keeps a bicycle upright, whichever way it goes.
- `mass` counts: a wheel of 20 carries a car of 1200, but not a truck of 20,000.

What a joint holds doesn't collide with each other unless it has `"collide": true`.

## Using directly from TypeScript

```ts
import { EntityStore, physicsStep, STRIDE, F_TY } from "@jexs/physics";

const store = new EntityStore(1000);
const slot = store.add("ball", "circle", "ball", [], undefined, {
  translation: [0, 10, 0],
  mass: 1,
  physics: true,
});

physicsStep(store, { gravity: [0, 980], damping: 0.01, bounds: null }, 0.016);

console.log(store.rows[slot * STRIDE + F_TY]); // current Y
```

`store.rows` has where every entity is in the world, and `store.motion` how it moves, with `MOTION` numbers for each and offsets that start with `M_`. After you write to them, tell the store, or what you wrote isn't drawn:

| Wrote | Call |
|---|---|
| Its place, rotation or size | `store.place(slot)`, which takes along what is attached to it |
| Color or part of its picture | `store.touch(slot)` |
| Opacity, the alpha of its color, or anything in `store.meta[slot]` | `store.touchLook(slot)` |
| Its `group`, `mask`, `type` or `meshId` in `store.meta[slot]`, or `FLAG_PHYSICS` | `store.repackCollision(slot)` |
| Its mass | `store.repackMass(slot)` |
| How it moves | Nothing, or `wakeBody(store, slot)` for one that may be asleep |

`store.findSlots(group, type)` gives the slots of a group, of a type (`findSlots(undefined, "light")`), or of both.

What an attached entity has relative to its parent is in `store.ownNumbers(slot)`, from `store.ownBase(slot)` on: write there, not to its row.

Places have about 7 digits. Past 16,000 units from the origin they go in steps of 0.001 or more, so keep a world that is simulated closely nearer to it.

### Coming from the store with `data`

- `store.data` is `store.rows`, where an attached entity is in the world and not relative to its parent. `getWorldTransform` and `invalidateWorldTransform` are gone.
- Speeds, mass and such moved from there to `store.motion`: `F_VX` is `M_VX`.
- `renderPos`, `renderRot` and `computeRenderPositions` are gone: `store.readDrawn(slot, out)` gives where an entity is drawn between two steps.
- `meta.dirty` and `meta.children` are gone: call the above, and use `store.findChildren(slot)`.

## License

[MIT](https://github.com/FranChapeta/jexs/blob/master/LICENSE)
