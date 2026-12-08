import { describe } from "../values.js";
import { isStream, isTrack, whenStopped } from "../media.js";

/** A source node and what it holds beside it, which `stop` lets go of. */
export interface Source {
  node: AudioNode;
  /** Stops it, and drops what it holds. Its tracks are left running: they are
   *  the capture's, which `$mediaStop` ends. */
  stop(): void;
}

/** A realtime context, which live media can feed and streams come out of; a
 *  render's is offline. */
export function isRealtime(ctx: BaseAudioContext): ctx is AudioContext {
  return typeof AudioContext !== "undefined" && ctx instanceof AudioContext;
}

function isMediaElement(value: unknown): value is HTMLMediaElement {
  return typeof HTMLMediaElement !== "undefined" && value instanceof HTMLMediaElement;
}

/** Whether `value` is live media, which a node takes in its `sources`. */
export function isLive(value: unknown): value is MediaStreamTrack | MediaStream | HTMLMediaElement {
  return isTrack(value) || isStream(value) || isMediaElement(value);
}

/**
 * An element's source node, per context: the browser lets an element be routed
 * into a context once, for good, so a later source of it reuses the node.
 * `live` says whether a handle still uses it, since two at once would sum.
 */
const elementSources = new WeakMap<BaseAudioContext, WeakMap<HTMLMediaElement, { node: MediaElementAudioSourceNode; live: boolean }>>();

/**
 * The source node for live media in `ctx`, a track, a stream or an element,
 * calling `ended` once every one of its tracks has ended by itself. An element
 * never does, since it can play again. Live media needs a realtime context,
 * since an offline one renders without waiting for it.
 */
export function makeSource(ctx: BaseAudioContext, value: unknown, ended: () => void): Source {
  if (!isLive(value)) {
    throw new Error(`$audio: a source node is made of a track, a stream or an <audio>/<video> element, not ${describe(value)}`);
  }
  if (!isRealtime(ctx)) {
    const what = isTrack(value) ? "track" : isStream(value) ? "stream" : "element";
    throw new Error(`$audio: a render has no live input, so a ${what} can't feed a node in one; render clips instead`);
  }
  if (isMediaElement(value)) return elementSource(ctx, value);
  return isTrack(value) ? streamSource(ctx, new MediaStream([value]), "track", ended) : streamSource(ctx, value, "stream", ended);
}

/**
 * A stream's source, the only kind of node a track goes into outside Firefox
 * (which alone has `createMediaStreamTrackSource`). A muted `<audio>` holds the
 * stream too: Chrome passes a remote WebRTC stream into Web Audio only while a
 * media element plays it, and for any other stream it costs nothing.
 */
function streamSource(ctx: AudioContext, stream: MediaStream, what: "track" | "stream", ended: () => void): Source {
  const tracks = stream.getAudioTracks();
  if (tracks.length === 0) throw new Error(`$audio: the ${what} has no audio track to be a source of`);
  // Its `ended` has fired already, so it would never be released; and an
  // ended track never plays again.
  if (tracks.every(t => t.readyState === "ended")) {
    throw new Error(`$audio: the ${what} has ended, so it has no audio to be a source of; capture again for a new one`);
  }
  const node = ctx.createMediaStreamSource(stream);
  let holder: HTMLAudioElement | null = null;
  if (typeof Audio !== "undefined") {
    holder = new Audio();
    holder.muted = true;
    holder.srcObject = stream;
    // Autoplay rules may hold a muted element too; the source still runs then.
    void holder.play().catch(() => { /* held by autoplay rules */ });
  }
  const check = () => {
    if (tracks.every(t => t.readyState === "ended")) ended();
  };
  // A track ends by itself with `ended`, and by `$mediaStop` through its hook.
  const unhooks = tracks.map(track => {
    track.addEventListener("ended", check);
    return whenStopped(track, check);
  });
  return {
    node,
    stop() {
      for (const track of tracks) track.removeEventListener("ended", check);
      for (const unhook of unhooks) unhook();
      if (holder) {
        holder.pause();
        holder.srcObject = null;
        holder = null;
      }
    },
  };
}

function elementSource(ctx: AudioContext, element: HTMLMediaElement): Source {
  let sources = elementSources.get(ctx);
  if (!sources) elementSources.set(ctx, sources = new WeakMap());
  let entry = sources.get(element);
  if (entry?.live) {
    throw new Error("$audio: that element feeds a node in this graph already, and an element feeds one per graph; give that node to the others as their source");
  }
  if (!entry) sources.set(element, entry = { node: ctx.createMediaElementSource(element), live: true });
  entry.live = true;
  const held = entry;
  return {
    node: held.node,
    stop() { held.live = false; },
  };
}
