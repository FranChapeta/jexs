# @jexs/client

Browser runtime for **Jexs** — DOM rendering, audio, WebSocket, web-push, WebRTC, controllers, and a service-worker entrypoint.

The package is an ESM library. No prebuilt bundle ships: `jexs bundle`, from [@jexs/server](https://github.com/FranChapeta/jexs/tree/master/server), builds a project's bundle from it and the project's browser node packages, into `dist/browser`, which a `client` listener serves.

> Part of [Jexs](https://github.com/FranChapeta/jexs).

## Install

```bash
npm install @jexs/client @jexs/core
```

`@jexs/physics` and `@jexs/gl` are optional peer dependencies, loaded only when a template first uses one of their expressions.

## What's inside

**Always-loaded nodes** (`clientNodes`):

| Node | Keys | Purpose |
|---|---|---|
| `DomNode` | `getProp`, `setProp`, `addClass`, `toggleClass`, `setAttr`, `querySelector`, `insertHtml`, `moveElement`, `removeElement`, ... | Read and mutate the DOM |
| `WebAudioNode` | `audio`, `audioOutput`, `audioDecode`, `audioEncode`, `audioFormats`, `audioRender` | Web Audio graphs: clips, effects, synthesis, mixing, rendering (see [Audio](#audio)) |
| `StorageNode` | `storageGet`, `storageSet`, `storageDelete`, `storageHas`, `storage` | `localStorage` / `sessionStorage`, which keep data as JSON, or with `store` a named store that keeps Blobs and files as they are (recordings, imports, a project's audio); `$storage` works on a selection of them (see [Storage](#storage)). Named as `cacheGet` and the rest name the server's cache |

What writes markup (`setProp` with `innerHTML` or `outerHTML`, and `insertHtml`) takes a value as element content does: HTML from `$tag` or `$html` is markup and gets its `events` wired up, and a string is text, so a stored or fetched value cannot add elements or handlers to the page. A fragment fetched from your own server is a string too; trust it with `{ "$html": { "$fetch": "/fragment" } }`.

**Lazy-loaded nodes** (only fetched when first used):

| Node | Keys | Purpose |
|---|---|---|
| `WsNode` | `wsConnect`, `wsSend`, `wsClose`, `wsStatus` | WebSocket client, reconnecting on its own |
| `PushNode` | `pushSubscribe`, `pushUnsubscribe` | Web Push subscription |
| `WebRTCNode` | `rtc`, `rtcConnect`, `rtcSignal`, `rtcSend`, `rtcBroadcast`, `rtcClose`, `rtcStatus` | WebRTC peers, in named meshes, sending data and media (see [Calls](#calls)) |
| `GamepadNode` | `gamepad`, `gamepadRumble` | Controller state and vibration (see [Controllers](#controllers)) |
| `PermissionNode` | `permission` | Permission states, and their changes (see [Permissions](#permissions)) |
| `DevicesNode` | `devices` | Microphones, speakers, cameras, MIDI inputs and gamepads, and their changes (see [Devices](#devices) and [MIDI](#midi)) |
| `MediaNode` | `mediaCapture`, `mediaRecord`, `mediaStop` | Capturing microphones and cameras, and recording any media (see [Media](#media)) |
| from `@jexs/gl` | `glInit`, `glCamera`, `glTexture`, ... | WebGL rendering |
| from `@jexs/physics` | `entityAdd`, `physicsInit`, `collisionOn`, `jointAdd`, `parseGLB`, ... | Entities, physics and collision |

`ServiceWorkerNode` (`swNotify`, `swOpen`, `swPost`, ...) is not in this set: it runs in the service worker, which has its own resolver (see below).

## Service worker

A service worker is a config: what to precache, how to answer requests, and the steps to resolve when an event fires.

```json
{
  "$listen": 3000,
  "client": true,
  "sw": {
    "precache": ["/"],
    "routes": [
      { "path": "/jexs/chunks/**", "strategy": "cache-first" },
      { "path": ["/", "/**"], "strategy": "network-first", "fallback": "/offline.html" }
    ],
    "skipWaiting": true,
    "claim": true,
    "events": {
      "push": { "$swNotify": { "$var": "push.title" }, "body": { "$var": "push.body" }, "data": { "url": { "$var": "push.data.url" } } },
      "notificationclick": { "$swOpen": { "$var": "notification.data.url" } }
    }
  }
}
```

| Key | Does |
|---|---|
| `precache` | URLs cached on install, for pages to open offline without a route pointing at them. Every route's `fallback` is precached on its own. One failure fails the install, so a new version never activates with a partial cache. |
| `routes` | How GET requests are answered, tried in order, first match wins: `cache-first`, `network-first` or `stale-while-revalidate`, for a `path` in the router's segment syntax (`*` one segment, `**` the rest, so `/**` leaves `/` out; an absolute URL for another origin; or a list), with an optional cached `fallback`. Unmatched and non-GET requests go to the browser untouched; without routes the worker handles no requests at all. When the worker installs, it also fetches and caches the pages that are already open and match a route, since they were loaded before it could cache them. If one of those pages cannot be cached, the error is logged and the installation still continues. Only the page itself is cached, not the styles, scripts and images it uses. |
| `skipWaiting` | Activate a new version at once instead of when every tab of the old one has closed. Those tabs move over mid-session, so they may ask for files the new version no longer has. |
| `claim` | On activate, take control of pages no worker controls yet, so the first visit is served without a reload. |
| `events` | Steps per event: `install`, `activate`, `push`, `notificationclick`, `notificationclose`, `message`, `sync`, ... |

Use `cache-first` only for URLs whose content never changes under the same name, such as the files `jexs bundle` writes under `/jexs/`, each named by a hash of its content; unhashed files belong under `network-first` or `stale-while-revalidate`.

With `@jexs/server`, `sw` on a `client` listener serves `/jexs/sw.js` and the client script registers it at scope `/`. Its settings are expressions like anything else, resolved once when the listener starts (`"precache": { "$var": "offlinePages" }`). A literal `events` map is left for the worker to resolve; `events` can also be a step that produces the map, as long as it hands the map over by reference (`$file` with `data: true`, or `$setVars` with `data: true`), so the server does not run the handlers' steps. The generated script embeds the config and a version hashed from it and the bundle, so changing either installs a new worker into a fresh cache and deletes the old one.

On a static host, write `sw.js` beside the bundle yourself, importing the runtime by the name `dist/browser/manifest.json` gives `sw-runtime`, and bump `version` to ship a change:

```js
import { startServiceWorker } from "./sw-runtime-ABCD1234.js"; // the file manifest.json names "sw-runtime"
startServiceWorker({ /* config */ }, { version: 2 });
```

Register it from the page with `navigator.serviceWorker.register("/jexs/sw.js", { scope: "/", type: "module" })`; serving it with `Service-Worker-Allowed: /` lets it control the whole origin.

**Context per event**

Every handler sees `version`, the worker's version (the hash the server generates, or the one passed to `startServiceWorker`).

| Event | Context |
|---|---|
| `push` | `push`: the payload as JSON, or text, or `null` |
| `notificationclick`, `notificationclose` | `notification`: `{ title, body, tag, icon, badge, image, actions, timestamp, requireInteraction, silent, data }`, and `action` (the button clicked) |
| `message` | `message`: the message a page sent; `source`: that page as `{ id, url, type }`, or `null` |
| `sync` | `tag`, and `lastChance`: true on the browser's final retry |
| `periodicsync` | `tag` |
| `pushsubscriptionchange` | `oldSubscription`, `newSubscription`: each `{ endpoint, keys }` or `null` |

**Expressions**

| Expression | Does |
|---|---|
| `$swNotify` | Show a notification (`body`, `icon`, `badge`, `image`, `tag`, `actions`, `requireInteraction`, `silent`, `data`). |
| `$swOpen` | Focus the window at a URL or open one; `navigate: true` reuses an open app window. |
| `$swPost` | Message pages: the sender, in a `message` handler, otherwise every window. Pages handle it with an `sw-message` event, the message as `value`. |

## Usage from HTML

`jexs bundle` builds the page's bundle, which boots Jexs when it loads. A page Jexs renders gets the script tag on its own, and an element's `events` become handlers the client binds:

```json
{ "$tag": "button", "content": ["Like"], "events": { "click": { "do": [
  { "$fetch": "/api/like", "method": "POST", "$as": "result" },
  { "$toggleClass": [{ "$var": "target" }, "liked"] }
] } } }
```

An element's `params` are variables for its handlers and those of the elements inside it, which is how one row's handlers know which row they are on:

```json
{ "$tag": "li", "params": { "index": { "$var": "index" } }, "content": [
  { "$tag": "button", "content": ["x"], "events": { "click": { "do": [{ "$remove": [{ "$var": "items" }, { "$var": "index" }] }] } } }
] }
```

When the row moves, `{ "$setAttr": [row, "data-jexs-params", { "index": 2 }] }` gives its handlers the new value.

A handler for an event that fires often can run for only some of its events. `throttle: 100` runs the first event at once, then at most once every 100 ms, ending with the last event, so a drag still ends where the pointer let go. `throttle: "frame"` runs once per animation frame. `debounce: 300` runs once, 300 ms after the events stop, as a search box wants:

```json
{ "$tag": "input", "events": { "input": { "debounce": 300, "do": [{ "$fetch": { "$concat": ["/search?q=", { "$var": "value" }] }, "$as": "results" }] } } }
```

A held run happens after the event was dispatched, so `$preventDefault` in its steps is too late. The `preventDefault` and `stopPropagation` options act on every event, held or not.

Booting builds the app's resolver and context, hydrates the page, and registers the service worker the server named. The app is also `window.jexs = { resolver, context, hydrate }`: `context` for inspecting or seeding its state, `hydrate` for binding the handlers in content injected later.

On a page served by a Jexs server with sessions, a POST, PUT, PATCH or DELETE to the page's own origin, by `$fetch` like the one above or by a form, carries the session's CSRF token on its own, read from the `csrf` cookie. Nothing in the template needs to send it.

## Files

A file the user picks or drops is a `File`, read by path from the event: `target.files.0` on an `<input type="file">`, and `event.dataTransfer.files.0` on a `drop`, whose element also needs `preventDefault` on `dragover`. It stays on the user's machine; `$toBytes` reads its bytes, and `$fromBytes` its text.

```json
{ "$tag": "input", "type": "file", "accept": ".json", "events": { "change": { "do": [
  { "$parseJSON": { "$fromBytes": { "$var": "target.files.0" } }, "$as": "project", "$bubble": true }
] } } }
```

A file the page made goes back to the user through a link, with no server. `$setProp` makes a Blob (`$blob` makes one of text or bytes) into a URL naming it, for an `<a download>` to save:

```json
[{ "$tag": "a", "id": "export", "download": "project.json", "content": "Download the project" },
 { "$setProp": ["#export", "href", { "$blob": { "$stringify": { "$var": "project" } }, "type": "application/json" }] }]
```

Setting `href` again after each edit keeps the link current, and lets the old file go. The same goes for `src`, to play a recording in an `<audio controls>` or show a picked image before uploading it.

A link's click saves what its `href` names already, since its handlers run after the browser has acted on it. So a file made at the click is made by a button, which gives a hidden link its `href` and clicks it:

```json
{ "$tag": "button", "content": "Export", "events": { "click": { "do": [
  { "$setProp": ["#export", "href", { "$blob": { "$stringify": { "$var": "project" } }, "type": "application/json" }] },
  { "$click": "#export" }
] } } }
```

A Blob is your page's own, so one opened as a page would run as yours. A link saves an HTML, SVG, XML or untyped Blob rather than open it. An `<iframe>` or `<embed>` shows only a PDF, text, image or media Blob: show HTML through a sandboxed `srcdoc` instead. A `$tag` attribute takes no Blob, since markup has no element yet to hold its URL; set it with `$setProp` once the element is on the page.

## Storage

`$storageSet` keeps data in the browser and `$storageGet` reads it back, as the type it was. They use `localStorage`, or `sessionStorage` with `"session": true`, which hold little and only data. A `store` with a name of your own holds Blobs and files too, as much as the disk allows, and gives promises.

`$storage` works on a selection: all of it, the keys starting with `prefix`, or the values a query in `where` finds.

```json
[
  { "$storageSet": "song-1/kick", "value": { "project": "song-1", "tags": ["drums"], "saved": 1700000000000, "sound": { "$var": "file" } }, "store": "sounds" },
  { "$storage": "entries", "store": "sounds", "where": { "project": "song-1", "saved": { "min": 1690000000000 } }, "reverse": true, "limit": 20, "$as": "latest" },
  { "$storage": "count", "store": "sounds", "where": { "tags": { "has": "drums" } } },
  { "$storage": "delete", "store": "sounds", "prefix": "song-1/" }
]
```

- A query looks up numbers, text and dates in the fields of values that are objects. One without the field, or with `true` or `false` in it, isn't found.
- One field at most may have a range: `min` and `max` include the bound, `above` and `below` don't. What is found comes in the order of that field, then of the keys.
- `has` finds a list that holds an item, and is alone in its query.
- `limit` gives a page of `keys` or `entries`. For the next page of `entries`, give the last one of the page before as `after`.
- In a named store, the first query of a shape reads every value once, and the next are quick. `localStorage` is read whole for each.
- `{ "$storage": "usage" }` tells how much the page keeps, and `{ "$storage": "persist" }` asks the browser not to clear it when space runs low. Chrome and Edge decide by how the site is used (installed, bookmarked, allowed notifications), Firefox asks the user, and Safari keeps an installed app's.

## Audio

Audio is built the way Web Audio is, and written the way the rest of Jexs is: a node is an expression of what feeds it. `$audio` makes one, its `sources` are the nodes, tracks and streams it takes in, and `$audioOutput`, the speakers, takes `sources` the same way and plays them. A node is a value, kept with `$as` and read and set by path, so a mixer, a synth or a channel strip is a handful of steps.

### Clips

A clip is decoded audio. `$audioDecode` turns a file's bytes into one, giving the clip to `$audio` plays it, and the output's `sources` make it heard:

```json
{
  "$tag": "button",
  "content": "Kick",
  "events": {
    "mount": [{ "$audioDecode": { "$fetch": "/sounds/kick.wav" }, "$as": "kick", "$bubble": true }],
    "click": [{ "$audioOutput": true, "sources": [{ "$audio": { "$var": "kick" } }] }]
  }
}
```

- **Decoding needs no gesture,** so it runs on `mount`. `$bubble` keeps the clip where the other handlers read it.
- **Playing does.** A browser starts audio only after a gesture, such as this click.
- **Each step is a new play,** so a sound fired twice overlaps. `sources` on `$audioOutput` add to what it plays, as the speakers are shared. A clip is released when it ends, and leaves the `sources` it is in.

A clip node also takes `loop` (with `loopStart` and `loopEnd` to loop a section, settable while it plays), `at` (seconds from now) or `time` (a moment on the graph's clock, as the output's `time` reads it), `offset`, `duration`, `playbackRate` and `detune`. Keep the handle to stop it; `music.playing` reads `undefined` before the first play:

```json
{
  "$if": { "$var": "music.playing" },
  "then": { "$mediaStop": { "$var": "music" } },
  "else": [
    { "$audio": { "$var": "song" }, "loop": true, "volume": 0.6, "$as": "music", "$bubble": true },
    { "$audioOutput": true, "sources": [{ "$var": "music" }] }
  ]
}
```

Stop a looping clip before replacing its handle, or the old one keeps playing with nothing left to stop it. A stopped handle doesn't play again: playing again is a new `$audio` step from the same clip, which plays any number of times.

`playbackRate` and `detune` (in cents, 100 to a semitone) move the speed and the pitch together, as a tape does. With `"preservesPitch": true`, as on an `<audio>` element, they move apart: `playbackRate` changes only how fast it plays and `detune` only its pitch, so a loop recorded at 120 BPM fits a song at 100 and a phrase moves to another key at its own speed:

```json
{ "$audio": { "$var": "loop" }, "preservesPitch": true, "playbackRate": { "$divide": [100, 120] }, "detune": -200, "loop": true }
```

It is read in overlapping grains of about 43 ms on Jexs's audio worklet, each fitted to the one before so they join without a beat (WSOLA). At its own speed and pitch it plays the clip unchanged; the further from them, the more a held note blurs and a sharp attack softens, as with any time-stretch. Both settings take points and modulation as a clip's do, and it starts, loops and stops on the graph's clock the same, so a timeline hands one over without a gap. It costs a few percent of a core while it plays, more than a plain clip, so keep it to the clips that need it. `preservesPitch` is fixed when the node is made; the clip's samples go to the audio thread with its first such node in a graph and stay there for the rest.

A clip is held whole, as float32 samples: a 4-minute stereo song is about 90 MB decoded. Clips suit effects, loops and takes. A long track plays through an `<audio>` element, which streams, in a `sources`: `{ "$audioOutput": true, "sources": [{ "$querySelector": "#music" }] }`. The browser routes an element into a graph once and for good, so from then on it is heard only through the graph. To pause and resume it, pause and play the element itself, which keeps it connected.

Every browser decodes WAV, MP3, AAC (M4A) and FLAC. Opus and Vorbis decode in Chrome and Firefox, and in Safari only in recent versions: MP3 or AAC plays everywhere, Opus gives the best quality per byte.

`$audioEncode` writes a clip as a file, which a `$fetch` body uploads with its type or a link saves:

| `format` | File | Settings | A stereo minute |
|---|---|---|---|
| `"wav"` (default) | WAV, `audio/wav` | `bits`: 16 (default), 24, or 32 for floats, the clip exactly | 10 MB at 16 bits |
| `"opus"` | Ogg Opus, `audio/ogg; codecs=opus` | `bitrate` (default 128000 in stereo) | about 1 MB |
| `"aac"` | M4A, `audio/mp4` | `bitrate` (default 192000 in stereo) | about 1.4 MB |

Opus and AAC are encoded by the browser, faster than realtime, and give a promise of the file. Opus sounds best for its size and plays in current browsers; AAC plays on every player and phone. Each file is cut to the clip's length. Opus is made at 48 kHz, so a clip at another rate starts under a millisecond late in Chrome. Which of them a browser encodes is up to it, and AAC also depends on the system (Chrome on Linux has none), so `{ "$audioFormats": true }` lists those it can, for an export dialog to offer, and one it can't throws, naming those it can. Opus takes any `bitrate` from 6000 to 510000; an AAC encoder often takes only a few, such as Chrome's on Windows 96000, 128000, 160000 or 192000 in stereo. They take mono or stereo clips; MP3 isn't one, as browsers have no MP3 encoder.

A clip's `channels` are its samples, from -1 to 1, a list per channel, so a clip is analysed a block at a time: `$slice` takes a block, `$min` and `$max` its peaks, and `$vectorDot` of a block with itself, over its length, its mean square, whose `$sqrt` is its loudness (RMS). A waveform, a pair of peaks per block of `size` samples:

```json
{
  "$map": { "$range": [0, { "$subtract": [{ "$divide": [{ "$var": "clip.length" }, { "$var": "size" }] }, 1] }] },
  "item": "b",
  "do": [
    { "$slice": [{ "$var": "clip.channels.0" }, { "$multiply": [{ "$var": "b" }, { "$var": "size" }] }, { "$multiply": [{ "$add": [{ "$var": "b" }, 1] }, { "$var": "size" }] }], "$as": "block" },
    { "$merge": [{ "lo": { "$min": { "$var": "block" } }, "hi": { "$max": { "$var": "block" } } }] }
  ]
}
```

Each step passes over its block once, so the cost is per block more than per sample: a 4-minute stereo song takes about a quarter of a second at 50 blocks a second, so compute a clip's peaks once and keep them.

A clip's `loudness` is how loud it is as streaming services and broadcasters measure it (ITU-R BS.1770-4 and EBU R128), the figures every loudness meter shows: `integrated`, the whole clip in LUFS, gated so silence and quiet passages don't pull it down; `momentaryMax` and `shortTermMax`, its loudest 400 ms and 3 s; `range`, how much it varies, in LU; and `truePeak`, the highest it reaches between samples as well as on them, in dBTP. An export shows `{ "$var": "mix.loudness.integrated" }` against a target (streaming services play songs at about -14 LUFS, broadcast at -23) and warns of a true peak above about -1 dBTP, which a lossy encoding may clip. It is measured on the first read, about half a second for a 3-minute stereo song, and kept, so samples written into the clip afterwards leave it as it was. A clip with nothing loud enough to count, silence or one under 400 ms, reads `-Infinity`.

### Nodes

`$audio` makes a node: a kind as its value, with the kind's settings as siblings, or a clip given as the value itself.

| Kind | Settings (AudioParams in italics) |
|---|---|
| `gain` | *`gain`* |
| `oscillator` | `type` (`sine`, `square`, `sawtooth`, `triangle`, `custom` with `real` and `imag`), *`frequency`*, *`detune`*, `at`, `duration` |
| `noise` | `at`, `duration`: white noise, for a snare's or hat's hiss through a filter and an envelope |
| `constant` | *`offset`*, `at`, `duration`: a steady value driving params |
| `filter` | `type` (`lowpass`, `highpass`, `bandpass`, `lowshelf`, `highshelf`, `peaking`, `notch`, `allpass`), *`frequency`*, *`Q`*, *`gain`*, *`detune`* |
| `iir` | `feedforward`, `feedback` |
| `compressor` | *`threshold`*, *`knee`*, *`ratio`*, *`attack`*, *`release`*; the handle reads `reduction`, and `latency`, its 6 ms look-ahead |
| `delay` | *`delayTime`*, `maxDelay` |
| `pitchShift` | *`detune`* (cents, from -2400 to 1200); the handle reads `latency` |
| `convolver` | `clip` (the impulse response, resampled to the graph's rate when it has another), `normalize` |
| `shaper` | `curve`, `oversample` |
| `pan` | *`pan`* |
| `panner` | *`positionX/Y/Z`*, *`orientationX/Y/Z`*, `panningModel`, `distanceModel`, and the distance and cone settings |
| `split` | `channels`; `split.outputs.N` is channel N, a source for another node |
| `merge` | `channels`; entry N of its `sources` feeds channel N |

Every node also takes `volume` (its output level), `muted`, and `bins` (how many `bands` it reads). `gain` is always a kind's own param, never the output level.

`pitchShift` moves what it is fed up or down in pitch as it plays, at its own speed, as `preservesPitch` moves a clip: a harmony a fifth above a voice is `"detune": 700`, a bass an octave down `-1200`, and an LFO in its `params.detune` wobbles it. Live input can't be heard ahead of itself, so it plays what it is fed `latency` seconds late (about 37 ms, whatever `detune` is) and goes up an octave at most. Mixed with the dry sound, delay that by as much, so the two line up:

```json
[
  { "$audio": "pitchShift", "detune": 700, "sources": [{ "$var": "voice" }], "$as": "fifth" },
  { "$audio": "delay", "delayTime": { "$var": "fifth.latency" }, "sources": [{ "$var": "voice" }], "$as": "dry" },
  { "$audio": "gain", "gain": 0.5, "sources": [{ "$var": "fifth" }, { "$var": "dry" }] }
]
```

**`sources`** is what feeds a node:
- other nodes, a split's channel, an output (its whole mix), a mic or camera track, a stream, an `<audio>`/`<video>` element, or a node of another graph, one or a list, which mix;
- **`params`** feeds a param the same way: `"params": { "gain": [{ "$var": "lfo" }] }` adds the LFO's signal to `gain`'s value;
- nothing is heard unless it reaches an output's `sources`, so a mic only metered, recorded or sent is simply left out of them.

A nested `$audio` in `sources` is made first, and its `$as` names it beside the outer step, so a chain reads from the output in, as any Jexs expression does. A node feeding two others is a step of its own, given to each by `$var`:

```json
[
  {
    "$audio": "compressor", "$as": "comp", "threshold": -18, "ratio": 4,
    "sources": [{ "$audio": "filter", "$as": "hp", "type": "highpass", "frequency": 90, "sources": [{ "$var": "mic" }] }]
  },
  {
    "$audioOutput": true,
    "sources": [{
      "$audio": "gain", "$as": "master", "gain": 0.5,
      "params": { "gain": [{ "$audio": "gain", "gain": 0.5, "sources": [{ "$audio": "oscillator", "$as": "lfo", "frequency": 5 }] }] },
      "sources": [
        { "$var": "comp" },
        { "$audio": "convolver", "clip": { "$var": "hall" }, "sources": [{ "$audio": "gain", "$as": "send", "gain": 0.3, "sources": [{ "$var": "comp" }] }] }
      ]
    }]
  }
]
```

That is a channel strip: the mic through a highpass and a compressor, dry into the master and 30% through a reverb, with an LFO swinging the master's gain between 0 and 1 five times a second. It plays the mic back live, so use headphones.

### Handles

A node's settings are fields of its handle:
- **Reading and writing:** `{ "$var": "hp.frequency" }` reads one, and `{ "$setVars": { "hp.frequency": 120 } }` sets it.
- **Gliding:** a param set live glides there over about 5 ms, so a dragged slider doesn't crackle. A slider's text value is taken as the number it spells.
- **Sliders:** no node is visual, so a control is an HTML input:

  ```json
  { "$tag": "input", "type": "range", "min": 20, "max": 20000,
    "events": { "input": [{ "$setVars": { "hp.frequency": { "$var": "value" } } }] } }
  ```
- **Automation:** a param, or `volume`, also takes a list of points to reach on the graph's clock, as a sibling or by `$setVars`. It jumps to the first point and goes from each to the next, along a straight line (`"curve": "linear"`, the default), an even-sounding curve for volume and frequency (`"exponential"`, between values of one sign, neither 0), or at once (`"step"`). Times are the graph's, as a clip's `time` is, so a fade lines up with its clip to the sample; in `$audioRender` they count from its start. A fade on a clip:

  ```json
  { "$audio": { "$var": "pad" }, "time": 10, "duration": 4,
    "volume": [{ "time": 10, "value": 0 }, { "time": 10.5, "value": 1 }, { "time": 13.5, "value": 1 }, { "time": 14, "value": 0 }] }
  ```

  Setting points again drops what was scheduled from their first point's time on, holding the value reached there, so a timeline sets a strip's automation again from a moment just ahead when it seeks. The first point may leave out its `value`, to start from where the param is at its time, by what was scheduled for then, so a note's release fades from wherever its envelope got to: `{ "$setVars": { "note.volume": [{ "time": { "$var": "at" } }, { "time": { "$add": [{ "$var": "at" }, 0.3] }, "value": 0.0001, "curve": "exponential" }] } }`. Setting a number drops the points from now on and glides there, so a control moved live overrides them. Read, a param gives the value last set, or while points drive it, its value as it plays. Muting leaves `volume`'s points be.
- **Rewiring:** `sources` and `params.<name>` are live lists. `$push` adds a source, `$remove` takes one out, and `$setVars` replaces them, each connecting and disconnecting to match, and a source that ends leaves the list by itself. Switching microphones is `{ "$setVars": { "hp.sources": [{ "$var": "newMic" }] } }`, and a feedback loop is a later node pushed onto an earlier one's: `{ "$push": [{ "$var": "echo.sources" }, { "$var": "feedback" }] }`.

Every handle also reads, without making anything until first read:
- **`level`:** its output now, the RMS of the latest frame (about 43 ms), 0 to 1, linear in dB, with -60 dBFS reading 0. For a meter in `glInit`'s `onFrame`.
- **`peak`:** the sample peak of the same frame, on the same scale, so 1 is full scale or clipping. A meter shows `level` as its bar and holds `peak`. Reads in one tick of the clock share one frame, so reading both costs one.
- **`levels` and `peaks`:** `level` and `peak` of each side, left then right, for a stereo meter: `{ "$var": "strip.levels.0" }` is the left. A mono node reads the same on both.
- **`bands`:** `bins` log-spaced bands, low to high.
- **`waveform`:** the latest frame's samples, -1 to 1, for drawing an oscilloscope. The same array refilled as the clock moves, so read it each frame.
- **`pitch`:** the note it plays, for a tuner: `{ frequency, note, name, cents, clarity }`, from its latest 4096 samples, down to a bass's low E. `{ "$var": "mic.pitch.name" }` reads `"E2"` and `pitch.cents` how far off it is; `note` is its number (40), as a MIDI event's `note` is; show a reading whose `clarity` is above about 0.8, as noise lowers it. One note at a time: a chord reads the period its notes share, a note below them. `undefined` for silence.
- **`loudness`:** how loud it is as broadcast and streaming measure it (EBU R128), as it plays: `momentary` and `shortTerm`, the last 400 ms and 3 s in LUFS, and a clip's `loudness` figures (`integrated`, `momentaryMax`, `shortTermMax`, `range`, `truePeak`) of all it has played since. They are worked out as a clip's are, so a master's `{ "$var": "out.loudness.integrated" }` after a song plays reads what its export's `loudness.integrated` does. Every sample counts, so it runs on Jexs's audio worklet: the first read loads it and starts measuring, and reads silence until then. `{ "$setVars": { "out.loudness": null } }` measures afresh from now, as a song starts. Not in a render, whose clip has its own `loudness`.
- **`stream`:** a `MediaStream` of its output, the same one each read, for what outside Jexs takes a stream. Jexs's own take the node itself: `$mediaRecord`, an element's `srcObject`, and `sources` in another graph.

A clip ends at its end, and an oscillator, a noise or a constant at its `duration`, and each leaves the `sources` it is in. Other nodes never end by themselves: a track that ends (stopped, unplugged, or a peer gone) leaves the `sources` it is in, and the node goes on, for the next one. One made with `"once": true` is for one use: it goes once the sources it was fed have all ended, so a note's own filter ends with its oscillators: `{ "$audio": "filter", "once": true, "frequency": [...], "sources": [{ "$audio": "oscillator", ... }] }`. A stopped node reads `ended`, as a stopped recording does, and its taps read `undefined`. `{ "$mediaStop": { "$var": "comp" }, "recursive": true }` also stops what the step nested in its `sources` and `params`, leaving the nodes it reached through `$var`. `$mediaStop` also takes a list, skipping what is missing in it, such as a node's own `sources`: `{ "$mediaStop": { "$var": "drums.sources" } }` stops every clip playing into the drums.

### Timelines

A timeline keeps two layers apart, as every Web Audio DAW does. Each track's strip (its gain, filters and sends) is made once and stays. Its clips are made each time play starts, since a clip plays once, and pushed onto the strip's `sources`: from position `pos`, every region still ahead starts at its place, the one under the playhead partway in. The clock is read once, as `t0`, and every clip starts by `time` from it, so they stay together to the sample however long the steps making them take; the tenth of a second ahead is time to make them all. With each region `{ clip, start, length, track }`, `track` being the first node of its strip, fed only clips:

```json
[
  { "$add": [{ "$var": "out.time" }, 0.1], "$as": "t0" },
  {
    "$foreach": { "$var": "song.regions" },
    "item": "r",
    "do": {
      "$if": { "$gt": [{ "$add": [{ "$var": "r.start" }, { "$var": "r.length" }] }, { "$var": "pos" }] },
      "then": {
        "$push": [{ "$var": "r.track.sources" }, {
          "$audio": { "$var": "r.clip" },
          "time": { "$add": [{ "$var": "t0" }, { "$max": [0, { "$subtract": [{ "$var": "r.start" }, { "$var": "pos" }] }] }] },
          "offset": { "$max": [0, { "$subtract": [{ "$var": "pos" }, { "$var": "r.start" }] }] },
          "duration": { "$min": [{ "$var": "r.length" }, { "$subtract": [{ "$add": [{ "$var": "r.start" }, { "$var": "r.length" }] }, { "$var": "pos" }] }] }
        }]
      }
    }
  }
]
```

To seek, stop what plays into each strip and play again from the new position: `{ "$foreach": { "$var": "song.tracks" }, "item": "t", "do": { "$mediaStop": { "$var": "t.sources" } } }`. A clip that played out has left its strip's `sources` already. The playhead is `pos` plus the graph's `time` since `t0`, read in `onFrame` to draw it.

An edit while it plays needn't stop the song. Pick a moment just ahead, `t1`, where the playhead will be at `p1`; stop what plays at that moment, and start the regions again from `p1` at `t1`, as above with `t1` for `t0`. Each clip hands over to its replacement at the same sample, so an unchanged one plays on without a seam: `{ "$mediaStop": { "$var": "t.sources" }, "time": { "$var": "t1" } }`. The same steps inside `$audioRender` export the song.

### Outputs

An output is the speakers of one Web Audio graph. `{ "$audioOutput": true }` is the default output, whose graph every node goes into unless told otherwise. Its `sources` is a live list as a node's is, so with the output kept by `{ "$audioOutput": true, "$as": "out" }`, `{ "$setVars": { "out.sources": [] } }` silences everything, and its `volume`, `muted`, `level`, `peak`, `bands` and `stream` are the whole mix's. It also reads `time`, `sampleRate`, `latency` (seconds from a sample's `time` to its being heard: the browser's processing and the device's output, 0 in a render), and `listener` for `panner` nodes.

With options it makes another output, a graph of its own with its own `sampleRate`, `latencyHint` or `sink` (an output device, in Chromium). Graphs are islands, each with its own clock: a node of another graph in `sources` crosses in as what it outputs, so a cue mix goes to headphones as it is:

```json
{ "$audioOutput": true, "sink": { "$var": "headphones.deviceId" }, "sources": [{ "$var": "cue" }], "$as": "monitor" }
```

`graph` on the outermost `$audio` takes an output and puts the node, and everything nested in it, in its graph: `{ "$audio": "gain", "graph": { "$var": "monitor" }, "sources": [{ "$var": "mix" }] }`. Without one, a node joins the graph of the nodes it is fed from.

### Rendering

`$audioRender` renders steps into a clip, faster than realtime. Its value is the length in seconds, and `do` holds the steps. Their `$audio` steps go into the render's own graph, and `{ "$audioOutput": true }` there is the render's output, whose `sources` are what the clip holds, so the same stored steps that play live also export:

```json
{ "$audioEncode": { "$audioRender": 30, "do": { "$runVar": "song" } } }
```

That gives a WAV Blob, or with `"format": "opus"` a much smaller file, which a link saves (see [Files](#files)): a button renders and encodes, gives the link the file, and clicks it:

```json
{ "$tag": "button", "content": "Export", "events": { "click": { "do": [
  { "$setProp": ["#export", "href", { "$audioEncode": { "$audioRender": 30, "do": { "$runVar": "song" } } }] },
  { "$click": "#export" }
] } } }
```

Inside a render, `at` counts from its start and params are set exactly. It has no live input, so a track, stream or element in `sources` throws there. A render's graph is done once it renders, so to export again after an edit, render again.

Every node is processed from the moment it is made, sounding or not, so a song of hundreds of notes all made in `do`, before the render starts, renders slowly. Make them as it goes instead, the way live playback makes notes a little ahead: `onTick` runs once after `do` and then every `every` seconds of the render (default 1), the render waiting for it, with `time` the render's clock. Each run makes what plays over the next stretch, from a little after `time`:

```json
{
  "$audioRender": 180,
  "do": [{ "$runVar": "buildMix" }, { "$setVars": { "madeUpTo": 0 } }],
  "every": 1,
  "onTick": [
    { "$runVar": "scheduleNotes", "params": { "from": { "$var": "madeUpTo" }, "to": { "$add": [{ "$var": "time" }, 2] } } },
    { "$setVars": { "madeUpTo": { "$add": [{ "$var": "time" }, 2] } } }
  ]
}
```

A song of a few hundred notes renders several times faster this way. A run that throws doesn't stop the render, which can't be stopped once going; the render throws that error when it is done.

## Connection

When the browser loses its network connection or gets it back, the elements handling `connectionchange` hear of it:

| Event | `value` |
|---|---|
| `connectionchange` | `true` when the browser is online again, `false` when it went offline |

```json
{ "$tag": "body", "events": { "connectionchange": { "do": [
  { "$setProp": ["#offline-notice", "hidden", { "$var": "value" }] }
] } } }
```

A page already offline when it loads, such as one a service worker serves from its cache, gets `false` at once, so the notice shows there too. Handle it on an element there from the start, such as the body: one added later, while another handles it, waits for the next change.

`false` is certain, but `true` says only that there is a network, not that your server can be reached over it: a router without internet still counts. To know that, make a request.

## Controllers

A controller works like the keyboard. A press is an event on an element, as `keydown` is, and its `value` says which pad and which button:

| Event | `value` |
|---|---|
| `gamepadbuttondown`, `gamepadbuttonup` | `{ gamepad, button, value }`: the pad's index, the button's index, and how far it is pressed (0 to 1, for the triggers) |
| `gamepadconnected`, `gamepaddisconnected` | `{ gamepad, id, mapping }` |

```json
{ "$tag": "body", "events": { "gamepadbuttondown": { "do": [
  { "$if": { "$eq": [{ "$var": "value.button" }, 0] }, "then": { "$physicsApply": "player", "impulse": [0, -450] } }
] } } }
```

For movement and held buttons, read the pad every frame with `$gamepad`. It is the browser's own `Gamepad`: `buttons` by index, each `{ pressed, touched, value }`, and `axes` by index, each from -1 to 1 with down and right positive. A pad that isn't connected reads `undefined`.

```json
{ "$glInit": "#game", "onFrame": [
  { "$gamepad": 0, "$as": "pad" },
  { "$entityUpdate": "player", "moveX": { "$multiply": [{ "$coalesce": [{ "$var": "pad.axes.0" }, 0] }, 250] } }
] }
```

On a pad with the standard layout (`mapping` is `"standard"`), the indices are:

| Buttons | | Axes | |
|---|---|---|---|
| 0, 1, 2, 3 | Bottom, right, left, top face buttons | 0, 1 | Left stick X, Y |
| 4, 5 | Left, right bumper | 2, 3 | Right stick X, Y |
| 6, 7 | Left, right trigger (analog `value`) | | |
| 8, 9 | Select, start | | |
| 10, 11 | Left, right stick press | | |
| 12, 13, 14, 15 | D-pad up, down, left, right | | |
| 16 | Home | | |

The pad is read by path (`pad.buttons.0.pressed`). `$keys`, `$entries`, `$merge` and `$stringify` see none of its fields, since a browser keeps them on the object's prototype. To send input to a server, ask for `changes: true`: the buttons and axes that changed since that pad's last such read, as plain data, and `{}` (false to `$if`) when nothing did.

```json
[{ "$gamepad": 0, "changes": true, "throttle": 33, "$as": "changed" },
 { "$if": { "$var": "changed" }, "then": { "$wsSend": { "seq": { "$var": "seq" }, "input": { "$var": "changed" } } } }]
```

`throttle` reports at most once every that many milliseconds, whatever the frame rate, with everything that changed since the last report merged. A button pressed and released between two reports has not changed, so send presses that must arrive from `gamepadbuttondown`. Each pad's last report is kept in one place, so read a pad's changes from one step: two would each see part of them.

`{ "$gamepadRumble": 0, "duration": 300, "strong": 1, "weak": 0.5 }` vibrates a pad that can. Browsers show a page no controller until a button is pressed on it while the page is open. `$devices` with `"gamepad"` lists the pads shown so far, for a picker (see [Devices](#devices)).

## Permissions

What needs a permission asks for it the first time it runs, as `$pushSubscribe` does. `$permission` never asks: it reads where a permission stands, for a notice when it is blocked or a page that reacts when it is revoked.

```json
[{ "$permission": "microphone", "$as": "mic", "$bubble": true },
 { "$if": { "$eq": [{ "$var": "mic.state" }, "denied"] }, "then": { "$setProp": ["#mic-blocked", "hidden", false] } }]
```

Its value is a name from the browser's Permissions API: `"microphone"`, `"camera"`, `"notifications"`, `"push"`, `"midi"`, `"geolocation"`, `"persistent-storage"`, or another the browser knows. A name it doesn't know throws. The result is the browser's `PermissionStatus`, the same one for a name every time, and its `state` (`"granted"`, `"denied"` or `"prompt"`) is live by path, so a stored status always reads the state as it is now.

In Electron a page gets only the permissions the app declares in its `package.json` (`"jexs": { "permissions": ["microphone"] }`; see @jexs/electron's README), and there is no `"prompt"`: a declared one reads `"granted"` until the OS refuses it, and an undeclared one `"denied"`.

Every name a step has read is reported when it changes, as a `permissionchange` event on the elements handling it:

| Event | `value` |
|---|---|
| `permissionchange` | `{ name, state }` |

```json
{ "$tag": "body", "events": { "permissionchange": { "do": [
  { "$if": { "$eq": [{ "$var": "value.state" }, "denied"] }, "then": { "$setProp": ["#mic-blocked", "hidden", false] } }
] } } }
```

Firefox and Safari may read `"prompt"` for a grant that lasts only the session, so `"denied"` is the one sure answer: to know whether something is allowed, use it.

## Devices

`$devices` lists the microphones (`"audioinput"`), speakers (`"audiooutput"`), cameras (`"videoinput"`), MIDI inputs (`"midiinput"`, see [MIDI](#midi)) or gamepads (`"gamepad"`), or the kinds in a list, each device as `{ kind, deviceId, groupId, label }`, to build a device picker. `deviceId` stays the same for the site across visits, so a choice can be stored. A gamepad's is its index instead, the number `$gamepad` takes, held only while it stays connected.

```json
{ "$tag": "button", "content": "Choose a microphone", "events": { "click": { "do": [
  { "$devices": "audioinput", "$as": "mics", "$bubble": true }
] } } }
```

Each kind asks only for what it needs, so list just the kinds the picker shows. Browsers name no media device to a page that may not use one yet: they list a placeholder per kind instead, with an empty `deviceId` and `label`. So when the devices asked for are hidden, `$devices` asks for the microphone or the camera first, closes it at once, and lists them named. Once allowed, it lists without asking. Run it from a click, since it may prompt. A refusal throws, saying where to allow it.

Speakers are listed once the microphone is allowed, in Chromium. Firefox lists only the speakers the user has picked, and Safari lists none. Gamepads ask for nothing, but a pad is listed only once a button has been pressed on it while the page is open.

When a device is plugged in or out, the elements handling `devicechange` hear of it, read without asking:

| Event | `value` |
|---|---|
| `devicechange` | `{ kind, deviceId, groupId, label, connected }`: the device, as `$devices` gives it, and whether it came or went. A headset sends two, its microphone and its earphones, with the same `groupId` |

To keep a picker current, list the device's kind again. That never asks: the event comes only for kinds the page already sees. Listing another kind could ask, without a click, if the browser still hides it.

```json
{ "$tag": "body", "events": { "devicechange": { "do": [
  { "$if": { "$eq": [{ "$var": "value.kind" }, "audioinput"] }, "then": { "$devices": "audioinput", "$as": "mics", "$bubble": true } },
  { "$setProp": ["#status", "textContent", { "$concat": [{ "$var": "value.label" }, { "$if": { "$var": "value.connected" }, "then": " connected", "else": " disconnected" }] }] }
] } } }
```

It comes rarely before a device is allowed, and for a media device plugged in while the page is hidden, only once it shows again. A device the page only starts seeing isn't sent: the microphones named once the microphone is allowed, or the MIDI inputs listed once MIDI access opens, were there all along.

## MIDI

`$devices` with `"midiinput"` lists the MIDI keyboards and controllers plugged in, asking for MIDI access the first time (so run it from a click). Once the page has access, what they play reaches the elements handling these events, from every input:

| Event | `value` |
|---|---|
| `midinoteon` | `{ note, velocity, channel, device, time }`: the key (0 to 127, 60 being middle C), how hard it was struck (0 to 1), the channel (1 to 16), the input's `deviceId`, and when it arrived, in Unix milliseconds (as `$dateNow: "ms"`) |
| `midinoteoff` | The same, `velocity` being how fast it was let go. A note-on at velocity 0, which many keyboards send for a release, arrives as this |
| `midicontrol` | `{ controller, value, channel, device, time }`: a knob, fader, wheel or pedal (a control change), its number (0 to 127) and its position (0 to 1). Some numbers are agreed: 1 the mod wheel, 7 volume, 64 the sustain pedal (down from 0.5) |
| `midipitchbend` | `{ value, channel, device, time }`: the pitch wheel, -1 to 1, 0 at rest |

```json
{ "$tag": "body", "events": {
  "midinoteon": { "do": [{ "$setVars": { "lastNote": { "$var": "value.note" } }, "$bubble": true }] },
  "midicontrol": { "do": [
    { "$if": { "$eq": [{ "$var": "value.controller" }, 64] }, "then": { "$setVars": { "sustain": { "$gte": [{ "$var": "value.value" }, 0.5] } }, "$bubble": true } }
  ] }
} }
```

The events never ask: they start once the page has access, from `$devices` or from a grant on an earlier visit, which opens without a prompt. Aftertouch, program changes and system messages aren't sent. An input plugged in or out is sent with `devicechange`. Chrome, Edge and Firefox have Web MIDI; Safari has none, so a listing with `"midiinput"` throws there.

## Media

`$mediaCapture` opens a microphone (`"audio"`) or a camera (`"video"`) and gives its track. The first capture asks the user, so run it from a click; `device` picks one from `$devices`. The track goes where media goes: into a node's `sources` to hear, meter or process it, into `$mediaRecord`, into rtc, or into an element's `srcObject` to show a camera.

```json
{ "$tag": "button", "content": "Start the camera", "events": { "click": { "do": [
  { "$mediaCapture": "video", "width": 1280, "height": 720, "$as": "cam", "$bubble": true },
  { "$setProp": ["#preview", "srcObject", { "$var": "cam" }] }
] } } }
```

A microphone's voice processing (`echoCancellation`, `noiseSuppression`, `autoGainControl`) is on by default, and generally gives mono; turn it off for music or several channels with `channelCount`. A track's `enabled` set to false mutes it, and its `settings` are what the device is set to now, read fresh each time: `{ "$var": "mic.settings.latency" }` is how late its sound arrives, where the browser tells it. `$mediaStop` ends it, turning the device's light off and taking it out of every node's `sources`, so stopping the track is all it takes. Stopping a node it feeds leaves the track running, as rtc or a recording may still use it. `onEnd` runs when it ends by itself: unplugged, or its permission revoked.

`$mediaRecord` records a track, a stream, an audio node, or a list of them together, and `$mediaStop` ends the recording and gives what it recorded. By default that is an encoded file, in the browser's own format: WebM with Opus (and VP8 or VP9 for video) in Chrome and Firefox, MP4 with AAC (and H.264) in Safari. `mimeType` asks for another, and one the browser can't record throws, listing those it can.

```json
[{ "$mediaRecord": [{ "$var": "cam" }, { "$var": "mic" }], "$as": "rec", "$bubble": true }]
```

```json
[{ "$mediaStop": { "$var": "rec" }, "$as": "file" },
 { "$mediaStop": [{ "$var": "cam" }, { "$var": "mic" }] },
 { "$setProp": ["#review", "src", { "$var": "file" }] }]
```

With `raw: true` it records the samples themselves rather than a file: a lossless take, which `$mediaStop` gives as a clip, at `sampleRate` with `channels` (1 by default, mixed down). A raw recording takes one audio source, so record a mix through the node that mixes it:

```json
{ "$mediaRecord": { "$var": "vocal" }, "raw": true, "$as": "take", "$bubble": true }
```

With `onChunk`, what it records goes to those steps as it comes, `chunk` holding it, every `interval` ms (250 by default), and nothing is kept, so `$mediaStop` gives `null`. An encoded chunk is a Blob, and only the first carries the file's header, so a server joins them in order. A raw chunk is 16-bit PCM, an `Int16Array`, which is what a speech-to-text service takes:

```json
{ "$mediaRecord": { "$var": "mic" }, "raw": true, "sampleRate": 16000, "onChunk": { "$wsSend": { "$var": "chunk" } } }
```

`$audioRender` makes a clip of steps; `$mediaRecord` records what is happening. A raw recording runs on Jexs's own audio worklet (as do a clip played with `preservesPitch`, a `pitchShift` node and a node's `loudness`), a module of the bundle that the page finds by importing it, as a bundler names it, and loads into the audio thread once a graph.

## Calls

An rtc mesh carries media beside its data when its `listen` gives `media`: the slots every connection has, each named and `"audio"` or `"video"`. `send` says what each slot sends: a mic or camera track, an audio node (what it outputs), an output (its whole mix), or a stream with one track of the slot's kind. A slot is there from the start whether or not it sends anything, so what it sends changes at any time with no renegotiation: `listen` gives the slots, kept with `$as`, each set by path. A call, each peer heard through a node of its own and seen in a `<video>`:

```json
[
  { "$mediaCapture": "audio", "$as": "mic", "$bubble": true },
  {
    "$rtc": "listen", "mesh": "call", "$as": "call", "$bubble": true,
    "media": { "voice": "audio", "camera": "video" },
    "send": { "voice": { "$var": "mic" } },
    "onSignal": { "$wsSend": { "to": { "$var": "peer" }, "sig": { "$var": "signal" } } },
    "onOpen": [
      { "$audio": "gain", "sources": [{ "$var": "tracks.voice" }], "$as": { "$concat": ["peers.", { "$var": "peer" }] }, "$bubble": true },
      { "$audioOutput": true, "sources": [{ "$var": { "$concat": ["peers.", { "$var": "peer" }] } }] },
      { "$setProp": [{ "$concat": ["#video-", { "$var": "peer" }] }, "srcObject", { "$var": "tracks.camera" }] }
    ],
    "onClose": { "$mediaStop": { "$var": { "$concat": ["peers.", { "$var": "peer" }] } } }
  }
]
```

The camera, turned on mid-call and off again:

```json
[{ "$mediaCapture": "video", "$as": "cam", "$bubble": true },
 { "$setVars": { "call.camera": { "$var": "cam" } } }]
```

```json
[{ "$setVars": { "call.camera": null } },
 { "$mediaStop": { "$var": "cam" } }]
```

- **Both sides give the same `media`,** in the same order, which they do when they run the same app: slots are paired by position, since names don't travel. A slot the other side's `media` doesn't pair carries nothing, with a warning. A mesh without `media` carries data only and refuses what it is offered.
- **`onOpen` has what the peer sends,** beside `peer`: `tracks`, a track per slot by name, and `stream`, all of them in one. A slot's track is there while the peer sends nothing in it, silent or black, and carries what they send once they do, so a camera turned on later appears in the same `<video>`. Keep either with `$as` and `$bubble` for later.
- **A slot set by path** (`call.camera`) changes for every peer at once, and a peer joining later gets what is sent now. A slot `media` doesn't declare can't be set. An empty slot sends no packets, so a declared camera nobody turns on costs nothing.
- **Fixed per connection:** the slots are what `media` was when the peer connected. Declare every slot the app may use, such as `"screen": "video"`: one can't be added mid-call.
- **When a peer goes,** its tracks end and leave every `sources` they are in; `onClose` stops the node made for them.
- **Muting:** one peer, for you alone, is its node's `muted` (`{ "$setVars": { "peers.alice.muted": true } }`). Yourself is `{ "$setVars": { "call.voice": null } }`, which sends nothing at all, or the mic's `enabled` set to false, which sends silence and keeps the mic open, for a "you're muted" hint while you talk. The others can't tell either from the track, so say so over the data channel (`$rtcBroadcast`) for their UI. Muting someone else for everyone is asking them to.
- **Echo:** a voice call played through speakers needs the mic's `echoCancellation`, which is on by default. If a peer heard through Web Audio still echoes in Chrome, play it through an `<audio>` element's `srcObject` instead, and give the stream to nodes only to meter or record it.
- **Scale:** in a mesh every peer sends to every other, so past about four to six people a call needs a media server.
- **Latency:** a peer is heard 50 to 150 ms late over the internet, which suits talking and loose playing, not tight timing.

## Usage from JS

Importing `@jexs/client` starts nothing on its own. Boot the app with any nodes of your own; they are registered before the page hydrates, so a `mount` handler can use them:

```ts
import { boot } from "@jexs/client";

const app = boot({ nodes: [new MyNode()] });  // { resolver, context, hydrate }

app.hydrate(myElement);  // bind the handlers in content you inject later
```

`jexs bundle` writes this entry for you, with the nodes of every browser node package the project has installed.

A page can hold two apps, each with its own resolver and state. The page's app is `window.jexs` and takes a native host bridge if there is one; another is booted with `global: false`, and `root` keeps each to its part of the page:

```ts
boot({ nodes: [new WidgetNode()], root: document.querySelector("#widget")!, global: false });
```

`serviceWorker: false` skips registering the service worker the server named.

A browser node package can give the page events of its own that happen off its elements, from a device, a sensor or a browser API, the way `sw-message` and the gamepad events arrive. `bridgeEvent(type, start)` makes `type` a bridged event: an element with a handler for it receives it, and its handlers read the event's detail as `value`. `start` runs with `send`, which dispatches the event to every such element on the page and gives how many it reached, so a source can tell when nothing handles it any more. It runs once the first element handles the type, and again once one does after every earlier one has left, so a source that stopped can start again; one that keeps running keeps track of whether it already is. It runs after the hydrate that bound that element is done, so an event it sends at once reaches every element that hydrate bound:

```ts
import { bridgeEvent } from "@jexs/client";

let listening = false;
bridgeEvent("screenorientation", (send) => {
  if (listening) return;
  listening = true;
  screen.orientation.addEventListener("change", () => send({ type: screen.orientation.type }));
});
```

A type can be bridged at any time, from a node loaded on first use too: the elements already bound to a handler for it receive it from then on. An element taken off the page stops receiving; put back from your own code, it receives again once `app.hydrate(el)` runs on it, as the client's own insertions do. To load a bridge's code only when it is needed, bridge the type early and import the code from `start`, as the client does for the gamepad events.

Each firing of a handler runs in a scope of its own on top of the page's context, holding `event`, `target` (the element the handler is on, or with a `target` selector the matching element the event happened in, plus its `index` and pointer `side`), `value`, and the `params` of the elements around it, the nearest element's winning where two name the same variable. A value from an earlier event never lingers into the next, and two handlers awaiting at once each keep their own. A handler reads page state as it is at that moment, including what another handler changed while it was awaiting; a write meant as page state, for later handlers to read, takes `$bubble`, which writes it in the page's context (or in a scope between, if one has the variable as its own):

```json
{ "$setVars": { "count": { "$add": [{ "$var": "count" }, 1] } }, "$bubble": true }
```

## License

[MIT](https://github.com/FranChapeta/jexs/blob/master/LICENSE)
