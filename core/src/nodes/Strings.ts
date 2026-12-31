import { randomString, toStringValue } from "../helpers.js";
import { getBytes } from "../streams.js";
import { Node } from "./Node.js";
import type { JexsNodeSchema, JexsPropertySchema, List, Methods, Options } from "../schema.js";

/**
 * Chunk size for feeding `btoa`, because `String.fromCharCode(...bytes)` is a
 * spread and ~100k arguments overflows the stack. Affects speed only, never the
 * output. Retires on Node 25+, whose V8 has `Uint8Array.prototype.toBase64`.
 */
const BASE64_CHUNK = 8192;

const STRING_LIST = { type: "array", items: { type: "string" } } as const satisfies JexsPropertySchema;

const PAD = { type: "string", default: " ", description: "The text to pad with, repeated as needed (default `\" \"`)." } as const satisfies JexsPropertySchema;

const PAD_SLOTS = [
  { type: ["string", "number"], description: "The string or number to pad." },
  { type: "number", description: "Target total length." },
] as const satisfies readonly JexsPropertySchema[];

const FLAGS = {
  type: "string",
  pattern: "^(?!.*(.).*\\1)[imsuv]*$",
  markdownDescription: "Regular expression flags, each at most once: `i` (ignore case), `m` (multiline `^`/`$`), `s` (`.` matches newlines), `u` / `v` (Unicode). Whether to match once or everywhere is the `all` sibling, not a `g` flag.",
} as const satisfies JexsPropertySchema;

// Selected by value, so `flags` is refused unless `regex` is true.
const REGEX = {
  type: "boolean",
  default: false,
  markdownDescription: "Read the pattern slot as a regular expression source (no surrounding slashes) instead of literal text. Without it the slot is always literal, so text from data never runs as a pattern.",
  variants: { true: { siblings: { flags: FLAGS } } },
} as const satisfies JexsPropertySchema;

const schema = {
    concat: {
      type: "array",
      items: {},
      output: "string",
      pure: true,
      markdownDescription:"Joins an array of values into a single string.",
      examples: [
        "{ \"$concat\": [\"Hello, \", { \"$var\": \"name\" }, \"!\"] }",
      ],
    },
    upper: {
      output: "string",
      pure: true,
      markdownDescription:"Converts a string to uppercase.",
      examples: [
        "{ \"$upper\": { \"$var\": \"name\" } }",
      ],
    },
    lower: {
      output: "string",
      pure: true,
      markdownDescription:"Converts a string to lowercase.",
      examples: [
        "{ \"$lower\": { \"$var\": \"name\" } }",
      ],
    },
    capitalize: {
      output: "string",
      pure: true,
      markdownDescription:"Uppercases the first character, lowercases the rest.",
      examples: [
        "{ \"$capitalize\": \"hELLO\" }",
      ],
    },
    trim: {
      output: "string",
      pure: true,
      markdownDescription:"Removes leading and trailing whitespace.",
      examples: [
        "{ \"$trim\": \"  hello  \" }",
      ],
    },
    trimStart: {
      output: "string",
      pure: true,
      markdownDescription:"Removes leading whitespace.",
      examples: [
        "{ \"$trimStart\": \"  hello\" }",
      ],
    },
    trimEnd: {
      output: "string",
      pure: true,
      markdownDescription:"Removes trailing whitespace.",
      examples: [
        "{ \"$trimEnd\": \"hello  \" }",
      ],
    },
    length: {
      output: "number",
      pure: true,
      markdownDescription:"Returns the character count of a string. For the number of items in an array, use `count`.",
      examples: [
        "{ \"$length\": { \"$var\": \"name\" } }",
      ],
    },
    randomString: {
      type: "number",
      default: 32,
      output: "string",
      pure: true,
      markdownDescription:"A random string, the value's length long (default 32), of the characters in `chars` (letters and digits by default). Safe to use as a token.",
      examples: [
        "{ \"$randomString\": 16 }",
        "{ \"$randomString\": 6, \"chars\": \"0123456789\" }",
      ],
      siblings: {
        chars: {
          type: "string",
          description: "The characters to draw from, 1 to 256 of them (default letters and digits). Hex is `\"0123456789abcdef\"`; leave out look-alikes such as `0` and `O` for a code people type.",
        },
      },
    },
    slug: {
      output: "string",
      pure: true,
      markdownDescription:"Converts a string to a URL-safe lowercase slug, stripping accents and special characters.",
      examples: [
        "{ \"$slug\": \"Hello World!\" }",
      ],
    },
    toBase64: {
      output: "string",
      pure: true,
      markdownDescription:"Encodes a string as base64, or bytes (a `Uint8Array` or `Buffer`, such as a binary file `$file` loaded) as they are. The text is read as UTF-8, so any character encodes, not just the Latin-1 range the platform's own `btoa` is limited to.\n\nPass `urlSafe: true` for the alphabet URLs and JWTs use (`-` and `_` in place of `+` and `/`, padding dropped).",
      examples: [
        "{ \"$toBase64\": { \"$concat\": [{ \"$var\": \"user\" }, \":\", { \"$var\": \"key\" }] } }",
      ],
      siblings: {
        urlSafe: {
          type: "boolean",
          description: "Use the URL-safe alphabet and drop the `=` padding.",
        },
      },
    },
    fromBase64: {
      // Typed, unlike the ops around it: those coerce whatever they are given,
      // while this one needs text that already IS base64, so a number-output
      // expression here is a mistake worth catching in the editor.
      type: "string",
      output: "string",
      pure: true,
      markdownDescription:"Decodes base64 back to a string, reading the bytes as UTF-8, or as the `encoding` given; `encoding: \"bytes\"` gives the bytes themselves, for a file. Accepts either alphabet and tolerates missing padding, so a value that arrived URL-safe needs no flag.",
      outputDescription: "The decoded text, or with `encoding: \"bytes\"` the bytes. Throws if the input is not valid base64.",
      examples: [
        "{ \"$fromBase64\": { \"$var\": \"token\" } }",
        "{ \"$file\": \"/uploads/a.png\", \"write\": { \"$fromBase64\": { \"$var\": \"request.body.image\" }, \"encoding\": \"bytes\" } }",
      ],
      siblings: {
        encoding: {
          type: "string",
          default: "utf-8",
          variantBy: "value",
          markdownDescription: "How to read the decoded bytes: a text encoding by its standard label (`\"utf-8\"`, `\"utf-16le\"`, `\"windows-1252\"`, `\"shift_jis\"`, ...), or `\"bytes\"` for the bytes as they are.",
          variants: {
            bytes: { output: { type: "object", $ref: "#/$defs/_bytes" }, outputDescription: "The decoded bytes." },
          },
        },
      },
    },
    parseJSON: {
      // Typed for the same reason as `fromBase64`: this reads text that already
      // IS JSON rather than stringifying whatever arrives. An object is the bytes,
      // blob or file that text is in.
      type: ["string", "object"],
      pure: true,
      markdownDescription:"Parses JSON: a string, or the UTF-8 text that bytes, a blob or a file hold, so a file or a fetched body is parsed without reading it as text first. Text that is not valid JSON is an error, which `$catch` can handle.",
      outputDescription: "The parsed value, which can be any JSON type (object, array, number, string, boolean, or `null`).",
      examples: [
        "{ \"$parseJSON\": { \"$var\": \"raw\" } }",
        "{ \"$parseJSON\": { \"$var\": \"request.body.settings\" } }",
      ],
    },
    stringify: {
      output: "string",
      pure: true,
      markdownDescription:"Serializes a value to a JSON string, whatever its type: an array is serialized as the array.",
      examples: [
        "{ \"$stringify\": { \"$var\": \"obj\" }, \"indent\": 2 }",
      ],
      siblings: {
        indent: {
          type: "number",
          description: "Spaces to indent each level by, to pretty-print. Omitted or 0, the output is on one line.",
        },
      },
    },
    substring: {
      tuple: [
        2,
        3,
      ],
      prefixItems: [
        { type: "string", description: "The source string." },
        { type: "number", description: "Start index (inclusive)." },
        { type: "number", description: "End index (exclusive). Defaults to the end of the string." },
      ],
      output: "string",
      pure: true,
      markdownDescription:"Extracts a substring.",
      examples: [
        "{ \"$substring\": [\"hello world\", 6] }",
      ],
    },
    replace: {
      tuple: 3,
      prefixItems: [
        { type: "string", description: "The input string." },
        { type: "string", description: "The text to find, matched literally unless `regex: true`." },
        { type: "string", description: "The replacement. Inserted as-is, except under `regex: true`, where `$1`, `$<name>` and `$&` insert captures." },
      ],
      output: "string",
      pure: true,
      markdownDescription:"Replaces occurrences in `[input, find, replacement]`. The search is literal and replaces every occurrence; set `all: false` for only the first, and `regex: true` to search with a regular expression.",
      examples: [
        "{ \"$replace\": [\"foo foo\", \"foo\", \"bar\"] }",
        "{ \"$replace\": [\"a1 b22\", \"\\\\d+\", \"#\"], \"regex\": true }",
      ],
      siblings: {
        all: {
          type: "boolean",
          default: true,
          description: "Replace every occurrence (default `true`); `false` replaces only the first.",
        },
        regex: REGEX,
      },
    },
    split: {
      tuple: 2,
      prefixItems: [
        { type: "string", description: "The string to split." },
        { type: "string", description: "The separator, matched literally unless `regex: true`." },
      ],
      output: STRING_LIST,
      pure: true,
      markdownDescription:"Splits a string into an array. Pass `regex: true` to split on a regular expression.",
      examples: [
        "{ \"$split\": [\"a,b,c\", \",\"] }",
        "{ \"$split\": [\"a , b,c\", \"\\\\s*,\\\\s*\"], \"regex\": true }",
      ],
      siblings: { regex: REGEX },
    },
    padStart: {
      tuple: 2,
      prefixItems: PAD_SLOTS,
      output: "string",
      pure: true,
      markdownDescription:"Pads the start of a string or number to a target length, with `pad` (default `\" \"`).",
      examples: [
        "{ \"$padStart\": [\"5\", 3], \"pad\": \"0\" }",
      ],
      siblings: {
        pad: PAD,
      },
    },
    padEnd: {
      tuple: 2,
      prefixItems: PAD_SLOTS,
      output: "string",
      pure: true,
      markdownDescription:"Pads the end of a string or number to a target length, with `pad` (default `\" \"`).",
      examples: [
        "{ \"$padEnd\": [\"hi\", 5], \"pad\": \".\" }",
      ],
      siblings: {
        pad: PAD,
      },
    },
    repeat: {
      tuple: 2,
      prefixItems: [
        { type: "string", description: "The string to repeat." },
        { type: "number", description: "Number of repetitions." },
      ],
      output: "string",
      pure: true,
      markdownDescription:"Repeats a string N times.",
      examples: [
        "{ \"$repeat\": [\"ab\", 3] }",
      ],
    },
    startsWith: {
      tuple: 2,
      prefixItems: [
        { type: "string", description: "The string to test." },
        { type: "string", description: "The prefix to look for." },
      ],
      output: "boolean",
      pure: true,
      markdownDescription:"Returns `true` if a string starts with the given prefix.",
      examples: [
        "{ \"$startsWith\": [\"hello world\", \"hello\"] }",
      ],
    },
    endsWith: {
      tuple: 2,
      prefixItems: [
        { type: "string", description: "The string to test." },
        { type: "string", description: "The suffix to look for." },
      ],
      output: "boolean",
      pure: true,
      markdownDescription:"Returns `true` if a string ends with the given suffix.",
      examples: [
        "{ \"$endsWith\": [\"hello world\", \"world\"] }",
      ],
    },
    contains: {
      tuple: 2,
      prefixItems: [
        { type: "string", description: "The string to test." },
        { type: "string", description: "The substring to look for, matched literally unless `regex: true`." },
      ],
      output: "boolean",
      pure: true,
      markdownDescription:"Returns `true` if a string contains the given substring. Pass `regex: true` to test a regular expression instead.",
      examples: [
        "{ \"$contains\": [\"hello world\", \"world\"] }",
        "{ \"$contains\": [{ \"$var\": \"name\" }, \"^admin\"], \"regex\": true, \"flags\": \"i\" }",
      ],
      siblings: { regex: REGEX },
    },
    match: {
      tuple: 2,
      prefixItems: [
        { type: "string", description: "The string to search." },
        { type: "string", description: "The regular expression source, without surrounding slashes." },
      ],
      output: { $ref: "#/$defs/_regexMatch" },
      outputDescription: "The first match, or `null` when nothing matches.",
      pure: true,
      markdownDescription:"Matches a regular expression against a string and returns the first match. Pass `all: true` for every match, and `capture` for one group's text instead of the whole match object.",
      examples: [
        "{ \"$match\": [\"2026-09-28\", \"(?<year>\\\\d{4})-(\\\\d{2})\"] }",
        "{ \"$match\": [{ \"$var\": \"path\" }, \"^/users/(\\\\d+)\"], \"capture\": 1 }",
        "{ \"$match\": [\"a1 b22\", \"\\\\d+\"], \"all\": true, \"capture\": 0 }",
      ],
      siblings: {
        // Both values have an output, so an `all` from an expression gives one of them.
        all: {
          type: "boolean",
          markdownDescription: "Return every match, as an array of match objects (`[]` when there are none).",
          variants: {
            true: { output: { type: "array", items: { $ref: "#/$defs/_regexMatch" } } },
            false: { output: { $ref: "#/$defs/_regexMatch" } },
          },
        },
        flags: FLAGS,
      },
      variants: {
        capture: {
          type: ["number", "string"],
          output: "string",
          markdownDescription: "Return one group's text instead of the match object: a number picks a numbered group (`0` is the whole match), a string a named group. `null` when nothing matches or the group took no part.",
          // Checked before the root's `all`, so with `all: true` the texts of every match.
          siblings: {
            all: {
              type: "boolean",
              description: "Return the group's text in every match, as an array (`[]` when there are none).",
              variants: {
                true: {
                  output: { type: "array", items: { type: ["string", "null"] } },
                  outputDescription: "The chosen group's text from every match, `null` where a match left it unset.",
                },
                false: { output: "string" },
              },
            },
          },
        },
      },
    },
    escapeRegex: {
      output: "string",
      pure: true,
      markdownDescription:"Escapes every regular-expression metacharacter, so the text matches itself when spliced into a pattern for `regex: true` or `$match`.",
      examples: [
        "{ \"$match\": [{ \"$var\": \"line\" }, { \"$concat\": [\"^\", { \"$escapeRegex\": { \"$var\": \"key\" } }, \"=(.*)\"] }], \"capture\": 1 }",
      ],
    },
    normalize: {
      output: "string",
      pure: true,
      markdownDescription:"Unicode-normalizes a string (default `\"NFC\"`). Apply before comparing, sorting, or hashing text that may carry combining marks or compatibility forms so equivalent strings share one representation.",
      examples: [
        "{ \"$normalize\": { \"$var\": \"name\" } }",
      ],
      siblings: {
        form: {
          type: "string",
          enum: [
            "NFC",
            "NFD",
            "NFKC",
            "NFKD",
          ],
          default: "NFC",
          description: "Normalization form (default `\"NFC\"`).",
        },
      },
    },
    segment: {
      output: STRING_LIST,
      pure: true,
      markdownDescription:"Splits a string into Unicode-correct segments via `Intl.Segmenter`, unlike the code-unit `split`. `\"grapheme\"` (default) yields user-perceived characters, so emoji and combining marks stay whole, where `length` and indexes count several units in one. `\"word\"` yields locale-aware word boundaries (works for scripts without spaces, e.g. Chinese/Japanese/Thai). `\"sentence\"` yields sentences.",
      outputDescription: "An array of segment strings. `\"word\"`/`\"sentence\"` granularity includes the whitespace and punctuation segments between words.",
      examples: [
        "{ \"$segment\": \"a\\ud83d\\udc4db\" }",
        "{ \"$segment\": { \"$var\": \"text\" }, \"granularity\": \"word\" }",
      ],
      siblings: {
        granularity: {
          type: "string",
          enum: [
            "grapheme",
            "word",
            "sentence",
          ],
          default: "grapheme",
          description: "Segment boundary type (default `\"grapheme\"`).",
        },
        locale: {
          type: "string",
          description: "BCP-47 locale tag for word/sentence boundaries (default: the runtime locale).",
        },
      },
    },
} as const satisfies JexsNodeSchema;

const schemaDefs = {
  _regexMatch: {
    type: "object",
    description: "One regular-expression match, as `$match` returns it.",
    properties: {
      match: { type: "string", description: "The whole matched text." },
      index: { type: "number", description: "Where the match starts in the string." },
      captures: { type: "array", items: { type: ["string", "null"] }, description: "The numbered groups' text, `null` for a group that took no part." },
      groups: { type: "object", additionalProperties: { type: ["string", "null"] }, description: "The named groups' text, by name; empty when the pattern names none." },
    },
  },
};

const text = toStringValue;

export class StringNode extends Node implements Methods<typeof schema> {
  static schema = schema;
  static schemaDefs = schemaDefs;

  /**
   * Compiled patterns, per instance so one resolver's templates never evict
   * another's. FIFO-bounded; a hit is a single `Map.get`.
   */
  private readonly regexCache = new Map<string, RegExp>();

  concat(parts: List): string {
    let out = "";
    for (let i = 0; i < parts.length; i++) out += text(parts[i]);
    return out;
  }
  upper(v: unknown): string { return text(v).toUpperCase(); }
  lower(v: unknown): string { return text(v).toLowerCase(); }
  capitalize(v: unknown): string {
    const s = text(v);
    return s.length === 0 ? s : s.charAt(0).toUpperCase() + s.slice(1).toLowerCase();
  }
  trim(v: unknown): string { return text(v).trim(); }
  trimStart(v: unknown): string { return text(v).trimStart(); }
  trimEnd(v: unknown): string { return text(v).trimEnd(); }
  length(v: unknown): number {
    if (Array.isArray(v)) throw new Error("length takes a string: use `count` for an array");
    return text(v).length;
  }

  randomString(length: number, { chars }: Options<typeof schema.randomString>): string {
    if (!Number.isInteger(length) || length < 0) {
      throw new Error(`$randomString takes a length, a whole number of characters, got ${JSON.stringify(length)}`);
    }
    return randomString(length, chars);
  }

  toBase64(value: unknown, { urlSafe }: Options<typeof schema.toBase64>): string {
    // Text through TextEncoder, not straight into `btoa`, which is Latin-1
    // only: `btoa("héllo")` throws on its own.
    const bytes = value instanceof Uint8Array ? value : new TextEncoder().encode(text(value));
    let binary = "";
    for (let at = 0; at < bytes.length; at += BASE64_CHUNK) {
      binary += String.fromCharCode(...bytes.subarray(at, at + BASE64_CHUNK));
    }
    const encoded = btoa(binary);
    return urlSafe ? encoded.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "") : encoded;
  }

  fromBase64(value: string, { encoding }: Options<typeof schema.fromBase64>): string | Uint8Array {
    // Checked first, so a wrong label is named as one rather than after the decoding.
    let decoder: TextDecoder | null = null;
    if (encoding !== "bytes") {
      try {
        decoder = new TextDecoder(encoding);
      } catch {
        throw new Error(`$fromBase64: encoding ${JSON.stringify(encoding)} is neither a text encoding nor "bytes"`);
      }
    }
    // Either alphabet, padded or not: a URL-safe value usually arrives stripped,
    // and `atob` wants the standard characters and a length that is a multiple of 4.
    const standard = value.trim().replace(/-/g, "+").replace(/_/g, "/");
    const binary = atob(standard + "=".repeat((4 - (standard.length % 4)) % 4));
    const bytes = new Uint8Array(binary.length);
    for (let at = 0; at < binary.length; at++) bytes[at] = binary.charCodeAt(at);
    return decoder ? decoder.decode(bytes) : bytes;
  }

  slug(v: unknown): string {
    return text(v)
      .toLowerCase()
      .normalize("NFD")
      .replace(SLUG_DIACRITICS, "")
      .replace(SLUG_NON_ALNUM, "")
      .replace(SLUG_SPACES, "-")
      .replace(SLUG_DASHES, "-")
      .replace(SLUG_EDGE_DASHES, "");
  }

  parseJSON(v: string | Record<string, unknown>): unknown {
    const parse = (source: string): unknown => {
      try {
        return JSON.parse(source);
      } catch (e) {
        throw new Error(`$parseJSON: ${e instanceof Error ? e.message : String(e)}`);
      }
    };
    if (v instanceof Blob) return v.text().then(parse);
    const bytes = getBytes(v);
    return parse(bytes ? new TextDecoder().decode(bytes) : text(v));
  }

  // A blob or file is shown as what it is, never as its bytes.
  stringify(value: unknown, { indent }: Options<typeof schema.stringify>): string {
    return JSON.stringify(value, (_key, v: unknown) =>
      v instanceof Blob ? { name: v instanceof File ? v.name : undefined, type: v.type, size: v.size } : v, indent || undefined);
  }

  substring(s: string, start: number, end: number | undefined): string {
    return s.substring(start, end);
  }

  replace(s: string, find: string, replacement: string, { all, regex, flags }: Options<typeof schema.replace>): string {
    if (regex) return s.replace(compileRegex(this.regexCache, "replace", find, flags, all), replacement);
    // A function replacer, so `$&` and `$1` in literal text are inserted as written.
    return all ? s.split(find).join(replacement) : s.replace(find, () => replacement);
  }

  split(s: string, separator: string, { regex, flags }: Options<typeof schema.split>): string[] {
    if (regex) return s.split(compileRegex(this.regexCache, "split", separator, flags, false));
    return s.split(separator);
  }

  padStart(s: string | number, length: number, { pad }: Options<typeof schema.padStart>): string { return text(s).padStart(length, pad); }
  padEnd(s: string | number, length: number, { pad }: Options<typeof schema.padEnd>): string { return text(s).padEnd(length, pad); }
  repeat(s: string, count: number): string { return s.repeat(Math.max(0, count)); }
  startsWith(s: string, prefix: string): boolean { return s.startsWith(prefix); }
  endsWith(s: string, suffix: string): boolean { return s.endsWith(suffix); }

  contains(s: string, find: string, { regex, flags }: Options<typeof schema.contains>): boolean {
    if (regex) return compileRegex(this.regexCache, "contains", find, flags, false).test(s);
    return s.includes(find);
  }

  match(s: string, pattern: string, { all, capture, flags }: Options<typeof schema.match>): unknown {
    const pick = capture === undefined ? toMatchObject : (m: RegExpMatchArray) => getCapture(m, capture);
    if (all) return [...s.matchAll(compileRegex(this.regexCache, "match", pattern, flags, true))].map(m => pick(m));
    const m = compileRegex(this.regexCache, "match", pattern, flags, false).exec(s);
    return m ? pick(m) : null;
  }

  escapeRegex(v: unknown): string { return text(v).replace(REGEX_SPECIALS, "\\$&"); }
  normalize(v: unknown, { form }: Options<typeof schema.normalize>): string { return text(v).normalize(form); }

  segment(v: unknown, { granularity, locale }: Options<typeof schema.segment>): string[] {
    const segmenter = new Intl.Segmenter(locale, { granularity });
    const out: string[] = [];
    for (const s of segmenter.segment(text(v))) out.push(s.segment);
    return out;
  }
}

const REGEX_CACHE_MAX = 200;
const REGEX_CACHE_MAX_SOURCE = 1024;

/** Compile `source` with `flags` (plus `g` when `global`) through `cache`. */
function compileRegex(
  cache: Map<string, RegExp>,
  op: string,
  source: string,
  flags: string | undefined,
  global: boolean,
): RegExp {
  const own = flags ?? "";
  const key = own + (global ? "g" : "") + "\0" + source;
  const hit = cache.get(key);
  if (hit) {
    hit.lastIndex = 0;
    return hit;
  }
  let re: RegExp;
  try {
    re = new RegExp(source, global ? own + "g" : own);
  } catch (e) {
    throw new Error(`Invalid regex "${source}" in $${op}: ${e instanceof Error ? e.message : String(e)}`);
  }
  if (source.length <= REGEX_CACHE_MAX_SOURCE) {
    // size >= MAX guarantees at least one entry, so the oldest key is non-null.
    if (cache.size >= REGEX_CACHE_MAX) cache.delete(cache.keys().next().value!);
    cache.set(key, re);
  }
  return re;
}

/** A match as plain JSON: groups that took no part come back `null`, not `undefined`. */
function toMatchObject(m: RegExpMatchArray): Record<string, unknown> {
  const groups: Record<string, string | null> = {};
  for (const [name, value] of Object.entries(m.groups ?? {})) groups[name] = value ?? null;
  return { match: m[0], index: m.index ?? 0, captures: m.slice(1).map(v => v ?? null), groups };
}

/** One group's text: a number picks a numbered group (0 the whole match), a
 *  string a named one. A name the pattern does not define is a template bug. */
function getCapture(m: RegExpMatchArray, capture: unknown): string | null {
  if (typeof capture === "number") return m[capture] ?? null;
  const name = String(capture);
  if (!m.groups || !(name in m.groups)) throw new Error(`$match: the pattern has no group named "${name}"`);
  return m.groups[name] ?? null;
}

// Slug normalization regexes and the escapeRegex set, hoisted out of the per-call
// chain. All are used only with String.replace (which resets lastIndex), so the
// shared `/g` consts are safe — do not call .test()/.exec() on them.
const SLUG_DIACRITICS = /[̀-ͯ]/g;
const SLUG_NON_ALNUM = /[^a-z0-9\s-]/g;
const SLUG_SPACES = /\s+/g;
const SLUG_DASHES = /-+/g;
const SLUG_EDGE_DASHES = /^-|-$/g;
// The syntax characters plus `/`: every escape here is valid under the `u` and
// `v` flags too. `-` is left alone, since `\-` is a syntax error under both and
// `-` is only special inside a character class.
const REGEX_SPECIALS = /[\\^$.*+?()[\]{}|/]/g;
