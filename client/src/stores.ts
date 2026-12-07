// Named stores: IndexedDB databases, one a store, `jexs:<name>`, each holding one
// object store of values under the keys a template gives them, and the indexes
// its queries have needed. An index is added by opening the database a version
// higher, which every other connection, closing itself when asked, lets happen.

import { describe } from "./values.js";

const VALUES = "values";

/** An index a query reads: over the fields it names, those it matches exactly
 *  first, by name, then the one it takes a range of. Named after them. One for
 *  `has` holds each item of a field that is a list (`multiEntry`). */
export interface StoreIndex { name: string; keyPath: string | string[]; multiEntry?: boolean }

/** A query: the index it reads, the range of that index that matches, and the
 *  key a value has in that index (undefined when the index leaves it out), to
 *  place a value in the order, and to match it in a store read whole, as
 *  localStorage is. */
export interface StoreQuery {
  index: StoreIndex;
  range: IDBKeyRange;
  indexKey: (value: unknown) => unknown;
}

/** A value with its key, as `$storage` `entries` gives them. */
export interface StoreEntry { key: string; value: unknown }

/** How much of what a read finds to give: at most `limit`, the other way with
 *  `reverse`, and only what comes after the entry placed at `after`: `at` in
 *  the order (its key in the index, or its own key without one), then `key`. */
export interface Paging { limit?: number; reverse: boolean; after?: { at: IDBValidKey; key: string } }

const opened = new Map<string, Promise<IDBDatabase>>();
const live = new Map<string, IDBDatabase>();

/** Open the database of store `name`: as it is, or at `version`, adding
 *  `index`; made with its object store on first use. */
function openStore(name: string, version?: number, index?: StoreIndex): Promise<IDBDatabase> {
  const made = new Promise<IDBDatabase>((resolve, reject) => {
    const req = version === undefined ? indexedDB.open(`jexs:${name}`) : indexedDB.open(`jexs:${name}`, version);
    req.onupgradeneeded = () => {
      const db = req.result;
      const values = db.objectStoreNames.contains(VALUES) ? req.transaction?.objectStore(VALUES) : db.createObjectStore(VALUES);
      if (index && values && !values.indexNames.contains(index.name)) values.createIndex(index.name, index.keyPath, { multiEntry: index.multiEntry ?? false });
    };
    req.onsuccess = () => {
      const db = req.result;
      // Upgraded or deleted from another tab, it lets that happen and is opened
      // afresh on the next op.
      db.onversionchange = () => { db.close(); forget(name, db); };
      db.onclose = () => forget(name, db);
      live.set(name, db);
      resolve(db);
    };
    req.onerror = () => reject(req.error);
  });
  opened.set(name, made);
  made.catch(() => { if (opened.get(name) === made) opened.delete(name); });
  return made;
}

function current(name: string): Promise<IDBDatabase> {
  return opened.get(name) ?? openStore(name);
}

function forget(name: string, db: IDBDatabase): void {
  if (live.get(name) !== db) return;
  live.delete(name);
  opened.delete(name);
}

function isNamed(err: unknown, name: string): boolean {
  return typeof err === "object" && err !== null && "name" in err && err.name === name;
}

/** The database of store `name`, with `index` added if it hasn't it yet. Another
 *  tab may take the next version first, adding an index of its own, so after a
 *  version taken the index is looked for again. */
async function withIndex(name: string, index: StoreIndex): Promise<IDBDatabase> {
  for (let tries = 0; tries < 5; tries++) {
    const db = await current(name);
    if (db.transaction(VALUES).objectStore(VALUES).indexNames.contains(index.name)) return db;
    db.close();
    forget(name, db);
    try {
      return await openStore(name, db.version + 1, index);
    } catch (err) {
      if (!isNamed(err, "VersionError")) throw err;
    }
  }
  throw new Error(`couldn't add an index on ${index.name}, as other tabs kept upgrading it`);
}

/**
 * Run `work` on store `name` in one transaction, through `index` when given
 * (added if missing), and give what the function it returns reads once the
 * transaction is done: a write counts once committed. A connection closed
 * meanwhile, as another tab's upgrade closes it, is opened again for one more try.
 */
export function useStore<T>(op: string, name: string, mode: IDBTransactionMode, work: (values: IDBObjectStore) => () => T, index?: StoreIndex): Promise<T> {
  const connect = () => index ? withIndex(name, index) : current(name);
  const run = (db: IDBDatabase) => new Promise<T>((resolve, reject) => {
    const tx = db.transaction(VALUES, mode);
    const result = work(tx.objectStore(VALUES));
    tx.oncomplete = () => resolve(result());
    tx.onerror = tx.onabort = () => reject(tx.error);
  });
  return connect()
    .then(db => run(db).catch((err: unknown) => {
      if (!isNamed(err, "InvalidStateError")) throw err;
      forget(name, db);
      return connect().then(run);
    }))
    .catch((err: unknown) => {
      const why = err instanceof Error ? err.message : String(err);
      throw new Error(`$${op}: the "${name}" store failed: ${why}`, { cause: err });
    });
}

/** The keys that start with `prefix`, as a range: from it, up to it with its
 *  last character one higher. None for no prefix, which is every key. */
export function prefixRange(prefix: string): IDBKeyRange | undefined {
  if (prefix === "") return undefined;
  const last = prefix.charCodeAt(prefix.length - 1);
  // U+FFFF is a noncharacter, which no key should end a prefix with; there is
  // no character one higher to end the range at.
  if (last === 0xffff) throw new Error("$storage: a `prefix` can't end in U+FFFF");
  return IDBKeyRange.bound(prefix, prefix.slice(0, -1) + String.fromCharCode(last + 1), false, true);
}

// ── Queries ─────────────────────────────────────────────────────────────────

/** Whether a key given to an op is a query: an object of fields, not a key. */
export function isQuery(key: unknown): key is Record<string, unknown> {
  return typeof key === "object" && key !== null && Object.getPrototypeOf(key) === Object.prototype;
}

// A field is a name, or a dotted path into nested objects, as an index's key path is.
const FIELD = /^[A-Za-z_$][\w$]*(\.[A-Za-z_$][\w$]*)*$/;
const RANGE_WORDS = ["min", "max", "above", "below"];

/** What IndexedDB keeps in an index and compares: numbers, text, dates, bytes and lists of them. */
export function isKey(value: unknown): value is IDBValidKey {
  if (typeof value === "number") return !Number.isNaN(value);
  if (typeof value === "string") return true;
  if (value instanceof Date) return !Number.isNaN(value.getTime());
  if (Array.isArray(value)) return value.every(isKey);
  return value instanceof ArrayBuffer || ArrayBuffer.isView(value);
}

function checkLookup(op: string, field: string, value: unknown): void {
  if (isKey(value)) return;
  const hint = typeof value === "boolean" ? ": true and false aren't kept in an index, so keep the field as 0 and 1, or as text" : "";
  throw new Error(`$${op}: \`${field}\` is looked up by a number, text, a date or a list of them, not ${describe(value)}${hint}`);
}

/** The field at `path` (`meta.kind`) of `value`, as an index reads it. */
function fieldAt(value: unknown, path: string): unknown {
  let at = value;
  for (const part of path.split(".")) {
    if (typeof at !== "object" || at === null) return undefined;
    at = Reflect.get(at, part);
  }
  return at;
}

/**
 * The query `where` as an index and a range of it: each field matching a value,
 * and one at most within a range, given as `{ min, max, above, below }`. The
 * index covers the matched fields first, by name, then the ranged one, so every
 * query of one shape reads one index. A field that is a list is looked in with
 * `{ has: item }`, alone in its query, through an index of each item.
 */
export function compileQuery(op: string, where: Record<string, unknown>): StoreQuery {
  const fields = Object.keys(where);
  if (fields.length === 0) throw new Error(`$${op}: a query names a field to look up by, such as { "project": "song-1" }`);
  const equal: string[] = [];
  let ranged: { field: string; spec: Record<string, unknown> } | undefined;
  for (const field of fields) {
    if (!FIELD.test(field)) throw new Error(`$${op}: \`${field}\` isn't a field to look up by: a name such as project, or a path such as meta.kind`);
    const value = where[field];
    if (isQuery(value) && "has" in value) {
      if (Object.keys(value).length > 1) throw new Error(`$${op}: \`${field}\` takes \`has\` alone, not with a range`);
      if (fields.length > 1) throw new Error(`$${op}: \`has\` looks in one field alone, not with \`${fields.find(f => f !== field)}\`: $filter what it finds for the rest`);
      const item = value.has;
      checkLookup(op, field, item);
      // The index of each item holds a value under the item when its field is a
      // list holding it, or is it.
      const isItem = (v: unknown) => isKey(v) && indexedDB.cmp(v, item) === 0;
      const indexKey = (v: unknown) => {
        const at = fieldAt(v, field);
        return (Array.isArray(at) ? at.some(isItem) : isItem(at)) ? item : undefined;
      };
      return { index: { name: `${field}[]`, keyPath: field, multiEntry: true }, range: IDBKeyRange.only(item), indexKey };
    }
    if (isQuery(value)) {
      if (ranged) throw new Error(`$${op}: a query takes a range of one field, not of \`${ranged.field}\` and \`${field}\`: $filter what it finds for the other`);
      ranged = { field, spec: value };
    } else {
      checkLookup(op, field, value);
      equal.push(field);
    }
  }
  equal.sort();
  const path = ranged ? [...equal, ranged.field] : equal;
  const index = { name: path.join(","), keyPath: path.length === 1 ? path[0] : path };
  const indexKey = path.length === 1 ? (value: unknown) => fieldAt(value, path[0]) : (value: unknown) => path.map(p => fieldAt(value, p));
  const matched = equal.map(field => where[field]);
  if (!ranged) return { index, range: IDBKeyRange.only(path.length === 1 ? matched[0] : matched), indexKey };

  const { field, spec } = ranged;
  const words = Object.keys(spec);
  const unknown = words.find(w => !RANGE_WORDS.includes(w));
  if (words.length === 0 || unknown !== undefined) {
    throw new Error(`$${op}: \`${field}\` takes a value, or a range of \`min\`, \`max\`, \`above\` and \`below\`${unknown === undefined ? "" : `, not \`${unknown}\``}`);
  }
  if (spec.min !== undefined && spec.above !== undefined) throw new Error(`$${op}: \`${field}\` takes \`min\` or \`above\`, not both`);
  if (spec.max !== undefined && spec.below !== undefined) throw new Error(`$${op}: \`${field}\` takes \`max\` or \`below\`, not both`);
  const low = spec.above ?? spec.min;
  const high = spec.below ?? spec.max;
  if (low !== undefined) checkLookup(op, field, low);
  if (high !== undefined) checkLookup(op, field, high);
  const lowOpen = spec.above !== undefined;
  const highOpen = spec.below !== undefined;
  // With matched fields, the range is within their values, from the lowest key
  // there is (-Infinity) to below the lowest list (`[]`), which every other key
  // sorts before.
  const range = equal.length > 0 ? IDBKeyRange.bound([...matched, low ?? -Infinity], [...matched, high ?? []], low !== undefined && lowOpen, high === undefined || highOpen)
    : low !== undefined && high !== undefined ? IDBKeyRange.bound(low, high, lowOpen, highOpen)
    : low !== undefined ? IDBKeyRange.lowerBound(low, lowOpen)
    : IDBKeyRange.upperBound(high, highOpen);
  return { index, range, indexKey };
}

/**
 * From every entry of a store read whole, as localStorage is: those `query`
 * finds (all without one), in its order and then the keys' (the keys' alone
 * without one), the other way with `reverse`, after the entry `after`, at most
 * `limit`. The same as a named store gives through its index.
 */
export function selectEntries(all: StoreEntry[], query: StoreQuery | undefined, { limit, reverse, after }: Paging): StoreEntry[] {
  const placed: { at: IDBValidKey; key: string; entry: StoreEntry }[] = [];
  for (const entry of all) {
    const at = query ? query.indexKey(entry.value) : entry.key;
    if (isKey(at) && (!query || query.range.includes(at))) placed.push({ at, key: entry.key, entry });
  }
  const sign = reverse ? -1 : 1;
  const order = (a: { at: IDBValidKey; key: string }, b: { at: IDBValidKey; key: string }) =>
    (indexedDB.cmp(a.at, b.at) || indexedDB.cmp(a.key, b.key)) * sign;
  placed.sort(order);
  let first = 0;
  if (after) {
    const next = placed.findIndex(p => order(p, after) > 0);
    first = next < 0 ? placed.length : next;
  }
  return placed.slice(first, limit === undefined ? undefined : first + limit).map(p => p.entry);
}

/**
 * The keys or entries `source` holds in `range` (all when undefined), in its
 * order or with `reverse` the other way, after the entry placed at `after` when
 * given, at most `limit` of them. `source` is the store, or the index a query reads.
 */
export function readMatches(source: IDBObjectStore | IDBIndex, range: IDBKeyRange | undefined, take: "keys" | "entries", { limit, reverse, after }: Paging): () => unknown[] {
  // From the start, in order, one request reads the keys.
  if (take === "keys" && !reverse && !after) {
    const req = source.getAllKeys(range, limit);
    return () => req.result.map(String);
  }
  const found: unknown[] = [];
  const sign = reverse ? -1 : 1;
  // Keys alone are walked with a key cursor, which reads no values.
  const req = take === "keys" ? source.openKeyCursor(range, reverse ? "prev" : "next") : source.openCursor(range, reverse ? "prev" : "next");
  req.onsuccess = () => {
    const cursor = req.result;
    if (!cursor) return;
    if (after) {
      // Where the cursor is against the entry to start after, in its direction:
      // before it, it jumps there; on it, it steps past.
      const at = (indexedDB.cmp(cursor.key, after.at) || indexedDB.cmp(cursor.primaryKey, after.key)) * sign;
      if (at < 0) {
        if (source instanceof IDBIndex) cursor.continuePrimaryKey(after.at, after.key);
        else cursor.continue(after.at);
        return;
      }
      if (at === 0) {
        cursor.continue();
        return;
      }
    }
    const key = String(cursor.primaryKey);
    found.push(take === "keys" ? key : { key, value: "value" in cursor ? cursor.value : undefined });
    if (limit === undefined || found.length < limit) cursor.continue();
  };
  return () => found;
}
