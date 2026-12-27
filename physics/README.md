# @jexs/physics

Entity store, physics simulation, collision detection, raycasting, and GLB/GLTF mesh loading for **Jexs**. The vector ops (`vectorAdd`, `vectorDot`, ...) are in `@jexs/core`.

Environment-agnostic — runs in browser or Node.js. Used by [@jexs/gl](https://github.com/FranChapeta/jexs/tree/master/gl) for rendering and by [@jexs/client](https://github.com/FranChapeta/jexs/tree/master/client) for in-browser physics.

> Part of [Jexs](https://github.com/FranChapeta/jexs).

## Install

```bash
npm install @jexs/physics @jexs/core
```

## What's inside

**EntityStore** — TypedArray-backed contiguous TRS layout (translation / rotation as quaternion / scale, plus velocity, mass, friction, color, UV, flags). Cache-friendly, GC-free for the hot loop.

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

console.log(store.data[slot * STRIDE + F_TY]); // current Y
```

## License

[MIT](https://github.com/FranChapeta/jexs/blob/master/LICENSE)
