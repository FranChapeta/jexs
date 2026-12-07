import { Node, Context, NodeValue } from "@jexs/core";
import { resolveAll } from "@jexs/core";
import type { JexsNodeSchema, JexsPropertySchema } from "@jexs/core";
import { describe, checkFlag, checkOptionalNumber } from "../values.js";
import { compileQuery, useStore, isKey, isQuery, prefixRange, readMatches, selectEntries, type Paging, type StoreEntry, type StoreQuery } from "../stores.js";

function pickStore(useSession: unknown): Storage {
  return useSession ? window.sessionStorage : window.localStorage;
}

/** The `store` sibling: a store's name, or undefined for `localStorage`. */
function checkStore(op: string, raw: unknown, session: unknown): string | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== "string" || raw === "") throw new Error(`$${op}: \`store\` is a store's name, not ${describe(raw)}`);
  if (session) throw new Error(`$${op}: \`store\` names a store kept for good, and \`session\` one kept for the tab: one or the other`);
  return raw;
}

/** The key a keyed op acts on: text, or a number kept as its text, so `3` and
 *  `"3"`, as an input gives it, are one key. A query is a selection, which
 *  `$storage` takes in `where`; anything else, such as a variable left
 *  undefined, throws rather than becoming the key "undefined". */
function checkKey(op: string, raw: unknown): string {
  if (typeof raw === "string") return raw;
  if (typeof raw === "number" && Number.isFinite(raw)) return String(raw);
  if (isQuery(raw)) throw new Error(`$${op} takes a key; to find values by their fields, \`$storage\` takes a query in \`where\``);
  throw new Error(`$${op} takes a key, text or a number, not ${describe(raw)}`);
}

const BULK_OPS = ["delete", "keys", "entries", "count", "usage", "persist"] as const;
type BulkOp = typeof BULK_OPS[number];

/**
 * How much of the list `op` gives: at most `limit`, in the other order with
 * `reverse`, and with `after` (the last entry of the page before, as `entries`
 * gives it) what comes after it, placed by its key in `query`'s order.
 */
function checkPaging(op: BulkOp, query: StoreQuery | undefined, raw: { limit: unknown; reverse: unknown; after: unknown }): Paging {
  const given = Object.entries(raw).filter(([, value]) => value !== undefined).map(([name]) => `\`${name}\``);
  if (given.length > 0 && (op === "delete" || op === "count")) throw new Error(`$storage: ${given.join(" and ")} ${given.length > 1 ? "page" : "pages"} a list, which \`${op}\` doesn't give`);
  let after: Paging["after"];
  if (raw.after !== undefined) {
    if (op !== "entries") throw new Error("$storage: `after` takes the last entry of a page, which `entries` gives with its key");
    const at = isQuery(raw.after) ? (query ? query.indexKey(raw.after.value) : raw.after.key) : undefined;
    if (!isQuery(raw.after) || typeof raw.after.key !== "string" || !isKey(at)) {
      throw new Error(`$storage: \`after\` is the last entry of the page before, \`{ key, value }\` as \`entries\` gave it, not ${describe(raw.after)}`);
    }
    after = { at, key: raw.after.key };
  }
  return {
    limit: checkOptionalNumber("storage", "limit", raw.limit, { min: 1, integer: true }),
    reverse: raw.reverse === undefined ? false : checkFlag("storage", "reverse", raw.reverse),
    after,
  };
}

/** Whether `value` is data JSON holds as it is: text, finite numbers, true and
 *  false, null, and lists and plain objects of them (a field left undefined is
 *  left out, as missing). */
function isJsonData(value: unknown): boolean {
  if (value === null || typeof value === "string" || typeof value === "boolean") return true;
  if (typeof value === "number") return Number.isFinite(value);
  if (Array.isArray(value)) return value.every(isJsonData);
  if (typeof value !== "object") return false;
  const proto = Object.getPrototypeOf(value);
  return (proto === Object.prototype || proto === null) && Object.values(value).every(v => v === undefined || isJsonData(v));
}

/** The value `$storageSet` wrote under `key` as JSON, or undefined for none. */
function decode(op: string, key: string, raw: string | null): unknown {
  if (raw === null) return undefined;
  try {
    return JSON.parse(raw);
  } catch (err) {
    throw new Error(`$${op}: the value under ${JSON.stringify(key)} isn't JSON, so $storageSet didn't write it`, { cause: err });
  }
}

export class StorageNode extends Node {
  static schema: JexsNodeSchema = {
    storageGet: {
      type: ["string", "number"],
      markdownDescription: "Reads a value from `localStorage` (or `sessionStorage` if `session: true`), as `$storageSet` wrote it, of the type it was written as, or undefined if the key is absent. From a named `store`, a promise of it. To find values by their fields, `$storage` takes a query in `where`.",
      examples: [
        "{ \"$storageGet\": \"username\" }",
        "{ \"$storageGet\": \"cart\", \"session\": true }",
        "{ \"$storageGet\": \"take-3\", \"store\": \"sounds\" }",
      ],
    },
    storageSet: {
      type: ["string", "number"],
      markdownDescription: "Writes the `value` sibling under the given key. localStorage keeps data, text, numbers, true and false, null, and lists and objects of them, and reads each back as the type it was written as; anything else throws. A named `store` keeps any value as it is, a Blob or file included.",
      outputDescription: "The stored value; from a named `store`, a promise of it, once kept.",
      examples: [
        "{ \"$storageSet\": \"username\", \"value\": \"Alice\" }",
        "{ \"$storageSet\": \"prefs\", \"value\": { \"theme\": \"dark\" } }",
        "{ \"$storageSet\": \"take-3\", \"value\": { \"$audioEncode\": { \"$var\": \"take\" }, \"bits\": 32 }, \"store\": \"sounds\" }",
      ],
      siblings: {
        value: { required: true, description: "The value to store: data for localStorage, and for a named `store` data, Blobs, files and typed arrays too." },
      },
    },
    storageDelete: {
      type: ["string", "number"],
      output: "boolean",
      markdownDescription: "Removes the entry under the given key. To remove those `prefix` or a query selects, `$storage: \"delete\"` does.",
      outputDescription: "`true` if the key existed and was removed, otherwise `false`.",
      examples: [
        "{ \"$storageDelete\": \"username\" }",
      ],
    },
    storageHas: {
      type: ["string", "number"],
      output: "boolean",
      markdownDescription: "Checks whether the given key is present. To count what `prefix` or a query selects, `$storage: \"count\"` does.",
      outputDescription: "`true` if the key is present, even holding null, otherwise `false`.",
      examples: [
        "{ \"$storageHas\": \"username\" }",
      ],
    },
    storage: {
      type: "string",
      enum: [...BULK_OPS],
      markdownDescription: "Works on a selection of a store (the value is what to do): all of it, the keys starting with `prefix`, or the values a query in `where` finds.\n\nA query finds values by their fields: `{ \"project\": \"song-1\", \"kind\": \"take\" }`, each field equal to its value, and one of them at most within a range, `{ \"saved\": { \"min\": 1700000000000 } }` (`min` and `max` include the bound, `above` and `below` don't). A field that is a list is looked in with `has`, alone in its query: `{ \"tags\": { \"has\": \"drums\" } }`. What it finds comes in the order of the ranged field, then of the keys. Values are objects holding the fields; one without a field, or with true or false in it, isn't found by a query on it, and a query looks up numbers, text and dates. In a named `store`, the first query of a shape makes it ready to answer it, reading every value once, and the next are quick; localStorage, which is small, is read whole for each.\n\n`keys` and `entries` give a page at a time with `limit`, `reverse` and `after`.",
      examples: [
        "{ \"$storage\": \"keys\" }",
        "{ \"$storage\": \"delete\", \"session\": true }",
        "{ \"$storage\": \"keys\", \"store\": \"projects\" }",
        "{ \"$storage\": \"delete\", \"store\": \"sounds\", \"prefix\": \"song-1/\" }",
        "{ \"$storage\": \"entries\", \"store\": \"sounds\", \"where\": { \"project\": { \"$var\": \"projectId\" }, \"kind\": \"take\" } }",
        "{ \"$storage\": \"entries\", \"store\": \"messages\", \"where\": { \"chat\": \"a\", \"sent\": { \"min\": 0 } }, \"reverse\": true, \"limit\": 20, \"after\": { \"$var\": \"lastSeen\" } }",
        "{ \"$storage\": \"count\", \"store\": \"sounds\", \"where\": { \"tags\": { \"has\": \"drums\" } } }",
        "{ \"$storage\": \"usage\" }",
        "{ \"$storage\": \"persist\", \"$as\": \"kept\" }",
      ],
      siblings: {
        prefix: { type: "string", description: "Selects the keys that start with it, such as `\"song-1/\"` for one song's sounds kept as `song-1/<sound>`. A named store reads just those, in key order." },
        where: { type: "object", description: "Selects the values a query finds, `{ field: value }`, in its order." },
        limit: { type: "number", description: "With `keys` or `entries`, at most this many." },
        reverse: { type: "boolean", description: "With `keys` or `entries`, in the other order." },
        after: { type: "object", description: "With `entries`, the last entry of the page before, as it gave it: the page goes on from there, whatever was added or deleted since." },
      },
      variants: {
        keys: { output: { type: "array", items: { type: "string" } }, markdownDescription: "Gives the keys of the selection, in key order or the query's." },
        entries: { output: { type: "array", items: { type: "object", properties: { key: { type: "string" }, value: {} } } }, markdownDescription: "Gives the entries of the selection, each `{ key, value }`, in the order `keys` has. With `limit`, a page of them, and the next page with the last of it in `after`. Just the values are `$pluck` of `value`." },
        count: { output: "number", markdownDescription: "Gives how many entries the selection holds, without reading them." },
        delete: { output: "null", markdownDescription: "Deletes the selection: every entry, or those `prefix` or a query selects." },
        usage: { output: { type: "object", properties: { usage: { type: "number" }, quota: { type: "number" }, persisted: { type: "boolean" } } }, markdownDescription: "Gives a promise of how much the page keeps, `usage` bytes of the `quota` it may, every store and cache counted, and whether the browser keeps it for good (`persisted`) rather than clearing it when space runs low. The browser rounds the figures. It takes no selection." },
        persist: { output: "boolean", markdownDescription: "Asks the browser to keep the page's storage for good, every store included, rather than clear it when space runs low, as it may clear a site's then; gives a promise of whether it will. Chrome and Edge decide by how the site is used (installed, bookmarked, allowed notifications), Firefox asks the user, and Safari keeps an installed app's. So ask from a click that says what is kept, such as \"Keep my projects on this device\". It takes no selection." },
      },
    },
  };

  static commonSiblings: Record<string, JexsPropertySchema> = {
    session: {
      type: "boolean",
      description: "If true, target `sessionStorage` instead of `localStorage`.",
    },
    store: {
      type: "string",
      description: "A named store to use instead of `localStorage`, made on first use: one for each kind of thing kept, such as `\"sounds\"` and `\"projects\"`. It keeps values as they are, Blobs and files included, as much as the disk allows, and every op on it gives a promise. Not with `session`.",
    },
  };

  storageGet(def: Record<string, unknown>, context: Context): NodeValue {
    return resolveAll([def.$storageGet, def.session, def.store], context, ([keyRaw, sessionRaw, storeRaw]) => {
      const name = checkStore("storageGet", storeRaw, sessionRaw);
      const key = checkKey("storageGet", keyRaw);
      if (name !== undefined) {
        return useStore("storageGet", name, "readonly", values => {
          const read = values.get(key);
          return () => read.result;
        });
      }
      return decode("storageGet", key, pickStore(sessionRaw).getItem(key));
    });
  }

  storageSet(def: Record<string, unknown>, context: Context): NodeValue {
    if (!("value" in def)) throw new Error("storageSet needs a `value` to store");
    return resolveAll([def.$storageSet, def.value, def.session, def.store], context, ([keyRaw, value, sessionRaw, storeRaw]) => {
      const name = checkStore("storageSet", storeRaw, sessionRaw);
      const key = checkKey("storageSet", keyRaw);
      if (name !== undefined) {
        return useStore("storageSet", name, "readwrite", values => {
          try {
            values.put(value, key);
          } catch (err) {
            if (err instanceof Error && err.name === "DataCloneError") {
              throw new Error(`${describe(value)} can't be kept: a store keeps data, Blobs, files and typed arrays`, { cause: err });
            }
            throw err;
          }
          return () => value;
        });
      }
      // localStorage keeps text, so every value is kept as JSON, text included,
      // to read back as the type it was written as.
      if (!isJsonData(value)) {
        throw new Error(`$storageSet: ${describe(value)} can't be kept in localStorage, which keeps data: text, numbers, true and false, null, and lists and objects of them; a named \`store\` keeps Blobs, files and typed arrays`);
      }
      pickStore(sessionRaw).setItem(key, JSON.stringify(value));
      return value;
    });
  }

  storageDelete(def: Record<string, unknown>, context: Context): NodeValue {
    return resolveAll([def.$storageDelete, def.session, def.store], context, ([keyRaw, sessionRaw, storeRaw]) => {
      const name = checkStore("storageDelete", storeRaw, sessionRaw);
      const key = checkKey("storageDelete", keyRaw);
      if (name !== undefined) {
        return useStore("storageDelete", name, "readwrite", values => {
          const had = values.count(key);
          values.delete(key);
          return () => had.result > 0;
        });
      }
      const store = pickStore(sessionRaw);
      const existed = store.getItem(key) !== null;
      store.removeItem(key);
      return existed;
    });
  }

  storageHas(def: Record<string, unknown>, context: Context): NodeValue {
    return resolveAll([def.$storageHas, def.session, def.store], context, ([keyRaw, sessionRaw, storeRaw]) => {
      const name = checkStore("storageHas", storeRaw, sessionRaw);
      const key = checkKey("storageHas", keyRaw);
      if (name !== undefined) {
        return useStore("storageHas", name, "readonly", values => {
          const count = values.count(key);
          return () => count.result > 0;
        });
      }
      return pickStore(sessionRaw).getItem(key) !== null;
    });
  }

  ["storage"](def: Record<string, unknown>, context: Context): NodeValue {
    return resolveAll(
      [def.$storage, def.session, def.store, def.prefix, def.where, def.limit, def.reverse, def.after],
      context,
      ([opRaw, sessionRaw, storeRaw, prefixRaw, whereRaw, limitRaw, reverseRaw, afterRaw]) => {
        const op = BULK_OPS.find(o => o === opRaw);
        if (op === undefined) throw new Error(`$storage: unknown operation ${JSON.stringify(opRaw)}; it takes ${BULK_OPS.map(o => `"${o}"`).join(", ")}`);
        const paged = { limit: limitRaw, reverse: reverseRaw, after: afterRaw };
        if (op === "usage" || op === "persist") {
          const extra = Object.entries({ session: sessionRaw, store: storeRaw, prefix: prefixRaw, where: whereRaw, ...paged }).find(([, v]) => v !== undefined);
          if (extra) throw new Error(`$storage: \`${op}\` is about the page's storage as a whole, which takes no \`${extra[0]}\``);
          const manager = typeof navigator === "undefined" ? undefined : navigator.storage;
          if (op === "persist") {
            if (!manager?.persist) throw new Error("$storage: this browser can't be asked to keep a page's storage (it needs https or localhost)");
            return manager.persist();
          }
          if (!manager?.estimate) throw new Error("$storage: this browser doesn't tell how much storage a page uses (it needs https or localhost)");
          return Promise.all([manager.estimate(), manager.persisted?.() ?? false])
            .then(([estimate, persisted]) => ({ usage: estimate.usage, quota: estimate.quota, persisted }));
        }
        const name = checkStore("storage", storeRaw, sessionRaw);
        if (prefixRaw !== undefined && typeof prefixRaw !== "string") throw new Error(`$storage: \`prefix\` is the text the keys start with, not ${describe(prefixRaw)}`);
        const prefix = prefixRaw ?? "";
        let query: StoreQuery | undefined;
        if (whereRaw !== undefined) {
          if (!isQuery(whereRaw)) throw new Error(`$storage: \`where\` is a query, { field: value }, not ${describe(whereRaw)}`);
          if (prefixRaw !== undefined) throw new Error("$storage: a selection is `prefix` or `where`, not both");
          query = compileQuery("storage", whereRaw);
        }
        const paging = checkPaging(op, query, paged);
        if (name !== undefined) {
          // A query reads a range of its index. A store keeps its keys in order,
          // so those with a prefix are a range of them, read, counted or deleted
          // without reading the rest.
          const range = query ? query.range : prefixRange(prefix);
          return useStore<unknown>("storage", name, op === "delete" ? "readwrite" : "readonly", values => {
            const source = query ? values.index(query.index.name) : values;
            if (op === "keys" || op === "entries") return readMatches(source, range, op, paging);
            if (op === "count") {
              const count = source.count(range);
              return () => count.result;
            }
            // An index has no delete, so what a query finds is deleted by key.
            if (query) {
              const keys = source.getAllKeys(range);
              keys.onsuccess = () => keys.result.forEach(key => values.delete(key));
            } else if (range) values.delete(range);
            else values.clear();
            return () => null;
          }, query?.index);
        }
        // localStorage is small, so a selection reads it whole, in the order a
        // named store keeps: by key, or by a query's fields and then the key.
        const store = pickStore(sessionRaw);
        const all: StoreEntry[] = [];
        for (let i = 0; i < store.length; i++) {
          const key = store.key(i);
          if (key !== null && key.startsWith(prefix)) all.push({ key, value: decode("storage", key, store.getItem(key)) });
        }
        const chosen = selectEntries(all, query, paging);
        if (op === "keys") return chosen.map(e => e.key);
        if (op === "entries") return chosen;
        if (op === "count") return chosen.length;
        if (!query && prefix === "") store.clear();
        else for (const e of chosen) store.removeItem(e.key);
        return null;
      },
    );
  }
}
