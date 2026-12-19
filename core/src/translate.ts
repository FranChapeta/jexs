/**
 * How text is translated: by an element, its content and its text attributes,
 * and by `$translateText`, for text a step builds or chooses.
 *
 * The rule reads what the template WROTE, not only what it resolved to: a
 * string written in the step is the app's own text, which is looked up; a value
 * a step returns (a name, a number, a request's data) is shown as it is. An
 * array written there is one sentence, looked up with `{0}`, `{1}`... standing
 * for its other items, which the translation may reorder.
 */
import { TRANSLATE, childContext, type Context, type Translation } from "./nodes/Node.js";
import { isObject, toStringValue } from "./helpers.js";

/** Text worth translating: a letter in any script, a currency sign or a percent. */
const TRANSLATABLE = /[\p{L}\p{Sc}%]/u;
// A sentence's `{n}`, the place of its nth item that is not text.
const HAS_PLACEHOLDER = /\{\d+\}/;
// `/g` const used only with String.replace (lastIndex-safe); never call .test/.exec.
const PLACEHOLDER = /\{(\d+)\}/g;
// A place's text that is a number, which picks a plural form as the number does.
const NUMERIC = /^-?\d+(\.\d+)?$/;

/** The translation `$translate` set where `context` runs, on or off. */
function storedTranslation(context: Context): Translation | undefined {
  const translation = context[TRANSLATE];
  return isObject(translation) && typeof translation.language === "string" && isObject(translation.dictionary) ? translation : undefined;
}

/** The translation in effect where `context` runs, if any: none where `translate="no"` holds. */
export function activeTranslation(context: Context): Translation | undefined {
  const translation = storedTranslation(context);
  return translation?.off ? undefined : translation;
}

/**
 * What an element's `translate` attribute does, as HTML has it: `"no"` turns
 * translation off for the element and everything inside it, `"yes"` (or an
 * empty or bare `translate`) on again inside a `"no"`, and anything else keeps
 * what the element is inside. Gives the translation the element's own text
 * takes, and the scope its content renders in, its own when it switched.
 */
export function elementTranslation(context: Context, attribute: unknown): { translation: Translation | undefined; scope: Context } {
  const stored = storedTranslation(context);
  const off = attribute === "no" ? true : attribute === "yes" || attribute === "" || attribute === true ? false : undefined;
  if (!stored || off === undefined || off === Boolean(stored.off)) return { translation: activeTranslation(context), scope: context };
  const switched = { ...stored, off };
  return { translation: off ? undefined : switched, scope: childContext(context, { [TRANSLATE]: switched }) };
}

/**
 * The `Intl.PluralRules` of each language and number of decimals shown, `null`
 * where Intl has no rules for the language: it would use its own default
 * locale's, which differ between the server and the browser.
 */
const pluralRules = new Map<string, Intl.PluralRules | null>();
/** Languages come from requests, so the rules kept are bounded. */
const MAX_PLURAL_RULES = 64;

/** The plural rules of `language` for numbers shown with `decimals` decimals. */
function getPluralRules(language: string, decimals: number): Intl.PluralRules | null {
  const key = `${language} ${decimals}`;
  let rules = pluralRules.get(key);
  if (rules === undefined) {
    try {
      rules = Intl.PluralRules.supportedLocalesOf(language).length > 0 ? new Intl.PluralRules(language, { minimumFractionDigits: decimals }) : null;
    } catch {
      rules = null;
    }
    if (pluralRules.size >= MAX_PLURAL_RULES) pluralRules.clear();
    pluralRules.set(key, rules);
  }
  return rules;
}

/**
 * The plural form `count`, a number as it shows, takes in `language`: `"one"`,
 * `"few"`, `"other"`... Its decimals count, as they do in the language: "1.0"
 * is not "1".
 */
function pluralForm(language: string, count: string): string {
  const decimals = count.split(".")[1]?.length ?? 0;
  return getPluralRules(language, decimals)?.select(Number(count)) ?? "other";
}

/** Every plural form, in CLDR's order, which older engines' Intl does not keep. */
const PLURAL_FORMS = ["zero", "one", "two", "few", "many", "other"];

/** The plural forms `language` has, `["other"]` where Intl has no rules for it. */
export function pluralForms(language: string): string[] {
  const forms: readonly string[] = getPluralRules(language, 0)?.resolvedOptions().pluralCategories ?? ["other"];
  return PLURAL_FORMS.filter(form => forms.includes(form));
}

/**
 * `text` in `translation`'s language: its entry in the dictionary, or `text`
 * as written when it has none, or `""`. An entry of plural forms (`{ "one": ...,
 * "other": ... }`) gives the form `count` takes in the language, or `other`
 * when it has none, or `""`.
 */
function translated(translation: Translation, text: string, count?: string): string {
  const entry = Object.hasOwn(translation.dictionary, text) ? translation.dictionary[text] : undefined;
  const form = isObject(entry) && count !== undefined ? entry[pluralForm(translation.language, count)] : undefined;
  const chosen = typeof form === "string" && form !== "" ? form : isObject(entry) ? entry.other : entry;
  return typeof chosen === "string" && chosen !== "" ? chosen : text;
}

/** `text`, looked up when it is worth translating. */
export function translateString(text: string, translation: Translation | undefined): string {
  return translation && TRANSLATABLE.test(text) ? translated(translation, text) : text;
}

/** The number a sentence's plural form follows: the first of its places that
 *  shows as one, as it shows, for its decimals. */
function countIn(parts: readonly string[]): string | undefined {
  return parts.find(part => NUMERIC.test(part));
}

/**
 * The sentence `items` make: their text as written, with `{n}` for each other
 * item. Undefined when there is no text worth translating, or text holding a
 * `{n}` of its own, which would be taken for a place; its strings are then
 * translated one by one.
 */
export function sentenceKey(items: readonly unknown[]): string | undefined {
  let sentence = "";
  let places = 0;
  let translatable = false;
  for (const item of items) {
    if (typeof item !== "string") { sentence += `{${places++}}`; continue; }
    if (HAS_PLACEHOLDER.test(item)) return undefined;
    sentence += item;
    translatable ||= TRANSLATABLE.test(item);
  }
  return translatable ? sentence : undefined;
}

/**
 * `sentence` (a `sentenceKey`) in `translation`'s language, each `{n}` replaced
 * by `parts[n]`, how its nth place shows; a place with no part stays as written.
 * The first part that shows a number picks the plural form. `escape` applies to
 * the translation's own text, not to the parts, so markup a place rendered goes
 * in as markup.
 */
export function translateSentence(translation: Translation, sentence: string, parts: readonly string[], escape = (text: string) => text): string {
  return escape(translated(translation, sentence, countIn(parts)))
    .replace(PLACEHOLDER, (whole, i: string) => (Number(i) < parts.length ? parts[Number(i)] : whole));
}

/**
 * The text an op shows for a value: `written` is the value as the template
 * wrote it, `value` what it resolved to.
 *
 * - A written string is looked up.
 * - A written array is one sentence: its strings, with `{n}` for each other
 *   item, looked up whole; each other item's value, as text and as it is, goes
 *   where the translation puts its `{n}`. Without a translation, or text worth
 *   translating, its items are joined, its strings looked up one by one.
 * - Anything else (a step's value) is `value`, untouched, as an element a step
 *   returns is: text a step gives is translated where it is written, by
 *   `$translateText`.
 */
export function displayText(written: unknown, value: unknown, translation: Translation | undefined): unknown {
  if (!Array.isArray(written) || !Array.isArray(value)) {
    return typeof value === "string" && written === value ? translateString(value, translation) : value;
  }
  // A sentence's places are data (a name, a count): filled in as they are.
  const sentence = translation ? sentenceKey(written) : undefined;
  if (translation && sentence !== undefined) {
    const places = value.filter((_, i) => typeof written[i] !== "string");
    return translateSentence(translation, sentence, places.map(toStringValue));
  }
  // Not a sentence: each item shows as it would on its own.
  return value.map((item, i) => (typeof written[i] === "string" ? translateString(String(item), translation) : toStringValue(item))).join("");
}

/** Attributes whose text is for people to read, which `$translate` translates
 *  as it does content: the HTML spec's translatable attributes, and ARIA's. */
const TEXT_ATTRS = new Set(["title", "alt", "placeholder", "label", "abbr", "aria-label", "aria-description", "aria-placeholder", "aria-roledescription", "aria-valuetext"]);
/** The `<meta>` names (or Open Graph properties) whose `content` is text to read. */
const TEXT_META = new Set(["description", "keywords", "og:title", "og:description", "og:site_name", "twitter:title", "twitter:description"]);
/** The `<input>` types whose `value` is the button's label. */
const BUTTON_INPUTS = new Set(["button", "submit", "reset"]);

/**
 * Whether attribute `name` of a `tag` element holds text for people to read,
 * which `$translate` translates. `readAttr` reads the element's other attributes:
 * a `<meta>`'s `content` is text when its `name` (or `property`) is a
 * description or title, and an `<input>`'s `value` when it is a button's.
 */
export function isTextAttr(tag: string, name: string, readAttr: (name: string) => unknown): boolean {
  const attr = name.toLowerCase();
  if (TEXT_ATTRS.has(attr)) return true;
  if (tag === "meta" && attr === "content") return TEXT_META.has(String(readAttr("name") ?? readAttr("property") ?? ""));
  if (tag === "input" && attr === "value") return BUTTON_INPUTS.has(String(readAttr("type") ?? "").toLowerCase());
  return false;
}
