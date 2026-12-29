# @jexs/physics

Entity store, physics simulation, collision detection, raycasting, and GLB/GLTF mesh loading for **Jexs**. The vector ops (`vectorAdd`, `vectorDot`, ...) are in `@jexs/core`.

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
| `JointNode` | `jointAdd`, `jointRemove` | Constraints between entities |
| `MeshNode` | `parseGLB`, `parseGLTF`, `meshRegister`, `meshRemove` | Load 3D meshes, with their skeletons and animations; auto-builds a BVH |

Adding something under an id in use replaces it: an entity (with its children), a mesh, a joint, or a collision handler for the same groups.

**Utilities** — `physicsStep`, `applyImpulse`, `wakeBody`, `raycastStore`, `rayAABB`, `buildBvh`, `queryAabb`, `raycastBvh`, `rayTriangle`, `computeBounds`.

## Quick example

```json
[
  { "$entityInit": "world", "width": 800, "height": 600 },
  { "$physicsInit": true, "gravity": [0, 980], "start": false },

  { "$entityAdd": "ball",  "type": "circle", "group": "ball",
    "translation": [400, 40, 0], "scale": [32, 32, 1],
    "physics": true, "mass": 1, "restitution": 0.8 },
  { "$entityAdd": "floor", "group": "floor",
    "translation": [400, 580, 0], "scale": [800, 40, 1],
    "physics": true, "fixed": true },

  { "$collisionOn": true, "groups": ["ball", "floor"], "do": [
    { "$entityUpdate": { "$var": "collisionA" }, "color": [1, 0.4, 0.2, 1] }
  ] },

  { "$physicsStep": true, "dt": 0.016 }
]
```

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
- The file's meshes are registered too, such as `boat/hull/0`, for a file that is a set of things to add one by one.

## On a worker

With `"shared": true` on `$entityInit`, or on `$glInit`, a world steps on a worker thread, so a heavy step doesn't hold up the page or the server. It needs no headers and no setup, and collision handlers run on your thread as always. A step is worked out ahead of when it is due, so a velocity you set counts from the step after.

## Bodies

A body moves and turns as a real one of its shape and `mass` would: it tips off an edge, rolls down a slope, and spins when it is hit off its center. Bodies that lie on each other fall asleep together once they rest, and cost nothing until something wakes them.

- `spinX`, `spinY` and `spinZ` are how fast it turns, in degrees a second.
- `fixedRotation` keeps it from turning, as a character that shouldn't fall over. One driven by `moveX` or `moveY` never turns by itself.
- `fixed` keeps it from being moved at all, as a floor.
- `friction` is how much it holds on to what it touches: `0.6` unless you set it, `0` for ice. `restitution` is how much it bounces: `0` unless you set it, `1` to lose nothing. Where two bodies meet, the bouncier one counts.
- `damping` slows a body as air would. There is none unless you set it, on the body or for all of them on `$physicsInit`.
- With a `gravity` of x and y the world is flat, and bodies turn only in its plane. With one of x, y and z they turn any way.

`$physicsApply` pushes a body, and turns it too when the push is `at` a point off its center:

```json
{ "$physicsApply": "crate", "impulse": [0, -200], "at": [420, 300] }
```

## Joints

| `type` | Holds |
|---|---|
| `distance` | two anchors at `restLength` from each other, as a rod |
| `spring` | nothing, but pulls them toward `restLength` |
| `ball` | them together, free to turn any way |
| `hinge` | them together, free to turn only about `axis`, between `minAngle` and `maxAngle` |

```json
{ "$jointAdd": "door", "type": "hinge", "a": "frame", "b": "panel",
  "anchorB": [0, 0.5, 10], "axis": [0, 0, 1], "minAngle": 0, "maxAngle": 100 }
```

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
