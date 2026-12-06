import { Node, Context } from "./Node.js";
import { resolve, resolveAll } from "../Resolver.js";
import { getNestedValue, isNumberArray, type NumberArray } from "../helpers.js";
import { nextRandom } from "./Math.js";
import type { JexsNodeSchema, JexsPropertySchema } from "../schema.js";

const ORDERS = ["asc", "desc"] as const;

const ORDER: JexsPropertySchema = {
  type: "string",
  enum: [...ORDERS],
  description: "Sort direction: `\"asc\"` (default) or `\"desc\"`.",
};

export class ArrayNode extends Node {
  static schema: JexsNodeSchema = {
    first: {
      markdownDescription: "Returns the first element of an array.",
      outputDescription: "The first element (any type), or `undefined` if the array is empty.",
      examples: [
        "{ \"$first\": { \"$var\": \"items\" } }",
      ],
    },
    last: {
      markdownDescription: "Returns the last element of an array.",
      outputDescription: "The last element (any type), or `undefined` if the array is empty.",
      examples: [
        "{ \"$last\": { \"$var\": \"items\" } }",
      ],
    },
    count: {
      output: "number",
      markdownDescription: "Returns the number of items in an array. For a string's length use `length`; for an object's keys, count its `keys`.",
      examples: [
        "{ \"$count\": { \"$var\": \"items\" } }",
      ],
    },
    reverse: {
      output: "array",
      markdownDescription: "Reverses an array **in place** and returns it. Pass `clone: true` to reverse a copy and leave the source unchanged.",
      examples: [
        "{ \"$reverse\": { \"$var\": \"items\" } }",
      ],
    },
    unique: {
      output: "array",
      markdownDescription: "Removes duplicate values using strict equality.",
      examples: [
        "{ \"$unique\": [1, 2, 2, 3] }",
      ],
    },
    flatten: {
      output: "array",
      markdownDescription: "Flattens a nested array, all the way down unless `depth` limits it. With `depth: 1` it concatenates a list of arrays.",
      examples: [
        "{ \"$flatten\": [[1, [2, [3]]]] }",
        "{ \"$flatten\": [{ \"$var\": \"a\" }, { \"$var\": \"b\" }], \"depth\": 1 }",
      ],
      siblings: {
        depth: {
          type: "number",
          description: "How many levels of nesting to flatten (default: all of them).",
        },
      },
    },
    sort: {
      output: "array",
      markdownDescription: "Sorts an array (numbers numerically, strings lexicographically), ascending unless `order` is `\"desc\"`.",
      examples: [
        "{ \"$sort\": [3, 1, 2] }",
        "{ \"$sort\": { \"$var\": \"scores\" }, \"order\": \"desc\" }",
      ],
      siblings: {
        order: ORDER,
      },
    },
    shuffle: {
      output: "array",
      markdownDescription: "Randomly reorders an array **in place** (Fisher-Yates) and returns it. Draws from the seeded RNG when `randomSeed` has been set (reproducible), otherwise `Math.random`. Pass `clone: true` to shuffle a copy and leave the source unchanged.",
      examples: [
        "{ \"$shuffle\": { \"$var\": \"deck\" } }",
      ],
    },
    sortBy: {
      tuple: 2,
      prefixItems: [
        { type: "array", description: "The array of objects to sort." },
        { type: "string", description: "The key (dot-path) to sort by." },
      ],
      output: "array",
      markdownDescription: "Sorts an array of objects by a key (dot-path), ascending unless `order` is `\"desc\"`.",
      examples: [
        "{ \"$sortBy\": [{ \"$var\": \"users\" }, \"name\"], \"order\": \"desc\" }",
        "{ \"$sortBy\": [{ \"$var\": \"posts\" }, \"author.name\"] }",
      ],
      siblings: {
        order: ORDER,
      },
    },
    pluck: {
      tuple: 2,
      prefixItems: [
        { type: "array", description: "The array of objects to read from." },
        { type: "string", description: "The key (dot-path) to extract from each object." },
      ],
      output: "array",
      markdownDescription: "Extracts the value of a key (dot-path) from each object in an array.",
      outputDescription: "An array of each object's value at the key, with `undefined` in slots where the object lacks it.",
      examples: [
        "{ \"$pluck\": [{ \"$var\": \"users\" }, \"name\"] }",
      ],
    },
    slice: {
      tuple: [
        2,
        3,
      ],
      prefixItems: [
        { type: "array", description: "The array to slice." },
        { type: "number", description: "Start index (inclusive)." },
        { type: "number", description: "End index (exclusive). Defaults to the end of the array." },
      ],
      output: "array",
      markdownDescription: "Returns a portion of an array.",
      examples: [
        "{ \"$slice\": [{ \"$var\": \"items\" }, 0, 5] }",
      ],
    },
    push: {
      tuple: 2,
      prefixItems: [
        { type: "array", description: "The array to append to (mutated in place)." },
        { description: "The item to append." },
      ],
      output: "array",
      markdownDescription: "Appends an item to an array **in place** and returns that array. The array referenced by the first argument is mutated, so point it at a `var` (e.g. `{ \"$var\": \"items\" }`), not a literal. If the first argument is not an array, returns a new single-element array. For a non-mutating append pass `clone: true`.",
      outputDescription: "The same (now longer) array; or a new `[item]` when the target is not an array.",
      examples: [
        "{ \"$push\": [{ \"$var\": \"items\" }, \"new\"] }",
      ],
    },
    unshift: {
      tuple: 2,
      prefixItems: [
        { type: "array", description: "The array to prepend to (mutated in place)." },
        { description: "The item to prepend." },
      ],
      output: "array",
      markdownDescription: "Prepends an item to an array **in place** and returns that array. Mutates the array referenced by the first argument, so point it at a `var`, not a literal. If the first argument is not an array, returns a new single-element array.",
      outputDescription: "The same (now longer) array; or a new `[item]` when the target is not an array.",
      examples: [
        "{ \"$unshift\": [{ \"$var\": \"items\" }, \"first\"] }",
      ],
    },
    pop: {
      markdownDescription: "Removes the **last** element of an array **in place** and returns it.",
      outputDescription: "The removed element (any type), or `undefined` if the array is empty or not an array.",
      examples: [
        "{ \"$pop\": { \"$var\": \"items\" } }",
      ],
    },
    shift: {
      markdownDescription: "Removes the **first** element of an array **in place** and returns it.",
      outputDescription: "The removed element (any type), or `undefined` if the array is empty or not an array.",
      examples: [
        "{ \"$shift\": { \"$var\": \"items\" } }",
      ],
    },
    remove: {
      tuple: 2,
      prefixItems: [
        { type: "array", description: "The array to remove from (mutated in place)." },
        { type: "number", description: "Index of the element to remove." },
      ],
      markdownDescription: "Removes the element at an index **in place** and returns it. (For predicate/value removal use `filter`.)",
      outputDescription: "The removed element (any type), or `undefined` if the index is out of range.",
      examples: [
        "{ \"$remove\": [{ \"$var\": \"items\" }, 2] }",
      ],
    },
    insert: {
      tuple: 3,
      prefixItems: [
        { type: "array", description: "The array to insert into (mutated in place)." },
        { type: "number", description: "Index to insert at (clamped to the array bounds)." },
        { description: "The value to insert." },
      ],
      output: "array",
      markdownDescription: "Inserts a value at an index **in place** (clamped to the array bounds) and returns the array.",
      outputDescription: "The same (now longer) array.",
      examples: [
        "{ \"$insert\": [{ \"$var\": \"items\" }, 0, \"first\"] }",
      ],
    },
    move: {
      tuple: 3,
      prefixItems: [
        { type: "array", description: "The array to reorder (mutated in place)." },
        { type: "number", description: "Index of the element to move (`from`)." },
        { type: "number", description: "Destination index (`to`, clamped to bounds)." },
      ],
      output: "array",
      markdownDescription: "Moves the element at `from` to index `to` **in place** and returns the array. Out-of-range `from` is a no-op; `to` is clamped to bounds.",
      outputDescription: "The same array, reordered.",
      examples: [
        "{ \"$move\": [{ \"$var\": \"items\" }, 2, 0] }",
      ],
    },
    includes: {
      tuple: 2,
      prefixItems: [
        { type: "array", description: "The array to search." },
        { description: "The value to find." },
      ],
      output: "boolean",
      markdownDescription: "Checks if an array contains a value (strict equality): `[arr, value]`. To test objects by a key, use `find`.",
      examples: [
        "{ \"$includes\": [{ \"$var\": \"roles\" }, \"admin\"] }",
      ],
    },
    indexOf: {
      tuple: 2,
      prefixItems: [
        { type: "array", description: "The array to search." },
        { description: "The value to find; an object or element is found only as that same one, not an equal copy." },
      ],
      output: "number",
      markdownDescription: "Finds the first index of a value in an array (strict equality): `[arr, value]`. To find an object by a key, `find` it and pass what it returns.",
      outputDescription: "The index, or `-1` when the value is not there.",
      examples: [
        "{ \"$indexOf\": [{ \"$var\": \"tags\" }, \"draft\"] }",
        "{ \"$indexOf\": [{ \"$var\": \"items\" }, { \"$var\": \"item\" }] }",
      ],
    },
    index: {
      tuple: 2,
      prefixItems: [
        { type: "array", description: "The array to read from." },
        { type: "number", description: "The index to read; a negative one counts from the end (`-1` is the last element)." },
      ],
      markdownDescription: "Returns the element at a given index. A negative index counts back from the end.",
      outputDescription: "The element at the index (any type), or `undefined` if out of range.",
      examples: [
        "{ \"$index\": [{ \"$var\": \"items\" }, 2] }",
        "{ \"$index\": [{ \"$var\": \"items\" }, -2] }",
      ],
    },
    range: {
      tuple: [
        2,
        3,
      ],
      prefixItems: [
        { type: "number", description: "Start of the sequence (inclusive)." },
        { type: "number", description: "End of the sequence (inclusive)." },
        { type: "number", description: "Step between values (default 1)." },
      ],
      output: { type: "array", items: { type: "number" } },
      markdownDescription: "Generates a numeric sequence. Inclusive on both ends.",
      examples: [
        "{ \"$range\": [1, 5] }",
      ],
    },
    join: {
      type: "array",
      output: "string",
      markdownDescription: "Joins an array into a string with a separator (default `\",\"`).",
      examples: [
        "{ \"$join\": [\"a\", \"b\", \"c\"], \"separator\": \" - \" }",
      ],
      siblings: {
        separator: {
          type: "string",
          default: ",",
          description: "Put between items. Omitted, `\",\"`.",
        },
      },
    },
    listFormat: {
      type: "array",
      output: "string",
      markdownDescription: "Joins an array into a locale-aware list string via `Intl.ListFormat`. Each element is coerced to a string.",
      outputDescription: "A single string, e.g. `[\"a\", \"b\", \"c\"]` -> `\"a, b, and c\"` (defaults: `conjunction`, `long`).",
      examples: [
        "{ \"$listFormat\": [\"a\", \"b\", \"c\"] }",
        "{ \"$listFormat\": { \"$var\": \"tags\" }, \"type\": \"disjunction\" }",
      ],
      siblings: {
        locale: {
          type: "string",
          description: "BCP-47 locale tag (default: the runtime locale).",
        },
        type: {
          type: "string",
          enum: [
            "conjunction",
            "disjunction",
            "unit",
          ],
          default: "conjunction",
          description: "Grouping relation: `\"conjunction\"` (and, default), `\"disjunction\"` (or), or `\"unit\"`.",
        },
        style: {
          type: "string",
          enum: [
            "long",
            "short",
            "narrow",
          ],
          default: "long",
          description: "Length of the connector words (default `\"long\"`).",
        },
      },
    },
  };

  static commonSiblings: Record<string, JexsPropertySchema> = {
    clone: {
      type: "boolean",
      description: "Operate on a shallow copy and return it, leaving the source array unchanged (default `false`). Applies to the mutating/reordering verbs (`sort`, `reverse`, `unique`, `flatten`, `shuffle`, `push`, `unshift`, `pop`, `shift`, `remove`, `insert`, `move`); the pure verbs (`slice`, `pluck`, `sortBy`, …) always return a new array regardless.",
    },
  };

  first(def: Record<string, unknown>, c: Context) {
    return resolve(def.$first, c, v => (isNumberArray(v) ? v : this.toArray(v))[0]);
  }

  last(def: Record<string, unknown>, c: Context) {
    return resolve(def.$last, c, v => { const a = isNumberArray(v) ? v : this.toArray(v); return a[a.length - 1]; });
  }

  count(def: Record<string, unknown>, c: Context) {
    return resolve(def.$count, c, value => {
      if (Array.isArray(value) || isNumberArray(value)) return value.length;
      throw new Error("count takes an array: use `length` for a string, and count the `keys` of an object");
    });
  }

  reverse(def: Record<string, unknown>, c: Context) {
    return resolveAll([def.$reverse, def.clone], c, ([v, cl]) => reorderable(v, this.toBoolean(cl), "reverse").reverse());
  }

  unique(def: Record<string, unknown>, c: Context) {
    return resolveAll([def.$unique, def.clone], c, ([v, cl]) => {
      const clone = this.toBoolean(cl);
      if (isNumberArray(v) && !clone) refuseTyped("unique");
      const u = [...new Set(this.toArray(v))];
      if (clone || !Array.isArray(v)) return u;
      editable(v, "unique").splice(0, v.length, ...u);
      return v;
    });
  }

  flatten(def: Record<string, unknown>, c: Context) {
    return resolveAll([def.$flatten, def.clone, def.depth], c, ([v, cl, depthRaw]) => {
      const clone = this.toBoolean(cl);
      const depth = depthRaw == null ? Infinity : this.toNumber(depthRaw);
      if (!(depth >= 0)) throw new Error(`flatten depth must be a number of levels, not ${JSON.stringify(depthRaw)}`);
      if (isNumberArray(v) && !clone) refuseTyped("flatten");
      const f = this.toArray(v).flat(depth);
      if (clone || !Array.isArray(v)) return f;
      editable(v, "flatten").splice(0, v.length, ...f);
      return v;
    });
  }

  sort(def: Record<string, unknown>, c: Context) {
    return resolveAll([def.$sort, def.clone, def.order], c, ([v, cl, order]) => {
      const direction = this.getOption(order, ORDERS, "sort order") === "desc" ? -1 : 1;
      const list = reorderable(v, this.toBoolean(cl), "sort");
      const by = (a: unknown, b: unknown) => compareValues(a, b) * direction;
      return isNumberArray(list) ? list.sort(by) : list.sort(by);
    });
  }

  shuffle(def: Record<string, unknown>, c: Context) {
    return resolveAll([def.$shuffle, def.clone], c, ([v, cl]) => shuffleInPlace(reorderable(v, this.toBoolean(cl), "shuffle"), c));
  }

  sortBy(def: Record<string, unknown>, c: Context) {
    return resolveAll([def.$sortBy, def.clone, def.order], c, ([args, cl, order]) => {
      const a = this.toArray(args);
      const list = reorderable(a[0], this.toBoolean(cl), "sortBy");
      const key = this.toString(a[1]);
      const direction = this.getOption(order, ORDERS, "sort order") === "desc" ? -1 : 1;
      const by = (x: unknown, y: unknown) => compareValues(getNestedValue(x, key), getNestedValue(y, key)) * direction;
      return isNumberArray(list) ? list.sort(by) : list.sort(by);
    });
  }

  pluck(def: Record<string, unknown>, c: Context) {
    return resolve(def.$pluck, c, args => {
      const a = this.toArray(args);
      const arr = this.toArray(a[0]);
      const key = this.toString(a[1]);
      return arr.map(item => this.isObject(item) ? getNestedValue(item, key) : undefined);
    });
  }

  slice(def: Record<string, unknown>, c: Context) {
    return resolve(def.$slice, c, args => {
      const a = this.toArray(args);
      const start = this.toNumber(a[1]);
      const end = a.length > 2 ? this.toNumber(a[2]) : undefined;
      if (isNumberArray(a[0])) return copySlice.call(a[0], start, end);
      return this.toArray(a[0]).slice(start, end);
    });
  }

  push(def: Record<string, unknown>, c: Context) {
    return resolveAll([def.$push, def.clone], c, ([args, cl]) => {
      const clone = this.toBoolean(cl);
      const a = this.toArray(args);
      const item = a.length > 1 ? a[1] : undefined;
      if (!Array.isArray(a[0]) && !isNumberArray(a[0])) return [item];
      const arr = mutArr(a[0], clone, "push");
      arr.push(item);
      return arr;
    });
  }

  unshift(def: Record<string, unknown>, c: Context) {
    return resolveAll([def.$unshift, def.clone], c, ([args, cl]) => {
      const clone = this.toBoolean(cl);
      const a = this.toArray(args);
      const item = a.length > 1 ? a[1] : undefined;
      if (!Array.isArray(a[0]) && !isNumberArray(a[0])) return [item];
      const arr = mutArr(a[0], clone, "unshift");
      arr.unshift(item);
      return arr;
    });
  }

  pop(def: Record<string, unknown>, c: Context) {
    return resolveAll([def.$pop, def.clone], c, ([v, cl]) => {
      const clone = this.toBoolean(cl);
      if (isNumberArray(v)) return clone ? v[v.length - 1] : refuseTyped("pop");
      if (!Array.isArray(v)) return undefined;
      return clone ? v[v.length - 1] : editable(v, "pop").pop();
    });
  }

  shift(def: Record<string, unknown>, c: Context) {
    return resolveAll([def.$shift, def.clone], c, ([v, cl]) => {
      const clone = this.toBoolean(cl);
      if (isNumberArray(v)) return clone ? v[0] : refuseTyped("shift");
      if (!Array.isArray(v)) return undefined;
      return clone ? v[0] : editable(v, "shift").shift();
    });
  }

  remove(def: Record<string, unknown>, c: Context) {
    return resolveAll([def.$remove, def.clone], c, ([args, cl]) => {
      const clone = this.toBoolean(cl);
      const a = this.toArray(args);
      const arr = a[0];
      if (isNumberArray(arr) && !clone) refuseTyped("remove");
      if (!Array.isArray(arr) && !isNumberArray(arr)) return undefined;
      const i = this.toNumber(a[1]);
      if (i < 0 || i >= arr.length) return undefined;
      return Array.isArray(arr) && !clone ? editable(arr, "remove").splice(i, 1)[0] : arr[i];
    });
  }

  insert(def: Record<string, unknown>, c: Context) {
    return resolveAll([def.$insert, def.clone], c, ([args, cl]) => {
      const clone = this.toBoolean(cl);
      const a = this.toArray(args);
      if (!Array.isArray(a[0]) && !isNumberArray(a[0])) return a[0];
      const arr = mutArr(a[0], clone, "insert");
      const i = Math.max(0, Math.min(this.toNumber(a[1]), arr.length));
      arr.splice(i, 0, a[2]);
      return arr;
    });
  }

  move(def: Record<string, unknown>, c: Context) {
    return resolveAll([def.$move, def.clone], c, ([args, cl]) => {
      const clone = this.toBoolean(cl);
      const a = this.toArray(args);
      if (!Array.isArray(a[0]) && !isNumberArray(a[0])) return a[0];
      const list = reorderable(a[0], clone, "move");
      const from = Math.trunc(this.toNumber(a[1]));
      if (from < 0 || from >= list.length) return list;
      const to = Math.trunc(Math.max(0, Math.min(this.toNumber(a[2]), list.length - 1)));
      if (isNumberArray(list)) {
        // The numbers between shift over by one, the length staying as it is.
        const item = list[from];
        if (from < to) list.copyWithin(from, from + 1, to + 1);
        else list.copyWithin(to + 1, to, from);
        list[to] = item;
        return list;
      }
      const [item] = list.splice(from, 1);
      list.splice(to, 0, item);
      return list;
    });
  }

  includes(def: Record<string, unknown>, c: Context) {
    return resolve(def.$includes, c, args => {
      const a = this.toArray(args);
      return this.toArray(a[0]).includes(a[1]);
    });
  }

  indexOf(def: Record<string, unknown>, c: Context) {
    return resolve(def.$indexOf, c, args => {
      const a = this.toArray(args);
      return this.toArray(a[0]).indexOf(a[1]);
    });
  }

  index(def: Record<string, unknown>, c: Context) {
    return resolve(def.$index, c, args => {
      const a = this.toArray(args);
      return Array.prototype.at.call(isNumberArray(a[0]) ? a[0] : this.toArray(a[0]), this.toNumber(a[1]));
    });
  }

  range(def: Record<string, unknown>, c: Context) {
    return resolve(def.$range, c, args => {
      const a = this.toArray(args);
      const start = this.toNumber(a[0]);
      const end = this.toNumber(a[1]);
      const step = a.length > 2 ? this.toNumber(a[2]) : 1;
      if (step === 0) throw new Error("$range step must not be 0");
      const result: number[] = [];
      if (step > 0) { for (let i = start; i <= end; i += step) result.push(i); }
      else { for (let i = start; i >= end; i += step) result.push(i); }
      return result;
    });
  }

  join(def: Record<string, unknown>, c: Context) {
    return resolveAll([def.$join, def.separator], c, ([items, separator]) =>
      this.toArray(items).map(v => this.toString(v)).join(this.toString(separator ?? ",")),
    );
  }

  listFormat(def: Record<string, unknown>, c: Context) {
    return resolveAll([def.$listFormat, def.locale, def.type, def.style], c, ([value, locale, type, style]) => {
      const opts: Intl.ListFormatOptions = {};
      if (type != null) opts.type = this.toString(type) as Intl.ListFormatType;
      if (style != null) opts.style = this.toString(style) as Intl.ListFormatStyle;
      const list = new Intl.ListFormat(locale != null ? this.toString(locale) : undefined, opts);
      return list.format(this.toArray(value).map(v => this.toString(v)));
    });
  }
}

// %TypedArray%.prototype.slice, which always copies: a Node Buffer's own
// `slice` gives a view of the same memory.
const copySlice: (this: NumberArray, start?: number, end?: number) => NumberArray = Object.getPrototypeOf(Int8Array.prototype).slice;

/** The array to edit in place — the source itself, or a shallow copy when
 *  `clone`. A non-array is wrapped into a fresh array (nothing to mutate). A
 *  typed array's length is fixed, so one is lengthened or shortened only as a
 *  copy, an array of its numbers. */
function mutArr(value: unknown, clone: boolean, op: string): unknown[] {
  if (isNumberArray(value)) return clone ? Array.from(value) : refuseTyped(op);
  if (!Array.isArray(value)) return value != null ? [value] : [];
  return clone ? [...value] : editable(value, op);
}

/** The list to reorder: as `mutArr`, but a typed array, whose numbers can move
 *  though its length can't change, is reordered itself, or a typed copy of it. */
function reorderable(value: unknown, clone: boolean, op: string): unknown[] | NumberArray {
  if (isNumberArray(value)) return clone ? copySlice.call(value) : value;
  return mutArr(value, clone, op);
}

function refuseTyped(op: string): never {
  throw new Error(`$${op}: a typed array (such as a clip's samples) has a fixed length; pass \`clone: true\` to change a copy, an array of its numbers`);
}

/** `arr`, which `op` edits in place, unless it is read-only data (frozen, as
 *  `$setVars` with `readonly` writes it). */
function editable(arr: unknown[], op: string): unknown[] {
  if (Object.isFrozen(arr)) throw new Error(`$${op}: the array is read-only data; pass \`clone: true\` to change a copy`);
  return arr;
}

/** Ascending order: numbers numerically, anything else as text. */
function compareValues(a: unknown, b: unknown): number {
  if (typeof a === "number" && typeof b === "number") return a - b;
  return String(a ?? "").localeCompare(String(b ?? ""));
}

/** Fisher-Yates shuffle in place, drawing from this resolver's (seedable) RNG. */
function shuffleInPlace<T extends unknown[] | NumberArray>(arr: T, context: Context): T {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(nextRandom(context) * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}
