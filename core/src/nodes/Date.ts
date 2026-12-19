import { toNumberValue } from "../helpers.js";
import { Node } from "./Node.js";
import type { Args, JexsMethodSchema, JexsNodeSchema, JexsPropertySchema, Methods, Options } from "../schema.js";

/** The timestamp formats, by what each gives: `ms` stays a number, the others
 *  format it as a string. */
const FORMATS: Record<string, JexsMethodSchema> = {
  ms: { output: "number", description: "Unix milliseconds." },
  iso: { output: "string", description: "ISO-8601, e.g. `2026-07-01T12:00:00.000Z`." },
  datetime: { output: "string", description: "`YYYY-MM-DD HH:MM:SS` in UTC." },
};

const FORMAT_NAMES = ["ms", "iso", "datetime"] as const;

/** The output format the timestamp-producing ops share. `fallback` is the op's
 *  own default, which applies when `format` is omitted. */
function formatSibling<F extends "ms" | "datetime">(fallback: F) {
  return {
    type: "string",
    enum: FORMAT_NAMES,
    default: fallback,
    description: `Output format (default \`"${fallback}"\`).`,
    variants: FORMATS,
  } as const satisfies JexsPropertySchema;
}

const ADD_UNITS = ["ms", "second", "minute", "hour", "day", "week", "month", "year"] as const;

const schema = {
    dateNow: {
      type: "string",
      enum: FORMAT_NAMES,
      default: "ms",
      variants: FORMATS,
      pure: true,
      markdownDescription:"Returns the current timestamp in the format given: `\"ms\"`, `\"iso\"` or `\"datetime\"`.",
      outputDescription: "A **number** (Unix milliseconds) for `ms`; otherwise a **string**: `iso` → ISO-8601, `datetime` → `YYYY-MM-DD HH:MM:SS` in UTC.",
      examples: [
        "{ \"$dateNow\": \"iso\" }",
      ],
    },
    dateAdd: {
      tuple: 2,
      prefixItems: [
        { type: "number", description: "The base Unix-ms timestamp." },
        { type: "number", description: "How many `unit`s to add; negative to subtract." },
      ],
      pure: true,
      markdownDescription:"Adds an amount of `unit`s to a Unix-ms timestamp as `[timestamp, amount]`. `month` and `year` move the UTC calendar date, keeping the day where the month has it and taking its last day where it does not (Jan 31 + 1 month is Feb 28 or 29); the other units are fixed lengths.",
      outputDescription: "The shifted timestamp in the `format` (default `ms`): a **number** for `ms`, else a formatted **string**.",
      examples: [
        "{ \"$dateAdd\": [{ \"$dateNow\": \"ms\" }, 7], \"unit\": \"day\", \"format\": \"iso\" }",
        "{ \"$dateAdd\": [{ \"$var\": \"renewsAt\" }, 1], \"unit\": \"month\" }",
      ],
      siblings: {
        unit: {
          type: "string",
          enum: ADD_UNITS,
          default: "ms",
          description: "Unit of the amount (default `\"ms\"`).",
        },
        format: formatSibling("ms"),
      },
    },
    dateFormat: {
      pure: true,
      markdownDescription:"Formats a Unix-ms timestamp.",
      outputDescription: "The timestamp in the `format` (default `datetime`): a **number** for `ms`, otherwise a formatted **string** (`iso` or `datetime` UTC).",
      examples: [
        "{ \"$dateFormat\": { \"$var\": \"createdAt\" }, \"format\": \"iso\" }",
      ],
      siblings: {
        format: formatSibling("datetime"),
      },
    },
    dateParse: {
      output: "number",
      pure: true,
      markdownDescription:"Parses a date string into a Unix-ms timestamp, the inverse of `dateFormat`. Accepts anything `Date.parse` understands (ISO-8601 recommended). A number passes through unchanged, and a Date (what MySQL and Postgres drivers give for a date column) is its instant; the other date ops read a Date that way too.",
      outputDescription: "A **number** (Unix milliseconds). A value that cannot be parsed is an error.",
      examples: [
        "{ \"$dateParse\": \"2026-07-01T12:00:00Z\" }",
      ],
    },
    dateDiff: {
      tuple: 2,
      prefixItems: [
        { type: "number", description: "The `from` Unix-ms timestamp." },
        { type: "number", description: "The `to` Unix-ms timestamp." },
      ],
      output: "number",
      pure: true,
      markdownDescription:"Difference between two Unix-ms timestamps as `[from, to]`, in whole `unit`s (default `ms`). Positive when `to` is later than `from`. Units are fixed-length: `\"ms\"`, `\"second\"`, `\"minute\"`, `\"hour\"`, `\"day\"`, `\"week\"` (calendar months/years are not supported; extract parts with `datePart`).",
      outputDescription: "A **number** of whole units, truncated toward zero and signed.",
      examples: [
        "{ \"$dateDiff\": [{ \"$var\": \"start\" }, { \"$var\": \"end\" }], \"unit\": \"day\" }",
      ],
      siblings: {
        unit: {
          type: "string",
          enum: [
            "ms",
            "second",
            "minute",
            "hour",
            "day",
            "week",
          ],
          default: "ms",
          description: "Unit of the result (default `\"ms\"`).",
        },
      },
    },
    datePart: {
      tuple: 2,
      prefixItems: [
        { type: "number", description: "The Unix-ms timestamp." },
        {
          type: "string",
          enum: ["year", "month", "day", "hour", "minute", "second", "ms", "weekday"],
          description: "The component to extract.",
        },
      ],
      output: "number",
      pure: true,
      markdownDescription:"Extracts a single component from a Unix-ms timestamp, in UTC: `[timestamp, part]`.",
      outputDescription: "A **number**: `month` is 1-12, `day` is 1-31, `weekday` is 0-6 (0 = Sunday).",
      examples: [
        "{ \"$datePart\": [{ \"$var\": \"ts\" }, \"weekday\"] }",
      ],
    },
    dateStartOf: {
      pure: true,
      markdownDescription:"Snaps a Unix-ms timestamp down to the start of a `unit` (default `\"day\"`), in UTC. Weeks start on Monday (ISO-8601).",
      outputDescription: "The boundary timestamp in the `format` (default `ms`): a **number** for `ms`, else a formatted **string**.",
      examples: [
        "{ \"$dateStartOf\": { \"$var\": \"ts\" }, \"unit\": \"month\", \"format\": \"iso\" }",
      ],
      siblings: {
        unit: {
          type: "string",
          enum: [
            "second",
            "minute",
            "hour",
            "day",
            "week",
            "month",
            "year",
          ],
          default: "day",
          description: "Boundary unit (default `\"day\"`).",
        },
        format: formatSibling("ms"),
      },
    },
    dateEndOf: {
      pure: true,
      markdownDescription:"Snaps a Unix-ms timestamp up to the last millisecond of a `unit` (default `\"day\"`), in UTC. Weeks start on Monday (ISO-8601).",
      outputDescription: "The boundary timestamp in the `format` (default `ms`): a **number** for `ms`, else a formatted **string**.",
      examples: [
        "{ \"$dateEndOf\": { \"$var\": \"ts\" }, \"unit\": \"day\" }",
      ],
      siblings: {
        unit: {
          type: "string",
          enum: [
            "second",
            "minute",
            "hour",
            "day",
            "week",
            "month",
            "year",
          ],
          default: "day",
          description: "Boundary unit (default `\"day\"`).",
        },
        format: formatSibling("ms"),
      },
    },
    dateRelative: {
      tuple: [
        1,
        2,
      ],
      prefixItems: [
        { type: "number", description: "The `target` Unix-ms timestamp to phrase." },
        { type: "number", description: "The `base` Unix-ms timestamp to phrase against (defaults to now)." },
      ],
      output: "string",
      pure: true,
      markdownDescription:"Formats a Unix-ms timestamp as a locale-aware relative-time string via `Intl.RelativeTimeFormat`. Tuple form `[target, base]`: `target` is phrased relative to `base`, which defaults to now (matching date-fns `intlFormatDistance` and moment `.from()`). Auto-selects the largest fitting unit (second through year) unless `unit` forces one; month and year use approximate 30-day / 365-day lengths, so long spans are rounded.",
      outputDescription: "A **string** like `\"3 hours ago\"` or `\"in 5 minutes\"`. A past `target` reads \"... ago\", a future one \"in ...\".",
      examples: [
        "{ \"$dateRelative\": [{ \"$var\": \"createdAt\" }] }",
        "{ \"$dateRelative\": [{ \"$var\": \"ts\" }, { \"$var\": \"now\" }], \"style\": \"short\" }",
      ],
      siblings: {
        unit: {
          type: "string",
          enum: [
            "second",
            "minute",
            "hour",
            "day",
            "week",
            "month",
            "year",
          ],
          description: "Force the display unit instead of auto-selecting the largest fitting one.",
        },
        locale: {
          type: "string",
          description: "BCP-47 locale tag (default: the runtime locale).",
        },
        numeric: {
          type: "string",
          enum: [
            "always",
            "auto",
          ],
          default: "always",
          description: "`\"always\"` (default, e.g. \"1 day ago\") or `\"auto\"` (uses \"yesterday\"/\"tomorrow\" where available).",
        },
        style: {
          type: "string",
          enum: [
            "long",
            "short",
            "narrow",
          ],
          default: "long",
          description: "Length of the phrasing (default `\"long\"`).",
        },
      },
    },
} as const satisfies JexsNodeSchema;

export class DateNode extends Node implements Methods<typeof schema> {
  static schema = schema;

  dateNow(format: typeof FORMAT_NAMES[number]): string | number {
    return formatDate(Date.now(), format);
  }

  dateAdd(base: number, amount: number, { unit, format }: Options<typeof schema.dateAdd>): string | number {
    return formatDate(addTo(base, amount, unit), format);
  }

  dateFormat(ms: unknown, { format }: Options<typeof schema.dateFormat>): string | number {
    return formatDate(toNumberValue(ms), format);
  }

  dateParse(v: unknown): number {
    if (typeof v === "number") return v;
    const ms = v instanceof Date ? v.getTime() : Date.parse(String(v));
    if (Number.isNaN(ms)) throw new Error(`$dateParse: ${v instanceof Date ? "an invalid Date" : JSON.stringify(v)} is not a date`);
    return ms;
  }

  dateDiff(from: number, to: number, { unit }: Options<typeof schema.dateDiff>): number {
    return Math.trunc((to - from) / UNIT_MS[unit]);
  }

  datePart(ms: number, part: Args<typeof schema.datePart>[1]): number {
    const d = new Date(ms);
    switch (part) {
      case "year": return d.getUTCFullYear();
      case "month": return d.getUTCMonth() + 1;
      case "day": return d.getUTCDate();
      case "hour": return d.getUTCHours();
      case "minute": return d.getUTCMinutes();
      case "second": return d.getUTCSeconds();
      case "ms": return d.getUTCMilliseconds();
      case "weekday": return d.getUTCDay();
      default: throw new Error(`$datePart: unknown part ${JSON.stringify(part)}`);
    }
  }

  dateStartOf(ms: unknown, { unit, format }: Options<typeof schema.dateStartOf>): string | number {
    return formatDate(boundary(toNumberValue(ms), unit, false), format);
  }

  dateEndOf(ms: unknown, { unit, format }: Options<typeof schema.dateEndOf>): string | number {
    return formatDate(boundary(toNumberValue(ms), unit, true), format);
  }

  dateRelative(target: number, base = Date.now(), { unit: fixed, locale, numeric, style }: Options<typeof schema.dateRelative>): string {
    const deltaSec = (target - base) / 1000;
    let unit: Intl.RelativeTimeFormatUnit;
    let value: number;
    if (fixed !== undefined) {
      unit = fixed;
      value = deltaSec / REL_UNIT_SEC[fixed];
    } else {
      ({ unit, value } = pickRelUnit(deltaSec));
    }
    const rtf = new Intl.RelativeTimeFormat(locale, { numeric, style });
    return rtf.format(Math.round(value), unit);
  }
}

function formatDate(ms: number, format: typeof FORMAT_NAMES[number]): string | number {
  if (format === "ms") return ms;
  const d = new Date(ms);
  if (format === "iso") return d.toISOString();
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`;
}

// Fixed-length units in milliseconds (matches the `unit` enum). Calendar
// months/years are intentionally excluded — their length varies, so `dateDiff`
// stays a pure division.
const UNIT_MS: Record<string, number> = {
  ms: 1, second: 1000, minute: 60_000, hour: 3_600_000, day: 86_400_000, week: 604_800_000,
};

const DAY_MS = 86_400_000;

// Seconds per unit for relative-time formatting. Month/year are approximate
// (30-day / 365-day) — documented on `dateRelative`. Ordered largest-first so
// pickRelUnit selects the biggest unit the delta clears.
const REL_UNIT_SEC: Record<string, number> = {
  year: 31_536_000, month: 2_592_000, week: 604_800,
  day: 86_400, hour: 3_600, minute: 60, second: 1,
};

/** Choose the largest relative-time unit whose length the delta reaches, and
 *  express the (signed) delta in that unit. Sub-second deltas fall back to seconds. */
function pickRelUnit(deltaSec: number): { unit: Intl.RelativeTimeFormatUnit; value: number } {
  const abs = Math.abs(deltaSec);
  for (const unit of Object.keys(REL_UNIT_SEC) as Intl.RelativeTimeFormatUnit[]) {
    const sec = REL_UNIT_SEC[unit];
    if (abs >= sec) return { unit, value: deltaSec / sec };
  }
  return { unit: "second", value: deltaSec };
}

/** `ms` plus `amount` `unit`s: a calendar move for months and years, clamped to the target month's last day. */
function addTo(ms: number, amount: number, unit: typeof ADD_UNITS[number]): number {
  if (unit !== "month" && unit !== "year") return ms + amount * UNIT_MS[unit];
  const months = unit === "year" ? amount * 12 : amount;
  if (!Number.isInteger(months)) throw new Error(`$dateAdd moves whole months, got ${amount} ${unit}s`);
  const d = new Date(ms);
  const target = d.getUTCMonth() + months;
  const y = d.getUTCFullYear() + Math.floor(target / 12);
  const mo = ((target % 12) + 12) % 12;
  const lastDay = new Date(Date.UTC(y, mo + 1, 0)).getUTCDate();
  return Date.UTC(y, mo, Math.min(d.getUTCDate(), lastDay), d.getUTCHours(), d.getUTCMinutes(), d.getUTCSeconds(), d.getUTCMilliseconds());
}

/** Start (or end) boundary of the UTC calendar unit containing `ms`. */
function boundary(ms: number, unit: string, end: boolean): number {
  const d = new Date(ms);
  const y = d.getUTCFullYear();
  const mo = d.getUTCMonth();
  const da = d.getUTCDate();
  const h = d.getUTCHours();
  const mi = d.getUTCMinutes();
  const s = d.getUTCSeconds();

  switch (unit) {
    case "year":
      return end ? Date.UTC(y + 1, 0, 1) - 1 : Date.UTC(y, 0, 1);
    case "month":
      return end ? Date.UTC(y, mo + 1, 1) - 1 : Date.UTC(y, mo, 1);
    case "week": {
      // Monday-start (ISO): getUTCDay is 0=Sun..6=Sat.
      const start = Date.UTC(y, mo, da) - ((d.getUTCDay() + 6) % 7) * DAY_MS;
      return end ? start + 7 * DAY_MS - 1 : start;
    }
    case "day": {
      const start = Date.UTC(y, mo, da);
      return end ? start + DAY_MS - 1 : start;
    }
    case "hour": {
      const start = Date.UTC(y, mo, da, h);
      return end ? start + 3_600_000 - 1 : start;
    }
    case "minute": {
      const start = Date.UTC(y, mo, da, h, mi);
      return end ? start + 60_000 - 1 : start;
    }
    case "second": {
      const start = Date.UTC(y, mo, da, h, mi, s);
      return end ? start + 1000 - 1 : start;
    }
    default: throw new Error(`$date${end ? "EndOf" : "StartOf"}: unknown unit ${JSON.stringify(unit)}`);
  }
}
