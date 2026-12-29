// ── Node system ──
export {
  Node, childContext, boundaryContext, ELEMENT_MARKUP, TRANSLATE, ALLOWED_OPS, OPEN_STREAMS,
  type Context, type ElementMarkup, type Translation,
} from "./nodes/Node.js";

// ── Schema types ──
// What a node declares its schema in. The tooling that builds JSON Schema from
// node classes is `@jexs/core/schema`.
export type {
  JexsType, JexsOutput, JexsPropertySchema, JexsMethodSchema, JexsNodeSchema,
  Methods, Options, Args, Step, Run, StepCompiler, List,
} from "./schema.js";

// ── Resolver ──
export {
  createResolver, resolve, resolveAll,
  runSteps, handleError, runStepsDetached, type DetachedOptions,
  // Node registration takes no context, so it has no resolver to read off one:
  // it hangs off the handle (`resolver.registerNode`) or, inside a lazy loader,
  // off the resolver the loader is handed.
  getResolver, getLogger,
  // The keys the resolver owns: `$`-prefixed, the op a step dispatches on plus
  // the global step keys. Hosts that inspect or filter a call need them, to tell
  // `$as` or `$catch` from an op and either from a sibling.
  GLOBAL_KEYS, KEY_PREFIX, ownedKey, isOwnedKey, isStep,
  type ResolverFn, type Resolver, type ResolverKeys, type ResolverOptions, type Logger,
} from "./Resolver.js";

// ── Error utilities ──
export { createHttpError, isHttpError } from "./errors.js";
export type { HttpError, ErrorBindings, ErrorResponse } from "./errors.js";

// ── Streams ──
// A generator as a stream read on demand, and a stream of bytes split into the
// messages it carries, for a host that reads a body of its own.
export { splitStream, createStream, type StreamKind } from "./streams.js";

// ── Blobs and files ──
// What a blob or file may be, and its type as its first bytes show it, for a
// host that takes files of its own.
export { SNIFF_BYTES, acceptType, blobRule, positiveInteger, typeOfName, type BlobRule } from "./media-type.js";

// ── Core nodes ──
export { TimerNode } from "./nodes/Timer.js";
export { FetchNode, pageCsrfToken } from "./nodes/Fetch.js";
export { VectorNode, SPACE_DIMS, toVec, type Vec, type VecDims } from "./nodes/Vector.js";

// Dynamic forwarder — construct with (keys, forwardFn) and registerNode() it to
// proxy those keys to a remote resolver (e.g. Electron main over IPC). Not a
// default coreNode; instantiated on-demand by the host.
export { ProxyNode, stepFields, type StepField, type StepFields } from "./nodes/Proxy.js";

import { Node } from "./nodes/Node.js";
import { VariablesNode } from "./nodes/Variables.js";
import { ElementNode } from "./nodes/Element.js";
import { LogicNode } from "./nodes/Logic.js";
import { StringNode } from "./nodes/Strings.js";
import { ArrayNode } from "./nodes/Arrays.js";
import { IteratorNode } from "./nodes/Iterator.js";
import { ObjectNode } from "./nodes/Object.js";
import { MathNode } from "./nodes/Math.js";
import { ColorNode } from "./nodes/Color.js";
import { TimerNode } from "./nodes/Timer.js";
import { DateNode } from "./nodes/Date.js";

import { ErrorNode } from "./nodes/Error.js";
import { FetchNode } from "./nodes/Fetch.js";
import { StreamNode } from "./nodes/Stream.js";
import { BlobNode } from "./nodes/Blob.js";
import { BytesNode } from "./nodes/Bytes.js";
import { VectorNode } from "./nodes/Vector.js";
import { TranslationNode } from "./nodes/Translation.js";

/**
 * Core nodes — pure logic plus global-fetch HTTP; no DOM or Node.js APIs. Safe
 * for browser, server, and workers.
 *
 * A factory, not a shared array: a resolver owns its node instances, and node
 * state lives on those instances (MathNode's seed, TimerNode's timer registries).
 * Handing the same instances to two resolvers would share that state between
 * them, so each resolver gets a fresh set.
 */
export function coreNodes(): Node[] {
  return [
    new VariablesNode(),
    new ElementNode(),
    new LogicNode(),
    new StringNode(),
    new ArrayNode(),
    new IteratorNode(),
    new ObjectNode(),
    new MathNode(),
    new ColorNode(),
    new TimerNode(),
    new DateNode(),
    new ErrorNode(),
    new FetchNode(),
    new StreamNode(),
    new BlobNode(),
    new BytesNode(),
    new VectorNode(),
    new TranslationNode(),
  ];
}

/** For node discovery: the `"jexs".nodes` manifest entry points at this module,
 *  and discovery invokes its default export, since it's a factory. */
export default coreNodes;

// ── Helpers ──
export { randomString, collectTransferables, getNestedValue, isObject, isPrototypeKey, setOwn, freezeData, toBooleanValue, Html, escapeHtml, toMarkup, safeAttr, BLOCKED_URL, splitSegments, matchesSegments } from "./helpers.js";

// ── Generic worker offload (run units over SABs; one worker, many units) ──
// The SAB/Atomics control-block handshake is private to this module; only the
// high-level offload API is public.
export {
  runOnWorker, runWorkerRuntime,
  type WorkerLike, type WorkerStepper, type WorkerSetup, type WorkerMsg, type Subscribe,
} from "./workerRuntime.js";

// ── Jobs a worker runs a batch at a time, over messages (one worker, many jobs) ──
export { startJob, runJobs, type WorkerJob, type WorkerListener, type JobSetup } from "./workerJobs.js";

// ── Worker pool + the `thread` node (run resolver steps on another thread) ──
// The pool itself (lazy-per-key + idle reaping) is internal: runOnWorker and
// WorkerNode ride on it, and nothing outside core drives it directly. Only the
// worker shape a host must supply is public — the env worker constructor is
// passed to `new WorkerNode(makeWorker)` in the client/server entry.
export { type TaskWorkerLike } from "./workerPool.js";
export { WorkerNode } from "./nodes/Worker.js";
