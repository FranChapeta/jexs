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
      markdownDescription: "Translates the text written in elements and their text attributes into the given language, from here on in this scope, by a `dictionary`. Text it lacks shows as written.\n\nAn array written as content is one sentence, looked up with `{0}`, `{1}`... for its other items: `[\"You have \", { \"$var\": \"n\" }, \" items\"]` is `\"You have {0} items\"`. What an expression returns is data and is not translated, so put text it chooses or builds in `$translateText`. An element with `translate: \"no\"` is left alone.\n\nA server page's handlers translate too, with the same dictionary. To switch the language from a handler, add `\"$bubble\": true`; `null` stops translating.",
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
          description: "The translations: each text as written (a sentence with its `{n}`) to its translation, or to its plural forms, picked by the sentence's first number: `{ \"{0} items\": { \"one\": \"{0} elemento\", \"other\": \"{0} elementos\" } }`. Any object does, such as a file's or one made from rows.",
        },
      },
    },
    translateText: {
      output: "string",
      markdownDescription: "Translates a text into the language `$translate` set: one an expression chooses or builds, such as a `$setProp`'s text or a `$if`'s branch. A string is looked up whole. An array is one sentence, looked up with `{0}`, `{1}`... for its other items: `[{ \"$var\": \"name\" }, \" is frozen\"]` is `\"{0} is frozen\"`. Without a translation it is given as written.",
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
      markdownDescription: "The plural forms a language has (`zero`, `one`, `two`, `few`, `many`, `other`), which a plural entry in `$translate`'s `dictionary` needs. English has `one` and `other`; Russian `one`, `few`, `many` and `other`.",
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
