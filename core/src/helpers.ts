/**
 * Check if a value is a plain object (not array, null, etc.)
 */
export function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Split a dot-path into its segments, memoized.
 *
 * `getNestedValue` / `Node.setContextValue` run this on the hottest string in
 * the engine, every `{ "$var": ... }` lookup. Paths come from static templates so their cardinality is
 * bounded; the cap only guards against dynamically built paths. When full we
 * evict the oldest entry (FIFO, via Map insertion order) so a working set a
 * little over the cap degrades gracefully instead of flushing wholesale. We do
 * NOT reorder on hit, so the lookup stays a single `Map.get`.
 *
 * The returned array is shared across calls, so it is frozen: a caller that
 * mutates it throws instead of corrupting path reads everywhere else.
 */
const _pathCache = new Map<string, readonly string[]>();
const PATH_CACHE_MAX = 500;

export function splitPath(path: string): readonly string[] {
  let parts = _pathCache.get(path);
  if (parts) return parts;
  parts = Object.freeze(path.split("."));
  // size >= MAX guarantees at least one entry, so the oldest key is non-null.
  if (_pathCache.size >= PATH_CACHE_MAX) _pathCache.delete(_pathCache.keys().next().value!);
  _pathCache.set(path, parts);
  return parts;
}

/**
 * Deep-freeze the plain data in `value`: arrays, and objects whose prototype is
 * `Object.prototype` or `null`. Anything else (a `Map`, a `Date`, a typed array,
 * a class instance, a function) is left as it is, with what it holds. Each
 * object is frozen before its contents, so a cycle ends at the frozen one.
 */
export function freezeData<T>(value: T): T {
  if (typeof value !== "object" || value === null || Object.isFrozen(value)) return value;
  if (Array.isArray(value)) {
    Object.freeze(value);
    for (let i = 0; i < value.length; i++) freezeData(value[i]);
    return value;
  }
  const proto = Object.getPrototypeOf(value);
  if (!isObject(value) || (proto !== Object.prototype && proto !== null)) return value;
  Object.freeze(value);
  const keys = Object.keys(value);
  for (let i = 0; i < keys.length; i++) freezeData(value[keys[i]]);
  return value;
}

/**
 * The keys that lead from an object to its prototype, or to its constructor's,
 * instead of to its data. Through one, a path would reach the scope above a
 * boundary, or the prototype every object shares, so no path or binding may
 * name them: a read finds nothing there, and a write or a binding throws.
 */
const PROTOTYPE_KEYS: ReadonlySet<string> = new Set(["__proto__", "constructor", "prototype"]);

export function isPrototypeKey(key: string): boolean {
  return PROTOTYPE_KEYS.has(key);
}

/**
 * Sets `key` as an own property even when it is `__proto__`, which plain
 * assignment would treat as the prototype. Data can hold that key (JSON parses
 * it as an own key), so an op building an object from data sets keys with this.
 */
export function setOwn(target: Record<string, unknown>, key: string, value: unknown): void {
  if (key === "__proto__") Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true });
  else target[key] = value;
}

/** A URL path's segments as the router splits them: empty ones dropped, so `/a/` is `/a`. */
export function splitSegments(pathname: string): string[] {
  return pathname.split("/").filter(Boolean);
}

/** The router's segment matching: a literal matches itself, `*` any one
 *  segment, `**` one or more. So `/**` does not match `/` itself. */
export function matchesSegments(pattern: string[], path: string[]): boolean {
  for (let i = 0; i < pattern.length; i++) {
    if (pattern[i] === "**") return path.length > i;
    if (i >= path.length || (pattern[i] !== "*" && pattern[i] !== path[i])) return false;
  }
  return pattern.length === path.length;
}

/**
 * Deep get a value from an object using dot notation
 * e.g., getNestedValue(obj, 'user.profile.name')
 */
export function getNestedValue(obj: unknown, path: string): unknown {
  if (!path) return obj;

  const keys = splitPath(path);
  let current: unknown = obj;

  for (const key of keys) {
    if (current === null || current === undefined || isPrototypeKey(key)) {
      return undefined;
    }
    if (isObject(current) || Array.isArray(current)) {
      current = (current as Record<string, unknown>)[key];
    } else {
      return undefined;
    }
  }

  return current;
}

/**
 * Escape HTML entities to prevent XSS
 */
const HTML_ENTITIES: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};
// `/g` const: only ever used with String.replace (which resets lastIndex).
// Do not call .test()/.exec() on it — those would advance lastIndex.
const HTML_ESCAPE_RE = /[&<>"']/g;
/** The same characters, to test for: without `g`, so `test` keeps no state between calls. */
const HTML_SPECIAL = /[&<>"']/;

/** `str` with its HTML special characters escaped. Most text has none, and testing for them first costs less than a replace that finds nothing. */
export function escapeHtml(str: string): string {
  return HTML_SPECIAL.test(str) ? str.replace(HTML_ESCAPE_RE, (char) => HTML_ENTITIES[char] || char) : str;
}

/**
 * Markup, as `$tag` and `$html` make it. Where a string is text, escaped when it
 * renders, this renders as written. It reads as its markup wherever a string is
 * taken: string ops, JSON, a response body.
 */
export class Html {
  constructor(readonly markup: string) {}
  toString(): string {
    return this.markup;
  }
  toJSON(): string {
    return this.markup;
  }
}

/** `value` as markup: `Html` as written, a string escaped, a number or boolean as
 *  text, an array item by item, and anything else (missing, an object) as nothing. */
export function toMarkup(value: unknown): string {
  if (value instanceof Html) return value.markup;
  if (typeof value === "string") return escapeHtml(value);
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (Array.isArray(value)) return value.map(toMarkup).join("");
  return "";
}

/** Attributes, and DOM properties by the same name, whose value is a URL a browser follows or loads. */
const URL_ATTRIBUTES = new Set(["href", "src", "action", "formaction", "xlink:href", "poster", "cite", "data", "background"]);
/** What a browser skips while reading a URL's scheme: leading spaces and control characters, and a tab or newline anywhere. */
const URL_LEADING = /^[\u0000- ]+/;
const URL_TAB_OR_NEWLINE = /[\t\n\r]/g;
const SCRIPT_URL = /^(?:javascript|vbscript):/i;
/** What a script URL is written as instead. */
export const BLOCKED_URL = "about:blank#blocked";

/** Whether `name` is an attribute whose value is a URL, which `safeAttr` refuses a script URL in. */
export function isUrlAttribute(name: string): boolean {
  return URL_ATTRIBUTES.has(name.toLowerCase());
}

/**
 * `value` as the attribute (or DOM property) `name` may take it from data. A
 * `srcdoc` is a document, so it takes a value as content does: `Html` as markup,
 * a string as text. One that takes a URL refuses a `javascript:` or `vbscript:`
 * URL, its scheme read as a browser reads it, so a stored link cannot run script:
 * it is `BLOCKED_URL` instead, and `warn` hears which attribute held it. A value
 * neither applies to is returned as it is.
 */
export function safeAttr(name: string, value: unknown, warn: (message: string) => void): unknown {
  const lower = name.toLowerCase();
  if (lower === "srcdoc") return toMarkup(value);
  if (!URL_ATTRIBUTES.has(lower) || (typeof value !== "string" && !(value instanceof Html))) return value;
  if (!SCRIPT_URL.test(String(value).replace(URL_LEADING, "").replace(URL_TAB_OR_NEWLINE, ""))) return value;
  warn(`"${name}" held a script URL, written as ${BLOCKED_URL}`);
  return BLOCKED_URL;
}

// Escape a JSON string for safe embedding inside a <script> element. The HTML
// tokenizer ends a <script> at a literal "</script>" regardless of the script's
// `type`, so any "<" in a serialized value could break out (or inject markup).
// These characters never appear in JSON structure — only inside string values —
// so replacing them with their \uXXXX JSON escapes is lossless: a JSON parser
// decodes them back to the originals. U+2028/U+2029 are valid in JSON but are
// line terminators that break inline scripts, so they are escaped too. This is
// the same set used by battle-tested serializers (e.g. Next.js, serialize-js).
// Built via RegExp/charCode so the invisible U+2028/U+2029 chars never appear
// literally in this source. `/g` is only used with String.replace (resets lastIndex).
const SCRIPT_JSON_RE = new RegExp("[<>&\\u2028\\u2029]", "g");

export function escapeScriptJson(json: string): string {
  return json.replace(SCRIPT_JSON_RE, (char) => {
    switch (char.charCodeAt(0)) {
      case 0x3c:
        return "\\u003c";
      case 0x3e:
        return "\\u003e";
      case 0x26:
        return "\\u0026";
      case 0x2028:
        return "\\u2028";
      default:
        return "\\u2029";
    }
  });
}

const ALPHANUMERIC ="ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";

/**
 * A random string of `length` characters drawn from `chars` (letters and digits
 * by default), from the platform's crypto source (Web Crypto, in Node, browsers
 * and workers alike), so it can name a secret such as an OAuth `state`. `chars`
 * holds 1 to 256 characters, since each is drawn with one byte.
 */
export function randomString(length: number = 32, chars: string = ALPHANUMERIC): string {
  const alphabet = [...chars];
  if (alphabet.length === 0 || alphabet.length > 256) {
    throw new Error(`randomString draws from 1 to 256 characters, got ${alphabet.length}`);
  }
  // A byte has 256 values, which most alphabets do not divide (62 does not):
  // the bytes past the last whole multiple are drawn again, so every character
  // is equally likely.
  const limit = 256 - (256 % alphabet.length);
  let result = "";
  let count = 0;
  while (count < length) {
    for (const byte of crypto.getRandomValues(new Uint8Array(length - count))) {
      if (byte < limit) { result += alphabet[byte % alphabet.length]; count++; }
    }
  }
  return result;
}

/**
 * Sleep for a specified number of milliseconds
 */
export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Walk a value collecting the transferable objects inside it (ArrayBuffer,
 * ImageBitmap, and ReadableStream, which cannot be cloned at all) for a
 * `postMessage` transfer list, so heavy buffers move zero-copy instead of being
 * cloned and a stream reaches the other side still readable. The
 * source buffers DETACH on send (the sender can no longer read them) — a
 * hand-off, which is what asset decode wants. A typed array contributes its
 * `.buffer`. Cycles are guarded with a seen-set. Used symmetrically: the worker
 * node scans the outgoing `params`, the worker entry scans the returned result.
 */
export function collectTransferables(value: unknown): Transferable[] {
  const out: Transferable[] = [];
  const seen = new Set<unknown>();
  const walk = (v: unknown): void => {
    if (v === null || typeof v !== "object") return;
    if (seen.has(v)) return;
    seen.add(v);
    if (v instanceof ArrayBuffer) { out.push(v); return; }
    if (typeof ImageBitmap !== "undefined" && v instanceof ImageBitmap) { out.push(v); return; }
    if (typeof ReadableStream !== "undefined" && v instanceof ReadableStream) { out.push(v); return; }
    if (ArrayBuffer.isView(v)) { out.push((v as ArrayBufferView).buffer as ArrayBuffer); return; }
    if (Array.isArray(v)) { for (const item of v) walk(item); return; }
    for (const key in v) {
      if (Object.prototype.hasOwnProperty.call(v, key)) walk((v as Record<string, unknown>)[key]);
    }
  };
  walk(value);
  return out;
}


/**
 * True if the object has at least one own enumerable key — an allocation-free
 * `Object.keys(obj).length > 0`. The hasOwnProperty guard keeps the same
 * semantics as `Object.keys` (inherited enumerable props don't count), and the
 * loop early-exits on the first own key.
 */
export function hasAnyKey(obj: object): boolean {
  for (const key in obj) {
    if (Object.prototype.hasOwnProperty.call(obj, key)) return true;
  }
  return false;
}

// ── Value coercion ───────────────────────────────────────────────────────────
//
// The rules every node input is read through. Free functions rather than methods
// on Node because none of them touch a node: they are pure, and a node's
// module-scope helpers need them just as much as its handlers do.

/** Coerce to string. Objects and arrays serialize as JSON; null/undefined are "".
 *  A Date (what MySQL and Postgres drivers give for a date column) is its ISO
 *  8601 text, not JSON's quoted copy of it, so it reads back with `$dateParse`. */
export function toStringValue(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (value instanceof Html) return value.markup;
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? "" : value.toISOString();
  return JSON.stringify(value);
}

/** Each item of `list` as text (`toStringValue`). A loop, as `Array.from` with a mapping function costs many times more. */
export function toStrings(list: ArrayLike<unknown>): string[] {
  const out = new Array<string>(list.length);
  for (let i = 0; i < list.length; i++) out[i] = toStringValue(list[i]);
  return out;
}

/** Each item of `list` as a number (`toNumberValue`): the list itself when every
 *  item already is one, read in place, else a copy with each converted. */
export function toNumberList(list: readonly unknown[]): readonly number[] {
  return allNumbers(list) ? list : list.map(toNumberValue);
}

function allNumbers(list: readonly unknown[]): list is readonly number[] {
  for (let i = 0; i < list.length; i++) if (typeof list[i] !== "number") return false;
  return true;
}

/** Coerce to number. Unparseable input is 0 rather than NaN, so arithmetic on a
 *  missing variable yields a number instead of poisoning the whole expression.
 *  A Date is its Unix-ms instant, the timestamp the date ops take. */
export function toNumberValue(value: unknown): number {
  if (typeof value === "number") return value;
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? 0 : value.getTime();
  if (typeof value === "string") {
    const num = parseFloat(value);
    return isNaN(num) ? 0 : num;
  }
  if (typeof value === "boolean") return value ? 1 : 0;
  return 0;
}

/**
 * Coerce to boolean. Differs from JS truthiness where a template author would
 * expect it to: `"0"` and `"false"` are falsy (they arrive from query strings and
 * attributes), and an empty array or plain object is falsy. Any other object (a
 * stream, a Date, a blob, a DOM node) is a value, not data, and is truthy.
 */
export function toBooleanValue(value: unknown): boolean {
  if (typeof value === "boolean") return value;
  if (typeof value === "number") return value !== 0;
  if (typeof value === "string") {
    return value !== "" && value !== "0" && value.toLowerCase() !== "false";
  }
  if (Array.isArray(value) || isNumberArray(value)) return value.length > 0;
  if (isObject(value)) {
    const proto = Object.getPrototypeOf(value);
    return (proto !== Object.prototype && proto !== null) || hasAnyKey(value);
  }
  return value !== null && value !== undefined;
}

/** A typed array of numbers, such as a clip's samples, an image's pixels or
 *  bytes: held as the platform gives it, not as an array of numbers. */
export type NumberArray =
  | Int8Array | Uint8Array | Uint8ClampedArray | Int16Array | Uint16Array
  | Int32Array | Uint32Array | Float32Array | Float64Array;

export function isNumberArray(value: unknown): value is NumberArray {
  return ArrayBuffer.isView(value) && !(value instanceof DataView)
    && !(value instanceof BigInt64Array) && !(value instanceof BigUint64Array);
}

/** Coerce to array. Wraps a lone value; null/undefined become empty. A typed
 *  array is its numbers, copied out: the ops that read one in place check for
 *  it first. */
export function toArrayValue(value: unknown): unknown[] {
  if (Array.isArray(value)) return value;
  if (value === null || value === undefined) return [];
  if (isNumberArray(value)) return Array.from(value);
  return [value];
}

