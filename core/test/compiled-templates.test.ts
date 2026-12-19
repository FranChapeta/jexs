import { test } from "node:test";
import assert from "node:assert/strict";
import { createResolver, coreNodes, Node, type Context, type Run, type StepCompiler } from "../src/index.js";

// Every run compiles its template; the second time the same object runs, what
// it compiles to is kept, then run from there on. Each test runs its template
// twice, so the second run is the kept one.

function twice(template: unknown, context: () => Record<string, unknown>): [unknown, unknown] {
  const resolve = createResolver(coreNodes());
  try {
    return [resolve(template, context()), resolve(template, context())];
  } finally {
    resolve.destroy();
  }
}

test("a compiled template gives what the read one gives", () => {
  const template = { a: { $gt: [{ $var: "n" }, 3] }, b: { $upper: { $var: "s" } }, c: [1, { $var: "n" }], d: { x: { $var: "s" } } };
  const [first, second] = twice(template, () => ({ n: 5, s: "hi" }));
  assert.deepEqual(first, { a: true, b: "HI", c: [1, 5], d: { x: "hi" } });
  assert.deepEqual(second, first);
});

test("a compiled template makes new containers on every run", () => {
  const resolve = createResolver(coreNodes());
  try {
    const template = { list: [1, 2], obj: { x: 1 } };
    resolve(template, {});
    const a = resolve(template, {}) as Record<string, unknown[]>;
    const b = resolve(template, {}) as Record<string, unknown[]>;
    assert.notEqual(a.list, b.list);
    a.list.push(3);
    assert.deepEqual(b.list, [1, 2]);
    assert.notEqual(a.obj, b.obj);
  } finally {
    resolve.destroy();
  }
});

test("a compiled branch runs only its side", () => {
  const ctx = () => ({ n: 0, hits: 0 });
  const template = [{ $if: { $var: "n" }, then: { $setVars: { hits: 1 } }, else: { $setVars: { hits: 2 } } }, { $var: "hits" }];
  const [first, second] = twice(template, ctx);
  assert.equal(first, 2);
  assert.equal(second, 2);
});

test("a compiled step stores its result under a plain $as, and a $catch step still catches", () => {
  const out: Record<string, unknown>[] = [];
  const [first, second] = twice(
    [{ $upper: "a", $as: "x" }, { $gt: [1], $catch: { $var: "error.message" } }],
    () => { const c = {}; out.push(c); return c; },
  );
  assert.equal(first, "$gt takes 2 operands, got 1");
  assert.equal(second, first);
  assert.deepEqual(out.map(c => c.x), ["A", "A"]);
});

test("a compiled step waits for a value that waits, and takes an undeclared key", async () => {
  const resolve = createResolver(coreNodes());
  try {
    const waits = { $concat: [{ $var: "p" }, "!"], note: { $var: "p" } };
    assert.equal(await resolve(waits, { p: Promise.resolve("x") }), "x!");
    assert.equal(await resolve(waits, { p: Promise.resolve("y") }), "y!");
  } finally {
    resolve.destroy();
  }
});

test("steps an op runs itself are kept compiled with it", () => {
  const [first, second] = twice(
    { $map: { $var: "items" }, do: { $multiply: [{ $var: "item" }, 2] } },
    () => ({ items: [1, 2, 3] }),
  );
  assert.deepEqual(first, [2, 4, 6]);
  assert.deepEqual(second, first);
});

test("a compiled step still honours $runVar's allow", () => {
  const resolve = createResolver(coreNodes());
  try {
    const page = { $upper: "a" };
    assert.throws(() => resolve({ $runVar: "page", allow: ["lower"] }, { page }), /"\$upper" is not allowed here/);
    assert.equal(resolve({ $runVar: "page" }, { page }), "A");
    assert.equal(resolve({ $runVar: "page" }, { page }), "A");
    assert.throws(() => resolve({ $runVar: "page", allow: ["lower"] }, { page }), /"\$upper" is not allowed here/);
  } finally {
    resolve.destroy();
  }
});

test("a step naming two ops is refused on every run", () => {
  const resolve = createResolver(coreNodes());
  try {
    const template = { $upper: "a", $lower: "b" };
    assert.throws(() => resolve(template, {}), /names both "\$upper" and "\$lower"/);
    assert.throws(() => resolve(template, {}), /names both "\$upper" and "\$lower"/);
    assert.throws(() => resolve(template, {}), /names both "\$upper" and "\$lower"/);
  } finally {
    resolve.destroy();
  }
});

test("a template edited through a dot path, as an editor edits the page it previews, compiles anew", () => {
  const resolve = createResolver(coreNodes());
  try {
    const ctx = { doc: { content: [{ $upper: { $var: "name" } }] }, other: "x" };
    const preview = () => resolve({ $runVar: "doc.content.0", params: { name: "ada" } }, ctx);
    // Run twice, so what the node compiled to is kept when it is edited.
    preview();
    assert.equal(preview(), "ADA");
    resolve({ $as: "doc.content.0.$upper", $var: "other" }, ctx);
    assert.equal(preview(), "X");
    assert.equal(Object.isFrozen(ctx.doc.content[0]), false);
  } finally {
    resolve.destroy();
  }
});

test("a template an op edits in place through a $var path compiles anew", () => {
  const resolve = createResolver(coreNodes());
  try {
    const ctx = { routines: { greet: [{ $concat: ["Hi"] }] }, bye: { $concat: ["Bye"] }, bang: { $lower: "!" } };
    // Run twice before each edit, so what the routine compiled to is kept when it is edited.
    const run = () => { resolve({ $runVar: "routines.greet" }, ctx); return resolve({ $runVar: "routines.greet" }, ctx); };
    assert.equal(run(), "Hi");
    // A step deep inside the routine, where its list was data: only the path
    // says the routine holds what changed, and only compiling anew runs the step.
    resolve({ $push: [{ $var: "routines.greet.0.$concat" }, { $var: "bang" }] }, ctx);
    assert.equal(run(), "Hi!");
    resolve({ $push: [{ $var: "routines.greet" }, { $var: "bye" }] }, ctx);
    assert.equal(run(), "Bye");
    resolve({ $pop: { $var: { $concat: ["routines", ".greet"] } } }, ctx);
    assert.equal(run(), "Hi!");
  } finally {
    resolve.destroy();
  }
});

test("a template an op edits in place however it reaches it compiles anew, and clone leaves it as it is", () => {
  const resolve = createResolver(coreNodes());
  try {
    const ctx = { greet: [{ $concat: ["Hi"] }], bye: { $concat: ["Bye"] }, again: { $concat: ["Again"] } };
    // Run twice before each edit, so what the routine compiled to is kept when it is edited.
    const run = () => { resolve({ $runVar: "greet" }, ctx); return resolve({ $runVar: "greet" }, ctx); };
    assert.equal(run(), "Hi");
    resolve({ $push: [{ $coalesce: [{ $var: "greet" }, []] }, { $var: "bye" }] }, ctx);
    assert.equal(run(), "Bye");
    resolve({ $push: [{ $var: "greet" }, { $var: "again" }], clone: true }, ctx);
    assert.equal(run(), "Bye");
  } finally {
    resolve.destroy();
  }
});

test("a template run once keeps nothing; run again, it compiles anew, and is kept from then on", () => {
  const resolve = createResolver(coreNodes());
  try {
    const template: Record<string, unknown> = { $upper: "a" };
    assert.equal(resolve(template, {}), "A");
    template.$upper = "b";
    assert.equal(resolve(template, {}), "B");
    template.$upper = "c";
    assert.equal(resolve(template, {}), "B");
  } finally {
    resolve.destroy();
  }
});

test("a template edited from JavaScript compiles anew once the resolver forgets it", () => {
  const resolve = createResolver(coreNodes());
  try {
    const template: Record<string, unknown> = { $upper: "a" };
    assert.equal(resolve(template, {}), "A");
    assert.equal(resolve(template, {}), "A");
    template.$upper = "b";
    resolve.forget(template);
    assert.equal(resolve(template, {}), "B");
  } finally {
    resolve.destroy();
  }
});

test("without keeping compiled forms, a template is compiled anew on every run and never frozen", () => {
  const resolve = createResolver(coreNodes(), { compile: false });
  try {
    const template: Record<string, unknown> = { $upper: "a" };
    resolve(template, {});
    resolve(template, {});
    template.$upper = "b";
    assert.equal(resolve(template, {}), "B");
  } finally {
    resolve.destroy();
  }
});

class ProbeNode extends Node {
  static schema = {
    twice: {
      compile: true as const,
      type: "number" as const,
      siblings: {
        then: { required: true, lazy: true },
        label: { type: "string" as const, default: "n" },
      },
    },
    keep: { markdownDescription: "Hands back the scope it ran in." },
    later: { markdownDescription: "Reads `item` from its scope once a turn has passed." },
  };

  twice(c: StepCompiler): Run {
    const read = c.slots(["$twice", "label"]);
    const then = c.steps(c.step.then);
    return {
      run: context => {
        const values = read.run(context);
        if (values instanceof Promise) throw new Error("not in this test");
        const [n, label] = values;
        return { [String(label)]: Number(n) * 2, then: then.run(context) };
      },
    };
  }

  keep(_v: unknown, _o: unknown, context: Context): Context { return context; }

  later(_v: unknown, _o: unknown, context: Context): Promise<unknown> {
    return Promise.resolve().then(() => context.item);
  }
}

/** Ops that say they never write or keep their scope, though each does. */
class PureProbeNode extends Node {
  static schema = {
    later: { ...ProbeNode.schema.later, pure: true as const },
    write: { markdownDescription: "Writes `seen` to its scope.", pure: true as const },
  };
  /** A result that reads `item` from the scope whenever it is read, long after the round. */
  later(_v: unknown, _o: unknown, context: Context): Promise<unknown> {
    return Promise.resolve({ get item() { return context.item; } });
  }
  write(_v: unknown, _o: unknown, context: Context): null {
    context.seen = true;
    return null;
  }
}

test("an op that compiles itself is handed its values coerced, its defaults, and its lazy keys compiled", () => {
  const resolve = createResolver([...coreNodes(), new ProbeNode()]);
  try {
    const template = { $twice: { $var: "n" }, then: [{ $upper: "a", $as: "x" }, { $var: "x" }] };
    assert.deepEqual(resolve(template, { n: "4" }), { n: 8, then: "A" });
    assert.deepEqual(resolve(template, { n: "4" }), { n: 8, then: "A" });
    assert.throws(() => resolve({ $twice: 1 }, {}), /\$twice needs/);
  } finally {
    resolve.destroy();
  }
});

test("a step that fails to compile fails only when it runs", () => {
  const [first, second] = twice({ $if: false, then: { $gt: [1] }, else: "ok" }, () => ({}));
  assert.equal(first, "ok");
  assert.equal(second, "ok");
});

test("a loop's items each get their own scope when its body writes or keeps one", () => {
  const writes = { $map: [1, 2], do: [{ $var: "seen", $as: "prev" }, { $var: "item", $as: "seen" }, { $var: "prev" }] };
  const [first, second] = twice(writes, () => ({}));
  assert.deepEqual(first, [undefined, undefined]);
  assert.deepEqual(second, first);

  const resolve = createResolver([...coreNodes(), new ProbeNode()]);
  try {
    const keeps = { $map: [1, 2, 3], do: { $keep: true } };
    for (let run = 0; run < 2; run++) {
      const scopes = resolve(keeps, {}) as Context[];
      assert.deepEqual(scopes.map(s => s.item), [1, 2, 3]);
      assert.equal(new Set(scopes).size, 3);
    }
  } finally {
    resolve.destroy();
  }
});

test("a loop whose body only reads shares one scope, until a round waits", async () => {
  const [first, second] = twice({ $map: [1, 2, 3], do: { $add: [{ $var: "item" }, { $var: "index" }] } }, () => ({}));
  assert.deepEqual(first, [1, 3, 5]);
  assert.deepEqual(second, first);

  const resolve = createResolver([...coreNodes(), new PureProbeNode()]);
  try {
    const template = { $map: [1, 2, 3], do: { $later: true } };
    for (let run = 0; run < 2; run++) {
      const results = await resolve(template, {}) as { item: unknown }[];
      assert.deepEqual(results.map(r => r.item), [1, 2, 3]);
    }
  } finally {
    resolve.destroy();
  }
});

test("with outputs checked, a pure op that writes its scope or keeps it fails", async () => {
  const resolve = createResolver([...coreNodes(), new PureProbeNode()], { validate: "all" });
  try {
    assert.throws(() => resolve({ $write: true }, {}), /\$write is marked pure, but writes "seen" to its scope/);
    const kept = await resolve({ $later: true }, { item: 1 }) as { item: unknown };
    assert.throws(() => kept.item, /revoked/);
  } finally {
    resolve.destroy();
  }
});

test("every pure op's examples run without writing or keeping their scope", async () => {
  const nodes = coreNodes();
  const resolve = createResolver(nodes, { validate: "all" });
  try {
    let ran = 0;
    for (const node of nodes) {
      const { schema } = node.constructor as typeof Node;
      for (const [op, method] of Object.entries(schema)) {
        if (method.pure !== true || method.compile === true) continue;
        for (const example of method.examples ?? []) {
          if (typeof example !== "string") continue;
          ran++;
          try {
            await resolve(JSON.parse(example), {});
          } catch (error) {
            // An example reads variables this empty scope lacks, so it may fail;
            // only a write or a kept scope is what this looks for.
            assert.doesNotMatch(String(error), /is marked pure|revoked/, `$${op}: ${example}`);
          }
        }
      }
    }
    assert.ok(ran > 100, `only ${ran} examples ran`);
  } finally {
    resolve.destroy();
  }
});

/** An op that changes the array it is handed, though its schema does not say so. */
class SneakyNode extends Node {
  static schema = { stamp: { type: "array" as const, markdownDescription: "Appends 1 to the array it is handed." } };
  stamp(list: unknown[]): unknown[] {
    list.push(1);
    return list;
  }
}

test("with outputs checked, an op not marked edits that changes what it is handed fails", () => {
  const resolve = createResolver([...coreNodes(), new SneakyNode()], { validate: "all" });
  try {
    assert.throws(() => resolve({ $stamp: { $var: "list" } }, { list: [] }), /\$stamp changed a value it was handed in place, but its schema does not mark it `edits`/);
    assert.deepEqual(resolve({ $push: [{ $var: "list" }, 2] }, { list: [1] }), [1, 2]);
  } finally {
    resolve.destroy();
  }
});

test("no op's examples change what they are handed unless the op is marked edits", async () => {
  const nodes = coreNodes();
  const resolve = createResolver(nodes, { validate: "all" });
  try {
    let ran = 0;
    for (const node of nodes) {
      const { schema } = node.constructor as typeof Node;
      for (const [op, method] of Object.entries(schema)) {
        if (method.compile === true) continue;
        for (const example of method.examples ?? []) {
          if (typeof example !== "string") continue;
          ran++;
          try {
            await resolve(JSON.parse(example), {});
          } catch (error) {
            // An example reads variables this empty scope lacks, so it may fail;
            // only an unmarked edit is what this looks for.
            assert.doesNotMatch(String(error), /does not mark it `edits`/, `$${op}: ${example}`);
          }
        }
      }
    }
    assert.ok(ran > 150, `only ${ran} examples ran`);
  } finally {
    resolve.destroy();
  }
});

/** An op counting how many times a step of it compiles. */
class CountingNode extends Node {
  static schema = { counted: { compile: true as const, markdownDescription: "Gives 1, and counts its compiles." } };
  compiles = 0;
  counted(): Run {
    this.compiles++;
    return { run: () => 1 };
  }
}

test("a branch at a template's top level compiles only when it first runs; in a loop's body, at once", () => {
  const counting = new CountingNode();
  const resolve = createResolver([...coreNodes(), counting]);
  try {
    const never = { $if: false, then: [{ $counted: true }], else: "no" };
    for (let run = 0; run < 3; run++) assert.equal(resolve(never, {}), "no");
    assert.equal(counting.compiles, 0);

    const taken = { $if: true, then: [{ $counted: true }] };
    for (let run = 0; run < 3; run++) assert.equal(resolve(taken, {}), 1);
    // Compiled on the first run, and again on the second, which keeps it.
    assert.equal(counting.compiles, 2);

    // A loop reads whether its body keeps its scope, so its body compiles whole.
    counting.compiles = 0;
    resolve({ $map: [1], do: { $if: false, then: [{ $counted: true }] } }, {});
    assert.equal(counting.compiles, 1);
  } finally {
    resolve.destroy();
  }
});

test("data a template writes with $setVars stays the steps' own to change after the template compiles", () => {
  const resolve = createResolver(coreNodes());
  try {
    const template = [{ $setVars: { list: [1] }, data: true }, { $push: [{ $var: "list" }, 2] }];
    assert.deepEqual(resolve(template, {}), [1, 2]);
    assert.deepEqual(resolve(template, {}), [1, 2]);
    assert.deepEqual(resolve(template, {}), [1, 2]);
  } finally {
    resolve.destroy();
  }
});
