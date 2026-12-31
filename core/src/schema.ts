/**
 * Author-facing schema types for Node classes.
 *
 * Each Node subclass declares `static schema: JexsNodeSchema` describing the
 * handler methods on the class. `@jexs/core/schema` turns these into JSON
 * Schema, which `jexs schema` writes to a project's `.jexs/` for the editor and
 * the MCP server.
 */

import type { Context } from "./nodes/Node.js";
import type { NumberArray } from "./helpers.js";

export type JexsType = "string" | "number" | "boolean" | "array" | "object" | "null";
/**
 * What a method resolves to: a type name, or a schema describing the value's
 * shape, inline or as a `$ref` to one of the Node's `schemaDefs`
 * (`{ $ref: "#/$defs/_dbConnection" }`). A schema routes by its `type` (a
 * `$ref`'s by the def's `type`), exactly as the bare name would, and is shown
 * to readers as the shape. A `$ref` to another Node's def gives the def's `type`
 * beside it (`{ type: "object", $ref: "#/$defs/_blob" }`), since only the Node's
 * own defs are known where its schema is read.
 */
export type JexsOutput = JexsType | "any" | JexsPropertySchema;

/**
 * Schema for a single property. Used for sibling properties under a method, and
 * (extended by JexsMethodSchema) for the method's primary key itself.
 *
 * By default a typed property accepts EITHER its declared type OR a nested
 * expression object. Set `literal: true` to reject expressions and require
 * the literal value only.
 *
 * `type` may be a single primitive (`"string"`) or an array of primitives
 * (`["string", "boolean"]`) when a handler accepts multiple literal types —
 * e.g. `dateNow` accepts either a format string OR `true` (shorthand for ms).
 */
export interface JexsPropertySchema {
  type?: JexsType | readonly JexsType[];
  enum?: readonly unknown[];
  /** Regular expression a literal string value must match (JSON Schema `pattern`).
   *  Constrains only the literal; an expression in the slot is not checked. */
  pattern?: string;
  items?: JexsPropertySchema;
  description?: string;
  markdownDescription?: string;
  examples?: readonly unknown[];
  /** Direct JSON Pointer ref into the combined schema's $defs (e.g. `"#/$defs/_routeNode"`).
   *  A ref to a Node's def, like a `type`, takes the data it describes or a step
   *  producing it (one whose output fits the def's `type`), unless `literal`. */
  $ref?: string;
  /**
   * The step is invalid without this property. Valid on a SIBLING (or a key inside
   * a nested `properties` block), not on the primary key, which is the dispatch
   * trigger and always present.
   *
   * Emits a JSON Schema `required` on the enclosing object, so a missing property
   * is reported where the step is written. Declared inside a `variants` entry it is
   * gated by that variant's discriminator, so it applies only to that operation.
   *
   * Mark a property required only when the handler itself refuses to run without
   * it. A value that merely has a default, or one the node can source elsewhere at
   * runtime (e.g. a `from` that `emailConnect` may already have supplied), is not
   * required here: the schema cannot see that state and would report a valid step
   * as broken.
   */
  required?: boolean;

  // Markers — resolved by the generator, never emitted verbatim.
  /** Strict literal. Opt out of implicit type-or-expression wrapping, for a
   *  slot whose node does not resolve a step there. */
  literal?: boolean;
  /** The handler gets this slot as written and resolves it itself, when and
   *  where it chooses: a branch only one side of which runs, a template run per
   *  item, a condition read anew each round. Implied by `steps`. Its type, when
   *  given, describes the slot for the editor and is not checked at runtime. */
  lazy?: boolean;
  /** Documents the slot for the editor only: the runtime resolves it as it does
   *  any key the op does not declare, and checks nothing, so the op reads it
   *  with the step's other keys. For an op that takes open-ended keys, as `$tag`
   *  takes attributes, whose types are hints rather than rules. */
  hint?: boolean;
  /** Fixed-arity tuple. Items default to anyVal (any literal OR expression). */
  tuple?: number | readonly [number, number];
  /** Per-position schemas for a tuple (draft 2020-12 `prefixItems`): each entry
   *  types one slot by index, letting a tuple carry e.g. an `enum` on one position.
   *  Pairs with `tuple` for arity; slots past the list (when `tuple`'s max exceeds
   *  its length) fall back to anyVal. */
  prefixItems?: readonly JexsPropertySchema[];
  /** A map: the KEYS are names the node keeps verbatim (variable names, header
   *  names, case labels) and the VALUES are expressions. Keys without `$` are never
   *  ops, so a literal map is plain data; the slot may also hold a step that
   *  resolves to an object (`{ "$var": "headers" }`). It validates like an object
   *  slot, and marks the keys as names for the reader.
   *
   *  `map` describes the KEYS; a `type` alongside it describes the CONTAINER:
   *
   *    map: true                            an object (the default)
   *    map: true, type: "object"            the same, spelled out
   *    map: true, type: ["object","array"]  one map or a list of them
   *    map: true, type: "array"             a list of maps only
   */
  map?: boolean;
  /** Strictly an array of step expressions. */
  steps?: boolean;
  /** Nested object with a declared inner shape (e.g. a file filter's `{ name, extensions }`). Emits
   *  `{ type: "object", properties, additionalProperties }`. `additionalProperties`
   *  defaults to `false` so typos in the nested keys are caught. */
  properties?: Record<string, JexsPropertySchema>;
  /** Companion to `properties`: override the default `additionalProperties: false`
   *  (e.g. set `true` to allow arbitrary extra keys). */
  additionalProperties?: boolean;
  /**
   * Operations selected through THIS property. A variant belongs to the property
   * it discriminates on, the same way everywhere it appears:
   *
   *   - value-mode (`enum` present, `type: "boolean"`, or `variantBy: "value"`):
   *     the variant key is a value of this property. `{ "type": "light" }` selects
   *     the `light` variant of a `type` sibling. A key is matched against the value
   *     it spells, so a boolean or number enum works (`"true"` selects `true`). A
   *     boolean works as `enum: [true, false]` would, so `"true"` and `"false"` are
   *     its only keys; with no `enum`, a `number` type converts the key the same way.
   *   - sibling-mode (otherwise): the variant key names a root sibling whose
   *     PRESENCE selects it. That sibling is the variant's own input, so the
   *     variant's property fields (`type`, `enum`, ...) type it, and its own
   *     `variants` discriminate on it in turn.
   *
   * Valid on a method's primary key, on a sibling, and on a variant. A value-mode
   * variant is a value, not a property, so the variants nested under it can only
   * be sibling-mode. Not valid inside nested `properties`, `items`, `prefixItems`
   * or a Node's `commonSiblings`; the build rejects those.
   *
   * Every variant is a JexsMethodSchema: it may declare `siblings` (enforced only
   * while it is selected), nested `variants`, and an `output` (see
   * JexsMethodSchema for how outputs resolve).
   */
  variants?: Record<string, JexsMethodSchema>;
  /** Override the inferred discriminator mode. Defaults: an `enum` or a boolean means
   *  "value", otherwise "sibling"; a boolean whose variants are other siblings'
   *  presence says "sibling". */
  variantBy?: "sibling" | "value";
  /**
   * Presence-selected variants only: at least one of them must be given wherever
   * this scope applies. With `exclusive: true` as well, exactly one, as a timer's
   * period is `every` or `rate` but never both or neither.
   */
  requireVariant?: boolean;
  /**
   * The value the handler uses when this property is absent. Emitted as the JSON
   * Schema `default` (editors offer it), and it selects: the value-mode variant
   * for this value also applies when the property is omitted, so
   * `{ "$fetch": "/x" }` is treated as `method: "GET"`. Must be one of the `enum`
   * values when there is an `enum`.
   */
  default?: unknown;
  /**
   * Value-mode variants are EXCLUSIVE by default: a sibling declared only inside
   * this property's variants is refused when the property holds a literal value
   * (or is absent and its `default` is a value) whose variant does not declare
   * it, so `{ "$fetch": "/x", "body": ... }` is an error because `GET` sends no
   * body. A value from an expression refuses nothing, since it could be any of
   * them. Siblings declared outside these variants are never refused. Set
   * `false` for a property whose values only ADD known siblings on top of
   * arbitrary ones (ElementNode's `tag`, where any attribute is valid).
   *
   * Presence-selected variants combine freely unless this is `true`, which allows
   * at most one of them at a time (and, with `requireVariant`, exactly one).
   */
  exclusive?: boolean;
}

/**
 * A method's schema. Inherited JexsPropertySchema fields describe the PRIMARY
 * KEY (the dispatch trigger). `siblings` describes properties that may appear
 * alongside the primary key. `output` declares the method's resolved return
 * type — captured now, cross-method type-checking lands later.
 *
 * For multi-op methods, declare `variants` (see JexsPropertySchema): on the
 * primary key they select by its value or by a sibling's presence, and on a
 * sibling they select by that sibling's value.
 *
 * The output resolves from the most specific selected scope that declares one:
 *
 *   1. a selected variant of this scope (recursively, its own rules first);
 *   2. otherwise a selected value-variant of one of this scope's siblings, the
 *      first declared sibling winning;
 *   3. otherwise this scope's own `output`, or, when it has none, the enclosing
 *      scope's rules continue.
 *
 * So `{ "$fetch": ..., "full": true, "stream": "lines" }` resolves through the `full`
 * variant (an object) even though `stream: "lines"` alone narrows to a stream, and a
 * variant that omits `output` inherits both the enclosing output and the
 * enclosing siblings' refinements.
 *
 * Universal keys (`$as`, `$catch`) are NOT listed here — they're injected once at
 * the combined schema's top level.
 */
export interface JexsMethodSchema extends JexsPropertySchema {
  output?: JexsOutput;
  /**
   * Human-readable description of what this method resolves to. Surfaced in
   * the primary key's hover (as a "Returns:" line) and by the MCP
   * `describe_expression` tool. Use it for non-obvious return shapes, e.g. `$fetch` with `full: true`,
   * which resolves to the whole response rather than its body.
   */
  outputDescription?: string;
  siblings?: Record<string, JexsPropertySchema>;
  /**
   * The op compiles itself: its method is called once per step as the template
   * compiles, with a `StepCompiler`, and returns what each run of the step does.
   * For an op that decides what of its step runs (a branch, a loop body), so
   * that runs its compiled form directly.
   */
  compile?: true;
  /**
   * The op reads its scope and gives a value, and does nothing else to it: it
   * writes no variable there and holds on to it no longer than its call (or the
   * promise it returns). A loop whose body runs only such ops reuses one scope
   * for all its items instead of making one each. With `validate: "all"`, a
   * method is handed a scope it cannot write, which stops working once the call
   * settles; an op that compiles itself is trusted, as it runs steps in its scope.
   */
  pure?: true;
  /**
   * The op changes the value it is handed in place (a tuple's first operand,
   * else the whole value), unless the step says `clone: true`. A template kept
   * compiled that holds that value compiles anew the next time it runs. With
   * `validate: "all"`, an op not marked so that changes an array or object it is
   * handed fails.
   */
  edits?: true;
}

/**
 * A Node class's `static schema` is the dependentSchemas map keyed by handler name.
 * The generator wraps this in { type: "object", dependentSchemas: ... } on emit.
 */
export type JexsNodeSchema = Record<string, JexsMethodSchema>;

// ── Method argument types ────────────────────────────────────────────────────
//
// What a node method takes, read off its op's schema, which the node declares
// `as const` so its literal types survive. The resolver calls a method as
//
//   method(...value, options, context, step)
//
// - `value`: the op key's value. A tuple's items come one per argument, every
//   place filled (one past what the step gives is `undefined`); any other value
//   comes whole.
// - `options`: the siblings, by name, each with its default when not given, and
//   any key the step gives that the schema does not declare. Lazy slots come as
//   written, for the method to run (`runSteps`) when it chooses.
// - `context`, then `step`, the step as written.
//
// Every value is resolved, coerced to its declared type and checked first, so
// the method holds no resolving or checking of its own.

/** The step a method runs, as written. */
export type Step = Readonly<Record<string, unknown>>;

/** What a node method takes, from its op's schema. */
export type Args<S> = [...ValueArgs<S>, options: Options<S>, context: Context, step: Step];

/**
 * The methods a schema declares, each typed from its op's schema (with the
 * node's `commonSiblings`, if any), for a node class to implement:
 *
 *   class MathNode extends Node implements Methods<typeof schema> { ... }
 *
 * TypeScript checks each method's parameters against its schema, but a class
 * method's parameters are not inferred, so each method spells its own.
 */
export type Methods<S, Common = {}> = {
  [K in keyof S]: S[K] extends { compile: true } ? (c: StepCompiler) => Run : (...args: Args<S[K] & { siblings: Common }>) => unknown;
};

/**
 * A compiled step: `run` gives its value in `context`, or a promise of it.
 * Usually a small class instance, holding what the step needs as fields and
 * sharing `run` with every step of its kind, which costs far less than a closure
 * over the same values.
 */
export interface Run<T = unknown> {
  run(context: Context): T | Promise<T>;
}

/** What an op that compiles itself (`compile: true`) is handed, once per step, as its template compiles. */
export interface StepCompiler {
  /** The step as written. */
  readonly step: Step;
  /** A key the op declares (its own value under its `$` key), as the schema reads it: resolved, coerced and checked, its default when the step leaves it out. */
  slot(key: string): Run;
  /** Several declared keys read at once, as `slot` reads each: a run giving their values in order. */
  slots(keys: readonly string[]): Run<readonly unknown[]>;
  /** A declared key's value when the step writes it out (or leaves it to its default) as a scalar; undefined when an expression gives it. */
  fixed(key: string): { value: unknown } | undefined;
  /** A template run as steps: an array in order, yielding its last value or a `$return`'s. At a template's top level it compiles the first time it runs, so a branch never taken is never compiled; in a loop's body, at once. */
  steps(template: unknown): Run;
  /** A template resolved as one value. */
  value(template: unknown): Run;
  /** Several templates, each as `value` compiles it. */
  values(templates: readonly unknown[]): Run[];
  /** `steps`, compiled apart, with whether anything in it may keep or write its scope: a loop may reuse one scope across items only when not. */
  body(template: unknown): { run: Run; keeps: boolean };
}

/** The op key's value as arguments: a tuple's items one each, padded to its
 *  most (those past its least may be `undefined`), any other value whole. */
export type ValueArgs<S> =
  S extends { tuple: infer N }
    ? number extends MaxOf<N> ? [value: unknown[]]
      : SpreadTuple<S extends { prefixItems: infer I extends readonly unknown[] } ? I : readonly [], MinOf<N>, MaxOf<N>>
    : [value: SlotValue<S>];

/** The siblings, by name: those the schema declares, typed, and any other the step gives. */
export type Options<S> =
  & SiblingFields<S>
  & Omit<VariantFields<S> & UnionToIntersection<SiblingVariants<S>>, keyof SiblingsOf<S>>
  & Readonly<Record<string, unknown>>;

type MaxOf<N> = N extends number ? N : N extends readonly [unknown, infer B extends number] ? B : 0;

type SpreadTuple<I extends readonly unknown[], Min extends number, Max extends number, Acc extends unknown[] = []> =
  Acc["length"] extends Max ? Acc
    : I extends readonly [infer H, ...infer R]
      ? SpreadTuple<R, Min, Max, [...Acc, Below<Acc["length"], Min> extends true ? SlotValue<H> : SlotValue<H> | undefined]>
      : SpreadTuple<readonly [], Min, Max, [...Acc, unknown]>;

/** Whether `A` is less than `B`, both small whole numbers. */
type Below<A extends number, B extends number, C extends unknown[] = []> =
  C["length"] extends B ? false : C["length"] extends A ? true : Below<A, B, [...C, unknown]>;

/** A value as the runtime hands it over: resolved and coerced to its declared
 *  type, or as written for a lazy slot. */
export type SlotValue<P> =
  P extends { lazy: true } | { steps: true } ? unknown :
  P extends { enum: readonly (infer E)[] } ? E | TypeValue<Exclude<TypesOf<P>, TypeName<E>>> :
  P extends { prefixItems: infer I extends readonly unknown[]; tuple: infer N } ? TupleValue<I, MinOf<N>> :
  P extends { tuple: unknown } ? unknown[] :
  P extends { map: true } ? (P extends { type: unknown } ? unknown : Record<string, unknown>) :
  P extends { type: unknown } ? TypeValue<TypesOf<P>> :
  unknown;

/** A property's declared types, one or several. */
type TypesOf<P> = P extends { type: infer T } ? (T extends readonly (infer U)[] ? U : T) : never;

/** The type an enum value is of. An enum limits only the types its values are
 *  of, so on a slot of several types the others stay open. */
type TypeName<E> =
  E extends string ? "string" :
  E extends number ? "number" :
  E extends boolean ? "boolean" :
  E extends null ? "null" :
  never;

type TypeValue<T> =
  T extends "string" ? string :
  T extends "number" ? number :
  T extends "boolean" ? boolean :
  T extends "null" ? null :
  T extends "array" ? List :
  T extends "object" ? Record<string, unknown> :
  unknown;

/** What an `"array"` slot hands a method: an array, or a typed array of numbers as the platform holds it. */
export type List = unknown[] | NumberArray;

type MinOf<N> = N extends number ? N : N extends readonly [infer A extends number, unknown] ? A : 0;

/** The typed positions, those past the tuple's minimum optional. */
type TupleValue<I extends readonly unknown[], Min extends number, Acc extends unknown[] = []> =
  Acc["length"] extends Min
    ? [...Acc, ...{ -readonly [K in keyof I]?: SlotValue<I[K]> }]
    : I extends readonly [infer H, ...infer R] ? TupleValue<R, Min, [...Acc, SlotValue<H>]> : Acc;

type SiblingsOf<M> = M extends { siblings: infer S } ? S : {};

/** Present when the step must give it or the schema has a default for it. */
type Present<P> = P extends { required: true } ? true : P extends { default: {} | null } ? true : false;

type SiblingFields<M> = SiblingsOf<M> extends infer S
  ? { [K in keyof S as Present<S[K]> extends true ? K : never]: SlotValue<S[K]> }
    & { [K in keyof S as Present<S[K]> extends true ? never : K]?: SlotValue<S[K]> }
  : never;

type IsValueMode<P> =
  P extends { variantBy: "value" } ? true :
  P extends { variantBy: "sibling" } ? false :
  P extends { enum: unknown } ? true :
  P extends { type: "boolean" } ? true :
  false;

/** The siblings a property's variants add, all optional: a sibling-selected
 *  variant is a sibling itself, and any variant may declare siblings of its own. */
type VariantFields<P> = P extends { variants: infer V }
  ? (IsValueMode<P> extends true ? {} : { [K in keyof V]?: SlotValue<V[K]> })
    & UnionToIntersection<{ [K in keyof V]: Partial<SiblingFields<V[K]>> & VariantFields<V[K]> }[keyof V]>
  : {};

type SiblingVariants<M> = SiblingsOf<M> extends infer S ? { [K in keyof S]: VariantFields<S[K]> }[keyof S] | {} : {};

type UnionToIntersection<U> = (U extends unknown ? (u: U) => void : never) extends (i: infer I) => void ? I : never;

/** The values a property can hold, where they can be listed: its `enum`, or
 *  `true` and `false` for a boolean, which works as that enum would. */
export function knownValues(spec: JexsPropertySchema): readonly unknown[] | undefined {
  return spec.enum ?? (spec.type === "boolean" ? [true, false] : undefined);
}

/**
 * The one place the discriminator mode is decided: a property whose values can
 * be listed (an `enum`, or a boolean) has variant keys that are values,
 * otherwise they name siblings tested for presence.
 */
export function variantMode(spec: JexsPropertySchema): "sibling" | "value" {
  return spec.variantBy ?? (knownValues(spec) ? "value" : "sibling");
}

/** The value a value-mode variant key stands for: the known value it spells (an
 *  `enum` entry, or a boolean's `true` or `false`), so a boolean or number matches
 *  its real value, or, where the values cannot be listed, the key converted by
 *  the property's `type`. Undefined when the values are listed and the key
 *  spells none of them. */
export function variantKeyValue(owner: JexsPropertySchema, key: string): unknown {
  const values = knownValues(owner);
  if (values) return values.find(e => String(e) === key);
  if (owner.type === "number" && key.trim() !== "" && Number.isFinite(Number(key))) return Number(key);
  return key;
}
