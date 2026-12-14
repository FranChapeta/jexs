/**
 * Author-facing schema types for Node classes.
 *
 * Each Node subclass declares `static schema: JexsNodeSchema` describing the
 * handler methods on the class. `@jexs/core/schema` turns these into JSON
 * Schema, which `jexs schema` writes to a project's `.jexs/` for the editor and
 * the MCP server.
 */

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
  examples?: unknown[];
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
   * the primary key's hover (as a "Returns:" line) and by the MCP `describe_op`
   * tool. Use it for non-obvious return shapes, e.g. `$fetch` with `full: true`,
   * which resolves to the whole response rather than its body.
   */
  outputDescription?: string;
  siblings?: Record<string, JexsPropertySchema>;
}

/**
 * A Node class's `static schema` is the dependentSchemas map keyed by handler name.
 * The generator wraps this in { type: "object", dependentSchemas: ... } on emit.
 */
export type JexsNodeSchema = Record<string, JexsMethodSchema>;
