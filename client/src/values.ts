// Checks on the values ops are given, shared so each op's errors read alike.

/** A value as an error names it: `null`, `an array`, `a Blob`, or the literal. */
export function describe(value: unknown): string {
  if (value === null) return "null";
  if (typeof value === "number") return String(value);
  if (Array.isArray(value)) return "an array";
  if (typeof value === "object") return value.constructor?.name ? `a ${value.constructor.name}` : "an object";
  return JSON.stringify(value) ?? typeof value;
}

/** Where a number must fall: from `min`, to `max`, above `above`, and whole. */
export interface NumberRange {
  min?: number;
  max?: number;
  above?: number;
  integer?: boolean;
}

/** The sample rates an audio context takes, as every browser allows. */
export const SAMPLE_RATES: NumberRange = { min: 3000, max: 768000 };
/** How many channels audio may have, as every browser allows. */
export const CHANNELS: NumberRange = { min: 1, max: 32, integer: true };

/** "a number from 0 to 1", "a whole number above 0 and up to 180", ... */
function rangeText({ min, max, above, integer }: NumberRange): string {
  const low = above !== undefined ? `above ${above}` : min !== undefined ? `from ${min}` : "";
  const high = max === undefined ? "" : above !== undefined ? `and up to ${max}` : min !== undefined ? `to ${max}` : `up to ${max}`;
  return [integer ? "a whole number" : "a number", low, high].filter(Boolean).join(" ");
}

/**
 * `value` as a number for `name` of `$op`: a number, or the numeric string a
 * slider's `value` is, within `range`. Anything else throws, as a NaN quietly
 * set would do the wrong thing, such as silencing a param.
 */
export function checkNumber(op: string, name: string, value: unknown, range: NumberRange = {}): number {
  const n = typeof value === "number" ? value
    : typeof value === "string" && value.trim() !== "" ? Number(value)
    : NaN;
  const fits = Number.isFinite(n)
    && (range.min === undefined || n >= range.min)
    && (range.max === undefined || n <= range.max)
    && (range.above === undefined || n > range.above)
    && (!range.integer || Number.isInteger(n));
  if (!fits) throw new Error(`$${op}: \`${name}\` is ${rangeText(range)}, not ${describe(value)}`);
  return n;
}

/** `checkNumber` for a sibling that may be left out, which gives undefined. */
export function checkOptionalNumber(op: string, name: string, value: unknown, range: NumberRange = {}): number | undefined {
  return value === undefined ? undefined : checkNumber(op, name, value, range);
}

/** `value` as a flag for `name` of `$op`: true or false, anything else throwing
 *  rather than being taken as either. */
export function checkFlag(op: string, name: string, value: unknown): boolean {
  if (typeof value !== "boolean") throw new Error(`$${op}: \`${name}\` is true or false, not ${describe(value)}`);
  return value;
}

/** Refuse a sibling `$op` doesn't take, naming those it does. `what` is what
 *  takes them, such as "a `filter` node". */
export function checkSiblings(op: string, what: string, given: Record<string, unknown>, allowed: readonly string[]): void {
  for (const name of Object.keys(given)) {
    if (!allowed.includes(name)) {
      throw new Error(`$${op}: \`${name}\` isn't a setting of ${what}; it takes ${allowed.map(n => `\`${n}\``).join(", ")}`);
    }
  }
}
