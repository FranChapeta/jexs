import { Node, ELEMENT_MARKUP, type Context, type Translation } from "./Node.js";
import { andThen, getLogger, held, isOwnedKey, isStep, place, settle } from "../Resolver.js";
import { Html, escapeHtml, escapeScriptJson, isObject, isUrlAttribute, toMarkup, safeAttr, toBooleanValue } from "../helpers.js";
import type { JexsNodeSchema, JexsPropertySchema, Methods, Run, Step, StepCompiler } from "../schema.js";
import { displayText, elementTranslation, isTextAttr, sentenceKey, translateSentence, translateString } from "../translate.js";

// Compact attribute-schema builders for the per-tag variants below. HTML
// attributes are stringly-typed: a boolean attribute's PRESENCE is what counts
// (`open`, `open=""`, `open="open"` are all valid), and numeric attributes are
// often written as strings (`width="100"`). So `bool`/`num` accept the string
// form too: the type is an authoring hint, not a hard constraint, to avoid
// false positives on valid templates. Each is a `hint`, so the runtime renders
// whatever an attribute holds.
type A = JexsPropertySchema;
const str = (description: string): A => ({ type: "string", description, hint: true });
const bool = (description: string): A => ({ type: ["boolean", "string"], description, hint: true });
const num = (description: string): A => ({ type: ["number", "string"], description, hint: true });
const en = (values: string[], description: string): A => ({ type: "string", enum: values, description, hint: true });
/** A per-tag variant: just the element-specific attributes (output inherits the
 *  method's `"string"`), each a hint. */
const tag = (siblings: Record<string, A>) => ({
  siblings: Object.fromEntries(Object.entries(siblings).map(([name, schema]) => [name, { ...schema, hint: true }])),
});

// HTML global attributes: valid on every element, so they live on the method
// (not per-variant). `class`/`style` accept their special shapes.
const GLOBAL: Record<string, A> = {
  content: { lazy: true, description: "Children of the element: text, a step, or an array mixing them. Text is escaped, so it shows as written; a step's value renders as markup only when it is HTML (`$tag`, `$html`), and any other string it returns as text." },
  translate: en(["yes", "no"], "`\"no\"` keeps `$translate` from translating this element's text and everything inside it, `$translateText` included: code samples, names, brands. `\"yes\"` translates again inside a `\"no\"`, as HTML has it. Under a `$translate`, an element that switches it renders its content in a scope of its own, as a loop's body does. Rendered as the HTML attribute, which translation tools read too."),
  events:  { $ref: "#/$defs/_eventMap", lazy: true, description: "DOM event handlers, keyed by event name: `{ \"$tag\": \"button\", \"events\": { \"click\": { \"do\": [...] } } }`, or a step that resolves to such a map, read as data. Any DOM event works, and some that are not, such as `mount`." },
  params:  { map: true, hint: true, description: "Variables for the handlers of this element and of the elements inside it, read when an event fires: a row's `{ \"path\": ... }` is `{ \"$var\": \"path\" }` in them, the nearest element's `params` winning. Rendered as the `data-jexs-params` attribute, which `$setAttr` rewrites (with an object) when the row moves." },
  class:   { type: ["string", "array", "object"], items: { type: "string" }, hint: true, description: "Class list: a string, array, or `{ className: bool }` map." },
  id:      str("Element id."),
  style:   { type: ["object", "string"], hint: true, description: "Inline style: a camel/kebab-case object, or a string." },
  title:   str("Advisory title (tooltip)."),
  role:    str("ARIA role."),
  hidden:  bool("Hide the element."),
  lang:    str("Language code (BCP 47)."),
  dir:     en(["ltr", "rtl", "auto"], "Text direction."),
  tabindex: num("Tab order index."),
  draggable: bool("Whether the element is draggable."),
  spellcheck: bool("Enable spellchecking."),
  slot:    str("Slot name (web components)."),
  contenteditable: { type: ["boolean", "string"], hint: true, description: "Whether the element is editable." },
};

const SELF_CLOSING = new Set([
  "area", "base", "br", "col", "embed", "hr", "img", "input",
  "link", "meta", "source", "track", "wbr",
]);

/** The events worth naming, for completion and search. Any other name is a DOM
 *  event too, so the map stays open. */
const EVENTS: Record<string, string> = {
  click: "A click or tap, or Enter or Space on a focused button or link.",
  dblclick: "A double click.",
  contextmenu: "A right click or a long press, which opens the browser's menu unless `preventDefault` is set.",
  input: "The text or value of a field changed, on every keystroke. `value` is the new value.",
  change: "A field's value was committed: a select, checkbox, radio or file picked, or a text field left after an edit. `value` is the new value, and `event.target.checked` a checkbox's state.",
  submit: "A form was submitted. Set `preventDefault` to handle it in the page.",
  keydown: "A keyboard key was pressed, in the focused element or one inside it; on `body`, any key of the page. `event.code` is the physical key (`\"KeyW\"`, `\"ArrowUp\"`, `\"Space\"`), `event.key` what it types (`\"w\"`), and `event.repeat` is true while a held key repeats. For movement in a game, keep the held keys in a variable with `keyup`, and read it each frame.",
  keyup: "A keyboard key was released, with `event.code` and `event.key` as `keydown` has them.",
  focus: "The element got the focus. It does not reach the elements around it, as `focusin` does.",
  blur: "The element lost the focus. It does not reach the elements around it, as `focusout` does.",
  focusin: "This element or one inside it got the focus.",
  focusout: "This element or one inside it lost the focus.",
  pointerdown: "A mouse button, finger or pen was pressed. `event.clientX` and `event.clientY` are where, and `event.button` which button (0 is the left).",
  pointermove: "The mouse, finger or pen moved. `event.movementX` and `event.movementY` are how far, as for looking around with `$pointerLock`. Set `throttle` to `\"frame\"` for a drag.",
  pointerup: "A mouse button, finger or pen was released.",
  pointercancel: "The browser took the touch over, to scroll for example, so no `pointerup` follows.",
  mouseenter: "The mouse came over the element (hover).",
  mouseleave: "The mouse left the element (end of a hover).",
  wheel: "The mouse wheel or a trackpad scrolled: `event.deltaY` is how far.",
  touchstart: "A finger touched the element. `pointerdown` covers mouse, touch and pen alike.",
  touchmove: "A finger moved on the element.",
  touchend: "A finger was lifted.",
  scroll: "The element scrolled, not the page around it. Set `throttle` to `\"frame\"`.",
  dragstart: "Dragging the element began. It needs `draggable: \"true\"`.",
  dragover: "Something is dragged over the element. Set `preventDefault` to let it be dropped here.",
  dragleave: "What is dragged left the element.",
  drop: "Something was dropped on the element: dropped files are `event.dataTransfer.files`. Set `preventDefault`, on `dragover` too.",
  dragend: "Dragging the element ended, wherever it was dropped.",
  paste: "Something was pasted: `event.clipboardData`.",
  copy: "Something was copied.",
  load: "An image, script or frame finished loading.",
  error: "An image, script or media file failed to load.",
  play: "An `audio` or `video` started playing.",
  pause: "An `audio` or `video` was paused.",
  ended: "An `audio` or `video` played to its end.",
  timeupdate: "The position of an `audio` or `video` moved: `event.target.currentTime`, in seconds.",
  transitionend: "A CSS transition on the element ended.",
  animationend: "A CSS animation on the element ended.",
  toggle: "A `details` or a popover opened or closed.",
  close: "A `dialog` was closed.",
  mount: "Not a DOM event: runs once, when the element is hydrated. For what starts with the page.",
  "sw-message": "Not a DOM event: the service worker posted a message (`$swPost`), which is `value`.",
  connectionchange: "Not a DOM event: the browser went online or offline. `value` is true when online. Runs at once on a page that loads offline.",
  devicechange: "A microphone, camera, speaker, MIDI input or gamepad was plugged in or out: `value` is the device as `$devices` lists it, with `connected`.",
  permissionchange: "A permission `$permission` read has changed: `value` is `{ name, state }`.",
  gamepadconnected: "A game controller was connected: `value` is `{ gamepad, id, mapping }`.",
  gamepaddisconnected: "A game controller was disconnected, with `value` as `gamepadconnected` has it.",
  gamepadbuttondown: "A game controller's button was pressed: `value` is `{ gamepad, button, value }`, the pad's index, the button's and how far it is pressed. Read held buttons and sticks with `$gamepad`.",
  gamepadbuttonup: "A game controller's button was released, with `value` as `gamepadbuttondown` has it.",
  midinoteon: "A MIDI note was played: `value` is `{ note, velocity, channel, device, time }`. It needs MIDI access, which `$devices` with `\"midiinput\"` asks for.",
  midinoteoff: "A MIDI note was released, with `value` as `midinoteon` has it.",
  midicontrol: "A MIDI knob, slider or pedal moved: `value` is `{ controller, value, channel, device, time }`, its `value` from 0 to 1.",
  midipitchbend: "A MIDI pitch wheel moved: `value` is `{ value, channel, device, time }`, its `value` from -1 to 1.",
};

// An `events` value is a MAP of event-name → handler, so each handler's shape
// (`do` steps, `preventDefault`, `stopPropagation`) is documented via
// additionalProperties rather than mis-routed through exprFlat (event names
// aren't handler keys, so the generic map helper gives no completion). A step
// in its place resolves to the map, so it is checked as one with an object output.
const schemaDefs: Record<string, Record<string, unknown>> = {
    _eventMap: {
      if: { type: "object", propertyNames: { not: { pattern: "^\\$" } } },
      then: {
        type: "object",
        properties: Object.fromEntries(Object.entries(EVENTS).map(([name, description]) => [name, { $ref: "#/$defs/_eventHandler", description }])),
        additionalProperties: { $ref: "#/$defs/_eventHandler" },
      },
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

const schema = {
    tag: {
      compile: true,
      pure: true,
      type: "string",
      output: "string",
      // value-mode WITHOUT an enum: known tags surface their HTML attributes via
      // `variants`, but custom elements and arbitrary attributes still validate
      // (the variants only ADD known-attribute hints, never restrict).
      variantBy: "value",
      exclusive: false,
      markdownDescription: "Renders an HTML element. Attributes are flat keys on the object; `content` holds children.\n`class` accepts a string, array, or `{ className: bool }` map. `style` accepts a camel- or kebab-case object.\nStrings in `content` are text: escaped, so `<`, `&` and quotes show as written. What a step returns is escaped too unless it is HTML, which `$tag` and `$html` return, so an element returned through `$map`, `$if`, `$runVar` or a variable renders as markup, while a string from a request, a row or a file shows as text.\nAttributes hold data safely too: an attribute that takes a URL (`href`, `src`, `action`, `formaction`, `poster`, ...) writes a `javascript:` or `vbscript:` URL as `about:blank#blocked` and logs a warning, so a stored link cannot run script, and `srcdoc` takes its value as `content` does (HTML as markup, a string as text).\nFor `<style>`/`<script>` the `content` is emitted as literal text (no escaping/translation); a `<style>` object `content` is compiled to CSS, and a `<script>` with a JSON `type` (`application/json` or a `+json` media type such as `application/ld+json`) has its `content` resolved and serialized to safely-escaped JSON. A `<style>` value cannot end the element: its `</style` is written `<\\/style`.\nWire DOM events via an `\"events\"` object. To render conditionally, wrap the element in `$if`/`then`.\nA step in `content` renders what it returns as a value: an object it returns is data and renders as nothing, so a template held in a variable renders only through `$runVar` (`{ \"$runVar\": \"card\" }`).",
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
} as const satisfies JexsNodeSchema;

export class ElementNode extends Node implements Methods<typeof schema> {
  static schema = schema;
  static schemaDefs = schemaDefs;

  /**
   * An element, compiled: its attributes and children compiled once, each run
   * resolving only what steps make. Its attributes are the step's keys but its
   * op, `events` and (on an element with children) `content`, in the order
   * written; their translation reads them as written too.
   */
  tag(c: StepCompiler): Run {
    const { step } = c;
    const fixed = c.fixed("$tag");
    const known = fixed === undefined ? undefined : String(fixed.value);
    // Self-closing tags can't have children: for them, `content` is the real
    // HTML attribute (`<meta name="description" content="...">`). The tag a step
    // names is known only as it runs, so its `content` is compiled both ways.
    const hasContent = step.content !== undefined;
    const contentAttr = hasContent && (known === undefined || SELF_CLOSING.has(known));
    const contentKids = hasContent && (known === undefined || !SELF_CLOSING.has(known));
    const keys = Object.keys(step).filter(k => !isOwnedKey(k) && k !== "events" && (k !== "content" || contentAttr));
    return new CompiledElement(
      step,
      known,
      known === undefined ? c.slot("$tag") : null,
      compileAttrs(c, known, keys, step),
      contentKids ? compileContent(c, step.content) : null,
      contentKids && (known === undefined || known === "style" || known === "script") ? c.value(step.content) : null,
      compileEvents(c, step.events),
    );
  }

  html(markup: string): Html {
    return new Html(markup);
  }
}

/**
 * An attribute rendered as its element runs: one whose value a step makes,
 * text a translation reads, or a URL that may warn. The others of a known tag
 * are rendered as it compiles (see `Layout`).
 */
class AttrPart {
  constructor(
    readonly key: string,
    /** What makes its value; null when written out, read from the step. */
    readonly make: Run | null,
    /** Text a translation reads (`isTextAttr`). */
    readonly text: boolean,
    /** Text written out, rendered for no translation in effect; else null. */
    readonly plain: string | null,
    /** A URL attribute, whose script URL is refused with a warning. */
    readonly url: boolean,
  ) {}
}

/**
 * `text` as one flat string. Strings joined with `+` or a template are ropes in
 * V8, every piece kept alongside the whole; for markup an element keeps as long
 * as it lives, one string is much smaller. Joining two halves makes one, where
 * a slice or a one-item join hands the rope back.
 */
function flat(text: string): string {
  return text.length < 2 ? text : [text.slice(0, 1), text.slice(1)].join("");
}

/**
 * How an element's attributes render, decided as it compiles:
 * - a string: all of them, rendered once;
 * - a `Layout`: rendered attributes and `AttrPart`s, in the order written;
 * - `Dynamic`: each as the element runs, for a tag a step names, a form (whose
 *   method can move into its action), or one whose `translate`, or whose
 *   `meta` name or `input` type, a step makes, as other attributes read those.
 */
type Attrs = string | Layout | Dynamic;
type Layout = readonly (string | AttrPart)[];

/** The attributes rendered as the element runs, by key: null for a scalar written out, read from the step. */
class Dynamic {
  constructor(readonly keys: readonly string[], readonly makes: readonly (Run | null)[]) {}
}

const IGNORE = (): void => {};

function compileAttrs(c: StepCompiler, tag: string | undefined, keys: string[], step: Step): Attrs {
  if (tag !== undefined && tag !== "form" && !holdsStep(step.translate)
    && !(tag === "meta" && (holdsStep(step.name) || holdsStep(step.property)))
    && !(tag === "input" && holdsStep(step.type))) {
    return buildLayout(c, tag, keys, step);
  }
  const makes = keys.map(key => {
    const value = step[key];
    return value === null || typeof value !== "object" ? null : c.value(value);
  });
  // Copied, since `filter` leaves room to spare in what it returns, and the element keeps it.
  return new Dynamic(keys.slice(), makes);
}

/** A known tag's attributes: runs of those written out rendered into one string each, the rest `AttrPart`s; a string when all are rendered. */
function buildLayout(c: StepCompiler, tag: string, keys: readonly string[], step: Step): Attrs {
  const read = (name: string): unknown => step[name];
  const layout: (string | AttrPart)[] = [];
  let rendered = "";
  for (const key of keys) {
    const written = step[key];
    const fixed = !holdsStep(written);
    const text = isTextAttr(tag, key, read);
    if (fixed && !text) {
      let warned = false;
      const markup = attrString(key, written, () => { warned = true; });
      if (!warned) {
        rendered += markup;
        continue;
      }
    }
    if (rendered !== "") layout.push(flat(rendered));
    rendered = "";
    const plain = text && fixed && !Array.isArray(written) ? flat(attrString(key, written, IGNORE)) : null;
    layout.push(new AttrPart(key, fixed ? null : c.value(written), text, plain, isUrlAttribute(key)));
  }
  if (layout.length === 0) return flat(rendered);
  if (rendered !== "") layout.push(flat(rendered));
  // Copied, since `push` leaves room to spare, and the element keeps it.
  return layout.slice();
}

/**
 * The attributes as rendered, for what reads them after (a `<script>`'s type,
 * the host's markup): null when they are as written, a `Layout`'s values by
 * place, or a `Dynamic` element's names and values.
 */
type Rendered = null | readonly unknown[] | { names: readonly [string, unknown][]; values: readonly unknown[] };

const toHtml = (markup: string): Html => new Html(markup);

/**
 * An element, compiled: its attributes and children compiled once, each run
 * resolving only what steps make. A record its runs read, rather than closures
 * over it, so an element costs its fields and no more.
 */
class CompiledElement implements Run, Render {
  constructor(
    private readonly step: Step,
    /** The tag, when the step writes it out. */
    private readonly known: string | undefined,
    /** What names the tag, when a step does. */
    private readonly tagName: Run | null,
    private readonly attrs: Attrs,
    private readonly children: Render | null,
    /** The content as a value, for a `<style>` or a `<script>`. */
    private readonly contentValue: Run | null,
    private readonly events: Events,
  ) {}

  /** The element as a value: its markup, as `Html`. */
  run(context: Context): unknown {
    const markup = this.render(context);
    return markup instanceof Promise ? markup.then(toHtml) : new Html(markup);
  }

  /**
   * The element's markup. Inside another element, what that one renders as its
   * child: markup this renderer made, so it needs no `Html` around it to tell
   * it from text.
   */
  render(context: Context): string | Promise<string> {
    const { known, attrs, events } = this;
    const eventsAttr = typeof events === "string" ? events : held(events(context));
    if (attrs instanceof Dynamic) {
      const tagName = this.tagName === null ? known : this.tagName.run(context);
      if (tagName instanceof Promise || eventsAttr instanceof Promise) {
        return Promise.all([tagName, eventsAttr]).then(([name, a]) => this.dynamic(attrs, String(name), a, context));
      }
      return this.dynamic(attrs, String(tagName), eventsAttr, context);
    }
    // Attributes laid out as the element compiled are a known tag's.
    const tag = String(known);
    return eventsAttr instanceof Promise ? eventsAttr.then(a => this.written(tag, attrs, a, context)) : this.written(tag, attrs, eventsAttr, context);
  }

  /** A known tag's element, its attributes rendered as it compiled, or laid out (`Layout`). */
  private written(tag: string, attrs: string | Layout, eventsAttr: string, context: Context): string | Promise<string> {
    const { translation, scope } = elementTranslation(context, this.step.translate);
    if (typeof attrs === "string") return this.finish(tag, attrs + eventsAttr, null, scope, translation, context);
    const values = this.layoutValues(attrs, context);
    if (values instanceof Promise) {
      return values.then(v => this.finish(tag, this.layoutAttrs(attrs, v, translation, context) + eventsAttr, v, scope, translation, context));
    }
    return this.finish(tag, this.layoutAttrs(attrs, values, translation, context) + eventsAttr, values, scope, translation, context);
  }

  /** The values of a layout's parts, by place: what each makes, or as written. */
  private layoutValues(layout: Layout, context: Context): unknown[] | Promise<unknown[]> {
    const { step } = this;
    const out = new Array<unknown>(layout.length);
    let pending: Promise<unknown>[] | null = null;
    for (let i = 0; i < layout.length; i++) {
      const part = layout[i];
      if (typeof part === "string") continue;
      pending = place(out, i, part.make === null ? step[part.key] : part.make.run(context), pending);
    }
    return settle(pending, out);
  }

  /** A layout rendered: what it rendered as it compiled, and each part's value, translated where it is text. */
  private layoutAttrs(layout: Layout, values: unknown[], translation: Translation | undefined, context: Context): string {
    const { step } = this;
    let out = "";
    let warn: ((message: string) => void) | null = null;
    for (let i = 0; i < layout.length; i++) {
      const part = layout[i];
      if (typeof part === "string") {
        out += part;
        continue;
      }
      if (part.text) {
        if (translation === undefined && part.plain !== null) {
          out += part.plain;
          continue;
        }
        const written = step[part.key];
        if (translation !== undefined || Array.isArray(written)) values[i] = displayText(written, values[i], translation);
      }
      out += attrString(part.key, values[i], part.url ? (warn ??= message => getLogger(context).warn(`$tag: ${message}`)) : IGNORE);
    }
    return out;
  }

  /** An element whose tag a step names, a form, or one whose attributes read each other as they render: every attribute rendered as it runs. */
  private dynamic(attrs: Dynamic, tag: string, eventsAttr: string, context: Context): string | Promise<string> {
    const values = this.dynamicValues(attrs, SELF_CLOSING.has(tag), context);
    if (values instanceof Promise) return values.then(v => this.dynamicAttrs(attrs, tag, v, eventsAttr, context));
    return this.dynamicAttrs(attrs, tag, values, eventsAttr, context);
  }

  /** The attributes' values, by key; `content` left out on an element with children. */
  private dynamicValues({ keys, makes }: Dynamic, selfClosing: boolean, context: Context): unknown[] | Promise<unknown[]> {
    const { step } = this;
    const out = new Array<unknown>(keys.length);
    let pending: Promise<unknown>[] | null = null;
    for (let i = 0; i < keys.length; i++) {
      if (keys[i] === "content" && !selfClosing) continue;
      const make = makes[i];
      pending = place(out, i, make === null ? step[keys[i]] : make.run(context), pending);
    }
    return settle(pending, out);
  }

  private dynamicAttrs({ keys }: Dynamic, tag: string, values: readonly unknown[], eventsAttr: string, context: Context): string | Promise<string> {
    const { step } = this;
    const isSelfClosing = SELF_CLOSING.has(tag);
    const attrs: [string, unknown][] = [];
    const given: unknown[] = [];
    for (let i = 0; i < keys.length; i++) {
      if (keys[i] === "content" && !isSelfClosing) continue;
      attrs.push([keys[i], step[keys[i]]]);
      given.push(values[i]);
    }
    // `translate` switches translation off or on for the element and what is inside it.
    const translateAt = attrs.findIndex(([k]) => k === "translate");
    const { translation, scope } = elementTranslation(context, translateAt < 0 ? undefined : given[translateAt]);
    translateAttrs(tag, attrs, given, translation);
    const [names, written] = tag === "form" ? formMethod(attrs, given) : [attrs, given];
    const attrsText = attrsString(names, written, message => getLogger(context).warn(`$tag: ${message}`));
    return this.finish(tag, attrsText + eventsAttr, { names, values: written }, scope, translation, context);
  }

  /** The element from its opening tag's attributes: closed around its content, unless it closes itself. */
  private finish(
    tag: string, attrsText: string, rendered: Rendered, scope: Context, translation: Translation | undefined, context: Context,
  ): string | Promise<string> {
    // HTML5 doctype on the root <html> tag, otherwise the browser falls into
    // quirks mode (and Lighthouse flags it).
    const open = `${tag === "html" ? "<!DOCTYPE html>" : ""}<${tag}${attrsText}>`;
    if (SELF_CLOSING.has(tag)) return open;
    const type = tag === "script" ? this.attr(tag, rendered, "type") : undefined;
    const body = renderBody(tag, type, this.children, this.contentValue, this.step.content, scope, translation);
    if (body instanceof Promise) return body.then(content => this.close(tag, open, rendered, content, context));
    return this.close(tag, open, rendered, body, context);
  }

  /** The element closed around its content, with what the host serving the page adds inside it (`ELEMENT_MARKUP`), read after the content renders. */
  private close(tag: string, open: string, rendered: Rendered, content: string, context: Context): string {
    const add = context[ELEMENT_MARKUP]?.get(tag);
    if (add === undefined) return `${open}${content}</${tag}>`;
    return `${open}${add(name => this.attr(tag, rendered, name), context)}${content}</${tag}>`;
  }

  /** An attribute's value as the element renders it. */
  private attr(tag: string, rendered: Rendered, name: string): unknown {
    if (rendered !== null && "names" in rendered) {
      const at = rendered.names.findIndex(([k]) => k === name);
      return at < 0 ? undefined : rendered.values[at];
    }
    const { attrs, step } = this;
    if (rendered !== null && Array.isArray(attrs)) {
      const at = attrs.findIndex(part => typeof part !== "string" && part.key === name);
      if (at >= 0) return rendered[at];
    }
    return isAttribute(tag, name) ? step[name] : undefined;
  }
}

/** Whether a key of a `$tag` step is one of its element's attributes. */
function isAttribute(tag: string, key: string): boolean {
  return !isOwnedKey(key) && key !== "events" && (key !== "content" || SELF_CLOSING.has(tag));
}

/** Whether a value written in a template has a step anywhere in it. */
function holdsStep(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(holdsStep);
  if (!isObject(value)) return false;
  return isStep(value) || Object.values(value).some(holdsStep);
}

/** Each of `runs` run in `context`, sync-first: their values, or a promise of them once all are in. */
function gather(runs: readonly Run[], context: Context): unknown[] | Promise<unknown[]> {
  const out = new Array<unknown>(runs.length);
  let pending: Promise<unknown>[] | null = null;
  for (let i = 0; i < runs.length; i++) pending = place(out, i, runs[i].run(context), pending);
  return settle(pending, out);
}

/**
 * Put an element's text attributes in `values` as they read, by the rule its
 * content follows (`displayText`): text written in the attribute is looked up, an
 * array written there is one sentence, and a step's value is left as it is.
 * An array in a text attribute reads as its sentence with no translation too.
 */
function translateAttrs(tag: string, attrs: [string, unknown][], values: unknown[], translation: Translation | undefined): void {
  const attrValue = (name: string) => { const i = attrs.findIndex(([k]) => k === name); return i >= 0 ? values[i] : undefined; };
  for (let i = 0; i < attrs.length; i++) {
    const [key, written] = attrs[i];
    if (!translation && !Array.isArray(written)) continue;
    if (isTextAttr(tag, key, attrValue)) values[i] = displayText(written, values[i], translation);
  }
}

/**
 * Render an element's children: the markup inside it.
 *
 * <style>/<script> are raw-text elements: their content is CSS/JS, not HTML
 * children, so it skips escaping and i18n translation. <style> resolves its
 * content and compiles a CSS-in-JSON object to a stylesheet; a <script> with a
 * JSON `type` serializes its content to escaped JSON (see below); every other
 * <script> (and any other raw-text tag) is emitted verbatim. `value` resolves
 * the content for those; `children` renders it for any other element.
 */
function renderBody(
  tag: string, type: unknown, children: Render | null, value: Run | null, written: unknown,
  context: Context, translation: Translation | undefined,
): string | Promise<string> {
  if (tag === "style") {
    return andThen(value === null ? undefined : value.run(context), val =>
      (isObject(val) ? compileCss(val) : String(val ?? "")).replace(STYLE_END, "<\\/style"));
  }
  if (tag === "script") {
    // A JSON data block (type `application/json` or any `+json` media type, e.g.
    // `application/ld+json`) carries data, not executable JS: resolve its content
    // and serialize to JSON, escaping the characters that would let a value break
    // out of the <script>, since the HTML tokenizer ends the element at a literal
    // "</script>" regardless of the `type`. Every other script keeps the raw-text
    // contract (content emitted verbatim, and only when it is already a string).
    const kind = typeof type === "string" ? type.toLowerCase() : "";
    if (kind === "application/json" || kind.endsWith("+json")) {
      return andThen(value === null ? undefined : value.run(context), val =>
        val == null ? "" : escapeScriptJson(typeof val === "string" ? val : JSON.stringify(val)));
    }
    return typeof written === "string" ? written : String(written ?? "");
  }
  return children === null ? "" : children.render(context, translation);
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
function parsePacing(type: string, name: "throttle" | "debounce", value: unknown): number | "frame" | undefined {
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

function parseHandlers(events: unknown): readonly EventEntry[] {
  if (!isObject(events)) return NO_HANDLERS;
  return Object.entries(events).map(([type, handler]) => ({ type, handler, options: isObject(handler) && "do" in handler ? handler : null }));
}

/** Whether an entry has an option that is a step, to be resolved. */
function hasStepOption({ options: h }: EventEntry): boolean {
  return h !== null && HANDLER_OPTIONS.some(key => isStep(h[key]));
}

/** An element's `data-jexs-events` attribute: the attribute itself when nothing in it is a step, else what makes it. */
type Events = string | ((context: Context) => string | Promise<string>);

/**
 * An element's `events`, compiled to its `data-jexs-events` attribute. A literal
 * map hands only its handlers' options to the resolver, so their steps stay steps
 * for the client to run, and with no step among the options the attribute is
 * made now, once. A step in its place resolves to the map, which is data.
 */
function compileEvents(c: StepCompiler, events: unknown): Events {
  if (events === undefined) return "";
  if (isStep(events)) {
    const map = c.value(events);
    return context => andThen(map.run(context), v => eventsAttr(parseHandlers(v), null));
  }
  const handlers = parseHandlers(events);
  if (!handlers.some(hasStepOption)) return flat(eventsAttr(handlers, null));
  const options: Run[] = [];
  for (const { options: h } of handlers) for (const key of HANDLER_OPTIONS) options.push(c.value(h?.[key]));
  return context => andThen(gather(options, context), values => eventsAttr(handlers, values));
}

/**
 * The `data-jexs-events` attribute for `handlers`; `do` and `$catch` stay steps
 * for the client to run. Their options' values are read from `values`, in
 * HANDLER_OPTIONS order for each, when they were resolved, else from the
 * handlers as written.
 */
function eventsAttr(handlers: readonly EventEntry[], values: readonly unknown[] | null): string {
  if (handlers.length === 0) return "";
  const eventsArr = handlers.map(({ type, handler, options: h }, i): EventHandler => {
    if (!h) return { type, do: handler };
    const o = i * HANDLER_OPTIONS.length;
    const option = (k: number) => values ? values[o + k] : h[HANDLER_OPTIONS[k]];
    const target = option(0);
    const evt: EventHandler = { type, do: h.do };
    if (target != null) {
      if (typeof target !== "string") throw new Error(`$tag: the "${type}" handler's target must be a CSS selector, got ${JSON.stringify(target)}`);
      evt.target = target;
    }
    if (toBooleanValue(option(1))) evt.preventDefault = true;
    if (toBooleanValue(option(2))) evt.stopPropagation = true;
    const throttle = parsePacing(type, "throttle", option(3));
    const debounce = parsePacing(type, "debounce", option(4));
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

/** The attributes `entries` name, given their values (the first `entries.length` of `resolved`); `warn` hears of a URL made safe. */
function attrsString(entries: readonly [string, unknown][], resolved: readonly unknown[], warn: (message: string) => void): string {
  let out = "";
  for (let i = 0; i < entries.length; i++) out += attrString(entries[i][0], resolved[i], warn);
  return out;
}

/** One attribute as it renders in an opening tag, its leading space included; "" when it renders as nothing. */
function attrString(key: string, given: unknown, warn: (message: string) => void): string {
  if (given === false || given === null || given === undefined) return "";
  if (given === true) return ` ${key}`;
  // Markup is text, with no element yet to hold the Blob's URL or let it go.
  if (typeof Blob !== "undefined" && given instanceof Blob) {
    throw new Error(`$tag: an attribute takes text, and \`${key}\` was given a Blob; to give an element a Blob's URL, set it with $setProp once the element is on the page`);
  }
  const value = safeAttr(key, given, warn);

  if (key === "params") {
    if (!isObject(value)) throw new Error(`$tag: params must be an object of variables, got ${Array.isArray(value) ? "an array" : typeof value}`);
    return ` data-jexs-params="${escapeHtml(JSON.stringify(value))}"`;
  }

  if (key === "class" && (Array.isArray(value) || isObject(value))) {
    const classes = Array.isArray(value)
      ? value.filter(Boolean).map(String).join(" ")
      : Object.entries(value)
          .filter(([, v]) => v)
          .map(([k]) => k)
          .join(" ");
    return classes ? ` class="${escapeHtml(classes)}"` : "";
  }

  if (key === "style" && isObject(value)) {
    const style = Object.entries(value)
      .filter(([, v]) => v != null)
      .map(([k, v]) => `${camelToKebab(k)}: ${v}`)
      .join("; ");
    return style ? ` style="${escapeHtml(style)}"` : "";
  }

  // An object or array is data an attribute carries as JSON (a `data-*` one, say).
  const text = typeof value === "object" && !(value instanceof Html) ? JSON.stringify(value) : String(value);
  return ` ${key}="${escapeHtml(text)}"`;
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

/**
 * An element's children, compiled: their markup in a context, under the
 * `$translate` in effect (none where `translate="no"` holds). Each kind is a
 * small class, so a child costs its fields and shares its method.
 */
interface Render {
  render(context: Context, translation: Translation | undefined): string | Promise<string>;
}

/** Markup that is the same on every run: a number, a flag, `$html`, nothing. */
class Fixed implements Render {
  constructor(private readonly markup: string) {}
  render(): string {
    return this.markup;
  }
}

const NOTHING: Render = new Fixed("");

/** Text written in the template: escaped, or the translation in effect's, escaped. */
class Text implements Render {
  private readonly markup: string;
  constructor(private readonly written: string) {
    this.markup = escapeHtml(written);
  }
  render(_context: Context, translation: Translation | undefined): string {
    return translation === undefined ? this.markup : escapeHtml(translateString(this.written, translation));
  }
}

/**
 * What a step returns, as markup (`toMarkup`). It is a value, not resolved
 * again: an object it returns (a template held in a variable, a request's body)
 * renders as nothing rather than running the steps inside it, and a stored
 * template runs through `$runVar`. Its text is data, and an element it returns is
 * already translated: text a step builds or chooses is translated where it is
 * written, by `$translateText`.
 */
class Made implements Render {
  constructor(private readonly make: Run) {}
  render(context: Context): string | Promise<string> {
    return andThen(this.make.run(context), toMarkup);
  }
}

/**
 * An array of content is one sentence to a translation: its text is looked up
 * with `{0}`, `{1}`... standing for its other items in order, and the items are
 * put where the translation puts them, so it can reorder them. The first item
 * that is a number picks the plural form. The translation is text, escaped
 * before the items' markup goes in. The items are data (a name, a count); an
 * element among them translates its own text.
 */
class Items implements Render {
  /** The sentence the items make, read the first time a translation asks for it: null until then, undefined when they make none. */
  private sentence: string | undefined | null = null;

  constructor(
    /** The items as written, which make the sentence. */
    private readonly items: readonly unknown[],
    private readonly renders: readonly Render[],
    /** The renders of the items that are not text: what goes in the sentence's places. */
    private readonly places: readonly Render[],
  ) {}

  render(context: Context, translation: Translation | undefined): string | Promise<string> {
    if (translation === undefined) return this.all(context, translation);
    if (this.sentence === null) this.sentence = sentenceKey(this.items);
    const key = this.sentence;
    if (key === undefined) return this.all(context, translation);
    const { places } = this;
    const parts = new Array<unknown>(places.length);
    let pending: Promise<unknown>[] | null = null;
    for (let i = 0; i < places.length; i++) pending = place(parts, i, places[i].render(context, translation), pending);
    const done = (): string => translateSentence(translation, key, parts.map(String), escapeHtml);
    return pending === null ? done() : Promise.all(pending).then(done);
  }

  /** Joined as they come; from the first that waits, the rest start at once and are joined once all are in. */
  private all(context: Context, translation: Translation | undefined): string | Promise<string> {
    const { renders } = this;
    let out = "";
    for (let i = 0; i < renders.length; i++) {
      const r = renders[i].render(context, translation);
      if (typeof r !== "string") {
        const rest: (string | Promise<string>)[] = [held(r)];
        for (let j = i + 1; j < renders.length; j++) rest.push(held(renders[j].render(context, translation)));
        return Promise.all(rest).then(parts => out + parts.join(""));
      }
      out += r;
    }
    return out;
  }
}

/** Compile an element's children: its strings are text, escaped, and what its
 *  steps return renders as `toMarkup` does. */
function compileContent(c: StepCompiler, content: unknown): Render {
  if (Array.isArray(content)) return compileItems(c, content);
  return compileItem(c, content);
}

function compileItems(c: StepCompiler, items: readonly unknown[]): Render {
  const renders = items.map(item => compileItem(c, item));
  // Copied, since `filter` leaves room to spare in what it returns, and the element keeps it.
  return new Items(items, renders, renders.filter((_, i) => typeof items[i] !== "string").slice());
}

/** Compile one child. */
function compileItem(c: StepCompiler, item: unknown): Render {
  if (item === null || item === undefined) return NOTHING;
  if (typeof item === "number" || typeof item === "boolean") return new Fixed(String(item));
  if (typeof item === "string") return new Text(item);
  if (Array.isArray(item)) return compileItems(c, item);
  if (item instanceof Html) return new Fixed(item.markup);
  if (typeof item !== "object") return NOTHING;
  // An element renders straight into its parent: its markup needs no `Html` to tell it from text.
  const make = c.value(item);
  return make instanceof CompiledElement ? make : new Made(make);
}
