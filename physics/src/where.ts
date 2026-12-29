/** Which entities a `where` finds, by their properties: the same queries `$storage` of @jexs/client takes. */

import { isObject } from "@jexs/core";
import type { EntityStore } from "./EntityStore.js";

type Bound = number | string;

const RANGE_WORDS = ["min", "max", "above", "below"];

const isBound = (value: unknown): value is Bound => typeof value === "string" || (typeof value === "number" && !Number.isNaN(value));

function checkValue(op: string, field: string, value: unknown): void {
  if (isBound(value) || typeof value === "boolean" || value === null) return;
  throw new Error(`$${op}: \`${field}\` is compared with a number, text, true, false or null, not ${Array.isArray(value) ? "a list" : String(value)}`);
}

/** Whether a value is within the bounds that are given. A number is only within numbers, and text within text. */
function makeRange(op: string, field: string, spec: Record<string, unknown>): (value: unknown) => boolean {
  const words = Object.keys(spec), unknown = words.find(word => !RANGE_WORDS.includes(word));
  if (words.length === 0 || unknown !== undefined) {
    throw new Error(`$${op}: \`${field}\` takes a value, \`has\`, or a range of \`min\`, \`max\`, \`above\` and \`below\`${unknown === undefined ? "" : `, not \`${unknown}\``}`);
  }
  const { min, max, above, below } = spec;
  if (min !== undefined && above !== undefined) throw new Error(`$${op}: \`${field}\` takes \`min\` or \`above\`, not both`);
  if (max !== undefined && below !== undefined) throw new Error(`$${op}: \`${field}\` takes \`max\` or \`below\`, not both`);
  const low = above ?? min, high = below ?? max;
  for (const bound of [low, high]) {
    if (bound !== undefined && !isBound(bound)) throw new Error(`$${op}: a range of \`${field}\` is between numbers or text, not ${String(bound)}`);
  }
  /** Under 0 when `a` comes before `b`, or NaN when one is a number and the other text. */
  const compare = (a: unknown, b: unknown): number =>
    typeof a === "number" && typeof b === "number" ? a - b
      : typeof a === "string" && typeof b === "string" ? (a < b ? -1 : a > b ? 1 : 0)
        : NaN;
  return value => isBound(value)
    && (low === undefined || (above === undefined ? compare(value, low) >= 0 : compare(value, low) > 0))
    && (high === undefined || (below === undefined ? compare(value, high) <= 0 : compare(value, high) < 0));
}

/**
 * Whether an entity has all that `where` says: each field a value, a range as `{ min, max, above, below }`, or a list
 * with an item in it as `{ has: item }`. `read` gives a property of an entity, and what comes after a dot is looked for in that.
 */
export function compileWhere(
  op: string, where: unknown, read: (store: EntityStore, slot: number, prop: string) => unknown,
): (store: EntityStore, slot: number) => boolean {
  if (!isObject(where)) throw new Error(`$${op}: \`where\` is a query, { field: value }, not ${Array.isArray(where) ? "a list" : String(where)}`);
  const checks = Object.entries(where).map(([field, wanted]) => {
    const [prop, ...path] = field.split(".");
    let isWanted = (value: unknown): boolean => value === wanted;
    if (!isObject(wanted)) checkValue(op, field, wanted);
    else if ("has" in wanted) {
      const { has: item, ...rest } = wanted;
      if (Object.keys(rest).length > 0) throw new Error(`$${op}: \`${field}\` takes \`has\` alone, not with a range`);
      checkValue(op, field, item);
      isWanted = value => Array.isArray(value) ? value.includes(item) : value === item;
    } else isWanted = makeRange(op, field, wanted);

    return (store: EntityStore, slot: number): boolean => {
      let value = read(store, slot, prop);
      for (const part of path) value = isObject(value) && Object.hasOwn(value, part) ? value[part] : null;
      return isWanted(value ?? null);
    };
  });
  return (store, slot) => checks.every(check => check(store, slot));
}
