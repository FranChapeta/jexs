import { Node, type Context } from "./Node.js";
import { getResolver } from "../Resolver.js";
import { isNumberArray, toNumberList } from "../helpers.js";
import type { JexsNodeSchema, List, Methods, Options } from "../schema.js";

// ── Seeded PRNG (mulberry32) ─────────────────────────────────────────────────

/** Advance a seeded stream by one step. */
function seededRandom(state: { seed: number }): number {
  let t = (state.seed = (state.seed + 0x6D2B79F5) | 0);
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
}

/**
 * Next random float in `[0, 1)`, drawn from the seeded RNG when `randomSeed`
 * is active in this context's resolver, otherwise `Math.random`.
 *
 * Takes the context rather than reading a module global because the seed lives
 * on the resolver's MathNode. Exported so other nodes (`$shuffle`) draw from the
 * same stream.
 */
export function nextRandom(context: Context): number {
  const math = getResolver(context).getNode("randomSeed");
  return math instanceof MathNode && isSeeded(math) ? seededRandom(math) : Math.random();
}

/** Whether a node's stream has a seed set. */
function isSeeded(math: MathNode): math is MathNode & { seed: number } {
  return math.seed !== null;
}

/** The numbers in `value`: a typed array as it is, read in place, or each item of a list as a number. */
function numbers(value: List): ArrayLike<number> {
  return isNumberArray(value) ? value : toNumberList(value);
}

function hashString(str: string): number {
  let h = 0;
  for (let i = 0; i < str.length; i++) {
    h = Math.imul(31, h) + str.charCodeAt(i) | 0;
  }
  return h;
}

/** A parsed number, or an error naming what could not be read as one. */
function parsed(op: string, input: string, n: number): number {
  if (Number.isNaN(n)) throw new Error(`$${op}: ${JSON.stringify(input)} does not start with a number`);
  return n;
}

function sum(nums: ArrayLike<number>): number {
  let total = 0;
  for (let i = 0; i < nums.length; i++) total += nums[i];
  return total;
}

// English ordinal suffixes keyed by Intl.PluralRules ordinal category. The
// plural category is locale-aware; the suffix strings themselves are English.
const ORDINAL_SUFFIX: Record<string, string> = {
  one: "st", two: "nd", few: "rd", other: "th",
};

const schema = {
    sqrt: {
      type: "number",
      output: "number",
      pure: true,
      markdownDescription:"Returns the square root of a number.",
      examples: [
        "{ \"$sqrt\": 16 }",
      ],
    },
    abs: {
      type: "number",
      output: "number",
      pure: true,
      markdownDescription:"Returns the absolute value of a number.",
      examples: [
        "{ \"$abs\": -5 }",
      ],
    },
    round: {
      type: "number",
      output: "number",
      pure: true,
      markdownDescription:"Rounds a number to the nearest integer.",
      examples: [
        "{ \"$round\": 3.6 }",
      ],
    },
    floor: {
      type: "number",
      output: "number",
      pure: true,
      markdownDescription:"Rounds a number down to the nearest integer.",
      examples: [
        "{ \"$floor\": 3.9 }",
      ],
    },
    ceil: {
      type: "number",
      output: "number",
      pure: true,
      markdownDescription:"Rounds a number up to the nearest integer.",
      examples: [
        "{ \"$ceil\": 3.1 }",
      ],
    },
    parseInt: {
      type: "string",
      output: "number",
      pure: true,
      markdownDescription:"Parses the integer (base 10) a string starts with, so `\"42px\"` is `42`. A string that does not start with one is an error.",
      examples: [
        "{ \"$parseInt\": \"42px\" }",
      ],
    },
    parseFloat: {
      type: "string",
      output: "number",
      pure: true,
      markdownDescription:"Parses the number a string starts with, so `\"3.14rem\"` is `3.14`. A string that does not start with one is an error.",
      examples: [
        "{ \"$parseFloat\": \"3.14rem\" }",
      ],
    },
    sin: {
      type: "number",
      output: "number",
      pure: true,
      markdownDescription:"Sine of an angle in degrees.",
      examples: [
        "{ \"$sin\": 90 }",
      ],
    },
    cos: {
      type: "number",
      output: "number",
      pure: true,
      markdownDescription:"Cosine of an angle in degrees.",
      examples: [
        "{ \"$cos\": 0 }",
      ],
    },
    tan: {
      type: "number",
      output: "number",
      pure: true,
      markdownDescription:"Tangent of an angle in degrees.",
      examples: [
        "{ \"$tan\": 45 }",
      ],
    },
    asin: {
      type: "number",
      output: "number",
      pure: true,
      markdownDescription:"Arcsine of a value, returned in degrees. Input outside `[-1, 1]` yields `NaN`.",
      examples: [
        "{ \"$asin\": 1 }",
      ],
    },
    acos: {
      type: "number",
      output: "number",
      pure: true,
      markdownDescription:"Arccosine of a value, returned in degrees. Input outside `[-1, 1]` yields `NaN`.",
      examples: [
        "{ \"$acos\": 0 }",
      ],
    },
    atan: {
      type: "number",
      output: "number",
      pure: true,
      markdownDescription:"Arctangent of a value, returned in degrees. For a two-argument form use `atan2`.",
      examples: [
        "{ \"$atan\": 1 }",
      ],
    },
    log: {
      type: "number",
      output: "number",
      pure: true,
      markdownDescription:"Natural logarithm (base `e`) of a number.",
      examples: [
        "{ \"$log\": 2.718281828 }",
      ],
    },
    log2: {
      type: "number",
      output: "number",
      pure: true,
      markdownDescription:"Base-2 logarithm of a number.",
      examples: [
        "{ \"$log2\": 8 }",
      ],
    },
    log10: {
      type: "number",
      output: "number",
      pure: true,
      markdownDescription:"Base-10 logarithm of a number.",
      examples: [
        "{ \"$log10\": 1000 }",
      ],
    },
    exp: {
      type: "number",
      output: "number",
      pure: true,
      markdownDescription:"Returns `e` raised to the given power.",
      examples: [
        "{ \"$exp\": 1 }",
      ],
    },
    sign: {
      type: "number",
      output: "number",
      pure: true,
      markdownDescription:"Sign of a number: `-1`, `0`, or `1`.",
      examples: [
        "{ \"$sign\": -42 }",
      ],
    },
    trunc: {
      type: "number",
      output: "number",
      pure: true,
      markdownDescription:"Removes the fractional part of a number, truncating toward zero.",
      examples: [
        "{ \"$trunc\": -3.9 }",
      ],
    },
    hypot: {
      type: "array",
      items: {
        type: "number",
      },
      output: "number",
      pure: true,
      markdownDescription:"Euclidean norm: the square root of the sum of squares of an array of numbers.",
      examples: [
        "{ \"$hypot\": [3, 4] }",
      ],
    },
    lerp: {
      tuple: 3,
      prefixItems: [
        { type: "number", description: "Start value (`a`), returned when `t` is 0." },
        { type: "number", description: "End value (`b`), returned when `t` is 1." },
        { type: "number", description: "Interpolation fraction `t` (0-1; extrapolates outside)." },
      ],
      output: "number",
      pure: true,
      markdownDescription:"Linear interpolation between `a` and `b` by fraction `t`: `a + (b - a) * t`. Tuple form `[a, b, t]`. Extrapolates when `t` is outside `[0, 1]`.",
      examples: [
        "{ \"$lerp\": [0, 100, 0.5] }",
      ],
    },
    mapRange: {
      tuple: 5,
      prefixItems: [
        { type: "number", description: "The input value to remap." },
        { type: "number", description: "Lower bound of the input range." },
        { type: "number", description: "Upper bound of the input range." },
        { type: "number", description: "Lower bound of the output range." },
        { type: "number", description: "Upper bound of the output range." },
      ],
      output: "number",
      pure: true,
      markdownDescription:"Linearly remaps a value from one range to another: `[value, inMin, inMax, outMin, outMax]`. Extrapolates by default; set `clamp: true` to bound the result to `[outMin, outMax]`. When `inMin === inMax` it returns `outMin`.",
      examples: [
        "{ \"$mapRange\": [5, 0, 10, 0, 100] }",
        "{ \"$mapRange\": [15, 0, 10, 0, 100], \"clamp\": true }",
      ],
      siblings: {
        clamp: {
          type: "boolean",
          description: "Clamp the result to `[outMin, outMax]` instead of extrapolating (default `false`).",
        },
      },
    },
    avg: {
      type: "array",
      items: {
        type: "number",
      },
      output: "number",
      pure: true,
      markdownDescription:"Returns the arithmetic mean of an array of numbers, or `undefined` for an empty array.",
      examples: [
        "{ \"$avg\": [1, 2, 3] }",
      ],
    },
    add: {
      type: "array",
      items: {
        type: "number",
      },
      output: "number",
      pure: true,
      markdownDescription:"Sums any number of values: an array written out, or one an expression returns.",
      examples: [
        "{ \"$add\": [{ \"$var\": \"price\" }, 10] }",
        "{ \"$add\": { \"$pluck\": [{ \"$var\": \"items\" }, \"price\"] } }",
      ],
    },
    subtract: {
      type: "array",
      items: {
        type: "number",
      },
      output: "number",
      pure: true,
      markdownDescription:"Subtracts subsequent values from the first. Single-element negates.",
      examples: [
        "{ \"$subtract\": [10, 3] }",
      ],
    },
    multiply: {
      type: "array",
      items: {
        type: "number",
      },
      output: "number",
      pure: true,
      markdownDescription:"Multiplies two or more numbers.",
      examples: [
        "{ \"$multiply\": [{ \"$var\": \"qty\" }, { \"$var\": \"price\" }] }",
      ],
    },
    divide: {
      tuple: 2,
      prefixItems: [
        { type: "number", description: "The dividend." },
        { type: "number", description: "The divisor, which must not be zero." },
      ],
      output: "number",
      pure: true,
      markdownDescription:"Divides the first value by the second. Dividing by zero is an error.",
      examples: [
        "{ \"$divide\": [10, 4] }",
      ],
    },
    mod: {
      tuple: 2,
      prefixItems: [
        { type: "number", description: "The dividend (`a`)." },
        { type: "number", description: "The divisor (`b`), which must not be zero." },
      ],
      output: "number",
      pure: true,
      markdownDescription:"Remainder of `a % b`. A `b` of zero is an error.",
      examples: [
        "{ \"$mod\": [10, 3] }",
      ],
    },
    power: {
      tuple: 2,
      prefixItems: [
        { type: "number", description: "The base." },
        { type: "number", description: "The exponent." },
      ],
      output: "number",
      pure: true,
      markdownDescription:"Raises `base` to `exponent`.",
      examples: [
        "{ \"$power\": [2, 10] }",
      ],
    },
    min: {
      type: "array",
      items: {
        type: "number",
      },
      output: "number",
      pure: true,
      markdownDescription:"Returns the smallest number in an array, or `undefined` for an empty array.",
      examples: [
        "{ \"$min\": [3, 1, 4, 1, 5] }",
      ],
    },
    max: {
      type: "array",
      items: {
        type: "number",
      },
      output: "number",
      pure: true,
      markdownDescription:"Returns the largest number in an array, or `undefined` for an empty array.",
      examples: [
        "{ \"$max\": [3, 1, 4, 1, 5] }",
      ],
    },
    clamp: {
      tuple: 3,
      prefixItems: [
        { type: "number", description: "The value to clamp." },
        { type: "number", description: "Lower bound." },
        { type: "number", description: "Upper bound." },
      ],
      output: "number",
      pure: true,
      markdownDescription:"Clamps a value between min and max.",
      examples: [
        "{ \"$clamp\": [{ \"$var\": \"health\" }, 0, 100] }",
      ],
    },
    toFixed: {
      type: "number",
      output: "string",
      pure: true,
      markdownDescription:"Formats a number with a fixed number of decimal places, `decimals` (default 2, at most 20). Returns a string.",
      examples: [
        "{ \"$toFixed\": 3.14159 }",
        "{ \"$toFixed\": { \"$var\": \"price\" }, \"decimals\": 0 }",
      ],
      siblings: {
        decimals: {
          type: "number",
          default: 2,
          description: "Decimal places, 0 to 20 (default 2).",
        },
      },
    },
    numberFormat: {
      type: "number",
      output: "string",
      pure: true,
      markdownDescription:"Formats a number as a locale-aware decimal string via `Intl.NumberFormat` (grouping separators, fraction-digit control). Currency and percent formatting compose from this plus `concat`.",
      examples: [
        "{ \"$numberFormat\": 1234.5, \"maximumFractionDigits\": 1 }",
      ],
      siblings: {
        locale: {
          type: "string",
          description: "BCP-47 locale tag (default: the runtime locale).",
        },
        minimumFractionDigits: {
          type: "number",
          description: "Minimum digits after the decimal point.",
        },
        maximumFractionDigits: {
          type: "number",
          description: "Maximum digits after the decimal point.",
        },
      },
    },
    ordinal: {
      type: "number",
      output: "string",
      pure: true,
      markdownDescription:"Formats an integer as an English ordinal (`1` -> `\"1st\"`, `2` -> `\"2nd\"`, `3` -> `\"3rd\"`, `11` -> `\"11th\"`). Uses `Intl.PluralRules` for the plural category with an English suffix map; the suffixes are English-only regardless of `locale`.",
      examples: [
        "{ \"$ordinal\": 1 }",
      ],
      siblings: {
        locale: {
          type: "string",
          description: "BCP-47 locale tag for the plural-category selection (default: the runtime locale). Suffixes remain English.",
        },
      },
    },
    atan2: {
      tuple: 2,
      prefixItems: [
        { type: "number", description: "The y coordinate." },
        { type: "number", description: "The x coordinate." },
      ],
      output: "number",
      pure: true,
      markdownDescription:"Returns the angle in degrees between the positive x-axis and the point `[y, x]`.",
      examples: [
        "{ \"$atan2\": [1, 1] }",
      ],
    },
    randomNumber: {
      tuple: 2,
      prefixItems: [
        { type: "number", description: "The lowest the number can be." },
        { type: "number", description: "The highest the number can be." },
      ],
      output: "number",
      pure: true,
      markdownDescription:"A random number from `min` to `max`, both included, with `decimals` decimal places (a whole number by default). `randomSeed` makes the numbers repeatable.",
      examples: [
        "{ \"$randomNumber\": [1, 6] }",
        "{ \"$randomNumber\": [0, 1], \"decimals\": 2 }",
      ],
      siblings: {
        decimals: {
          type: "number",
          default: 0,
          description: "Decimal places, from 0 (an integer, the default) to 15.",
        },
      },
    },
    randomSeed: {
      output: "null",
      pure: true,
      markdownDescription:"Seeds `randomNumber`'s RNG for reproducible sequences. Pass a number or string; `null` resets to unseeded.",
      examples: [
        "{ \"$randomSeed\": 42 }",
      ],
    },
} as const satisfies JexsNodeSchema;

const DEG = Math.PI / 180;

export class MathNode extends Node implements Methods<typeof schema> {
  static schema = schema;

  /**
   * The `randomSeed` stream position, or null for unseeded `Math.random`.
   * An instance field, so it is per resolver: `randomSeed` is a reproducibility
   * knob, and sharing one stream between resolvers defeats it. Public because
   * `nextRandom` reaches it from module scope.
   */
  seed: number | null = null;

  /** A seed set through one resolver must not leak into the next. */
  dispose(): void {
    this.seed = null;
  }

  sqrt(n: number): number { return Math.sqrt(n); }
  abs(n: number): number { return Math.abs(n); }
  round(n: number): number { return Math.round(n); }
  floor(n: number): number { return Math.floor(n); }
  ceil(n: number): number { return Math.ceil(n); }
  parseInt(s: string): number { return parsed("parseInt", s, globalThis.parseInt(s, 10)); }
  parseFloat(s: string): number { return parsed("parseFloat", s, globalThis.parseFloat(s)); }
  sin(n: number): number { return Math.sin(n * DEG); }
  cos(n: number): number { return Math.cos(n * DEG); }
  tan(n: number): number { return Math.tan(n * DEG); }
  asin(n: number): number { return Math.asin(n) / DEG; }
  acos(n: number): number { return Math.acos(n) / DEG; }
  atan(n: number): number { return Math.atan(n) / DEG; }
  log(n: number): number { return Math.log(n); }
  log2(n: number): number { return Math.log2(n); }
  log10(n: number): number { return Math.log10(n); }
  exp(n: number): number { return Math.exp(n); }
  sign(n: number): number { return Math.sign(n); }
  trunc(n: number): number { return Math.trunc(n); }
  hypot(values: List): number { return Math.hypot(...Array.from(numbers(values))); }
  lerp(start: number, end: number, t: number): number { return start + (end - start) * t; }

  mapRange(value: number, inMin: number, inMax: number, outMin: number, outMax: number, { clamp }: Options<typeof schema.mapRange>): number {
    if (inMax === inMin) return outMin;
    const result = outMin + ((value - inMin) / (inMax - inMin)) * (outMax - outMin);
    if (!clamp) return result;
    const lo = Math.min(outMin, outMax);
    const hi = Math.max(outMin, outMax);
    return Math.max(lo, Math.min(hi, result));
  }

  avg(values: List): number | undefined {
    const nums = numbers(values);
    return nums.length === 0 ? undefined : sum(nums) / nums.length;
  }

  add(values: List): number {
    return sum(numbers(values));
  }

  subtract(values: List): number {
    const nums = numbers(values);
    if (nums.length === 0) return 0;
    if (nums.length === 1) return -nums[0];
    let result = nums[0];
    for (let at = 1; at < nums.length; at++) result -= nums[at];
    return result;
  }

  multiply(values: List): number {
    const nums = numbers(values);
    let product = 1;
    for (let at = 0; at < nums.length; at++) product *= nums[at];
    return product;
  }

  divide(dividend: number, divisor: number): number {
    if (divisor === 0) throw new Error("$divide by zero");
    return dividend / divisor;
  }

  mod(a: number, b: number): number {
    if (b === 0) throw new Error("$mod by zero");
    return a % b;
  }

  power(base: number, exponent: number): number {
    return Math.pow(base, exponent);
  }

  // A loop rather than `Math.min(...nums)`: spreading an array of a few hundred
  // thousand overflows the call stack, and copies it first.
  min(values: List): number | undefined {
    const nums = numbers(values);
    if (nums.length === 0) return undefined;
    let min = nums[0];
    for (let at = 1; at < nums.length; at++) min = Math.min(min, nums[at]);
    return min;
  }

  max(values: List): number | undefined {
    const nums = numbers(values);
    if (nums.length === 0) return undefined;
    let max = nums[0];
    for (let at = 1; at < nums.length; at++) max = Math.max(max, nums[at]);
    return max;
  }

  clamp(value: number, min: number, max: number): number {
    return Math.max(min, Math.min(max, value));
  }

  toFixed(n: number, { decimals }: Options<typeof schema.toFixed>): string {
    return n.toFixed(Math.max(0, Math.min(20, decimals)));
  }

  numberFormat(n: number, { locale, minimumFractionDigits, maximumFractionDigits }: Options<typeof schema.numberFormat>): string {
    const opts: Intl.NumberFormatOptions = {};
    if (minimumFractionDigits !== undefined) opts.minimumFractionDigits = minimumFractionDigits;
    if (maximumFractionDigits !== undefined) opts.maximumFractionDigits = maximumFractionDigits;
    return new Intl.NumberFormat(locale, opts).format(n);
  }

  ordinal(n: number, { locale }: Options<typeof schema.ordinal>): string {
    const rules = new Intl.PluralRules(locale, { type: "ordinal" });
    return `${n}${ORDINAL_SUFFIX[rules.select(n)] ?? "th"}`;
  }

  atan2(y: number, x: number): number {
    return Math.atan2(y, x) / DEG;
  }

  randomNumber(min: number, max: number, { decimals }: Options<typeof schema.randomNumber>, context: Context): number {
    if (!Number.isInteger(decimals) || decimals < 0 || decimals > 15) {
      throw new Error(`$randomNumber decimals must be a whole number from 0 to 15, got ${JSON.stringify(decimals)}`);
    }
    // Draw a whole number of steps of 10^-decimals across the range, so both
    // ends can come up and every step is as likely as any other.
    const scale = 10 ** decimals;
    const low = Math.round(min * scale);
    const steps = Math.round(max * scale) - low;
    return (low + Math.floor(nextRandom(context) * (steps + 1))) / scale;
  }

  randomSeed(value: unknown): null {
    this.seed = value == null ? null : typeof value === "number" ? value : hashString(String(value));
    return null;
  }
}
