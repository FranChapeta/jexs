import { Node, childScope, toArray, type Context } from "./Node.js";
import { andThen, inOrder } from "../Resolver.js";
import { getNestedValue, isObject, setOwn, toStringValue, toStrings } from "../helpers.js";
import type { JexsNodeSchema, List, Methods, Run, StepCompiler } from "../schema.js";

const schema = {
    keys: {
      output: { type: "array", items: { type: "string" } },
      pure: true,
      markdownDescription:"Returns the keys of an object, or string indices of an array.",
      examples: [
        "{ \"$keys\": { \"$var\": \"obj\" } }",
      ],
    },
    values: {
      output: "array",
      pure: true,
      markdownDescription:"Returns the values of an object as an array.",
      examples: [
        "{ \"$values\": { \"$var\": \"obj\" } }",
      ],
    },
    entries: {
      output: {
        type: "array",
        items: { type: "object", properties: { key: { type: "string" }, value: { description: "The value under `key`." } } },
      },
      pure: true,
      markdownDescription:"Returns `[{ key, value }]` pairs from an object or array. Inverse of `fromEntries`.",
      examples: [
        "{ \"$entries\": { \"$var\": \"obj\" } }",
      ],
    },
    pick: {
      tuple: 2,
      prefixItems: [
        { type: "object", description: "The object to pick from." },
        { type: "array", items: { type: "string" }, description: "The keys to keep." },
      ],
      output: "object",
      pure: true,
      markdownDescription:"Returns a new object containing only the listed top-level keys. Keys absent from the source are skipped.",
      examples: [
        "{ \"$pick\": [{ \"$var\": \"user\" }, [\"id\", \"name\"]] }",
      ],
    },
    omit: {
      tuple: 2,
      prefixItems: [
        { type: "object", description: "The object to omit from." },
        { type: "array", items: { type: "string" }, description: "The keys to drop." },
      ],
      output: "object",
      pure: true,
      markdownDescription:"Returns a new object with the listed top-level keys removed.",
      examples: [
        "{ \"$omit\": [{ \"$var\": \"user\" }, [\"password\"]] }",
      ],
    },
    mapValues: {
      compile: true,
      output: "object",
      pure: true,
      markdownDescription:"Transforms each value of an object, keeping its keys. Each iteration exposes the value as `item` and its key as `key` (rename via the `item`/`key` siblings).\n`do` runs as steps: an array is a step sequence whose last value (or a `$return`'s) is the value's result.",
      examples: [
        "{ \"$mapValues\": { \"$var\": \"scores\" }, \"do\": { \"$multiply\": [{ \"$var\": \"item\" }, 2] } }",
      ],
      siblings: {
        item: {
          type: "string",
          default: "item",
          description: "Variable name for the current value (default `\"item\"`).",
        },
        key: {
          type: "string",
          default: "key",
          description: "Variable name for the current key (default `\"key\"`).",
        },
        do: {
          required: true,
          lazy: true,
          description: "Steps or expression run for each value; its result is the value under the same key.",
        },
      },
    },
    fromEntries: {
      output: "object",
      pure: true,
      markdownDescription:"Builds an object from `[{ key, value }]` pairs (the inverse of `entries`). Also accepts `[key, value]` tuple arrays.",
      examples: [
        "{ \"$fromEntries\": { \"$var\": \"pairs\" } }",
      ],
    },
    groupBy: {
      tuple: 2,
      prefixItems: [
        { type: "array", description: "The array of objects to group." },
        { type: "string", description: "The key (dot-path) to group by." },
      ],
      output: "object",
      pure: true,
      markdownDescription:"Groups an array of objects by a key. Returns an object keyed by group values.",
      outputDescription: "An object mapping each distinct group-key (stringified) to the **array** of items in that group.",
      examples: [
        "{ \"$groupBy\": [{ \"$var\": \"users\" }, \"role\"] }",
      ],
    },
    merge: {
      type: "array",
      items: { type: "object" },
      output: "object",
      pure: true,
      markdownDescription:"Shallow-merges objects into one (later keys win). For nested objects use `deepMerge`; to concatenate arrays, `flatten` them with `depth: 1`.",
      examples: [
        "{ \"$merge\": [{ \"$var\": \"defaults\" }, { \"theme\": \"dark\" }] }",
      ],
    },
    deepMerge: {
      type: "array",
      items: { type: "object" },
      output: "object",
      pure: true,
      markdownDescription:"Recursively merges multiple objects (later keys win). Nested plain objects merge; arrays and primitive values are replaced. For a shallow merge use `merge`.",
      examples: [
        "{ \"$deepMerge\": [{ \"$var\": \"defaults\" }, { \"$var\": \"overrides\" }] }",
      ],
    },
} as const satisfies JexsNodeSchema;

/** `$mapValues`: its body run for each of the object's values, the results under the same keys. */
class MapValues implements Run {
  constructor(private readonly read: Run<readonly unknown[]>, private readonly body: Run) {}
  run(context: Context): unknown {
    return andThen(this.read.run(context), ([obj, item, key]) => {
      if (!isObject(obj)) return {};
      const keys = Object.keys(obj);
      const result: Record<string, unknown> = {};
      return andThen(inOrder(keys.length,
        at => this.body.run(childScope(context, String(item), obj[keys[at]], String(key), keys[at])),
        (v, at) => { setOwn(result, keys[at], v); }), () => result);
    });
  }
}

export class ObjectNode extends Node implements Methods<typeof schema> {
  static schema = schema;

  keys(value: unknown): string[] {
    if (isObject(value)) return Object.keys(value);
    if (Array.isArray(value)) return value.map((_, at) => String(at));
    return [];
  }

  values(value: unknown): unknown[] {
    if (isObject(value)) return Object.values(value);
    if (Array.isArray(value)) return value;
    return [];
  }

  entries(value: unknown): { key: string; value: unknown }[] {
    if (isObject(value)) return Object.entries(value).map(([key, val]) => ({ key, value: val }));
    if (Array.isArray(value)) return value.map((val, at) => ({ key: String(at), value: val }));
    return [];
  }

  pick(obj: Record<string, unknown>, keys: List): Record<string, unknown> {
    const result: Record<string, unknown> = {};
    for (const k of keys) {
      const key = toStringValue(k);
      if (Object.hasOwn(obj, key)) setOwn(result, key, obj[key]);
    }
    return result;
  }

  omit(obj: Record<string, unknown>, keys: List): Record<string, unknown> {
    const drop = new Set(toStrings(keys));
    const result: Record<string, unknown> = {};
    for (const key of Object.keys(obj)) if (!drop.has(key)) setOwn(result, key, obj[key]);
    return result;
  }

  mapValues(c: StepCompiler): Run {
    return new MapValues(c.slots(["$mapValues", "item", "key"]), c.steps(c.step.do));
  }

  fromEntries(entries: unknown): Record<string, unknown> {
    const result: Record<string, unknown> = {};
    for (const e of toArray(entries)) {
      if (isObject(e) && "key" in e) setOwn(result, toStringValue(e.key), e.value);
      else if (Array.isArray(e) && e.length === 2) setOwn(result, toStringValue(e[0]), e[1]);
      else throw new Error(`$fromEntries takes { key, value } or [key, value] entries, got ${JSON.stringify(e)}`);
    }
    return result;
  }

  groupBy(arr: List, key: string): Record<string, unknown[]> {
    const result: Record<string, unknown[]> = {};
    for (const item of arr) {
      const groupKey = isObject(item) ? toStringValue(getNestedValue(item, key)) : "";
      if (!Object.hasOwn(result, groupKey)) setOwn(result, groupKey, []);
      result[groupKey].push(item);
    }
    return result;
  }

  merge(list: List): Record<string, unknown> {
    const result: Record<string, unknown> = {};
    for (const obj of list) {
      if (!isObject(obj)) throw new Error("merge takes objects: to concatenate arrays, use `flatten` with `depth: 1`");
      for (const key of Object.keys(obj)) setOwn(result, key, obj[key]);
    }
    return result;
  }

  deepMerge(list: List): Record<string, unknown> {
    const result: Record<string, unknown> = {};
    for (const obj of list) {
      if (isObject(obj)) mergeInto(result, obj);
    }
    return result;
  }
}

/** Recursively merge `source` into `target`, cloning before recursing so the
 *  input objects are never mutated. Arrays and primitives replace (later wins). */
function mergeInto(target: Record<string, unknown>, source: Record<string, unknown>): void {
  for (const key of Object.keys(source)) {
    const sv = source[key];
    const tv = Object.hasOwn(target, key) ? target[key] : undefined;
    if (isObject(tv) && isObject(sv)) {
      const merged = { ...tv };
      mergeInto(merged, sv);
      setOwn(target, key, merged);
    } else {
      setOwn(target, key, sv);
    }
  }
}
