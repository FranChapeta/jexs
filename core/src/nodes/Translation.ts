import { Node, TRANSLATE, type Context } from "./Node.js";
import { andThen } from "../Resolver.js";
import { isObject, toBooleanValue } from "../helpers.js";
import { activeTranslation, displayText, pluralForms, translateString } from "../translate.js";
import type { JexsNodeSchema, Methods, Run, Step, StepCompiler } from "../schema.js";

const schema = {
    translate: {
      compile: true,
      type: ["string", "null"],
      // A language that resolves to nothing (a query without `lang`) stops translating, as null does.
      default: null,
      output: "null",
      markdownDescription: "Translates the text the template writes, from here on in this scope, into the given language: an element's content and its text attributes (`title`, `alt`, `placeholder`, `label`, `aria-label`..., a `<meta>` description's `content`), and `$translateText`, for text a step builds or chooses. Text written in an element is looked up, and rendered as the translation, or as written when there is none. An array written there is one sentence: its text is looked up with `{0}`, `{1}`... standing for its other items in order (steps, elements), so `[\"You have \", { \"$var\": \"n\" }, \" items\"]` is looked up as `\"You have {0} items\"`, and each item goes where the translation puts its `{n}`, which may reorder them. What a step returns is not translated: an element it returns has its own text translated, and a string is data. So text a step chooses (a `$if`'s branch, a `$coalesce`'s fallback) or builds (a `$setProp`'s text, a toast) is translated where it is written, by `$translateText`. Nor is the text of an element with `translate: \"no\"`, or inside one, translated. Text is looked up when it has a letter (in any script), a currency sign or a `%`.\nThe translations are its `dictionary`, an object from each text as written to its translation (an empty one counts as none), or to its plural forms: `{ \"{0} items\": { \"one\": \"{0} elemento\", \"other\": \"{0} elementos\" } }` picks the form (`zero`, `one`, `two`, `few`, `many`, `other`) the sentence's first number takes in the language, or `other`. Give the source language a `dictionary` too to pluralize it. They are a value like any other: a file (`{ \"$file\": \"i18n/es.json\" }`), or a database table's rows for the language, with @jexs/server (`{ \"$fromEntries\": { \"$querySelect\": \"translations\", \"columns\": { \"key\": \"original_text\", \"value\": \"translated_text\" }, \"where\": { \"language_code\": \"es\" } } }`). A page rendered with the client script under a `$translate` takes them along: the browser fetches them from a URL of their own, which it keeps until they change, and the page's handlers translate too, with no `$translate` of their own. The language is the scope's own, as a variable written without `$bubble` is; with `\"$bubble\": true` it is set where a bubbled variable lands, the page or the request, so a handler switching it switches it for the handlers that run after. Give `null` or `\"\"` to stop translating.",
      outputDescription: "Always `null`: it sets how the rest of the scope's text shows.",
      examples: [
        "{ \"$translate\": \"es\", \"dictionary\": { \"Hello, {0}\": \"Hola, {0}\", \"Save\": \"Guardar\", \"{0} items\": { \"one\": \"{0} elemento\", \"other\": \"{0} elementos\" } } }",
        "{ \"$translate\": { \"$var\": \"lang\" }, \"dictionary\": { \"$file\": { \"$concat\": [\"i18n/\", { \"$var\": \"lang\" }, \".json\"] } } }",
        "{ \"$translate\": \"fr\", \"dictionary\": { \"$fetch\": \"/i18n/fr.json\" }, \"$bubble\": true }",
        "{ \"$translate\": { \"$var\": \"session.lang\" }, \"dictionary\": { \"$fromEntries\": { \"$querySelect\": \"translations\", \"columns\": { \"key\": \"original_text\", \"value\": \"translated_text\" }, \"where\": { \"language_code\": { \"$var\": \"session.lang\" } } } } }",
      ],
      siblings: {
        dictionary: {
          type: "object",
          description: "The translations: each text as the template writes it (a sentence with its `{n}`) to its translation, or to an object of its plural forms. A text it lacks, or gives as `\"\"`, shows as written.",
        },
      },
    },
    translateText: {
      output: "string",
      markdownDescription: "Text in the language `$translate` set, for text a step builds or chooses before it is shown: a `$setProp`'s or `$setAttr`'s text, a toast's message, a `$if`'s branch, a `$coalesce`'s fallback. A string is looked up whole, written out or as a step gives it (a menu's label from `{ \"$var\": \"label\" }`). An array written out is one sentence, as an element's content is: its text is looked up with `{0}`, `{1}`... standing for its other items, whose values go where the translation puts them, as they are, and the first number among them picks the plural form. So `[{ \"$var\": \"name\" }, \" is frozen\"]` is looked up as `\"{0} is frozen\"`, and a name is never translated. Without `$translate`, or a translation for the text, it is given as written, an array's items joined. A value that is not text is given back as it is.",
      outputDescription: "The text, translated, which an element shows as it is.",
      examples: [
        "{ \"$setProp\": [\"#status\", \"textContent\", { \"$translateText\": \"Saved\" }] }",
        "{ \"$translateText\": [{ \"$var\": \"track.name\" }, \" is frozen\"] }",
        "{ \"$if\": { \"$var\": \"on\" }, \"then\": { \"$translateText\": \"On\" }, \"else\": { \"$translateText\": \"Off\" } }",
        "{ \"$translateText\": [\"Clear \", { \"$lower\": { \"$translateText\": { \"$var\": \"label\" } } }, \" automation\"] }",
      ],
    },
    pluralForms: {
      type: "string",
      output: { type: "array", items: { type: "string" } },
      markdownDescription: "The plural forms a language has, in CLDR's order (`zero`, `one`, `two`, `few`, `many`, `other`): the forms a plural entry in `$translate`'s `dictionary` needs for the language, so that every number reads right. English has `one` and `other`; Russian `one`, `few`, `many` and `other`. A language Intl has no rules for has only `other`, the form `$translate` then takes.",
      outputDescription: "The language's plural form names.",
      examples: [
        "{ \"$pluralForms\": \"ru\" }",
        "{ \"$filter\": { \"$pluralForms\": \"es\" }, \"item\": \"form\", \"do\": { \"$not\": { \"$includes\": [{ \"$keys\": { \"$var\": \"entry\" } }, { \"$var\": \"form\" }] } } }",
      ],
    },
} as const satisfies JexsNodeSchema;

/** `$translate`: the language and dictionary it sets for the scope, where its `$bubble` says. */
class Translate implements Run {
  constructor(private readonly read: Run<readonly unknown[]>, private readonly written: boolean, private readonly bubble: Run) {}
  run(context: Context): unknown {
    return andThen(this.read.run(context), ([language, dictionary]) => {
      const on = typeof language === "string" && language !== "";
      if (on && !this.written) throw new Error("$translate needs a `dictionary` for the language it sets");
      const translation = on ? { language, dictionary: isObject(dictionary) ? dictionary : {} } : undefined;
      return andThen(this.bubble.run(context), up => {
        Node.setContextValue(context, TRANSLATE, translation, toBooleanValue(up));
        return null;
      });
    });
  }
}

export class TranslationNode extends Node implements Methods<typeof schema> {
  static schema = schema;

  translate(c: StepCompiler): Run {
    // `$bubble`, the global write modifier, says where it is set.
    return new Translate(c.slots(["$translate", "dictionary"]), c.step.dictionary !== undefined, c.value(c.step.$bubble ?? false));
  }

  // The value as written tells a sentence written out from a list a step gives.
  translateText(value: unknown, _options: unknown, context: Context, step: Step): unknown {
    const written = step.$translateText;
    const translation = activeTranslation(context);
    if (Array.isArray(written) && Array.isArray(value)) return displayText(written, value, translation);
    return typeof value === "string" ? translateString(value, translation) : value;
  }

  pluralForms(language: string): string[] {
    return pluralForms(language);
  }
}
