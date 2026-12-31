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
| `glCamera` `glCameraRemove` | Move / orient / look-at the camera, follow an entity, shake. With a name, a camera of its own whose picture is a texture |
| `glSettings` | Change how the scene is drawn while it runs: resolution, how far things keep their detail, ambient light, sky, fog, bloom, blur, FXAA and SSAO |
| `glRegisterMesh` | Upload an imported mesh (typically from `parseGLB`) to the GPU for instanced rendering, in place of the one with the same id. `$meshRemove` frees it again |
| `glTexture` `glAtlas` `glFont` | Load textures, sprite atlases and bitmap fonts. Images are smoothed; `"linear": false` keeps the hard pixels of pixel art, and `"wrap": ["repeat", "repeat"]` has a texture go on past its edges. In 3D the graphics card keeps them [compressed](#compressed-textures) |
| `glFrame` | Set a static atlas frame on an entity |
| `glText` | Render bitmap text |
| `glShader` | Bind a custom shader. It is made while the app goes on, so give all of them early: they are made at the same time. One that can't be made says so in the console, and leaves the one it was to replace in use. In 3D, `"scene": true` has it read the lights and the fog of the scene |
| `glAnimate` `glTween` | Drive a per-entity animation, or tween a value with an easing function |
| `glTilemap` `glTilemapSet` | Build and edit a tilemap layer |
| `glTrail` `glTrailRemove` | Attach a motion trail to an entity |
| `glParticle` | Emit a particle burst |
| `glTransition` | Cross-fade post-process effects |
| `glHit` `glRaycast` | Pick an entity under the cursor, or cast a ray into the scene |
| `glSnapshot` | Take a picture of the scene as a file, of any size and without its background if you want |

Rendering reads directly from `@jexs/physics`'s `EntityStore` — there's no scene graph to maintain; whatever's in the store is what gets drawn.

## Quick example

```json
[
  { "$entityInit": "world", "width": 800, "height": 600 },
  { "$glInit": "#scene", "width": 800, "height": 600, "perspective": true, "depth": true, "clear": [0.05, 0.06, 0.08, 1] },

  { "$glRegisterMesh": "robot", "scene": { "$parseGLB": { "$fetch": "/models/robot.glb" } } },
  { "$entityAdd": "robot-1", "mesh": "robot", "translation": [0, 0, -5] },
  { "$entityAdd": "sun", "type": "light", "directional": true, "dirX": -0.5, "dirY": -1, "dirZ": -0.7, "castShadow": true },

  { "$glCamera": true, "z": 5, "lookAt": [0, 0, 0] }
]
```

## Whole files

A GLB file often has several meshes, placed on each other. Registered with `scene`, all of it is one mesh to add:

```json
[
  { "$glRegisterMesh": "boat", "scene": { "$parseGLB": { "$fetch": "/models/boat.glb" } } },
  { "$entityAdd": "boat1", "mesh": "boat", "translation": [0, 0, -5] },
  { "$entityAdd": "boat2", "mesh": "boat", "translation": [8, 0, -5], "castShadow": false },
  { "$entityUpdate": "boat1/motor", "ry": 20 }
]
```

- Each thing in the file is an entity attached to the one you added, named after both. Change one as any other, by that id.
- What the entity looks like counts for all of it: `color`, `shader`, `castShadow`, `outline` and the like.
- The meshes are registered under their own ids too, such as `boat/hull/0`, to add one by itself.

## People and other meshes that bend

People and animals in a GLB file bend with a skeleton. Its bones come with the rest of the file, as entities to move or to attach things to:

```json
[
  { "$glRegisterMesh": "person", "scene": { "$parseGLB": { "$fetch": "/models/person.glb" } } },
  { "$entityAdd": "anna", "mesh": "person", "translation": [0, 0, -5] },
  { "$entityUpdate": "anna/head", "rx": 20 },
  { "$entityAdd": "torch", "type": "mesh", "mesh": "torch", "parent": "anna/hand.R" },
  { "$entityAdd": "anna-coat", "mesh": "coat", "parent": "anna", "skeleton": "anna" }
]
```

A file's animations come with it too, and `animation` plays them by name:

```json
[
  { "$entityUpdate": "anna", "animation": { "name": "walk", "loop": true, "fade": 0.3 } },
  { "$entityUpdate": "anna", "animation": { "name": "wave", "fade": 0.2, "onEnd": [
    { "$entityUpdate": "anna", "animation": { "name": "idle", "loop": true, "fade": 0.3 } }
  ] } },
  { "$entityUpdate": "anna", "animation": { "speed": 1.5 } },
  { "$entityGet": "anna", "prop": "animation" }
]
```

- Without `loop` it plays once and stays as it ended. `fade` goes over to it from whatever pose the entity is in.
- Naming the one that plays already changes nothing about where it is, so a step that runs every frame can say it each time. `offset` puts it somewhere else.
- It moves only what it has tracks for. The rest, such as a head that looks at something, is yours to move.
- `animations` on `$glRegisterMesh` adds those of other files made for the same skeleton, such as `{ "$var": "moves.animations" }` of a parsed one.
- What is small on screen is moved 60 or 40 times a second, and what is out of view 30 times, however many frames there are. That is hard to see, and leaves more time for the rest of a crowd. An entity that fills a quarter of the height is moved in each frame.
- `skeleton` has a mesh follow the bones of another entity, for clothes and hair from other files. They go by the names of the bones.
- Shadows, outlines, SSAO and rays go by the mesh as it is bent, and so do custom shaders. Collisions go by the mesh as it was made: for a person, a simpler shape does better.
- Many entities with one mesh are drawn at once, whatever each one's bones are doing.
- A mesh you register by itself bends too, with its `skin`.

## Meshes with many triangles

With `"lod": true` on `$glRegisterMesh`, a mesh is drawn as simpler versions of itself where it is small on the screen. They are made in the background when the mesh is registered, up to four of them, and each is only used where it is off by less than a pixel. Collisions and rays go by the mesh itself, and shadows by the version that is drawn.

It is worth it for meshes with thousands of triangles that are seen from afar, or many times at once. Grass and leaves stay as they are: they are made of so many small parts that a simpler version would have fewer of them, and look bare.

For those, make the simpler meshes yourself and give them as a list. Each takes over where the mesh gets smaller on the screen than `below`, a part of the view's height:

```json
[
  { "$glRegisterMesh": "oak-mid", "positions": { "$var": "mid.positions" }, "indices": { "$var": "mid.indices" } },
  { "$glRegisterMesh": "oak-flat", "positions": { "$var": "flat.positions" }, "uvs": { "$var": "flat.uvs" }, "material": { "$var": "flat.material" } },
  {
    "$glRegisterMesh": "oak",
    "positions": { "$var": "oak.positions" },
    "indices": { "$var": "oak.indices" },
    "lod": [{ "mesh": "oak-mid", "below": 0.4 }, { "mesh": "oak-flat", "below": 0.1 }]
  }
]
```

Entities only name the first, `"mesh": "oak"`. Each mesh has a material of its own, so the last one can be a flat picture of the rest. The change is seen where they look different: give each a `below` at which they don't.

What doesn't have to be seen from afar at all, such as grass or small stones, can have a `drawDistance`:

```json
{ "$entityAdd": "grass-1", "type": "mesh", "mesh": "grass", "translation": [4, 0, -9], "drawDistance": 60 }
```

It fades out over the last tenth of that, and past it is neither drawn nor casts a shadow. It still collides.

`{ "times": 130, "least": 45 }` goes by how large it is instead: 130 times the radius of the ball around it, and at least 45. An entity with a whole file as its mesh passes it on to its parts, so the handles of a car go sooner than its body.

Through a scope or binoculars things are seen from further away: with a `fov` under 60, the distance grows as much as things look larger. At a `fov` of 30 that is a bit over twice.

For a slower device, or as a setting of a game, `distanceScale` changes all of these distances at once. It is on `$glInit`, or at any time on `$glSettings`:

```json
{ "$glSettings": true, "distanceScale": 0.5 }
```

At `0.5` the grass above goes at 30, and meshes with `lod` get simpler at half the distance. Those that are made by themselves may then be off by two pixels, not one. What has neither is drawn as before, as far as the `far` of the camera.

## Leaves and fences

A texture with clear parts can be drawn in two ways in 3D:

| Way | How | For |
|---|---|---|
| Cut out | `"alphaCutoff": 0.5` | Leaves, grass, fences: each part is there or it isn't. Its shadow has the same holes, and any number of them can stand in front of each other |
| Blended | Without it | Glass, smoke, soft edges: each part is as see-through as the texture. Drawn from the farthest to the nearest, and casts no shadow |

An imported mesh is cut out, blended or solid as its material says.

All that is see-through is blended, such as water with an `opacity` of 0.6. It gets no `ssao`, and light goes through it as if it weren't there. `"castShadow": true` gives it the shadow of something solid, in the shape of its texture if that has clear parts.

Save pictures without clear parts in a file that has no alpha, such as a JPEG or a WebP without it: they load faster.

Pictures are decoded beside the frames, so one can be loaded while something moves. Firefox does so for PNG and WebP but not for JPEG, so save what is loaded during a game as one of those.

## Both sides of a surface

In 3D, only the front of each triangle is drawn: the side its vertices go around counterclockwise on. The inside of something solid is never seen, and leaving it out saves time.

Something thin is seen from behind too, such as a leaf, a flag or a sheet of paper. So is a box or a sphere with the camera inside it. Those need `doubleSided`:

```json
[
  { "$entityAdd": "flag", "mesh": "cloth", "translation": [0, 3, 0], "doubleSided": true },
  { "$glRegisterMesh": "leaf", "positions": { "$var": "leaf.positions" }, "material": { "baseColorUri": "/leaf.webp", "doubleSided": true } }
]
```

- An imported mesh has it where its file says so. Blender exports a material as two-sided unless **Backface Culling** is on, so turn that on for all that is solid.
- `"doubleSided": false` on an entity draws only the front, whatever the material of its mesh says.
- Shapes without depth, and those with their own `vertices`, always show both sides.

## Compressed textures

The graphics card keeps textures compressed in 3D, in a quarter of the memory or less. This happens by itself: a model's as they are loaded, and those of `$glTexture` once a 3D entity has them. The files stay ordinary pictures, and nothing has to be converted.

| | Colors | Normal maps |
|---|---|---|
| Computers | BC7 | BC5 |
| Phones | ETC2 | EAC |

It can hardly be told from the picture. These stay exact:

- One with `"compress": false`. Use it for a picture that is both shown and a `normalMap`, as only two of the colors of a normal map are kept, and for one that holds numbers and not colors.
- One with `"linear": false`, the frames of `$glAtlas`, text, and all that is 2D.
- One with a side that is under 64 pixels, or that isn't a multiple of 4. Save pictures for models with sides that are.

## What hides what

In 3D, what is nearer hides what is behind it. Two fields of an entity change that:

| Field | What it does | For |
|---|---|---|
| `"depthTest": false` | Nothing else in the scene hides it | Markers, name tags, handles to drag |
| `"depthBias": -1` | It is seen over another surface in the same place, where the two would flicker | Posters, road lines, shadows drawn as a picture |

### What isn't drawn at all

Where there is a lot in view, what is hidden behind something else isn't drawn, such as what is in the other rooms of a house. This happens by itself: the big and simple things in view, such as walls, are drawn into a picture of how far they are, and what is behind them in it is left out. What is hidden still casts its shadow.

- An entity is left out as a whole, or drawn as a whole. A house that is one mesh is always drawn, one that is a mesh for each room isn't.
- What has a custom shader is left out as well, going by where the entity is, not by where the shader moves it. It doesn't hide others.
- Something hides others if it is solid, has no more than 20,000 triangles and stays where it is. What moves, such as a door, hides nothing until it has been still for a moment.
- The picture is a frame or two old. When the camera moves fast, the edge of what comes into view from behind something may be missing for a frame.
- What is in the pictures of cameras with a name and in snapshots is always drawn.

`"occlusionCulling": false` on `$glInit` draws all that is in view.

## Outlines

`outline` draws a line around an entity in a 3D scene, to show what is selected or can be picked up:

```json
{ "$entityUpdate": "chest", "outline": { "color": [1, 0.8, 0], "width": 3 } }
```

| Field | What it does |
|---|---|
| `color` | `[r, g, b, a]`, white by default |
| `width` | Pixels of the page, 3 by default, however far the entity is |
| `depthTest` | `false` shows the line through what is in front of the entity |

The line goes around the entity and all that is attached to it, so a character made of parts has one line around all of it. A part can have an `outline` of its own, or `false` to be left out. `"outline": null` takes the line off.

Each different `outline` in view takes a few more passes over the picture, however many entities share it.

## Screens, mirrors and maps

`$glCamera` with a name in place of `true` makes another camera. What has that name as its `texture` shows what the camera sees, live:

```json
[
  { "$glCamera": "gate", "width": 512, "height": 288, "x": 0, "y": 6, "z": 10, "lookAt": [0, 1, 0] },
  { "$entityAdd": "screen", "type": "quad", "texture": "gate", "emissive": true, "translation": [3, 1, 0], "scale": [1.6, 0.9, 0] }
]
```

| For | How |
|---|---|
| A security screen | `"emissive": true` on what shows it, for the lights of the scene not to change its colors |
| A rear-view mirror | A camera that looks back, on an entity with `"uv": [1, 0, -1, 1]`, which flips it as a mirror does |
| A map in 3D | A camera high up that looks down, with `"ortho": true` |
| A map in 2D | A camera with a `zoom` under 1, on an entity with `"pinned": true` |
| A picture of one thing | A camera that nothing shows, and `$glSnapshot` with its name as `camera` |

Each is about as much work as drawing the scene again at the size of its picture, but only while something in view shows it. The canvas's effects, such as bloom and SSAO, and outlines aren't in it.

## Resolution

A scene is drawn with as many pixels as the screen has where the canvas is. Two settings change that, on `$glInit` or at any time on `$glSettings`:

| Setting | What it does |
|---|---|
| `resolution` | The most lines to draw, such as `1080` or `720`. `0`, the default, is as many as the screen has there, which is also the most it can be |
| `renderScale` | The share of those to draw on each side, from `0.1` to `2`. At `0.5` a quarter of the pixels are drawn; over `1` it is smoother than the screen, and slower |

How many frames a second there are is as the screen shows them, or fewer with `maxFps`: a scene that takes a little longer than a frame of a fast screen goes up and down between two rates, where every second frame looks steadier.

The picture is stretched over the canvas, so where things are, how wide outlines and blurs look and what `$glHit` finds stay the same. HTML over the canvas stays sharp, and a `$glSnapshot` has its full size.

As a select and a slider in the settings of a game:

```json
[
  {
    "$tag": "select",
    "events": { "change": { "do": { "$glSettings": true, "resolution": { "$var": "value" } } } },
    "content": [
      { "$tag": "option", "value": "0", "content": "Full" },
      { "$tag": "option", "value": "1080", "content": "1080p" },
      { "$tag": "option", "value": "720", "content": "720p" }
    ]
  },
  {
    "$tag": "input", "type": "range", "min": 50, "max": 100, "value": 100,
    "events": { "input": { "do": { "$glSettings": true, "renderScale": { "$divide": [{ "$var": "value" }, 100] } } } }
  }
]
```

It helps where the graphics card is what is slow, as [the metrics](#finding-what-is-slow) tell. For hard pixels in place of smooth ones, give the canvas `image-rendering: pixelated` in CSS.

## Lights

A 3D scene has only its `ambient` light until you add others. Each is an entity of `type: "light"`, so it can be moved, tweened, hidden or attached to something like any other:

| Light | How |
|---|---|
| Sun | `"directional": true`, shining along `dirX`, `dirY`, `dirZ` on everything |
| Spot light | `"coneAngle": 30`, shining along `dirX`, `dirY`, `dirZ` as far as its `radius` |
| Point light | Neither, shining every way as far as its `radius` |

`color` is a light's color, and its brightness: it can go above 1. A sun and a spot light cast shadows with `"castShadow": true`.

Up to 256 lights in view are on at once, 8 of them suns. Of the suns, the brightest one with `castShadow` casts shadows, and of the spot lights with a `coneAngle` up to 75, the 16 that light the most of the view, 4 of them the sharpest. However high something is, it casts a shadow, so a sky or clouds drawn as a shape need `"castShadow": false`.

Both sides of a surface are lit, each by the lights it faces. Which is the front of a mesh's triangle goes by its order: its vertices go around counterclockwise, as in glTF.

## Shaders of your own

`$glShader` registers one under a name, for the `shader` of entities. Declare those of these that it reads:

| | In 2D | In 3D |
|---|---|---|
| Of a vertex | `a_position` (vec2) | `a_position` (vec3), `a_normal` (vec3), `a_color` (vec4), `a_uv` (vec2), `a_useTexture` (float) |
| To place it | `u_projection`, `u_transform` (mat3) | `u_projection`, `u_view`, `u_model` (mat4) |
| Of its entity | `u_color` (vec4), `u_texture` | `u_color` (vec4), `u_texture` |
| Of the scene | `u_time` | `u_time`, and more with `"scene": true` |

`"scene": true` gives both sources of a 3D shader these, which it doesn't declare:

| | |
|---|---|
| `u_projection`, `u_view` (mat4), `u_eyePos` (vec3) | The camera |
| `u_suns` (int), `u_sunDirs`, `u_sunColors` (vec3[8]) | How many directional lights are on, the way each shines and its color, the one that casts shadows first |
| `u_ambientColor` (vec3) | The ambient light |
| `u_fogColor` (vec3), `u_fogNear`, `u_fogFar` (float) | The fog, 0 for both distances without one |

The colors are in linear light. The shadows, and point and spot lights, are not among it.

## Finding what is slow

`"metrics": true` on `$glInit` shows the frames a second, the pixels that are drawn, the entities, the draw calls and how many milliseconds the graphics card takes, over the canvas:

```
FPS: 60
Resolution: 1920 x 1080
Entities: 304
Draw calls: 26
GPU: 0.89 ms
  Cameras: 0.26
  Culling: 0.02
  Shadows: 0.07
  SSAO: 0.09
  Scene: 0.19
  Particles: 0.08
  Outlines: 0.06
  Effects: 0.14
```

A frame has 16.7 ms at 60 frames a second. When it is slow but the card takes far less than that, the time goes to the script instead: the entities, the physics or `onFrame`.

In each frame the physics steps first, then `onFrame` runs, and then the scene is drawn: what `onFrame` moves is seen in the same frame. Work that comes up every so often, such as looking for what is near, is better done there a little at a time than on timers of its own, which come between two frames and can make one late.

Fewer draw calls take the script less. Entities with the same shape and picture are drawn with one call, whatever their color. So are different meshes of up to 4,096 vertices that share their pictures, in browsers with `WEBGL_multi_draw`, such as Chrome and Safari, so have small models share one picture where they can. Those that bend, have a `shader` or have `lod` set to `true` take a call for each mesh.

| Pass | What it is | What it goes by |
|---|---|---|
| Cameras | The pictures of the cameras with a name | Their number and size |
| Culling | Finding what is hidden behind something else | The size of the canvas. Where little is hidden, it is only looked for now and then |
| Shadows | What the sun and the spot lights see | The lights with `castShadow`, their `resolution`, and the shapes near them. A spot light's are drawn again only when it or a shape in it changes, the sun's also when the camera moves |
| SSAO | `ssao` | The shapes in view, whose depth it draws first, as far away as its `radius` is more than some pixels on the screen, and the size of the canvas |
| Scene | All that is drawn, and in 2D the only one | The size of the canvas, the shapes, and what is see-through |
| Particles | `$glParticle` | How many there are and how big on the screen |
| Outlines | `outline` | How many different ones there are, and their width |
| Effects | Bloom, blur, FXAA and transitions | The size of the canvas |

Chrome and Edge tell these times. In a browser that doesn't, such as Firefox, the overlay says so.

## License

[MIT](https://github.com/FranChapeta/jexs/blob/master/LICENSE)
