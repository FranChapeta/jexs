import { isNumberArray, type NumberArray } from "../helpers.js";
import { Node } from "./Node.js";
import type { JexsMethodSchema, JexsNodeSchema, JexsPropertySchema, Methods } from "../schema.js";

/** A vector: `[x, y]` or `[x, y, z]` in space, or one of any length, such as an
 *  embedding, or a typed array, such as a clip's samples, read in place. */
export type Vec = number[] | NumberArray;

/** The lengths a vector may have: one length, or a list of them. */
export type VecDims = number | readonly number[];

/** The lengths of a point in space, `[x, y]` or `[x, y, z]`. */
export const SPACE_DIMS: readonly number[] = [2, 3];

function describeDims(dims: VecDims | undefined): string {
  if (dims === undefined) return "a vector of numbers";
  const list = typeof dims === "number" ? [dims] : dims;
  return `a vector of ${list.length > 1 ? `${list.slice(0, -1).join(", ")} or ${list[list.length - 1]}` : list[0]} numbers`;
}

/** `value` as a vector, of one of the lengths in `dims` when given. */
export function toVec(value: unknown, dims?: VecDims): Vec {
  const isVec = isNumberArray(value) || (Array.isArray(value) && value.every(n => typeof n === "number"));
  if (isVec && value.length > 0) {
    if (dims === undefined || (typeof dims === "number" ? value.length === dims : dims.includes(value.length))) return value;
    throw new Error(`Expected ${describeDims(dims)}, got one of ${value.length}`);
  }
  const shown = JSON.stringify(value) ?? String(value);
  throw new Error(`Expected ${describeDims(dims)}, got ${shown.length > 80 ? `${shown.slice(0, 80)}...` : shown}`);
}

/** Component `i` of `v`, 0 past its end, so a 2D vector meets a 3D one at z = 0. */
function at(v: Vec, i: number): number {
  return v[i] ?? 0;
}

/** A vector `n` long to fill, made from `from`: an array of numbers from arrays,
 *  a typed array from any typed one: a Float32Array when each is one, as a
 *  clip's samples are, else a Float64Array, so nothing is rounded to whole numbers. */
function blank(n: number, ...from: Vec[]): Vec {
  const typed = from.filter(isNumberArray);
  if (typed.length === 0) return new Array<number>(n);
  return typed.every(v => v instanceof Float32Array) ? new Float32Array(n) : new Float64Array(n);
}

/** A vector as long as the longer of `a` and `b`, each component from `f`. */
function each(a: Vec, b: Vec, f: (i: number) => number): Vec {
  const out = blank(Math.max(a.length, b.length), a, b);
  for (let i = 0; i < out.length; i++) out[i] = f(i);
  return out;
}

function sub(a: Vec, b: Vec): Vec {
  return each(a, b, i => at(a, i) - at(b, i));
}

function distance(a: Vec, b: Vec): number {
  let sum = 0;
  for (let i = 0, n = Math.max(a.length, b.length); i < n; i++) {
    const d = at(b, i) - at(a, i);
    sum += d * d;
  }
  return Math.sqrt(sum);
}

function lerp(a: Vec, b: Vec, t: number): Vec {
  return each(a, b, i => at(a, i) + (at(b, i) - at(a, i)) * t);
}

function normalize(v: Vec): Vec {
  let sum = 0;
  for (let i = 0; i < v.length; i++) sum += v[i] * v[i];
  const len = Math.sqrt(sum);
  const out = blank(v.length, v);
  for (let i = 0; i < v.length; i++) out[i] = len === 0 ? 0 : v[i] / len;
  return out;
}

/** A resolved `dims` sibling, checked: undefined when the step gives none. */
function parseDims(raw: unknown): VecDims | undefined {
  if (raw === undefined || raw === null) return undefined;
  const isLength = (n: unknown): n is number => typeof n === "number" && Number.isInteger(n) && n > 0;
  if (isLength(raw)) return raw;
  if (Array.isArray(raw) && raw.length > 0 && raw.every(isLength)) return raw;
  throw new Error(`dims takes a vector length or a list of them, got ${JSON.stringify(raw)}`);
}

/** Two operands as vectors of one length, or a 2D and a 3D one, which meet at z = 0. */
function pair(first: unknown, second: unknown, rawDims: unknown): [Vec, Vec] {
  const dims = parseDims(rawDims);
  const a = toVec(first, dims), b = toVec(second, dims);
  if (a.length !== b.length && !(SPACE_DIMS.includes(a.length) && SPACE_DIMS.includes(b.length))) {
    throw new Error(`Expected vectors of one length, got ${a.length} and ${b.length}: only a 2D vector meets a 3D one, at z = 0`);
  }
  return [a, b];
}

const vec = (description: string): JexsPropertySchema => ({ $ref: "#/$defs/_vec", description });

const schemaDefs = {
  _vec: {
    type: "array",
    items: { $ref: "#/$defs/numOrExpr" },
    minItems: 1,
    description: "A vector: an array of numbers, `[x, y]` or `[x, y, z]` in space, or one of any length, such as an embedding. Two vectors in one expression have the same length, except that a 2D one meets a 3D one at `z = 0`.",
  },
};

/** The output of the ops that also work on colors: a plain array, since a color slot refuses a `_vec`. */
const VEC_OR_COLOR = {
  output: "array",
  outputDescription: "An array of numbers: a vector, or a color when given colors.",
} as const satisfies JexsMethodSchema;

const DIMS = {
  dims: {
    type: ["number", "array"],
    items: { type: "number" },
    description: "The lengths the vectors may have: one length, or a list of them (`[2, 3]` for points in space, `1536` for the embeddings of one model). A vector of another length throws.",
  },
} as const satisfies Record<string, JexsPropertySchema>;

const schema = {
    vectorDistance: {
      tuple: 2,
      prefixItems: [vec("First vector `a`."), vec("Second vector `b`.")],
      output: "number",
      pure: true,
      markdownDescription:"Returns the Euclidean distance between two vectors. Pass `[a, b]`.",
      examples: [
        "{ \"$vectorDistance\": [{ \"$var\": \"a\" }, { \"$var\": \"b\" }] }",
      ],
    },
    vectorLerp: {
      tuple: 3,
      prefixItems: [
        vec("Start vector `a`."),
        vec("End vector `b`."),
        { type: "number", description: "Interpolation fraction `t` (0-1)." },
      ],
      ...VEC_OR_COLOR,
      pure: true,
      markdownDescription:"Linearly interpolates between two vectors. Pass `[a, b, t]` where `t` is 0-1.",
      examples: [
        "{ \"$vectorLerp\": [{ \"$var\": \"from\" }, { \"$var\": \"to\" }, 0.1] }",
      ],
    },
    vectorToward: {
      tuple: 3,
      prefixItems: [
        vec("The starting vector `a`."),
        vec("The target vector `b`."),
        { type: "number", description: "Maximum distance to move toward `b`." },
      ],
      ...VEC_OR_COLOR,
      pure: true,
      markdownDescription:"Moves vector `a` toward `b` by at most `maxDist`. Returns `b` if already within range. Pass `[a, b, maxDist]`.",
      examples: [
        "{ \"$vectorToward\": [{ \"$var\": \"pos\" }, { \"$var\": \"target\" }, 5] }",
      ],
    },
    vectorNormalize: {
      $ref: "#/$defs/_vec",
      output: { $ref: "#/$defs/_vec" },
      pure: true,
      markdownDescription:"Returns the unit vector (length 1) in the same direction, or zeros for a zero vector.",
      examples: [
        "{ \"$vectorNormalize\": [3, 4] }",
      ],
    },
    vectorScale: {
      tuple: 2,
      prefixItems: [
        vec("The vector to scale."),
        { type: "number", description: "The scalar multiplier." },
      ],
      ...VEC_OR_COLOR,
      pure: true,
      markdownDescription:"Multiplies a vector by a scalar. Pass `[vector, scalar]`.",
    },
    vectorAdd: {
      tuple: 2,
      prefixItems: [vec("First vector `a`."), vec("Second vector `b`.")],
      ...VEC_OR_COLOR,
      pure: true,
      markdownDescription:"Adds two vectors component-wise. Pass `[a, b]`.",
      examples: [
        "{ \"$vectorAdd\": [{ \"$entityGet\": \"player\", \"prop\": \"translation\" }, [0, 10, 0]] }",
      ],
    },
    vectorSub: {
      tuple: 2,
      prefixItems: [vec("The minuend vector `a`."), vec("The subtrahend vector `b`.")],
      ...VEC_OR_COLOR,
      pure: true,
      markdownDescription:"Subtracts vector `b` from `a`. Pass `[a, b]`.",
    },
    vectorDirection: {
      tuple: 2,
      prefixItems: [vec("The `from` vector."), vec("The `to` vector.")],
      output: { $ref: "#/$defs/_vec" },
      pure: true,
      markdownDescription:"Returns the unit vector from `a` pointing toward `b`. Pass `[from, to]`.",
    },
    vectorCross: {
      tuple: 2,
      prefixItems: [vec("First vector `a`, 2D or 3D."), vec("Second vector `b`, 2D or 3D.")],
      output: { $ref: "#/$defs/_vec" },
      pure: true,
      markdownDescription:"Returns the cross product of two vectors as a 3D vector (a 2D one has `z = 0`). Pass `[a, b]`. Only 2D and 3D vectors have one, so a longer vector throws.",
    },
    vectorRotate: {
      tuple: 2,
      prefixItems: [vec("The vector to rotate, 2D or 3D."), vec("The rotation as a quaternion `[x, y, z, w]`, such as the `rotation` of an entity.")],
      siblings: {
        back: { type: "boolean", description: "Rotate the other way round, from the world to what is turned so (default `false`)." },
      },
      output: { $ref: "#/$defs/_vec" },
      pure: true,
      markdownDescription:"Returns a vector rotated by a quaternion, as a 3D vector (a 2D one has `z = 0`). Pass `[vector, rotation]`.\n\nWith the `rotation` of an entity it says where something of that entity points in the world: `[0, 0, -1]` for what is ahead of it. With `back` it says where something in the world is as the entity sees it.",
      examples: [
        "{ \"$vectorRotate\": [[0, 0, -1], { \"$entityGet\": \"car\", \"prop\": \"rotation\" }] }",
      ],
    },
    vectorDot: {
      tuple: 2,
      prefixItems: [vec("First vector `a`."), vec("Second vector `b`.")],
      output: "number",
      pure: true,
      markdownDescription:"Returns the scalar dot product of two vectors. Pass `[a, b]`.\n\nFor unit vectors it is their cosine similarity, which is how to score an embedding against a query: most embedding APIs return unit vectors, and `$vectorNormalize` makes one of any other once, when it is stored. Pass `dims` with the model's length, so an embedding from another model throws rather than scoring.",
      examples: [
        "{ \"$vectorDot\": [{ \"$var\": \"a\" }, { \"$var\": \"b\" }] }",
        "{ \"$map\": { \"$var\": \"chunks\" }, \"item\": \"chunk\", \"do\": { \"text\": { \"$var\": \"chunk.text\" }, \"score\": { \"$vectorDot\": [{ \"$var\": \"chunk.embedding\" }, { \"$var\": \"query\" }], \"dims\": 1536 } } }",
      ],
    },
} as const satisfies JexsNodeSchema;

/** The `dims` every op takes. */
interface Dimmed { readonly dims?: unknown }

export class VectorNode extends Node implements Methods<typeof schema, typeof DIMS> {
  static schema = schema;
  static commonSiblings = DIMS;
  static schemaDefs = schemaDefs;

  vectorDistance(a: unknown, b: unknown, { dims }: Dimmed): number {
    return distance(...pair(a, b, dims));
  }

  vectorLerp(a: unknown, b: unknown, t: number, { dims }: Dimmed): Vec {
    return lerp(...pair(a, b, dims), t);
  }

  vectorToward(a: unknown, b: unknown, maxDist: number, { dims }: Dimmed): Vec {
    const [from, to] = pair(a, b, dims);
    const dist = distance(from, to);
    return dist <= maxDist || dist === 0 ? each(from, to, n => at(to, n)) : lerp(from, to, maxDist / dist);
  }

  vectorNormalize(v: unknown, { dims }: Dimmed): Vec {
    return normalize(toVec(v, parseDims(dims)));
  }

  vectorScale(raw: unknown, s: number, { dims }: Dimmed): Vec {
    const v = toVec(raw, parseDims(dims));
    const out = blank(v.length, v);
    for (let n = 0; n < v.length; n++) out[n] = v[n] * s;
    return out;
  }

  vectorAdd(first: unknown, second: unknown, { dims }: Dimmed): Vec {
    const [a, b] = pair(first, second, dims);
    return each(a, b, n => at(a, n) + at(b, n));
  }

  vectorSub(a: unknown, b: unknown, { dims }: Dimmed): Vec {
    return sub(...pair(a, b, dims));
  }

  vectorDirection(a: unknown, b: unknown, { dims }: Dimmed): Vec {
    const [from, to] = pair(a, b, dims);
    return normalize(sub(to, from));
  }

  vectorCross(first: unknown, second: unknown, { dims }: Dimmed): number[] {
    const [a, b] = pair(first, second, dims);
    if (a.length > 3) throw new Error("vectorCross takes 2D or 3D vectors: only they have a cross product");
    const [ax, ay, az] = [at(a, 0), at(a, 1), at(a, 2)];
    const [bx, by, bz] = [at(b, 0), at(b, 1), at(b, 2)];
    return [ay * bz - az * by, az * bx - ax * bz, ax * by - ay * bx];
  }

  vectorRotate(raw: unknown, by: unknown, { back }: { readonly back?: unknown }): number[] {
    const v = toVec(raw, SPACE_DIMS), q = toVec(by, 4), way = back === true ? -1 : 1;
    const [x, y, z] = [at(v, 0), at(v, 1), at(v, 2)], [qx, qy, qz, qw] = [q[0] * way, q[1] * way, q[2] * way, q[3]];
    const tx = 2 * (qy * z - qz * y), ty = 2 * (qz * x - qx * z), tz = 2 * (qx * y - qy * x);
    return [x + qw * tx + qy * tz - qz * ty, y + qw * ty + qz * tx - qx * tz, z + qw * tz + qx * ty - qy * tx];
  }

  vectorDot(first: unknown, second: unknown, { dims }: Dimmed): number {
    const [a, b] = pair(first, second, dims);
    let sum = 0;
    for (let n = 0, len = Math.min(a.length, b.length); n < len; n++) sum += a[n] * b[n];
    return sum;
  }
}
