/**
 * What an op's schema asks of a step's values, read once per op (its `Plan`),
 * and the coercions and checks the compiler builds from it.
 *
 * Every key of a step is resolved, except the lazy ones, which the method gets
 * as written. The declared slots are coerced to their type by the rules every
 * value is read through (`toNumberValue`, ...), and checked: enum, pattern,
 * tuple arity, required, and the variant a sibling belongs to. A key the schema
 * does not declare is resolved and handed over as it is.
 */

import type { JexsMethodSchema, JexsOutput, JexsPropertySchema, JexsType } from "./schema.js";
import { variantKeyValue, variantMode } from "./schema.js";
import { Html, isNumberArray, isObject, toBooleanValue, toNumberValue, toStringValue } from "./helpers.js";

/** What a value must be, and how it is coerced to it. */
export interface Check {
  types?: readonly JexsType[];
  /** `types` as bits (see `valueBits`), 0 for none: what a check tests. */
  mask: number;
  enum?: readonly unknown[];
  /** The types `enum` has values of, as bits: on a slot of several types the
   *  enum limits only those, and leaves the others open. */
  enumMask: number;
  pattern?: RegExp;
  /** Shown when a value misses the pattern: what the slot takes. */
  about?: string;
  /** A tuple's least and most operands. */
  arity?: readonly [number, number];
  /** A tuple's typed positions. */
  positions?: readonly (Check | undefined)[];
  /** An array's items: checked, not coerced, and only when outputs are checked too. */
  items?: Check;
  /** No enum, pattern or arity: a value of one of `types` passes as it is. */
  plain: boolean;
  /** What nothing (`undefined`, or `null` where `"null"` is no type) becomes:
   *  the default, else the first type's empty value. Null where nothing is
   *  refused: a required value, a tuple, an enum or a pattern. */
  empty: (() => unknown) | null;
}

/** A sibling declared only inside a value-selected variant: given only while
 *  `key` holds one of `values` (or would, by its default). */
export interface Gate {
  key: string;
  values: unknown[];
  /** False for a property whose values only add siblings, never refuse them. */
  exclusive: boolean;
}

/**
 * What a slot takes when the step leaves it out, or an expression makes it as
 * nothing: its default, a refusal (it is required), nothing (an optional or
 * variant-only sibling), or, for the op's own value with neither, what its
 * check makes of nothing: its type's empty value (`Check.empty`), or a refusal.
 */
export type Missing =
  | { kind: "default"; value: unknown }
  | { kind: "refuse" }
  | { kind: "absent" }
  | { kind: "check" };

export interface Slot {
  key: string;
  lazy: boolean;
  check: Check | undefined;
  missing: Missing;
  gate: Gate | undefined;
  /** For a variant-only sibling, the values of the gate's key it is required under. */
  requiredUnder: unknown[];
  /** Required only when the step writes this sibling: one a variant selected by
   *  that sibling's presence requires (`type` with `host`). */
  requiredWith: string | undefined;
}

/** What checks a value as it arrives: coerces it to its slot's type, or throws. Null for a slot that checks nothing. */
export type Checker = ((v: unknown) => unknown) | null;

/** An op's checkers: one per slot (null for a lazy one), and one per tuple position. */
export interface Readers {
  slots: readonly Checker[];
  positions: readonly Checker[];
}

const NO_STEP: Readonly<Record<string, unknown>> = Object.freeze({});

/** A tuple position past the tuple's least, made as nothing: it stays nothing. */
const STAYS_MISSING = (): undefined => undefined;

/**
 * The checker for one slot: a closure for a plain scalar type, the whole check
 * otherwise. Nothing (see `isNothing`) becomes what `missing` gives, else the
 * check's empty value, else it is refused.
 */
export function checker(check: Check | undefined, op: string, at: At, withItems: boolean, missing: (() => unknown) | null): Checker {
  if (!check) return missing === null ? null : v => (v === undefined ? missing() : v);
  const nothing = missing ?? check.empty;
  const one = check.types?.length === 1 ? check.types[0] : undefined;
  if (check.plain && (!withItems || check.items === undefined) && (one === "number" || one === "string" || one === "boolean")) {
    return v => (typeof v === one ? v : nothing !== null && isNothing(v, check) ? nothing() : coerceTo(v, one, op, at));
  }
  return v => (nothing !== null && isNothing(v, check) ? nothing() : coerce(v, check, op, at, withItems));
}

/** How an op's step is read: every key its schema declares, in order. */
export interface Plan {
  /** The op key as a step writes it (`"$gt"`). */
  key: string;
  /** Every declared key, the op's own first. */
  slots: readonly Slot[];
  declared: ReadonlySet<string>;
  /** How many arguments a tuple value spreads into: its most items. 0 hands the value over whole. */
  width: number;
  /** The slots, by index, only a variant allows. */
  gated: readonly number[];
  /** For each of `gated`, the index of the slot that selects its variant, or -1. */
  owners: readonly number[];
  /** The siblings' keys, in the plan's order: the options a call builds. */
  optionKeys: readonly string[];
  /** The checkers for a value an expression makes, made once: with array items
   *  left alone, and checked too (`validate: "all"`). */
  readers: readonly [Readers, Readers];
  /** The types the op may return, or undefined when that is anything. */
  output: readonly JexsType[] | undefined;
  /** Whether the op compiles itself (`compile: true`). */
  compiler: boolean;
  /** Whether the op neither writes its scope nor keeps it (`pure: true`). */
  pure: boolean;
  /** Whether the op changes the value it is handed in place (`edits: true`). */
  edits: boolean;
}

type Defs = Readonly<Record<string, Record<string, unknown>>> | undefined;

/**
 * The `Plan` for op `op` from its schema: its own key, its siblings, and the
 * siblings its variants declare, each with the gate of the variant it sits in.
 * The first declaration of a key wins, so a sibling declared at the root is never
 * gated by a variant repeating it.
 */
export function buildPlan(op: string, method: JexsMethodSchema, defs: Defs): Plan {
  const slots = flattenSlots(op, method);
  const gated = slots.flatMap((slot, i) => (slot.gate ? [i] : []));
  const arity = slots[0].check?.arity;
  const key = `$${op}`;
  const width = arity !== undefined && arity[1] !== Infinity ? arity[1] : 0;
  const readers = (withItems: boolean): Readers => {
    const own = slots[0].check;
    const min = own?.arity?.[0] ?? 0;
    return {
      slots: slots.map((slot, i) => (slot.lazy ? null : checker(slot.check, key, i === 0 ? key : slot.key, withItems, whenMissing(slot, key, NO_STEP)))),
      positions: Array.from({ length: width }, (_, j) => checker(own?.positions?.[j], key, j, withItems, j >= min ? STAYS_MISSING : null)),
    };
  };
  return {
    key,
    slots,
    declared: new Set(slots.map(slot => slot.key)),
    width,
    gated,
    owners: gated.map(i => slots.findIndex(slot => slot.key === slots[i].gate!.key)),
    optionKeys: slots.slice(1).map(slot => slot.key),
    readers: [readers(false), readers(true)],
    output: outputTypes(method, defs),
    compiler: method.compile === true,
    pure: method.pure === true,
    edits: method.edits === true,
  };
}

function flattenSlots(op: string, method: JexsMethodSchema): Slot[] {
  const key = `$${op}`;
  const found = new Map<string, Slot>();
  const add = (name: string, prop: JexsPropertySchema, gate: Gate | undefined, beside?: string): void => {
    // A hint is for the editor: at runtime the key is as undeclared.
    if (prop.hint) return;
    const known = found.get(name);
    if (known === undefined) {
      found.set(name, buildSlot(name, prop, gate, beside, name === key));
    } else if (known.gate && gate && known.gate.key === gate.key) {
      // The same sibling in another variant of the same property: allowed by
      // either, required under those that require it, and taking what either
      // takes (a filter's `type` and an oscillator's are different words).
      known.gate.values.push(...gate.values);
      if (prop.required) known.requiredUnder.push(...gate.values);
      known.check = mergeChecks(known.check, buildCheck(prop));
    }
  };
  const visit = (name: string, prop: JexsPropertySchema, gate: Gate | undefined, beside?: string): void => {
    add(name, prop, gate, beside);
    addVariants(name, prop, gate);
  };
  const addVariants = (name: string, prop: JexsPropertySchema, gate: Gate | undefined): void => {
    const byValue = variantMode(prop) === "value";
    for (const [variant, scope] of Object.entries(prop.variants ?? {})) {
      if (byValue) {
        // Given only while `name` holds this value. A value's own variants can
        // only select by a sibling's presence, so each is a sibling under it too.
        const inner = { key: name, values: [variantKeyValue(prop, variant)], exclusive: prop.exclusive !== false };
        for (const [sibling, sub] of Object.entries(scope.siblings ?? {})) visit(sibling, sub, inner);
        for (const [nested, sub] of Object.entries(scope.variants ?? {})) {
          visit(nested, sub, inner);
          for (const [sibling, under] of Object.entries(sub.siblings ?? {})) visit(sibling, under, inner, nested);
        }
      } else {
        // A sibling-selected variant is a sibling itself, its siblings beside it,
        // and what they require, required only when the step writes the variant.
        visit(variant, scope, gate);
        for (const [sibling, sub] of Object.entries(scope.siblings ?? {})) visit(sibling, sub, gate, variant);
      }
    }
  };

  // The root's declarations first, so they win over a variant's.
  add(key, method, undefined);
  for (const [name, prop] of Object.entries(method.siblings ?? {})) visit(name, prop, undefined);
  addVariants(key, method, undefined);
  return [...found.values()];
}

function buildSlot(key: string, prop: JexsPropertySchema, gate: Gate | undefined, beside: string | undefined, own: boolean): Slot {
  const lazy = prop.lazy === true || prop.steps === true;
  const required = prop.required === true;
  // A variant-only sibling is required only under its variant (`requiredUnder`),
  // and one beside another only with that other (`requiredWith`).
  const missing: Missing = gate ? { kind: "absent" }
    : prop.default !== undefined ? { kind: "default", value: prop.default }
    : required && beside === undefined ? { kind: "refuse" }
    : own ? { kind: "check" }
    : { kind: "absent" };
  return {
    key,
    lazy,
    check: lazy ? undefined : buildCheck(prop),
    missing,
    // The slot's own copy: a variant's siblings share its gate, and another
    // variant declaring this one too widens only this one's.
    gate: gate && { ...gate, values: [...gate.values] },
    requiredUnder: gate && required && beside === undefined ? [...gate.values] : [],
    requiredWith: required ? beside : undefined,
  };
}

/** What a slot two variants declare differently takes: what either takes. A
 *  check of one but not the other leaves it unchecked. */
function mergeChecks(a: Check | undefined, b: Check | undefined): Check | undefined {
  if (a === undefined || b === undefined) return undefined;
  const types = a.types && b.types ? [...new Set([...a.types, ...b.types])] : undefined;
  const enums = a.enum && b.enum ? [...new Set([...a.enum, ...b.enum])] : undefined;
  if (!types && !enums) return undefined;
  const pattern = a.pattern?.source === b.pattern?.source ? a.pattern : undefined;
  return {
    types,
    mask: types ? a.mask | b.mask : 0,
    enum: enums,
    enumMask: enums ? a.enumMask | b.enumMask : 0,
    pattern,
    about: a.about,
    arity: undefined,
    positions: undefined,
    items: undefined,
    plain: enums === undefined && pattern === undefined,
    empty: a.empty,
  };
}

function buildCheck(prop: JexsPropertySchema): Check | undefined {
  let types: readonly JexsType[] | undefined;
  let arity: readonly [number, number] | undefined;
  let positions: (Check | undefined)[] | undefined;
  if (prop.tuple !== undefined) {
    types = ["array"];
    arity = typeof prop.tuple === "number" ? [prop.tuple, prop.tuple] : [prop.tuple[0], prop.tuple[1]];
    positions = prop.prefixItems?.map(buildCheck);
  } else if (prop.map) {
    types = prop.type === undefined ? ["object"] : typeList(prop.type);
  } else if (prop.properties) {
    types = ["object"];
  } else if (prop.type !== undefined && prop.$ref === undefined) {
    types = typeList(prop.type);
  }
  const pattern = prop.pattern === undefined ? undefined : new RegExp(prop.pattern, "u");
  const items = prop.items && types?.includes("array") ? buildCheck(prop.items) : undefined;
  if (!types && !prop.enum && !pattern && !items) return undefined;
  // Every field set, present or not, so every check has the one shape.
  return {
    types,
    mask: types ? types.reduce((bits, t) => bits | TYPE_BITS[t], 0) : 0,
    enum: prop.enum,
    enumMask: prop.enum ? prop.enum.reduce<number>((bits, v) => bits | valueBits(v), 0) : 0,
    pattern,
    about: pattern ? prop.description ?? prop.markdownDescription : undefined,
    arity,
    positions,
    items,
    plain: prop.enum === undefined && pattern === undefined && arity === undefined,
    empty: prop.required === true || arity !== undefined ? null
      : prop.default !== undefined ? constantly(prop.default)
      : prop.enum !== undefined || pattern !== undefined || types === undefined ? null
      : EMPTY[types[0]],
  };
}

const constantly = (value: unknown) => (): unknown => value;

/** Each type's empty value; an array or object made anew, as a step may fill it in place. */
const EMPTY: Record<JexsType, () => unknown> = {
  string: () => "",
  number: () => 0,
  boolean: () => false,
  null: () => null,
  array: () => [],
  object: () => ({}),
};

/** Nothing, as a slot of `check` reads it: `undefined`, or `null` where the
 *  slot checks its value and `"null"` is not one of its types. */
export function isNothing(value: unknown, check: Check | undefined): boolean {
  return value === undefined || (value === null && check !== undefined && (check.mask & TYPE_BITS.null) === 0);
}

function typeList(type: JexsType | readonly JexsType[]): readonly JexsType[] {
  return typeof type === "string" ? [type] : type;
}

/** Every type the op may return, across its variants; undefined when any of
 *  them may be anything, or names a shape whose type is not known here. */
function outputTypes(method: JexsMethodSchema, defs: Defs): readonly JexsType[] | undefined {
  const types = new Set<JexsType>();
  let open = false;
  const take = (output: JexsOutput | undefined): void => {
    if (output === undefined || output === "any") { open = true; return; }
    if (typeof output === "string") { types.add(output); return; }
    let type = output.type;
    if (type === undefined && output.$ref?.startsWith("#/$defs/")) {
      const def = defs?.[output.$ref.slice(8)];
      if (typeof def?.type === "string" || Array.isArray(def?.type)) type = def.type as JexsType | JexsType[];
    }
    if (type === undefined) { open = true; return; }
    for (const t of typeList(type)) types.add(t);
  };
  const walk = (scope: JexsMethodSchema): void => {
    for (const variant of Object.values(scope.variants ?? {})) {
      if (variant.output !== undefined) take(variant.output);
      walk(variant);
    }
    for (const sibling of Object.values(scope.siblings ?? {})) walk(sibling);
  };
  take(method.output);
  walk(method);
  return open ? undefined : [...types];
}

/**
 * What a slot takes when its value is made as nothing, in the step `step`: its
 * `missing`, or a refusal when it is required beside a sibling the step writes.
 * Null when the slot's check decides (`missing.kind` is "check").
 */
export function whenMissing(slot: Slot, op: string, step: Readonly<Record<string, unknown>>): (() => unknown) | null {
  const beside = slot.requiredWith;
  if (beside !== undefined && step[beside] !== undefined) return () => { throw needsWithError(op, slot.key, beside); };
  const missing = slot.missing;
  switch (missing.kind) {
    case "default": { const { value } = missing; return () => value; }
    case "refuse": return () => { throw needsError(op, slot.key); };
    case "absent": return () => undefined;
    case "check": return null;
  }
}

/**
 * Check a variant-only sibling against `owner`, the value of the key that
 * selects its variant (undefined when that is not given): refused when given
 * outside its variant, required when its variant is selected and requires it.
 */
export function checkGate(op: string, slot: Slot, owner: unknown, given: boolean): void {
  const gate = slot.gate!;
  const selected = owner === undefined || gate.values.includes(owner);
  if (given) {
    if (!selected && gate.exclusive) throw gateError(op, slot.key, gate);
  } else if (selected && owner !== undefined && slot.requiredUnder.includes(owner)) {
    throw needsUnderError(op, slot.key, gate.key, owner);
  }
}

/** Check an op's result against the types its schema says it returns. */
export function checkOutput(op: string, types: readonly JexsType[], value: unknown): unknown {
  // Markup reads as its text wherever a string is taken, so it is one here.
  if (!types.some(t => isType(value, t) || (t === "string" && value instanceof Html))) {
    throw new Error(`${op} returned ${describe(value)}, but its schema says ${types.join(" or ")}`);
  }
  return value;
}

/** Where a value sits: a key of the step, or a tuple operand by its index. */
export type At = string | number;

/** `at` as a failure names it. Built only on failure, so a check allocates nothing. */
function where(op: string, at: At): string {
  return typeof at === "number" ? `operand ${at + 1}` : at === op ? "its value" : `"${at}"`;
}

// The failures, one wording whichever path finds them.

function typeError(op: string, at: At, types: readonly JexsType[], value: unknown): Error {
  return new Error(`${op}: ${where(op, at)} expects ${types.map(article).join(" or ")}, got ${describe(value)}`);
}

export function arityError(op: string, length: number, min: number, max: number): Error {
  return new Error(`${op} takes ${min === max ? min : max === Infinity ? `at least ${min}` : `${min} to ${max}`} operands, got ${length}`);
}

function enumError(op: string, at: At, values: readonly unknown[], value: unknown): Error {
  return new Error(`${op}: ${where(op, at)} must be one of ${values.map(e => JSON.stringify(e)).join(", ")}, got ${describe(value)}`);
}

function patternError(op: string, at: At, check: Check, value: string): Error {
  return new Error(`${op}: ${where(op, at)} ${JSON.stringify(value)} is not valid. ${check.about ?? `It must match ${check.pattern!.source}`}`);
}

function needsError(op: string, key: string): Error {
  return new Error(`${op} needs ${key === op ? "its value" : named(key)}`);
}

function needsUnderError(op: string, key: string, owner: string, value: unknown): Error {
  return new Error(`${op} needs ${named(key)} with "${owner}": ${JSON.stringify(value)}`);
}

function needsWithError(op: string, key: string, owner: string): Error {
  return new Error(`${op} needs ${named(key)} with \`${owner}\``);
}

/** A key, as a sentence names one: "a `then`", "an `id`". */
function named(key: string): string {
  return `${/^[aeiou]/i.test(key) ? "an" : "a"} \`${key}\``;
}

function gateError(op: string, key: string, gate: Gate): Error {
  return new Error(`${op}: "${key}" applies only with "${gate.key}": ${gate.values.map(v => JSON.stringify(v)).join(" or ")}`);
}

/** Check an array's items against their types: done only when outputs are checked too. */
function checkItems(op: string, at: At, types: readonly JexsType[], list: unknown): void {
  if (!Array.isArray(list)) return;
  for (const item of list) {
    if (!types.some(t => isType(item, t))) {
      throw new Error(`${op}: ${where(op, at)} holds ${describe(item)}, where its items are ${types.join(" or ")}`);
    }
  }
}

/** `value` checked against `check` and coerced to its type, or a failure thrown. */
export function coerce(value: unknown, check: Check, op: string, at: At, withItems: boolean): unknown {
  if (check.empty !== null && isNothing(value, check)) return check.empty();
  let v = value;
  if (check.mask !== 0 && (valueBits(v) & check.mask) === 0) {
    v = check.types!.length === 1 ? toType(v, check.types![0]) : coerceToFirst(v, check.types!);
    if (v === REFUSED) throw typeError(op, at, check.types!, value);
  }
  if (check.arity) {
    const list = v as ArrayLike<unknown>;
    const [min, max] = check.arity;
    if (list.length < min || list.length > max) throw arityError(op, list.length, min, max);
    if (check.positions) v = coercePositions(list, check.positions, min, op, withItems);
  }
  if (check.enum && (valueBits(v) & check.enumMask) !== 0 && !check.enum.includes(v)) throw enumError(op, at, check.enum, v);
  if (check.pattern && typeof v === "string" && !check.pattern.test(v)) throw patternError(op, at, check, v);
  if (withItems && check.items?.types) checkItems(op, at, check.items.types, v);
  return v;
}

/** A tuple with each typed position coerced, copied only if one changes, since
 *  the array may be a variable's own. A position past the tuple's least may be
 *  missing: nothing there stays `undefined`. */
function coercePositions(list: ArrayLike<unknown>, positions: readonly (Check | undefined)[], min: number, op: string, checkItems: boolean): ArrayLike<unknown> {
  let out = list;
  const end = Math.min(positions.length, list.length);
  for (let i = 0; i < end; i++) {
    const check = positions[i];
    if (check === undefined) continue;
    const before = list[i];
    // An operand already of its one type, and checked for nothing else, passes as it is.
    if (check.plain && (valueBits(before) & check.mask) !== 0) continue;
    const v = i >= min && isNothing(before, check) ? undefined : coerce(before, check, op, i, checkItems);
    if (v !== before) {
      if (out === list) out = Array.from(list);
      (out as unknown[])[i] = v;
    }
  }
  return out;
}

const TYPE_BITS: Record<JexsType, number> = { string: 1, number: 2, boolean: 4, null: 8, array: 16, object: 32 };

/** The types `value` is, as bits: one `typeof` and no loop, since every check
 *  of every step runs it. A typed array is both an array and an object. */
function valueBits(value: unknown): number {
  switch (typeof value) {
    case "string": return 1;
    case "number": return 2;
    case "boolean": return 4;
    case "object":
      if (value === null) return 8;
      if (Array.isArray(value)) return 16;
      return isNumberArray(value) ? 48 : 32;
    default: return 0;
  }
}

const REFUSED = Symbol("refused");

/** Text as the number it is written as, whole: `"7d"` and `""` are no number,
 *  where `parseFloat` would read 7 and nothing would read 0. */
function textNumber(text: string): number | typeof REFUSED {
  const trimmed = text.trim();
  const n = trimmed === "" ? NaN : Number(trimmed);
  return Number.isNaN(n) ? REFUSED : n;
}

/** A value that says true or false as a flag: a number, or text that spells one
 *  (`"true"`, `"false"`, `"1"`, `"0"`, `""`), as a query string or an attribute
 *  gives it. Other text is a mistake, not a truthy value. */
function textFlag(value: unknown): boolean | typeof REFUSED {
  if (typeof value === "number") return toBooleanValue(value);
  if (typeof value !== "string") return REFUSED;
  const text = value.trim().toLowerCase();
  if (text === "true" || text === "1") return true;
  if (text === "false" || text === "0" || text === "") return false;
  return REFUSED;
}

/**
 * `value`, not of `type`, coerced to it, or `REFUSED`. A scalar coerces by the
 * usual rules, except that text becomes a number only when it is wholly one, and
 * a boolean only when it spells one (see `textFlag`); an array or a plain object
 * never becomes a string or a number. `null` and nothing are of no type but
 * `"null"`, so they become none here: a slot that is not required takes them as
 * its empty value before coercing (`Check.empty`).
 */
function toType(value: unknown, type: JexsType): unknown {
  if (value === null || value === undefined) return REFUSED;
  const scalar = typeof value !== "object" || value instanceof Date || value instanceof Html;
  switch (type) {
    case "string": return scalar ? toStringValue(value) : REFUSED;
    case "number": return !scalar ? REFUSED : typeof value === "string" ? textNumber(value) : toNumberValue(value);
    case "boolean": return textFlag(value);
    default: return REFUSED;
  }
}

/** `value`, not of `type`, coerced to it, or a failure thrown. */
function coerceTo(value: unknown, type: JexsType, op: string, at: At): unknown {
  const v = toType(value, type);
  if (v === REFUSED) throw typeError(op, at, [type], value);
  return v;
}

/** For a value of each scalar kind, the types it becomes, in order: the one that
 *  loses nothing first, so `"1"` is the number 1 before it is the flag `true`. */
const CONVERSIONS: Readonly<Record<string, readonly JexsType[]>> = {
  string: ["number", "boolean"],
  number: ["string", "boolean"],
  boolean: ["string", "number"],
};

/**
 * A text, number or flag of none of a slot's types, as the first of them that
 * takes it, as a slot of that one type would: a slider's `"1.5"` for a number
 * or an array of points is 1.5. Nothing else becomes one of several types.
 */
function coerceToFirst(value: unknown, types: readonly JexsType[]): unknown {
  for (const type of CONVERSIONS[typeof value] ?? []) {
    if (!types.includes(type)) continue;
    const v = toType(value, type);
    if (v !== REFUSED) return v;
  }
  return REFUSED;
}

function isType(value: unknown, type: JexsType): boolean {
  switch (type) {
    case "string": return typeof value === "string";
    case "number": return typeof value === "number";
    case "boolean": return typeof value === "boolean";
    case "null": return value === null;
    case "array": return Array.isArray(value) || isNumberArray(value);
    case "object": return isObject(value);
  }
}

function article(type: JexsType): string {
  return type === "null" ? "null" : type === "array" || type === "object" ? `an ${type}` : `a ${type}`;
}

function describe(value: unknown): string {
  if (value === undefined) return "nothing";
  if (Array.isArray(value) || isNumberArray(value)) return "an array";
  if (typeof value === "object" && value !== null) {
    // An instance by its class (a Blob, a Date), plain data as an object.
    const proto: unknown = Object.getPrototypeOf(value);
    const name = proto === Object.prototype || proto === null ? "" : value.constructor?.name ?? "";
    return name ? `${/^[aeiou]/i.test(name) ? "an" : "a"} ${name}` : "an object";
  }
  return JSON.stringify(value) ?? String(value);
}
