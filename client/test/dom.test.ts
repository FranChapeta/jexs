import { test, beforeEach, mock } from "node:test";
import assert from "node:assert/strict";
import { createResolver, coreNodes, BLOCKED_URL } from "@jexs/core";
import { installDom } from "./dom.js";
import { DomNode } from "../src/nodes/Dom.js";

const window = installDom();
const document = window.document;
const resolve = createResolver([...coreNodes(), new DomNode()]);
const run = (step: unknown, context: Record<string, unknown> = {}) => resolve(step, context);
const $ = (selector: string) => document.querySelector(selector) as unknown as HTMLElement;

beforeEach(() => {
  document.body.innerHTML = `
    <form id="f"><input id="name" value="Ada"><button id="go">Go</button></form>
    <div id="box" class="card"><span class="item">a</span><span class="item">b</span></div>
    <textarea id="note">hello world</textarea>`;
});

test("show, hide and toggle set inline display, by selector or element, and return the element", async () => {
  assert.equal(await run({ $hide: "#box" }), $("#box"));
  assert.equal($("#box").style.display, "none");
  await run({ $show: $("#box") });
  assert.equal($("#box").style.display, "");
  await run({ $toggle: "#box" });
  assert.equal($("#box").style.display, "none");
});

// Every match of a selector composes from $foreach, and an element that cannot
// be shown or clicked is an error rather than a step that does nothing.
test("hide each match with $foreach, and refuse what cannot be shown or clicked", async () => {
  await run({ $foreach: { $querySelectorAll: ".item" }, do: { $hide: { $var: "item" } } });
  assert.deepEqual(Array.from(document.querySelectorAll<HTMLElement>(".item")).map(el => el.style.display), ["none", "none"]);
  const math = document.createElementNS("http://www.w3.org/1998/Math/MathML", "math");
  document.body.append(math);
  await assert.rejects(async () => run({ $show: math }), /\$show: <math> is not an HTML or SVG element/);
  await assert.rejects(async () => run({ $focus: math }), /\$focus: <math> is not an HTML or SVG element/);
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  document.body.append(svg);
  await assert.rejects(async () => run({ $click: svg }), /\$click: <svg> has no click\(\)/);
});

test("class ops add, remove and toggle a class", async () => {
  assert.equal(await run({ $addClass: ["#box", "open"] }), $("#box"));
  assert.ok($("#box").classList.contains("open"));
  await run({ $removeClass: ["#box", "card"] });
  assert.ok(!$("#box").classList.contains("card"));
  await run({ $toggleClass: ["#box", "open"] });
  assert.ok(!$("#box").classList.contains("open"));
});

test("toggleClass with force sets the class to match it, whatever it was", async () => {
  for (const [force, on] of [[true, true], [true, true], [false, false], [false, false]] as const) {
    await run({ $toggleClass: ["#box", "lit"], force });
    assert.equal($("#box").classList.contains("lit"), on);
  }
});

test("attributes and properties, dot-paths included", async () => {
  await run({ $setAttr: ["#box", "data-x", 5] });
  assert.equal(await run({ $getAttr: ["#box", "data-x"] }), "5");
  await run({ $setProp: ["#box", "style.color", "red"] });
  assert.equal(await run({ $getProp: ["#box", "style.color"] }), "red");
  assert.equal(await run({ $getProp: ["#box", "nope.deeper"] }), undefined);
});

test("a property path cannot reach what every element shares", async () => {
  await assert.rejects(async () => run({ $setProp: ["#box", "constructor.prototype.polluted", 1] }), /names "constructor", the prototype/);
  await assert.rejects(async () => run({ $setProp: ["#box", "__proto__.polluted", 1] }), /names "__proto__", the prototype/);
  assert.equal(await run({ $getProp: ["#box", "__proto__"] }), undefined);
  assert.equal(($("#go") as unknown as Record<string, unknown>).polluted, undefined);
});

test("values, text, html and disabled through the props", async () => {
  assert.equal(await run({ $getProp: ["#name", "value"] }), "Ada");
  await run({ $setProp: ["#name", "value", "Grace"] });
  assert.equal(($("#name") as HTMLInputElement).value, "Grace");
  await run({ $setProp: ["#name", "disabled", true] });
  assert.equal(($("#name") as HTMLInputElement).disabled, true);

  await run({ $setProp: ["#box", "textContent", "<b>plain</b>"] });
  assert.equal($("#box").textContent, "<b>plain</b>");
  await run({ $setProp: ["#box", "innerHTML", { $html: "<b>bold</b>" }] });
  assert.equal($("#box").innerHTML, "<b>bold</b>");
  await run({ $insertHtml: ["#box", { $tag: "i", content: ["more"] }] });
  assert.equal($("#box").innerHTML, "<b>bold</b><i>more</i>");
});

// happy-dom parses `<math>` as HTML, so MathML, made the same way, is left to a browser.
test("markup inserted into an svg element is made as SVG, and into HTML as HTML", async () => {
  const SVG = "http://www.w3.org/2000/svg";
  document.body.innerHTML = '<div id="html"></div><svg id="chart"><g id="g"></g><foreignObject id="fo"></foreignObject></svg>';
  const ns = (el: unknown) => (el as Element).namespaceURI;
  assert.equal(ns(await run({ $insertHtml: ["#chart", { $tag: "path", d: "M0 0" }] })), SVG);
  assert.equal(ns(await run({ $insertHtml: ["#g", { $tag: "circle", r: 1 }], position: "after" })), SVG, "beside an svg's child, its sibling is SVG");
  assert.equal(ns(await run({ $insertHtml: ["#fo", { $tag: "p", content: "text" }] })), "http://www.w3.org/1999/xhtml", "a foreignObject holds HTML");
  assert.equal(ns(await run({ $insertHtml: ["#chart", { $tag: "p" }], position: "before" })), "http://www.w3.org/1999/xhtml", "beside the svg itself is HTML");
  assert.equal(ns(await run({ $setProp: ["#g", "outerHTML", { $tag: "rect", width: 2 }] })), SVG, "a replacement is made for where it goes");
  assert.equal(ns(await run({ $insertHtml: ["#html", { $tag: "path" }] })), "http://www.w3.org/1999/xhtml");
});

test("a URL attribute or property refuses a script URL from data, and srcdoc takes a string as text", async () => {
  const warnings: string[] = [];
  const quiet = createResolver([...coreNodes(), new DomNode()], { logger: { info: () => {}, warn: m => warnings.push(m), error: () => {} } });
  document.body.innerHTML = '<a id="link">site</a><iframe id="frame"></iframe>';
  await quiet({ $setAttr: ["#link", "href", { $var: "url" }] }, { url: " java\tscript:alert(1)" });
  assert.equal($("#link").getAttribute("href"), BLOCKED_URL);
  await quiet({ $setProp: ["#link", "href", { $var: "url" }] }, { url: "javascript:alert(1)" });
  assert.equal($("#link").getAttribute("href"), BLOCKED_URL);
  assert.deepEqual(warnings, [`$setAttr: "href" held a script URL, written as ${BLOCKED_URL}`, `$setProp: "href" held a script URL, written as ${BLOCKED_URL}`]);
  await quiet({ $setAttr: ["#link", "href", "https://example.com/"] }, {});
  assert.equal($("#link").getAttribute("href"), "https://example.com/");

  await quiet({ $setAttr: ["#frame", "srcdoc", "<b>x</b>"] }, {});
  assert.equal($("#frame").getAttribute("srcdoc"), "&lt;b&gt;x&lt;/b&gt;");
  await quiet({ $setProp: ["#frame", "srcdoc", { $tag: "b", content: ["x"] }] }, {});
  assert.equal($("#frame").getAttribute("srcdoc"), "<b>x</b>");
});

/** Markup, as a string, holding a button that counts its clicks into `context.clicks`. */
const counterMarkup = (id: string) =>
  `<button id="${id}" data-jexs-events='${JSON.stringify([{ type: "click", do: [{ $setVars: { clicks: { $add: [{ $var: "clicks" }, 1] } }, $bubble: true }] }])}'>+</button>`;
/** The same button, trusted as markup. */
const counter = (id: string) => ({ $html: counterMarkup(id) });
const settle = () => new Promise(r => setTimeout(r, 10));

// A string is data, as it is in element content: a stored or fetched value that
// holds markup shows as its text, and neither its elements nor its handler exist.
test("the ops that write markup write a string as text", async () => {
  const context: Record<string, unknown> = { clicks: 0 };
  await run({ $setProp: ["#box", "innerHTML", counterMarkup("a")] }, context);
  assert.equal($("#box").textContent, counterMarkup("a"));
  await run({ $insertHtml: ["#box", counterMarkup("b")] }, context);
  await run({ $setProp: ["#note", "outerHTML", counterMarkup("c")] }, context);
  assert.equal(document.querySelectorAll("#a, #b, #c").length, 0, "no element was made from a string");
  assert.equal(await run({ $insertHtml: ["#box", "text"] }), null, "a string makes no element to return");

  await run({ $setProp: ["#box", "innerHTML", [{ $tag: "b", content: ["<i>"] }, " & ", 1]] });
  assert.equal($("#box").innerHTML, "<b>&lt;i&gt;</b> &amp; 1", "an array renders item by item, as content does");

  await assert.rejects(async () => run({ $setProp: ["#box", "firstElementChild.innerHTML", "x"] }), /write "innerHTML" on the element it belongs to/);
});

test("every op that writes markup wires up its events", async () => {
  const context: Record<string, unknown> = { clicks: 0 };
  await run({ $setProp: ["#box", "innerHTML", counter("a")] }, context);
  await run({ $insertHtml: ["#box", counter("b")] }, context);
  await run({ $insertHtml: ["#box", counter("c")], index: 0 }, context);
  await run({ $setProp: ["#c", "outerHTML", counter("d")] }, context);
  for (const id of ["a", "b", "d"]) $(`#${id}`).click();
  await settle();
  assert.equal(context.clicks, 3);
});

// A copy made from bound markup is a new element, so it binds its own handler;
// nothing in the markup says it is bound already. The page's own markup, read
// back as a string, is trusted with `$html`.
test("a row duplicated through its outerHTML binds its handler too", async () => {
  const context: Record<string, unknown> = { clicks: 0 };
  await run({ $setProp: ["#box", "innerHTML", counter("row")] }, context);
  const markup = await run({ $getProp: ["#row", "outerHTML"] }) as string;
  await run({ $insertHtml: ["#box", { $html: markup.replace('id="row"', 'id="copy"') }], index: 1 }, context);
  $("#row").click();
  $("#copy").click();
  await settle();
  assert.equal(context.clicks, 2);
});

/** A dragstart carrying `data`, which happy-dom's DragEvent does not keep from its init. */
function dragStart(data: DataTransfer): Event {
  const e = new window.DragEvent("dragstart", { bubbles: true });
  Object.defineProperty(e, "dataTransfer", { value: data });
  return e as unknown as Event;
}

test("a dragstart handler gives a plain element's drag some data, and leaves data already there alone", async () => {
  const context: Record<string, unknown> = { started: 0 };
  const handler = JSON.stringify([{ type: "dragstart", do: [{ $setVars: { started: { $add: [{ $var: "started" }, 1] } }, $bubble: true }] }]);
  await run({ $setProp: ["#box", "innerHTML", { $html: `<div id="row" draggable="true" data-jexs-events='${handler}'>row</div>` }] }, context);

  const plain = new window.DataTransfer() as unknown as DataTransfer;
  $("#row").dispatchEvent(dragStart(plain));
  assert.deepEqual(Array.from(plain.types), ["text/plain"]);

  const link = new window.DataTransfer() as unknown as DataTransfer;
  link.setData("text/uri-list", "https://example.com/");
  $("#row").dispatchEvent(dragStart(link));
  assert.deepEqual(Array.from(link.types), ["text/uri-list"]);
  await settle();
  assert.equal(context.started, 2, "the handler ran both times");
});

test("outerHTML replaces the element and returns the one now in its place", async () => {
  const old = $(".item");
  const replaced = await run({ $setProp: [old, "outerHTML", { $tag: "em", class: "item", content: ["new"] }] });
  assert.equal(replaced, document.querySelector("em"));
  assert.equal(old.isConnected, false);
  assert.equal($("#box").innerHTML, "<em class=\"item\">new</em><span class=\"item\">b</span>");
  assert.equal(await run({ $setProp: ["#note", "outerHTML", ""] }), null, "markup that makes no element returns null");
  assert.equal($("#note"), null);
});

const order = () => Array.from($("#box").children).map(c => c.textContent).join("");
const li = (text: string) => ({ $tag: "li", content: [text] });

test("insertHtml puts markup at a child index or a position, and returns the first new element", async () => {
  document.body.innerHTML = '<ul id="box"><li>a</li><li>b</li></ul>';
  const made = await run({ $insertHtml: ["#box", li("x")], index: 1 });
  assert.equal((made as HTMLElement).textContent, "x");
  assert.equal(order(), "axb");
  await run({ $insertHtml: ["#box", li("0")], index: 0 });
  await run({ $insertHtml: ["#box", li("z")], index: 4 });
  await run({ $insertHtml: ["#box", li("!")], index: 99 });
  assert.equal(order(), "0axbz!", "the length or past it appends");
  await run({ $insertHtml: ["#box", li("p")], position: "prepend" });
  await run({ $insertHtml: ["#box", li("e")] });
  assert.equal(order(), "p0axbz!e", "append is the default");
  await run({ $insertHtml: [$("#box").children[1], li("<")], position: "before" });
  await run({ $insertHtml: [$("#box").children[1], li(">")], position: "after" });
  assert.equal(order(), "p<>0axbz!e");
});

test("moveElement moves the element itself, to the index $move would put the item at", async () => {
  document.body.innerHTML = '<ul id="box"><li>a</li><li>b</li><li>c</li><li><input value="typed">d</li></ul>';
  const items = ["a", "b", "c", "d"];
  const resolveWith = (step: unknown) => run(step, { items });
  const d = $("#box").children[3];

  await resolveWith({ $move: [{ $var: "items" }, 3, 0] });
  assert.equal(await resolveWith({ $moveElement: [d, "#box"], index: 0 }), d);
  assert.equal(order(), items.join(""));
  assert.equal((d.querySelector("input") as HTMLInputElement).value, "typed", "the same element, so its input keeps its value");

  const b = $("#box").children[2];
  await resolveWith({ $move: [{ $var: "items" }, 2, 3] });
  await resolveWith({ $moveElement: [b, "#box"], index: 3 });
  assert.equal(order(), items.join(""), "moving later in the same parent lands at the index, not one short");

  await run({ $moveElement: [$("#box").children[0], $("#box").children[2]], position: "after" });
  assert.equal(order(), "acdb");
  await assert.rejects(async () => run({ $moveElement: ["#box", d] }), /\$moveElement: an element can't be moved into itself/);
});

test("index and position are alternatives, and position is one of four", async () => {
  await assert.rejects(async () => run({ $insertHtml: ["#box", "<i></i>"], index: 0, position: "append" }), /\$insertHtml takes `index` or `position`, not both/);
  await assert.rejects(async () => run({ $insertHtml: ["#box", "<i></i>"], position: "inside" }), /\$insertHtml: "position" must be one of "before", "after", "prepend", "append", got "inside"/);
  await assert.rejects(async () => run({ $moveElement: [".item", "#box"], index: "first" }), /\$moveElement: "index" expects a number, got "first"/);
});

test("a query searches inside `in`, and an `in` that matches nothing finds nothing", async () => {
  assert.equal(await run({ $querySelector: ".item", in: "#box" }), $(".item"));
  assert.equal(await run({ $querySelector: "input", in: "#box" }), null);
  assert.equal((await run({ $querySelectorAll: ":scope > span", in: $("#box") }) as unknown[]).length, 2);
  assert.equal(await run({ $querySelector: ".item", in: "#missing" }), null);
  assert.deepEqual(await run({ $querySelectorAll: ".item", in: "#missing" }), []);
  assert.equal(await run({ $querySelector: ".item", in: { $var: "nothing" } }), null, "an `in` that resolves to null is not the whole page");
});

test("setRangeText replaces a range of a textarea", async () => {
  await run({ $setRangeText: ["#note", "there", 6, 11, "end"] });
  assert.equal(($("#note") as HTMLTextAreaElement).value, "hello there");
});

test("finding elements", async () => {
  assert.equal(await run({ $querySelector: "#box" }), $("#box"));
  assert.equal((await run({ $querySelectorAll: ".item" }) as unknown[]).length, 2);
  assert.equal(await run({ $closest: [$(".item"), "#box"] }), $("#box"));
  assert.equal(await run({ $removeElement: ".item" }), true);
  assert.equal(document.querySelectorAll(".item").length, 1);
});

test("focus moves the active element", async () => {
  await run({ $focus: "#name" });
  assert.equal(document.activeElement, $("#name"));
});

test("preventDefault and stopPropagation act on the event in context", async (t) => {
  const event = new window.Event("click", { cancelable: true });
  const stop = t.mock.method(event, "stopPropagation");
  await run({ $preventDefault: true }, { event });
  await run({ $stopPropagation: true }, { event });
  assert.equal(event.defaultPrevented, true);
  assert.equal(stop.mock.callCount(), 1);
});

test("submit submits a form, the one around the target by $closest, and refuses anything else", async (t) => {
  const form = $("#f") as HTMLFormElement;
  const submit = t.mock.method(form, "submit", () => {});
  await run({ $submit: { $closest: [{ $var: "target" }, "form"] } }, { target: $("#go") });
  assert.equal(submit.mock.callCount(), 1);
  await assert.rejects(async () => run({ $submit: "#box" }), /\$submit: <div> is not a form/);
});

test("scrollIntoView takes the listed block and behavior, and refuses any other", async () => {
  assert.equal(await run({ $scrollIntoView: "#box", block: "start", behavior: "smooth" }), $("#box"));
  await assert.rejects(async () => run({ $scrollIntoView: "#box", block: "top" }), /\$scrollIntoView: "block" must be one of "start", "center", "end", "nearest", got "top"/);
});

// Acting on nothing is an error that reaches $catch; reading from nothing answers
// null, as the lookups do; removing nothing is reported.
/** Object URLs made and revoked, in place of the browser's, which a test can't read back. */
function mockObjectUrls(t: { mock: { method: typeof mock.method } }): { made: Blob[]; revoked: string[] } {
  const made: Blob[] = [];
  const revoked: string[] = [];
  t.mock.method(URL, "createObjectURL", (blob: Blob) => { made.push(blob); return `blob:test/${made.length}`; });
  t.mock.method(URL, "revokeObjectURL", (url: string) => { revoked.push(url); });
  return { made, revoked };
}

test("a Blob given for a link's href becomes a URL, and a replaced one is let go a while later", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { made, revoked } = mockObjectUrls(t);
  document.body.insertAdjacentHTML("beforeend", `<a id="export">Export</a>`);
  const take = new Blob(["RIFF"], { type: "audio/wav" });

  await run([{ $setProp: ["#export", "href", { $var: "take" }] }, { $setProp: ["#export", "download", "take.wav"] }], { take });
  const link = $("#export") as HTMLAnchorElement;
  assert.equal(link.getAttribute("href"), "blob:test/1");
  assert.equal(link.download, "take.wav");
  assert.equal(made[0], take, "a Blob the link may open is given as it is");

  await run({ $setProp: ["#export", "href", { $var: "take" }] }, { take });
  assert.equal(link.getAttribute("href"), "blob:test/2");
  t.mock.timers.tick(1000);
  assert.deepEqual(revoked, [], "not revoked at once: a save from a click just before may still be reading it");
  t.mock.timers.tick(40_000);
  assert.deepEqual(revoked, ["blob:test/1"]);

  // A plain URL in its place lets the last one go too.
  await run({ $setProp: ["#export", "href", "/files/take.wav"] });
  t.mock.timers.tick(40_000);
  assert.deepEqual(revoked, ["blob:test/1", "blob:test/2"]);
});

test("a link saves a Blob that would run script rather than open it", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { made } = mockObjectUrls(t);
  document.body.insertAdjacentHTML("beforeend", `<a id="open">Open</a>`);
  const types = ["text/html", "image/svg+xml", "application/xhtml+xml", "text/xml", "", "image/png", "application/pdf"];
  for (const type of types) await run({ $setProp: ["#open", "href", { $var: "file" }] }, { file: new Blob(["<x/>"], { type }) });
  assert.deepEqual(made.map(b => b.type), [
    "application/octet-stream", "application/octet-stream", "application/octet-stream", "application/octet-stream", "application/octet-stream",
    "image/png", "application/pdf",
  ]);
  assert.equal(await made[0].text(), "<x/>", "retyped, with its bytes as they were");
});

test("media take any Blob, a frame only one that can't run script, and nothing else takes one", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { made } = mockObjectUrls(t);
  document.body.insertAdjacentHTML("beforeend", `<img id="pic"><video id="clip"></video><iframe id="frame"></iframe><script id="code"></script><div id="plain"></div>`);
  const svg = new Blob(["<svg/>"], { type: "image/svg+xml" });
  const pdf = new Blob(["%PDF"], { type: "application/pdf" });
  const html = new Blob(["<p>"], { type: "text/html" });

  await run({ $setProp: ["#pic", "src", { $var: "svg" }] }, { svg });
  assert.equal(made.at(-1), svg, "an image never runs script, an SVG one included");
  await run([{ $setProp: ["#clip", "src", { $var: "pdf" }] }, { $setProp: ["#clip", "poster", { $var: "svg" }] }], { pdf, svg });
  assert.equal(Reflect.get($("#clip"), "poster"), `blob:test/${made.length}`);
  await run({ $setProp: ["#frame", "src", { $var: "pdf" }] }, { pdf });
  assert.equal(made.at(-1), pdf);

  await assert.rejects(async () => run({ $setProp: ["#frame", "src", { $var: "html" }] }, { html }), /a <iframe> shows only a PDF, text, image or media Blob, not "text\/html", since anything else could run as the page; show HTML through a sandboxed `srcdoc`/);
  await assert.rejects(async () => run({ $setProp: ["#frame", "src", { $var: "b" }] }, { b: new Blob(["x"]) }), /not "an untyped one"/);
  await assert.rejects(async () => run({ $setProp: ["#code", "src", { $var: "pdf" }] }, { pdf }), /`src` of <script> doesn't take a Blob; a Blob becomes a URL for `src` on <img>/);
  await assert.rejects(async () => run({ $setProp: ["#plain", "textContent", { $var: "pdf" }] }, { pdf }), /`textContent` of <div> doesn't take a Blob/);
});

test("setAttr takes a Blob as setProp does, sharing its URL, and an SVG image's href only this way", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { made, revoked } = mockObjectUrls(t);
  document.body.insertAdjacentHTML("beforeend", `<a id="dl">Save</a><svg><image id="art"></image></svg>`);
  const file = new Blob(["x"], { type: "image/png" });

  await run({ $setAttr: ["#dl", "HREF", { $var: "file" }] }, { file });
  assert.equal($("#dl").getAttribute("href"), "blob:test/1");
  await run({ $setProp: ["#dl", "href", { $var: "file" }] }, { file });
  t.mock.timers.tick(40_000);
  assert.deepEqual(revoked, ["blob:test/1"], "the property replaced the attribute's URL");

  await run({ $setAttr: ["#art", "href", { $var: "file" }] }, { file });
  assert.equal($("#art").getAttribute("href"), `blob:test/${made.length}`);
  await assert.rejects(async () => run({ $setProp: ["#art", "href", { $var: "file" }] }, { file }), /an SVG <image>'s `href` is set as an attribute, with \$setAttr/);
  await assert.rejects(async () => run({ $setAttr: ["#dl", "title", { $var: "file" }] }, { file }), /\$setAttr: `title` of <a> doesn't take a Blob/);
});

test("srcObject takes a stream as it is, and wraps a camera's or mic's track in one", async (t) => {
  class FakeTrack {}
  // A media element takes only its window's own streams.
  class FakeStream extends (window.MediaStream as unknown as new () => object) {
    constructor(public tracks: unknown[] = []) { super(); }
  }
  const g = globalThis as Record<string, unknown>;
  t.after(() => { delete g.MediaStreamTrack; delete g.MediaStream; });
  Object.assign(g, { MediaStreamTrack: FakeTrack, MediaStream: FakeStream });
  document.body.insertAdjacentHTML("beforeend", `<video id="preview"></video>`);

  const cam = new FakeTrack();
  await run({ $setProp: ["#preview", "srcObject", { $var: "cam" }] }, { cam });
  const wrapped = Reflect.get($("#preview"), "srcObject");
  assert.ok(wrapped instanceof FakeStream);
  assert.deepEqual(wrapped.tracks, [cam]);

  const stream = new FakeStream([cam]);
  await run({ $setProp: ["#preview", "srcObject", { $var: "stream" }] }, { stream });
  assert.equal(Reflect.get($("#preview"), "srcObject"), stream);
});

test("a Blob in a $tag attribute throws, pointing to $setProp", async () => {
  await assert.rejects(async () => run({ $tag: "a", href: { $var: "file" } }, { file: new Blob(["x"]) }), /\$tag: an attribute takes text, and `href` was given a Blob; to give an element a Blob's URL, set it with \$setProp once the element is on the page/);
});

test("acting on a missing element, a short tuple, a missing method or clipboard is an error", async () => {
  await assert.rejects(async () => run({ $hide: "#missing" }), /\$hide: no element matches "#missing"/);
  await assert.rejects(async () => run({ $addClass: ["#box"] }), /\$addClass takes 2 operands, got 1/);
  for (const read of [{ $getAttr: ["#missing", "id"] }, { $getProp: ["#missing", "id"] },
    { $getBoundingClientRect: "#missing" }, { $closest: ["#missing", "div"] }, { $querySelector: "#missing" }]) {
    assert.equal(await run(read), null, JSON.stringify(read));
  }
  await assert.rejects(async () => run({ $insertHtml: ["#missing", "<i></i>"] }), /\$insertHtml: no element matches "#missing"/);
  await assert.rejects(async () => run({ $caretFromPoint: [1] }), /\$caretFromPoint takes 2 operands, got 1/);
  await assert.rejects(async () => run({ $showModal: "#box" }), /\$showModal: <div> has no showModal\(\)/);
  await assert.rejects(async () => run({ $setProp: ["#box", "nope.deeper", 1] }), /\$setProp: "nope" is not an object to set "deeper" on/);
  await assert.rejects(async () => run({ $preventDefault: true }), /\$preventDefault runs in an event handler/);
  await assert.rejects(async () => run({ $clipboardWrite: "text" }), /\$clipboardWrite: no clipboard here/);
  assert.equal(await run({ $removeElement: "#missing" }), false);
});
