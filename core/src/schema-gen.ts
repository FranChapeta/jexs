/**
 * Schema generation, exported as `@jexs/core/schema`.
 *
 * `jexs schema` (server's schema-build.ts) builds each installed package's
 * schema from its node classes with `buildPackageSchema`, merges them with
 * `mergePackageSchemas`, and writes the project's `.jexs/combined.schema.json`
 * (the editor's) and `.jexs/schema.json` (the MCP server's):
 *
 *   import { buildPackageSchema, mergePackageSchemas } from "@jexs/core/schema";
 *   import { coreNodes } from "@jexs/core";
 *   const merged = mergePackageSchemas([buildPackageSchema(coreNodes(), "@jexs/core"), ...]);
 *
 * Not imported by any runtime path — kept separate from Resolver/Node so the
 * client bundle doesn't pull it in.
 */

import type { Node } from "./nodes/Node.js";
import { GLOBAL_KEYS, KEY_PREFIX } from "./Resolver.js";
import { isObject } from "./helpers.js";
import type {
  JexsMethodSchema, JexsPropertySchema, JexsType,
} from "./schema.js";
import { knownValues, variantKeyValue, variantMode } from "./schema.js";

// ── Shared $defs and refs ──────────────────────────────────────────────────────

/**
 * Shared $defs.
 *
 * Typed-or-expr variants (`strOrExpr`, `numOrExpr`, …) take their `else` branch
 * to a per-output-type filtered exprFlat (e.g. `exprFlat_string`). That way a
 * slot declared `type: "string"` accepts either a literal string or a nested
 * expression whose method declares `output: "string"` or `"any"`. Methods with
 * no `output:` annotation are treated as "any" and appear in every variant.
 *
 * `anyVal` / `steps` keep referencing the unfiltered `exprFlat` since they don't
 * constrain output type.
 *
 * An object is a step when it has a `$` key and plain data otherwise, so the two
 * branch apart: a step goes to `exprFlat`, and data goes to `dataVal`, whose
 * values are checked in turn. The branches exclude each other, so every value is
 * validated exactly once and validation stays linear in depth.
 *
 * `objOrExpr` is an object slot (and a `map: true` slot): a data object, or a
 * step whose output is an object. A map's keys are names the node keeps verbatim
 * (variables, headers, case labels), which data keys already are.
 */
const IS_DATA = { propertyNames: { not: { pattern: "^\\" + KEY_PREFIX } } };

/** Data that may carry global keys beside its own, as a menu item carries a
 *  `$catch` for its `do`: it names no op. A lone `$return` is still a step. */
const NAMES_NO_OP = {
  propertyNames: {
    not: { pattern: `^\\${KEY_PREFIX}(?!(?:${[...GLOBAL_KEYS].filter(k => k !== "return").join("|")})$)` },
  },
};

export const sharedDefs = {
  anyVal: {
    if: { type: "object" },
    then: { if: IS_DATA, then: { $ref: "#/$defs/dataVal" }, else: { $ref: "#/$defs/exprFlat" } },
    else: {
      if: { type: "array" },
      then: { items: { $ref: "#/$defs/anyVal" } },
      else: {},
    },
  },
  dataVal: {
    type: "object",
    additionalProperties: { $ref: "#/$defs/anyVal" },
  },
  objOrExpr: {
    if: { type: "object", ...IS_DATA },
    then: { $ref: "#/$defs/dataVal" },
    else: { $ref: "#/$defs/exprFlat_object" },
  },
  strOrExpr:   { if: { type: "string"  }, then: {}, else: { $ref: "#/$defs/exprFlat_string"  } },
  numOrExpr:   { if: { type: "number"  }, then: {}, else: { $ref: "#/$defs/exprFlat_number"  } },
  boolOrExpr:  { if: { type: "boolean" }, then: {}, else: { $ref: "#/$defs/exprFlat_boolean" } },
  nullOrExpr:  { if: { type: "null"    }, then: {}, else: { $ref: "#/$defs/exprFlat_null"    } },
  arrayOrExpr: { if: { type: "array"   }, then: {}, else: { $ref: "#/$defs/exprFlat_array"   } },
  // An array of expressions, or a single one. `runSteps` normalizes a lone
  // expression into a one-step sequence, so both shapes run identically and the
  // slot stays type-checked either way (an untyped slot would accept anything).
  steps: {
    if: { type: "array" },
    then: { items: { $ref: "#/$defs/exprFlat" } },
    else: { $ref: "#/$defs/exprFlat" },
  },
} as const;

/** The name of a Node-contributed def a `$ref` points at, or undefined for a
 *  shared def or an `exprFlat` variant. */
function nodeDefName(ref: string): string | undefined {
  const name = ref.match(/^#\/\$defs\/(.+)$/)?.[1];
  if (name === undefined || name in sharedDefs || name === "exprFlat" || name.startsWith("exprFlat_")) return undefined;
  return name;
}

const REF = {
  anyVal:      { $ref: "#/$defs/anyVal"      },
  dataVal:     { $ref: "#/$defs/dataVal"     },
  objOrExpr:   { $ref: "#/$defs/objOrExpr"   },
  strOrExpr:   { $ref: "#/$defs/strOrExpr"   },
  numOrExpr:   { $ref: "#/$defs/numOrExpr"   },
  boolOrExpr:  { $ref: "#/$defs/boolOrExpr"  },
  nullOrExpr:  { $ref: "#/$defs/nullOrExpr"  },
  arrayOrExpr: { $ref: "#/$defs/arrayOrExpr" },
  steps:       { $ref: "#/$defs/steps"       },
  exprFlat:    { $ref: "#/$defs/exprFlat"    },
} as const;

/** Output-filtered variants, used by enum and typed-array else branches in
 *  expandProperty (object slots reach `exprFlat_object` through `objOrExpr`). */
const FILTERED_REF: Record<Exclude<JexsType, "object">, EmittedSchema> = {
  string:  { $ref: "#/$defs/exprFlat_string"  },
  number:  { $ref: "#/$defs/exprFlat_number"  },
  boolean: { $ref: "#/$defs/exprFlat_boolean" },
  array:   { $ref: "#/$defs/exprFlat_array"   },
  null:    { $ref: "#/$defs/exprFlat_null"    },
};

// ── Property expansion ─────────────────────────────────────────────────────────

export type EmittedSchema = Record<string, unknown>;

/** The `exprFlat` variants a package's slots point at beyond the one per type,
 *  recorded as the slots are expanded so the merge builds exactly those: one per
 *  Node def a slot is typed by, and one per set of types a slot takes several of. */
export interface StepVariants {
  defs: string[];
  typeSets: JexsType[][];
}

/** StepVariants while they are collected, keyed so each is recorded once. */
interface Needs {
  defs: Set<string>;
  typeSets: Map<string, JexsType[]>;
}

/** The name of the variant for a slot taking any of `types`: `boolean_string`. */
function typeSetName(types: readonly JexsType[]): string {
  return [...new Set(types)].sort().join("_");
}

const METADATA_KEYS = ["description", "markdownDescription", "examples", "default"] as const;

function liftMetadata(prop: JexsPropertySchema, target: EmittedSchema): void {
  for (const k of METADATA_KEYS) {
    if (prop[k] !== undefined) target[k] = prop[k];
  }
}

function typeOrExprRef(t: JexsType): EmittedSchema {
  switch (t) {
    case "string":  return { ...REF.strOrExpr   };
    case "number":  return { ...REF.numOrExpr   };
    case "boolean": return { ...REF.boolOrExpr  };
    case "null":    return { ...REF.nullOrExpr  };
    case "array":   return { ...REF.arrayOrExpr };
    case "object":  return { ...REF.objOrExpr   };
  }
}

/**
 * Transforms an author-facing JexsPropertySchema into an emitted JSON Schema
 * fragment. Markers like `tuple`, `map`, `steps`, `literal` are resolved away.
 * The `exprFlat` variants it points steps at are recorded in `needs`.
 */
export function expandProperty(prop: JexsPropertySchema, needs: Needs): EmittedSchema {
  if (prop.default !== undefined && prop.enum && !prop.enum.includes(prop.default)) {
    throw new Error(`default ${JSON.stringify(prop.default)} is not one of the enum values ${JSON.stringify(prop.enum)}.`);
  }

  // Direct $ref: emit the ref with metadata. $ref siblings are evaluated in
  // JSON Schema 2020-12, so markdownDescription stays accessible for hover. A
  // Node's def describes data, so like any typed slot this one also takes a step
  // producing it, unless `literal`; the merge points `exprFlat_<def>` at the
  // expressions that fit (see mergePackageSchemas). The shared defs already
  // tell steps from data themselves.
  if (prop.$ref) {
    const def = nodeDefName(prop.$ref);
    const takesSteps = def !== undefined && !prop.literal;
    if (takesSteps) needs.defs.add(def);
    const out: EmittedSchema = takesSteps
      ? { if: NAMES_NO_OP, then: { $ref: prop.$ref }, else: { $ref: `#/$defs/exprFlat_${def}` } }
      : { $ref: prop.$ref };
    liftMetadata(prop, out);
    return out;
  }

  // Nested object with a declared inner shape (e.g. a file filter's `{ name, extensions }`). One
  // level of `properties` + `additionalProperties` (default false to catch
  // typos). Values recurse via expandProperty; `additionalProperties: false`
  // carries no recursive catch-all, so this is safe for the depth budget. A step
  // in its place resolves to the object, so it is checked as one with an object
  // output instead.
  if (prop.properties) {
    const props: Record<string, EmittedSchema> = {};
    const required: string[] = [];
    for (const [k, v] of Object.entries(prop.properties)) {
      props[k] = expandNested(v, `nested property "${k}"`, needs);
      if (v.required) required.push(k);
    }
    const shape: EmittedSchema = {
      type: "object",
      properties: props,
      additionalProperties: prop.additionalProperties ?? false,
    };
    if (required.length > 0) shape.required = required;
    const out: EmittedSchema = {
      if: { type: "object", ...IS_DATA },
      then: shape,
      else: { $ref: "#/$defs/exprFlat_object" },
    };
    liftMetadata(prop, out);
    return out;
  }

  if (prop.tuple !== undefined) {
    const [min, max] = typeof prop.tuple === "number"
      ? [prop.tuple, prop.tuple]
      : [prop.tuple[0], prop.tuple[1]];
    const out: EmittedSchema = {
      type: "array",
      minItems: min,
      maxItems: max,
    };
    // `prefixItems` types each slot by index (draft 2020-12). Slots past the
    // list — a variadic tail, when `max` exceeds its length — fall back to anyVal;
    // without a prefix, every slot is anyVal (any literal OR expression).
    if (prop.prefixItems) {
      out.prefixItems = prop.prefixItems.map((p, i) => expandNested(p, `tuple slot ${i}`, needs));
      if (max > prop.prefixItems.length) out.items = { ...REF.anyVal };
    } else {
      out.items = { ...REF.anyVal };
    }
    liftMetadata(prop, out);
    return out;
  }

  if (prop.map) {
    // `map` says the keys are names; `type` says which CONTAINER shapes are
    // accepted. A map is an object slot (`objOrExpr`), and `array` present means a
    // list of maps. The one-or-many shape is emitted inline rather than as its own
    // $defs entry, since dedupeShapes hoists any shape that gains a second use.
    const types = prop.type === undefined
      ? []
      : Array.isArray(prop.type) ? prop.type : [prop.type];
    const acceptsArray = types.includes("array");
    const acceptsObject = types.length === 0 || types.includes("object");

    let out: EmittedSchema;
    if (!acceptsArray) {
      out = { ...REF.objOrExpr };                              // a map
    } else if (!acceptsObject) {
      out = { type: "array", items: { ...REF.objOrExpr } };    // a list of maps
    } else {
      out = {                                                  // either (query `data`)
        if: { type: "array" },
        then: { items: { ...REF.objOrExpr } },
        else: { ...REF.objOrExpr },
      };
    }
    liftMetadata(prop, out);
    return out;
  }

  if (prop.steps === true) {
    const out: EmittedSchema = { ...REF.steps };
    liftMetadata(prop, out);
    return out;
  }

  // Multi-type (e.g. ["string", "boolean"]): accept any of those literal types
  // OR a nested expression. If `enum` is set, it constrains the types it has a
  // value of: string values limit the strings, and `true` alone limits the
  // booleans to it, while a type with no value in it is left open.
  // A listed `object` or `array` has its contents checked: a data object's values
  // and an array's items as values (as `items` types them, when given), and an
  // object with a `$` key as the step it is.
  if (Array.isArray(prop.type)) {
    const types = [...prop.type];
    if (prop.literal) {
      const out: EmittedSchema = { type: types };
      if (prop.enum) out.enum = [...prop.enum];
      liftMetadata(prop, out);
      return out;
    }
    // type-or-expr: literal type accepted; else a step returning one of the
    // types, through the variant the merge builds for this set of them.
    const scalars = types.filter(t => t !== "object" && t !== "array");
    const values = prop.enum ?? [];
    const limited = scalars.filter(t => values.some(v => t === "integer" ? Number.isInteger(v) : t === "null" ? v === null : typeof v === t));
    const literalBranch: EmittedSchema = limited.length > 0
      ? { if: { type: limited.length === 1 ? limited[0] : limited }, then: { enum: [...values] }, else: {} }
      : {};
    const set = typeSetName(types);
    if (set.includes("_")) needs.typeSets.set(set, types);
    const steps: EmittedSchema = { $ref: `#/$defs/exprFlat_${set}` };
    let out: EmittedSchema = scalars.length > 0
      ? { if: { type: scalars }, then: literalBranch, else: steps }
      : steps;
    if (types.includes("array")) {
      const items = prop.items ? expandNested(prop.items, "items", needs) : { ...REF.anyVal };
      out = { if: { type: "array" }, then: { items }, else: out };
    }
    if (types.includes("object")) out = { if: { type: "object", ...IS_DATA }, then: { ...REF.dataVal }, else: out };
    liftMetadata(prop, out);
    return out;
  }

  if (prop.enum && prop.type === "string") {
    if (prop.literal) {
      const out: EmittedSchema = { type: "string", enum: [...prop.enum] };
      liftMetadata(prop, out);
      return out;
    }
    const out: EmittedSchema = {
      if: { type: "string" },
      then: { enum: [...prop.enum] },
      else: { ...FILTERED_REF.string },
    };
    liftMetadata(prop, out);
    return out;
  }

  if (prop.pattern !== undefined && prop.type === "string") {
    const out: EmittedSchema = prop.literal
      ? { type: "string", pattern: prop.pattern }
      : { if: { type: "string" }, then: { pattern: prop.pattern }, else: { ...FILTERED_REF.string } };
    liftMetadata(prop, out);
    return out;
  }

  if (prop.literal && prop.type) {
    const out: EmittedSchema = { type: prop.type };
    if (prop.enum) out.enum = [...prop.enum];
    if (prop.items && prop.type === "array") out.items = expandNested(prop.items, "items", needs);
    liftMetadata(prop, out);
    return out;
  }

  if (prop.type === "array" && prop.items) {
    const out: EmittedSchema = {
      if: { type: "array" },
      then: { items: expandNested(prop.items, "items", needs) },
      else: { ...FILTERED_REF.array },
    };
    liftMetadata(prop, out);
    return out;
  }

  if (prop.type && typeof prop.type === "string") {
    const out: EmittedSchema = typeOrExprRef(prop.type);
    liftMetadata(prop, out);
    return out;
  }

  const out: EmittedSchema = { ...REF.anyVal };
  liftMetadata(prop, out);
  return out;
}

/** A value inside a property (a nested key, an array item, a tuple slot). Variants
 *  select through a step's own keys, so one declared down here could never be
 *  selected and is rejected rather than silently ignored. */
function expandNested(prop: JexsPropertySchema, where: string, needs: Needs): EmittedSchema {
  if (prop.variants) {
    throw new Error(`variants are valid on a method's primary key, its siblings and its variants, not on a ${where}.`);
  }
  return expandProperty(prop, needs);
}

// ── Package schema build ───────────────────────────────────────────────────────

/**
 * The compiled schema for a single package — the artifact each package emits
 * to its dist/schema.json. Multiple packages' PackageSchemas can be merged into
 * a CombinedSchema via mergePackageSchemas().
 */
export interface PackageSchema {
  $schema: string;
  packageName?: string;
  byKey: Record<string, EmittedMethodSchema>;
  byNode: Record<string, EmittedNodeSchema>;
  /** Raw $defs entries contributed by individual Nodes. Names starting with `_`
   *  are internal helpers; non-underscored names are added to the combined
   *  schema's top-level `anyOf` as root-matchable branches. */
  extraDefs?: Record<string, EmittedSchema>;
  /** method key → owning Node class. `byNode` reversed, so naming an op's class
   *  is a lookup rather than a scan of every class's key list. */
  keyNode?: Record<string, string>;
  /** method key → its siblings with prose, flattened from the authored schema
   *  (own + per-variant + the Node's `commonSiblings`). Documentation only: the
   *  validating form of the same information is `properties`/`allOf`/`$ref`. */
  siblingDocs?: Record<string, SiblingDoc[]>;
  /** method key → the keys its value and its siblings take inside them, such as
   *  the events in `$tag`'s `events`. Documentation only, for searching. */
  keyDocs?: Record<string, KeyDoc[]>;
  /** The `exprFlat` variants this package's slots point at, for the merge to build. */
  stepVariants?: StepVariants;
}

export interface EmittedMethodSchema {
  properties: Record<string, EmittedSchema>;
  output?: string;
  /** The shape the method resolves to, when it declares one: documentation only
   *  (`output` holds its type, which is what routing reads). Stripped on merge. */
  outputSchema?: JexsPropertySchema;
  outputDescription?: string;
  /** Build-only: the output as ordered rules, the first whose condition holds
   *  deciding, used by the filtered-variant loop for output narrowing. Absent when
   *  `output` alone decides. Stripped on emit. */
  variantOutputs?: VariantOutput[];
  /** Build-only: the operations selected by the primary key's VALUE, for the
   *  hover "Operations" list. Operations selected by a sibling's presence are
   *  documented on that sibling in `siblingDocs` instead. Stripped. */
  variantDocs?: ValueDoc[];
  /** Conditional sibling constraints for variants methods. Emitted (real schema). */
  allOf?: EmittedSchema[];
  /** Siblings the handler refuses to run without. Emitted (real schema): the entry
   *  is applied to the whole step via `dependentSchemas`, so this reports a missing
   *  property on the step itself. Variant-specific ones live in `allOf` instead. */
  required?: string[];
  /** Shared `commonSiblings` block, attached on merge (2020-12 evaluates $ref siblings). */
  $ref?: string;
  /** Per-handler catch-all for undeclared siblings, attached on merge. */
  additionalProperties?: EmittedSchema;
  /** Refuses a second op key on the step, attached on merge. */
  patternProperties?: Record<string, false>;
}

/** One output rule: while `cond` holds (and no earlier rule's does), the method
 *  resolves to `output`, or to one of them when it is a list (absent means any).
 *  Each is a type name, with its declared shape after a colon (see routeName).
 *  `when` is `cond` before emitting, kept so rules that can never hold together
 *  are recognised. Build-only. */
export interface VariantOutput {
  cond: EmittedSchema;
  when: WhenTest[];
  output?: string | string[];
}

/** An operation selected by a property's value, for documentation. */
export interface ValueDoc {
  value: unknown;
  output?: string;
  /** The shape it resolves to, when the operation declares one. */
  outputSchema?: JexsPropertySchema;
  outputDescription?: string;
  description?: string;
}

/**
 * Compressed representation: the list of handler-key method names a Node class
 * owns. Consumers wanting a full dispatch JSON Schema can build it from a
 * combined schema's byKey (the siblings) and vp (the primary value):
 *
 *   const nodeSchema = {
 *     type: "object",
 *     properties: Object.fromEntries(byNode[name].map(k => [`$${k}`, { $ref: `#/vp/${k}` }])),
 *     dependentSchemas: Object.fromEntries(byNode[name].map(k => [`$${k}`, { $ref: `#/byKey/${k}` }])),
 *   };
 */
export type EmittedNodeSchema = string[];

// ── Method normalization ───────────────────────────────────────────────────────

/** One discriminator test on the way to a variant: a VALUE test when `value` is
 *  present (the key holds exactly that value), otherwise a PRESENCE test. */
export interface WhenTest {
  key: string;
  value?: unknown;
  /** `value` is the property's `default`, so the test also holds when the key is absent. */
  default?: true;
}

/**
 * One node of a method's authored tree, with every discriminator rule already
 * applied: the method itself (the root), one of its variants, or a variant of one
 * of its siblings. The emitted schema, the sibling-host index and the sibling docs
 * are all folds over this tree, so the rules for which property a variant tests
 * and what it registers live in `normalizeMethod` alone.
 */
interface Scope {
  /** The variant key; the method key at the root. */
  name: string;
  schema: JexsMethodSchema;
  /** The tests that select this scope, outermost first. Empty at the root. */
  when: WhenTest[];
  /** Every test in `when`, emitted and composed. Null at the root, which is always selected. */
  cond: EmittedSchema | null;
  /** A sibling-mode variant IS a sibling carrying the operation's input, so it is
   *  registered as a property and documented as one. */
  trigger: boolean;
  /** Variants selected through this scope's own property. */
  variants: VariantGroup;
  /** Variants selected through this scope's siblings, by sibling, in declaration order. */
  siblingVariants: Map<string, VariantGroup>;
}

/** The variants selected through one property. */
interface VariantGroup {
  /** The property the variants are declared on, and the key it is written as
   *  (null for presence-selected variants under a value, which test no property). */
  owner: JexsPropertySchema;
  subject: string | null;
  /** Where the variants hang: the scope that declares them. */
  parent: Parent;
  scopes: Scope[];
  /** Set when the variants cover every value of the property's `enum` and each
   *  declares its own `output`: the property must hold one of those values, so a
   *  step that names it through an expression still resolves to one of their
   *  outputs rather than to the enclosing fallback. Where that holds, i.e. where
   *  the property is present. */
  covering: Parent | null;
}

/** A scope's direct children: its own variants, then its siblings'. */
function listChildren(scope: Scope): Scope[] {
  return [scope.variants, ...scope.siblingVariants.values()].flatMap(g => g.scopes);
}

function normalizeMethod(methodKey: string, method: JexsMethodSchema): Scope {
  return buildScope(methodKey, method, KEY_PREFIX + methodKey, [], null, false, methodKey);
}

const JEXS_TYPES: readonly JexsType[] = ["string", "number", "boolean", "array", "object", "null"];

/** Outputs declared as a schema, by the (copied) method or variant that declared them. */
const outputShapes = new WeakMap<JexsMethodSchema, JexsPropertySchema>();

/**
 * Copy a method with every `output` given as a schema replaced by its type name,
 * keeping the schema in `outputShapes` for the docs. Expressions route into
 * typed slots by type name only, so everything after this reads names. A `$ref`
 * resolves against the Node's own `schemaDefs`.
 */
function withOutputTypes(method: JexsMethodSchema, defs: Record<string, Record<string, unknown>>, where: string): JexsMethodSchema {
  const copy: JexsMethodSchema = { ...method };
  if (typeof method.output === "object") {
    copy.output = outputType(method.output, defs, where);
    outputShapes.set(copy, method.output);
  }
  if (method.variants) copy.variants = variantsWithOutputTypes(method.variants, defs, where);
  if (method.siblings) {
    copy.siblings = Object.fromEntries(Object.entries(method.siblings).map(([k, p]) =>
      [k, p.variants ? { ...p, variants: variantsWithOutputTypes(p.variants, defs, `${where}.${k}`) } : p]));
  }
  return copy;
}

function variantsWithOutputTypes(
  variants: Record<string, JexsMethodSchema>,
  defs: Record<string, Record<string, unknown>>,
  where: string,
): Record<string, JexsMethodSchema> {
  return Object.fromEntries(Object.entries(variants).map(([k, v]) => [k, withOutputTypes(v, defs, `${where}.${k}`)]));
}

/** The type an output schema routes by: its own `type`, else its `$ref`'s def's,
 *  which must then be one of the Node's own. */
function outputType(schema: JexsPropertySchema, defs: Record<string, Record<string, unknown>>, where: string): JexsType {
  const ref = shapeName(schema);
  const type = schema.type ?? (ref !== undefined ? defs[ref]?.type : undefined);
  const found = JEXS_TYPES.find(t => t === type);
  if (found) return found;
  throw new Error(ref !== undefined
    ? `${where}: output $ref "${schema.$ref}" must name one of this Node's schemaDefs with a single \`type\`, or give that \`type\` beside it.`
    : `${where}: an output schema needs a single \`type\`.`);
}

/** A scope's output as the type name `withOutputTypes` left there. */
function outputName(schema: JexsMethodSchema): string | undefined {
  return typeof schema.output === "object" ? undefined : schema.output;
}

/** The `$defs` name an output schema refers to, if it is a `$ref`. */
function shapeName(shape: JexsPropertySchema | undefined): string | undefined {
  return shape?.$ref?.match(/^#\/\$defs\/(.+)$/)?.[1];
}

/** A scope's output as routing reads it: the type name, followed by the shape it
 *  declares, `array:_color` for a def and `array:{}` for an inline schema, so a
 *  slot typed by a def can refuse a step that declares another shape. */
function routeName(schema: JexsMethodSchema): string | undefined {
  const type = outputName(schema);
  const shape = outputShapes.get(schema);
  return type === undefined || shape === undefined ? type : `${type}:${shapeName(shape) ?? "{}"}`;
}

/** `subject` is the property this scope's own variants test, or null when the
 *  scope is a value (which has no property of its own to test). */
function buildScope(
  name: string,
  schema: JexsMethodSchema,
  subject: string | null,
  when: WhenTest[],
  cond: EmittedSchema | null,
  trigger: boolean,
  methodKey: string,
): Scope {
  const scope: Scope = {
    name, schema, when, cond, trigger,
    variants: { owner: schema, subject, parent: { name, when, cond }, scopes: [], covering: null },
    siblingVariants: new Map(),
  };
  // This scope's own property is present wherever the scope is selected: the
  // primary key always, a trigger by its own test.
  if (schema.variants) scope.variants = childScopes(schema, subject, scope, scope, methodKey);
  for (const [sibling, prop] of Object.entries(schema.siblings ?? {})) {
    if (!prop.variants) continue;
    // A value test already requires the sibling; presence-selected variants of
    // a sibling apply only alongside it, so that presence joins their condition.
    const present = within(scope, { key: sibling });
    const parent = variantMode(prop) === "value" ? scope : present;
    scope.siblingVariants.set(sibling, childScopes(prop, sibling, parent, present, methodKey));
  }
  return scope;
}

/** Where child scopes hang: the parent's name (for errors) and its condition. */
type Parent = Pick<Scope, "name" | "when" | "cond">;

function within(parent: Parent, test: WhenTest): Parent {
  const local = testCond(test);
  return { name: parent.name, when: [...parent.when, test], cond: parent.cond ? { allOf: [parent.cond, local] } : local };
}

/** `present` is where `subject` is known to be present, for the covering rule. */
function childScopes(
  owner: JexsPropertySchema,
  subject: string | null,
  parent: Parent,
  present: Parent,
  methodKey: string,
): VariantGroup {
  const mode = variantMode(owner);
  if (mode === "value" && subject === null) {
    throw new Error(
      `"${methodKey}": the variants under "${parent.name}" select by value, but "${parent.name}" is itself a value, not a property. Only presence-selected variants can nest there.`,
    );
  }
  const variants = Object.entries(owner.variants ?? {});
  const keys = new Set(variants.map(([key]) => key));
  const values = knownValues(owner);
  const covers = mode === "value"
    && values !== undefined
    && values.every(e => keys.has(String(e)))
    && variants.every(([, v]) => v.output !== undefined);
  const scopes = variants.map(([key, variant]) => {
    let test: WhenTest = { key };
    if (mode === "value") {
      const value = variantValue(owner, key, subject!, methodKey);
      test = owner.default !== undefined && owner.default === value
        ? { key: subject!, value, default: true }
        : { key: subject!, value };
    }
    const { when, cond } = within(parent, test);
    // A trigger is a real sibling, so the variants nested under it test IT.
    const trigger = mode === "sibling";
    return buildScope(key, variant, trigger ? key : null, when, cond, trigger, methodKey);
  });
  return { owner, subject, parent, scopes, covering: covers ? present : null };
}

/** `variantKeyValue`, refusing a key that spells none of the listed values. */
function variantValue(owner: JexsPropertySchema, key: string, subject: string, methodKey: string): unknown {
  const value = variantKeyValue(owner, key);
  if (value === undefined && knownValues(owner)) {
    const which = owner.enum ? "enum values" : "values (true, false)";
    throw new Error(`"${methodKey}": variant "${key}" of "${subject}" is not one of its ${which}. Variants selected by a sibling's presence need \`variantBy: "sibling"\` here.`);
  }
  return value;
}

/**
 * A test, emitted. `{ required: ["write"] }` for presence and
 * `{ properties: { type: { const: "light" } }, required: ["type"] }` for a value.
 */
function testCond(test: WhenTest): EmittedSchema {
  const { key } = test;
  // `properties` holds when the key is absent, so a default value's test simply
  // leaves out `required`.
  if (!("value" in test)) return { required: [key] };
  return test.default
    ? { properties: { [key]: { const: test.value } } }
    : { properties: { [key]: { const: test.value } }, required: [key] };
}

/** Every scope under `scope` (not `scope` itself), parents before children. */
function descendants(scope: Scope): Scope[] {
  const out: Scope[] = [];
  for (const child of listChildren(scope)) out.push(child, ...descendants(child));
  return out;
}

// ── Method emission ────────────────────────────────────────────────────────────

/**
 * The validating form of a method. Root siblings go straight into `properties`;
 * a variant's siblings are enforced only under its condition, through `allOf`,
 * with a permissive stub left in `properties` so that one name can carry a
 * different shape in each operation without either clobbering
 * the other. The stub never overwrites an existing entry: a root sibling (e.g.
 * ElementNode's `content`, which routes children to exprFlat) or an earlier
 * variant's stub must survive, with this variant's shape layered on top.
 */
function emitMethod(methodKey: string, root: Scope, common: ReadonlySet<string>, needs: Needs): EmittedMethodSchema {
  const properties: Record<string, EmittedSchema> = { [KEY_PREFIX + methodKey]: expandProperty(root.schema, needs) };
  const required: string[] = [];
  const allOf: EmittedSchema[] = [];

  for (const scope of [root, ...descendants(root)]) {
    if (scope.trigger) properties[scope.name] = expandProperty(scope.schema, needs);
    const gated: Record<string, EmittedSchema> = {};
    const gatedRequired: string[] = [];
    for (const [k, v] of Object.entries(scope.schema.siblings ?? {})) {
      if (!scope.cond) {
        properties[k] = expandProperty(v, needs);
        if (v.required) required.push(k);
        continue;
      }
      if (!(k in properties)) properties[k] = {};
      gated[k] = expandProperty(v, needs);
      if (v.required) gatedRequired.push(k);
    }
    if (scope.cond && Object.keys(gated).length > 0) {
      // `required` rides the SAME gate as the shapes: a sibling a variant cannot
      // run without is only missing while that variant is selected.
      const then: EmittedSchema = { properties: gated };
      if (gatedRequired.length > 0) then.required = gatedRequired;
      allOf.push({ if: scope.cond, then });
    }
    // Presence-selected variants: `requireVariant` needs at least one of them, and
    // `exclusive: true` allows at most one.
    const presence = variantMode(scope.schema) === "sibling" ? Object.keys(scope.schema.variants ?? {}) : [];
    const rules: EmittedSchema[] = [];
    if (scope.schema.requireVariant) {
      if (presence.length === 0) {
        throw new Error(`"${methodKey}": "${scope.name}" sets requireVariant, which needs presence-selected variants to choose from.`);
      }
      rules.push({ anyOf: presence.map(key => ({ required: [key] })) });
    }
    if (scope.schema.exclusive === true && presence.length > 1) {
      const pairs = presence.flatMap((a, i) => presence.slice(i + 1).map(b => ({ required: [a, b] })));
      rules.push({ not: { anyOf: pairs } });
    }
    for (const rule of rules) allOf.push(scope.cond ? { if: scope.cond, then: rule } : rule);
  }
  allOf.push(...exclusions(root, new Set([methodKey, ...common])));

  const entry: EmittedMethodSchema = { properties };
  const output = outputName(root.schema);
  const { outputDescription } = root.schema;
  if (output !== undefined) entry.output = output;
  const shape = outputShapes.get(root.schema);
  if (shape !== undefined) entry.outputSchema = shape;
  if (outputDescription !== undefined) entry.outputDescription = outputDescription;
  const rules = outputRules(root);
  // Nothing after an unconditional rule can decide (a covering primary key's
  // rule shadows the root's own fallback).
  const always = rules.findIndex(r => Object.keys(r.cond).length === 0);
  rules.length = always + 1;
  // A single rule is the root's own `output`, which `output` already says.
  if (rules.length > 1 || rules[0].output !== output) entry.variantOutputs = rules;
  const values = valueDocs(root.variants.scopes, output);
  if (values) entry.variantDocs = values;
  if (allOf.length > 0) entry.allOf = allOf;
  if (required.length > 0) entry.required = required;
  return entry;
}

/**
 * Refusals for exclusive variant siblings (see JexsPropertySchema.exclusive). For
 * each value-selected group, a sibling declared nowhere but inside its variants
 * (anywhere in their subtrees, triggers included) is refused wherever the group
 * applies and its property holds a literal value, or is absent with a `default`,
 * whose variant does not declare it. `open` names siblings that are never
 * refused: the method key and the Node's `commonSiblings`.
 */
function exclusions(root: Scope, open: ReadonlySet<string>): EmittedSchema[] {
  const all = [root, ...descendants(root)];
  const declaring = new Map<string, Scope[]>();
  for (const s of all) {
    for (const name of [...(s.trigger ? [s.name] : []), ...Object.keys(s.schema.siblings ?? {})]) {
      if (!open.has(name)) declaring.set(name, [...(declaring.get(name) ?? []), s]);
    }
  }

  const out: EmittedSchema[] = [];
  for (const group of all.flatMap(s => [s.variants, ...s.siblingVariants.values()])) {
    const subject = group.subject;
    if (subject === null || group.scopes.length === 0 || group.owner.exclusive === false
      || variantMode(group.owner) !== "value") continue;
    // Each scope inside the group, mapped to the value that selects it.
    const valueOf = new Map<Scope, unknown>();
    for (const v of group.scopes) {
      for (const s of [v, ...descendants(v)]) valueOf.set(s, v.when[v.when.length - 1].value);
    }
    // Names confined to the group, bucketed by the values that allow them.
    const buckets = new Map<string, { allowed: unknown[]; names: string[] }>();
    for (const [name, scopes] of declaring) {
      if (!scopes.every(s => valueOf.has(s))) continue;
      const allowed = [...new Set(scopes.map(s => valueOf.get(s)))];
      const key = JSON.stringify(allowed);
      if (!buckets.has(key)) buckets.set(key, { allowed, names: [] });
      buckets.get(key)!.names.push(name);
    }
    for (const { allowed, names } of buckets.values()) {
      const refused = refusedUnless(subject, allowed, group.owner.default);
      out.push({
        if: group.parent.cond ? { allOf: [group.parent.cond, refused] } : refused,
        then: { properties: Object.fromEntries(names.map(n => [n, false])) },
      });
    }
  }
  return out;
}

/** `key` holds a literal outside `allowed`, or is absent while its default is. An
 *  expression (an object) is never refused: it could resolve to any value. */
function refusedUnless(key: string, allowed: unknown[], fallback: unknown): EmittedSchema {
  const outside: EmittedSchema = { not: { anyOf: [{ type: "object" }, { enum: allowed }] } };
  return fallback !== undefined && !allowed.includes(fallback)
    ? { properties: { [key]: outside } }
    : { properties: { [key]: outside }, required: [key] };
}

/**
 * The method's output as ordered rules, the first whose condition holds deciding
 * (the precedence JexsMethodSchema documents): a scope's own variants, then its
 * siblings' variants, then its own `output` when it declares one. A scope with no
 * `output` of its own adds no closing rule, so when none of its descendants
 * match, the enclosing scope's later rules decide; that is how it inherits both
 * the enclosing output and the enclosing siblings' refinements. The root always
 * closes the list, so every step matches some rule.
 *
 * A covering group (see VariantGroup) closes itself too: when its property is
 * present but no value rule matched, the value came from an expression and is
 * still one of the covered ones, so the step resolves to one of their outputs.
 */
function outputRules(scope: Scope): VariantOutput[] {
  const rules: VariantOutput[] = [];
  for (const group of [scope.variants, ...scope.siblingVariants.values()]) {
    const inner = group.scopes.flatMap(outputRules);
    rules.push(...inner);
    if (group.covering) {
      rules.push({ cond: group.covering.cond ?? {}, when: group.covering.when, output: anyOf(inner.map(r => r.output)) });
    }
  }
  if (scope.cond === null || scope.schema.output !== undefined) {
    rules.push({ cond: scope.cond ?? {}, when: scope.when, output: routeName(scope.schema) });
  }
  return rules;
}

/** The outputs a step may have when it has one of `outputs`: a single type, a
 *  list of several, or undefined (any) once any of them is unknown. */
function anyOf(outputs: VariantOutput["output"][]): VariantOutput["output"] {
  const all = new Set<string>();
  for (const o of outputs) {
    if (o === undefined || o === "any") return undefined;
    for (const t of Array.isArray(o) ? o : [o]) all.add(t);
  }
  return all.size === 1 ? [...all][0] : [...all];
}

/** Two rules that test one key against different values can never both hold. */
function disjoint(a: WhenTest[], b: WhenTest[]): boolean {
  return a.some(x => "value" in x && b.some(y => "value" in y && y.key === x.key && y.value !== x.value));
}

/** The value-selected operations among `scopes`, or undefined when they are
 *  selected by presence (and so documented as the siblings they are). A scope
 *  that declares no output shows `inherited`, when given. */
function valueDocs(scopes: Scope[], inherited?: string): ValueDoc[] | undefined {
  if (scopes.length === 0 || scopes[0].trigger || !("value" in scopes[0].when[scopes[0].when.length - 1])) return undefined;
  return scopes.map(s => {
    const output = outputName(s.schema) ?? inherited;
    const shape = outputShapes.get(s.schema);
    const description = s.schema.markdownDescription ?? s.schema.description;
    return {
      value: s.when[s.when.length - 1].value,
      ...(output !== undefined ? { output } : {}),
      ...(shape !== undefined ? { outputSchema: shape } : {}),
      ...(s.schema.outputDescription !== undefined ? { outputDescription: s.schema.outputDescription } : {}),
      ...(description !== undefined ? { description } : {}),
    };
  });
}

/** One sibling key of a method, flattened for documentation consumers. */
export interface SiblingDoc {
  name: string;
  description?: string;
  /** The step is invalid without it. */
  required?: boolean;
  /** What must hold for this sibling to apply, outermost first; absent when it
   *  always applies. `[{ key: "database", value: "connect" }, { key: "host" }]`
   *  reads `database: "connect"` + `host`. */
  when?: WhenTest[];
  /** Set on a sibling whose PRESENCE selects an operation: what it resolves to. */
  output?: string;
  /** The shape it resolves to, when the operation declares one. */
  outputSchema?: JexsPropertySchema;
  outputDescription?: string;
  /** Set on a sibling whose VALUE selects operations: one entry per value. */
  values?: ValueDoc[];
}

/**
 * A method's siblings with the prose the author wrote: this sibling, this
 * description, required or not, when it applies, and what it selects. The EMITTED
 * schema carries all of that too, but scattered by the lowering that makes it
 * valid JSON Schema (shared siblings behind a `$ref`, variant siblings inside
 * `allOf` branches, a description-less stub left in `properties`), so reading it
 * back out would be a lossy round trip.
 */
function buildSiblingDocs(
  methodKey: string,
  root: Scope,
  commonSiblings: Record<string, JexsPropertySchema> | undefined,
): SiblingDoc[] {
  // Keyed by condition + name: one name routinely means different things in
  // different operations (DatabaseTableNode's `table` is an inline document under
  // `register` and a table NAME under `drop`), so they are separate entries.
  const out = new Map<string, SiblingDoc>();

  const add = (name: string, prop: JexsPropertySchema, when: WhenTest[], extra: Partial<SiblingDoc> = {}): void => {
    if (name === methodKey) return;
    const key = JSON.stringify([when, name]);
    if (out.has(key)) return;
    const description = prop.markdownDescription ?? prop.description;
    out.set(key, {
      name,
      ...(description ? { description } : {}),
      ...(prop.required ? { required: true } : {}),
      ...(when.length > 0 ? { when } : {}),
      ...extra,
    });
  };

  const walk = (scope: Scope): void => {
    for (const [name, prop] of Object.entries(scope.schema.siblings ?? {})) {
      const values = valueDocs(scope.siblingVariants.get(name)?.scopes ?? []);
      add(name, prop, scope.when, values ? { values } : {});
    }
    for (const v of listChildren(scope)) {
      // A trigger is the sibling that selects its operation, so the operation is
      // documented here, on it, once: `{ "$file": "x.json", "write": … }`. It
      // applies wherever its own test (the last) is evaluated.
      if (v.trigger) {
        const values = valueDocs(v.variants.scopes);
        const output = outputName(v.schema);
        const shape = outputShapes.get(v.schema);
        add(v.name, v.schema, v.when.slice(0, -1), {
          ...(output !== undefined ? { output } : {}),
          ...(shape !== undefined ? { outputSchema: shape } : {}),
          ...(v.schema.outputDescription !== undefined ? { outputDescription: v.schema.outputDescription } : {}),
          ...(values ? { values } : {}),
        });
      }
    }
    for (const child of listChildren(scope)) walk(child);
  };
  walk(root);

  // Last: they apply to every method on the node, so a method's own declaration
  // of the same name is the more specific one and wins.
  for (const [name, prop] of Object.entries(commonSiblings ?? {})) add(name, prop, []);

  return [...out.values()];
}

/** One described key inside a method's value or one of its siblings. */
export interface KeyDoc {
  /** Where it is written: `events.keydown`, `events.*.throttle` for a key under
   *  any name, `icalEvent.attendees[].email` for one in a list. A key of the
   *  method's own value starts with the method, `$routes.children`. */
  path: string;
  description: string;
}

/** The described keys inside a method's value and siblings, `$defs` followed.
 *  A shape that holds itself, as a route node does, is listed once. */
function buildKeyDocs(
  methodKey: string,
  root: Scope,
  commonSiblings: Record<string, JexsPropertySchema> | undefined,
  defs: Record<string, EmittedSchema>,
): KeyDoc[] {
  const out = new Map<string, KeyDoc>();

  const walk = (schema: unknown, path: string, within: readonly string[]): void => {
    if (!isSchemaObj(schema)) return;
    const def = typeof schema.$ref === "string" ? nodeDefName(schema.$ref) : undefined;
    if (def && !within.includes(def)) walk(defs[def], path, [...within, def]);
    if (isSchemaObj(schema.properties)) {
      // A named key of the same shape as any other, as `click` is of an event
      // map, has its own keys listed once, under `*`.
      const any = isSchemaObj(schema.additionalProperties) ? schema.additionalProperties.$ref : undefined;
      for (const [name, prop] of Object.entries(schema.properties)) {
        if (!isSchemaObj(prop)) continue;
        const at = `${path}.${name}`;
        const description = prop.markdownDescription ?? prop.description;
        if (typeof description === "string" && !out.has(at)) out.set(at, { path: at, description });
        if (any === undefined || prop.$ref !== any) walk(prop, at, within);
      }
    }
    walk(schema.items, `${path}[]`, within);
    walk(schema.additionalProperties, `${path}.*`, within);
    walk(schema.then, path, within);
    walk(schema.else, path, within);
    for (const list of [schema.allOf, schema.anyOf, schema.oneOf]) {
      if (Array.isArray(list)) for (const branch of list) walk(branch, path, within);
    }
  };

  for (const scope of [root, ...descendants(root)]) {
    walk(scope.schema, scope.trigger ? scope.name : KEY_PREFIX + methodKey, []);
    for (const [name, prop] of Object.entries(scope.schema.siblings ?? {})) walk(prop, name, []);
  }
  for (const [name, prop] of Object.entries(commonSiblings ?? {})) walk(prop, name, []);
  return [...out.values()];
}

/**
 * Options shared by {@link buildPackageSchema} and {@link mergePackageSchemas}
 * for handling duplicate handler keys / node classes / `$defs` names.
 */
export interface SchemaBuildOptions {
  /**
   * `"throw"` (default) aborts on the first batch of collisions — correct for the
   * curated in-repo build. `"skip"` keeps the first occurrence and reports the
   * rest via {@link SchemaBuildOptions.onWarn}, mirroring the resolver's
   * first-registration-wins semantics so a third-party package that redeclares an
   * existing key degrades gracefully instead of breaking the whole schema.
   */
  onCollision?: "throw" | "skip";
  /** Sink for collision messages when `onCollision` is `"skip"`. Defaults to `console.warn`. */
  onWarn?: (message: string) => void;
}

function reportCollisions(collisions: string[], opts: SchemaBuildOptions, context: string): void {
  if (collisions.length === 0) return;
  if (opts.onCollision === "skip") {
    const warn = opts.onWarn ?? ((m: string) => console.warn(m));
    for (const c of collisions) warn(`${context}: ${c}`);
    return;
  }
  throw new Error(`${context}: found ${collisions.length} collision(s):\n  ${collisions.join("\n  ")}`);
}

/**
 * Builds a PackageSchema from a list of Node classes or instances. Each Node's
 * `static schema` is collected; collisions across nodes throw (or, with
 * `onCollision: "skip"`, keep the first and warn).
 *
 * Accepts either Node classes (the typeof Node value) or Node instances. The
 * resolver builds with instances, so callers can pass `coreNodes()` directly.
 */
export function buildPackageSchema(
  nodes: ReadonlyArray<Node | (typeof Node)>,
  packageName?: string,
  opts: SchemaBuildOptions = {},
): PackageSchema {
  // byKey is the canonical store; byNode is a compact index of method names per
  // Node class. Consumers wanting a full per-Node dispatch schema construct it
  // on the fly via `{ type: "object", dependentSchemas: byNode[name].map(...) }`.
  const byKey: Record<string, EmittedMethodSchema> = {};
  const byNode: Record<string, EmittedNodeSchema> = {};
  const keyNode: Record<string, string> = {};
  const collisions: string[] = [];
  const extraDefs: Record<string, EmittedSchema> = {};
  /** Per-Node $defs ref to a shared siblings block (built from `commonSiblings`). */
  const nodeSiblingsRef: Record<string, string> = {};
  /** method key → its siblings with prose, for documentation consumers. */
  const siblingDocs: Record<string, SiblingDoc[]> = {};
  const keyDocs: Record<string, KeyDoc[]> = {};
  const needs: Needs = { defs: new Set(), typeSets: new Map() };

  for (const n of nodes) {
    // Resolve to the class (constructor) — works for both instances and classes.
    const cls = (typeof n === "function" ? n : n.constructor) as typeof Node;
    const schema = cls.schema;
    if (!schema) continue;
    const nodeClass = cls.name;

    // If the Node declares commonSiblings, auto-create a `_<NodeName>Siblings`
    // $defs entry from it. byKey emission below picks it up via nodeSiblingsRef.
    const nodeCommonSiblings = cls.commonSiblings;
    if (nodeCommonSiblings && Object.keys(nodeCommonSiblings).length > 0) {
      const siblingsDefName = `_${nodeClass}Siblings`;
      const expandedProps: Record<string, EmittedSchema> = {};
      for (const [k, v] of Object.entries(nodeCommonSiblings)) {
        // A shared block has no method whose output or `allOf` it could gate.
        if (v.variants) {
          throw new Error(`${nodeClass}: commonSiblings "${k}" declares variants; declare it on each method's siblings instead.`);
        }
        expandedProps[k] = expandProperty(v, needs);
      }
      extraDefs[siblingsDefName] = { properties: expandedProps };
      nodeSiblingsRef[nodeClass] = `#/$defs/${siblingsDefName}`;
    }

    for (const [methodKey, method] of Object.entries(schema)) {
      const prior = keyNode[methodKey];
      if (prior && prior !== nodeClass) {
        collisions.push(
          `Handler key "${methodKey}" is declared by both ${prior} and ${nodeClass}.`,
        );
        continue;
      }
      const root = normalizeMethod(methodKey, withOutputTypes(method, cls.schemaDefs ?? {}, `${nodeClass}.${methodKey}`));
      const entry = emitMethod(methodKey, root, new Set(Object.keys(nodeCommonSiblings ?? {})), needs);
      // 2020-12 evaluates $ref siblings, so the local `properties` (primary key)
      // applies in addition to the shared siblings block from the ref'd schema.
      const ref = nodeSiblingsRef[nodeClass];
      if (ref) entry.$ref = ref;
      byKey[methodKey] = entry;
      keyNode[methodKey] = nodeClass;
      (byNode[nodeClass] ??= []).push(methodKey);
      const docs = buildSiblingDocs(methodKey, root, nodeCommonSiblings);
      if (docs.length > 0) siblingDocs[methodKey] = docs;
      const keys = buildKeyDocs(methodKey, root, nodeCommonSiblings, cls.schemaDefs ?? {});
      if (keys.length > 0) keyDocs[methodKey] = keys;
    }

    // Per-Node $defs contributions (e.g. RouterNode's _routeNode tree shape).
    const nodeDefs = cls.schemaDefs;
    if (nodeDefs) {
      for (const [defName, defSchema] of Object.entries(nodeDefs)) {
        if (defName in extraDefs) {
          collisions.push(`$defs name "${defName}" contributed by multiple Nodes.`);
          continue;
        }
        extraDefs[defName] = defSchema;
      }
    }
  }

  reportCollisions(collisions, opts, `buildPackageSchema(${packageName ?? "?"})`);

  const out: PackageSchema = {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    byKey,
    byNode,
  };
  if (packageName) out.packageName = packageName;
  if (Object.keys(extraDefs).length > 0) out.extraDefs = extraDefs;
  if (Object.keys(keyNode).length > 0) out.keyNode = keyNode;
  if (Object.keys(siblingDocs).length > 0) out.siblingDocs = siblingDocs;
  if (Object.keys(keyDocs).length > 0) out.keyDocs = keyDocs;
  if (needs.defs.size > 0 || needs.typeSets.size > 0) {
    out.stepVariants = { defs: [...needs.defs], typeSets: [...needs.typeSets.values()] };
  }
  return out;
}

// ── Rich markdown composer (for hover descriptions on primary keys) ───────────

interface MaybeMeta {
  description?: string;
  markdownDescription?: string;
  examples?: unknown[];
}

function pickDesc(p: MaybeMeta | undefined): string {
  return p?.markdownDescription ?? p?.description ?? "";
}

/** Spells out a `when` path: `` `database: "connect"` + `host` ``. */
function formatWhen(when: WhenTest[]): string {
  return when.map(t => "value" in t ? `\`${t.key}: ${JSON.stringify(t.value)}\`` : `\`${t.key}\``).join(" + ");
}

/** What an operation resolves to, for a hover line: `object`, or its shape,
 *  `` `_dbConnection` ``, `` `_rayHit[]` ``, `` `string[]` ``, `` `{ x, y }` ``. */
function formatOutput(output: string | undefined, shape: JexsPropertySchema | undefined): string {
  const label = shape ? shapeLabel(shape) : undefined;
  return label ? ` → \`${label}\`` : output ? ` → ${output}` : "";
}

/** A short name for an output shape: a def's name, an object's fields, or either
 *  as array items. Undefined when the shape says no more than its type. */
function shapeLabel(shape: JexsPropertySchema): string | undefined {
  const ref = shapeName(shape);
  if (ref) return ref;
  if (shape.type === "array" && shape.items) {
    const item = shapeLabel(shape.items) ?? (typeof shape.items.type === "string" ? shape.items.type : undefined);
    return item ? `${item}[]` : undefined;
  }
  if (shape.properties) return `{ ${Object.keys(shape.properties).join(", ")} }`;
  return undefined;
}

/** One operation line: `` - `connect` → object: Opens… ``. */
function formatValue(v: ValueDoc, indent = ""): string {
  const out = formatOutput(v.output, v.outputSchema);
  const text = v.description ?? v.outputDescription;
  return `${indent}- \`${String(v.value)}\`${out}${text ? `: ${text}` : ""}`;
}

/**
 * Composes the rich markdownDescription for a primary handler key's hover.
 * Includes the method's own description, a bulleted list of sibling properties
 * with their descriptions, and the first example as a fenced code block.
 */
function buildRichMarkdown(methodKey: string, m: EmittedMethodSchema, docs: SiblingDoc[] | undefined): string {
  const primary = m.properties[KEY_PREFIX + methodKey] as MaybeMeta | undefined;
  let md = pickDesc(primary);

  // Operations selected by the primary key's value. Those selected by a sibling's
  // presence are that sibling's own entry below, with the output it selects.
  if (m.variantDocs && m.variantDocs.length > 0) {
    const ops = m.variantDocs.map(v => formatValue(v));
    md = (md ? md + "\n\n" : "") + `**Operations** *(value of \`${methodKey}\`)*:\n` + ops.join("\n");
  }

  // Siblings come from `siblingDocs`, not from `m.properties`: by this point the
  // emitted form has scattered them (shared ones behind a `$ref`, variant-specific
  // ones into `allOf` with only a stub left inline), so reading `properties` here
  // would silently drop every `commonSiblings` key and every variant's keys.
  // Listed for variants methods too, under the operations, since an operation's
  // options are exactly what the reader needs next.
  if (docs && docs.length > 0) {
    const lines = docs.flatMap(d => {
      const req = d.required ? " *(required)*" : "";
      const out = formatOutput(d.output, d.outputSchema);
      const scope = d.when ? ` *(with ${formatWhen(d.when)})*` : "";
      const text = d.description ?? d.outputDescription;
      const head = `- \`${d.name}\`${req}${out}${scope}${text ? `: ${text}` : ""}`;
      return [head, ...(d.values ?? []).map(v => formatValue(v, "  "))];
    });
    md = (md ? md + "\n\n" : "") + "**Properties:**\n" + lines.join("\n");
  }

  const shape = formatOutput(undefined, m.outputSchema).replace(/^ → /, "");
  if (m.outputDescription || shape) {
    const returns = [shape, m.outputDescription].filter(Boolean).join(": ");
    md = (md ? md + "\n\n" : "") + "**Returns:** " + returns;
  }

  // The example string is preserved on the emitted schema's `examples` array.
  // VS Code renders that as a fenced JSON code block in hover automatically,
  // so we don't duplicate it inside markdownDescription.

  return md;
}

// ── Combined schema merge ──────────────────────────────────────────────────────

/**
 * Global step keys handled by the resolver itself rather than any Node, so they
 * may appear as a sibling on any step but never show up in `list_nodes`. The keys
 * themselves are GLOBAL_KEYS in Resolver.ts; this is the single source of truth
 * for their docs, consumed by `UNIVERSAL` (below, for the JSON schema) and
 * re-exported for the MCP introspection tools so `describe_expression return` works.
 */
export const GLOBAL_KEY_DOCS: Record<string, { markdownDescription: string; examples?: string[] }> = {
  as: {
    markdownDescription:
      "Store this step's result in a named context variable, read later via `{ \"$var\": \"name\" }`. The name may be an expression, which resolves to a dot-path. Works on any step, at any depth. Nested in an argument, it is written when that argument settles, so read it from a later step rather than a sibling argument.",
    examples: ["{ \"$var\": \"user.name\", \"$as\": \"name\" }"],
  },
  return: {
    markdownDescription:
      "In a step array, a step that resolves to `{ \"$return\": X }` stops the array early and yields `X`. Escapes only the current array, so nest the wrapper to exit outer arrays.",
    examples: [
      "{ \"$if\": { \"$empty\": { \"$var\": \"name\" } }, \"then\": { \"$return\": \"Hello, world!\" } }",
    ],
  },
  catch: {
    markdownDescription:
      "Step array to run if this expression throws. Catches ANY error, not just HTTP ones, on a step at any depth. The sequence then carries on with the catch's value as this step's result (so a sibling `$as` binds it). To end the enclosing sequence instead, return from the catch: a single expression lets `{ \"$return\": X }` through, while an array is a sequence of its own that consumes one level, so it needs `{ \"$return\": { \"$return\": X } }`. The `error` context variable carries `{ message }`, plus `status` when the thrower was an HTTP error (and whatever further variables it offered, e.g. `fetch`'s `response`).",
    examples: ["{ \"$fetch\": \"/api/users\", \"$catch\": [{ \"$var\": \"error.message\" }] }"],
  },
  then: {
    markdownDescription:
      "Run these steps as a FIRE-AND-FORGET continuation (like a Promise `.then`): the step returns immediately (later steps do NOT block on it), and once this expression settles, the steps run with the result bound as `result`. A rejection runs `$catch`. The step itself yields `null`, as the result is delivered to `result`, not returned, so `$as` is refused beside it: read the value via `result` inside `$then`. Works on ANY node, at any depth; use it to kick off async I/O (`query`, `file`, a host `dialog`, `thread`) without stalling the sequence. (Under `$if`, `then` is the branch, not a continuation.)",
    examples: ["{ \"$fetch\": \"/api/saves\", \"$then\": [{ \"$setProp\": [\"#list\", \"innerHTML\", { \"$var\": \"result\" }] }] }"],
  },
  bubble: {
    markdownDescription:
      "Modifier for a write, only valid alongside `$as`, `$setVars` or `$translate` (which then sets the language there). Writes the variable in an enclosing scope instead of the current one, so it survives after the current file / loop / handler returns: the nearest enclosing scope that has the variable as its own (one that bound it, such as a loop's item or a file's params, or wrote it without `$bubble`), or with none, the outermost scope the write can reach (the page, or the edge of a request or validator). Every scope inside reads it from there. Without it, a write is the current scope's own and is gone when that scope returns.",
    examples: ["{ \"$var\": \"total\", \"$as\": \"total\", \"$bubble\": true }"],
  },
};

/** The global step keys, declared once at the top of exprFlat as `$as`,
 *  `$return`, `$catch`, `$then` and `$bubble`. `if`'s `then` branch is a plain
 *  sibling, so it never meets the global `$then`. */
// `examples` rides along with the prose: a standard JSON Schema annotation, so
// Ajv ignores it and the editor renders it on hover. It also makes exprFlat the
// complete published record of the global keys, which is what the MCP server
// reads them from rather than keeping a hand-copied list of its own.
const UNIVERSAL: Record<string, { ref: EmittedSchema; markdownDescription: string; examples?: string[] }> = {
  as:     { ref: { ...REF.strOrExpr },  ...GLOBAL_KEY_DOCS.as },
  return: { ref: { ...REF.anyVal },     ...GLOBAL_KEY_DOCS.return },
  catch:  { ref: { ...REF.steps },      ...GLOBAL_KEY_DOCS.catch },
  then:   { ref: { ...REF.steps },      ...GLOBAL_KEY_DOCS.then },
  bubble: { ref: { ...REF.boolOrExpr }, ...GLOBAL_KEY_DOCS.bubble },
};

export interface CombinedSchema {
  $schema: string;
  $id: string;
  $defs: Record<string, unknown>;
  /** Primary key value-schemas (with rich markdown). Hover/autocomplete refs land here. */
  vp: Record<string, EmittedSchema>;
  byKey: Record<string, EmittedMethodSchema>;
  byNode: Record<string, EmittedNodeSchema>;
  /** The file root (see `rootSchema`): a document kind's `if`/`then`, chained
   *  through `else` down to a Jexs file, which is steps or an expression (`anyOf`). */
  if?: EmittedSchema;
  then?: EmittedSchema;
  else?: EmittedSchema;
  anyOf?: EmittedSchema[];
}

type RootSchema = Pick<CombinedSchema, "if" | "then" | "else" | "anyOf">;

/**
 * The file root. A non-underscored extraDefs entry is a ROOT DOCUMENT KIND: a
 * file whose root object has every key the kind `required`s must be that kind
 * (a table document, say), and any other file is Jexs. A kind is told apart only
 * by its `required` keys, so it must declare some and none may be a `$` op key
 * (that would capture steps); two kinds with the same keys cannot be told apart
 * at all. Kinds are tested most specific first, so one whose keys include
 * another's wins over it.
 */
function rootSchema(extraDefs: Record<string, unknown>): RootSchema {
  const kinds = Object.entries(extraDefs)
    .filter(([name]) => !name.startsWith("_"))
    .map(([name, def]) => {
      const required = isSchemaObj(def) && Array.isArray(def.required) ? def.required.map(String) : [];
      if (required.length === 0) {
        throw new Error(`Root $defs "${name}" needs a \`required\` list: its required keys are how a file is recognized as one.`);
      }
      const op = required.find(k => k.startsWith(KEY_PREFIX));
      if (op !== undefined) throw new Error(`Root $defs "${name}" requires "${op}", an op key, so it would capture steps.`);
      return { name, required: [...required].sort() };
    });
  for (let i = 0; i < kinds.length; i++) {
    for (let j = i + 1; j < kinds.length; j++) {
      if (kinds[i].required.join() === kinds[j].required.join()) {
        throw new Error(`Root $defs "${kinds[i].name}" and "${kinds[j].name}" require the same keys, so no file can be told apart as one or the other.`);
      }
    }
  }
  kinds.sort((a, b) => b.required.length - a.required.length || a.name.localeCompare(b.name));

  let root: RootSchema = { anyOf: [{ ...REF.steps }, { ...REF.exprFlat }] };
  for (const kind of kinds.reverse()) {
    root = { if: { type: "object", required: kind.required }, then: { $ref: `#/$defs/${kind.name}` }, else: root };
  }
  return root;
}

/**
 * Merges multiple per-package schemas into a single combined schema with
 * shared $defs, an exprFlat editor entry point, and the anti-cascade design
 * (every primary handler key listed flat in exprFlat.properties).
 *
 * The inputs are cloned on the way in, because the passes below rewrite what
 * they take ownership of: the vp hoist swaps each primary property for a
 * `$ref`, and the catch-all pass stamps `additionalProperties` onto every
 * byKey entry. Aliasing the caller's objects would leave a PackageSchema
 * gutted after a merge — the entries reduced to dangling `#/vp/*` refs whose
 * target only exists in the CombinedSchema returned here.
 */
export function mergePackageSchemas(packages: PackageSchema[], opts: SchemaBuildOptions = {}): CombinedSchema {
  const byKey: Record<string, EmittedMethodSchema> = {};
  const byNode: Record<string, EmittedNodeSchema> = {};
  const extraDefs: Record<string, EmittedSchema> = {};
  const collisions: string[] = [];
  const siblingDocs: Record<string, SiblingDoc[]> = {};
  const needs: Needs = { defs: new Set(), typeSets: new Map() };

  for (const pkg of packages) {
    for (const def of pkg.stepVariants?.defs ?? []) needs.defs.add(def);
    for (const types of pkg.stepVariants?.typeSets ?? []) needs.typeSets.set(typeSetName(types), types);
    for (const [k, v] of Object.entries(pkg.byKey)) {
      if (k in byKey) {
        collisions.push(`Handler key "${k}" appears in multiple packages.`);
        continue;
      }
      byKey[k] = structuredClone(v);
    }
    for (const [k, v] of Object.entries(pkg.siblingDocs ?? {})) {
      if (!(k in siblingDocs)) siblingDocs[k] = v;
    }
    for (const [n, v] of Object.entries(pkg.byNode)) {
      if (n in byNode) {
        collisions.push(`Node class "${n}" appears in multiple packages.`);
        continue;
      }
      byNode[n] = structuredClone(v);
    }
    for (const [defName, defSchema] of Object.entries(pkg.extraDefs ?? {})) {
      if (defName in extraDefs) {
        collisions.push(`$defs name "${defName}" appears in multiple packages.`);
        continue;
      }
      extraDefs[defName] = structuredClone(defSchema);
    }
  }
  reportCollisions(collisions, opts, "mergePackageSchemas");

  // Two canonical stores at the schema root:
  //   - byKey/<k> = method-dispatch schema (sibling constraints), used by
  //     dependentSchemas refs across exprFlat and filtered variants. A step is
  //     validated through exprFlat, never through its byKey entry alone.
  //   - vp/<k>    = the primary key's VALUE schema (constraint + rich markdown).
  //     Hover/autocomplete refs in exprFlat.properties and filtered variants
  //     resolve here.
  // exprFlat checks the primary value through `vp`, so byKey leaves it open: a
  // second check there would validate every nested step twice per level, the
  // O(2^depth) blow-up described below for siblings. It stays listed, as `{}`,
  // so the catch-all for undeclared siblings doesn't take it instead.
  const vp: Record<string, EmittedSchema> = {};
  for (const [methodKey, m] of Object.entries(byKey)) {
    const primaryEntry = m.properties[KEY_PREFIX + methodKey];
    if (!primaryEntry) continue;
    const md = buildRichMarkdown(methodKey, m, siblingDocs[methodKey]);
    if (md) primaryEntry.markdownDescription = md;
    vp[methodKey] = primaryEntry;
    m.properties[KEY_PREFIX + methodKey] = {};
  }

  // Structural shape dedup runs as a whole-schema pass at the end (dedupeShapes),
  // subsuming the old vp-only `_p` loop — it hoists any repeated subschema (vp
  // shapes, byKey gating fragments, repeated enum shapes, …), keeping per-node
  // metadata inline next to the `$ref`.

  // Every key the resolver owns is `$`-prefixed and no sibling is, so an op key,
  // a global key and a sibling can never share a name: each op is listed once,
  // its value checked through `vp` and the step through its `byKey` entry.
  const exprFlatProperties: Record<string, EmittedSchema> = {};
  const exprFlatDependentSchemas: Record<string, EmittedSchema> = {};
  for (const methodKey of Object.keys(byKey)) {
    exprFlatProperties[KEY_PREFIX + methodKey] = { $ref: `#/vp/${methodKey}` };
    exprFlatDependentSchemas[KEY_PREFIX + methodKey] = { $ref: `#/byKey/${methodKey}` };
  }
  for (const [name, info] of Object.entries(UNIVERSAL)) {
    exprFlatProperties[KEY_PREFIX + name] = {
      ...info.ref,
      markdownDescription: info.markdownDescription,
      ...(info.examples ? { examples: info.examples } : {}),
    };
  }

  // `$bubble` is a modifier on a write, meaningless on its own: accepted only
  // alongside `$as`, or on a `$setVars` or a `$translate`. A `dependentSchemas`
  // co-occurrence check is non-recursive, so it doesn't feed the anti-cascade blow-up.
  exprFlatDependentSchemas[KEY_PREFIX + "bubble"] = {
    anyOf: [{ required: [KEY_PREFIX + "as"] }, { required: [KEY_PREFIX + "setVars"] }, { required: [KEY_PREFIX + "translate"] }],
  };
  // A `$then` step yields `null` at once and its result arrives later, so `$as`
  // beside it would store nothing: the two are refused together.
  exprFlatDependentSchemas[KEY_PREFIX + "then"] = { not: { required: [KEY_PREFIX + "as"] } };

  // Undeclared siblings (keys a handler's `properties` doesn't list) are checked
  // as `anyVal`: a step, data, or a primitive, each branch validating its contents
  // once.
  //
  // CRUCIAL: this lives on each `byKey` entry, NOT on `exprFlat` (which accepts
  // every non-`$` key as `true`). A node's declared siblings, including its
  // big recursive ones (`content`, `cases`, step sequences), are validated by
  // that handler's `byKey.properties` via `dependentSchemas`. If `exprFlat` ALSO
  // had a recursive catch-all, every such sibling would be validated TWICE per
  // nesting level, an O(2^depth) blow-up that makes the editor's JSON validator
  // give up on deeply-nested files. Scoping the catch-all to `byKey` means each
  // property is validated exactly once.
  //
  // A step names one op: every `$` key other than the globals and the handler's
  // own is refused, as the runtime refuses it.
  for (const [methodKey, m] of Object.entries(byKey)) {
    m.additionalProperties = { ...REF.anyVal };
    const own = [...Object.keys(UNIVERSAL), methodKey].map(escapeRegex).join("|");
    m.patternProperties = { [`^\\${KEY_PREFIX}(?!(?:${own})$)`]: false };
  }

  // A `$` key must be one the resolver knows: an op or a global. Anything else
  // (`$concta`) is a typo the runtime would refuse, so the editor flags it too.
  // Other keys are siblings or data and stay free. The known keys are the ones
  // `properties` lists, so an unknown `$` key is simply an additional property:
  // a lookup per key, where an `enum` of every op name is a scan per key.
  const exprFlat: EmittedSchema = {
    type: "object",
    properties: exprFlatProperties,
    patternProperties: { [`^(?!\\${KEY_PREFIX})`]: true },
    additionalProperties: false,
    dependentSchemas: exprFlatDependentSchemas,
  };

  // Per-output-type filtered exprFlat variants. Slots declared `type: T` route
  // to `exprFlat_T` for the expression-object branch, catching output-type
  // mismatches at validation time.
  //
  // Each variant is `allOf: [ override, {$ref: exprFlat} ]` — it INHERITS the
  // base `exprFlat` (all allowed keys' value+dependent schemas, the universal
  // keys, and `additionalProperties`) and only overrides the differences:
  //   - keys whose output can't match T → one `patternProperties` regex, false.
  //   - keys that match only under some discriminators → `dependentSchemas:
  //     { key: <gate> }`, ANDed (via the outer allOf) onto the base's method
  //     schema for that key.
  // Keys whose output matches unconditionally are simply inherited (not relisted),
  // which is the bulk of the size saving vs. emitting every key per variant.
  //
  const OUTPUT_TYPES: JexsType[] = ["string", "number", "boolean", "array", "object", "null"];
  const filteredVariants: Record<string, EmittedSchema> = {};
  type Decisions = Map<string, false | EmittedSchema>;
  // For the steps whose output `fits` (or is unknown), each op key that needs
  // one: false where no step with it fits, the condition where only some do.
  const decide = (fits: (output: string) => boolean): Decisions => {
    const decisions: Decisions = new Map();
    const accepts = (o: VariantOutput["output"]): boolean =>
      Array.isArray(o) ? o.some(accepts) : o === undefined || o === "any" || fits(o);
    for (const [methodKey, m] of Object.entries(byKey)) {
      // The first rule whose condition holds decides the output, so a rule with
      // an output that fits this bucket accepts the key only where no EARLIER rule
      // with an output that doesn't fit holds. Earlier rules that fit need no
      // exclusion (either way the key is accepted), and neither do rules that
      // test one key against another value, which can never hold together.
      const rules = m.variantOutputs ?? [{ cond: {}, when: [], output: m.output }];
      const clauses: EmittedSchema[] = [];
      let always = false;
      rules.forEach((rule, i) => {
        if (always || !accepts(rule.output)) return;
        const earlier = rules.slice(0, i)
          .filter(e => !accepts(e.output) && !disjoint(e.when, rule.when))
          .map(e => e.cond);
        const unless: EmittedSchema | null = earlier.length === 0 ? null
          : { not: earlier.length === 1 ? earlier[0] : { anyOf: earlier } };
        const empty = Object.keys(rule.cond).length === 0;
        if (empty && !unless) always = true;
        else clauses.push(!unless ? rule.cond : empty ? unless : { allOf: [rule.cond, unless] });
      });
      if (always) continue;                          // inherit from base, nothing to emit
      decisions.set(KEY_PREFIX + methodKey, clauses.length === 0 ? false
        : clauses.length === 1 ? clauses[0] : { anyOf: clauses });
    }
    return decisions;
  };
  // The variant of `base` that also applies `decisions`. They come first, so a
  // step whose op the variant refuses fails before `base` checks it in depth,
  // which keeps an `anyOf` over variants from checking a nested step once per
  // branch. The refused ops are one pattern, tested against the step's own
  // keys: as `properties`, the editor's validator would record every one of
  // them as processed on every step it checks.
  const variant = (base: string, decisions: Decisions): EmittedSchema => {
    const refused: string[] = [];
    const deps: Record<string, EmittedSchema> = {};
    for (const [key, d] of decisions) {
      if (d === false) refused.push(escapeRegex(key));
      else deps[key] = d;
    }
    // A step has a `$` key. A slot that takes data objects sends them elsewhere
    // before it gets here, so a data object here is in a slot that takes none.
    const override: EmittedSchema = { not: IS_DATA };
    if (refused.length > 0) override.patternProperties = { [`^(?:${refused.join("|")})$`]: false };
    if (Object.keys(deps).length > 0) override.dependentSchemas = deps;
    return { allOf: [override, { $ref: `#/$defs/${base}` }] };
  };
  const byType = new Map<JexsType, Decisions>();
  for (const target of OUTPUT_TYPES) {
    const decisions = decide(o => o.split(":")[0] === target);
    // A fire-and-forget `$then` makes the whole expression resolve to null, so it
    // cannot stand in a slot that wants a real value. `exprFlat_null` is left
    // permissive, since null is exactly what a null slot wants.
    if (target !== "null") decisions.set(KEY_PREFIX + "then", false);
    byType.set(target, decisions);
    filteredVariants[`exprFlat_${target}`] = variant("exprFlat", decisions);
  }

  // The steps a slot typed by a Node's def takes (see expandProperty). A def with
  // a single type takes those of that type that declare its shape or none. One
  // that lists its types or defs under `anyOf` takes a step any of them takes,
  // through one variant, so a step is checked once rather than once per member.
  // Any other def is how one that tells steps from data on its own keeps doing so.
  const defType = (def: unknown): JexsType | undefined =>
    isObject(def) ? OUTPUT_TYPES.find(t => t === def.type) : undefined;
  const ofDef = (name: string, type: JexsType) => (o: string): boolean => o === type || o === `${type}:${name}`;
  // The outputs one `anyOf` member takes: a type whatever the shape, a def its own.
  const memberFits = (m: unknown): ((o: string) => boolean) | undefined => {
    if (!isObject(m)) return undefined;
    if (typeof m.$ref === "string") {
      const def = nodeDefName(m.$ref);
      const type = def !== undefined ? defType(extraDefs[def]) : undefined;
      return def !== undefined && type !== undefined ? ofDef(def, type) : undefined;
    }
    const type = defType(m);
    return type !== undefined ? o => o.split(":")[0] === type : undefined;
  };
  for (const name of needs.defs) {
    const def = extraDefs[name];
    if (def === undefined) continue;
    const type = defType(def);
    if (type !== undefined) {
      // A subset of its type's steps, so it extends the type's variant and lists
      // only the keys it decides differently.
      const ofType = byType.get(type) ?? new Map();
      const own = [...decide(ofDef(name, type))]
        .filter(([key, d]) => ofType.get(key) !== false && JSON.stringify(d) !== JSON.stringify(ofType.get(key)));
      filteredVariants[`exprFlat_${name}`] = variant(`exprFlat_${type}`, new Map(own));
      continue;
    }
    const members = Array.isArray(def.anyOf) ? def.anyOf.map(memberFits) : [];
    const tests = members.filter(t => t !== undefined);
    if (tests.length === 0 || tests.length < members.length) {
      filteredVariants[`exprFlat_${name}`] = { $ref: `#/$defs/${name}` };
      continue;
    }
    const fits = (o: string): boolean => tests.some(t => t(o));
    const decisions = decide(fits);
    if (!fits("null")) decisions.set(KEY_PREFIX + "then", false);
    filteredVariants[`exprFlat_${name}`] = variant("exprFlat", decisions);
  }

  // A slot of several types takes a step returning any of them, through the
  // variant named after the set (`exprFlat_boolean_string`, see expandProperty).
  for (const [name, types] of needs.typeSets) {
    const decisions = decide(o => types.some(t => t === o.split(":")[0]));
    if (!types.includes("null")) decisions.set(KEY_PREFIX + "then", false);
    filteredVariants[`exprFlat_${name}`] = variant("exprFlat", decisions);
  }

  // Strip build-only fields from emitted byKey entries: `output` drives the
  // filter-variant routing above, and `outputDescription` has already been
  // folded into the primary key's rich markdown — nothing reads either at
  // runtime.
  for (const m of Object.values(byKey)) {
    delete m.output;
    delete m.outputSchema;
    delete m.outputDescription;
    delete m.variantOutputs;
    delete m.variantDocs;
  }

  const combined: CombinedSchema = {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    $id: "jexs://combined",
    $defs: {
      ...sharedDefs,
      ...extraDefs,
      exprFlat,
      ...filteredVariants,
    },
    vp,
    byKey,
    byNode,
    ...rootSchema(extraDefs),
  };
  dedupeShapes(combined);
  return combined;
}

// ── Structural shape dedup ──────────────────────────────────────────────────────

const DEDUP_METADATA = new Set(["markdownDescription", "examples", "description", "default"]);
// JSON Schema 2020-12 keywords whose values hold subschema(s) WE emit. Used to
// walk only real schema positions (never `properties`/`required` CONTAINERS or
// data like `enum`/`const`), so replacing a node with `{ $ref }` stays valid.
const SCHEMA_SLOT_KEYS = ["if", "then", "else", "not", "items", "additionalProperties", "contains", "propertyNames"];
const SCHEMA_LIST_KEYS = ["allOf", "anyOf", "oneOf", "prefixItems"];
const SCHEMA_MAP_KEYS = ["properties", "$defs", "dependentSchemas", "patternProperties"];

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function isSchemaObj(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

/** Stable serialization (object keys sorted at every level) for shape matching. */
function canonicalize(v: unknown): string {
  if (Array.isArray(v)) return "[" + v.map(canonicalize).join(",") + "]";
  if (isSchemaObj(v)) {
    return "{" + Object.keys(v).sort().map(k => JSON.stringify(k) + ":" + canonicalize(v[k])).join(",") + "}";
  }
  return JSON.stringify(v);
}

/** Canonical form of a node's STRUCTURE (metadata fields stripped from the top). */
function shapeCanonical(node: Record<string, unknown>): string {
  const shape: Record<string, unknown> = {};
  for (const k of Object.keys(node)) if (!DEDUP_METADATA.has(k)) shape[k] = node[k];
  return canonicalize(shape);
}

/** Map each child SCHEMA of `node` (in real schema positions) through `fn`. */
function mapChildSchemas(node: Record<string, unknown>, fn: (c: Record<string, unknown>) => Record<string, unknown>): void {
  for (const k of SCHEMA_SLOT_KEYS) {
    const c = node[k];
    if (isSchemaObj(c)) node[k] = fn(c);
  }
  for (const k of SCHEMA_LIST_KEYS) {
    const a = node[k];
    if (Array.isArray(a)) for (let i = 0; i < a.length; i++) {
      const e = a[i];
      if (isSchemaObj(e)) a[i] = fn(e);
    }
  }
  for (const k of SCHEMA_MAP_KEYS) {
    const m = node[k];
    if (isSchemaObj(m)) for (const mk of Object.keys(m)) {
      const e = m[mk];
      if (isSchemaObj(e)) m[mk] = fn(e);
    }
  }
}

/** How a single dedup pass keys nodes and emits replacements. */
interface DedupMode {
  /** Canonical key for `node`, or `null` to skip it. */
  key: (node: Record<string, unknown>) => string | null;
  /** The replacement node referencing the hoisted def. */
  ref: (node: Record<string, unknown>, defName: string) => Record<string, unknown>;
}

/**
 * One dedup pass: hoist every node sharing a `mode.key` (≥2 uses, net-positive
 * bytes) to a shared `$defs/_p<N>`, replacing occurrences via `mode.ref`. The def
 * body is `JSON.parse(key)` — the key IS canonical JSON. Returns true if anything
 * was hoisted. Walks only real schema positions, so `{ $ref }` is always valid.
 */
const ROOT_PARTS = ["if", "then", "else"] as const;

function dedupePass(combined: CombinedSchema, mode: DedupMode, counter: { n: number }): boolean {
  const defs = combined.$defs as Record<string, Record<string, unknown>>;
  const roots: Record<string, unknown>[] = [
    ...Object.values(combined.vp),
    ...Object.values(combined.byKey),
    ...Object.values(defs),
    ...ROOT_PARTS.map(k => combined[k]),
    ...(combined.anyOf ?? []),
  ].filter(isSchemaObj);

  const counts = new Map<string, number>();
  const count = (node: Record<string, unknown>): Record<string, unknown> => {
    const k = mode.key(node);
    if (k !== null) counts.set(k, (counts.get(k) ?? 0) + 1);
    mapChildSchemas(node, count);
    return node;
  };
  for (const r of roots) count(r);

  // Replacing `n` copies of an `L`-byte node with refs (~24b) + one def (L + ~9b
  // key overhead): saved = (n-1)*L - 24n - 9. Deterministic name order.
  const hoist = new Map<string, string>();
  for (const k of [...counts.keys()].sort()) {
    const c = counts.get(k)!;
    if (c >= 2 && (c - 1) * k.length - c * 24 - 9 > 0) hoist.set(k, `_p${counter.n++}`);
  }
  if (hoist.size === 0) return false;

  const newDefs = new Set<string>();
  for (const [k, name] of hoist) { defs[name] = JSON.parse(k); newDefs.add(name); }

  const transform = (node: Record<string, unknown>): Record<string, unknown> => {
    const k = mode.key(node);
    const name = k !== null ? hoist.get(k) : undefined;
    if (name) return mode.ref(node, name);
    mapChildSchemas(node, transform);
    return node;
  };
  for (const map of [combined.vp, combined.byKey] as Record<string, Record<string, unknown>>[]) {
    for (const mk of Object.keys(map)) if (isSchemaObj(map[mk])) map[mk] = transform(map[mk]);
  }
  for (const dk of Object.keys(defs)) {
    if (!isSchemaObj(defs[dk])) continue;
    if (newDefs.has(dk)) mapChildSchemas(defs[dk], transform);  // descend only — never alias to self
    else defs[dk] = transform(defs[dk]);
  }
  for (const k of ROOT_PARTS) {
    const part = combined[k];
    if (isSchemaObj(part)) combined[k] = transform(part);
  }
  if (combined.anyOf) combined.anyOf = combined.anyOf.map(e => isSchemaObj(e) ? transform(e) : e);
  return true;
}

/**
 * Hoist repeated subschemas to shared `$defs/_p<N>`. Runs two modes to fixpoint:
 *   - EXACT (metadata included): collapses identical nodes whole — including
 *     `{ $ref, description }` duplicates the shape pass would skip.
 *   - SHAPE (metadata stripped): collapses same-structure nodes whose docs differ,
 *     keeping each occurrence's metadata inline next to the `$ref`.
 * Exact runs first (no inline-metadata repeat); the loop re-collapses the
 * `{ $ref, description }` results the shape pass produces. Lossless — `$ref` is
 * pure inclusion in 2020-12. Subsumes the old vp-only `_p` loop.
 */
function dedupeShapes(combined: CombinedSchema): void {
  const ref = (defName: string): Record<string, unknown> => ({ $ref: `#/$defs/${defName}` });
  const exact: DedupMode = {
    // skip a bare `{ $ref }` (no metadata) — hoisting only aliases the ref.
    key: node => { const ks = Object.keys(node); return ks.length === 1 && ks[0] === "$ref" ? null : canonicalize(node); },
    ref: (_node, name) => ref(name),
  };
  const shape: DedupMode = {
    key: node => {
      const st = Object.keys(node).filter(k => !DEDUP_METADATA.has(k));
      return st.length === 0 || (st.length === 1 && st[0] === "$ref") ? null : shapeCanonical(node);
    },
    ref: (node, name) => {
      const r = ref(name);
      for (const k of DEDUP_METADATA) if (node[k] !== undefined) r[k] = node[k];
      return r;
    },
  };
  const counter = { n: 0 };
  for (let guard = 0; guard < 10; guard++) {
    const a = dedupePass(combined, exact, counter);
    const b = dedupePass(combined, shape, counter);
    if (!a && !b) break;
  }
}
