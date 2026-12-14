import { Node, Context, NodeValue, CLIENT_SCRIPT, SW_SCRIPT, CSRF_TOKEN, TRANSLATE, type Translator } from "./Node.js";
import { andThen, loggerFor, resolve, resolveAll, isOwnedKey, isStep } from "../Resolver.js";
import { Html, escapeHtml, escapeScriptJson, isObject, markupOf, safeAttr, toBooleanValue } from "../helpers.js";
import type { JexsNodeSchema, JexsPropertySchema } from "../schema.js";

// Compact attribute-schema builders for the per-tag variants below. HTML
// attributes are stringly-typed: a boolean attribute's PRESENCE is what counts
// (`open`, `open=""`, `open="open"` are all valid), and numeric attributes are
// often written as strings (`width="100"`). So `bool`/`num` accept the string
// form too — the type is an authoring hint, not a hard constraint — to avoid
// false positives on valid templates.
type A = JexsPropertySchema;
const str = (description: string): A => ({ type: "string", description });
const bool = (description: string): A => ({ type: ["boolean", "string"], description });
const num = (description: string): A => ({ type: ["number", "string"], description });
const en = (values: string[], description: string): A => ({ type: "string", enum: values, description });
/** A per-tag variant: just the element-specific attributes (output inherits the
 *  method's `"string"`). */
const tag = (siblings: Record<string, A>) => ({ siblings });

// HTML global attributes — valid on every element, so they live on the method
// (not per-variant). `class`/`style` accept their special shapes.
const GLOBAL: Record<string, A> = {
  content: { description: "Children of the element: text, a step, or an array mixing them. Text is escaped, so it shows as written; a step's value renders as markup only when it is HTML (`$tag`, `$html`), and any other string it returns as text." },
  translate: en(["yes", "no"], "`\"no\"` keeps this element's own text out of `$translate`: code samples, names, brands. An element inside it is translated unless it says `\"no\"` too. Rendered as the HTML attribute, which translation tools read too."),
  events:  { $ref: "#/$defs/_eventMap", description: "DOM event handlers, keyed by event name: `{ \"$tag\": \"button\", \"events\": { \"click\": { \"do\": [...] } } }`, or a step that resolves to such a map, read as data. Two names are not DOM events: `mount` runs once when the element is hydrated, and `sw-message` runs for each message the service worker posts (`$swPost`), with the message as `value`." },
  params:  { map: true, description: "Variables for the handlers of this element and of the elements inside it, read when an event fires: a row's `{ \"path\": ... }` is `{ \"$var\": \"path\" }` in them, the nearest element's `params` winning. Rendered as the `data-jexs-params` attribute, which `$setAttr` rewrites (with an object) when the row moves." },
  class:   { type: ["string", "array", "object"], items: { type: "string" }, description: "Class list: a string, array, or `{ className: bool }` map." },
  id:      str("Element id."),
  style:   { type: ["object", "string"], description: "Inline style: a camel/kebab-case object, or a string." },
  title:   str("Advisory title (tooltip)."),
  role:    str("ARIA role."),
  hidden:  bool("Hide the element."),
  lang:    str("Language code (BCP 47)."),
  dir:     en(["ltr", "rtl", "auto"], "Text direction."),
  tabindex: num("Tab order index."),
  draggable: bool("Whether the element is draggable."),
  spellcheck: bool("Enable spellchecking."),
  slot:    str("Slot name (web components)."),
  contenteditable: { type: ["boolean", "string"], description: "Whether the element is editable." },
};

/** Siblings the element reads itself rather than rendering as attributes. The `$`
 *  keys (the op, and the global step keys) belong to the resolver and never render. */
const RESERVED_KEYS = new Set(["content", "events"]);
const SELF_CLOSING = new Set([
  "area", "base", "br", "col", "embed", "hr", "img", "input",
  "link", "meta", "source", "track", "wbr",
]);

export class ElementNode extends Node {
  // An `events` value is a MAP of event-name → handler, so each handler's shape
  // (`do` steps, `preventDefault`, `stopPropagation`) is documented via
  // additionalProperties rather than mis-routed through exprFlat (event names
  // aren't handler keys, so the generic map helper gives no completion). A step
  // in its place resolves to the map, so it is checked as one with an object output.
  static schemaDefs: Record<string, Record<string, unknown>> = {
    _eventMap: {
      if: { type: "object", propertyNames: { not: { pattern: "^\\$" } } },
      then: { type: "object", additionalProperties: { $ref: "#/$defs/_eventHandler" } },
      else: { $ref: "#/$defs/exprFlat_object" },
    },
    _eventHandler: {
      if: { type: "object" },
      then: {
        properties: {
          // `do` is an array of steps or a single one, both run as they are. Both
          // branches require an expression object: a bare primitive step is a
          // no-op, so it's rejected here (unlike `anyVal`, whose trailing `else`
          // would allow it).
          do: {
            if: { type: "array" },
            then: { items: { $ref: "#/$defs/exprFlat" } },
            else: { $ref: "#/$defs/exprFlat" },
            description: "Steps to run when the event fires, in a scope of their own holding `event`, `target` (the element the handler is on, or the match when the handler has a `target` selector) and `value` (the target's value; for `sw-message`, the message), plus the `params` of the nearest element around it that has them. With a `target` selector the scope also has `index` and, for an event with a pointer position, `side`. A write meant as page state, for later handlers to read, takes `$bubble`. A single expression is also accepted.",
          },
          target: {
            $ref: "#/$defs/strOrExpr",
            description: "A CSS selector, or an expression resolved to one when the element renders: the handler runs only for an event inside a matching element within this one (`li` on a list runs for any row, rows added later included), with that element as `target`. Its scope adds `index`, the target's position among its parent's element children, the numbering `$insertHtml`, `$moveElement` and `$move` use. For an event with a pointer position (clicks, drags, pointer and mouse moves) it adds `side`, `\"before\"` or `\"after\"` in DOM order by the half of the target the pointer is in, along the list whichever way it runs. Without a match the handler, `preventDefault` and `stopPropagation` are skipped.",
          },
          preventDefault: { $ref: "#/$defs/boolOrExpr", description: "Call `preventDefault()` on the event. An expression is resolved once, when the element renders; to decide per event, call `$preventDefault` in the steps." },
          stopPropagation: { $ref: "#/$defs/boolOrExpr", description: "Call `stopPropagation()` on the event. An expression is resolved once, when the element renders; to decide per event, call `$stopPropagation` in the steps." },
          throttle: {
            anyOf: [{ $ref: "#/$defs/numOrExpr" }, { const: "frame" }],
            markdownDescription: "Run at most once per this many milliseconds: the first event runs at once, the ones after it within the time are held, and the last of them runs when it is up, so a drag still ends where the pointer let go. `\"frame\"` runs once per animation frame, with the frame's last event, which suits a handler that moves something on screen. Against button spam, a drag or a scroll. Not with `debounce`.\n\nA held run happens after the event has been dispatched, so `$preventDefault` and `$stopPropagation` in the steps act too late on it: use the `preventDefault` and `stopPropagation` options, which act on every event, held or not.",
          },
          debounce: {
            $ref: "#/$defs/numOrExpr",
            markdownDescription: "Run once, this many milliseconds after the last event: each event within the time starts it again, so the steps run when the events stop, with the last of them. For a search box as it is typed in, or the end of a resize. Not with `throttle`.\n\nThe run happens after the event has been dispatched, so `$preventDefault` and `$stopPropagation` in the steps act too late: use the `preventDefault` and `stopPropagation` options.",
          },
          // Raw defs get no global keys injected; a handler honors this one.
          $catch: { $ref: "#/$defs/steps", description: "Steps run with `error` bound if `do` fails. Without this a failure is only logged." },
        },
      },
      // A bare array of steps or a single expression is also accepted.
      else: {
        if: { type: "array" },
        then: { items: { $ref: "#/$defs/exprFlat" } },
        else: {},
      },
    },
  };

  static schema: JexsNodeSchema = {
    tag: {
      type: "string",
      output: "string",
      // value-mode WITHOUT an enum: known tags surface their HTML attributes via
      // `variants`, but custom elements and arbitrary attributes still validate
      // (the variants only ADD known-attribute hints, never restrict).
      variantBy: "value",
      exclusive: false,
      markdownDescription: "Renders an HTML element. Attributes are flat keys on the object; `content` holds children.\r\n`class` accepts a string, array, or `{ className: bool }` map. `style` accepts a camel- or kebab-case object.\r\nStrings in `content` are text: escaped, so `<`, `&` and quotes show as written. What a step returns is escaped too unless it is HTML, which `$tag` and `$html` return, so an element returned through `$map`, `$if`, `$runVar` or a variable renders as markup, while a string from a request, a row or a file shows as text.\r\nAttributes hold data safely too: an attribute that takes a URL (`href`, `src`, `action`, `formaction`, `poster`, ...) writes a `javascript:` or `vbscript:` URL as `about:blank#blocked` and logs a warning, so a stored link cannot run script, and `srcdoc` takes its value as `content` does (HTML as markup, a string as text).\r\nFor `<style>`/`<script>` the `content` is emitted as literal text (no escaping/translation); a `<style>` object `content` is compiled to CSS, and a `<script>` with a JSON `type` (`application/json` or a `+json` media type such as `application/ld+json`) has its `content` resolved and serialized to safely-escaped JSON. A `<style>` value cannot end the element: its `</style` is written `<\\/style`.\r\nWire DOM events via an `\"events\"` object. To render conditionally, wrap the element in `$if`/`then`.\r\nA step in `content` renders what it returns as a value: an object it returns is data and renders as nothing, so a template held in a variable renders only through `$runVar` (`{ \"$runVar\": \"card\" }`).",
      outputDescription: "HTML: markup that `content` renders as written. Anywhere a string is taken (string ops, JSON, a response) it reads as its markup, and a response that is HTML is sent as `text/html`. Joining it with `$concat` or `$join` gives a plain string, which content escapes; put the elements in a content array instead.",
      examples: [
        "{ \"$tag\": \"button\", \"class\": \"btn\", \"events\": { \"click\": { \"do\": [...] } }, \"content\": [\"Submit\"] }",
      ],
      siblings: GLOBAL,
      variants: {
        a:        tag({ href: str("Hyperlink URL."), target: en(["_self", "_blank", "_parent", "_top"], "Where to open the link."), rel: str("Relationship to the target."), download: { type: ["boolean", "string"], description: "Download the target." }, hreflang: str("Language of the target.") }),
        img:      tag({ src: str("Image URL."), alt: str("Alternative text."), width: num("Intrinsic width."), height: num("Intrinsic height."), loading: en(["lazy", "eager"], "Load timing."), srcset: str("Responsive source set."), sizes: str("Source sizes."), decoding: en(["sync", "async", "auto"], "Decoding hint.") }),
        input:    tag({ type: en(["text", "password", "email", "number", "tel", "url", "search", "checkbox", "radio", "date", "time", "datetime-local", "month", "week", "color", "range", "file", "hidden", "submit", "reset", "button"], "Input type."), name: str("Form field name."), value: { description: "Field value." }, placeholder: str("Placeholder text."), required: bool("Required field."), disabled: bool("Disabled."), readonly: bool("Read-only."), checked: bool("Checked (checkbox/radio)."), min: { description: "Minimum." }, max: { description: "Maximum." }, step: { description: "Step increment." }, pattern: str("Validation regex."), autocomplete: str("Autocomplete hint."), multiple: bool("Allow multiple."), accept: str("Accepted file types.") }),
        button:   tag({ type: en(["submit", "reset", "button"], "Button behavior."), name: str("Form field name."), value: str("Submitted value."), disabled: bool("Disabled."), form: str("Associated form id.") }),
        form:     tag({ action: str("Submission URL."), method: en(["get", "post", "put", "patch", "delete", "GET", "POST", "PUT", "PATCH", "DELETE"], "HTTP method. A browser's form sends only GET and POST, so `put`, `patch` and `delete` are rendered as a POST whose `action` names the method (`?_method=PUT`), which a Jexs server routes as that method. A form with one of these and no `action` posts to the page's path, without its query string."), enctype: str("Encoding type."), target: str("Where to display the response."), novalidate: bool("Skip validation."), autocomplete: en(["on", "off"], "Autocomplete.") }),
        label:    tag({ for: str("id of the labeled control.") }),
        select:   tag({ name: str("Form field name."), multiple: bool("Allow multiple selection."), required: bool("Required."), disabled: bool("Disabled."), size: num("Visible rows.") }),
        option:   tag({ value: { description: "Option value." }, selected: bool("Selected by default."), disabled: bool("Disabled."), label: str("Display label.") }),
        optgroup: tag({ label: str("Group label."), disabled: bool("Disabled.") }),
        textarea: tag({ name: str("Form field name."), rows: num("Visible rows."), cols: num("Visible columns."), placeholder: str("Placeholder text."), required: bool("Required."), disabled: bool("Disabled."), readonly: bool("Read-only."), maxlength: num("Maximum length.") }),
        link:     tag({ rel: str("Relationship."), href: str("Resource URL."), as: str("Preload type."), type: str("MIME type."), media: str("Media query."), crossorigin: str("CORS setting.") }),
        meta:     tag({ name: str("Metadata name."), content: str("Metadata value."), charset: str("Character encoding."), property: str("Open Graph / RDFa property."), httpEquiv: str("Pragma directive.") }),
        script:   tag({ src: str("Script URL."), type: str("Script type (e.g. `module`)."), async: bool("Load asynchronously."), defer: bool("Defer execution."), crossorigin: str("CORS setting."), nomodule: bool("Skip in module-supporting browsers."), integrity: str("Subresource integrity hash.") }),
        video:    tag({ src: str("Video URL."), controls: bool("Show controls."), autoplay: bool("Autoplay."), loop: bool("Loop."), muted: bool("Muted."), poster: str("Poster image URL."), width: num("Width."), height: num("Height."), preload: en(["none", "metadata", "auto"], "Preload hint.") }),
        audio:    tag({ src: str("Audio URL."), controls: bool("Show controls."), autoplay: bool("Autoplay."), loop: bool("Loop."), muted: bool("Muted."), preload: en(["none", "metadata", "auto"], "Preload hint.") }),
        source:   tag({ src: str("Resource URL."), srcset: str("Responsive source set."), type: str("MIME type."), media: str("Media query."), sizes: str("Source sizes.") }),
        track:    tag({ src: str("Track URL."), kind: en(["subtitles", "captions", "descriptions", "chapters", "metadata"], "Track kind."), srclang: str("Track language."), label: str("Track label."), default: bool("Default track.") }),
        iframe:   tag({ src: str("Frame URL."), width: num("Width."), height: num("Height."), allow: str("Feature policy."), allowfullscreen: bool("Allow fullscreen."), loading: en(["lazy", "eager"], "Load timing."), sandbox: str("Sandbox flags."), srcdoc: str("Inline HTML document.") }),
        td:       tag({ colspan: num("Columns spanned."), rowspan: num("Rows spanned."), headers: str("Associated header ids.") }),
        th:       tag({ colspan: num("Columns spanned."), rowspan: num("Rows spanned."), scope: en(["row", "col", "rowgroup", "colgroup"], "Header scope."), headers: str("Associated header ids.") }),
        ol:       tag({ start: num("Starting number."), reversed: bool("Reverse numbering."), type: en(["1", "a", "A", "i", "I"], "Marker type.") }),
        li:       tag({ value: num("Ordinal value (in `ol`).") }),
        details:  tag({ open: bool("Initially open.") }),
        dialog:   tag({ open: bool("Initially open.") }),
        progress: tag({ value: num("Current value."), max: num("Maximum value.") }),
        meter:    tag({ value: num("Current value."), min: num("Minimum."), max: num("Maximum."), low: num("Low bound."), high: num("High bound."), optimum: num("Optimum value.") }),
        time:     tag({ datetime: str("Machine-readable date/time.") }),
        output:   tag({ for: str("Associated control ids."), name: str("Field name."), form: str("Associated form id.") }),
      },
    },
    html: {
      type: "string",
      output: "string",
      markdownDescription: "Trusts a string as markup: `content` renders it as written, where it escapes any other string, and a response sends it as `text/html`. It is the one way a string becomes markup, so give it markup the app wrote (a partial file, its own output), never text a user wrote or a request sent.",
      outputDescription: "HTML, as `$tag` returns.",
      examples: [
        "{ \"$html\": { \"$file\": \"partials/footer.html\" } }",
      ],
    },
  };

  tag(def: Record<string, unknown>, context: Context): NodeValue {
    return renderElement(def, context);
  }

  html(def: Record<string, unknown>, context: Context): NodeValue {
    return resolve(def.$html, context, value => {
      if (value instanceof Html) return value;
      if (typeof value !== "string") throw new Error(`$html takes a string of markup, got ${Array.isArray(value) ? "an array" : value === null ? "null" : typeof value}`);
      return new Html(value);
    });
  }
}

function renderElement(def: Record<string, unknown>, context: Context): unknown {
  return resolve(def.$tag, context, tagRaw => {
    const tag = String(tagRaw);
    const isSelfClosing = SELF_CLOSING.has(tag);
    // Self-closing tags can't have children — for them, `content` is the real
    // HTML attribute (e.g. `<meta name="description" content="...">`), not a
    // reserved children key.
    const attrs = Object.entries(def).filter(([k]) => (isSelfClosing && k === "content") || (!RESERVED_KEYS.has(k) && !isOwnedKey(k)));
    // A literal events map hands only its handlers' options to the resolver, so
    // their steps stay steps for the client to run. A step resolves to the map,
    // which is data.
    const literal = isStep(def.events) ? null : handlersOf(def.events);
    // Written-out options resolve to themselves, so they are read as they are;
    // only a step among them sends them through the resolver.
    const resolveOptions = literal?.some(hasStepOption) ?? false;
    // Everything the element is built from is resolved once, together: the
    // attributes, then the handlers' options (or the step making the map).
    const inputs: unknown[] = attrs.map(([, v]) => v);
    if (resolveOptions && literal) pushOptions(inputs, literal);
    else if (!literal) inputs.push(def.events);
    const translateAt = attrs.findIndex(([k]) => k === "translate");

    return resolveAll(inputs, context, values => {
      const at = attrs.length;
      const handlers = literal ?? handlersOf(values[at]);
      const events = eventsAttr(handlers, resolveOptions ? values : null, at);
      // HTML5 doctype on the root <html> tag — otherwise the browser falls into
      // quirks mode (and Lighthouse flags it). Only the root html tag triggers
      // this; nested htmls (if anyone ever has them) get the same prefix harmlessly.
      const prefix = tag === "html" ? "<!DOCTYPE html>" : "";
      const [names, given] = tag === "form" ? formMethod(attrs, values.slice(0, at)) : [attrs, values];
      const open = `${prefix}<${tag}${attrsString(names, given, context)}${events}>`;
      if (isSelfClosing) return new Html(open);
      const close = (content: string) => new Html(`${open}${buildInjections(tag, def, context)}${content}</${tag}>`);
      const translator = translateAt >= 0 && values[translateAt] === "no" ? undefined : context[TRANSLATE];
      return renderBody(tag, def, context, translator, close);
    });
  });
}

/**
 * Resolve an element's children and pass them to `close`.
 *
 * <style>/<script> are raw-text elements: their content is CSS/JS, not HTML
 * children, so it skips escaping and i18n translation. <style> resolves its
 * content and compiles a CSS-in-JSON object to a stylesheet; a <script> with a
 * JSON `type` serializes its content to escaped JSON (see below); every other
 * <script> (and any other raw-text tag) is emitted verbatim.
 */
function renderBody(tag: string, def: Record<string, unknown>, context: Context, translator: Translator | undefined, close: (content: string) => Html): unknown {
  if (tag === "style") {
    return resolve(def.content, context, val =>
      close((isObject(val) ? compileCss(val) : String(val ?? "")).replace(STYLE_END, "<\\/style")));
  }
  if (tag === "script") {
    // Resolve `type` first (it may be an expression), then decide how to treat
    // the content. A JSON data block (type `application/json` or any `+json`
    // media type, e.g. `application/ld+json`) carries data, not executable JS:
    // resolve its content and serialize to JSON, escaping the characters that
    // would let a value break out of the <script> — the HTML tokenizer ends the
    // element at a literal "</script>" regardless of the `type`. Every other
    // script keeps the raw-text contract (content emitted verbatim, and only
    // when it is already a string).
    return resolve(def.type, context, rawType => {
      const type = typeof rawType === "string" ? rawType.toLowerCase() : "";
      if (type === "application/json" || type.endsWith("+json")) {
        return resolve(def.content, context, val =>
          close(val == null ? "" : escapeScriptJson(typeof val === "string" ? val : JSON.stringify(val))));
      }
      return close(typeof def.content === "string" ? def.content : String(def.content ?? ""));
    });
  }
  return andThen(renderContent(def.content, context, translator), close);
}

interface EventHandler {
  type: string;
  /** One step or an array of them. */
  do: unknown;
  /** CSS selector of the element within this one the handler is for. */
  target?: string;
  preventDefault?: boolean;
  stopPropagation?: boolean;
  /** At most one run per this many ms, or per frame (`"frame"`). */
  throttle?: number | "frame";
  /** One run, this many ms after the last event. */
  debounce?: number;
  /** Steps run with `error` bound if `do` fails, as on any step. */
  $catch?: unknown;
}

/** A handler's options: settings for how it runs, resolved when the element
 *  renders, unlike `do` and `$catch`, which hold steps. */
const HANDLER_OPTIONS = ["target", "preventDefault", "stopPropagation", "throttle", "debounce"] as const;

/** A `throttle` or `debounce` in ms, or undefined for none (absent or 0).
 *  `throttle` also takes `"frame"`. */
function pacingOf(type: string, name: "throttle" | "debounce", value: unknown): number | "frame" | undefined {
  if (value === null || value === undefined || value === 0) return undefined;
  if (name === "throttle" && value === "frame") return value;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    const expected = name === "throttle" ? "a number of milliseconds or \"frame\"" : "a number of milliseconds";
    throw new Error(`$tag: the "${type}" handler's ${name} must be ${expected}, got ${JSON.stringify(value)}`);
  }
  return value;
}

/** One entry of an `events` map: a handler object (with `do`), or bare steps. */
interface EventEntry {
  type: string;
  handler: unknown;
  options: Record<string, unknown> | null;
}

const NO_HANDLERS: readonly EventEntry[] = Object.freeze([]);

function handlersOf(events: unknown): readonly EventEntry[] {
  if (!isObject(events)) return NO_HANDLERS;
  return Object.entries(events).map(([type, handler]) => ({ type, handler, options: isObject(handler) && "do" in handler ? handler : null }));
}

/** Whether an entry has an option that is a step, to be resolved. */
function hasStepOption({ options: h }: EventEntry): boolean {
  return h !== null && HANDLER_OPTIONS.some(key => isStep(h[key]));
}

/** Push each entry's options onto `out`, in HANDLER_OPTIONS order: never the handler itself, which holds steps. */
function pushOptions(out: unknown[], handlers: readonly EventEntry[]): void {
  for (const { options: h } of handlers) for (const key of HANDLER_OPTIONS) out.push(h?.[key]);
}

/**
 * The `data-jexs-events` attribute for `handlers`; `do` and `$catch` stay steps
 * for the client to run. Their options' values are read from `values` at `at`
 * when they were resolved, else from the handlers as written.
 */
function eventsAttr(handlers: readonly EventEntry[], values: unknown[] | null, at: number): string {
  if (handlers.length === 0) return "";
  const eventsArr = handlers.map(({ type, handler, options: h }, i): EventHandler => {
    if (!h) return { type, do: handler };
    const o = at + i * HANDLER_OPTIONS.length;
    const option = (k: number) => values ? values[o + k] : h[HANDLER_OPTIONS[k]];
    const target = option(0);
    const evt: EventHandler = { type, do: h.do };
    if (target != null) {
      if (typeof target !== "string") throw new Error(`$tag: the "${type}" handler's target must be a CSS selector, got ${JSON.stringify(target)}`);
      evt.target = target;
    }
    if (toBooleanValue(option(1))) evt.preventDefault = true;
    if (toBooleanValue(option(2))) evt.stopPropagation = true;
    const throttle = pacingOf(type, "throttle", option(3));
    const debounce = pacingOf(type, "debounce", option(4));
    if (throttle !== undefined && debounce !== undefined) {
      throw new Error(`$tag: the "${type}" handler takes throttle or debounce, not both`);
    }
    if (throttle !== undefined) evt.throttle = throttle;
    if (typeof debounce === "number") evt.debounce = debounce;
    if (h.$catch !== undefined) evt.$catch = h.$catch;
    return evt;
  });
  return ` data-jexs-events="${escapeHtml(JSON.stringify(eventsArr))}"`;
}

function buildInjections(tag: string, def: Record<string, unknown>, context: Context): string {
  let result = "";

  const clientScript = context[CLIENT_SCRIPT];
  if (tag === "head" && typeof clientScript === "string") {
    // The client script registers the service worker named here, so the page
    // needs no inline script for it.
    const swScript = context[SW_SCRIPT];
    const sw = typeof swScript === "string" ? ` data-sw="${escapeHtml(swScript)}"` : "";
    result += `<script type="module" src="${escapeHtml(clientScript)}"${sw}></script>`;
  }

  // A page that loads the client script gets the token from the `csrf` cookie
  // when a form is submitted, so its HTML carries nothing per-visitor and can
  // be cached. Only a page without the client needs the token rendered in.
  if (tag === "form" && typeof clientScript !== "string") {
    const method = (def.method || "GET").toString().toUpperCase();
    // Read only where it is rendered: the read is what tells the server the
    // page carries it.
    const csrfToken = method === "GET" ? undefined : context[CSRF_TOKEN];
    if (typeof csrfToken === "string" && csrfToken !== "") {
      result += `<input type="hidden" name="_csrf" value="${escapeHtml(csrfToken)}">`;
    }
  }

  return result;
}

/** The methods a form can be written with that a browser cannot send: it submits anything but GET and POST as a GET. */
const UNSENDABLE_METHODS = new Set(["PUT", "PATCH", "DELETE"]);

/**
 * A form's attributes and their values as rendered. One written with a method
 * a browser cannot send goes out as a POST whose `action` names the method in
 * its query (`/photos/7?_method=PUT`): the URL is in the request's head, so a
 * server knows the method without reading the body. Any other form is as written.
 */
function formMethod(entries: [string, unknown][], values: unknown[]): [[string, unknown][], unknown[]] {
  const methodAt = entries.findIndex(([key]) => key === "method");
  const method = methodAt < 0 ? "" : String(values[methodAt]).toUpperCase();
  if (!UNSENDABLE_METHODS.has(method)) return [entries, values];

  const names = [...entries];
  const given = [...values];
  given[methodAt] = "post";
  const actionAt = names.findIndex(([key]) => key === "action");
  const written = actionAt < 0 ? null : given[actionAt];
  const action = written === null || written === undefined || written === false ? "" : String(written);
  // The query ends where the fragment starts.
  const hashAt = action.indexOf("#");
  const url = hashAt < 0 ? action : action.slice(0, hashAt);
  const named = `${url}${url.includes("?") ? "&" : "?"}_method=${method}${hashAt < 0 ? "" : action.slice(hashAt)}`;
  if (actionAt < 0) {
    names.push(["action", named]);
    given.push(named);
  } else {
    given[actionAt] = named;
  }
  return [names, given];
}

/** The attributes `entries` name, given their values (the first `entries.length` of `resolved`). */
function attrsString(entries: [string, unknown][], resolved: unknown[], context: Context): string {
  const parts: string[] = [];
  for (let i = 0; i < entries.length; i++) {
    const [key] = entries[i];
    const given = resolved[i];

    if (given === false || given === null || given === undefined) continue;
    if (given === true) { parts.push(key); continue; }
    // Markup is text, with no element yet to hold the Blob's URL or let it go.
    if (typeof Blob !== "undefined" && given instanceof Blob) {
      throw new Error(`$tag: an attribute takes text, and \`${key}\` was given a Blob; to give an element a Blob's URL, set it with $setProp once the element is on the page`);
    }
    const value = safeAttr(key, given, message => loggerFor(context).warn(`$tag: ${message}`));

    if (key === "params") {
      if (!isObject(value)) throw new Error(`$tag: params must be an object of variables, got ${Array.isArray(value) ? "an array" : typeof value}`);
      parts.push(`data-jexs-params="${escapeHtml(JSON.stringify(value))}"`);
      continue;
    }

    if (key === "class" && (Array.isArray(value) || isObject(value))) {
      const classes = Array.isArray(value)
        ? value.filter(Boolean).map(String).join(" ")
        : Object.entries(value)
            .filter(([, v]) => v)
            .map(([k]) => k)
            .join(" ");
      if (classes) parts.push(`class="${escapeHtml(classes)}"`);
      continue;
    }

    if (key === "style" && isObject(value)) {
      const style = Object.entries(value)
        .filter(([, v]) => v != null)
        .map(([k, v]) => `${camelToKebab(k)}: ${v}`)
        .join("; ");
      if (style) parts.push(`style="${escapeHtml(style)}"`);
      continue;
    }

    // An object or array is data an attribute carries as JSON (a `data-*` one, say).
    const text = typeof value === "object" && !(value instanceof Html) ? JSON.stringify(value) : String(value);
    parts.push(`${key}="${escapeHtml(text)}"`);
  }

  return parts.length > 0 ? " " + parts.join(" ") : "";
}

// `/g` consts used only with String.replace (lastIndex-safe); never call .test/.exec.
const UPPER_CHAR = /([A-Z])/g;
// What would end a <style> early; `<\/style` is the same text to CSS.
const STYLE_END = /<\/style/gi;

function camelToKebab(key: string): string {
  // Already-kebab keys ("font-size") and custom properties ("--accent") have no
  // uppercase letters, so they pass through untouched.
  return key.startsWith("--") ? key : key.replace(UPPER_CHAR, "-$1").toLowerCase();
}

// Compiles a CSS-in-JSON object to a stylesheet string. Object values are
// nested rule blocks (selectors and at-rules recurse the same way); scalar
// values are declarations. Property names may be camelCase or kebab-case.
function compileCss(obj: Record<string, unknown>): string {
  const decls: string[] = [];
  const rules: string[] = [];
  for (const [key, value] of Object.entries(obj)) {
    if (value === null || value === undefined) continue;
    if (isObject(value)) {
      rules.push(`${key} { ${compileCss(value)} }`);
    } else {
      decls.push(`${camelToKebab(key)}: ${String(value)};`);
    }
  }
  return [decls.join(" "), ...rules].filter(Boolean).join(" ");
}

// Text worth translating: a letter in any script, a currency sign or a percent.
const TRANSLATABLE = /[\p{L}\p{Sc}%]/u;
// A sentence's `{n}`, the place of its nth item that is not text.
const HAS_PLACEHOLDER = /\{\d+\}/;
// `/g` const used only with String.replace (lastIndex-safe); never call .test/.exec.
const PLACEHOLDER = /\{(\d+)\}/g;

/** Render an element's children: its strings are text, escaped, and what its
 *  steps return renders as `markupOf` does. `translator` is the `$translate` in
 *  effect, none when the element has `translate="no"`. */
function renderContent(content: unknown, context: Context, translator: Translator | undefined): string | Promise<string> {
  if (content === undefined || content === null) return "";
  if (Array.isArray(content)) return renderItems(content, context, translator);
  return renderItem(content, context, translator);
}

/**
 * An array of content is one sentence to a translator: its text is looked up
 * with `{0}`, `{1}`... standing for its other items in order, and the items are
 * put where the translation puts them, so it can reorder them. The translation
 * is text, escaped before the items' markup goes in.
 */
function renderItems(items: unknown[], context: Context, translator: Translator | undefined): string | Promise<string> {
  const sentence = translator ? sentenceOf(items) : undefined;
  if (translator && sentence !== undefined) {
    const parts = items.filter(item => typeof item !== "string").map(item => renderItem(item, context, translator));
    return resolveAll([translator(sentence), ...parts], context, ([translated, ...rendered]) =>
      escapeHtml(String(translated)).replace(PLACEHOLDER, (whole, i: string) => (Number(i) < rendered.length ? String(rendered[Number(i)]) : whole)),
    );
  }
  return resolveAll(items.map(item => renderItem(item, context, translator)), context, parts => parts.join(""));
}

/**
 * The sentence `items` make: their text as written, with `{n}` for each other
 * item. Undefined when there is no text worth translating, or text holding a
 * `{n}` of its own, which would be taken for a place; its strings are then
 * translated one by one.
 */
function sentenceOf(items: unknown[]): string | undefined {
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

function renderItem(item: unknown, context: Context, translator: Translator | undefined): string | Promise<string> {
  if (item === null || item === undefined) return "";
  if (typeof item === "number" || typeof item === "boolean") return String(item);

  if (typeof item === "string") {
    return translator && TRANSLATABLE.test(item) ? andThen(translator(item), escapeHtml) : escapeHtml(item);
  }

  if (Array.isArray(item)) {
    return renderItems(item, context, translator);
  }

  if (item instanceof Html) return item.markup;
  if (typeof item !== "object") return "";

  // What the step returns is a value, not resolved again: an object it returns
  // (a template held in a variable, a request's body) renders as nothing rather
  // than running the steps inside it. A stored template runs through `$runVar`.
  return resolve(item, context, markupOf);
}
