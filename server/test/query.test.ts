import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createResolver, coreNodes } from "@jexs/core";
import type { Knex } from "knex";
import { serverNodes } from "../src/index.js";
import { DatabaseNode } from "../src/nodes/Database.js";
import { DatabaseTableNode } from "../src/nodes/DatabaseTable.js";

// The registry is the resolver's own, so lookups go through a context attached to it.
const registry = {};
const resolve = createResolver([...coreNodes(), ...serverNodes({ root: "." })], { context: registry });
// A file, not `:memory:`: each pooled connection would open its own empty in-memory database.
const dir = await fs.mkdtemp(path.join(os.tmpdir(), "jexs-query-"));
const conn = { connection: "query-test" };

after(async () => {
  await resolve({ $database: "close", connection: "query-test" }, {});
  resolve.destroy();
  await fs.rm(dir, { recursive: true, force: true });
});

test("a query step runs end to end against sqlite", async () => {
  const context = {};
  await resolve({ $database: "connect", connection: "query-test", type: "sqlite", filename: path.join(dir, "test.db") }, context);
  await resolve({ $tableSync: {
    table: "people",
    properties: {
      id: { type: "integer", primaryKey: true, autoIncrement: true },
      name: { type: "string" },
      email: { type: "string" },
    },
  }, ...conn }, context);
  await resolve({ $queryInsert: "people", ...conn, data: [{ name: "Ada", email: "ada@x" }, { name: "Grace", email: "grace@x" }] }, context);

  const rows = await resolve({ $querySelect: "people", ...conn, orderBy: { name: "asc" } }, context);
  assert.deepEqual((rows as Array<{ name: string }>).map(r => r.name), ["Ada", "Grace"]);
  assert.equal(await resolve({ $queryCount: "people", ...conn }, context), 2);

  // Column names and `where` operators are plain data, even when they share a name with an op.
  const grace = await resolve({ $querySelect: "people", ...conn, first: true,
    where: { email: "grace@x", id: { gt: 0, in: [1, 2] } } }, context);
  assert.equal((grace as { name: string }).name, "Grace");

  // Expressions resolve at any depth of a clause, operator objects and `or` lists included.
  const ada = await resolve({ $querySelect: "people", ...conn, first: true,
    where: { or: [{ email: { $var: "who" } }, { id: { lt: { $var: "min" } } }] } }, { who: "ada@x", min: 0 });
  assert.equal((ada as { name: string }).name, "Ada");

  // The table is the op's value, and may come from an expression.
  assert.equal(await resolve({ $queryCount: { $var: "table" }, ...conn }, { table: "people" }), 2);
  await assert.rejects(async () => resolve({ $queryCount: [5], ...conn }, {}), /\$queryCount: its value expects a string, got an array/);
});

test("a boolean column takes and gives booleans, whatever the database stores", async () => {
  await resolve({ $tableSync: {
    table: "flags",
    properties: { id: { type: "integer", primaryKey: true, autoIncrement: true }, on: { type: "boolean" }, label: { type: "string" } },
  }, ...conn }, {});
  await resolve({ $queryInsert: "flags", ...conn, data: [{ on: true, label: "a" }, { on: "1", label: "b" }, { on: 0, label: "c" }, { on: "false", label: "d" }] }, {});

  const rows = await resolve({ $querySelect: "flags", ...conn, orderBy: { id: "asc" } }, {}) as Array<{ on: unknown }>;
  assert.deepEqual(rows.map(r => r.on), [true, true, false, false]);
  const first = await resolve({ $querySelect: "flags", ...conn, first: true, where: { label: "c" } }, {}) as { on: unknown };
  assert.equal(first.on, false);
  assert.equal(await resolve({ $queryCount: "flags", ...conn, where: { on: true } }, {}), 2);

  await resolve({ $queryUpdate: "flags", ...conn, where: { label: "c" }, data: { on: "on" } }, {});
  const updated = await resolve({ $querySelect: "flags", ...conn, first: true, where: { label: "c" } }, {}) as { on: unknown };
  assert.equal(updated.on, true);
});

test("null is written as NULL where the column takes it, and refused where it does not", async () => {
  await resolve({ $tableSync: {
    table: "nullables",
    properties: {
      id: { type: "integer", primaryKey: true, autoIncrement: true },
      text: { type: ["string", "null"] },
      count: { type: ["integer", "null"] },
      title: { type: "string" },
    },
  }, ...conn }, {});
  await resolve({ $queryInsert: "nullables", ...conn, data: { text: "a", count: 2, title: "t" } }, {});
  await resolve({ $queryUpdate: "nullables", ...conn, where: { title: "t" }, data: { text: null, count: null } }, {});
  const row = await resolve({ $querySelect: "nullables", ...conn, first: true }, {}) as { text: unknown; count: unknown };
  assert.equal(row.text, null);
  assert.equal(row.count, null);
  assert.equal(await resolve({ $queryCount: "nullables", ...conn, where: { text: null } }, {}), 1);

  await assert.rejects(resolve({ $queryUpdate: "nullables", ...conn, where: { title: "t" }, data: { title: null } }, {}), /Validation failed for "nullables"/);
});

test("a write keeps only the table's own columns: constructor and __proto__ in the data are not columns", async () => {
  await resolve({ $tableSync: {
    table: "plain",
    properties: { id: { type: "integer", primaryKey: true, autoIncrement: true }, name: { type: "string" } },
  }, ...conn }, {});
  const row = JSON.parse('{"name": "a", "constructor": "x", "__proto__": {"name": "b", "admin": 1}}');
  await resolve({ $queryInsert: "plain", ...conn, data: { $var: "row" } }, { row });
  await resolve({ $queryUpdate: "plain", ...conn, where: { name: "a" }, data: { $var: "row" } }, { row });
  assert.deepEqual(await resolve({ $querySelect: "plain", ...conn, columns: ["name"] }, {}), [{ name: "a" }]);
});

test("every condition in a where applies: each operator on a column, and or/and beside other columns", async () => {
  const names = async (where: unknown) =>
    ((await resolve({ $querySelect: "people", ...conn, where, orderBy: { name: "asc" } }, {})) as Array<{ name: string }>)
      .map(r => r.name);

  assert.deepEqual(await names({ id: { gt: 0, lt: 2 } }), ["Ada"]);
  assert.deepEqual(await names({ id: { gte: 1, in: [2] } }), ["Grace"]);
  assert.deepEqual(await names({ name: { like: "%a%", neq: "Ada" } }), ["Grace"]);
  assert.deepEqual(await names({ name: "Grace", or: [{ id: 1 }, { id: 2 }] }), ["Grace"]);
  assert.deepEqual(await names({ and: [{ name: "Grace" }], or: [{ id: 1 }, { id: 2 }] }), ["Grace"]);
  assert.deepEqual(await names({ email: { isNull: false } }), ["Ada", "Grace"]);
  await assert.rejects(names({ id: { gtt: 1 } }), /id: unknown operator "gtt"/);
  await assert.rejects(names({ email: { isNotNull: true } }), /email: unknown operator "isNotNull"/);
  await assert.rejects(names({ email: { isNull: "false" } }), /email.isNull: expected true or false, got string/);
});

test("join puts a group's values in one string, with a separator of its own", async () => {
  const row = await resolve({ $querySelect: "people", ...conn, first: true, columns: {
    names: { join: ["name", "|"] }, emails: { join: ["email"] }, shout: { join: [{ upper: ["name"] }, "+"] },
  } }, {}) as { names: string; emails: string; shout: string };
  assert.deepEqual(row.names.split("|").sort(), ["Ada", "Grace"]);
  assert.deepEqual(row.emails.split(",").sort(), ["ada@x", "grace@x"]);
  assert.deepEqual(row.shout.split("+").sort(), ["ADA", "GRACE"]);
  await assert.rejects(resolve({ $querySelect: "people", ...conn, columns: { x: { join: ["name", 5] } } }, {}), /columns.x.join\[1\]: expected the separator, a string/);
});

test("columns select expressions over columns and aggregates of them, by alias", async () => {
  await resolve({ $tableSync: {
    table: "lines",
    properties: {
      id: { type: "integer", primaryKey: true, autoIncrement: true },
      cart: { type: "string" }, price: { type: "number" }, qty: { type: "integer" }, discount: { type: ["number", "null"] },
    },
  }, ...conn }, {});
  await resolve({ $tableSync: {
    table: "carts", properties: { name: { type: "string", primaryKey: true }, owner: { type: "string" } },
  }, ...conn }, {});
  await resolve({ $queryInsert: "carts", ...conn, data: [{ name: "a", owner: "Ada" }, { name: "b", owner: "Grace" }] }, {});
  await resolve({ $queryInsert: "lines", ...conn, data: [
    { cart: "a", price: 2.5, qty: 2, discount: 1 },
    { cart: "a", price: 4, qty: 1, discount: null },
    { cart: "b", price: 3, qty: 3, discount: null },
  ] }, {});

  // A row's own values, in the order written, and operands from steps: a number
  // is a value, a string names a column.
  const lines = await resolve({ $querySelect: "lines", ...conn, orderBy: { id: "asc" }, columns: {
    gross: { multiply: ["price", "qty"] },
    id: "id",
    net: { subtract: [{ multiply: ["price", "qty"] }, { coalesce: ["discount", 0] }] },
    taxed: { round: [{ multiply: [{ $var: "column" }, { $var: "rate" }] }, 1] },
  } }, { column: "price", rate: 1.21 }) as object[];
  assert.deepEqual(lines, [
    { gross: 5, id: 1, net: 4, taxed: 3 },
    { gross: 4, id: 2, net: 4, taxed: 4.8 },
    { gross: 9, id: 3, net: 9, taxed: 3.6 },
  ]);
  assert.deepEqual(Object.keys(lines[0]), ["gross", "id", "net", "taxed"]);

  // Aggregates per group across a join, of columns and of expressions.
  const carts = await resolve({ $querySelect: "lines", ...conn,
    innerJoin: [{ table: "carts", on: { "lines.cart": "carts.name" } }],
    groupBy: "carts.owner", orderBy: { owner: "asc" },
    columns: {
      owner: "carts.owner",
      revenue: { sum: [{ multiply: ["price", "qty"] }] }, items: { sum: ["qty"] },
      price: { avg: ["price"] }, cheapest: { min: ["price"] }, dearest: { max: ["price"] },
      lines: { count: ["*"] }, discounted: { count: ["discount"] }, qtys: { sumDistinct: ["qty"] },
      kinds: { countDistinct: ["qty"] }, typical: { avgDistinct: ["qty"] },
      spread: { subtract: [{ max: ["price"] }, { min: ["price"] }] },
    },
  }, {});
  assert.deepEqual(carts, [
    { owner: "Ada", revenue: 9, items: 3, price: 3.25, cheapest: 2.5, dearest: 4, lines: 2, discounted: 1, qtys: 3, kinds: 2, typical: 1.5, spread: 1.5 },
    { owner: "Grace", revenue: 9, items: 3, price: 3, cheapest: 3, dearest: 3, lines: 1, discounted: 0, qtys: 3, kinds: 1, typical: 3, spread: 0 },
  ]);

  // Functions of one value.
  const first = await resolve({ $querySelect: "lines", ...conn, where: { id: 1 }, first: true, columns: {
    down: { floor: ["price"] }, up: { ceil: ["price"] }, loud: { upper: ["cart"] }, quiet: { lower: [{ upper: ["cart"] }] },
  } }, {});
  assert.deepEqual(first, { down: 2, up: 3, loud: "A", quiet: "a" });
  assert.deepEqual(await resolve({ $querySelect: "lines", ...conn, columns: { n: { count: ["*"] } }, first: true }, {}), { n: 3 });

  const select = (columns: unknown) => resolve({ $querySelect: "lines", ...conn, columns }, {});
  await assert.rejects(select({ x: { power: ["price", 2] } }), /columns.x: expected a column name, a number, null, or one operator: add, subtract/);
  await assert.rejects(select({ id: "id", x: { add: ["price"] } }), /columns.x.add: expected 2 or more operands in an array/);
  await assert.rejects(select({ x: { abs: "price" } }), /columns.x.abs: expected 1 operands in an array/);
  await assert.rejects(select({ x: { sum: ["price", "qty"] } }), /columns.x.sum: expected 1 operands in an array/);
  await assert.rejects(select({ x: { round: ["price", 1.5] } }), /columns.x.round\[1\]: expected a whole number of digits/);
  await assert.rejects(select({ x: { sum: [{ add: ["price", true] }] } }), /columns.x.sum\[0\].add\[1\]: expected a column name/);
  await assert.rejects(select({ x: { constructor: [1, 2] } }), /columns.x: expected a column name/);
  await assert.rejects(select(["id", { x: "price" }]), /columns\[1\]: expected a column name; an expression goes in an object of columns by name/);
  await assert.rejects(select("price"), /columns: expected an array of column names, or an object of expressions by name/);
  // A column name stays a name: it is quoted, never written into the SQL.
  await assert.rejects(select({ x: "price); drop table lines; --" }), /no such column/);
  assert.equal(await resolve({ $queryCount: "lines", ...conn }, {}), 3);
  assert.equal(await resolve({ $queryCount: "lines", ...conn, distinct: true, columns: ["cart"] }, {}), 2);
  await assert.rejects(resolve({ $queryCount: "lines", ...conn, distinct: true, columns: { x: "price" } }, {}), /`distinct` counts a column by name, the first of a `columns` array/);
});

test("update needs a where, and an empty one reaches every row", async () => {
  await assert.rejects(async () => resolve({ $queryUpdate: "people", ...conn, data: { email: "x" } }, {}), /\$queryUpdate needs a `where`/);
  await assert.rejects(async () => resolve({ $queryDelete: "people", ...conn }, {}), /\$queryDelete needs a `where`/);
  assert.equal(await resolve({ $queryUpdate: "people", ...conn, where: {}, increment: { id: 0 } }, {}), 2);
});

test("validators authorize every row query in their `do`: their own first, then the table's", async () => {
  // `seen` is shared by reference with each validator's context, so their writes show here.
  const context = { seen: { global: "", table: "" } };
  const table = [{ $setVars: { "seen.table": { $concat: [{ $var: "operation" }, ":", { $var: "query.table" }] } } }];
  const rows = [
    { $setVars: { "seen.global": { $concat: [{ $var: "operation" }, ":", { $var: "schema.table" }] } } },
    { $if: { $eq: [{ $var: "operation" }, "delete"] }, then: { $error: 403, message: "no deletes" } },
    // Narrow every select on notes to one author, the way a row-level policy would.
    { $if: { $and: [{ $eq: [{ $var: "operation" }, "select"] }, { $eq: [{ $var: "query.table" }, "notes"] }] },
      then: { $setVars: { "query.where": { author: "ada" } } } },
  ];
  const validated =(step: unknown) => resolve({ $database: "validator", ...conn, rows, do: [step] }, context);

  // Structure is the app's own setup, so no validator runs for it.
  await resolve({ $tableCreate: {
    table: "notes", validator: table,
    properties: { id: { type: "integer", primaryKey: true, autoIncrement: true }, author: { type: "string" } },
  }, ...conn }, context);
  assert.deepEqual(DatabaseTableNode.get(registry, "notes")?.validator, table);

  await validated({ $queryInsert: "notes", ...conn, data: [{ author: "ada" }, { author: "bob" }] });
  assert.deepEqual(context.seen, { global: "insert:notes", table: "insert:notes" });

  const found = await validated({ $querySelect: "notes", ...conn });
  assert.deepEqual((found as Array<{ author: string }>).map(r => r.author), ["ada"]);
  assert.equal(await validated({ $queryCount: "notes", ...conn }), 1);
  await assert.rejects(validated({ $queryDelete: "notes", ...conn, where: { author: "bob" } }), /no deletes/);

  // Outside every validator, nothing checks a query, the table's own validator included.
  context.seen = { global: "", table: "" };
  assert.equal(await resolve({ $queryCount: "notes", ...conn }, context), 2);
  assert.deepEqual(context.seen, { global: "", table: "" });
});

// A validator runs in the scope its step ran in: `query` is the object that
// runs, a query of its own goes unchecked, nothing its `do` sets reaches it,
// and none of its writes reach either scope, not even with `$bubble`.
test("a validator reads the scope it ran in, never the checked step's, and writes neither", async () => {
  await resolve({ $tableCreate: { table: "drafts", properties: {
    id: { type: "integer", primaryKey: true, autoIncrement: true }, author: { type: "string" }, stamp: { type: "string" },
  } }, ...conn }, {});
  const context: Record<string, unknown> = { role: "editor" };
  await resolve({ $database: "validator", ...conn, rows: [
    { $if: { $eq: [{ $var: "operation" }, "insert"] }, then: { $setVars: { "query.data.stamp": { $var: "role" } } } },
    { $queryCount: "drafts", ...conn, $as: "existing" },
    { $concat: [{ $var: "operation" }, ":", { $var: "existing" }], $as: "lastCheck", $bubble: true },
  ], do: [
    { $setVars: { role: "admin" }, $bubble: true },
    // Inside a loop, so there is a scope between the query and the validator's that a bubble would reach.
    { $foreach: [1], do: [{ $concat: ["owner"], $as: "role" }, { $queryInsert: "drafts", ...conn, data: { author: "ada" } }] },
  ] }, context);
  assert.equal(context.role, "editor", "a `$bubble` in `do` stops before the validator's scope");
  assert.equal(context.lastCheck, undefined, "a validator writes nothing of its scope");
  assert.equal(context.existing, undefined);
  const row = await resolve({ $querySelect: "drafts", ...conn, first: true }, {});
  assert.deepEqual(row, { id: 1, author: "ada", stamp: "editor" });
});

test("a validator inside another adds its checks, and the outer one checks its queries", async () => {
  const context = { seen: [] as string[] };
  const outer = [
    { $push: [{ $var: "seen" }, { $concat: ["outer:", { $var: "query.table" }] }] },
    { $if: { $eq: [{ $var: "query.table" }, "secrets"] }, then: { $error: 403, message: "secret" } },
  ];
  const inner = [
    { $push: [{ $var: "seen" }, { $concat: ["inner:", { $var: "query.table" }] }] },
    { $if: { $eq: [{ $var: "operation" }, "delete"] }, then: { $error: 403, message: "no deletes" } },
    { $if: { $eq: [{ $var: "operation" }, "insert"] }, then: { $querySelect: "secrets", ...conn } },
  ];
  const nested = (step: unknown) => resolve({ $database: "validator", ...conn, rows: outer, do: [
    { $database: "validator", ...conn, rows: inner, do: [step] },
  ] }, context);

  assert.equal(await nested({ $queryCount: "people", ...conn }), 2);
  assert.deepEqual(context.seen, ["outer:people", "inner:people"]);
  await assert.rejects(nested({ $queryDelete: "people", ...conn, where: { id: 0 } }), /no deletes/);
  await assert.rejects(nested({ $querySelect: "secrets", ...conn }), /secret/);
  await assert.rejects(nested({ $queryInsert: "people", ...conn, data: { name: "x" } }), /secret/);
});

// SQLite has one pooled connection, which the transaction holds, so a query of
// the validator's own outside it would wait forever.
test("a validator's queries join the transaction around the step it checks", async () => {
  const counted = await resolve({ $database: "validator", ...conn, rows: [
    { $queryCount: "people", ...conn, $as: "count", $bubble: true },
    { $if: { $gt: [{ $var: "count" }, 2] }, then: { $error: 403, message: "full" } },
  ], do: [
    { $database: "transaction", ...conn, do: [
      { $queryInsert: "people", ...conn, data: { name: "eve" } },
      { $queryInsert: "people", ...conn, data: { name: "mal" } },
    ] },
  ] }, {}).catch((error: Error) => error.message);
  assert.equal(counted, "full");
  assert.equal(await resolve({ $queryCount: "people", ...conn }, {}), 2, "the refused transaction rolled back");
});

test("a query reaches the database's own catalog only outside every validator", async () => {
  const refused = /is the database's own catalog, which no step under a validator may query/;
  const validated =(step: unknown) => resolve({ $database: "validator", ...conn, do: [step] }, {});
  await assert.rejects(validated({ $querySelect: "sqlite_master", ...conn }), refused);
  await assert.rejects(validated({ $queryCount: "main.sqlite_master", ...conn }), refused);
  await assert.rejects(validated({ $querySelect: "information_schema.tables as t", ...conn }), refused);
  await assert.rejects(validated({ $querySelect: "people", ...conn,
    innerJoin: [{ table: "sqlite_master", on: { "people.name": "sqlite_master.name" } }] }), refused);
  await assert.rejects(validated({ $querySelect: "people", ...conn, leftJoin: [{ table: 5, on: {} }] }), /a join's `table` must be a table name/);
  const tables = await resolve({ $querySelect: "sqlite_master", ...conn, where: { type: "table", name: "people" } }, {}) as unknown[];
  assert.equal(tables.length, 1);
});

test("a validator checks only its own connection's steps, and needs `do`", async () => {
  const other = { connection: "query-other" };
  await resolve({ $database: "connect", ...other, type: "sqlite", filename: path.join(dir, "other.db") }, {});
  try {
    await resolve({ $tableCreate: { table: "pads", properties: { name: { type: "string" } } }, ...other }, {});
    await assert.rejects(async () => resolve({ $database: "validator", ...other, rows: [] }, {}), /\$database needs a `do` with "\$database": "validator"/);
    await assert.rejects(async () => resolve({ $database: "validator", connection: "nowhere", do: [] }, {}), /"nowhere" is not connected/);
    const readOnly = (step: unknown) => resolve({ $database: "validator", ...other, rows: [{ $error: 403, message: "read-only" }], do: [step] }, {});
    await assert.rejects(readOnly({ $queryCount: "pads", ...other }), /read-only/);
    assert.equal(await readOnly({ $queryCount: "people", ...conn }), 2, "the other connection is unaffected");
    assert.equal(await resolve({ $queryCount: "pads", ...other }, {}), 0, "nothing outside `do` is checked");
  } finally {
    await resolve({ $database: "close", ...other }, {});
  }
});

test("create applies a composite primary key, and MySQL-only options elsewhere are ignored", async () => {
  await resolve({ $tableCreate: {
    table: "memberships", primaryKey: ["team", "person"], options: { engine: "InnoDB", charset: "utf8mb4" },
    properties: { team: { type: "string" }, person: { type: "string" } },
  }, ...conn }, {});
  await resolve({ $queryInsert: "memberships", ...conn, data: { team: "a", person: "ada" } }, {});
  await assert.rejects(resolve({ $queryInsert: "memberships", ...conn, data: { team: "a", person: "ada" } }, {}));
  await resolve({ $queryInsert: "memberships", ...conn, data: { team: "b", person: "ada" } }, {});
});

// Structure changes return what they changed, not a status object, and a
// failure throws instead of being recorded and passed over.
test("create, sync, alter, rename and drop return what they changed, and a failure throws", async () => {
  const schema = { table: "gadgets", properties: { name: { type: "string" } } };
  assert.equal(await resolve({ $tableCreate: schema, ...conn }, {}), "gadgets");
  await assert.rejects(async () => resolve({ $tableCreate: schema, ...conn }, {}), /already exists/);
  assert.deepEqual(await resolve({ $tableSync: schema, ...conn }, {}), [], "already there");
  const exists = (table: string) => resolve({ $includes: [{ $database: "tables", ...conn }, table] }, {});
  assert.equal(await exists("gadgets"), true);

  const alter = { $tableAlter: "gadgets", ...conn, add: { size: { type: "integer" } } };
  assert.equal(await resolve(alter, {}), null);
  await assert.rejects(async () => resolve(alter, {}), /size/, "a column that exists is an error");
  await assert.rejects(async () => resolve({ $tableAlter: "gadgets", ...conn }, {}), /\$tableAlter needs a change/);

  assert.equal(await resolve({ $tableRename: "gadgets", ...conn, to: "widgets" }, {}), "widgets");
  const tables = await resolve({ $database: "tables", ...conn }, {}) as string[];
  assert.ok(tables.includes("widgets") && !tables.includes("gadgets"), tables.join(", "));

  assert.equal(await resolve({ $tableDrop: "widgets", ...conn }, {}), null);
  assert.equal(await exists("widgets"), false);

  await assert.rejects(
    async () => resolve({ $tableSync: {
      table: "broken", properties: { name: { type: "string" } }, indexes: { by_missing: { columns: ["nope"] } },
    }, ...conn }, {}),
    /nope/,
  );
  await resolve({ $schema: "unregister", id: "table/broken" }, {});
});

// The migration a schema change needs: add a column as optional, fill it, then
// make it NOT NULL; and rename, drop and reindex along the way.
test("alter adds, renames, changes and drops columns and indexes, in order", async () => {
  const info = async () => Object.fromEntries(
    (await resolve({ $database: "raw", ...conn, sql: "PRAGMA table_info(accounts)" }, {}) as Array<{ name: string; notnull: number }>)
      .map(c => [c.name, c.notnull]),
  );
  await resolve({ $tableCreate: {
    table: "accounts",
    properties: { id: { type: "integer", primaryKey: true, autoIncrement: true }, mail: { type: "string" }, legacy: { type: "string" } },
    indexes: { by_mail: { type: "unique", columns: "mail" } },
  }, ...conn }, {});
  await resolve({ $queryInsert: "accounts", ...conn, data: { mail: "ada@x", legacy: "1" } }, {});

  await resolve({ $tableAlter: "accounts", ...conn, add: { nick: { type: "string" } } }, {});
  await resolve({ $database: "raw", ...conn, sql: "UPDATE accounts SET nick = 'ada'" }, {});
  await resolve({ $tableAlter: "accounts", ...conn,
    dropIndexes: ["by_mail"],
    rename: { mail: "email" },
    change: { nick: { type: "string" } }, required: ["nick"],
    drop: ["legacy"],
    addIndexes: { by_email: { type: "unique", columns: "email" } },
  }, {});

  const { email, nick, legacy } = await info();
  assert.deepEqual({ email, nick, legacy }, { email: 0, nick: 1, legacy: undefined });
  const row = await resolve({ $querySelect: "accounts", ...conn, first: true }, {});
  assert.deepEqual(row, { id: 1, email: "ada@x", nick: "ada" });
  const insert = (data: object) => resolve({ $database: "raw", ...conn, sql: "INSERT INTO accounts (email, nick) VALUES (?, ?)", bindings: Object.values(data) }, {});
  await assert.rejects(insert({ email: "ada@x", nick: "b" }), /UNIQUE/);
  await assert.rejects(insert({ email: "b@x", nick: null }), /NOT NULL/);

  // A column named wrongly is refused before anything changes, on every database.
  const alter = (changes: object) => resolve({ $tableAlter: "accounts", ...conn, ...changes }, {});
  await assert.rejects(alter({ drop: ["nowhere"] }), /no column "nowhere" to drop in "accounts"/);
  await assert.rejects(alter({ add: { nick: { type: "string" } } }), /a column "nick" already exists, so cannot add/);
  await assert.rejects(alter({ rename: { email: "mail" }, change: { email: { type: "string" } } }), /no column "email" to change/);
  await assert.rejects(alter({ add: { odd: { sqlType: "nope" } } }), /column "odd" has an unknown sqlType "nope"/);

  // In a transaction an alter is all or nothing: the index fails, so the rename
  // and the change (a table rebuild on SQLite) before it are undone.
  await assert.rejects(resolve({ $database: "transaction", ...conn, do: [{ $tableAlter: "accounts", ...conn,
    rename: { email: "mail" }, change: { nick: { type: "string" } }, addIndexes: { broken: { columns: "nowhere" } },
  }] }, {}), /nowhere/);
  const after = await info();
  assert.deepEqual({ email: after.email, mail: after.mail, nick: after.nick }, { email: 0, mail: undefined, nick: 1 });
});

test("a transaction commits its steps together, or rolls them all back", async () => {
  await resolve({ $tableCreate: {
    table: "ledger", properties: { id: { type: "integer", primaryKey: true, autoIncrement: true }, amount: { type: "integer" } },
  }, ...conn }, {});
  const insert = (amount: number) => ({ $queryInsert: "ledger", ...conn, data: { amount } });
  const count = () => resolve({ $queryCount: "ledger", ...conn }, {});

  assert.equal(await resolve({ $database: "transaction", ...conn, do: [insert(1), insert(2), { $concat: ["done"] }] }, {}), "done");
  assert.equal(await count(), 2);

  await assert.rejects(resolve({ $database: "transaction", ...conn, do: [insert(3), { $error: 500, message: "boom" }] }, {}), /boom/);
  assert.equal(await count(), 2, "rolled back");

  // A nested transaction is a savepoint: its failure, caught, undoes only its own steps.
  await resolve({ $database: "transaction", ...conn, do: [
    insert(4),
    { $database: "transaction", ...conn, do: [insert(5), { $error: 500 }], $catch: [{ $concat: ["caught"] }] },
  ] }, {});
  assert.deepEqual(
    (await resolve({ $querySelect: "ledger", ...conn, orderBy: { id: "asc" } }, {}) as Array<{ amount: number }>).map(r => r.amount),
    [1, 2, 4],
  );

  // Structure changes join it too.
  await assert.rejects(resolve({ $database: "transaction", ...conn, do: [
    { $tableAlter: "ledger", ...conn, add: { note: { type: "string" } } },
    { $error: 500 },
  ] }, {}));
  assert.equal(Object.keys(await resolve({ $querySelect: "ledger", ...conn, first: true }, {}) as object).includes("note"), false);
});

test("a validator's structure steps authorize each change to a table's structure", async () => {
  // `seen` is appended to in place, so the validator's records show here.
  const context = { seen: [] as unknown[], allow: false };
  const structure = [
    { $push: [{ $var: "seen" }, { $concat: [{ $var: "operation" }, " ", { $var: "table" }, " ", { $var: "schema.table" }, " ", { $stringify: { $var: "changes" } }] }] },
    { $concat: ["structure"], $as: "leaked", $bubble: true },
    { $if: { $not: { $var: "allow" } }, then: { $error: 403, message: "structure is admin-only" } },
  ];
  const validated =(step: unknown) => resolve({ $database: "validator", ...conn, structure, do: [step] }, context);

  const schema = { table: "audited", properties: { name: { type: "string" } } };
  await assert.rejects(validated({ $tableCreate: schema, ...conn }), /admin-only/);
  assert.equal(DatabaseTableNode.get(registry, "audited"), undefined, "a refused document is not registered");
  assert.equal(await resolve({ $includes: [{ $database: "tables", ...conn }, "audited"] }, context), false);

  assert.equal(await resolve({ $tableCreate: schema, ...conn }, context), "audited");
  context.allow = true;
  await validated({ $tableAlter: "audited", ...conn, add: { age: { type: "integer" } } });
  await validated({ $tableRename: "audited", ...conn, to: "audited2" });
  await validated({ $tableDrop: "audited2", ...conn });
  await validated({ $database: "tables", ...conn });
  assert.deepEqual(context.seen, [
    "create audited audited ",
    "alter audited audited {\"add\":{\"age\":{\"type\":\"integer\"}}}",
    "rename audited audited {\"to\":\"audited2\"}",
    "drop audited2  ",
  ]);
  assert.equal(Reflect.get(context, "leaked"), undefined, "a validator writes nothing of its scope");
});

test("tableColumns lists a table's or view's columns, in order, as the database reports them", async () => {
  await resolve({ $tableCreate: { table: "listed", required: ["email"], properties: {
    id: { type: "integer", primaryKey: true, autoIncrement: true },
    email: { type: "string", maxLength: 120 },
    note: { type: "string", sqlType: "text" },
    made: { type: "string", sqlType: "timestamp", sqlDefault: "CURRENT_TIMESTAMP" },
    label: { type: "string", sqlDefault: "untitled" },
  } }, ...conn }, {});
  const columns = await resolve({ $tableColumns: "listed", ...conn }, {}) as Record<string, unknown>;
  assert.deepEqual(columns, {
    id: { type: "integer", nullable: false, primaryKey: true },
    email: { type: "varchar", maxLength: 120, nullable: false, primaryKey: false },
    note: { type: "text", nullable: true, primaryKey: false },
    made: { type: "datetime", nullable: true, default: "CURRENT_TIMESTAMP", primaryKey: false },
    label: { type: "varchar", maxLength: 255, nullable: true, default: "'untitled'", primaryKey: false },
  });
  assert.deepEqual(Object.keys(columns), ["id", "email", "note", "made", "label"]);

  // A composite key, a table no document describes, and a view.
  await resolve({ $tableCreate: { table: "pairs", primaryKey: ["a", "b"], properties: { a: { type: "integer" }, b: { type: "string" } } }, ...conn }, {});
  await resolve({ $database: "raw", ...conn, sql: "create table loose (x integer, y text default 'z')" }, {});
  await resolve({ $viewCreate: { view: "listed_emails", from: "listed", columns: { email: "email", loud: { upper: ["email"] } } }, ...conn }, {});
  const keys = async (table: string) => Object.entries(await resolve({ $tableColumns: table, ...conn }, {}) as Record<string, { primaryKey: boolean }>)
    .filter(([, column]) => column.primaryKey).map(([name]) => name);
  assert.deepEqual(await keys("pairs"), ["a", "b"]);
  assert.deepEqual(await resolve({ $tableColumns: "loose", ...conn }, {}), {
    x: { type: "integer", nullable: true, primaryKey: false },
    y: { type: "text", nullable: true, default: "'z'", primaryKey: false },
  });
  assert.deepEqual(await resolve({ $tableColumns: "listed_emails", ...conn }, {}), {
    email: { type: "varchar", maxLength: 120, nullable: true, primaryKey: false },
    loud: { nullable: true, primaryKey: false },
  });
  // The table's name may come from a step, and is bound, whatever it holds.
  assert.deepEqual(Object.keys(await resolve({ $tableColumns: { $var: "t" }, ...conn }, { t: "pairs" }) as object), ["a", "b"]);
  await resolve({ $database: "raw", ...conn, sql: "create table \"odd`name\" (n decimal(8, 2) not null)" }, {});
  assert.deepEqual(await resolve({ $tableColumns: "odd`name", ...conn }, {}), { n: { type: "decimal", nullable: false, primaryKey: false } });
  await assert.rejects(resolve({ $tableColumns: "nowhere", ...conn }, {}), /\$tableColumns: no table or view "nowhere"/);
  await assert.rejects(async () => resolve({ $tableColumns: [5], ...conn }, {}), /\$tableColumns: its value expects a string, got an array/);
});

test("under a validator, tableColumns is checked as a select of the table", async () => {
  const seen: unknown[] = [];
  const rows = [
    { $push: [{ $var: "seen" }, { $concat: [{ $var: "operation" }, " ", { $var: "query.table" }, " ", { $var: "schema.table" }] }] },
    { $if: { $eq: [{ $var: "query.table" }, "pairs"] }, then: { $error: 403, message: "pairs are hidden" } },
  ];
  const validated = (step: unknown) => resolve({ $database: "validator", ...conn, rows, do: [step] }, { seen });
  assert.deepEqual(Object.keys(await validated({ $tableColumns: "listed", ...conn }) as object), ["id", "email", "note", "made", "label"]);
  await assert.rejects(validated({ $tableColumns: "pairs", ...conn }), /pairs are hidden/);
  await assert.rejects(validated({ $tableColumns: "sqlite_master", ...conn }), /"sqlite_master" is the database's own catalog/);
  assert.deepEqual(seen, ["select listed listed", "select pairs pairs"]);
});

test("sync adds the columns and indexes a table lacks, and warns about what only alter may change", async () => {
  const warnings: string[] = [];
  const logger = { info: () => {}, warn: (message: string) => { warnings.push(message); }, error: () => {} };
  const own = createResolver([...coreNodes(), ...serverNodes({ root: "." })], { logger });
  const at = { connection: "sync-test" };
  try {
    await own({ $database: "connect", ...at, type: "sqlite", filename: path.join(dir, "sync.db") }, {});
    await own({ $tableCreate: { table: "pets", properties: { name: { type: "string" }, legacy: { type: "string" } } }, ...at }, {});
    await own({ $queryInsert: "pets", ...at, data: { name: "rex" } }, {});

    await own({ $tableSync: {
      table: "pets", required: ["name", "owner"],
      properties: { name: { type: "string" }, owner: { type: "string" }, born: { type: "string", sqlType: "timestamp", sqlDefault: "CURRENT_TIMESTAMP" } },
      indexes: { by_owner: { columns: "owner" } },
    }, ...at }, {});

    const indexes = await own({ $database: "raw", ...at, sql: "PRAGMA index_list(pets)" }, {}) as Array<{ name: string }>;
    assert.deepEqual(indexes.map(i => i.name), ["by_owner"]);
    const columns = await own({ $database: "raw", ...at, sql: "PRAGMA table_info(pets)" }, {}) as Array<{ name: string; notnull: number }>;
    assert.deepEqual(columns.map(c => [c.name, c.notnull]), [["name", 0], ["legacy", 0], ["owner", 0], ["born", 0]]);
    assert.equal(warnings.length, 2, warnings.join("\n"));
    assert.match(warnings[0], /added required columns \[owner\] as nullable/);
    assert.match(warnings[1], /columns \[legacy\] are not in its document/);
  } finally {
    await own({ $database: "close", ...at }, {});
    own.destroy();
  }
});

test("sync given a name syncs what is registered: one table by name, or all of them with \"*\"", async () => {
  await resolve({ $schema: "register", schema: { table: "later_a", properties: { name: { type: "string" } } } }, {});
  await resolve({ $schema: "register", schema: { table: "later_b", properties: { name: { type: "string" } } } }, {});
  assert.deepEqual(await resolve({ $tableSync: "later_a", ...conn }, {}), ["later_a"]);
  const all = await resolve({ $tableSync: "*", ...conn }, {}) as string[];
  assert.ok(all.includes("later_b") && !all.includes("later_a"), all.join(", "));
  await assert.rejects(async () => resolve({ $tableSync: "never", ...conn }, {}), /\$tableSync: no document registered for table "never"/);
  await assert.rejects(async () => resolve({ $tableSync: true, ...conn }, {}), /\$tableSync takes a table document or a registered table's name, or "\*"/);
  await assert.rejects(async () => resolve({ $tableCreate: "*", ...conn }, {}), /\$tableCreate: no document registered for table "\*"/);
});

// Each driver hands back raw results in a shape of its own; `raw` gives the rows
// from all of them. Stand-in connections, since only SQLite runs here.
test("raw gives the rows on every database", async () => {
  const node = resolve.getNode("database");
  assert.ok(node instanceof DatabaseNode);
  const rows = [{ n: 1 }];
  const fake = (type: "pg" | "mysql", result: unknown) => {
    const knex = { raw: async () => result, destroy: async () => {} } as unknown as Knex;
    node.connections.set(`fake-${type}`, { knex, info: { type, tls: false } });
  };
  fake("pg", { rows, rowCount: 1, command: "SELECT" });
  fake("mysql", [rows, [{ name: "n" }]]);
  try {
    assert.deepEqual(await resolve({ $database: "raw", connection: "fake-pg", sql: "select 1 as n" }, {}), rows);
    assert.deepEqual(await resolve({ $database: "raw", connection: "fake-mysql", sql: "select 1 as n" }, {}), rows);
    assert.deepEqual(await resolve({ $database: "raw", ...conn, sql: "select 1 as n" }, {}), rows);
  } finally {
    node.connections.delete("fake-pg");
    node.connections.delete("fake-mysql");
  }
});

test("connecting under a name already open replaces that connection", async () => {
  const swap = { connection: "swap" };
  await resolve({ $database: "connect", ...swap, filename: path.join(dir, "first.db") }, {});
  try {
    await resolve({ $tableCreate: { table: "only_first", properties: { n: { type: "integer" } } }, ...swap }, {});
    await resolve({ $database: "connect", ...swap, filename: path.join(dir, "second.db") }, {});
    assert.deepEqual(await resolve({ $database: "tables", ...swap }, {}), []);
    assert.equal((await resolve({ $database: "info", ...swap }, {}) as { filename: string }).filename, path.join(dir, "second.db"));
  } finally {
    await resolve({ $database: "close", ...swap }, {});
  }
});

test("an index type other than index or unique is refused, and a null source leaves a computed column unset", async () => {
  await assert.rejects(resolve({ $tableCreate: {
    table: "searchable", properties: { body: { type: "string" } }, indexes: { by_body: { type: "fulltext", columns: "body" } },
  }, ...conn }, {}), /Index "by_body" has an unknown type "fulltext"; it takes "index" or "unique"/);
  await resolve({ $schema: "unregister", id: "table/searchable" }, {});

  await resolve({ $tableCreate: { table: "logins", properties: {
    id: { type: "integer", primaryKey: true, autoIncrement: true },
    password_hash: { type: ["string", "null"], computed: { sha256: "password" } },
  } }, ...conn }, {});
  await resolve({ $queryInsert: "logins", ...conn, data: { password: null } }, {});
  await resolve({ $queryInsert: "logins", ...conn, data: { password: "secret" } }, {});
  const hashes = (await resolve({ $querySelect: "logins", ...conn, orderBy: { id: "asc" } }, {}) as Array<{ password_hash: unknown }>).map(r => r.password_hash);
  assert.equal(hashes[0], null);
  assert.match(String(hashes[1]), /^[0-9a-f]{64}$/);
});

test("register reads a directory: table documents by table, others by their $id", async () => {
  const schemas = path.join(dir, "schemas");
  await fs.mkdir(schemas);
  await fs.writeFile(path.join(schemas, "posts.json"), JSON.stringify({ table: "posts", properties: { title: { type: "string" } } }));
  await fs.writeFile(path.join(schemas, "address.json"), JSON.stringify({ $id: "address", type: "object", required: ["city"] }));
  assert.deepEqual(await resolve({ $schema: "register", path: schemas }, {}), ["address", "table/posts"]);
  assert.deepEqual(await resolve({ $tableSync: "posts", ...conn }, {}), ["posts"]);
});

test("a schema needs an id, which a table document takes from its table", async () => {
  await assert.rejects(resolve({ $tableSync: { table: 5, properties: {} }, ...conn }, {}), /needs a `table` name and `properties`/);
  await assert.rejects(resolve({ $schema: "register", schema: { type: "object" } }, {}), /needs an `\$id`/);
  await assert.rejects(resolve({ $schema: "register", schema: { $id: "x", table: "t", properties: {} } }, {}), /leave `\$id` out/);
});

test("a column's SQL default is `sqlDefault`, apart from JSON Schema's `default`", async () => {
  await resolve({ $tableCreate: {
    table: "stamps",
    properties: {
      id: { type: "integer", primaryKey: true, autoIncrement: true },
      label: { type: "string", default: "untitled" },
      made: { type: "string", sqlType: "timestamp", sqlDefault: "CURRENT_TIMESTAMP" },
    },
  }, ...conn }, {});
  await resolve({ $queryInsert: "stamps", ...conn, data: { label: "a" } }, {});
  const row = await resolve({ $querySelect: "stamps", ...conn, first: true }, {}) as { made: unknown };
  assert.match(String(row.made), /^\d{4}-\d{2}-\d{2}/);
  // JSON Schema's `default` is not the column's: a row the database fills itself has no label.
  await resolve({ $database: "raw", ...conn, sql: "INSERT INTO stamps (id) VALUES (2)" }, {});
  const raw = await resolve({ $querySelect: "stamps", ...conn, where: { id: 2 }, first: true }, {}) as { label: unknown };
  assert.equal(raw.label, null);
});

// The registry keeps its own copy of a document: the one a template wrote is a
// literal of that template, and steps may change what they read.
test("registering leaves the written document unchanged, and list hands out copies", async () => {
  const step = { $schema: "register", schema: { table: "kept", properties: { name: { type: "string" } } } };
  assert.deepEqual(await resolve(step, {}), ["table/kept"]);
  assert.deepEqual(step.schema, { table: "kept", properties: { name: { type: "string" } } });

  const all = await resolve({ $schema: "list" }, {}) as Array<{ table?: string; properties: Record<string, unknown> }>;
  all.find(doc => doc.table === "kept")!.properties.extra = { type: "string" };
  assert.equal(DatabaseTableNode.get(registry, "kept")?.properties?.extra, undefined);
});

// A step producing the document (`$var`, a `$file` with `data: true`) resolves
// first; what it hands back is registered like a literal.
test("register takes a document from a step, and unregister forgets it", async () => {
  const doc = { table: "from_step", properties: { name: { type: "string" } } };
  assert.deepEqual(await resolve({ $schema: "register", schema: { $var: "doc" } }, { doc }), ["table/from_step"]);
  assert.ok(DatabaseTableNode.get(registry, "from_step"));
  assert.equal(await resolve({ $schema: "unregister", id: "table/from_step" }, {}), true);
  assert.equal(await resolve({ $schema: "unregister", id: "table/from_step" }, {}), false);
  assert.equal(DatabaseTableNode.get(registry, "from_step"), undefined);
});

test("a validator reads `schema` but cannot change it, or the registered table", async () => {
  await resolve({ $tableCreate: {
    table: "guarded",
    properties: { id: { type: "integer", primaryKey: true, autoIncrement: true }, name: { type: "string" } },
    validator: [{ $setVars: { "schema.properties.injected": { type: "string" } } }],
  }, ...conn }, {});
  await assert.rejects(resolve({ $database: "validator", ...conn, do: [{ $querySelect: "guarded", ...conn }] }, {}), /"schema.properties" is read-only data/);
  assert.equal(DatabaseTableNode.get(registry, "guarded")?.properties?.injected, undefined);
  // Nor can a step that reads the registry change it: `list` hands out copies.
  const listed = await resolve({ $schema: "list" }, {}) as Array<{ table?: string; properties: Record<string, unknown> }>;
  listed.find(doc => doc.table === "guarded")!.properties.injected = {};
  assert.equal(DatabaseTableNode.get(registry, "guarded")?.properties?.injected, undefined);
});

test("a validator on a table no document describes still sees its name as `schema.table`, read-only", async () => {
  await resolve({ $database: "raw", ...conn, sql: "create table bare (id integer)" }, {});
  const onlyBare = (rows: unknown[]) => resolve({ $database: "validator", ...conn, rows, do: [{ $queryCount: "bare", ...conn }] }, {});
  assert.equal(await onlyBare([{ $if: { $not: { $eq: [{ $var: "schema.table" }, "bare"] } }, then: { $error: 403 } }]), 0);
  await assert.rejects(onlyBare([{ $setVars: { "schema.table": "other" } }]), /"schema" is read-only data/);
});

test("validate checks a value against a registered schema by id, or one written out", async () => {
  await resolve({ $schema: "register", schema: { table: "signups", required: ["email"], properties: { email: { type: "string" } } } }, {});
  assert.deepEqual(await resolve({ $schema: "validate", schema: "table/signups", data: { email: "a@b.c" } }, {}), { valid: true, errors: [] });
  const missing = await resolve({ $schema: "validate", schema: "table/signups", data: {} }, {}) as { valid: boolean };
  assert.equal(missing.valid, false);

  // A schema written out keeps its `$` keywords: `$ref` reaches a registered one.
  const schema = { $ref: "table/signups" };
  const viaRef = await resolve({ $schema: "validate", schema, data: { $var: "row" } }, { row: { email: 5 } }) as { valid: boolean; errors: Array<{ path: string }> };
  assert.equal(viaRef.valid, false);
  assert.equal(viaRef.errors[0].path, "email");

  // An unknown id is the caller's mistake, not invalid data.
  await assert.rejects(async () => resolve({ $schema: "validate", schema: "nowhere", data: 1 }, {}), /No schema is registered as "nowhere"/);
});

// Route bodies validate against the same registered schemas.
test("a route body can $ref a table's document", async () => {
  await resolve({ $schema: "register", schema: { table: "members", required: ["name"], properties: { name: { type: "string" } } } }, {});
  const routes = { methods: { POST: { body: { $ref: "table/members" }, do: [{ $concat: ["ok"] }] } } };
  const request = (body: unknown) => ({ request: { method: "POST", path: "/", body } });
  assert.equal(await resolve({ $routes: routes }, request({ name: "ada" })), "ok");
  await assert.rejects(async () => resolve({ $routes: routes }, request({})), (err: { status?: number }) => err.status === 400);
});

// Schemas and connections belong to the resolver that made them, so they never
// judge another resolver's queries.
test("two resolvers keep separate schemas and connections", async () => {
  const a = {};
  const b = {};
  const ra = createResolver([...coreNodes(), ...serverNodes()], { context: a });
  const rb = createResolver([...coreNodes(), ...serverNodes()], { context: b });
  const shared = { connection: "isolated", type: "sqlite", filename: path.join(dir, "isolated.db") };
  try {
    await ra({ $schema: "register", schema: { table: "isolated", properties: { email: { type: "string" } }, required: ["email"] } }, {});
    await ra({ $database: "connect", ...shared }, {});
    await rb({ $database: "connect", ...shared }, {});
    await ra({ $tableSync: "isolated", connection: "isolated" }, {});

    assert.ok(DatabaseTableNode.get(a, "isolated"));
    assert.equal(DatabaseTableNode.get(b, "isolated"), undefined);
    assert.deepEqual(await rb({ $schema: "list" }, {}), []);
  } finally {
    await ra({ $database: "close", connection: "isolated" }, {});
    await rb({ $database: "close", connection: "isolated" }, {});
    ra.destroy();
    rb.destroy();
  }
});
