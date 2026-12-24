import { Node, toArray, type Context } from "./Node.js";
import { getNestedValue, isNumberArray, isObject, toStrings, type NumberArray } from "../helpers.js";
import { nextRandom } from "./Math.js";
import type { JexsNodeSchema, JexsPropertySchema, List, Methods, Options } from "../schema.js";

const ORDER = {
  type: "string",
  enum: ["asc", "desc"],
  default: "asc",
  description: "Sort direction: `\"asc\"` (default) or `\"desc\"`.",
} as const satisfies JexsPropertySchema;

const CLONE = {
  type: "boolean",
  default: false,
  description: "Change a shallow copy and return it, leaving the source array unchanged (default `false`).",
} as const satisfies JexsPropertySchema;

const schema = {
    first: {
      pure: true,
      markdownDescription:"Returns the first element of an array.",
      outputDescription: "The first element (any type), or `undefined` if the array is empty.",
      examples: [
        "{ \"$first\": { \"$var\": \"items\" } }",
      ],
    },
    last: {
      pure: true,
      markdownDescription:"Returns the last element of an array.",
      outputDescription: "The last element (any type), or `undefined` if the array is empty.",
      examples: [
        "{ \"$last\": { \"$var\": \"items\" } }",
      ],
    },
    count: {
      output: "number",
      pure: true,
      markdownDescription:"Returns the number of items in an array. For a string's length use `length`; for an object's keys, count its `keys`.",
      examples: [
        "{ \"$count\": { \"$var\": \"items\" } }",
      ],
    },
    reverse: {
      edits: true,
      output: "array",
      pure: true,
      markdownDescription:"Reverses an array **in place** and returns it. Pass `clone: true` to reverse a copy and leave the source unchanged.",
      examples: [
        "{ \"$reverse\": { \"$var\": \"items\" } }",
      ],
      siblings: { clone: CLONE },
    },
    unique: {
      edits: true,
      output: "array",
      pure: true,
      markdownDescription:"Removes duplicate values using strict equality.",
      examples: [
        "{ \"$unique\": [1, 2, 2, 3] }",
      ],
      siblings: { clone: CLONE },
    },
    flatten: {
      edits: true,
      output: "array",
      pure: true,
      markdownDescription:"Flattens a nested array, all the way down unless `depth` limits it. With `depth: 1` it concatenates a list of arrays.",
      examples: [
        "{ \"$flatten\": [[1, [2, [3]]]] }",
        "{ \"$flatten\": [{ \"$var\": \"a\" }, { \"$var\": \"b\" }], \"depth\": 1 }",
      ],
      siblings: {
        depth: {
          type: "number",
          description: "How many levels of nesting to flatten (default: all of them).",
        },
        clone: CLONE,
      },
    },
    sort: {
      edits: true,
      output: "array",
      pure: true,
      markdownDescription:"Sorts an array (numbers numerically, strings lexicographically), ascending unless `order` is `\"desc\"`.",
      examples: [
        "{ \"$sort\": [3, 1, 2] }",
        "{ \"$sort\": { \"$var\": \"scores\" }, \"order\": \"desc\" }",
      ],
      siblings: {
        order: ORDER,
        clone: CLONE,
      },
    },
    shuffle: {
      edits: true,
      output: "array",
      pure: true,
      markdownDescription:"Randomly reorders an array **in place** (Fisher-Yates) and returns it. Draws from the seeded RNG when `randomSeed` has been set (reproducible), otherwise `Math.random`. Pass `clone: true` to shuffle a copy and leave the source unchanged.",
      examples: [
        "{ \"$shuffle\": { \"$var\": \"deck\" } }",
      ],
      siblings: { clone: CLONE },
    },
    sortBy: {
      edits: true,
      tuple: 2,
      prefixItems: [
        { type: "array", description: "The array of objects to sort." },
        { type: "string", description: "The key (dot-path) to sort by." },
      ],
      output: "array",
      pure: true,
      markdownDescription:"Sorts an array of objects by a key (dot-path), ascending unless `order` is `\"desc\"`.",
      examples: [
        "{ \"$sortBy\": [{ \"$var\": \"users\" }, \"name\"], \"order\": \"desc\" }",
        "{ \"$sortBy\": [{ \"$var\": \"posts\" }, \"author.name\"] }",
      ],
      siblings: {
        order: ORDER,
        clone: CLONE,
      },
    },
    pluck: {
      tuple: 2,
      prefixItems: [
        { type: "array", description: "The array of objects to read from." },
        { type: "string", description: "The key (dot-path) to extract from each object." },
      ],
      output: "array",
      pure: true,
      markdownDescription:"Extracts the value of a key (dot-path) from each object in an array.",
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
      pure: true,
      markdownDescription:"Returns a portion of an array.",
      examples: [
        "{ \"$slice\": [{ \"$var\": \"items\" }, 0, 5] }",
      ],
    },
    push: {
      edits: true,
      tuple: 2,
      prefixItems: [
        { type: "array", required: true, description: "The array to append to (mutated in place)." },
        { description: "The item to append." },
      ],
      output: "array",
      pure: true,
      markdownDescription:"Appends an item to an array **in place** and returns that array. The array referenced by the first argument is mutated, so point it at a `var` (e.g. `{ \"$var\": \"items\" }`), not a literal. If the first argument is not an array, returns a new single-element array. For a non-mutating append pass `clone: true`.",
      outputDescription: "The same (now longer) array; or a new `[item]` when the target is not an array.",
      examples: [
        "{ \"$push\": [{ \"$var\": \"items\" }, \"new\"] }",
      ],
      siblings: { clone: CLONE },
    },
    unshift: {
      edits: true,
      tuple: 2,
      prefixItems: [
        { type: "array", description: "The array to prepend to (mutated in place)." },
        { description: "The item to prepend." },
      ],
      output: "array",
      pure: true,
      markdownDescription:"Prepends an item to an array **in place** and returns that array. Mutates the array referenced by the first argument, so point it at a `var`, not a literal. If the first argument is not an array, returns a new single-element array.",
      outputDescription: "The same (now longer) array; or a new `[item]` when the target is not an array.",
      examples: [
        "{ \"$unshift\": [{ \"$var\": \"items\" }, \"first\"] }",
      ],
      siblings: { clone: CLONE },
    },
    pop: {
      edits: true,
      pure: true,
      markdownDescription:"Removes the **last** element of an array **in place** and returns it.",
      outputDescription: "The removed element (any type), or `undefined` if the array is empty or not an array.",
      examples: [
        "{ \"$pop\": { \"$var\": \"items\" } }",
      ],
      siblings: { clone: CLONE },
    },
    shift: {
      edits: true,
      pure: true,
      markdownDescription:"Removes the **first** element of an array **in place** and returns it.",
      outputDescription: "The removed element (any type), or `undefined` if the array is empty or not an array.",
      examples: [
        "{ \"$shift\": { \"$var\": \"items\" } }",
      ],
      siblings: { clone: CLONE },
    },
    remove: {
      edits: true,
      tuple: 2,
      prefixItems: [
        { type: "array", description: "The array to remove from (mutated in place)." },
        { type: "number", description: "Index of the element to remove." },
      ],
      pure: true,
      markdownDescription:"Removes the element at an index **in place** and returns it. (For predicate/value removal use `filter`.)",
      outputDescription: "The removed element (any type), or `undefined` if the index is out of range.",
      examples: [
        "{ \"$remove\": [{ \"$var\": \"items\" }, 2] }",
      ],
      siblings: { clone: CLONE },
    },
    insert: {
      edits: true,
      tuple: 3,
      prefixItems: [
        { type: "array", description: "The array to insert into (mutated in place)." },
        { type: "number", description: "Index to insert at (clamped to the array bounds)." },
        { description: "The value to insert." },
      ],
      output: "array",
      pure: true,
      markdownDescription:"Inserts a value at an index **in place** (clamped to the array bounds) and returns the array.",
      outputDescription: "The same (now longer) array.",
      examples: [
        "{ \"$insert\": [{ \"$var\": \"items\" }, 0, \"first\"] }",
      ],
      siblings: { clone: CLONE },
    },
    move: {
      edits: true,
      tuple: 3,
      prefixItems: [
        { type: "array", description: "The array to reorder (mutated in place)." },
        { type: "number", description: "Index of the element to move (`from`)." },
        { type: "number", description: "Destination index (`to`, clamped to bounds)." },
      ],
      output: "array",
      pure: true,
      markdownDescription:"Moves the element at `from` to index `to` **in place** and returns the array. Out-of-range `from` is a no-op; `to` is clamped to bounds.",
      outputDescription: "The same array, reordered.",
      examples: [
        "{ \"$move\": [{ \"$var\": \"items\" }, 2, 0] }",
      ],
      siblings: { clone: CLONE },
    },
    includes: {
      tuple: 2,
      prefixItems: [
        { type: "array", description: "The array to search." },
        { description: "The value to find." },
      ],
      output: "boolean",
      pure: true,
      markdownDescription:"Checks if an array contains a value (strict equality): `[arr, value]`. To test objects by a key, use `find`.",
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
      pure: true,
      markdownDescription:"Finds the first index of a value in an array (strict equality): `[arr, value]`. To find an object by a key, `find` it and pass what it returns.",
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
      pure: true,
      markdownDescription:"Returns the element at a given index. A negative index counts back from the end.",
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
      pure: true,
      markdownDescription:"Generates a numeric sequence. Inclusive on both ends.",
      examples: [
        "{ \"$range\": [1, 5] }",
      ],
    },
    join: {
      type: "array",
      output: "string",
      pure: true,
      markdownDescription:"Joins an array into a string with a separator (default `\",\"`).",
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
      pure: true,
      markdownDescription:"Joins an array into a locale-aware list string via `Intl.ListFormat`. Each element is coerced to a string.",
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
} as const satisfies JexsNodeSchema;

export class ArrayNode extends Node implements Methods<typeof schema> {
  static schema = schema;

  first(v: unknown): unknown {
    return (isNumberArray(v) ? v : toArray(v))[0];
  }

  last(v: unknown): unknown {
    const a = isNumberArray(v) ? v : toArray(v);
    return a[a.length - 1];
  }

  count(value: unknown): number {
    if (Array.isArray(value) || isNumberArray(value)) return value.length;
    throw new Error("count takes an array: use `length` for a string, and count the `keys` of an object");
  }

  reverse(v: unknown, { clone }: Options<typeof schema.reverse>): List {
    return reorderable(v, clone, "reverse").reverse();
  }

  unique(v: unknown, { clone }: Options<typeof schema.unique>): unknown[] {
    if (isNumberArray(v) && !clone) refuseTyped("unique");
    const u = [...new Set(toArray(v))];
    if (clone || !Array.isArray(v)) return u;
    return refill(editable(v, "unique"), u);
  }

  flatten(v: unknown, { clone, depth = Infinity }: Options<typeof schema.flatten>): unknown[] {
    if (!(depth >= 0)) throw new Error(`flatten depth must be a number of levels, not ${JSON.stringify(depth)}`);
    if (isNumberArray(v) && !clone) refuseTyped("flatten");
    const f = toArray(v).flat(depth);
    if (clone || !Array.isArray(v)) return f;
    return refill(editable(v, "flatten"), f);
  }

  sort(v: unknown, { order, clone }: Options<typeof schema.sort>): List {
    const direction = order === "desc" ? -1 : 1;
    const list = reorderable(v, clone, "sort");
    const by = (a: unknown, b: unknown) => compareValues(a, b) * direction;
    return isNumberArray(list) ? list.sort(by) : list.sort(by);
  }

  shuffle(v: unknown, { clone }: Options<typeof schema.shuffle>, context: Context): List {
    return shuffleInPlace(reorderable(v, clone, "shuffle"), context);
  }

  sortBy(source: List, key: string, { order, clone }: Options<typeof schema.sortBy>): List {
    const list = reorderable(source, clone, "sortBy");
    const direction = order === "desc" ? -1 : 1;
    const by = (x: unknown, y: unknown) => compareValues(getNestedValue(x, key), getNestedValue(y, key)) * direction;
    return isNumberArray(list) ? list.sort(by) : list.sort(by);
  }

  pluck(source: List, key: string): unknown[] {
    const out = new Array<unknown>(source.length);
    for (let i = 0; i < source.length; i++) {
      const item = source[i];
      out[i] = isObject(item) ? getNestedValue(item, key) : undefined;
    }
    return out;
  }

  slice(source: List, start: number, end: number | undefined): List {
    return isNumberArray(source) ? copySlice.call(source, start, end) : source.slice(start, end);
  }

  push(target: List, item: unknown, { clone }: Options<typeof schema.push>): unknown[] {
    const arr = mutArr(target, clone, "push");
    arr.push(item);
    return arr;
  }

  unshift(target: List, item: unknown, { clone }: Options<typeof schema.unshift>): unknown[] {
    const arr = mutArr(target, clone, "unshift");
    arr.unshift(item);
    return arr;
  }

  pop(v: unknown, { clone }: Options<typeof schema.pop>): unknown {
    if (isNumberArray(v)) return clone ? v[v.length - 1] : refuseTyped("pop");
    if (!Array.isArray(v)) return undefined;
    return clone ? v[v.length - 1] : editable(v, "pop").pop();
  }

  shift(v: unknown, { clone }: Options<typeof schema.shift>): unknown {
    if (isNumberArray(v)) return clone ? v[0] : refuseTyped("shift");
    if (!Array.isArray(v)) return undefined;
    return clone ? v[0] : editable(v, "shift").shift();
  }

  remove(arr: List, at: number, { clone }: Options<typeof schema.remove>): unknown {
    if (isNumberArray(arr) && !clone) refuseTyped("remove");
    if (at < 0 || at >= arr.length) return undefined;
    return Array.isArray(arr) && !clone ? editable(arr, "remove").splice(at, 1)[0] : arr[at];
  }

  insert(target: List, at: number, item: unknown, { clone }: Options<typeof schema.insert>): unknown[] {
    const arr = mutArr(target, clone, "insert");
    arr.splice(Math.max(0, Math.min(at, arr.length)), 0, item);
    return arr;
  }

  move(source: List, fromRaw: number, toRaw: number, { clone }: Options<typeof schema.move>): List {
    const list = reorderable(source, clone, "move");
    const from = Math.trunc(fromRaw);
    if (from < 0 || from >= list.length) return list;
    const to = Math.trunc(Math.max(0, Math.min(toRaw, list.length - 1)));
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
  }

  includes(source: List, value: unknown): boolean {
    return Array.prototype.includes.call(source, value);
  }

  indexOf(source: List, value: unknown): number {
    return Array.prototype.indexOf.call(source, value);
  }

  index(source: List, at: number): unknown {
    return Array.prototype.at.call(source, at);
  }

  range(start: number, end: number, step = 1): number[] {
    if (step === 0) throw new Error("$range step must not be 0");
    const result: number[] = [];
    if (step > 0) { for (let n = start; n <= end; n += step) result.push(n); }
    else { for (let n = start; n >= end; n += step) result.push(n); }
    return result;
  }

  join(list: List, { separator }: Options<typeof schema.join>): string {
    return toStrings(list).join(separator);
  }

  listFormat(list: List, { locale, type, style }: Options<typeof schema.listFormat>): string {
    return new Intl.ListFormat(locale, { type, style }).format(toStrings(list));
  }
}

// %TypedArray%.prototype.slice, which always copies: a Node Buffer's own
// `slice` gives a view of the same memory.
const copySlice: (this: NumberArray, start?: number, end?: number) => NumberArray = Object.getPrototypeOf(Int8Array.prototype).slice;

/** The array to edit in place: the source itself, or a shallow copy when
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
function reorderable(value: unknown, clone: boolean, op: string): List {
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

/** Make `arr` hold `items` instead. A loop rather than `splice(0, n, ...items)`: a call
 *  takes only so many arguments, and a long list overflows the stack. */
function refill(arr: unknown[], items: unknown[]): unknown[] {
  for (let i = 0; i < items.length; i++) arr[i] = items[i];
  arr.length = items.length;
  return arr;
}

/** Ascending order: numbers numerically, anything else as text. */
function compareValues(a: unknown, b: unknown): number {
  if (typeof a === "number" && typeof b === "number") return a - b;
  return String(a ?? "").localeCompare(String(b ?? ""));
}

/** Fisher-Yates shuffle in place, drawing from this resolver's (seedable) RNG. */
function shuffleInPlace<T extends List>(arr: T, context: Context): T {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(nextRandom(context) * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}
