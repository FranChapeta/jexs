import { test } from "node:test";
import assert from "node:assert/strict";
import { createResolver, coreNodes, ProxyNode } from "../src/index.js";

// Use the function returned by createResolver (the entry resolver an app calls),
// not the exported `resolve` wrapper — top-level catch must work here too.
const resolve = createResolver(coreNodes());

// A forwarded call is handed its step's fields resolved, but never the global
// step keys, or a `$catch: [...]` would run on success. They belong to the
// resolver, which applies them here, so they are left out of the call.
test("a forwarded call leaves out the global step keys", async () => {
  const calls: Record<string, unknown>[] = [];
  const resolver = createResolver([...coreNodes(), new ProxyNode(["remote"], call => { calls.push(call); return "done"; })]);
  try {
    const ctx: Record<string, unknown> = {};
    const out = await resolver({
      $remote: { $concat: ["a", "b"] },
      value: { $upper: "c" },
      $catch: [{ $setVars: { caught: true }, $bubble: true }],
      $as: "x",
    }, ctx);
    assert.equal(out, "done");
    assert.equal(ctx.caught, undefined);
    assert.equal(ctx.x, "done");
    assert.deepEqual(calls, [{ $remote: "ab", value: "C" }]);
  } finally {
    resolver.destroy();
  }
});

test("catch: handles a top-level thrown error and exposes $error as { status, message }", () => {
  const out = resolve(
    {
      $if: true,
      then: { $error: 403, message: "Permission denied" },
      $catch: [{ $concat: ["caught ", { $var: "error.status" }, ": ", { $var: "error.message" }] }],
    },
    {},
  );
  assert.equal(out, "caught 403: Permission denied");
});

test("catch: untriggered when nothing throws", () => {
  const out = resolve(
    { $if: { $eq: [1, 1] }, then: "ok", $catch: [{ $var: "error.message" }] },
    {},
  );
  assert.equal(out, "ok");
});
