import { test } from "node:test";
import assert from "node:assert/strict";
import { createResolver, coreNodes, childContext, Node } from "../src/index.js";

// How `$setVars` and `$as` write variables. Each template runs three times, so
// the later runs are of what it was compiled to and kept as.

class ProbeNode extends Node {
  static schema = {
    later: { markdownDescription: "Its value, a moment later." },
    laterFail: { markdownDescription: "Rejects a moment later." },
    note: { markdownDescription: "Records its value, and returns it." },
  };
  readonly noted: unknown[] = [];
  async later(value: unknown): Promise<unknown> {
    await new Promise(done => setTimeout(done, 1));
    return value;
  }
  async laterFail(message: unknown): Promise<never> {
    await new Promise(done => setTimeout(done, 1));
    throw new Error(String(message));
  }
  note(value: unknown): unknown {
    this.noted.push(value);
    return value;
  }
}

const probe = new ProbeNode();
const resolve = createResolver([...coreNodes(), probe]);

type Vars = Record<string, unknown>;

/** The variables alone, without what the runtime keeps under symbols. */
const named = (ctx: Vars): Vars => Object.fromEntries(Object.entries(ctx));

async function thrice(template: unknown, check: (run: () => unknown, ctx: Vars) => unknown, make: () => Vars = () => ({})): Promise<void> {
  for (let i = 0; i < 3; i++) {
    const ctx = make();
    probe.noted.length = 0;
    await check(() => resolve(template, ctx), ctx);
  }
}

test("$setVars writes in order, so a later value reads an earlier one, and gives null at once", () =>
  thrice({ $setVars: { a: 1, b: { $add: [{ $var: "a" }, 1] }, "c.d": { $var: "b" }, e: { $var: "c.d" } } }, (run, ctx) => {
    assert.equal(run(), null);
    assert.deepEqual(named(ctx), { a: 1, b: 2, c: { d: 2 }, e: 2 });
  }));

test("a value that arrives later holds back the ones after it", () =>
  thrice({ $setVars: { a: 1, b: { $later: { $var: "a" } }, c: { $add: [{ $var: "b" }, 1] }, "d.e": { $later: { $var: "c" } }, f: { $var: "d.e" } } }, async (run, ctx) => {
    const pending = run();
    assert.ok(pending instanceof Promise);
    assert.deepEqual(named(ctx), { a: 1 });
    assert.equal(await pending, null);
    assert.deepEqual(named(ctx), { a: 1, b: 1, c: 2, d: { e: 2 }, f: 2 });
  }));

test("a value that rejects leaves the earlier names written and the later ones not run", () =>
  thrice({ $setVars: { a: 1, b: { $laterFail: "no" }, c: { $note: 3 } } }, async (run, ctx) => {
    await assert.rejects(async () => run(), /^Error: no$/);
    assert.deepEqual(named(ctx), { a: 1 });
    assert.deepEqual(probe.noted, []);
  }));

for (const name of ["__proto__.x", "a.constructor.x", "prototype"]) {
  test(`a name through a prototype key (${name}) throws at its turn, its value run and the names before it written`, () =>
    thrice({ $setVars: { first: 1, [name]: { $note: 2 }, last: { $note: 3 } } }, (run, ctx) => {
      assert.throws(run, /names the prototype, not a variable/);
      assert.deepEqual(named(ctx), { first: 1 });
      assert.deepEqual(probe.noted, [2]);
    }));
}

test("a name through a prototype key throws from $as and with $bubble, once the step has run", async () => {
  for (const extra of [{}, { $bubble: true }]) {
    await thrice({ $note: 1, $as: "a.__proto__.x", ...extra }, run => {
      assert.throws(run, /Cannot write "a\.__proto__\.x": "__proto__" names the prototype/);
      assert.deepEqual(probe.noted, [1]);
    });
    await thrice({ $setVars: { "__proto__.x": 1 }, ...extra }, run => { assert.throws(run, /names the prototype/); });
  }
  assert.equal(({} as Vars).x, undefined);
});

test("a failed write can be caught, and says which name or data is read-only", async () => {
  const make = (): Vars => {
    const ctx: Vars = { data: Object.freeze({ x: 1 }) };
    Object.defineProperty(ctx, "held", { value: 1, writable: false, enumerable: true });
    return ctx;
  };
  await thrice({ $setVars: { ok: 1, held: 2 } }, (run, ctx) => {
    assert.throws(run, /Cannot write "held": "held" is read-only/);
    assert.equal(ctx.ok, 1);
  }, make);
  await thrice({ $setVars: { "data.x": 2 } }, run => { assert.throws(run, /"data" is read-only data/); }, make);
  await thrice({ $note: 2, $as: "data.x" }, run => { assert.throws(run, /"data" is read-only data/); }, make);
  await thrice({ $setVars: { held: 2 }, $catch: { $var: "error.message" } }, run => {
    assert.match(String(run()), /"held" is read-only/);
  }, make);
});

test("a write lands in the scope it runs in, and with $bubble in the nearest above that has the name", async () => {
  for (const bubble of [undefined, null, false, true]) {
    const extra = bubble === undefined ? {} : { $bubble: bubble };
    for (const template of [{ $setVars: { n: 2, "o.x": 2 }, ...extra }, [{ $note: 2, $as: "n", ...extra }, { $note: 2, $as: "o.x", ...extra }]]) {
      for (let i = 0; i < 3; i++) {
        const top: Vars = { n: 0 };
        const middle = childContext(top, { n: 1, o: { x: 1 } });
        const inner = childContext(middle);
        resolve(template, inner);
        assert.equal(top.n, 0);
        assert.equal(middle.n, bubble === true ? 2 : 1);
        assert.equal(Object.hasOwn(inner, "n"), bubble !== true);
        // The path's object is shared either way.
        assert.deepEqual(middle.o, { x: 2 });
        assert.equal(Object.hasOwn(inner, "o"), false);
      }
    }
  }
});

test("data and readonly written as false write as if left out", () =>
  thrice({ $setVars: { a: { $add: [1, 1] }, b: { x: 1 } }, data: false, readonly: false, $bubble: false }, (run, ctx) => {
    run();
    assert.deepEqual(named(ctx), { a: 2, b: { x: 1 } });
    assert.equal(Object.isFrozen(ctx.b), false);
  }));

test("readonly freezes each value as it is written, one that arrives later and a bubbled one too", async () => {
  for (const extra of [{}, { $bubble: true }]) {
    await thrice({ $setVars: { a: { x: [1] }, "b.c": { $later: { y: [2] } }, d: { z: [3] } }, readonly: true, ...extra }, async (run, ctx) => {
      await run();
      assert.deepEqual(named(ctx), { a: { x: [1] }, b: { c: { y: [2] } }, d: { z: [3] } });
      const { a, b, d } = ctx as { a: { x: unknown }; b: { c: { y: unknown } }; d: { z: unknown } };
      for (const held of [a, a.x, b.c, b.c.y, d, d.z]) assert.ok(Object.isFrozen(held));
      assert.equal(Object.isFrozen(b), false);
    });
  }
});

test("a template changed through a dot-path runs as changed, by $setVars or $as, bubbled or not", () => {
  for (const extra of [{}, { $bubble: true }]) {
    for (const edit of [{ $setVars: { "card.content.text": "new" }, ...extra }, { $concat: ["new"], $as: "card.content.text", ...extra }]) {
      const ctx: Vars = { card: { content: { text: "old", up: { $upper: "a" } } } };
      const inner = childContext(ctx);
      const text = (): unknown => (resolve(ctx.card, ctx) as { content: { text: string } }).content.text;
      for (let i = 0; i < 3; i++) assert.equal(text(), "old");
      resolve(edit, inner);
      assert.equal(text(), "new");
    }
  }
});
