import { CLIP_SETTINGS, isClip, getKind, type Kind, type Setting } from "./kinds.js";
import { checkFlag, checkSiblings, describe, checkNumber, checkOptionalNumber } from "../values.js";
import { measureBands, measureLevel, measurePeak } from "./level.js";
import { detectPitch, type Pitch } from "./pitch.js";
import { makeStretchSource, type ClipSource } from "./worklet/stretchSource.js";
import { LoudnessMeter, type LiveLoudness } from "./worklet/loudnessMeter.js";
import { automate, cancelAutomation } from "./automation.js";
import type { WorkletSource } from "./worklet/load.js";
import { isLive, isRealtime, makeSource } from "./sources.js";
import { isStream, isTrack } from "../media.js";

/** The graph a `$audio` step's inputs resolve under, so nested steps go into it. */
export const AUDIO_GRAPH = Symbol("jexs.audioGraph");
/** Where nested `$audio` steps in a node's inputs record the handles they make,
 *  for that node to own. */
export const AUDIO_OWNER = Symbol("jexs.audioOwner");

/** How long a param set live glides to its value, in seconds: too short to
 *  hear as lag, long enough that a dragged slider doesn't crackle. */
const GLIDE = 0.005;

/** The siblings every node takes, beside its kind's settings. `sources` and
 *  `params` resolve apart, as nested steps go into the node's graph. */
const COMMON = ["volume", "muted", "bins"];

const LISTENER_FIELDS = ["positionX", "positionY", "positionZ", "forwardX", "forwardY", "forwardZ", "upX", "upY", "upZ"] as const;

function isParam(value: unknown): value is AudioParam {
  return typeof AudioParam !== "undefined" && value instanceof AudioParam;
}

/** A node that starts and stops on the graph clock: a clip, an oscillator, a noise, a constant. */
function isScheduled(node: AudioNode | undefined): node is AudioScheduledSourceNode {
  return node !== undefined && typeof Reflect.get(node, "start") === "function";
}

/** A node playing a buffer from an offset: a clip's (a buffer source, or a stretch source), or a noise's. */
function isClipSource(node: AudioNode): node is AudioNode & ClipSource {
  return isScheduled(node) && "buffer" in node;
}

/** The method giving what a node, an output or a split's channel feeds others
 *  from, and a raw recording records: keyed by a symbol, so no path reaches it. */
export const OUTLET = Symbol("jexs.audioOutlet");

/** The handle a source belongs to, and the node and output to connect from:
 *  none for a split, whose channels each are one. */
interface Outlet {
  handle: AudioHandle;
  node: AudioNode | null;
  output: number;
}

/**
 * One Web Audio context, realtime or the private one of a `$audioRender`, as
 * its output: what its `sources` lists is heard, and `volume`, `muted` and the
 * taps are the whole mix's.
 */
export class AudioGraph {
  readonly listener: Record<string, number>;
  /** Where Jexs's audio worklet is served (or a function that finds it), which
   *  a node's `loudness` runs on. */
  readonly worklet: WorkletSource | undefined;
  readonly #ctx: BaseAudioContext;
  readonly #master: AudioHandle;
  #closed = false;

  readonly #onClose: (() => void) | undefined;

  /** `ctx` is realtime, or a render's offline one. `onClose` runs once it
   *  closes, for whatever keeps it to let it go. */
  constructor(ctx: BaseAudioContext, { onClose, worklet }: { onClose?: () => void; worklet?: WorkletSource } = {}) {
    this.#ctx = ctx;
    this.#onClose = onClose;
    this.worklet = worklet;
    this.#master = new AudioHandle(this, { kind: "output" });
    this.listener = makeListener(this);
  }

  /** What is heard, as a live list, as a node's `sources` is. */
  get sources(): unknown[] { return this.#master.sources ?? []; }
  set sources(value: unknown) { this.#master.sources = value; }
  get volume(): number { return this.#master.volume; }
  set volume(value: unknown) { this.#master.volume = value; }
  get muted(): boolean { return this.#master.muted; }
  set muted(value: unknown) { this.#master.muted = value; }
  get level(): number | undefined { return this.#master.level; }
  get peak(): number | undefined { return this.#master.peak; }
  get levels(): number[] | undefined { return this.#master.levels; }
  get peaks(): number[] | undefined { return this.#master.peaks; }
  get bands(): number[] | undefined { return this.#master.bands; }
  get waveform(): Float32Array | undefined { return this.#master.waveform; }
  get pitch(): Pitch | undefined { return this.#master.pitch; }
  get loudness(): LiveLoudness | undefined { return this.#master.loudness; }
  set loudness(value: unknown) { this.#master.loudness = value; }
  get stream(): MediaStream | undefined { return this.#master.stream; }

  /** An output as a source is its whole mix. */
  [OUTLET](): Outlet { return this.#master[OUTLET](); }

  /** The graph's clock, in seconds. */
  get time(): number { return this.#ctx.currentTime; }
  get sampleRate(): number { return this.#ctx.sampleRate; }
  get closed(): boolean { return this.#closed; }

  /** Seconds from a sample's time on the clock to its reaching the speakers:
   *  the context's processing and the device's output, each where the browser
   *  tells it (Safari has no output latency). A render's is 0. */
  get latency(): number {
    const ctx = this.#ctx;
    if (!isRealtime(ctx)) return 0;
    const base = typeof ctx.baseLatency === "number" ? ctx.baseLatency : 0;
    const output = typeof ctx.outputLatency === "number" ? ctx.outputLatency : 0;
    return base + output;
  }

  context(): BaseAudioContext { return this.#ctx; }
  /** Whether this is a render's graph: params set exactly, and `at` counts from its start. */
  isRender(): boolean { return !isRealtime(this.#ctx); }

  /** Close the context, which frees every node in it, playing or not. A
   *  render's graph is only marked closed: its context finished rendering. */
  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#onClose?.();
    const ctx = this.#ctx;
    if (isRealtime(ctx)) {
      // A context already closed by the page rejects; nothing waits on it.
      void Promise.resolve(ctx.close()).catch(() => { /* closed already */ });
    }
  }

  /** A param set to `value`: gliding in a realtime graph, exactly in a render.
   *  Points scheduled on it from now on are dropped first. */
  setParam(param: AudioParam, value: number): void {
    cancelAutomation(param, this.#ctx.currentTime);
    if (this.isRender()) param.value = value;
    else param.setTargetAtTime(value, this.#ctx.currentTime, GLIDE);
  }
}

/**
 * The graph's listener for `panner` nodes, by field. A browser without the
 * listener's AudioParams (older Firefox) is driven through `setPosition` and
 * `setOrientation` instead, with the fields kept here.
 */
function makeListener(graph: AudioGraph): Record<string, number> {
  const listener = graph.context().listener;
  const kept: Record<string, number> = { positionX: 0, positionY: 0, positionZ: 0, forwardX: 0, forwardY: 0, forwardZ: -1, upX: 0, upY: 1, upZ: 0 };
  const out: Record<string, number> = {};
  for (const field of LISTENER_FIELDS) {
    const param: unknown = Reflect.get(listener, field);
    Object.defineProperty(out, field, {
      enumerable: true,
      get: () => kept[field],
      set: (value: unknown) => {
        kept[field] = checkNumber("audio", `listener.${field}`, value);
        if (isParam(param)) {
          graph.setParam(param, kept[field]);
        } else if (field.startsWith("position")) {
          listener.setPosition(kept.positionX, kept.positionY, kept.positionZ);
        } else {
          listener.setOrientation(kept.forwardX, kept.forwardY, kept.forwardZ, kept.upX, kept.upY, kept.upZ);
        }
      },
    });
  }
  return out;
}

/** Where a list of sources goes in: an input of a node, or a param. */
type Into = { node: AudioNode; input: number } | { param: AudioParam };

/** Connect output `output` of `from` into `into`, giving what disconnects it. */
function plug(from: AudioNode, output: number, into: Into): () => void {
  if ("param" in into) from.connect(into.param, output);
  else from.connect(into.node, output, into.input);
  return () => {
    // Disconnected already another way, which is not a fault.
    try {
      if ("param" in into) from.disconnect(into.param, output);
      else from.disconnect(into.node, output, into.input);
    } catch { /* gone already */ }
  };
}

/** One source connected in: what it was given as, and how to take it out. */
interface Feed {
  value: unknown;
  slot: number;
  /** The node it comes from, which tells the list when it ends. */
  handle: AudioHandle | undefined;
  undo(): void;
}

/** The lists each node is a source in, so that one ending leaves them. */
const consumers = new WeakMap<AudioHandle, Set<Inputs>>();

function present(value: unknown): boolean {
  return value !== undefined && value !== null;
}

/**
 * What feeds one input of a node, or one of its params, as a live list:
 * editing it (`$push`, `$remove`, `$setVars`) connects and disconnects to
 * match, and a source that ends leaves it. A value in it twice feeds once, as
 * Web Audio connects a pair once. For a merge, entry N feeds channel N, and
 * may be a list of its own.
 */
class Inputs {
  readonly list: unknown[];
  readonly #items: unknown[] = [];
  #feeds: Feed[] = [];

  readonly channels: number | undefined;
  /** Run as the last of its sources ends by itself, in place of leaving the
   *  list empty: a `once` node's release, which clears it. */
  readonly #onEmptied: (() => void) | undefined;

  /** `channels` makes it a merge's, entry N feeding channel N. */
  constructor(
    readonly owner: AudioHandle,
    readonly name: string,
    readonly into: (slot: number) => Into,
    { channels, onEmptied }: { channels?: number; onEmptied?: () => void } = {},
  ) {
    this.channels = channels;
    this.#onEmptied = onEmptied;
    this.list = new Proxy(this.#items, {
      set: (items, key, value) => {
        const next = [...items];
        Reflect.set(next, key, value);
        this.#sync(next);
        return Reflect.set(items, key, value);
      },
      deleteProperty: (items, key) => {
        const next = [...items];
        Reflect.deleteProperty(next, key);
        this.#sync(next);
        return Reflect.deleteProperty(items, key);
      },
    });
  }

  /** Replace the list: one source, a list, or nothing for none. */
  set(value: unknown): void {
    const items = present(value) ? Array.isArray(value) ? [...value] : [value] : [];
    this.#sync(items);
    this.#items.splice(0, this.#items.length, ...items);
  }

  /** Take out every entry `gone` says has ended, and its connection. */
  drop(gone: (value: unknown) => boolean): void {
    const left = this.#feeds.filter(feed => !gone(feed.value));
    const ended = this.#feeds.length > left.length;
    this.#undo(this.#feeds.filter(feed => gone(feed.value)), left);
    this.#feeds = left;
    if (ended && left.length === 0 && this.#onEmptied) {
      this.#onEmptied();
      return;
    }
    const items = this.#items;
    for (let i = items.length - 1; i >= 0; i--) {
      const entry = items[i];
      if (Array.isArray(entry)) items[i] = entry.filter(value => !gone(value));
      else if (!gone(entry)) continue;
      else if (this.channels === undefined) items.splice(i, 1);
      else items[i] = undefined;
    }
  }

  /** Connect `handle` again, from the end of its chain, once a gain was made there. */
  refeed(handle: AudioHandle): void {
    this.#feeds = this.#feeds.map(feed => {
      if (feed.handle !== handle) return feed;
      feed.undo();
      return this.#feed(feed.value, feed.slot);
    });
  }

  /** Disconnect everything, as the node is released. */
  clear(): void {
    this.#undo(this.#feeds, []);
    this.#feeds = [];
    this.#items.length = 0;
  }

  /** What each entry feeds: one slot, or a merge's channel by position. */
  #pairs(items: unknown[]): { value: unknown; slot: number }[] {
    const pairs = this.channels === undefined
      ? items.filter(present).map(value => ({ value, slot: 0 }))
      : items.flatMap((entry, slot) => (Array.isArray(entry) ? entry : [entry]).filter(present).map(value => ({ value, slot })));
    if (this.channels !== undefined && items.length > this.channels) {
      throw new Error(`$audio: the merge has ${this.channels} channels, but \`${this.name}\` names ${items.length}`);
    }
    return pairs.filter((pair, i) => pairs.findIndex(p => p.value === pair.value && p.slot === pair.slot) === i);
  }

  /** Connect what `items` adds and disconnect what it drops. A source that
   *  can't feed in throws before anything changes. */
  #sync(items: unknown[]): void {
    if (this.owner.ended) throw new Error(`$audio: that ${this.owner.kind} was stopped`);
    const spare = [...this.#feeds];
    const kept: Feed[] = [];
    const wanted: { value: unknown; slot: number }[] = [];
    for (const pair of this.#pairs(items)) {
      const i = spare.findIndex(feed => feed.value === pair.value && feed.slot === pair.slot);
      if (i < 0) wanted.push(pair);
      else kept.push(...spare.splice(i, 1));
    }
    const added: Feed[] = [];
    try {
      for (const pair of wanted) added.push(this.#feed(pair.value, pair.slot));
    } catch (err) {
      this.#undo(added, this.#feeds);
      throw err;
    }
    this.#feeds = [...kept, ...added];
    this.#undo(spare, this.#feeds);
  }

  /** Disconnect `gone`, and stop hearing from the nodes no feed in `left` comes from. */
  #undo(gone: Feed[], left: Feed[]): void {
    for (const feed of gone) {
      feed.undo();
      if (feed.handle && !left.some(f => f.handle === feed.handle)) consumers.get(feed.handle)?.delete(this);
    }
  }

  #feed(value: unknown, slot: number): Feed {
    const graph = this.owner.graph;
    const into = this.into(slot);
    const outlet = value instanceof AudioHandle || value instanceof AudioGraph || value instanceof AudioPortHandle ? value[OUTLET]() : undefined;
    if (outlet) {
      const { handle } = outlet;
      const stopped = `$audio: \`${this.name}\` names ${value instanceof AudioGraph ? "an output" : `a \`${handle.kind}\` node`} that was stopped`;
      if (handle.ended) throw new Error(stopped);
      let undo: () => void;
      if (handle.graph === graph) {
        if (!outlet.node) throw new Error(`$audio: a split's channels are each a source, such as \`split.outputs.0\`, rather than the split`);
        undo = plug(outlet.node, outlet.output, into);
      } else {
        // Graphs are islands, each on its own clock: another graph's node
        // crosses as the stream of what it outputs.
        if (value instanceof AudioPortHandle) throw new Error("$audio: a split's channel stays in its graph; feed it to a node there, and that node crosses");
        const stream = handle.stream;
        if (!stream) throw new Error(stopped);
        undo = this.#media(stream, value, into);
      }
      let set = consumers.get(handle);
      if (!set) consumers.set(handle, set = new Set());
      set.add(this);
      return { value, slot, handle, undo };
    }
    if (isClip(value)) throw new Error(`$audio: a clip plays as a node of its own, so \`${this.name}\` takes \`{ "$audio": clip }\` rather than the clip`);
    if (!isLive(value)) {
      throw new Error(`$audio: \`${this.name}\` takes audio nodes, outputs, a split's channels, tracks, streams and <audio>/<video> elements, or a list of them, not ${describe(value)}`);
    }
    return { value, slot, handle: undefined, undo: this.#media(value, value, into) };
  }

  /** Live media fed in through a source node of its own, which leaves the
   *  list once its tracks end. */
  #media(media: unknown, value: unknown, into: Into): () => void {
    const source = makeSource(this.owner.graph.context(), media, () => this.drop(v => v === value));
    const unplug = plug(source.node, 0, into);
    return () => {
      unplug();
      source.stop();
    };
  }
}

/** One channel of a `split`, as a source: `split.outputs.N`. */
export class AudioPortHandle {
  readonly #split: AudioNode;
  constructor(readonly owner: AudioHandle, readonly index: number, split: AudioNode) {
    this.#split = split;
  }

  [OUTLET](): Outlet { return { handle: this.owner, node: this.#split, output: this.index }; }
}

/** What a handle is made of, which `makeAudio` puts together. */
interface Parts {
  kind: string;
  /** The kind's node, or the clip's. A graph's master has none. */
  node?: AudioNode;
  settings?: Readonly<Record<string, Setting>>;
  extras?: Kind["extras"];
  ports?: Kind["ports"];
  /** The step's siblings, which fixed settings read back. */
  given?: Record<string, unknown>;
  owned?: AudioHandle[];
  bins?: number;
  /** The output level as made, set exactly rather than glided to. */
  volume?: number;
  muted?: boolean;
  once?: boolean;
}

/** What a stereo meter reads, made on the first read of `levels` or `peaks`,
 *  with the frames last read and the clock's time then. */
interface Sides {
  stereo: GainNode;
  split: ChannelSplitterNode;
  analysers: AnalyserNode[];
  samples: Float32Array<ArrayBuffer>[];
  at: number;
}

function checkVolume(value: unknown, name = "volume"): number {
  const volume = checkNumber("audio", name, value);
  if (volume < 0) throw new Error(`$audio: \`${name}\` is a number from 0, not ${volume}`);
  return volume;
}

/**
 * An audio node, as a value. Its kind's settings are fields, read and set by
 * path; `sources` and `params.<name>` are the live lists of what feeds it.
 * `volume` and `muted` are each a gain after its own node, which points can
 * automate (`volume`'s) and muting leaves be: made only once one is given or
 * set off its default, as every node the audio thread runs costs time, so a
 * node that keeps both (a filter, an LFO, most of a mix) outputs straight from
 * its own node. A gain made later goes last, and what the node fed (other
 * nodes, its taps) is fed from it instead. The taps (`level`, `peak`, `levels`,
 * `peaks`, `bands`, `waveform`, `pitch`, `loudness`, `stream`) read the end of that chain. A graph's master and a
 * split have both gains from the start, as what feeds them goes in through them.
 */
export class AudioHandle {
  readonly kind: string;
  readonly graph: AudioGraph;
  readonly params: Readonly<Record<string, unknown[]>>;
  readonly outputs?: readonly AudioPortHandle[];
  /** For one use: released once its sources have all ended, rather than going on for the next. */
  readonly once: boolean;
  readonly #node: AudioNode | undefined;
  /** `volume`'s gain, once there is one. */
  #fader: GainNode | undefined;
  /** `muted`'s gain, once there is one. */
  #level: GainNode | undefined;
  /** The end of the chain: what the taps read and, but for a split, other nodes are fed from. */
  #end: AudioNode;
  readonly #inputs: Inputs | null;
  readonly #modulators = new Map<string, Inputs>();
  readonly #owned: readonly AudioHandle[];
  readonly #bins: number;
  /** The last value set on each param, which a read gives while it glides
   *  there; none while points drive it, when a read gives its value as it plays. */
  readonly #set: Record<string, number> = {};
  #released = false;
  /** The volume last set, or undefined while points drive it. */
  #volume: number | undefined = 1;
  #muted = false;
  #analyser: AnalyserNode | undefined;
  #samples: Float32Array<ArrayBuffer> | undefined;
  /** The clock's time when `#samples` was read: a frame read once a tick serves
   *  every tap read in it, as the analyser's data changes only as the clock moves. */
  #samplesAt = NaN;
  #spectrum: Float32Array<ArrayBuffer> | undefined;
  #sides: Sides | undefined;
  #tap: MediaStreamAudioDestinationNode | undefined;
  /** `pitch`'s: an analyser of its own, with a frame long enough for a bass's lowest notes. */
  #pitcher: { analyser: AnalyserNode; samples: Float32Array<ArrayBuffer>; at: number; pitch: Pitch | undefined } | undefined;
  #meter: LoudnessMeter | undefined;

  constructor(graph: AudioGraph, parts: Parts) {
    const ctx = graph.context();
    this.kind = parts.kind;
    this.graph = graph;
    this.#node = parts.node;
    this.#owned = parts.owned ?? [];
    this.#bins = parts.bins ?? 16;
    this.#volume = parts.volume ?? 1;
    this.#muted = parts.muted ?? false;
    this.once = parts.once ?? false;

    const node = parts.node;
    const onEmptied = this.once ? () => this.#release(false) : undefined;
    if (!node || parts.ports === "outputs") {
      // What feeds a graph's master or a split goes in through its gains: the
      // master's on to the speakers, a split's on to it, its channels each a
      // source, so `volume` and the taps read its whole input.
      const fader = ctx.createGain();
      fader.gain.value = this.#volume;
      const level = ctx.createGain();
      level.gain.value = this.#muted ? 0 : 1;
      fader.connect(level);
      level.connect(node ?? ctx.destination);
      this.#fader = fader;
      this.#level = level;
      this.#end = level;
      this.#inputs = new Inputs(this, "sources", () => ({ node: fader, input: 0 }), node ? { onEmptied } : {});
      if (node) this.outputs = Array.from({ length: node.numberOfOutputs }, (_, i) => new AudioPortHandle(this, i, node));
    } else {
      this.#end = node;
      if (this.#volume !== 1) this.#fader = this.#append(this.#volume ?? 1);
      if (this.#muted) this.#level = this.#append(0);
      this.#inputs = node.numberOfInputs === 0 ? null : new Inputs(this, "sources", slot => ({ node, input: slot }), {
        channels: parts.ports === "inputs" ? node.numberOfInputs : undefined,
        onEmptied,
      });
    }

    const params: Record<string, unknown[]> = {};
    // A graph's master has no node, and so no settings.
    if (node) for (const [name, setting] of Object.entries(parts.settings ?? {})) {
      if (setting.param) {
        const param: unknown = Reflect.get(node, name);
        if (!isParam(param)) continue;
        Object.defineProperty(params, name, {
          enumerable: true,
          get: () => this.#modulation(name, param).list,
          set: (value: unknown) => { this.#modulation(name, param).set(value); },
        });
        Object.defineProperty(this, name, {
          enumerable: true,
          get: () => this.#set[name] ?? param.value,
          set: (value: unknown) => {
            this.#live();
            if (Array.isArray(value)) {
              delete this.#set[name];
              automate(param, name, value, graph.time, (point, v) => checkNumber("audio", point, v));
              return;
            }
            this.#set[name] = checkNumber("audio", name, value);
            graph.setParam(param, this.#set[name]);
          },
        });
      } else if (setting.fixed) {
        // As the node says, where it can, or else as given.
        const { get } = setting;
        const value = parts.given?.[name];
        Object.defineProperty(this, name, {
          enumerable: true,
          get: get && node ? () => get(node) : () => value,
          set: () => { throw new Error(`$audio: \`${name}\` is fixed when the node is made`); },
        });
      } else {
        Object.defineProperty(this, name, {
          enumerable: true,
          get: () => setting.get ? setting.get(node) : Reflect.get(node, name),
          set: (value: unknown) => {
            this.#live();
            // A number is checked, as its schema says; anything else is the kind's own to check.
            if (setting.set) setting.set(node, value, name);
            else Reflect.set(node, name, setting.schema?.type === "number" ? checkNumber("audio", name, value) : value);
          },
        });
      }
    }
    this.params = params;
    if (node) for (const [name, extra] of Object.entries(parts.extras ?? {})) {
      Object.defineProperty(this, name, { enumerable: true, get: () => extra.get(node) });
    }
  }

  /** What feeds this node, as a live list; `undefined` for one with no input. */
  get sources(): unknown[] | undefined { return this.#inputs?.list; }
  set sources(value: unknown) {
    if (!this.#inputs) throw new Error(`$audio: a \`${this.kind}\` node has no input, so no \`sources\``);
    this.#inputs.set(value);
  }

  /** The volume last set, or while points drive it, the volume as it plays. */
  get volume(): number { return this.#volume ?? this.#fader?.gain.value ?? 1; }
  set volume(value: unknown) {
    this.#live();
    if (Array.isArray(value)) {
      this.#volume = undefined;
      this.#fader ??= this.#append(1);
      automate(this.#fader.gain, "volume", value, this.graph.time, (name, v) => checkVolume(v, name));
      return;
    }
    this.#volume = checkVolume(value);
    if (!this.#fader && this.#volume === 1) return;
    this.#fader ??= this.#append(1);
    this.graph.setParam(this.#fader.gain, this.#volume);
  }

  get muted(): boolean { return this.#muted; }
  set muted(value: unknown) {
    this.#live();
    this.#muted = checkFlag("audio", "muted", value);
    if (!this.#level && !this.#muted) return;
    this.#level ??= this.#append(1);
    this.graph.setParam(this.#level.gain, this.#muted ? 0 : 1);
  }

  /** Whether it is done for good: stopped, ended by itself, or its graph closed.
   *  The web's own word, as a track's `readyState` and an element's `ended` use it. */
  get ended(): boolean { return this.#released || this.graph.closed; }

  /** Whether a clip, oscillator, noise or constant is still playing; `undefined` for
   *  any other node. */
  get playing(): boolean | undefined {
    return isScheduled(this.#node) ? !this.ended : undefined;
  }

  /** The level of what this node outputs now, 0 to 1, linear in dB with
   *  -60 dBFS reading 0. `undefined` once it was stopped. */
  get level(): number | undefined {
    return this.ended ? undefined : measureLevel(this.#frame());
  }

  /** The sample peak of what this node outputs now, on `level`'s scale, so 1
   *  is full scale or clipping. `undefined` once it was stopped. */
  get peak(): number | undefined {
    return this.ended ? undefined : measurePeak(this.#frame());
  }

  /** `level` of each side, left then right, for a stereo meter. A mono node
   *  reads the same on both, and more channels are mixed down to two as
   *  speakers would. `undefined` once it was stopped. */
  get levels(): number[] | undefined {
    return this.ended ? undefined : this.#sideFrames().map(measureLevel);
  }

  /** `peak` of each side, left then right, as `levels` reads them. */
  get peaks(): number[] | undefined {
    return this.ended ? undefined : this.#sideFrames().map(measurePeak);
  }

  /** What this node outputs as `bins` bands, low to high, each 0 to 1.
   *  `undefined` once it was stopped. */
  get bands(): number[] | undefined {
    if (this.ended) return undefined;
    const analyser = this.#analyserNode();
    this.#spectrum ??= new Float32Array(analyser.frequencyBinCount);
    analyser.getFloatFrequencyData(this.#spectrum);
    return measureBands(this.#spectrum, this.#bins, this.graph.sampleRate, analyser.minDecibels, analyser.maxDecibels);
  }

  /** The latest frame of what this node outputs, the one `level` reads (about
   *  43 ms): its samples, -1 to 1, for drawing a waveform. The same array,
   *  refilled as the clock moves. `undefined` once it was stopped. */
  get waveform(): Float32Array | undefined {
    return this.ended ? undefined : this.#frame();
  }

  /** The pitch of what this node outputs now, read from its latest 4096
   *  samples: `{ frequency, note, name, cents, clarity }`, for a tuner. `undefined`
   *  for silence and once it was stopped; noise reads a low `clarity`. */
  get pitch(): Pitch | undefined {
    if (this.ended) return undefined;
    if (!this.#pitcher) {
      const analyser = this.graph.context().createAnalyser();
      analyser.fftSize = 4096;
      this.#end.connect(analyser);
      this.#pitcher = { analyser, samples: new Float32Array(analyser.fftSize), at: NaN, pitch: undefined };
    }
    const pitcher = this.#pitcher;
    const now = this.graph.time;
    if (pitcher.at !== now) {
      pitcher.analyser.getFloatTimeDomainData(pitcher.samples);
      pitcher.pitch = detectPitch(pitcher.samples, this.graph.sampleRate);
      pitcher.at = now;
    }
    return pitcher.pitch;
  }

  /** The loudness of what this node outputs, as broadcast and streaming
   *  measure it, from its first read on, every sample of it, on the audio
   *  worklet: `momentary` and `shortTerm` now, and a clip's `loudness` figures
   *  so far. Set to `null` to measure afresh from now. `undefined` once it was stopped. */
  get loudness(): LiveLoudness | undefined {
    if (this.ended) return undefined;
    if (!this.#meter) {
      const ctx = this.graph.context();
      if (!isRealtime(ctx)) throw new Error("$audio: a render has no live `loudness`; read the rendered clip's `loudness`");
      const worklet = this.graph.worklet;
      if (worklet === undefined) throw new Error("$audio: `loudness` needs the audio worklet's URL, given as `new WebAudioNode(url)`; `boot()` gives it");
      this.#meter = new LoudnessMeter(ctx, worklet);
      this.#end.connect(this.#meter.input);
    }
    return this.#meter.loudness;
  }
  set loudness(value: unknown) {
    if (value !== null) throw new Error(`$audio: \`loudness\` is measured, so it is set only to null, which measures afresh from now; not ${describe(value)}`);
    this.#meter?.reset();
  }

  /** What this node outputs, as a `MediaStream`: the same stream on every
   *  read, for rtc, recording, an element's `srcObject` or another graph.
   *  `undefined` once it was stopped. */
  get stream(): MediaStream | undefined {
    if (this.ended) return undefined;
    const ctx = this.graph.context();
    if (!isRealtime(ctx)) throw new Error("$audio: a render has no streams; read `stream` from a node in a realtime graph");
    if (!this.#tap) {
      this.#tap = ctx.createMediaStreamDestination();
      this.#end.connect(this.#tap);
    }
    return this.#tap.stream;
  }

  /**
   * Disconnect `handle`'s node, take it out of every list it is in, and let go
   * of what it holds; a clip, oscillator, noise or constant also stops. With
   * `recursive`, the nodes made nested in its inputs by the same step go too,
   * those reached through `$var` staying. Static, as a kind's settings are
   * the handle's own properties and one may be called `release` (a
   * compressor's), which would hide a method of that name.
   */
  static release(handle: AudioHandle, recursive = false): void {
    handle.#release(recursive);
  }

  #release(recursive: boolean): void {
    if (!this.#released) {
      this.#released = true;
      if (isScheduled(this.#node)) {
        // Stopping one that has ended, or never started, is not a fault.
        try { this.#node.stop(); } catch { /* ended */ }
      }
      this.#inputs?.clear();
      for (const inputs of this.#modulators.values()) inputs.clear();
      for (const inputs of [...consumers.get(this) ?? []]) {
        inputs.drop(value => value === this || (value instanceof AudioPortHandle && value.owner === this));
      }
      consumers.delete(this);
      const sides = this.#sides ? [this.#sides.stereo, this.#sides.split] : [];
      for (const node of [this.#node, this.#fader, this.#level, this.#analyser, this.#tap, this.#pitcher?.analyser, ...sides]) {
        try { node?.disconnect(); } catch { /* disconnected already */ }
      }
      this.#meter?.release();
    }
    if (recursive) for (const owned of this.#owned) owned.#release(true);
  }

  /**
   * Stop a clip, oscillator, noise or constant at `time` on its graph's clock, as a
   * clip started by `time` is, so one can hand over to the next without a gap.
   * It is released as it ends there; a time already past stops it at once.
   */
  stopAt(time: number): void {
    if (this.#released) return;
    if (!isScheduled(this.#node)) {
      throw new Error(`$mediaStop: only a clip, an oscillator, a noise or a constant stops at a \`time\`; a \`${this.kind}\` node stops at once, without one`);
    }
    // A later stop replaces an earlier one, and one that has ended is past stopping.
    try { this.#node.stop(time); } catch { /* ended */ }
  }

  [OUTLET](): Outlet { return { handle: this, node: this.outputs ? null : this.#end, output: 0 }; }

  /**
   * A gain at `value` made last in the chain, for `volume` or `muted` set for
   * the first time: what the chain's end fed (other nodes, its taps) it feeds
   * instead, in the same turn, so nothing plays without it.
   */
  #append(value: number): GainNode {
    const gain = this.graph.context().createGain();
    gain.gain.value = value;
    const end = this.#end;
    end.disconnect();
    end.connect(gain);
    this.#end = gain;
    for (const tap of [this.#analyser, this.#tap, this.#sides?.stereo, this.#pitcher?.analyser, this.#meter?.input]) if (tap) gain.connect(tap);
    for (const inputs of consumers.get(this) ?? []) inputs.refeed(this);
    return gain;
  }

  /** The live list of what modulates param `name`, made on first use. */
  #modulation(name: string, param: AudioParam): Inputs {
    let inputs = this.#modulators.get(name);
    if (!inputs) this.#modulators.set(name, inputs = new Inputs(this, `params.${name}`, () => ({ param })));
    return inputs;
  }

  #live(): void {
    if (this.ended) throw new Error(`$audio: that ${this.kind} was stopped`);
  }

  /** The latest frame of what this node outputs, in a buffer reused each read. */
  #frame(): Float32Array {
    const analyser = this.#analyserNode();
    this.#samples ??= new Float32Array(analyser.fftSize);
    const now = this.graph.time;
    if (this.#samplesAt !== now) {
      analyser.getFloatTimeDomainData(this.#samples);
      this.#samplesAt = now;
    }
    return this.#samples;
  }

  /** The latest frame of each side, left and right, built on the first read:
   *  a gain mixing what this node outputs to two channels as speakers would,
   *  split, and an analyser a side. */
  #sideFrames(): Float32Array[] {
    if (!this.#sides) {
      const ctx = this.graph.context();
      const stereo = ctx.createGain();
      stereo.channelCount = 2;
      stereo.channelCountMode = "explicit";
      stereo.channelInterpretation = "speakers";
      const split = ctx.createChannelSplitter(2);
      this.#end.connect(stereo);
      stereo.connect(split);
      const analysers = [0, 1].map(side => {
        const analyser = ctx.createAnalyser();
        analyser.fftSize = 2048;
        split.connect(analyser, side);
        return analyser;
      });
      this.#sides = { stereo, split, analysers, samples: analysers.map(a => new Float32Array(a.fftSize)), at: NaN };
    }
    const sides = this.#sides;
    const now = this.graph.time;
    if (sides.at !== now) {
      sides.analysers.forEach((analyser, side) => analyser.getFloatTimeDomainData(sides.samples[side]));
      sides.at = now;
    }
    return sides.samples;
  }

  #analyserNode(): AnalyserNode {
    if (!this.#analyser) {
      this.#analyser = this.graph.context().createAnalyser();
      this.#analyser.fftSize = 2048;
      this.#end.connect(this.#analyser);
    }
    return this.#analyser;
  }
}

/** A number of seconds from 0, for `at`, `offset` and `duration`. */
const SECONDS = { min: 0 };

/** What a node is fed as it is made: its `sources` and its `params` siblings. */
export interface Fed {
  sources?: unknown;
  params?: unknown;
}

/**
 * Make the node `what` describes in `graph`, a kind's node with its settings or
 * a clip's, fed what `fed` names. `given` holds its other siblings, `owned` the
 * handles its inputs made. A clip, oscillator, noise or constant starts at `at` and is
 * released once it ends.
 */
export function makeAudio(graph: AudioGraph, what: unknown, given: Record<string, unknown>, fed: Fed, owned: AudioHandle[]): AudioHandle {
  if (graph.closed) throw new Error("$audio: that graph was closed");
  const ctx = graph.context();
  let parts: Parts;
  let startAt: ((node: AudioNode) => number) | undefined;
  if (typeof what === "string") {
    const kind = getKind(what);
    startAt = kind.offset;
    checkSiblings("audio", `a \`${what}\` node`, given, [
      ...Object.keys(kind.settings), ...COMMON,
      ...(kind.scheduled ? ["at", "time", "duration"] : ["once"]),
    ]);
    for (const [name, setting] of Object.entries(kind.settings)) {
      if (setting.required && given[name] === undefined) throw new Error(`$audio: a \`${what}\` node needs \`${name}\``);
    }
    parts = { kind: what, node: kind.make(ctx, given), settings: kind.settings, extras: kind.extras, ports: kind.ports, given, owned };
  } else if (isClip(what)) {
    checkSiblings("audio", "a clip", given, [...Object.keys(CLIP_SETTINGS), "at", "time", "offset", "duration", ...COMMON]);
    // Its speed and pitch apart, on the audio worklet `$audio` loaded first.
    const preserves = given.preservesPitch !== undefined && checkFlag("audio", "preservesPitch", given.preservesPitch);
    let node: AudioNode & ClipSource;
    if (preserves) node = makeStretchSource(ctx, what);
    else {
      const source = ctx.createBufferSource();
      source.buffer = what;
      node = source;
    }
    parts = { kind: "clip", node, settings: CLIP_SETTINGS, owned };
  } else {
    throw new Error(`$audio takes a kind of node or a clip, not ${describe(what)}; a track, a stream, an element or another graph's node goes in a node's \`sources\``);
  }

  const bins = given.bins === undefined ? undefined : checkNumber("audio", "bins", given.bins, { min: 1, max: 128, integer: true });
  const handle = new AudioHandle(graph, {
    ...parts,
    bins,
    volume: given.volume === undefined || Array.isArray(given.volume) ? undefined : checkVolume(given.volume),
    muted: given.muted === undefined ? undefined : checkFlag("audio", "muted", given.muted),
    once: given.once === undefined ? undefined : checkFlag("audio", "once", given.once),
  });
  if (Array.isArray(given.volume)) handle.volume = given.volume;

  // Settings land exactly as the node is made, gliding only once it plays;
  // points are scheduled.
  for (const [name, setting] of Object.entries(parts.settings ?? {})) {
    const value = given[name];
    if (value === undefined || setting.fixed) continue;
    const param: unknown = setting.param && parts.node ? Reflect.get(parts.node, name) : undefined;
    if (isParam(param) && !Array.isArray(value)) param.value = checkNumber("audio", name, value);
    else Reflect.set(handle, name, value);
  }
  try {
    feed(handle, fed);
  } catch (err) {
    AudioHandle.release(handle, true);
    throw err;
  }

  const node = parts.node;
  if (isScheduled(node)) {
    const when = startTime(graph, given);
    const duration = checkOptionalNumber("audio", "duration", given.duration, SECONDS);
    if (isClipSource(node)) {
      // A clip from its `offset`; a kind playing a buffer of its own (noise) from where it says.
      const offset = startAt ? startAt(node) : checkOptionalNumber("audio", "offset", given.offset, SECONDS) ?? 0;
      if (duration === undefined) node.start(when, offset);
      else node.start(when, offset, duration);
    } else {
      node.start(when);
      if (duration !== undefined) node.stop(when + duration);
    }
    node.onended = () => AudioHandle.release(handle);
  }
  return handle;
}

/**
 * When a clip, oscillator, noise or constant starts, on `graph`'s clock: at `time` on
 * it, or `at` seconds after the node is made (a render's start, in a render),
 * or at once.
 */
function startTime(graph: AudioGraph, given: Record<string, unknown>): number {
  const at = checkOptionalNumber("audio", "at", given.at, SECONDS);
  const time = checkOptionalNumber("audio", "time", given.time, SECONDS);
  if (time !== undefined) {
    if (at !== undefined) throw new Error("$audio takes `at` (seconds from now) or `time` (on the graph's clock), not both");
    return time;
  }
  return graph.isRender() ? at ?? 0 : graph.time + (at ?? 0);
}

/** Connect what a node is made with: its `sources`, and its `params` by name. */
function feed(handle: AudioHandle, { sources, params }: Fed): void {
  if (sources !== undefined) handle.sources = sources;
  if (params === undefined) return;
  if (typeof params !== "object" || params === null || Array.isArray(params)) {
    throw new Error(`$audio: \`params\` names what modulates each param, as \`{ "gain": [lfo] }\`, not ${describe(params)}`);
  }
  const names = Object.keys(handle.params);
  for (const [name, value] of Object.entries(params)) {
    if (!Object.hasOwn(handle.params, name)) {
      throw new Error(`$audio: \`${name}\` isn't a param of a \`${handle.kind}\` node${names.length > 0 ? `; it has ${names.join(", ")}` : ", which has none"}`);
    }
    Reflect.set(handle.params, name, value);
  }
}

/** The one graph the nodes a node is fed from are in, or undefined when it names none. */
export function inferGraph({ sources, params }: Fed): AudioGraph | undefined {
  const graphs = new Set<AudioGraph>();
  const add = (value: unknown): void => {
    if (Array.isArray(value)) value.forEach(add);
    else if (value instanceof AudioGraph) graphs.add(value);
    else if (value instanceof AudioHandle) graphs.add(value.graph);
    else if (value instanceof AudioPortHandle) graphs.add(value.owner.graph);
  };
  add(sources);
  if (typeof params === "object" && params !== null) Object.values(params).forEach(add);
  if (graphs.size > 1) {
    throw new Error("$audio: its sources are nodes of two graphs; give `graph` for the one it goes in, and the others cross into it as what they output");
  }
  return graphs.values().next().value;
}

/**
 * What takes a stream (a recording, an element's `srcObject`, rtc) takes any
 * media as one: a stream as it is, a track, an audio node (what it outputs), an
 * output (its whole mix), or a list of these, their tracks together in one
 * stream. So the user never reaches for a node's `stream` to hand it over.
 */
export function toStream(op: string, value: unknown): MediaStream {
  return isStream(value) ? value : new MediaStream(toTracks(op, value));
}

/** The tracks of what `toStream` takes, in the order given, which a stream
 *  doesn't promise to keep. */
export function toTracks(op: string, value: unknown): MediaStreamTrack[] {
  const tracks: MediaStreamTrack[] = [];
  for (const item of Array.isArray(value) ? value : [value]) {
    if (item instanceof AudioHandle || item instanceof AudioGraph) {
      const stream = item.stream;
      if (!stream) throw new Error(`$${op}: that audio ${item instanceof AudioGraph ? "output was stopped" : "node has ended"}`);
      tracks.push(...stream.getTracks());
    } else if (isStream(item)) tracks.push(...item.getTracks());
    else if (isTrack(item)) tracks.push(item);
    else throw new Error(`$${op} takes a track, a stream, an audio node or output, or a list of them, not ${describe(item)}`);
  }
  if (tracks.length === 0) throw new Error(`$${op}: what it was given has no tracks`);
  return tracks;
}
