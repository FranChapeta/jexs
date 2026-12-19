import { test } from "node:test";
import assert from "node:assert/strict";
import { createResolver, coreNodes, childContext, boundaryContext } from "@jexs/core";

// `$translate` with a `dictionary`, on the page as on the server.
const resolve = createResolver(coreNodes(), { context: {} });
const render = async (expr: unknown, context: Record<string, unknown> = {}) => String(await resolve(expr, context));

const dictionary = {
  "Save": "Guardar",
  "Hello, {0}": "Hola, {0}",
  "{0} of {1}": "{1}: {0}",
  "Delete {0}": "Borrar {0}",
  "Play": "Reproducir",
  "Make music in the browser": "Haz música en el navegador",
  "Mixframe": "",
};
const es = { $translate: "es", dictionary };

test("element content renders from the `dictionary`, a text it lacks or gives as \"\" as written", async () => {
  const html = await render([es, { $tag: "div", content: [{ $tag: "b", content: "Save" }, { $tag: "i", content: "Mixframe" }, { $tag: "u", content: "Unknown" }] }]);
  assert.equal(html, "<div><b>Guardar</b><i>Mixframe</i><u>Unknown</u></div>");
});

test("a content array is one sentence whose items the translation can reorder, and a step's value is shown as it is", async () => {
  const html = await render([es, { $tag: "div", content: [{ $tag: "p", content: [{ $var: "a" }, " of ", { $var: "b" }] }, { $tag: "p", content: { $var: "word" } }] }], { a: 2, b: 5, word: "Save" });
  assert.equal(html, "<div><p>5: 2</p><p>Save</p></div>");
});

test("text attributes written out translate, a sentence array included, and a step's value does not", async () => {
  const html = await render([es, { $tag: "button", title: "Save", "aria-label": ["Delete ", { $var: "name" }], placeholder: { $var: "word" }, "data-x": "Save", content: "Play" }], { name: "Bass", word: "Save" });
  assert.equal(html, '<button title="Guardar" aria-label="Borrar Bass" placeholder="Save" data-x="Save">Reproducir</button>');
});

test("a meta description's content translates, and a meta's other content does not", async () => {
  const html = await render([es, { $tag: "head", content: [
    { $tag: "meta", name: "description", content: "Make music in the browser" },
    { $tag: "meta", property: "og:description", content: "Make music in the browser" },
    { $tag: "meta", name: "theme-color", content: "Save" },
    { $tag: "input", type: "submit", value: "Save" },
    { $tag: "input", type: "text", value: "Save" },
  ] }]);
  assert.equal(html, '<head><meta name="description" content="Haz música en el navegador"><meta property="og:description" content="Haz música en el navegador"><meta name="theme-color" content="Save"><input type="submit" value="Guardar"><input type="text" value="Save"></head>');
});

test("translate: no keeps an element's own text and attributes as written", async () => {
  const html = await render([es, { $tag: "span", translate: "no", title: "Save", content: "Save" }]);
  assert.equal(html, '<span translate="no" title="Save">Save</span>');
});

test("without $translate, a text attribute's sentence array reads as its text", async () => {
  assert.equal(await render({ $tag: "b", title: ["Delete ", { $var: "name" }], content: "Save" }, { name: "Bass" }), '<b title="Delete Bass">Save</b>');
});

test("the language is the scope's own, and null stops it there", async () => {
  const page: Record<string, unknown> = {};
  await resolve(es, childContext(page));
  assert.equal(await render({ $tag: "b", content: "Save" }, childContext(page)), "<b>Save</b>");
  assert.equal(await render([es, { $map: [1], do: [{ $translate: null }, { $tag: "b", content: "Save" }] }]), "<b>Save</b>");
  assert.equal(await render([es, { $map: [1], do: { $translate: null } }, { $tag: "i", content: "Save" }]), "<i>Guardar</i>");
});

test("with $bubble the language is set for the page, so a later handler translates too, but not past a boundary", async () => {
  const page: Record<string, unknown> = {};
  await resolve({ ...es, $bubble: true }, childContext(page));
  assert.equal(await render({ $tag: "b", content: "Save" }, childContext(page)), "<b>Guardar</b>");
  await resolve({ $translate: null, $bubble: true }, childContext(page));
  assert.equal(await render({ $tag: "b", content: "Save" }, childContext(page)), "<b>Save</b>");

  const request = boundaryContext(page);
  await resolve({ ...es, $bubble: true }, childContext(request));
  assert.equal(await render({ $tag: "b", content: "Save" }, childContext(request)), "<b>Guardar</b>");
  assert.equal(await render({ $tag: "b", content: "Save" }, childContext(page)), "<b>Save</b>", "the page outside the request is not");
});

test("dictionary must be an object", async () => {
  await assert.rejects(async () => resolve({ $translate: "es", dictionary: ["Save"] }, {}), /\$translate: "dictionary" expects an object, got an array/);
  await assert.rejects(async () => resolve({ $translate: "es" }, {}), /\$translate needs a `dictionary`/);
});

test("translate: no keeps the element and everything inside it untranslated, $translateText included", async () => {
  const html = await render([es, { $tag: "div", content: [
    { $tag: "div", translate: "no", title: "Save", content: ["Save", { $tag: "b", title: "Save", content: "Save" }, { $tag: "i", content: { $translateText: "Play" } }] },
    { $tag: "b", content: "Save" },
  ] }]);
  assert.equal(html, '<div><div translate="no" title="Save">Save<b title="Save">Save</b><i>Play</i></div><b>Guardar</b></div>');
});

test("translate: yes translates again inside a no, as HTML has it, and so does a bare translate", async () => {
  const html = await render([es, { $tag: "div", translate: "no", content: [
    "Save",
    { $tag: "p", translate: "yes", title: "Play", content: [{ $tag: "s", content: "Save" }, { $tag: "b", content: { $translateText: "Play" } }, { $tag: "i", translate: "no", content: "Save" }] },
    { $tag: "u", translate: true, content: "Save" },
  ] }]);
  assert.equal(html, '<div translate="no">Save<p translate="yes" title="Reproducir"><s>Guardar</s><b>Reproducir</b><i translate="no">Save</i></p><u translate>Guardar</u></div>');
});

test("a sentence is looked up whole, and text holding a {n} of its own piece by piece", async () => {
  const words = { $translate: "es", dictionary: { "Got {0} new": "{0} nuevos", "Use {0} {0}": "not a sentence", "Use {0} ": "Usa {0} " } };
  assert.equal(await render([words, { $tag: "p", content: ["Got ", { $var: "n" }, " new"] }], { n: 3 }), "<p>3 nuevos</p>");
  assert.equal(await render([words, { $tag: "p", content: ["Use {0} ", { $var: "n" }] }], { n: 3 }), "<p>Usa {0} 3</p>");
});

test("a translation is text, escaped before the sentence's items go in", async () => {
  const words = { $translate: "es", dictionary: { "Hi": "<i>Hola</i>", "See {0}": "<i>Ver</i> {0}" } };
  assert.equal(await render([words, { $tag: "p", content: "Hi" }]), "<p>&lt;i&gt;Hola&lt;/i&gt;</p>");
  assert.equal(await render([words, { $tag: "p", content: ["See ", { $tag: "b", translate: "no", content: "x" }] }]), '<p>&lt;i&gt;Ver&lt;/i&gt; <b translate="no">x</b></p>');
});

test("text is looked up when it has a letter in any script, a currency sign or a percent", async () => {
  const all = ["Bye", "Привет", "€", "50%", "123", " - ", "!"];
  const words = { $translate: "es", dictionary: Object.fromEntries(all.map(text => [text, "X"])) };
  const shown = await Promise.all(all.map(text => render([words, { $tag: "p", content: text }])));
  assert.deepEqual(shown, ["<p>X</p>", "<p>X</p>", "<p>X</p>", "<p>X</p>", "<p>123</p>", "<p> - </p>", "<p>!</p>"]);
});

test("a translation of plural forms takes the form the sentence's first number takes in the language", async () => {
  const forms = { $translate: "ru", dictionary: { "{0} files": { one: "{0} файл", few: "{0} файла", many: "{0} файлов", other: "{0} файла" }, "Files": { one: "Файл", other: "Файлы" } } };
  const files = (n: unknown) => render([forms, { $tag: "p", title: [{ $var: "n" }, " files"], content: [{ $var: "n" }, " files"] }], { n });
  assert.equal(await files(1), '<p title="1 файл">1 файл</p>');
  assert.equal(await files(3), '<p title="3 файла">3 файла</p>');
  assert.equal(await files(5), '<p title="5 файлов">5 файлов</p>');
  assert.equal(await files("21"), '<p title="21 файл">21 файл</p>', "a number given as text counts");
  assert.equal(await render([forms, { $tag: "p", content: "Files" }]), "<p>Файлы</p>", "with no number, the other form");
  assert.equal(await resolve([forms, { $translateText: [{ $var: "n" }, " files"] }], { n: 2 }), "2 файла");
  // The source language's plurals come from a dictionary of its own.
  const en = { $translate: "en", dictionary: { "{0} files": { one: "{0} file", other: "{0} files" } } };
  assert.equal(await render([en, { $tag: "p", content: [{ $var: "n" }, " files"] }], { n: 1 }), "<p>1 file</p>");
  // A form left "" is not translated yet: the other form stands in.
  const unfinished = { $translate: "ru", dictionary: { "{0} files": { one: "{0} файл", few: "", other: "{0} файла" } } };
  assert.equal(await render([unfinished, { $tag: "p", content: [{ $var: "n" }, " files"] }], { n: 3 }), "<p>3 файла</p>");
  // A number written with decimals takes the form its decimals take: "1.0" is not one.
  assert.equal(await render([en, { $tag: "p", content: [{ $var: "n" }, " files"] }], { n: "1.0" }), "<p>1.0 files</p>");
  assert.equal(await render([forms, { $tag: "p", content: [{ $var: "n" }, " files"] }], { n: "1.5" }), "<p>1.5 файла</p>");
  // A language Intl has no rules for takes the other form, not the runtime's own
  // locale's, the same on the server and in the browser; so does a malformed tag.
  assert.equal(await render([{ ...en, $translate: "xx" }, { $tag: "p", content: [{ $var: "n" }, " files"] }], { n: 1 }), "<p>1 files</p>");
  assert.equal(await render([{ ...en, $translate: "not a tag" }, { $tag: "p", content: [{ $var: "n" }, " files"] }], { n: 1 }), "<p>1 files</p>");
});

test("$pluralForms gives the plural forms a language has, only other where Intl has no rules for it", async () => {
  assert.deepEqual(await resolve({ $pluralForms: "en" }, {}), ["one", "other"]);
  assert.deepEqual(await resolve({ $pluralForms: "ru" }, {}), ["one", "few", "many", "other"]);
  assert.deepEqual(await resolve({ $pluralForms: { $var: "lang" } }, { lang: "xx" }), ["other"]);
  assert.deepEqual(await resolve({ $pluralForms: "not a tag" }, {}), ["other"]);
});

test("text a step chooses translates where it is written, as an element or $translateText, and a string it gives is data", async () => {
  const html = await render([es, { $tag: "button",
    title: { $if: { $var: "on" }, then: { $translateText: "Save" }, else: { $translateText: "Play" } },
    content: [
      { $tag: "b", content: { $coalesce: [{ $var: "title" }, { $tag: "span", content: "Save" }] } },
      { $tag: "b", content: { $coalesce: [{ $var: "word" }, { $translateText: "Save" }] } },
      { $tag: "i", content: { $switch: { $var: "k" }, cases: { a: "Save" }, default: { $translateText: "Play" } } },
      { $tag: "u", content: { $if: { $var: "on" }, then: "Save", else: "Play" } },
    ],
  }], { on: false, title: "", word: "Kept", k: "z" });
  assert.equal(html, '<button title="Reproducir"><b><span>Guardar</span></b><b>Kept</b><i>Reproducir</i><u>Play</u></button>');
});

test("$translateText gives a sentence translated, its places as they are, and a step's text looked up whole", async () => {
  const words = { ...dictionary, "{0} is frozen": "{0} está congelada", "Clear {0} automation": "Borrar la automatización de {0}", "Volume": "Volumen" };
  const say = (step: unknown) => resolve([{ $translate: "es", dictionary: words }, step], { name: "Save", label: "Volume", n: 3 });
  assert.equal(await say({ $translateText: [{ $var: "name" }, " is frozen"] }), "Save está congelada");
  assert.equal(await say({ $translateText: ["Clear ", { $lower: { $translateText: { $var: "label" } } }, " automation"] }), "Borrar la automatización de volumen");
  assert.equal(await say({ $translateText: { $var: "label" } }), "Volumen");
  assert.equal(await say({ $translateText: "Save" }), "Guardar");
  assert.equal(await say({ $translateText: [{ $var: "n" }, ": ", { $var: "name" }] }), "3: Save", "no text worth translating: joined");
  assert.equal(await say({ $translateText: { $var: "n" } }), 3, "a value that is not text, as it is");
  // An element shows what it gives as it is: the translation is not looked up again.
  assert.equal(await render([{ $translate: "es", dictionary: { "Save": "Play", "Play": "Reproducir" } }, { $tag: "b", content: { $translateText: "Save" } }]), "<b>Play</b>");
  // Without $translate, the text as written.
  assert.equal(await resolve({ $translateText: [{ $var: "name" }, " is frozen"] }, { name: "Bass" }), "Bass is frozen");
  assert.equal(await resolve({ $translateText: "Save" }, {}), "Save");
});
