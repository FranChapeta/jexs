# @jexs/gl

WebGL renderer for **Jexs** — lighting, shadows, SSAO, particles, post-processing, text, tweening, camera control.

Pairs with [@jexs/physics](https://github.com/FranChapeta/jexs/tree/master/physics) for entity-driven 3D scenes and is lazy-loaded by [@jexs/client](https://github.com/FranChapeta/jexs/tree/master/client) the first time a `gl-*` key appears in your JSON.

> Part of [Jexs](https://github.com/FranChapeta/jexs).

## Install

```bash
npm install @jexs/gl @jexs/physics @jexs/core
```

## What's inside

A single `GlNode` exposes the full renderer through JSON keys:

| Key | Purpose |
|---|---|
| `glInit` | Set up the WebGL2 context on a canvas selector, with a clear color, depth test and an `onFrame` loop |
| `glDestroy` | Tear down the context |
| `glCamera` | Move / orient / look-at the camera, follow an entity, shake |
| `glRegisterMesh` | Upload an imported mesh (typically from `parseGLB`) to the GPU for instanced rendering |
| `glTexture` `glAtlas` `glFont` | Load textures, sprite atlases and bitmap fonts. Images are smoothed; `"linear": false` keeps the hard pixels of pixel art |
| `glFrame` | Set a static atlas frame on an entity |
| `glText` | Render bitmap text |
| `glShader` | Bind a custom shader |
| `glAnimate` `glTween` | Drive a per-entity animation, or tween a value with an easing function |
| `glTilemap` `glTilemapSet` | Build and edit a tilemap layer |
| `glTrail` `glTrailRemove` | Attach a motion trail to an entity |
| `glParticle` | Emit a particle burst |
| `glTransition` | Cross-fade post-process effects |
| `glBlur` | Apply a separable Gaussian blur |
| `glSsao` | Toggle screen-space ambient occlusion |
| `glHit` `glRaycast` | Pick an entity under the cursor, or cast a ray into the scene |
| `glSnapshot` | Take a picture of the scene as a file, of any size and without its background if you want |

Rendering reads directly from `@jexs/physics`'s `EntityStore` — there's no scene graph to maintain; whatever's in the store is what gets drawn.

## Quick example

```json
[
  { "$entityInit": "world", "width": 800, "height": 600 },
  { "$glInit": "#scene", "width": 800, "height": 600, "perspective": true, "depth": true, "clear": [0.05, 0.06, 0.08, 1] },

  { "$fetch": "/models/robot.glb", "$as": "buf" },
  { "$parseGLB": { "$var": "buf" }, "name": "robot", "$as": "scene" },

  { "$foreach": { "$values": { "$var": "scene.meshes" } }, "item": "m", "do": {
    "$glRegisterMesh": { "$var": "m.id" },
    "bounds":    { "$var": "m.bounds" },
    "positions": { "$var": "m.positions" },
    "normals":   { "$var": "m.normals" },
    "uvs":       { "$var": "m.uvs" },
    "indices":   { "$var": "m.indices" },
    "material":  { "$var": "m.material" }
  } },

  { "$first": { "$keys": { "$var": "scene.meshes" } }, "$as": "meshId" },
  { "$entityAdd": "robot-1", "type": "mesh", "mesh": { "$var": "meshId" }, "translation": [0, 0, -5] },
  { "$entityAdd": "sun", "type": "light", "directional": true, "dirX": -0.5, "dirY": -1, "dirZ": -0.7, "castShadow": true },

  { "$glCamera": true, "z": 5, "lookAt": [0, 0, 0] }
]
```

## Leaves and fences

A texture with clear parts can be drawn in two ways in 3D:

| Way | How | For |
|---|---|---|
| Cut out | `"alphaCutoff": 0.5` | Leaves, grass, fences: each part is there or it isn't. Its shadow has the same holes, and any number of them can stand in front of each other |
| Blended | Without it | Glass, smoke, soft edges: each part is as see-through as the texture. Drawn from the farthest to the nearest |

An imported mesh is cut out, blended or solid as its material says.

## What hides what

In 3D, what is nearer hides what is behind it. Two fields of an entity change that:

| Field | What it does | For |
|---|---|---|
| `"depthTest": false` | Nothing else in the scene hides it | Markers, name tags, handles to drag |
| `"depthBias": -1` | It is seen over another surface in the same place, where the two would flicker | Posters, road lines, shadows drawn as a picture |

## Lights

A 3D scene has only its `ambient` light until you add others. Each is an entity of `type: "light"`, so it can be moved, tweened, hidden or attached to something like any other:

| Light | How |
|---|---|
| Sun | `"directional": true`, shining along `dirX`, `dirY`, `dirZ` on everything |
| Spot light | `"coneAngle": 30`, shining along `dirX`, `dirY`, `dirZ` as far as its `radius` |
| Point light | Neither, shining every way as far as its `radius` |

`color` is a light's color, and its brightness: it can go above 1. A sun and a spot light cast shadows with `"castShadow": true`.

Both sides of a surface are lit, each by the lights it faces. Which is the front of a mesh's triangle goes by its order: its vertices go around counterclockwise, as in glTF.

## License

[MIT](https://github.com/FranChapeta/jexs/blob/master/LICENSE)
