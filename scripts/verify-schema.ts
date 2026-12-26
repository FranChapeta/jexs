#!/usr/bin/env node
/**
 * Throwaway verification script — validates a handful of sample expressions
 * against the combined schema that `jexs schema` generates for this repo
 * (.jexs/combined.schema.json) using AJV 2020.
 *
 * Run: `npm run build:schema` (builds the schema, then runs this).
 */

import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import Ajv2020 from "ajv/dist/2020.js";
// AJV 2020's default export is a namespace under NodeNext resolution.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const Ajv = (Ajv2020 as any).default ?? Ajv2020;

const schema = JSON.parse(
  readFileSync(resolve(".jexs/combined.schema.json"), "utf-8"),
);

const ajv = new Ajv({ strict: false, allErrors: true });
// AJV doesn't know these author-time fields; mark them as no-ops so it doesn't warn.
for (const kw of ["markdownDescription", "output"]) {
  ajv.addKeyword({ keyword: kw, schemaType: ["string", "array", "object", "boolean"] });
}

interface Case {
  label: string;
  /** Which schema to validate against: `byKey/<methodKey>`, `$defs/exprFlat`, or
   *  `""` for the schema ROOT (what an editor applies to a whole file). */
  schemaRef: string;
  expr: unknown;
  expectValid: boolean;
}

const cases: Case[] = [
  // Should validate
  { label: "if/then/else", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { $if: { $var: "active" }, then: "yes", else: "no" } },
  { label: "foreach with literal item", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { $foreach: [1, 2, 3], do: { $var: "item" }, item: "x" } },
  { label: "foreach with expression item (now allowed since runtime resolves it)", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { $foreach: [1, 2, 3], do: { $var: "item" }, item: { $var: "varName" } } },
  { label: "while with do and max", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { $while: { $lt: [{ $var: "count" }, 3] }, do: { $add: [{ $var: "count" }, 1], $as: "count" }, max: 10 } },
  { label: "while with a max expression", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { $while: { $var: "more" }, do: "x", max: { $var: "limit" } } },
  { label: "while with a string max", schemaRef: "$defs/exprFlat", expectValid: false,
    expr: { $while: { $var: "more" }, do: "x", max: "many" } },
  { label: "while without do", schemaRef: "$defs/exprFlat", expectValid: false,
    expr: { $while: { $var: "more" } } },
  { label: "switch with cases", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { $switch: { $var: "role" }, cases: { admin: "full" }, default: "none" } },
  { label: "filter with renamed item sibling", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { $filter: { $var: "users" }, do: { $eq: [{ $var: "u.role" }, "admin"] }, item: "u" } },
  { label: "return via exprFlat", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { $if: { $var: "x" }, then: { $return: "early" } } },
  { label: "var", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { $var: "user.name" } },
  { label: "between [3]", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { $between: [10, 1, 100] } },
  { label: "as via exprFlat", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { $if: { $var: "x" }, then: 1, else: 2, $as: "result" } },
  { label: "catch via exprFlat", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { $if: { $var: "x" }, then: "ok", $catch: [{ $var: "err" }] } },
  { label: "parallel as expression (boolean, number or expr)", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { $foreach: [1, 2], do: "x", parallel: { $var: "concurrent" } } },
  { label: "tag with mixed-content array of strings and elements (via exprFlat)", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { $tag: "p", content: ["plain text", { $tag: "b", content: ["bold"] }, "more text"] } },
  { label: "switch cases with primitive arrays (RGBA tuples)", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { $switch: { $randomNumber: [0, 2] }, cases: { "0": [0.4, 0.25, 0.15, 1], "1": [0.3, 0.35, 0.3, 1] } } },

  // Output-type validation: a slot declared `type: string` should reject an expression
  // whose output is `number` or `boolean`.
  { label: "string-slot accepts number-output expression (FAIL)", schemaRef: "$defs/exprFlat", expectValid: false,
    expr: { $foreach: [1, 2], item: { $add: [1, 2] }, do: "x" } },
  { label: "string-slot accepts boolean-output expression (FAIL)", schemaRef: "$defs/exprFlat", expectValid: false,
    expr: { $foreach: [1, 2], item: { $eq: [1, 1] }, do: "x" } },
  { label: "string-slot accepts string-output expression (PASS)", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { $foreach: [1, 2], item: { $toFixed: 3.14, decimals: 2 }, do: "x" } },
  { label: "string-slot accepts unannotated (any-output) expression (PASS)", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { $foreach: [1, 2], item: { $var: "dynamic" }, do: "x" } },

  // Regex opt-in on string ops, with per-op output narrowing in slots.
  { label: "replace with regex: true (string-output) standalone", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { $replace: ["a1 b2", "\\d", "#"], regex: true } },
  { label: "string-slot accepts replace (regex substitution, string-output) (PASS)", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { $foreach: [1], item: { $replace: ["a1", "\\d", "#"], regex: true }, do: "y" } },
  { label: "string-slot rejects match all (array-output) (FAIL)", schemaRef: "$defs/exprFlat", expectValid: false,
    expr: { $foreach: [1], item: { $match: ["a1", "\\d"], all: true }, do: "y" } },
  { label: "string-slot accepts match capture (string-output) (PASS)", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { $foreach: [1], item: { $match: ["a1", "(\\d)"], capture: 1 }, do: "y" } },
  { label: "flags without regex: true (FAIL)", schemaRef: "$defs/exprFlat", expectValid: false,
    expr: { $contains: ["a", "A"], flags: "i" } },
  // Variants — value-mode (tailwind): op chosen by the primary enum value.
  { label: "tailwind build (value-mode) standalone", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { $tailwind: "build", data: { $var: "t" } } },
  { label: "string-slot rejects tailwind classes (array-output) (FAIL)", schemaRef: "$defs/exprFlat", expectValid: false,
    expr: { $foreach: [1], item: { $tailwind: "classes" }, do: "y" } },

  // Value-mode variants on real nodes: per-op output narrowing in typed slots.
  { label: "string-slot accepts oauth authUrl (string-output) (PASS)", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { $foreach: [1], item: { $oauth: "authUrl", provider: "google" }, do: "y" } },
  { label: "string-slot rejects oauth providers (array-output) (FAIL)", schemaRef: "$defs/exprFlat", expectValid: false,
    expr: { $foreach: [1], item: { $oauth: "providers" }, do: "y" } },
  { label: "oauth configure takes a custom provider's endpoints and profile fields (valid)", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { $oauth: "configure", provider: "forge", clientId: "id", clientSecret: "s", authorizeUrl: "https://f/a", tokenUrl: "https://f/t", userInfoUrl: "https://f/me", scopes: ["read"], userIdField: "data.uid" } },
  { label: "oauth authUrl takes scopes, prompt and accessType (valid)", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { $oauth: "authUrl", provider: "google", redirectUri: "https://x/cb", scopes: "openid", prompt: "consent", accessType: "offline" } },
  { label: "oauth configure's userIdField is a path, not a number (FAIL)", schemaRef: "$defs/exprFlat", expectValid: false,
    expr: { $oauth: "configure", provider: "forge", clientId: "id", clientSecret: "s", userIdField: 5 } },
  { label: "string-slot rejects database tables (array-output) (FAIL)", schemaRef: "$defs/exprFlat", expectValid: false,
    expr: { $foreach: [1], item: { $database: "tables" }, do: "y" } },
  { label: "schema list (array-output) standalone", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { $schema: "list" } },
  { label: "table drop takes its table's name (FAIL)", schemaRef: "$defs/exprFlat", expectValid: false,
    expr: { $tableDrop: true } },
  { label: "table alter takes columns by name and names to drop (PASS)", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { $tableAlter: "users", change: { email: { type: "string" } }, required: ["email"], rename: { mail: "email" }, drop: ["legacy"], dropIndexes: ["by_mail"] } },
  { label: "table alter checks a column's description (FAIL)", schemaRef: "$defs/exprFlat", expectValid: false,
    expr: { $tableAlter: "users", add: { email: { sqlType: "nope" } } } },
  { label: "table rename needs to (FAIL)", schemaRef: "$defs/exprFlat", expectValid: false,
    expr: { $tableRename: "users" } },
  { label: "array-slot accepts database tables (PASS)", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { $concat: { $database: "tables", connection: "main" } } },
  { label: "table ops share connection (valid)", schemaRef: "", expectValid: true,
    expr: [{ $tableDrop: "old", connection: "main" }, { $tableSync: "*" }] },  { label: "database transaction needs do (FAIL)", schemaRef: "$defs/exprFlat", expectValid: false,
    expr: { $database: "transaction" } },
  { label: "table create takes a document or a name, not a number (FAIL)", schemaRef: "$defs/exprFlat", expectValid: false,
    expr: { $tableCreate: 5 } },
  { label: "database validator takes rows and structure steps around do (valid)", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { $database: "validator", connection: "main", rows: [{ $if: { $var: "denied" }, then: { $error: 403 } }], structure: [], do: [{ $routes: { $var: "routes" } }] } },
  { label: "database validator needs do (FAIL)", schemaRef: "$defs/exprFlat", expectValid: false,
    expr: { $database: "validator", rows: [] } },
  { label: "database validator steps are a list (FAIL)", schemaRef: "$defs/exprFlat", expectValid: false,
    expr: { $database: "validator", rows: 5, do: [] } },
  { label: "rows belong to the validator, not to connect (FAIL)", schemaRef: "$defs/exprFlat", expectValid: false,
    expr: { $database: "connect", filename: "data.db", rows: [] } },
  { label: "schema validate by id, and with a schema written out (valid)", schemaRef: "", expectValid: true,
    expr: [
      { $schema: "validate", schema: "table/users", data: { $var: "request.body" } },
      { $schema: "validate", schema: { $id: "inline", $ref: "table/users" }, data: { $var: "request.body" } },
    ] },
  { label: "translate takes a language, plural forms, and null to stop (valid)", schemaRef: "", expectValid: true,
    expr: [
      { $translate: "es", dictionary: { "{0} items": { one: "{0} elemento", other: "{0} elementos" } } },
      { $translate: null },
      { $translate: "fr", dictionary: { $var: "fr" }, $bubble: true },
    ] },
  { label: "schema validate without a schema (FAIL)", schemaRef: "$defs/exprFlat", expectValid: false,
    expr: { $schema: "validate", data: { $var: "request.body" } } },

  // DatabaseQueryNode: one op per operation, valued by its table.
  { label: "query select (valid)", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { $querySelect: "users", where: { id: { $var: "id" } }, first: true, leftJoin: [{ table: "roles", on: { "users.role_id": "roles.id" } }] } },
  { label: "query select from an expression (valid)", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { $querySelect: { $var: "table" } } },
  { label: "query select needs a table name, not a number (FAIL)", schemaRef: "$defs/exprFlat", expectValid: false,
    expr: { $querySelect: 5 } },
  { label: "query update with increment + returning (valid)", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { $queryUpdate: "posts", where: { id: 1 }, increment: { views: 1 }, returning: ["views"] } },
  // Presence narrowing: update is a number, but an array with returning.
  { label: "number-slot accepts update WITHOUT returning (PASS)", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { $sleep: { $queryUpdate: "t", where: { id: 1 } } } },
  { label: "number-slot rejects update WITH returning (now array) (FAIL)", schemaRef: "$defs/exprFlat", expectValid: false,
    expr: { $sleep: { $queryUpdate: "t", where: { id: 1 }, returning: ["id"] } } },
  { label: "array-slot accepts update WITH returning (PASS)", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { $concat: { $queryUpdate: "t", where: { id: 1 }, returning: ["id"] } } },
  { label: "array-slot rejects update WITHOUT returning (number) (FAIL)", schemaRef: "$defs/exprFlat", expectValid: false,
    expr: { $concat: { $queryUpdate: "t", where: { id: 1 } } } },
  { label: "query update needs a where (FAIL)", schemaRef: "$defs/exprFlat", expectValid: false,
    expr: { $queryUpdate: "t", data: { a: 1 } } },
  { label: "query delete needs a where (FAIL)", schemaRef: "$defs/exprFlat", expectValid: false,
    expr: { $queryDelete: "t" } },
  { label: "query update with an empty where reaches every row (valid)", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { $queryUpdate: "t", where: {}, data: { a: 1 } } },
  { label: "query select with expressions in columns (valid)", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { $querySelect: "posts", groupBy: "author", columns: { author: "author", tags: { join: ["tag", " | "] }, views: { sum: [{ multiply: ["views", { $var: "weight" }] }] } } } },
  { label: "query select columns with an unknown operator (FAIL)", schemaRef: "$defs/exprFlat", expectValid: false,
    expr: { $querySelect: "posts", columns: { x: { power: ["views", 2] } } } },
  { label: "array-slot accepts delete WITH returning (PASS)", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { $concat: { $queryDelete: "t", where: { id: 1 }, returning: ["id"] } } },
  { label: "query count with leftJoin + distinct (valid)", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { $queryCount: "users", distinct: true, columns: ["email"], leftJoin: [{ table: "orders", on: { "users.id": "orders.user_id" } }] } },
  { label: "query upsert with merge subset (valid)", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { $queryUpsert: "users", data: { id: 1, name: "x" }, conflict: ["id"], merge: ["name"] } },
  { label: "query insert with ignore (valid)", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { $queryInsert: "users", data: { name: "x" }, ignore: true } },
  { label: "query ops share connection (valid)", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { $querySelect: "information_schema.tables", connection: "main" } },  { label: "query validator is the connection's now (FAIL)", schemaRef: "$defs/exprFlat", expectValid: false,
    expr: { $queryValidator: [] } },
  { label: "query invalid op (FAIL)", schemaRef: "$defs/exprFlat", expectValid: false,
    expr: { $queryFrobnicate: "users" } },
  { label: "string-slot rejects query count (number-output) (FAIL)", schemaRef: "$defs/exprFlat", expectValid: false,
    expr: { $foreach: [1], item: { $queryCount: "users" }, do: "y" } },

  // FetchNode: `full` is a sibling-mode variant, so it narrows the output from
  // the decoded body ("any") to the `{ status, ok, headers, body, url }` envelope.
  { label: "fetch with headers/raw/timeout (valid)", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { $fetch: "/api/me", headers: { Authorization: { $concat: ["Bearer ", { $var: "token" }] } }, raw: true, timeout: 5000 } },
  { label: "fetch invalid method (FAIL)", schemaRef: "$defs/exprFlat", expectValid: false,
    expr: { $fetch: "/api/me", method: "FETCH" } },
  { label: "fetch stream is a boolean, not a kind (FAIL)", schemaRef: "$defs/exprFlat", expectValid: false,
    expr: { $fetch: "/api/me", stream: "sse" } },
  { label: "fetch stream with raw (valid)", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { $streamSplit: { $fetch: "/api/log", stream: true, raw: true }, kind: "lines" } },
  { label: "string-slot accepts a bare fetch (any-output) (PASS)", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { $foreach: [1], item: { $fetch: "/api/name" }, do: "y" } },
  { label: "string-slot rejects fetch full (object-output) (FAIL)", schemaRef: "$defs/exprFlat", expectValid: false,
    expr: { $foreach: [1], item: { $fetch: "/api/name", full: true }, do: "y" } },
  // `raw` is a variant too: it narrows the output to a blob, which no string or number slot takes.
  { label: "string-slot rejects fetch raw (blob-output) (FAIL)", schemaRef: "$defs/exprFlat", expectValid: false,
    expr: { $foreach: [1], item: { $fetch: "/api/name", raw: true }, do: "y" } },
  { label: "number-slot rejects fetch raw (blob-output) (FAIL)", schemaRef: "$defs/exprFlat", expectValid: false,
    expr: { $sleep: { $fetch: "/api/n", raw: true } } },
  { label: "blob-slot accepts fetch raw (PASS)", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { $blobBytes: { $fetch: "/api/n", raw: true } } },
  { label: "string-slot rejects fetch full + raw (object either way) (FAIL)", schemaRef: "$defs/exprFlat", expectValid: false,
    expr: { $foreach: [1], item: { $fetch: "/api/name", full: true, raw: true }, do: "y" } },
  // An attachment may be a step that gives a blob or file, in place of `{ filename, content }`.
  { label: "email attachment as a step giving a file (valid)", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { $email: "a@example.com", subject: "Report", body: "Attached.", attachments: [{ $var: "report" }, { filename: "b.csv", content: { $blob: "a,b", type: "text/csv" } }] } },

  // `method` defaults to GET; only the methods that send a body take `body`, and HEAD resolves to null.
  { label: "fetch POST with a body (valid)", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { $fetch: "/api/users", method: "POST", body: { name: "x" } } },
  { label: "fetch GET with a body (FAIL)", schemaRef: "$defs/exprFlat", expectValid: false,
    expr: { $fetch: "/api/users", method: "GET", body: { name: "x" } } },
  { label: "fetch with a body and no method, i.e. GET (FAIL)", schemaRef: "$defs/exprFlat", expectValid: false,
    expr: { $fetch: "/api/users", body: { name: "x" } } },
  { label: "fetch with an expression method and a body (valid)", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { $fetch: "/api/users", method: { $var: "m" }, body: { name: "x" } } },
  { label: "string-slot rejects fetch HEAD (null-output) (FAIL)", schemaRef: "$defs/exprFlat", expectValid: false,
    expr: { $foreach: [1], item: { $fetch: "/api/name", method: "HEAD" }, do: "y" } },
  { label: "null-slot accepts fetch HEAD (PASS)", schemaRef: "$defs/exprFlat_null", expectValid: true,
    expr: { $fetch: "/api/name", method: "HEAD" } },
  { label: "string-slot rejects fetch HEAD + type text (method is declared first: null) (FAIL)", schemaRef: "$defs/exprFlat", expectValid: false,
    expr: { $foreach: [1], item: { $fetch: "/api/name", method: "HEAD", type: "text" }, do: "y" } },

  // Date `format`: `ms` is a number, `iso`/`datetime` strings; each op defaults its own.
  { label: "number-slot accepts dateAdd (default ms) (PASS)", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { $sleep: { $dateAdd: [0, 1], unit: "day" } } },
  { label: "string-slot rejects dateAdd (default ms: number) (FAIL)", schemaRef: "$defs/exprFlat", expectValid: false,
    expr: { $foreach: [1], item: { $dateAdd: [0, 1], unit: "day" }, do: "y" } },
  { label: "string-slot accepts dateAdd format iso (PASS)", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { $foreach: [1], item: { $dateAdd: [0, 1], unit: "day", format: "iso" }, do: "y" } },
  { label: "dateAdd rejects the old duration string (FAIL)", schemaRef: "$defs/exprFlat", expectValid: false,
    expr: { $dateAdd: [0, "1d"] } },
  { label: "string-slot accepts dateFormat (default datetime) (PASS)", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { $foreach: [1], item: { $dateFormat: 0 }, do: "y" } },
  { label: "string-slot rejects dateFormat format ms (FAIL)", schemaRef: "$defs/exprFlat", expectValid: false,
    expr: { $foreach: [1], item: { $dateFormat: 0, format: "ms" }, do: "y" } },
  { label: "string-slot accepts dateStartOf with an expression format (number or string) (PASS)", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { $foreach: [1], item: { $dateStartOf: 0, format: { $var: "f" } }, do: "y" } },
  { label: "boolean-slot rejects dateEndOf with an expression format (FAIL)", schemaRef: "$defs/exprFlat", expectValid: false,
    expr: { $toBase64: "x", urlSafe: { $dateEndOf: 0, format: { $var: "f" } } } },
  { label: "boolean-or-number slot accepts dateEndOf with an expression format (PASS)", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { $foreach: [1], do: "y", parallel: { $dateEndOf: 0, format: { $var: "f" } } } },

  // jointAdd: each constraint type reads its own siblings; `type` defaults to distance.
  { label: "jointAdd spring with stiffness (valid)", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { "$jointAdd": "j", type: "spring", a: "x", b: "y", stiffness: 0.8, damping: 0.2 } },
  { label: "jointAdd distance with stiffness (FAIL)", schemaRef: "$defs/exprFlat", expectValid: false,
    expr: { "$jointAdd": "j", type: "distance", a: "x", b: "y", stiffness: 0.8 } },
  { label: "jointAdd without type (distance) with stiffness (FAIL)", schemaRef: "$defs/exprFlat", expectValid: false,
    expr: { "$jointAdd": "j", a: "x", b: "y", stiffness: 0.8 } },
  { label: "jointAdd hinge with angle limits and anchors (valid)", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { "$jointAdd": "j", type: "hinge", a: "x", b: "y", minAngle: -45, maxAngle: 45, anchorA: [0, 10] } },
  { label: "jointAdd hinge with a restLength (FAIL)", schemaRef: "$defs/exprFlat", expectValid: false,
    expr: { "$jointAdd": "j", type: "hinge", a: "x", b: "y", restLength: 10 } },

  // glText: `size` is the MSDF path's, typed under `msdf`.
  { label: "glText msdf with a non-number size (FAIL)", schemaRef: "$defs/exprFlat", expectValid: false,
    expr: { "$glText": "t", text: "hi", msdf: "roboto", size: "big" } },
  { label: "glText msdf with a size (valid)", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { "$glText": "t", text: "hi", msdf: "roboto", size: 24 } },

  // Table documents: register's `table`, create's `schema`, and db/tables/*.json files.
  { label: "table document (valid)", schemaRef: "$defs/tableSchema", expectValid: true,
    expr: { type: "object", required: ["email"], properties: {
      id: { type: "integer", primaryKey: true, autoIncrement: true },
      email: { type: "string", format: "email", sqlType: "varchar", maxLength: 255, unique: true },
      password: { type: "string", computed: { sha256: "password" } },
      created: { type: "string", sqlType: "timestamp", sqlDefault: "CURRENT_TIMESTAMP" },
    }, table: "users", indexes: { by_email: { columns: "email" } }, validator: [{ $var: "query" }] } },
  { label: "table document with a non-string table name (FAIL)", schemaRef: "$defs/tableSchema", expectValid: false,
    expr: { properties: {}, table: 5 } },
  { label: "table document with an unknown sqlType (FAIL)", schemaRef: "$defs/tableSchema", expectValid: false,
    expr: { properties: { n: { sqlType: "varchr" } }, table: "t" } },
  { label: "table document with a fulltext index (FAIL)", schemaRef: "$defs/tableSchema", expectValid: false,
    expr: { properties: { body: { type: "string" } }, table: "t", indexes: { by_body: { type: "fulltext", columns: "body" } } } },
  { label: "table document with a sqlType alias, `int` for `integer` (FAIL)", schemaRef: "$defs/tableSchema", expectValid: false,
    expr: { properties: { n: { sqlType: "int" } }, table: "t" } },
  { label: "table document with a maxLength that is not an integer (FAIL)", schemaRef: "$defs/tableSchema", expectValid: false,
    expr: { properties: { n: { type: "string", maxLength: "long" } }, table: "t" } },
  { label: "table document with an unknown compute function (FAIL)", schemaRef: "$defs/tableSchema", expectValid: false,
    expr: { properties: { n: { computed: { md5: "x" } } }, table: "t" } },
  { label: "table document with a malformed foreign key (FAIL)", schemaRef: "$defs/tableSchema", expectValid: false,
    expr: { properties: {}, table: "t", foreignKeys: { fk: { column: "a" } } } },
  { label: "a table file at the root (valid)", schemaRef: "", expectValid: true,
    expr: { properties: { id: { type: "integer", primaryKey: true } }, table: "t" } },
  { label: "a broken table file at the root (FAIL)", schemaRef: "", expectValid: false,
    expr: { properties: {}, table: "t", indexes: { i: {} } } },
  { label: "a table file keeps an app's own x- settings (valid)", schemaRef: "", expectValid: true,
    expr: { properties: { id: { type: "integer" } }, table: "t", "x-entity": { label: "Things", color: 5 } } },
  { label: "plain data at the root is not a table file (valid)", schemaRef: "", expectValid: true,
    expr: { properties: { a: 1 } } },
  { label: "register with a table document (valid)", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { $schema: "register", schema: { properties: { id: { type: "integer" } }, table: "t" } } },
  { label: "sync by name, every table, and from a var (valid)", schemaRef: "", expectValid: true,
    expr: [{ $tableSync: "users" }, { $tableSync: "*" }, { $tableSync: { $var: "doc" } }] },
  { label: "sync with a broken inline document (FAIL)", schemaRef: "$defs/exprFlat", expectValid: false,
    expr: { $tableSync: { properties: {}, table: 5 } } },
  { label: "create with an inline document (valid)", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { $tableCreate: { properties: { id: { type: "integer", primaryKey: true } }, table: "t", validator: [{ $var: "query" }] } } },
  { label: "query create is not an op, table create is (FAIL)", schemaRef: "$defs/exprFlat", expectValid: false,
    expr: { $queryCreate: "users" } },

  { label: "glRegisterMesh with bounds from vector ops (valid)", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { "$glRegisterMesh": "lake", positions: { $var: "lake" }, bounds: { min: { $vectorSub: [{ $var: "w" }, [1, 1, 1]] }, max: [1, 1, 1] } } },
  // glCamera: follow-mode offsets belong to their mode, shake tuning to `shake`.
  { label: "glCamera tps with its distance (valid)", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { "$glCamera": true, follow: "player", followMode: "tps", tpsDistance: 10, yaw: 90 } },
  { label: "glCamera fps with a tps distance (FAIL)", schemaRef: "$defs/exprFlat", expectValid: false,
    expr: { "$glCamera": true, followMode: "fps", tpsDistance: 10 } },
  { label: "glCamera shake with a non-number duration (FAIL)", schemaRef: "$defs/exprFlat", expectValid: false,
    expr: { "$glCamera": true, shake: 5, shakeDuration: "long" } },
  { label: "glSettings (valid)", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { "$glSettings": true, fogColor: [0.5, 0.5, 0.6], bloom: true, ssao: { radius: 0.7 }, skybox: "sky" } },
  { label: "glInit with a bad fit (FAIL)", schemaRef: "$defs/exprFlat", expectValid: false,
    expr: { "$glInit": "#c", fit: "fill" } },
  { label: "glSettings with a non-number blur (FAIL)", schemaRef: "$defs/exprFlat", expectValid: false,
    expr: { "$glSettings": true, blur: "wide" } },

  // Exclusive variant siblings on other value-selected ops; Element's `tag` opts out.
  { label: "database raw refuses connect's tls (FAIL)", schemaRef: "$defs/exprFlat", expectValid: false,
    expr: { $database: "raw", sql: "select 1", tls: true } },  { label: "cacheConnect memory refuses redis's tls (FAIL)", schemaRef: "$defs/exprFlat", expectValid: false,
    expr: { "$cacheConnect": "memory", tls: true } },
  { label: "tag div with an anchor's href (valid, tag is not exclusive)", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { $tag: "div", href: "/x" } },

  // permission: value-mode variants without an enum document the known names and leave the rest open.
  { label: "permission with a known name (valid)", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { $permission: "microphone" } },
  { label: "permission with a name it doesn't list (valid, the names are open)", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { $permission: "local-fonts" } },
  { label: "permission with a number (FAIL)", schemaRef: "$defs/exprFlat", expectValid: false,
    expr: { $permission: 3 } },
  // devices: a string enum on a string-or-list slot limits the strings, and leaves lists open.
  { label: "devices with a kind (valid)", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { $devices: "audioinput" } },
  { label: "devices with a list of kinds (valid)", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { $devices: ["audioinput", "midiinput"] } },
  { label: "devices with true (FAIL)", schemaRef: "$defs/exprFlat", expectValid: false,
    expr: { $devices: true } },
  { label: "devices with a kind it doesn't list (FAIL)", schemaRef: "$defs/exprFlat", expectValid: false,
    expr: { $devices: "speakers" } },

  // cacheConnect: every driver inherits the method's string output, endpoint variants included.
  { label: "number-slot rejects cacheConnect redis + url (string-output) (FAIL)", schemaRef: "$defs/exprFlat", expectValid: false,
    expr: { $sleep: { "$cacheConnect": "redis", url: "redis://x" } } },
  { label: "string-slot accepts cacheConnect redis + url (PASS)", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { $foreach: [1], item: { "$cacheConnect": "redis", url: "redis://x" }, do: "y" } },

  // `cache`'s ops cover its whole enum and resolve to null or an object, so an op
  // from an expression is one of those: fine in a null slot, wrong in a string one.
  { label: "null-slot accepts cache with an expression op (PASS)", schemaRef: "$defs/exprFlat_null", expectValid: true,
    expr: { $cache: { $var: "op" } } },
  { label: "string-slot rejects cache with an expression op (FAIL)", schemaRef: "$defs/exprFlat", expectValid: false,
    expr: { $foreach: [1], item: { $cache: { $var: "op" } }, do: "y" } },
  { label: "null-slot rejects cache stats (object-output) (FAIL)", schemaRef: "$defs/exprFlat_null", expectValid: false,
    expr: { $cache: "stats" } },

  // entityAdd: shape-owned fields are typed under their `type` value.
  { label: "entityAdd light with a non-number radius (FAIL)", schemaRef: "$defs/exprFlat", expectValid: false,
    expr: { "$entityAdd": "lamp", type: "light", radius: "far" } },
  { label: "entityAdd light with a numeric radius (valid)", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { "$entityAdd": "lamp", type: "light", radius: 40, coneAngle: 30, dirX: 1 } },
  { label: "entityAdd light cone with a non-number dirX (FAIL)", schemaRef: "$defs/exprFlat", expectValid: false,
    expr: { "$entityAdd": "lamp", type: "light", coneAngle: 30, dirX: "left" } },
  { label: "entityAdd directional light with shadows (valid)", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { "$entityAdd": "sun", type: "light", directional: true, dirY: -1, castShadow: true, shadow: { far: 80 } } },
  { label: "entityAdd directional light with a non-number dirY (FAIL)", schemaRef: "$defs/exprFlat", expectValid: false,
    expr: { "$entityAdd": "sun", type: "light", directional: true, dirY: "down" } },
  { label: "entityUpdate of a light's direction and shadows (valid)", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { "$entityUpdate": "sun", dirX: 0.5, shadow: { resolution: 2048 } } },
  // Variant siblings are exclusive: `radius` belongs to lights only.
  { label: "entityAdd quad refuses a light's radius (FAIL)", schemaRef: "$defs/exprFlat", expectValid: false,
    expr: { "$entityAdd": "box", type: "quad", radius: 40 } },
  { label: "entityAdd with an expression type refuses nothing (valid)", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { "$entityAdd": "box", type: { $var: "shape" }, radius: 40 } },
  { label: "entityAdd line with a non-number lineWidth (FAIL)", schemaRef: "$defs/exprFlat", expectValid: false,
    expr: { "$entityAdd": "wire", type: "line", vertices: [0, 0, 1, 1], lineWidth: "thick" } },
  { label: "entityUpdate still types every field flat (FAIL)", schemaRef: "$defs/exprFlat", expectValid: false,
    expr: { "$entityUpdate": "lamp", radius: "far" } },

  // EmailNode: `list` and `icalEvent` carry shapes of their own, told apart from
  // an expression that produces one by the presence of the shape's required key.
  { label: "email list with url/comment and a plain url (valid)", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { $email: "a@x.com", subject: "s", from: "me@x.com", list: { unsubscribe: "https://x.com/u", help: { url: "mailto:h@x.com", comment: "Help" } } } },
  { label: "email list value from an expression (valid)", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { $email: "a@x.com", subject: "s", list: { unsubscribe: { $concat: ["https://x.com/u/", { $var: "t" }] } } } },
  // The fields inside a def are `strOrExpr` refs rather than `type: "string"`,
  // because a def is emitted verbatim: a bare type would reject the expression.
  { label: "email list url from an expression (valid)", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { $email: "a@x.com", subject: "s", list: { help: { url: { $var: "helpUrl" }, comment: "Help" } } } },
  { label: "email list comment typo (FAIL)", schemaRef: "$defs/exprFlat", expectValid: false,
    expr: { $email: "a@x.com", subject: "s", list: { help: { url: "mailto:h@x.com", commnet: "Help" } } } },
  { label: "email icalEvent object (valid)", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { $email: "a@x.com", subject: "s", icalEvent: { method: "REQUEST", content: { $var: "ics" } } } },
  { label: "email icalEvent whole value from an expression (valid)", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { $email: "a@x.com", subject: "s", icalEvent: { $var: "invite" } } },
  { label: "email icalEvent path instead of content (FAIL)", schemaRef: "$defs/exprFlat", expectValid: false,
    expr: { $email: "a@x.com", subject: "s", icalEvent: { method: "REQUEST", content: "BEGIN:VCALENDAR", path: "/invites/x.ics" } } },
  { label: "email invalid priority (FAIL)", schemaRef: "$defs/exprFlat", expectValid: false,
    expr: { $email: "a@x.com", subject: "s", priority: "urgent" } },

  // CryptoNode: hmac and timingSafeEqual are 2-tuples, with enum-checked siblings.
  { label: "hmac tuple with algorithm and encoding (valid)", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { $hmac: [{ $var: "body" }, { $var: "secret" }], algorithm: "sha512", encoding: "base64url" } },
  { label: "hmac invalid algorithm (FAIL)", schemaRef: "$defs/exprFlat", expectValid: false,
    expr: { $hmac: ["body", "key"], algorithm: "md5" } },
  { label: "hmac tuple too short (FAIL)", schemaRef: "$defs/exprFlat", expectValid: false,
    expr: { $hmac: ["body"] } },
  { label: "string-slot accepts hmac (string-output) (PASS)", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { $foreach: [1], item: { $hmac: ["b", "k"] }, do: "y" } },
  { label: "string-slot rejects timingSafeEqual (boolean-output) (FAIL)", schemaRef: "$defs/exprFlat", expectValid: false,
    expr: { $foreach: [1], item: { $timingSafeEqual: ["a", "b"] }, do: "y" } },
  { label: "sha256 invalid encoding (FAIL)", schemaRef: "$defs/exprFlat", expectValid: false,
    expr: { $sha256: "abc", encoding: "hex64" } },
  { label: "string-slot accepts uuid (string-output) (PASS)", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { $foreach: [1], item: { $uuid: true }, do: "y" } },

  // base64 in StringsNode, both directions string-output.
  { label: "toBase64 with urlSafe (valid)", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { $toBase64: { $var: "text" }, urlSafe: true } },
  { label: "string-slot accepts fromBase64 (string-output) (PASS)", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { $foreach: [1], item: { $fromBase64: { $var: "token" } }, do: "y" } },
  // The two decoders type their input, unlike the ops around them that coerce:
  // these read text that already IS base64 or JSON.
  { label: "fromBase64 given a number-output expression (FAIL)", schemaRef: "$defs/exprFlat", expectValid: false,
    expr: { $fromBase64: { $add: [1, 2] } } },
  { label: "parseJSON given a number-output expression (FAIL)", schemaRef: "$defs/exprFlat", expectValid: false,
    expr: { $parseJSON: { $add: [1, 2] } } },
  { label: "parseJSON given an any-output expression (valid)", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { $parseJSON: { $var: "raw" } } },
  { label: "toBase64 still takes anything, since it stringifies (valid)", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { $toBase64: { $add: [1, 2] } } },

  // WsNode: wsStatus is string-output, binaryType is enum-checked.
  { label: "wsConnect with name, retry and protocols (valid)", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { "$wsConnect": "/feed", name: "feed", retry: 3, protocols: ["v2"], binaryType: "arraybuffer" } },
  { label: "wsConnect invalid binaryType (FAIL)", schemaRef: "$defs/exprFlat", expectValid: false,
    expr: { "$wsConnect": "/feed", binaryType: "buffer" } },
  { label: "string-slot accepts wsStatus (string-output) (PASS)", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { $foreach: [1], item: { "$wsStatus": "default" }, do: "y" } },
  { label: "wsClose with code and reason (valid)", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { "$wsClose": "feed", code: 4001, reason: "signed out" } },
  { label: "wsClose takes the name, not v1's true and name (FAIL)", schemaRef: "$defs/exprFlat", expectValid: false,
    expr: { "$wsClose": true, name: "feed" } },
  { label: "storageSet needs a value (FAIL)", schemaRef: "$defs/exprFlat", expectValid: false,
    expr: { "$storageSet": "prefs" } },
  { label: "setProp takes [element, prop, value], not a sibling (FAIL)", schemaRef: "$defs/exprFlat", expectValid: false,
    expr: { "$setProp": "#status", value: "Saved" } },

  // WebRTCNode: signalling is a seam, so `listen` carries the sink and the
  // handshake ops it replaced are gone.
  { label: "rtc listen with handlers and iceServers (valid)", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { $rtc: "listen", trickle: false, timeout: 30000,
            iceServers: [{ urls: "turn:turn.test:3478", username: "u", credential: "p" }],
            onSignal: { "$wsSend": { $var: "signal" } },
            onOpen: { $concat: ["up"] } } },
  { label: "rtc listen without onSignal (FAIL)", schemaRef: "$defs/exprFlat", expectValid: false,
    expr: { $rtc: "listen", timeout: 30000 } },
  { label: "rtcSignal peer must be a string, not a number-output expression (FAIL)", schemaRef: "$defs/exprFlat", expectValid: false,
    expr: { "$rtcSignal": { $add: [1, 2] }, data: { $var: "message.sig" } } },
  { label: "rtcSignal without data (FAIL)", schemaRef: "$defs/exprFlat", expectValid: false,
    expr: { "$rtcSignal": { $var: "message.from" } } },
  { label: "rtc value-mode holds only the peerless ops (FAIL)", schemaRef: "$defs/exprFlat", expectValid: false,
    expr: { $rtc: "connect", id: "peer" } },
  { label: "rtc send invalid channel (FAIL)", schemaRef: "$defs/exprFlat", expectValid: false,
    expr: { "$rtcSend": "peer", data: { n: 1 }, channel: "reliable" } },
  { label: "string-slot accepts rtc connect and rtc status (string-output) (PASS)", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { $concat: [{ "$rtcConnect": "peer" }, { "$rtcStatus": "peer" }] } },

  // DomNode: pointerLocked reads the live browser state rather than a context
  // var a listener used to push, so it is boolean-output.
  { label: "string-slot rejects pointerLocked (boolean-output) (FAIL)", schemaRef: "$defs/exprFlat", expectValid: false,
    expr: { $foreach: [1], item: { $pointerLocked: true }, do: "y" } },

  // WebAudioNode: a kind's settings are its value-mode variant's siblings, and
  // a clip, given as the value, takes the siblings every node takes.
  { label: "audio filter with its settings (valid)", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { "$audio": "filter", type: "highpass", frequency: 90, sources: [{ $var: "mic" }] } },
  { label: "audio gain refuses a filter's frequency (FAIL)", schemaRef: "$defs/exprFlat", expectValid: false,
    expr: { "$audio": "gain", frequency: 90 } },
  { label: "audio points from expressions (valid)", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { "$audio": "oscillator", frequency: [{ time: { $var: "t0" }, value: { $var: "from" } }, { time: { $add: [{ $var: "t0" }, 1] }, value: 440, curve: { $var: "curve" } }] } },
  { label: "audio point with a time that is no number (FAIL)", schemaRef: "$defs/exprFlat", expectValid: false,
    expr: { "$audio": "oscillator", frequency: [{ time: "soon", value: 440 }] } },
  { label: "audio point with an unknown curve (FAIL)", schemaRef: "$defs/exprFlat", expectValid: false,
    expr: { "$audio": "oscillator", frequency: [{ time: 1, value: 440, curve: "round" }] } },
  { label: "menu items from expressions (valid)", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { $menu: [{ label: { $concat: ["Edit ", { $var: "name" }] }, submenu: [
      { label: "Undo", role: { $var: "role" }, enabled: { $var: "dirty" }, do: { $var: "x" }, $catch: [] }, { $var: "fileItem" }, { label: "Recent", submenu: { $var: "recent" } },
    ] }] } },
  { label: "menu item with an unknown role (FAIL)", schemaRef: "$defs/exprFlat", expectValid: false,
    expr: { $menu: [{ label: "Edit", submenu: [{ role: "undoo" }] }] } },
  { label: "menu item enabled by a text (FAIL)", schemaRef: "$defs/exprFlat", expectValid: false,
    expr: { $menu: [{ label: "Edit", submenu: [{ label: "Undo", enabled: "yes" }] }] } },
  { label: "menu item with an unknown field (FAIL)", schemaRef: "$defs/exprFlat", expectValid: false,
    expr: { $menu: [{ label: "Edit", submenu: [{ label: "Undo", enable: true }] }] } },
  { label: "submenu item that is a step returning a number (FAIL)", schemaRef: "$defs/exprFlat", expectValid: false,
    expr: { $menu: [{ label: "Edit", submenu: [{ $length: "abc" }] }] } },
  { label: "audio unknown kind (FAIL)", schemaRef: "$defs/exprFlat", expectValid: false,
    expr: { "$audio": "reverb" } },
  { label: "audio clip source from an expression (valid)", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { "$audio": { $var: "kick" }, loop: true, volume: 0.6 } },
  { label: "audioDecode of fetched bytes (valid)", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { "$audioDecode": { "$fetch": "/sounds/kick.wav" } } },
  { label: "audioRender without do (FAIL)", schemaRef: "$defs/exprFlat", expectValid: false,
    expr: { "$audioRender": 30 } },

  // Keyless ops folded into the bare `cache`/`storage` key (value-mode).
  { label: "cache value-mode stats (valid)", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { $cache: "stats" } },
  { label: "cache value-mode invalid op (FAIL)", schemaRef: "$defs/exprFlat", expectValid: false,
    expr: { $cache: "wipe" } },
  { label: "cacheConnect keyed (driver value) still valid (valid)", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { "$cacheConnect": "redis", host: "localhost", port: 6379 } },

  // `cacheConnect` nests endpoint variants under each driver, the same shape as
  // `database connect`: port/user/password/db hang off `host`, not the driver.
  { label: "cacheConnect redis via url (valid)", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { "$cacheConnect": "redis", url: "rediss://u:p@h:6379/0", prefix: "app" } },
  { label: "cacheConnect redis host + its own siblings (valid)", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { "$cacheConnect": "redis", host: "h", port: 6379, user: "u", password: "p", db: 2 } },
  { label: "cacheConnect redis url + tls layers (valid)", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { "$cacheConnect": "redis", url: "rediss://h:6379", tls: { ca: "certs/redis.pem" } } },
  { label: "cacheConnect redis non-numeric port under host (FAIL)", schemaRef: "$defs/exprFlat", expectValid: false,
    expr: { "$cacheConnect": "redis", host: "h", port: "nope" } },
  { label: "cacheConnect memcached via servers list (valid)", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { "$cacheConnect": "memcached", servers: ["h1:11211", "h2:11211"], user: "u" } },
  { label: "cacheConnect memcached servers must be strings (FAIL)", schemaRef: "$defs/exprFlat", expectValid: false,
    expr: { "$cacheConnect": "memcached", servers: [11211] } },
  { label: "cacheConnect memory with its own siblings (valid)", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { "$cacheConnect": "memory", maxSize: 500, checkPeriod: 60 } },

  // `database connect` nests sibling-mode variants for the three ways to name an
  // endpoint (url / host / filename), so port/user/password/db are scoped to
  // `host` rather than sitting flat alongside the others.
  { label: "database connect via url alone (valid)", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { $database: "connect", connection: "main", url: "postgres://h:5432/app" } },
  // `connection` picks the connection on every database, table and query op.
  { label: "database close by connection (valid)", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { $database: "close", connection: "main" } },
  { label: "query picks its connection (valid)", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { $querySelect: "users", connection: "main" } },
  { label: "session login sets values on a new id in one step (valid)", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { $session: { user_id: { $var: "user.id" } }, regenerate: true } },
  // A slot typed by a Node's def takes its data or a step producing it, checked
  // by the step's output type; data is still checked against the def.
  { label: "menu item from a step (valid)", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { $menu: [{ $var: "fileMenu" }, { label: "Quit", role: "quit" }] } },
  { label: "menu item from a step returning a string (FAIL)", schemaRef: "$defs/exprFlat", expectValid: false,
    expr: { $menu: [{ $concat: ["File"] }] } },
  { label: "menu item data still checked against the def (FAIL)", schemaRef: "$defs/exprFlat", expectValid: false,
    expr: { $menu: [{ label: 5 }] } },
  // A `$catch` for the item's `do` names no op, so the item is still data.
  { label: "menu item with its own $catch is data (valid)", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { $menu: [{ label: "Boom", do: [{ $error: 500 }], $catch: [{ $upper: "x" }] }] } },
  { label: "menu item with its own $catch is still checked as an item (FAIL)", schemaRef: "$defs/exprFlat", expectValid: false,
    expr: { $menu: [{ label: 5, $catch: [{ $upper: "x" }] }] } },
  { label: "email list headers from a step (valid)", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { $email: "a@x.com", subject: "s", list: { $var: "listHeaders" } } },
  { label: "schema register takes a document from a step (valid)", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { $schema: "register", schema: { $file: "tables/users.json", data: true } } },
  { label: "database connect via host + its own siblings (valid)", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { $database: "connect", type: "pg", host: "h", port: 5432, user: "u", db: "app" } },
  { label: "database connect via filename (valid)", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { $database: "connect", type: "sqlite", filename: "app/data.db" } },
  // `tls` is a common sibling: HOW to connect, not where, so it rides along with
  // any of the three.
  { label: "database connect url + tls layers (valid)", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { $database: "connect", url: "postgres://h/app", tls: { ca: { $var: "ca" } } } },
  // The gating is what nesting buys: `port` is type-checked only in host's scope.
  { label: "database connect host with non-numeric port (FAIL)", schemaRef: "$defs/exprFlat", expectValid: false,
    expr: { $database: "connect", host: "h", port: "nope" } },
  { label: "database connect port as an expression under host (valid)", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { $database: "connect", type: "pg", host: "h", db: "app", port: { $var: "env.PGPORT" } } },
  { label: "database connect bad type enum (FAIL)", schemaRef: "$defs/exprFlat", expectValid: false,
    expr: { $database: "connect", type: "oracle", host: "h" } },
  // `tls` is boolean | string | object, and the enum constrains only the string
  // branch — so the editor rejects exactly what the runtime rejects.
  { label: "database connect tls true (valid)", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { $database: "connect", type: "pg", host: "h", db: "app", tls: true } },
  { label: "database connect tls string spelling (valid)", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { $database: "connect", type: "pg", host: "h", db: "app", tls: "require" } },
  { label: "database connect tls object (valid)", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { $database: "connect", type: "pg", host: "h", db: "app", tls: { rejectUnauthorized: false } } },
  { label: "database connect by host without a db (FAIL)", schemaRef: "$defs/exprFlat", expectValid: false,
    expr: { $database: "connect", type: "pg", host: "h" } },
  { label: "database connect tls arbitrary string (FAIL)", schemaRef: "$defs/exprFlat", expectValid: false,
    expr: { $database: "connect", type: "pg", host: "h", db: "app", tls: "banana" } },
  { label: "database connect tls as a bare PEM string (FAIL)", schemaRef: "$defs/exprFlat", expectValid: false,
    expr: { $database: "connect", type: "pg", host: "h", db: "app", tls: "-----BEGIN CERTIFICATE-----\nx\n-----END CERTIFICATE-----" } },
  { label: "cacheConnect redis tls arbitrary string (FAIL)", schemaRef: "$defs/exprFlat", expectValid: false,
    expr: { "$cacheConnect": "redis", host: "h", tls: "banana" } },
  { label: "storage value-mode keys (valid)", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { $storage: "keys" } },
  { label: "storage value-mode delete + session sibling (valid)", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { $storage: "delete", session: true } },
  // Sibling/handler-key collision: `session` is both a sibling (StorageNode) and a
  // handler key (SessionNode). Dispatch is gated by primary key.
  { label: "session sibling on storageGet (gated, valid)", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { "$storageGet": "cart", session: true } },
  { label: "session as its OWN op still validates (valid)", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { $session: { user_id: 123 } } },
  { label: "storage value-mode invalid op (FAIL)", schemaRef: "$defs/exprFlat", expectValid: false,
    expr: { $storage: "nuke" } },
  { label: "array-slot accepts storage keys (array-output) (PASS)", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { $concat: { $storage: "keys" } } },
  { label: "array-slot rejects storage delete (null-output) (FAIL)", schemaRef: "$defs/exprFlat", expectValid: false,
    expr: { $concat: { $storage: "delete" } } },

  // ElementNode per-tag attribute variants (value-mode, permissive: custom tags
  // and unknown attrs still pass; known attrs are type/enum-checked).
  { label: "element a with href + target (valid)", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { $tag: "a", href: "/x", target: "_blank", content: ["hi"] } },
  { label: "element input bad type enum (FAIL)", schemaRef: "$defs/exprFlat", expectValid: false,
    expr: { $tag: "input", type: "notatype" } },
  { label: "element custom tag accepted (valid)", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { $tag: "my-widget", foo: "bar", content: [] } },
  { label: "element unknown attr on div accepted (valid)", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { $tag: "div", "data-x": "1", "hx-get": "/y" } },
  { label: "element if-on-tag is gated, not LogicNode if (valid)", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { $tag: "div", if: { $var: "show" }, content: ["x"] } },
  // A slot listing several types, `object` among them, checks a data object's
  // values and an array's items, and an object with a `$` key as a step.
  { label: "multi-type slot: style from a step (valid)", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { $tag: "div", style: { $var: "s" } } },
  { label: "multi-type slot: broken step inside a style object (FAIL)", schemaRef: "$defs/exprFlat", expectValid: false,
    expr: { $tag: "div", style: { color: { $concta: 1 } } } },
  { label: "multi-type slot: broken step inside a class array (FAIL)", schemaRef: "$defs/exprFlat", expectValid: false,
    expr: { $tag: "div", class: ["a", { $concta: 1 }] } },
  { label: "multi-type slot: class map with a step value (valid)", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { $tag: "div", class: { active: { $var: "on" } } } },
  { label: "multi-type slot: a misspelled op in place of the value (FAIL)", schemaRef: "$defs/exprFlat", expectValid: false,
    expr: { $tag: "div", style: { $concta: 1 } } },

  // A slot with a declared inner shape takes that shape, or a step with an object output.
  { label: "properties slot from a step (valid)", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { "$windowBounds": { $var: "bounds" } } },
  { label: "properties slot from a string-output step (FAIL)", schemaRef: "$defs/exprFlat", expectValid: false,
    expr: { "$windowBounds": { $upper: "x" } } },
  { label: "properties slot keeps its shape for a literal (FAIL)", schemaRef: "$defs/exprFlat", expectValid: false,
    expr: { "$windowBounds": { widht: 900 } } },
  { label: "listen sw from a step (valid)", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { $listen: 3000, client: true, sw: { $var: "swConfig" }, do: [] } },

  { label: "element events from a step (valid)", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { $tag: "button", events: { $var: "handlers" } } },
  { label: "element events from a string-output step (FAIL)", schemaRef: "$defs/exprFlat", expectValid: false,
    expr: { $tag: "button", events: { $upper: "click" } } },
  { label: "element events map still checks its handlers (FAIL)", schemaRef: "$defs/exprFlat", expectValid: false,
    expr: { $tag: "button", events: { click: { do: [{ $concta: 1 }] } } } },

  // Map slots (`map: true`). The KEYS are names the node keeps verbatim; a key
  // without `$` is never an op, so one spelled like an op is just a name. Only
  // the VALUES are checked. The slot may also be a step resolving to an object.
  { label: "setVars: variable named `email` (valid)", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { $setVars: { email: "a@b.c" } } },
  { label: "setVars: variable named `fetch` holding a number (valid)", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { $setVars: { fetch: 3 } } },
  { label: "fetch: header named `email` (valid)", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { $fetch: "/api/x", headers: { email: "a@b.c" } } },
  { label: "runVar: param named `query` (valid)", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { $runVar: "steps", params: { query: "hi" } } },
  { label: "switch: a case key named `fetch` (valid)", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { $switch: { $var: "k" }, cases: { fetch: "matched" } } },
  // Values ARE still validated as expressions — this is new coverage, since the old
  // exprFlat routing left map values unchecked (exprFlat.additionalProperties: true).
  { label: "map value is a broken expression (FAIL)", schemaRef: "$defs/exprFlat", expectValid: false,
    expr: { $fetch: "/api/x", headers: { "X-Q": { $fetch: 3 } } } },
  { label: "map slot given a scalar (FAIL)", schemaRef: "$defs/exprFlat", expectValid: false,
    expr: { $fetch: "/api/x", headers: "nope" } },
  { label: "map slot given an array (FAIL)", schemaRef: "$defs/exprFlat", expectValid: false,
    expr: { $setVars: [{ a: 1 }] } },
  { label: "map slot from a $var (valid)", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { $runVar: "steps", params: { $var: "p" } } },
  { label: "headers from a step (valid)", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { $fetch: "/api/x", headers: { $var: "h" } } },
  { label: "map slot from a string-output step (FAIL)", schemaRef: "$defs/exprFlat", expectValid: false,
    expr: { $runVar: "steps", params: { $upper: "x" } } },
  { label: "setVars from an object step (valid)", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { $setVars: { $var: "defaults" } } },
  { label: "object slot from a string-output step (FAIL)", schemaRef: "$defs/exprFlat", expectValid: false,
    expr: { $parseGLTF: { $upper: "x" } } },
  { label: "object slot from an object-output step (valid)", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { $parseGLTF: { $deepMerge: [{ $var: "gltf" }, { buffers: [] }] } } },
  { label: "object slot given a string (FAIL)", schemaRef: "$defs/exprFlat", expectValid: false,
    expr: { $parseGLTF: "up" } },
  { label: "object slot data with a broken step inside (FAIL)", schemaRef: "$defs/exprFlat", expectValid: false,
    expr: { $parseGLTF: { json: { $concta: 1 }, buffers: [] } } },

  // Data objects: an object without a `$` key is data, and its values are checked.
  { label: "broken step inside a data object (FAIL)", schemaRef: "$defs/exprFlat", expectValid: false,
    expr: { $concat: [{ a: { b: { $concta: 1 } } }] } },
  { label: "steps inside nested data (valid)", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { $stringify: { a: { b: [{ c: { $var: "x" } }] } } } },
  { label: "broken step inside nested data in an undeclared sibling (FAIL)", schemaRef: "$defs/exprFlat", expectValid: false,
    expr: { $var: "x", extra: { deep: [{ $upper: { $concta: 1 } }] } } },

  // One op per step.
  { label: "two ops in one step (FAIL)", schemaRef: "$defs/exprFlat", expectValid: false,
    expr: { $concat: ["a"], $upper: "x" } },
  { label: "op plus global keys (valid)", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { $concat: ["a"], $as: "x", $catch: [{ $var: "error.message" }] } },
  { label: "two hyphenated ops in one step (FAIL)", schemaRef: "$defs/exprFlat", expectValid: false,
    expr: { "$storageGet": "a", "$storageSet": "b", value: 1 } },

  // `map: true, type: ["object", "array"]`: query `data` is the one slot whose
  // runtime takes a row map OR a list of them.
  { label: "query insert: row with an `email` column (valid)", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { $queryInsert: "users", data: { email: "a@b.c", name: "Bob" } } },
  { label: "query insert: many rows with `email` columns (valid)", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { $queryInsert: "users", data: [{ email: "a@b.c" }, { email: "c@d.e" }] } },
  { label: "query insert: data as a whole expression (valid)", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { $queryInsert: "users", data: { $var: "row" } } },
  { label: "query insert: rows must be objects, not scalars (FAIL)", schemaRef: "$defs/exprFlat", expectValid: false,
    expr: { $queryInsert: "users", data: ["a", "b"] } },

  // `concat` stringifies whatever it gets, so its items are untyped. Typing them
  // `string` sent expressions to exprFlat_string, which rejects every number-output
  // op — breaking the commonest CSS idiom, `{ $concat: [<number>, "px"] }`.
  { label: "concat with a literal number (valid)", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { $concat: [1, "px"] } },
  { label: "concat with a number-output expression (valid)", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { $concat: [{ $max: [0, { $var: "x" }] }, "px"] } },
  { label: "concat with a string-output expression (valid)", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { $concat: [{ $upper: { $var: "name" } }, "!"] } },
  { label: "concat of plain strings (valid)", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { $concat: ["Hello, ", { $var: "name" }] } },

  // `routes`, and every node inside it, is a literal tree or a step producing one,
  // told apart by a `$` key as the runtime's nodeAt does.
  { label: "routes as a literal tree (valid)", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { $routes: { children: { users: { methods: { GET: { $file: "pages/users.json" } } } } } } },
  { label: "routes from a var expression (valid)", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { $routes: { $var: "routes" } } },
  { label: "routes from a file expression (valid)", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { $routes: { $file: "routes.json", data: true } } },
  { label: "routes literal tree with a bad method (FAIL)", schemaRef: "$defs/exprFlat", expectValid: false,
    expr: { $routes: { methods: { FETCH: { $file: "x.json" } } } } },
  { label: "a route node from a var (valid)", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { $routes: { children: { admin: { $var: "adminRoutes" } } } } },
  { label: "a route node from an $if (valid)", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { $routes: { children: { admin: { $if: { $var: "session.admin" }, then: { $var: "adminRoutes" } } } } } },
  { label: "a route node with its own if guard (FAIL)", schemaRef: "$defs/exprFlat", expectValid: false,
    expr: { $routes: { children: { admin: { if: { $var: "session.admin" }, methods: { GET: { $file: "a.json" } } } } } } },
  { label: "a route node with a misspelled key (FAIL)", schemaRef: "$defs/exprFlat", expectValid: false,
    expr: { $routes: { children: { users: { method: { GET: { $file: "u.json" } } } } } } },
  // A route file is a step wrapping the tree, so it matches the root via `steps`.
  // `_routeNode` is underscored and therefore NOT a root branch.
  { label: "a route file, tree wrapped in a step (valid)", schemaRef: "", expectValid: true,
    expr: [{ $routes: { children: { email: { methods: { GET: { do: [{ response: "x" }] } } } } } }] },  { label: "a wrapped tree with a handler-key segment name (valid)", schemaRef: "", expectValid: true,
    expr: { $routes: { children: { email: { methods: { GET: { $file: "x.json" } } } } } } },
  { label: "root no longer masks a broken step (FAIL)", schemaRef: "", expectValid: false,
    expr: { $email: { a: {} }, body: { b: {} } } },

  // `required` siblings. Reported on the step itself, at any nesting depth, and
  // never inside a map (a column/variable named `email` is a name).
  { label: "email without a subject (FAIL)", schemaRef: "$defs/exprFlat", expectValid: false,
    expr: { $email: "a@b.c", body: "hi" } },
  { label: "email with a subject (valid)", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { $email: "a@b.c", subject: "Hi", body: "hi" } },
  { label: "email without a subject, nested in steps (FAIL)", schemaRef: "$defs/steps", expectValid: false,
    expr: [{ $if: { $var: "x" }, then: [{ $email: "a@b.c" }] }] },
  { label: "attachment without content (FAIL)", schemaRef: "$defs/exprFlat", expectValid: false,
    expr: { $email: "a@b.c", subject: "Hi", attachments: [{ filename: "a.pdf" }] } },
  { label: "attachment without a filename is fine, it defaults (valid)", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { $email: "a@b.c", subject: "Hi", attachments: [{ content: { $var: "pdf" } }] } },
  // The required marker must not leak into maps or data rows.
  { label: "a variable named `email` needs no subject (valid)", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { $setVars: { email: "a@b.c" } } },
  { label: "a row with an `email` column needs no subject (valid)", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { $queryInsert: "users", data: [{ email: "a@b.c" }] } },

  // WebPushNode: the subscription is the value; the keys derive from the app secret.
  { label: "webpush to a stored subscription (valid)", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { $webpush: { $var: "row.subscription" }, subject: "mailto:a@b.c", title: "Hi", data: { url: "/inbox" }, badge: "/b.png" } },
  { label: "webpush with keys of the app's own (valid)", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { $webpush: { $var: "sub" }, subject: "mailto:a@b.c", publicKey: "p", privateKey: "k", title: "Hi" } },
  { label: "webpush with true as its value (FAIL)", schemaRef: "$defs/exprFlat", expectValid: false,
    expr: { $webpush: true, subject: "mailto:a@b.c", title: "Hi" } },
  { label: "webpush without a subject (FAIL)", schemaRef: "$defs/exprFlat", expectValid: false,
    expr: { $webpush: { $var: "sub" }, title: "Hi" } },
  { label: "string-slot accepts webpushKey (PASS)", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { $concat: ["key: ", { $webpushKey: true }] } },

  // A listener's `sw` settings resolve at listen time; per-event steps go under `events`.
  { label: "sw config with routes and events (valid)", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { $listen: 3000, client: true, do: [], sw: {
      precache: ["/offline.html"],
      routes: [
        { path: "/jexs/chunks/**", strategy: "cache-first" },
        { path: ["/", "/**"], strategy: "network-first", fallback: "/offline.html" },
      ],
      skipWaiting: true,
      claim: true,
      events: {
        push: [{ "$swNotify": { $var: "push.title" }, actions: [{ action: "open", title: "Open" }] }],
        notificationclick: { "$swOpen": { $var: "notification.data.url" } },
      },
    } } },
  { label: "sw route with an unknown strategy (FAIL)", schemaRef: "$defs/exprFlat", expectValid: false,
    expr: { $listen: 3000, client: true, do: [], sw: { routes: [{ path: "/**", strategy: "fastest" }] } } },
  { label: "sw route without a strategy (FAIL)", schemaRef: "$defs/exprFlat", expectValid: false,
    expr: { $listen: 3000, client: true, do: [], sw: { routes: [{ path: "/**" }] } } },
  { label: "sw route without a path (FAIL)", schemaRef: "$defs/exprFlat", expectValid: false,
    expr: { $listen: 3000, client: true, do: [], sw: { routes: [{ strategy: "cache-first" }] } } },
  { label: "sw settings from expressions (valid)", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { $listen: 3000, client: true, do: [], sw: { precache: { $var: "urls" }, routes: { $var: "routes" } } } },
  { label: "sw events from an expression (valid)", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { $listen: 3000, client: true, do: [], sw: { events: { $file: "sw-events.json", data: true } } } },
  { label: "sw events from an unknown op (FAIL)", schemaRef: "$defs/exprFlat", expectValid: false,
    expr: { $listen: 3000, client: true, do: [], sw: { events: { $fiel: "sw-events.json" } } } },
  { label: "sw event name misspelled (FAIL)", schemaRef: "$defs/exprFlat", expectValid: false,
    expr: { $listen: 3000, client: true, do: [], sw: { events: { notifcationclick: { "$swOpen": "/" } } } } },
  { label: "sw fetch is not an event (FAIL)", schemaRef: "$defs/exprFlat", expectValid: false,
    expr: { $listen: 3000, client: true, do: [], sw: { events: { fetch: { "$swPost": 1 } } } } },
  { label: "sw handlers outside events (FAIL)", schemaRef: "$defs/exprFlat", expectValid: false,
    expr: { $listen: 3000, client: true, do: [], sw: { push: { "$swNotify": "Hi" } } } },
  { label: "sw event steps are checked (FAIL)", schemaRef: "$defs/exprFlat", expectValid: false,
    expr: { $listen: 3000, client: true, do: [], sw: { events: { push: { "$swNotify": "Hi", requireInteraction: "yes" } } } } },

  // `steps: true` takes an array of expressions OR a single one, since runSteps
  // normalizes a lone expression into a one-step sequence. Both stay type-checked;
  // an untyped slot would accept anything at all.
  { label: "steps slot: an array of expressions (valid)", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { $interval: "start", rate: 16.667, id: "game", do: [{ $var: "dt" }, { $var: "count" }] } },
  { label: "steps slot: a single expression (valid)", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { $interval: "start", rate: 16.667, id: "game", do: { $var: "dt" } } },
  { label: "steps slot: a scalar is still not an expression (FAIL)", schemaRef: "$defs/exprFlat", expectValid: false,
    expr: { $interval: "start", rate: 16.667, id: "game", do: 42 } },
  { label: "steps slot: an array of scalars (FAIL)", schemaRef: "$defs/exprFlat", expectValid: false,
    expr: { $interval: "start", rate: 16.667, id: "game", do: [42] } },
  { label: "steps slot: a malformed expression is caught (FAIL)", schemaRef: "$defs/exprFlat", expectValid: false,
    expr: { $interval: "start", rate: 16.667, id: "game", do: { $concat: "not-an-array" } } },
  { label: "interval start without do (FAIL)", schemaRef: "$defs/exprFlat", expectValid: false,
    expr: { $interval: "start", id: "game", rate: 16.667 } },
  { label: "interval stop needs no do (valid)", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { $interval: "stop", id: "game" } },
  // The period is `every` (a duration) or `rate` (ms), never both and never neither.
  { label: "interval start with every (valid)", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { $interval: "start", id: "poll", every: "30s", do: [{ $var: "x" }] } },
  { label: "interval start with rate (valid)", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { $interval: "start", id: "game", rate: 16, do: [{ $var: "x" }] } },
  { label: "interval start with both every and rate (FAIL)", schemaRef: "$defs/exprFlat", expectValid: false,
    expr: { $interval: "start", id: "x", every: "30s", rate: 16, do: [{ $var: "x" }] } },
  { label: "interval start with no period (FAIL)", schemaRef: "$defs/exprFlat", expectValid: false,
    expr: { $interval: "start", id: "x", do: [{ $var: "x" }] } },
  { label: "interval every as a number (FAIL)", schemaRef: "$defs/exprFlat", expectValid: false,
    expr: { $interval: "start", id: "x", every: 30, do: [{ $var: "x" }] } },
  { label: "interval every not a duration (FAIL)", schemaRef: "$defs/exprFlat", expectValid: false,
    expr: { $interval: "start", id: "x", every: "soon", do: [{ $var: "x" }] } },
  { label: "interval rate as a string (FAIL)", schemaRef: "$defs/exprFlat", expectValid: false,
    expr: { $interval: "start", id: "x", rate: "30s", do: [{ $var: "x" }] } },
  { label: "interval stop takes no period (FAIL)", schemaRef: "$defs/exprFlat", expectValid: false,
    expr: { $interval: "stop", id: "x", every: "30s" } },
  // The universal `$catch` is a steps slot too, so it takes either shape, and is
  // held to the same rule: a step is an expression, never a bare value.
  { label: "catch as a single expression (valid)", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { $fetch: "/api/x", $catch: { $var: "error.message" } } },
  { label: "catch as a scalar (FAIL)", schemaRef: "$defs/exprFlat", expectValid: false,
    expr: { $fetch: "/api/x", $catch: "failed" } },
  { label: "catch as an array of scalars (FAIL)", schemaRef: "$defs/exprFlat", expectValid: false,
    expr: { $fetch: "/api/x", $catch: ["failed"] } },

  // A slot typed by a def with a single type takes a step returning that def,
  // its type with no declared shape, or an unknown output. One whose def lists
  // types under `anyOf` takes a step returning any of them.
  { label: "menu item from a var", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { $menu: [{ $var: "item" }] } },
  { label: "menu item from an op returning an object of no declared shape", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { $menu: [{ $deepMerge: [{ $var: "base" }, { label: "Quit" }] }] } },
  { label: "menu item from an op returning the body of a fetch (any)", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { $menu: [{ $fetch: "/menu.json" }] } },
  { label: "query rows from an op returning an array", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { $queryInsert: "t", data: { $map: { $var: "list" }, do: { $var: "item" } } } },
  { label: "a step may carry an empty key", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { $var: "a", "": 1 } },

  // A color slot takes a hex string, a color array (whose numbers may be steps),
  // or a step returning a string, a `_color`, or an array of no declared shape,
  // as the vector ops that scale and blend one do.
  { label: "color from a vector op", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { $toHex: { $vectorScale: [{ $var: "sun" }, 0.5] } } },
  { label: "render color from a vector op", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { "$entityAdd": "spark", color: { $vectorLerp: [[1, 0, 0, 1], { $var: "b" }, 0.5] } } },
  { label: "ambient color from a vector op", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { "$glSettings": true, ambientColor: { $vectorScale: [{ $var: "sky" }, 1.18] } } },
  { label: "padStart takes a number", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { $padStart: [{ $floor: { $var: "seconds" } }, 2], pad: "0" } },
  { label: "padStart from an op returning an array", schemaRef: "$defs/exprFlat", expectValid: false,
    expr: { $padStart: [{ $keys: { $var: "o" } }, 2] } },
  { label: "color as hex", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { $toHex: "#3366ff" } },
  { label: "color as array with a step inside", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { $toHex: [{ $var: "r" }, 0.4, 1] } },
  { label: "color from an op returning _color", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { $toHex: { $lighten: ["#3366ff", 0.2] } } },
  { label: "color from an op returning a string", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { $toRgb: { $concat: ["#", "fff"] } } },
  { label: "color from a var", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { $mix: [{ $var: "a" }, { $toRgb: "#000" }, 0.5] } },
  { label: "color from an array of no declared shape", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { $toHex: { $slice: [{ $var: "rgba" }, 0, 3] } } },

  // A vector slot takes `[x, y, z?]` (whose numbers may be steps) or a step
  // returning a `_vec`; an element slot a CSS selector or a step returning an
  // `_element`, as every DOM op that acts on one does. A render color takes a
  // `_color`, as the color ops return one.
  { label: "vector from an op returning _vec", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { "$vectorAdd": [[1, 2], { "$vectorNormalize": { $var: "d" } }] } },
  { label: "vector with a step inside", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { "$vectorScale": [[{ $var: "vx" }, 0, 0], 2] } },
  { label: "entity translation from a vector op", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { "$entityAdd": "p", translation: { "$vectorAdd": [[1, 2], [3, 4]] } } },
  { label: "vector of any length, such as an embedding", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { "$vectorDot": [[0.1, 0.2, 0.3, 0.4, 0.5], { $var: "query" }], dims: 5 } },
  { label: "vector dims as a list", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { "$vectorAdd": [[1, 2], [3, 4, 5]], dims: [2, 3] } },
  { label: "entityMove takes a translation", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { "$entityMove": "p", translation: [4, 0] } },
  { label: "render color from a color op", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { "$entityAdd": "spark", color: { $toRgb: "#ff8800" } } },
  { label: "render color as rgb without alpha", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { "$entityUpdate": "spark", color: [1, 0.5, 0] } },
  { label: "raycast from vectors", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { "$physicsRaycast": true, from: { $var: "p" }, dir: { "$vectorDirection": [{ $var: "a" }, { $var: "b" }] } } },
  { label: "element from an op returning _element", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { $addClass: [{ $closest: [{ $var: "target" }, "li"] }, "open"] } },
  { label: "element ops chain", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { $setProp: [{ $addClass: ["#status", "busy"] }, "textContent", "Saving"] } },
  { label: "element as a selector", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { $focus: "#name" } },
  { label: "insertHtml at an index", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { $insertHtml: ["#todo", { $runVar: "row" }], index: 2 } },
  { label: "insertHtml with both index and position", schemaRef: "$defs/exprFlat", expectValid: false,
    expr: { $insertHtml: ["#todo", "<li></li>"], index: 2, position: "after" } },
  { label: "moveElement to an unknown position", schemaRef: "$defs/exprFlat", expectValid: false,
    expr: { $moveElement: [{ $var: "row" }, "#todo"], position: "inside" } },
  { label: "moveElement with a non-number index", schemaRef: "$defs/exprFlat", expectValid: false,
    expr: { $moveElement: [{ $var: "row" }, "#todo"], index: "first" } },
  { label: "event handler with a target selector", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { $tag: "ul", events: { dragover: { target: "li, ul", preventDefault: true, do: [{ $var: "side" }] } } } },
  { label: "event handler options from expressions", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { $tag: "ul", events: { click: { target: { $var: "rows" }, preventDefault: { $var: "modal" }, do: [{ $var: "index" }] } } } },
  { label: "event handler target that is not a string", schemaRef: "$defs/exprFlat", expectValid: false,
    expr: { $tag: "ul", events: { click: { target: 3, do: [{ $var: "index" }] } } } },
  { label: "setAttr with a listed attribute", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { $setAttr: ["#menu", "aria-expanded", true] } },
  { label: "setAttr with an unlisted data attribute", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { $setAttr: ["#row", "data-id", 7] } },
  { label: "getAttr with the name from an expression", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { $getAttr: [{ $var: "target" }, { $concat: ["data-", { $var: "key" }] }] } },
  { label: "getAttr with a number for the name", schemaRef: "$defs/exprFlat", expectValid: false,
    expr: { $getAttr: ["#row", 7] } },
  { label: "querySelectorAll inside an element", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { $querySelectorAll: ":scope > li", in: { $closest: [{ $var: "target" }, "ul"] } } },

  // A slot of several types takes a step returning any of them.
  { label: "boolean-or-string slot from a boolean-output step", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { $tag: "div", hidden: { $not: { $var: "open" } } } },
  { label: "number-or-string slot from a number-output step", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { $tag: "div", tabindex: { $add: [1, 2] } } },
  { label: "string-or-boolean slot from a var", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { "$windowClose": { $var: "w" } } },

  // A step is validated through exprFlat; its byKey entry checks the siblings
  // only, leaving the primary value to exprFlat (each value checked once).
  { label: "byKey alone leaves the primary value to exprFlat", schemaRef: "byKey/eq", expectValid: true,
    expr: { $eq: [1] } },

  // Should fail
  { label: "menu item from an op returning another object shape (_fetchResponse)", schemaRef: "$defs/exprFlat", expectValid: false,
    expr: { $menu: [{ $fetch: "/menu.json", full: true }] } },
  { label: "query rows from an op returning a number", schemaRef: "$defs/exprFlat", expectValid: false,
    expr: { $queryInsert: "t", data: { $length: "abc" } } },
  { label: "color from an op returning a number", schemaRef: "$defs/exprFlat", expectValid: false,
    expr: { $toHex: { $length: "abc" } } },
  { label: "color from an op returning another shape (_vec)", schemaRef: "$defs/exprFlat", expectValid: false,
    expr: { $toHex: { "$vectorNormalize": { $var: "v" } } } },
  { label: "render color from a cross product", schemaRef: "$defs/exprFlat", expectValid: false,
    expr: { "$entityAdd": "spark", color: { $vectorCross: [{ $var: "a" }, { $var: "b" }] } } },
  { label: "color from an op returning an inline-shaped array", schemaRef: "$defs/exprFlat", expectValid: false,
    expr: { $luminance: { $split: ["a,b", ","] } } },
  { label: "color tuple slot from an op returning a number", schemaRef: "$defs/exprFlat", expectValid: false,
    expr: { $contrast: ["#000", { $length: "abc" }] } },
  { label: "color array too short", schemaRef: "$defs/exprFlat", expectValid: false,
    expr: { $toHex: [1, 2] } },
  { label: "vector from an op returning another object shape (_fetchResponse)", schemaRef: "$defs/exprFlat", expectValid: false,
    expr: { "$vectorNormalize": { $fetch: "/v", full: true } } },
  { label: "vector with no components", schemaRef: "$defs/exprFlat", expectValid: false,
    expr: { "$vectorAdd": [[], [0, 0]] } },
  { label: "entity translation with four components", schemaRef: "$defs/exprFlat", expectValid: false,
    expr: { "$entityAdd": "p", translation: [1, 2, 3, 4] } },
  { label: "vector as an object", schemaRef: "$defs/exprFlat", expectValid: false,
    expr: { "$vectorNormalize": { x: 1, y: 0 } } },
  { label: "render color from an op returning a _vec", schemaRef: "$defs/exprFlat", expectValid: false,
    expr: { "$glParticle": true, color: { "$vectorNormalize": { $var: "v" } } } },
  { label: "render color too short", schemaRef: "$defs/exprFlat", expectValid: false,
    expr: { "$entityAdd": "spark", color: [1, 0] } },
  { label: "entity translation from an op returning a _color", schemaRef: "$defs/exprFlat", expectValid: false,
    expr: { "$entityUpdate": "p", translation: { $toRgb: "#ffffff" } } },
  { label: "impulse from an op returning a _color", schemaRef: "$defs/exprFlat", expectValid: false,
    expr: { "$physicsApply": "p", impulse: { $lighten: ["#000000", 0.1] } } },
  { label: "render color as a hex string", schemaRef: "$defs/exprFlat", expectValid: false,
    expr: { "$entityAdd": "spark", color: "#ff8800" } },
  { label: "element from an op returning a _vec", schemaRef: "$defs/exprFlat", expectValid: false,
    expr: { $addClass: [{ "$vectorNormalize": { $var: "v" } }, "x"] } },
  { label: "element from an op returning a number", schemaRef: "$defs/exprFlat", expectValid: false,
    expr: { $focus: { $length: "abc" } } },
  { label: "boolean-or-string slot from an array-output step", schemaRef: "$defs/exprFlat", expectValid: false,
    expr: { $tag: "div", hidden: { $keys: { $var: "o" } } } },
  { label: "number-or-string slot from a boolean-output step", schemaRef: "$defs/exprFlat", expectValid: false,
    expr: { $tag: "div", tabindex: { $eq: [1, 1] } } },
  { label: "string-or-boolean slot from a number-output step", schemaRef: "$defs/exprFlat", expectValid: false,
    expr: { "$windowClose": { $length: "abc" } } },
  { label: "eq tuple too short", schemaRef: "$defs/exprFlat", expectValid: false,
    expr: { $eq: [1] } },
  { label: "between tuple too short", schemaRef: "$defs/exprFlat", expectValid: false,
    expr: { $between: [10, 1] } },
  { label: "as must be string (exprFlat)", schemaRef: "$defs/exprFlat", expectValid: false,
    expr: { $if: { $var: "x" }, $as: 42 } },
  { label: "stream write to a stream from $stream", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { $streamWrite: [{ $stream: [] }, 1] } },
  { label: "stream write to an op returning a number", schemaRef: "$defs/exprFlat", expectValid: false,
    expr: { $streamWrite: [{ $length: "abc" }, 1] } },
  { label: "stream close of a stream in a var", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { $streamClose: { $var: "out" }, error: "failed" } },
  { label: "stream close of a data object", schemaRef: "$defs/exprFlat", expectValid: false,
    expr: { $streamClose: {} } },
  { label: "push onto a stream, which only streamWrite writes", schemaRef: "$defs/exprFlat", expectValid: false,
    expr: { $push: [{ $stream: [] }, 1] } },
  { label: "map over a stream from $stream", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { $map: { $stream: [1, 2] }, do: { $var: "item" } } },
  { label: "foreach over an array of steps", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { $foreach: [{ $var: "a" }, 2], do: { $var: "item" } } },
  { label: "reduce over a var", schemaRef: "$defs/exprFlat", expectValid: true,
    expr: { $reduce: { $var: "events" }, do: { $var: "item" }, initial: [] } },
  { label: "map over an op returning a number", schemaRef: "$defs/exprFlat", expectValid: false,
    expr: { $map: { $length: "abc" }, do: { $var: "item" } } },
  { label: "filter over a string", schemaRef: "$defs/exprFlat", expectValid: false,
    expr: { $filter: "abc", do: true } },
  { label: "find over a literal array still checks its steps", schemaRef: "$defs/exprFlat", expectValid: false,
    expr: { $find: [{ $eq: [1] }], do: true } },
];

// Register the full schema so $ref into $defs (for nested expressions) resolves.
ajv.addSchema(schema, "jexs://combined");

let pass = 0, fail = 0;
for (const c of cases) {
  // Validate via $ref into the registered schema, so $defs/anyVal etc. resolve.
  // An empty schemaRef means the document root (`#`, not `#/`, which would point
  // at a property named ""), i.e. what an editor applies to a whole file.
  const validate = ajv.compile({
    $ref: c.schemaRef === "" ? "jexs://combined#" : `jexs://combined#/${c.schemaRef}`,
  });
  const ok = validate(c.expr);
  const expectedLabel = c.expectValid ? "valid" : "invalid";
  const actualLabel = ok ? "valid" : "invalid";
  const passed = ok === c.expectValid;
  if (passed) {
    console.log(`PASS   ${c.label}: ${actualLabel}`);
    pass++;
  } else {
    console.log(`FAIL   ${c.label}: expected ${expectedLabel}, got ${actualLabel}`);
    if (validate.errors) {
      for (const e of validate.errors) console.log(`         ${e.instancePath || "/"}: ${e.message}`);
    }
    fail++;
  }
}

console.log(`\n${pass} passed, ${fail} failed.`);

process.exit(fail > 0 ? 1 : 0);
