## Games and 3D

The scene is a store of entities. `@jexs/physics` moves them and `@jexs/gl` draws whatever is in the store, so a game only says what the entities are and what happens to them. The READMEs in `node_modules/@jexs/gl` and `node_modules/@jexs/physics` cover each part with examples: read the section you need before building it.

**Let the engine move things. Working out positions, collisions or gravity in `onFrame` is a mistake**, however simple the game: it is slower, and each thing added needs a check of its own.

| For | Use, not math of your own |
|---|---|
| Moving, falling, bouncing, sliding | A body: `"physics": true` with `mass`, `friction`, `restitution`, `damping`, after one `$physicsInit` |
| Walls and ground | Bodies with `"fixed": true`, or `"type": "mesh"` for the shape of a model |
| A character | A body with `stepHeight`, steered with `moveX` and `moveZ`. It climbs steps and slopes, and `standsOn` says if it is on the ground |
| Jumps, knocks, shots | `$physicsApply` with an `impulse` |
| Boats and what floats | A fixed `trigger` with a `density` as the water |
| Wheels, doors, ropes | `$jointAdd`, driven with `$jointUpdate` |
| Pickups, zones, damage | A `trigger`, or any body, and `$collisionOn` |
| What is under the pointer, ahead or near | `$glHit`, `$physicsRaycast`, `$physicsOverlap`, `$entityNearest` |
| A camera that follows | `$glCamera` with `follow` and `followMode` |
| Moving something from A to B, playing a model's animation | `$glTween`, and `animation` on the entity |

A character that walks on land and collects a coin:

```json
[
  { "$glInit": "#game", "perspective": true, "depth": true, "resize": true, "onFrame": { "$runVar": "lib.frame", "params": {} } },
  { "$physicsInit": true, "gravity": [0, -9.8, 0] },
  { "$setVars": { "mode": "play", "coins": 0 }, "$bubble": true },
  { "$entityAdd": "sun", "type": "light", "directional": true, "dirX": -0.5, "dirY": -1, "dirZ": -0.7, "castShadow": true },
  { "$entityAdd": "ground", "type": "quad", "group": "land", "translation": [-50, -1, -50], "scale": [100, 1, 100], "physics": true, "fixed": true },
  { "$entityAdd": "player", "type": "capsule", "group": "player", "translation": [0, 1, 0], "scale": [0.6, 0.6, 1.8], "rx": -90, "physics": true, "mass": 70, "stepHeight": 0.35, "moveX": 0, "moveZ": 0 },
  { "$entityAdd": "coin1", "type": "sphere", "group": "coin", "translation": [2, 0.9, 0], "scale": [1, 1, 1], "physics": true, "fixed": true, "trigger": true },
  { "$collisionOn": true, "groups": ["player", "coin"], "on": "start", "do": [{ "$entityRemove": { "$var": "collisionB" } }, { "$setVars": { "coins": { "$add": [{ "$var": "coins" }, 1] } }, "$bubble": true }] },
  { "$glCamera": true, "follow": "player", "followMode": "tps" }
]
```

What fails without an error:

- **A `mask` lists every group a body collides with.** Without one it collides with all. Both bodies have to allow it, so a player with `"mask": ["coin"]` falls through the ground.
- **A shape is placed by the corner of its box, not by its center**, and turns about its center: a sphere of size 1 on ground at 0 has a y of 0. `$entityGet` gives the center as `worldCenter`. Only a mesh and a `pivot` are placed by their origin.
- **A `quad` is also the box**: give its `scale` a depth. A capsule and a cylinder lie along z, so `"rx": -90` stands them up.
- **In 2D, `scale` is `[w, h]`.** A third number gives the shape a depth, and it collides in 3D.
- **Only one of `angle`, `rx` and `ry` counts.** To turn something about two axes, attach it to a `"type": "pivot"` entity with `parent`, and turn one about each.
- A position is `translation`: entities have no `x` or `y`.

How a game is laid out:

- **State is plain variables** (`mode`, `coins`), set once at the start. Frames, handlers and collisions each run in a scope of their own, so what they write takes `"$bubble": true`. Where a thing is belongs to its entity, not to a variable.
- **One file for each mode** (title, play, paused, over), run by name: `{ "$runVar": { "$concat": ["lib.", { "$var": "mode" }] }, "params": {} }`.
- **`onFrame` reads input and steers**, with `glDelta` as the seconds since the last frame. Spawning, scoring and looking for what is near happen on a collision, an event or a timer.
- **Input handlers only note what is held**, and the frame acts on it. With `keys` set to `{}` at the start, the page's `body` has `"events": { "keydown": { "do": [{ "$runVar": "lib.key", "params": { "down": true } }] }, "keyup": { "do": [{ "$runVar": "lib.key", "params": { "down": false } }] } }`, and `key.json` is `[{ "$setVars": { "$fromEntries": [[{ "$concat": ["keys.", { "$var": "event.code" }] }, { "$var": "down" }]] }, "$bubble": true }]`. The frame then reads `{ "$var": "keys.KeyW" }`, `keys.ArrowUp` or `keys.Space`.
- **Add an entity once and update it.** Register a mesh once with `$glRegisterMesh` and share it between entities. `"metrics": true` on `$glInit` shows what a frame costs.
- **Menus and scores are HTML over the canvas**, written when they change and not in each frame.
- **Tuning is data**: speeds, levels, enemies and prices go in data files, not in the steps.
- **In multiplayer, the server checks each message** (its types, ranges and ids) and passes on only the fields it knows.

**To test a game without a browser**, have `jexs eval` run its own routines. It knows the entity and physics expressions, but not those of gl or the page. So give each part a file of its own in `src/client/`:

- `start.json`: `$glInit`, `$physicsInit` and `$glCamera`. It runs `lib.world` and `lib.spawn`.
- `world.json`: what is set up once, the ground and each `$collisionOn`. Running a `$collisionOn` again adds a second one, which counts each coin twice.
- `spawn.json`: what a restart puts back, the player and the coins. Adding an entity under an id that exists replaces it.
- `frame.json`: what `onFrame` runs.
- `hud.json`: what writes to the page. It is `[]` in the test.

This `test.json` in the project's root holds the right arrow for two seconds. Run it with `npx jexs eval test.json`:

```json
[
  { "$setVars": {
    "lib": {
      "world": { "$file": "src/client/world.json", "data": true },
      "spawn": { "$file": "src/client/spawn.json", "data": true },
      "frame": { "$file": "src/client/frame.json", "data": true },
      "hud": []
    },
    "keys": { "ArrowRight": true },
    "coins": 0
  } },
  { "$entityInit": "test", "width": 100, "height": 100 },
  { "$physicsInit": true, "gravity": [0, -9.8, 0], "start": false },
  { "$runVar": "lib.world", "params": {} },
  { "$runVar": "lib.spawn", "params": {} },
  { "$foreach": { "$range": [1, 120] }, "do": [{ "$runVar": "lib.frame", "params": { "glDelta": 0.0167 } }, { "$physicsStep": true }] },
  { "$return": { "coins": { "$var": "coins" }, "at": { "$entityGet": "player", "prop": "worldCenter" } } }
]
```

`"start": false` matters: physics that goes on by itself never lets the command end. How the game looks is not tested this way, so say that in your summary if you could not open it in a browser.
