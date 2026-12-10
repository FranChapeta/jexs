// The page's side of the clip store: a clip's samples go to a context's audio
// thread once, later nodes name it by id, and they're dropped there once the
// clip is collected here.

import type { ClipOptions } from "./processors/clips.js";

const ids = new WeakMap<AudioBuffer, number>();
let nextId = 1;
/** The clips each context's audio thread holds. */
const given = new WeakMap<BaseAudioContext, Set<number>>();
/** Each context's `jexs-clips` node, which drops a clip when told. */
const stores = new WeakMap<BaseAudioContext, AudioWorkletNode>();
const storeRefs = new Set<WeakRef<AudioWorkletNode>>();
const dropped = typeof FinalizationRegistry === "undefined" ? undefined : new FinalizationRegistry<number>(id => {
  for (const ref of storeRefs) {
    const store = ref.deref();
    if (store) store.port.postMessage({ drop: id });
    else storeRefs.delete(ref);
  }
});

/** `clip`'s id, assigned on first use. */
function clipId(clip: AudioBuffer): number {
  let id = ids.get(clip);
  if (id === undefined) {
    ids.set(clip, id = nextId++);
    dropped?.register(clip, id);
  }
  return id;
}

/** A processor's options for `clip` in `ctx`: its samples only if `ctx` doesn't hold them yet. */
export function clipOptions(ctx: BaseAudioContext, clip: AudioBuffer): ClipOptions {
  const id = clipId(clip);
  return {
    clip: id,
    channels: given.get(ctx)?.has(id) ? undefined : Array.from({ length: clip.numberOfChannels }, (_, c) => clip.getChannelData(c)),
    rate: clip.sampleRate,
  };
}

/** Notes that `ctx` holds `clip`, once its node is made (a failed one gave it nothing). */
export function clipGiven(ctx: BaseAudioContext, clip: AudioBuffer): void {
  let held = given.get(ctx);
  if (!held) given.set(ctx, held = new Set());
  held.add(clipId(clip));
  if (stores.has(ctx)) return;
  // An output, never connected: a node with neither is refused.
  const store = new AudioWorkletNode(ctx, "jexs-clips", { numberOfInputs: 0, numberOfOutputs: 1 });
  stores.set(ctx, store);
  storeRefs.add(new WeakRef(store));
}
