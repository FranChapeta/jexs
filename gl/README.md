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

Rendering reads directly from `@jexs/physics`'s `EntityStore` — there's no scene graph to maintain; whatever's in the store is what gets drawn.

## Quick example

```json
[
  { "$entityInit": "world", "width": 800, "height": 600 },
  { "$glInit": "#scene", "width": 800, "height": 600, "depth": true, "clear": [0.05, 0.06, 0.08, 1] },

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

  { "$glCamera": true, "z": 5, "lookAt": [0, 0, 0] }
]
```

## License

[MIT](https://github.com/FranChapeta/jexs/blob/master/LICENSE)
