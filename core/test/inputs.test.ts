import { test } from "node:test";
import assert from "node:assert/strict";
import { createResolver, coreNodes, Node, type JexsNodeSchema, type Methods, type Options, type Resolver } from "../src/index.js";

// The resolver resolving, coercing and checking a step's values from its op's
// schema before the node method runs. Each template runs twice: the first run
// compiles it and drops it, the second compiles it and keeps it, and both must agree.

const schema = {
  echo: {
    tuple: [1, 2],
    prefixItems: [{ type: "number" }, { type: "string", enum: ["a", "b"] }],
    siblings: {
      need: { type: "boolean", required: true },
      mode: {
        type: "string",
        enum: ["x", "y"],
        default: "x",
        variants: { y: { siblings: { extra: { type: "number", required: true } } } },
      },
      later: { lazy: true },
      name: { type: "string", pattern: "^[a-z]+$" },
      list: { type: "array", items: { type: "number" } },
    },
  },
  delay: {},
  hold: { siblings: { run: { lazy: true, default: { $var: "x" } } } },
  wrong: { output: "number" },
  either: {
    type: ["string", "number"],
    siblings: {
      must: { type: ["string", "number"], required: true },
      may: { type: ["string", "number"] },
      points: { type: ["number", "array"] },
      tls: { type: ["boolean", "string", "object"], enum: ["require", "disable"] },
    },
  },
  kind: {
    type: "string",
    enum: ["wave", "filter", "plain"],
    variants: {
      wave: { siblings: { shape: { type: "string", enum: ["sine", "square"], required: true } } },
      filter: { siblings: { shape: { type: "string", enum: ["lowpass", "highpass"] } } },
      plain: {
        variants: {
          host: { type: "string", siblings: { db: { type: "string", required: true }, port: { type: "number" } } },
          url: { type: "string" },
        },
      },
    },
  },
} as const satisfies JexsNodeSchema;

class ProbeNode extends Node implements Methods<typeof schema> {
  static schema = schema;
  echo(n: unknown, s: unknown, options: Options<typeof schema.echo>) { return { value: [n, s], ...options }; }
  delay(v: unknown) { return Promise.resolve(v); }
  hold(_v: unknown, { run }: Options<typeof schema.hold>) { return { run }; }
  wrong() { return "nope"; }
  either(v: unknown, options: Options<typeof schema.either>) { return { value: v, ...options }; }
  kind(v: unknown, options: Options<typeof schema.kind>) { return { value: v, ...options }; }
}

function withResolver(run: (resolve: Resolver) => unknown, validate?: "all") {
  const resolve = createResolver([...coreNodes(), new ProbeNode()], validate ? { validate } : undefined);
  try {
    return run(resolve);
  } finally {
    resolve.destroy();
  }
}

type Outcome = { value: unknown } | { error: unknown };

function outcome(run: () => unknown): Outcome {
  try {
    return { value: run() };
  } catch (error) {
    return { error };
  }
}

/** Run `template` twice, the second time kept: the second run's value, or its error, which the first must match. */
function twice(resolve: Resolver, template: unknown, context: Record<string, unknown> = {}): Record<string, unknown> {
  const first = outcome(() => resolve(template, context));
  const second = outcome(() => resolve(template, context));
  if ("error" in second) {
    assert.ok("error" in first, `only the compiled run threw: ${String(second.error)}`);
    assert.equal(String(first.error), String(second.error));
    throw second.error;
  }
  assert.ok("value" in first, `only the first run threw: ${"error" in first ? String(first.error) : ""}`);
  assert.deepEqual(first.value, second.value);
  return second.value as Record<string, unknown>;
}

test("values are resolved and coerced to their declared types", () => {
  withResolver(resolve => {
    const out = twice(resolve, { $echo: [{ $var: "n" }, "a"], need: 1 }, { n: "5" });
    assert.deepEqual([out.value, out.need, out.mode], [[5, "a"], true, "x"]);
  });
});

test("a tuple coerced from a variable leaves the variable's own array as it is", () => {
  withResolver(resolve => {
    const own = ["5"];
    assert.deepEqual(twice(resolve, { $echo: { $var: "own" }, need: true }, { own }).value, [5, undefined]);
    assert.deepEqual(own, ["5"]);
  });
});

test("a value that cannot be coerced is refused", () => {
  withResolver(resolve => {
    assert.throws(() => twice(resolve, { $echo: [[1]], need: true }), /\$echo: operand 1 expects a number, got an array/);
    assert.throws(() => twice(resolve, { $echo: ["abc"], need: true }), /\$echo: operand 1 expects a number, got "abc"/);
    assert.throws(() => twice(resolve, { $echo: "1", need: true }), /\$echo: its value expects an array, got "1"/);
    assert.throws(() => twice(resolve, { $echo: { $var: "s" }, need: true }, { s: "1" }), /\$echo: its value expects an array, got "1"/);
  });
});

test("a tuple's operand count and an operand's enum are checked", () => {
  withResolver(resolve => {
    assert.throws(() => twice(resolve, { $echo: [], need: true }), /\$echo takes 1 to 2 operands, got 0/);
    assert.throws(() => twice(resolve, { $echo: [1, "a", 3], need: true }), /\$echo takes 1 to 2 operands, got 3/);
    assert.throws(() => twice(resolve, { $echo: [1, "c"], need: true }), /\$echo: operand 2 must be one of "a", "b", got "c"/);
    assert.throws(() => twice(resolve, { $echo: [1, { $var: "c" }], need: true }, { c: "c" }), /\$echo: operand 2 must be one of "a", "b", got "c"/);
  });
});

test("a required value missing, or resolving to nothing, is refused", () => {
  withResolver(resolve => {
    assert.throws(() => twice(resolve, { $echo: [1] }), /\$echo needs a `need`/);
    assert.throws(() => twice(resolve, { $echo: [1], need: { $var: "missing" } }), /\$echo needs a `need`/);
  });
});

test("a missing value takes its default, as does one resolving to nothing", () => {
  withResolver(resolve => {
    assert.equal(twice(resolve, { $echo: [1], need: true }).mode, "x");
    assert.equal(twice(resolve, { $echo: [1], need: true, mode: { $var: "missing" } }).mode, "x");
    assert.throws(() => twice(resolve, { $echo: [1], need: true, mode: "z" }), /\$echo: "mode" must be one of "x", "y", got "z"/);
  });
});

test("a sibling a variant declares is given only under that variant, and its rules apply there", () => {
  withResolver(resolve => {
    assert.throws(() => twice(resolve, { $echo: [1], need: true, extra: 1 }), /\$echo: "extra" applies only with "mode": "y"/);
    assert.throws(() => twice(resolve, { $echo: [1], need: true, mode: "y" }), /\$echo needs an `extra` with "mode": "y"/);
    assert.equal(twice(resolve, { $echo: [1], need: true, mode: { $var: "m" }, extra: "2" }, { m: "y" }).extra, 2);
    assert.throws(() => twice(resolve, { $echo: [1], need: true, mode: { $var: "m" }, extra: 2 }, { m: "x" }), /\$echo: "extra" applies only with "mode": "y"/);
  });
});

test("a lazy value is handed over as written, never resolved", () => {
  withResolver(resolve => {
    assert.deepEqual(twice(resolve, { $echo: [1], need: true, later: { $var: "x" } }, { x: "resolved" }).later, { $var: "x" });
  });
});

test("a lazy value left out takes its default, as written", () => {
  withResolver(resolve => {
    assert.deepEqual(twice(resolve, { $hold: true }, { x: "resolved" }).run, { $var: "x" });
  });
});

test("an undeclared value is resolved and handed over as it is, and the global keys never are", () => {
  withResolver(resolve => {
    const context: Record<string, unknown> = { x: [1, "two"] };
    const out = twice(resolve, { $echo: [1], need: true, other: { $var: "x" }, $catch: [{ $var: "x" }], $as: "out" }, context);
    assert.deepEqual(out.other, [1, "two"]);
    assert.equal("$catch" in out, false);
    assert.equal("$as" in out, false);
    assert.equal(context.out, out);
  });
});

test("an undeclared value that waits is resolved before the method runs", async () => {
  await withResolver(async resolve => {
    const template = { $echo: [1], need: true, other: { $delay: "x" } };
    for (let run = 0; run < 2; run++) {
      const out = await resolve(template, {});
      assert.equal((out as Record<string, unknown>).other, "x");
    }
  });
});

test("every declared sibling is in the options, undefined when the step leaves it out", () => {
  withResolver(resolve => {
    const out = twice(resolve, { $echo: [1], need: true });
    assert.deepEqual(Object.keys(out).sort(), ["extra", "later", "list", "mode", "name", "need", "value"]);
    assert.equal(out.later, undefined);
  });
});

// Nothing (missing, or null where "null" is no type) is refused only where the
// value is required: else a sibling stays nothing, and the op's own value is its
// first type's empty value.
test("a slot of several types takes one of them as it is, and nothing only when it is not required", () => {
  withResolver(resolve => {
    const out = twice(resolve, { $either: "a", must: 1, may: { $var: "none" } });
    assert.deepEqual([out.value, out.must, out.may], ["a", 1, undefined]);
    assert.equal(twice(resolve, { $either: { $var: "none" }, must: 1 }).value, "");
    assert.equal(twice(resolve, { $either: null, must: 1 }).value, "");
    assert.equal(twice(resolve, { $either: "a", must: 1, may: null }).may, undefined);
    assert.throws(() => twice(resolve, { $either: "a", must: { $var: "none" } }), /\$either needs a `must`/);
    assert.throws(() => twice(resolve, { $either: "a", must: null }), /\$either needs a `must`/);
    assert.throws(() => twice(resolve, { $either: "a", must: [1] }), /\$either: "must" expects a string or a number, got an array/);
  });
});

test("an operand given nothing reads as its type's empty value, unless it is required", () => {
  const resolve = createResolver(coreNodes());
  const nothing = [{ $var: "none" }, null];
  for (const v of nothing) {
    assert.equal(resolve({ $gt: [v, 18] }, {}), false);
    assert.equal(resolve({ $substring: [v, 0, 1] }, {}), "");
    assert.equal(resolve({ $includes: [v, "x"] }, {}), false);
    assert.equal(resolve({ $join: v }, {}), "");
    assert.deepEqual(resolve({ $split: [v, ","] }, {}), [""]);
    assert.equal(resolve({ $numberFormat: v }, {}), "0");
    assert.equal(resolve({ $match: [v, "a"] }, {}), null);
  }
  // A target an op edits in place must be there.
  assert.throws(() => resolve({ $push: [null, 1] }, {}), /\$push: operand 1 expects an array, got null/);
  assert.deepEqual(resolve({ $pick: [{ $var: "none" }, ["a"]] }, {}), {});
  // An operand past a tuple's least stays nothing.
  assert.equal(resolve({ $substring: ["abc", 1, null] }, {}), "bc");
  resolve.destroy();
});

test("a text, number or flag of none of a slot's types becomes the first of them that takes it", () => {
  withResolver(resolve => {
    assert.equal(twice(resolve, { $either: "a", must: true }).must, "true");
    assert.equal(twice(resolve, { $either: "a", must: 1, points: { $var: "slider" } }, { slider: "1.5" }).points, 1.5);
    assert.deepEqual(twice(resolve, { $either: "a", must: 1, points: [{ time: 0 }] }).points, [{ time: 0 }]);
    assert.throws(() => twice(resolve, { $either: "a", must: 1, points: "fast" }), /\$either: "points" expects a number or an array, got "fast"/);
    assert.equal(twice(resolve, { $either: "a", must: 1, points: null }).points, undefined);
  });
});

test("on a slot of several types, an enum limits only the types it has values of", () => {
  withResolver(resolve => {
    assert.equal(twice(resolve, { $either: "a", must: 1, tls: true }).tls, true);
    assert.deepEqual(twice(resolve, { $either: "a", must: 1, tls: { ca: "x" } }).tls, { ca: "x" });
    assert.equal(twice(resolve, { $either: "a", must: 1, tls: "require" }).tls, "require");
    assert.throws(() => twice(resolve, { $either: "a", must: 1, tls: "maybe" }), /\$either: "tls" must be one of "require", "disable", got "maybe"/);
  });
});

test("a sibling variants declare differently takes what any of them takes, and is required only under those that require it", () => {
  withResolver(resolve => {
    assert.equal(twice(resolve, { $kind: "wave", shape: "sine" }).shape, "sine");
    assert.equal(twice(resolve, { $kind: "filter", shape: "highpass" }).shape, "highpass");
    assert.equal(twice(resolve, { $kind: "filter" }).shape, undefined);
    assert.throws(() => twice(resolve, { $kind: "wave" }), /\$kind needs a `shape` with "\$kind": "wave"/);
    assert.throws(() => twice(resolve, { $kind: "wave", shape: "round" }), /\$kind: "shape" must be one of "sine", "square", "lowpass", "highpass", got "round"/);
  });
});

test("a sibling a presence-selected variant requires is required only when the step writes that variant", () => {
  withResolver(resolve => {
    assert.equal(twice(resolve, { $kind: "plain", url: "x" }).url, "x");
    assert.throws(() => twice(resolve, { $kind: "plain", host: "h" }), /\$kind needs a `db` with `host`/);
    assert.throws(() => twice(resolve, { $kind: "plain", host: "h", db: { $var: "none" } }), /\$kind needs a `db` with `host`/);
    const out = twice(resolve, { $kind: "plain", host: "h", db: "d", port: "5432" });
    assert.deepEqual([out.db, out.port], ["d", 5432]);
  });
});

test("a pattern is checked, and the failure says what the slot takes", () => {
  withResolver(resolve => {
    assert.throws(() => twice(resolve, { $echo: [1], need: true, name: "A" }), /\$echo: "name" "A" is not valid\. It must match \^\[a-z\]\+\$/);
  });
});

test("a value that waits is resolved before the method runs", async () => {
  await withResolver(async resolve => {
    const template = { $echo: [{ $delay: "7" }], need: true };
    for (let run = 0; run < 2; run++) {
      const out = await resolve(template, {});
      assert.deepEqual((out as Record<string, unknown>).value, [7, undefined]);
    }
  });
});

test("a value refused reaches the step's $catch", () => {
  withResolver(resolve => {
    assert.equal(twice(resolve, { $echo: [], need: true, $catch: { $var: "error.message" } }), "$echo takes 1 to 2 operands, got 0");
  });
});

test("validate all: a result its schema does not allow is refused, and so is an array item", () => {
  withResolver(resolve => {
    assert.throws(() => twice(resolve, { $wrong: true }), /\$wrong returned "nope", but its schema says number/);
    assert.throws(() => twice(resolve, { $echo: [1], need: true, list: [1, "a"] }), /\$echo: "list" holds "a", where its items are number/);
  }, "all");
  withResolver(resolve => {
    assert.equal(twice(resolve, { $wrong: true }), "nope");
    assert.deepEqual(twice(resolve, { $echo: [1], need: true, list: [1, "a"] }).list, [1, "a"]);
  });
});
