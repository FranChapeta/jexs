import { test } from "node:test";
import assert from "node:assert/strict";
import { createResolver, coreNodes } from "../src/index.js";

const resolve = createResolver(coreNodes());

// ── normalize — Unicode normalization forms ──

test("normalize: composes to NFC by default", () => {
  // "e" + combining acute accent -> single precomposed "é" (U+00E9).
  const out = resolve({ $normalize: "é" }, {});
  assert.equal(out, "é");
  assert.equal(String(out).length, 1);
});

test("normalize: form sibling selects the decomposition", () => {
  // Precomposed "é" -> "e" + combining accent under NFD (two code units).
  const out = resolve({ $normalize: "é", form: "NFD" }, {});
  assert.equal(out, "é");
  assert.equal(String(out).length, 2);
});

test("normalize: an unknown form is refused", () => {
  assert.throws(() => resolve({ $normalize: "x", form: "bogus" }, {}), /\$normalize: "form" must be one of "NFC", "NFD", "NFKC", "NFKD", got "bogus"/);
});

test("normalize: no form is NFC", () => {
  assert.equal(resolve({ $normalize: "é" }, {}), "é");
});

// ── stringify — the value as given; indent is a sibling ──

test("stringify: an array is serialized whole, literal or from a variable", () => {
  assert.equal(resolve({ $stringify: ["a", 2] }, {}), '["a",2]');
  assert.equal(resolve({ $stringify: { $var: "list" } }, { list: ["a", "b"] }), '["a","b"]');
});

test("stringify: indent pretty-prints", () => {
  assert.equal(resolve({ $stringify: { a: [1] }, indent: 2 }, {}), '{\n  "a": [\n    1\n  ]\n}');
  assert.equal(resolve({ $stringify: { a: 1 }, indent: 0 }, {}), '{"a":1}');
});

// ── join — the array as given; separator is a sibling ──

test("join: an array from a variable is joined whole", () => {
  assert.equal(resolve({ $join: { $var: "list" } }, { list: ["a", "b"] }), "a,b");
  assert.equal(resolve({ $join: ["a", "b", "c"], separator: " - " }, {}), "a - b - c");
});

test("length refuses an array, which count is for", () => {
  assert.throws(() => resolve({ $length: { $var: "list" } }, { list: ["a", "b"] }), /length takes a string: use `count` for an array/);
  assert.equal(resolve({ $length: 1234 }, {}), 4);
});

// ── segment — Intl.Segmenter, Unicode-correct unlike split/length ──

test("segment: grapheme keeps emoji whole where length over-counts", () => {
  // "a👍b": the thumbs-up is two UTF-16 units, so length is 4 but there are 3 graphemes.
  assert.equal(resolve({ $length: "a\u{1f44d}b" }, {}), 4);
  assert.deepEqual(resolve({ $segment: "a\u{1f44d}b" }, {}), ["a", "\u{1f44d}", "b"]);
});

test("segment: word granularity yields locale word boundaries", () => {
  assert.deepEqual(
    resolve({ $segment: "hello world", granularity: "word", locale: "en-US" }, {}),
    ["hello", " ", "world"],
  );
});

test("segment: resolves a nested-expression input", () => {
  assert.deepEqual(resolve({ $segment: { $var: "s" } }, { s: "hi" }), ["h", "i"]);
});

// base64 wraps the platform's btoa/atob, which are Latin-1 only: `btoa("héllo")`
// throws on its own, so the UTF-8 round trip is the part worth pinning.
test("toBase64: encodes UTF-8, matching what every other language calls base64", () => {
  assert.equal(resolve({ $toBase64: "hello" }, {}), "aGVsbG8=");
  assert.equal(resolve({ $toBase64: "héllo ✓" }, {}), "aMOpbGxvIOKckw==");
  assert.equal(resolve({ $toBase64: "" }, {}), "");
});

test("toBase64: urlSafe swaps the two characters and drops the padding", () => {
  assert.equal(resolve({ $toBase64: "a?b>c~ÿ" }, {}), "YT9iPmN+w78=");
  assert.equal(resolve({ $toBase64: "a?b>c~ÿ", urlSafe: true }, {}), "YT9iPmN-w78");
});

test("fromBase64: reads either alphabet, padded or not", () => {
  assert.equal(resolve({ $fromBase64: "aMOpbGxvIOKckw==" }, {}), "héllo ✓");
  assert.equal(resolve({ $fromBase64: "YT9iPmN-w78" }, {}), "a?b>c~ÿ");
  assert.equal(resolve({ $fromBase64: "YT9iPmN+w78=" }, {}), "a?b>c~ÿ");
  assert.equal(resolve({ $fromBase64: "" }, {}), "");
});

test("base64: bytes encode as they are, and decode as bytes or in another text encoding", () => {
  const bytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0, 0xff]);
  assert.equal(resolve({ $toBase64: { $var: "bytes" } }, { bytes }), "iVBORwD/");
  assert.deepEqual(resolve({ $fromBase64: "iVBORwD/", encoding: "bytes" }, {}), bytes);
  assert.equal(resolve({ $fromBase64: "aABpAA==", encoding: "utf-16le" }, {}), "hi");
  assert.equal(resolve({ $fromBase64: "6Q==", encoding: "windows-1252" }, {}), "é");
  assert.throws(() => resolve({ $fromBase64: "aGk=", encoding: "nope" }, {}), /encoding "nope"/);
});

test("base64: round trips text far past the spread limit", () => {
  // `String.fromCharCode(...bytes)` overflows the stack somewhere above 100KB,
  // which is why the encoder chunks; 300KB proves the chunking works.
  const big = "é".repeat(300_000);
  assert.equal(resolve({ $fromBase64: { $toBase64: { $var: "big" } } }, { big }), big);
});

test("base64: an expression on either side, and urlSafe as one too", () => {
  assert.equal(
    resolve({ $toBase64: { $concat: [{ $var: "user" }, ":", { $var: "key" }] } }, { user: "ada", key: "s3cret" }),
    "YWRhOnMzY3JldA==",
  );
  assert.equal(resolve({ $toBase64: "a?b>c~ÿ", urlSafe: { $var: "safe" } }, { safe: true }), "YT9iPmN-w78");
});

// ── padStart / padEnd — the pad text is the `pad` sibling ──

test("padStart and padEnd pad with `pad`, a space by default", () => {
  assert.equal(resolve({ $padStart: ["5", 3], pad: "0" }, {}), "005");
  assert.equal(resolve({ $padEnd: ["hi", 5], pad: { $var: "dot" } }, { dot: "." }), "hi...");
  assert.equal(resolve({ $padStart: ["x", 3] }, {}), "  x");
  assert.equal(resolve({ $padStart: [{ $floor: { $var: "seconds" } }, 2], pad: "0" }, { seconds: 7.9 }), "07");
  assert.equal(resolve({ $padEnd: [5, 3], pad: "." }, {}), "5..");
});
