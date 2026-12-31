/**
 * End-to-end tests for the Jexs MCP server.
 *
 * Plain ESM, not TypeScript, because @jexs/mcp is a 100% JSON package: it ships
 * no source to compile and no tsconfig, and a .ts test here would be the only
 * TypeScript in it. `test-driver.mjs` beside it is JavaScript for the same
 * reason. Types come from JSDoc, which the editor reads without a build step.
 *
 * The server is a JSON app, so there is nothing to unit-test in isolation: it is
 * exercised the way a client uses it, by spawning `jexs run @jexs/mcp` and
 * speaking NDJSON JSON-RPC over stdio. Requires a built repo (`npm run build`),
 * since it runs the compiled CLI and reads the generated `.jexs/` schemas.
 *
 * The single most important assertion here is that EVERY request gets a
 * response. A handler that throws used to leave the client waiting forever with
 * only a stderr line to show for it, which is how a completely dead
 * `inspect_file` went unnoticed through a release.
 */
import { test, before, after, describe } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

/**
 * @typedef {object} RpcResponse
 * @property {number|string} [id]
 * @property {{ content?: Array<{ type: string, text: string }>, isError?: boolean, [k: string]: unknown }} [result]
 * @property {{ code: number, message: string }} [error]
 */

/** @type {import("node:child_process").ChildProcessWithoutNullStreams} */
let child;
/** @type {Map<number, (r: RpcResponse) => void>} */
const pending = new Map();
let nextId = 1;

/**
 * Send one request and wait for the response with the matching id.
 * @param {string} method
 * @param {unknown} [params]
 * @param {number} [timeoutMs]
 * @returns {Promise<RpcResponse>}
 */
function rpc(method, params, timeoutMs = 15000) {
  const id = nextId++;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`no response to ${method} (id ${id}) within ${timeoutMs}ms`));
    }, timeoutMs);
    pending.set(id, r => { clearTimeout(timer); resolve(r); });
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, ...(params ? { params } : {}) }) + "\n");
  });
}

/**
 * Call a tool and return its text content.
 * @param {string} name
 * @param {Record<string, unknown>} [args]
 * @returns {Promise<{ text: string, isError: boolean }>}
 */
async function callTool(name, args = {}) {
  const r = await rpc("tools/call", { name, arguments: args });
  assert.equal(r.error, undefined, `tools/call ${name} returned a JSON-RPC error: ${JSON.stringify(r.error)}`);
  const text = r.result?.content?.[0]?.text;
  assert.equal(typeof text, "string", `tools/call ${name} returned no text content`);
  return { text, isError: r.result?.isError === true };
}

before(async () => {
  child = spawn("node", ["server/dist/cli.js", "run", "@jexs/mcp"], { cwd: repoRoot });

  let buf = "";
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", chunk => {
    buf += chunk;
    let nl;
    while ((nl = buf.indexOf("\n")) !== -1) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      // Anything non-JSON on stdout corrupts the protocol stream, so it is a
      // failure rather than something to skip past.
      const msg = JSON.parse(line);
      if (typeof msg.id === "number") {
        pending.get(msg.id)?.(msg);
        pending.delete(msg.id);
      }
    }
  });

  const init = await rpc("initialize", {
    protocolVersion: "2024-11-05",
    capabilities: {},
    clientInfo: { name: "mcp.test", version: "0" },
  }, 30000);
  assert.equal(init.error, undefined);
});

after(() => {
  child?.kill();
});

describe("protocol", () => {
  test("initialize echoes a supported protocol version and identifies itself", async () => {
    const r = await rpc("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "t", version: "0" } });
    assert.equal(r.result.protocolVersion, "2024-11-05");
    assert.equal(r.result.serverInfo.name, "jexs");
    assert.match(r.result.serverInfo.version, /^\d+\.\d+\.\d+/, "serverInfo.version should come from the package, not a placeholder");
    assert.match(String(r.result.instructions), /var/, "instructions should teach the read/write model");
  });

  test("an unsupported protocol version is answered with one the server speaks", async () => {
    const r = await rpc("initialize", { protocolVersion: "1999-01-01", capabilities: {}, clientInfo: { name: "t", version: "0" } });
    assert.notEqual(r.result.protocolVersion, "1999-01-01");
  });

  test("ping answers", async () => {
    const r = await rpc("ping");
    assert.deepEqual(r.result, {});
  });

  test("an unknown method is a JSON-RPC error, not a hang", async () => {
    const r = await rpc("does/not/exist");
    assert.equal(r.error?.code, -32601);
  });

  test("tools/list advertises every tool", async () => {
    const r = await rpc("tools/list");
    const names = (r.result?.tools ?? []).map(t => t.name).sort();
    assert.deepEqual(names, [
      "describe_def", "describe_expression", "inspect_file", "list_nodes",
      "resolve_expression", "search_expressions", "validate_file",
    ]);
  });

  test("an unknown tool reports itself instead of throwing", async () => {
    const { text, isError } = await callTool("no_such_tool");
    assert.ok(isError);
    assert.match(text, /Unknown tool/);
  });

  test("the dispatch switch carries the backstop catch", () => {
    // Structural, because inducing a throw in `initialize` or `ping` means
    // damaging the template. A failing TOOL is caught on its own step and
    // answered as `{ content, isError }`; every other method has nothing left to
    // send but a JSON-RPC error, and that only happens if this catch is here.
    // Verified by hand: forcing a throw inside the `ping` case returns -32603.
    const entry = JSON.parse(readFileSync(path.join(repoRoot, "mcp", "src", "index.json"), "utf8"));
    const listen = entry[entry.length - 1];
    assert.ok(listen.$stdioListen, "the last step should be the stdio listener");
    assert.equal(listen["on-error"], undefined, "a step-level catch covers this; on-error would be a second mechanism for the same job");
    const dispatch = listen.onMessage[1];
    assert.ok(dispatch.$switch, "onMessage[1] should be the method switch");
    assert.ok(Array.isArray(dispatch.$catch), "the method switch needs a catch, or a throw outside tools/call goes unanswered");
  });
});

describe("describe_expression", () => {
  test("names the owning class and package, with or without the `$`", async () => {
    const { text } = await callTool("describe_expression", { name: "map" });
    assert.match(text, /IteratorNode\.map/);
    assert.match(text, /@jexs\/core/);
    assert.equal((await callTool("describe_expression", { name: "$map" })).text, text);
  });

  test("includes a sibling it shares with others (`clone`)", async () => {
    const { text } = await callTool("describe_expression", { name: "sort" });
    assert.match(text, /clone/);
  });

  test("marks required siblings", async () => {
    const { text } = await callTool("describe_expression", { name: "map" });
    assert.match(text, /do \(required\)/);
  });

  test("says which expression an option or an event belongs to", async () => {
    const { text, isError } = await callTool("describe_expression", { name: "keydown" });
    assert.ok(isError);
    assert.match(text, /^Unknown expression: keydown\nIt is an option:\n {2}- \$tag > events\.keydown: .*event\.code/);
  });

  test("includes per-variant siblings with their own descriptions", async () => {
    // These live in `allOf` branches; the flat `properties` has only empty stubs.
    const { text } = await callTool("describe_expression", { name: "schema" });
    assert.match(text, /path \[only with \$schema: "register"\]/);
    assert.match(text, /Directory of schema documents to register/);
  });

  test("resolves a global step key", async () => {
    for (const key of ["as", "return", "catch", "then", "bubble"]) {
      const { text, isError } = await callTool("describe_expression", { name: key });
      assert.equal(isError, false, `global key "${key}" should resolve`);
      assert.match(text, /global step key/);
    }
  });

  test("names the shape an operation returns, when it declares one", async () => {
    const { text } = await callTool("describe_expression", { name: "database" });
    assert.match(text, /`connect` -> #\/\$defs\/_dbConnection/);
    const def = await callTool("describe_def", { name: "_dbConnection" });
    assert.equal(def.isError, false);
    assert.match(def.text, /filename/);
  });

  test("suggests a near match for a typo", async () => {
    const { text, isError } = await callTool("describe_expression", { name: "mpa" });
    assert.ok(isError);
    assert.match(text, /Did you mean.*\bmap\b/);
  });
});

describe("search_expressions", () => {
  /**
   * The expressions a search gives, in order.
   * @param {string} query
   */
  const found = async query => [...(await callTool("search_expressions", { query })).text.matchAll(/^\$(\w+) {2}\(/gm)].map(m => m[1]);

  test("finds them by name, with package attribution", async () => {
    const { text } = await callTool("search_expressions", { query: "sort" });
    for (const name of ["sort", "sortBy"]) assert.match(text, new RegExp(`^\\$${name} {2}\\(@jexs/core / `, "m"));
  });

  test("restricts to a package", async () => {
    const { text } = await callTool("search_expressions", { query: "entity", package: "@jexs/physics" });
    assert.match(text, /entityAdd/);
    assert.doesNotMatch(text, /@jexs\/core/);
  });

  test("finds a page event under the option that takes it, by name or by what happens", async () => {
    for (const query of ["keydown", "key pressed", "keyboard"]) {
      const { text } = await callTool("search_expressions", { query });
      assert.match(text, /^\$tag [\s\S]*?\n {4}> events\.keydown: .*event\.code/m, query);
    }
  });

  test("looks for each word on its own, in any order", async () => {
    assert.equal((await found("duplicates remove"))[0], "unique");
    assert.equal((await found("numbers add up"))[0], "add");
    assert.ok((await found("camera follow player")).includes("glCamera"));
  });

  test("finds what is meant by everyday words", async () => {
    assert.ok((await found("save data in the browser")).includes("storageSet"));
    assert.ok((await found("loop over a list")).includes("foreach"));
  });

  test("looks for the closest word when one is misspelled, and says so", async () => {
    const { text } = await callTool("search_expressions", { query: "keyborad" });
    assert.match(text, /^Nothing has "keyborad", so this looks for "keyboard"/);
    assert.match(text, /events\.keydown/);
    assert.equal((await found("physics colision")).some(name => name.startsWith("collision")), true);
  });

  test("says so when nothing matches", async () => {
    const { text } = await callTool("search_expressions", { query: "zzzzqqqq" });
    assert.match(text, /No expression matches "zzzzqqqq"/);
  });
});

describe("describe_def", () => {
  test("returns a known def", async () => {
    const { text, isError } = await callTool("describe_def", { name: "_routeNode" });
    assert.equal(isError, false);
    assert.match(text, /_routeNode/);
  });

  test("suggests the underscored name for a bare one", async () => {
    const { text, isError } = await callTool("describe_def", { name: "routeNode" });
    assert.ok(isError);
    assert.match(text, /Did you mean.*_routeNode/);
  });
});

describe("inspect_file", () => {
  test("reports the expressions a file uses", async () => {
    const { text, isError } = await callTool("inspect_file", { filePath: "mcp/test/fixtures/valid.json" });
    assert.equal(isError, false, "inspect_file must answer, not throw");
    assert.match(text, /Expressions used/);
    assert.match(text, /concat/);
  });

  test("flags a mistyped sibling and suggests the real one", async () => {
    const { text } = await callTool("inspect_file", { filePath: "mcp/test/fixtures/typo.json" });
    assert.match(text, /doo/);
    assert.match(text, /did you mean: do\b/);
  });

  test("flags a mistyped expression and suggests the real one, in one line", async () => {
    const { text } = await callTool("inspect_file", { filePath: "mcp/test/fixtures/unknown-op.json" });
    assert.match(text, /\[0\]\.\$concatt is not an expression, did you mean: [^\n]*\$concat\b[^\n]*\?/);
  });

  test("paths carry the array position, not a bare []", async () => {
    const { text } = await callTool("inspect_file", { filePath: "mcp/test/fixtures/typo.json" });
    assert.match(text, /\[0\]\.doo/);
    assert.doesNotMatch(text, /\[\]/);
  });

  test("reports a missing file instead of hanging", async () => {
    const { text, isError } = await callTool("inspect_file", { filePath: "no/such/file.json" });
    assert.ok(isError);
    assert.match(text, /could not read or parse/);
  });

  test("lints real dispatch foot-guns without flagging legitimate siblings", async () => {
    const { text } = await callTool("inspect_file", { filePath: "mcp/test/fixtures/lint.json" });
    // Two expressions in one object, which the resolver refuses.
    assert.match(text, /\[1\]: names more than one expression \(\$concat, \$upper\)/);
    // A step that lost its `$` is silently data.
    assert.match(text, /\[2\]: "map" is plain data here/);
    // `cache` is `fetch`'s sibling as well as an expression; beside `$fetch` it is
    // just the sibling, so an ordinary step is not flagged.
    assert.doesNotMatch(text, /\[0\]:/);
  });
});

describe("validate_file", () => {
  test("accepts a well-formed template", async () => {
    const { text, isError } = await callTool("validate_file", { filePath: "mcp/test/fixtures/valid.json" });
    assert.equal(isError, false, text);
    assert.match(text, /validates against the project schema/);
  });

  test("rejects a malformed one, naming the failing path", async () => {
    const { text, isError } = await callTool("validate_file", { filePath: "mcp/test/fixtures/invalid.json" });
    assert.ok(isError);
    assert.match(text, /does not validate/);
    assert.match(text, /0\.\$eq/, "should point at the offending step, not just the root");
  });

  test("says which type a value has to be", async () => {
    const { text } = await callTool("validate_file", { filePath: "mcp/test/fixtures/wrong-type.json" });
    assert.match(text, /0\.\$substring\.0: must be string\n/);
    assert.match(text, /0\.\$substring\.1: must be number\n/);
    assert.match(text, /1\.parallel: must be boolean or number\n/);
    assert.doesNotMatch(text, /must be object/);
  });
});

describe("resolve_expression", () => {
  test("evaluates an expression", async () => {
    const { text } = await callTool("resolve_expression", { expression: { $concat: ["a", "b"] } });
    assert.equal(text, '"ab"');
  });

  test("seeds context from vars", async () => {
    const { text } = await callTool("resolve_expression", {
      expression: { $concat: ["hi ", { $var: "who" }] },
      vars: { who: "there" },
    });
    assert.equal(text, '"hi there"');
  });

  test("a throwing expression becomes an error result, not a dropped request", async () => {
    const { text, isError } = await callTool("resolve_expression", {
      expression: { $error: 400, message: "boom" },
    });
    assert.ok(isError);
    assert.match(text, /boom/);
  });

  test("vars are data: a var holding steps is not run while it is seeded", async () => {
    const { text } = await callTool("resolve_expression", {
      expression: { $runVar: "steps" },
      vars: { steps: [{ $concat: ["hi ", { $var: "who" }] }], who: "there" },
    });
    assert.equal(text, '"hi there"');
  });

  test("a $return in the expression cannot end the handler itself", async () => {
    const { text, isError } = await callTool("resolve_expression", { expression: { $return: 5 } });
    assert.ok(!isError);
    assert.deepEqual(JSON.parse(text), { $return: 5 });
  });
});

describe("list_nodes", () => {
  test("lists classes with their package and the global keys", async () => {
    const { text } = await callTool("list_nodes");
    assert.match(text, /ArrayNode \(@jexs\/core\)/);
    assert.match(text, /Global step keys/);
  });

  test("filters to one package", async () => {
    const { text } = await callTool("list_nodes", { package: "@jexs/physics" });
    assert.match(text, /EntityNode/);
    assert.doesNotMatch(text, /ArrayNode \(@jexs\/core\)/);
    assert.doesNotMatch(text, /VectorNode/);
  });
});

describe("a schema generated while the server runs", () => {
  test("is used by the next call, with no restart", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "jexs-mcp-"));
    const read = name => JSON.parse(readFileSync(path.join(repoRoot, ".jexs", name), "utf8"));
    const write = (name, value) => writeFileSync(path.join(dir, ".jexs", name), JSON.stringify(value));
    const schema = read("schema.json"), combined = read("combined.schema.json");
    writeFileSync(path.join(dir, "page.json"), JSON.stringify([{ $concat: ["a", "b"] }]));
    try {
      await binSession(dir, async send => {
        const call = async (name, args) => String((await send({ method: "tools/call", params: { name, arguments: args } })).result?.content?.[0]?.text);
        const describeNew = () => call("describe_expression", { name: "brandNew" });
        const validate = () => call("validate_file", { filePath: "page.json" });

        assert.match(await describeNew(), /run `npx jexs schema`/);
        mkdirSync(path.join(dir, ".jexs"));
        write("schema.json", schema);
        write("combined.schema.json", combined);
        assert.match(await describeNew(), /^Unknown expression: brandNew/);
        assert.match(await validate(), /^page\.json validates/);

        schema.byKey.brandNew = schema.byKey.concat;
        write("schema.json", schema);
        assert.doesNotMatch(await describeNew(), /Unknown expression/);
        write("combined.schema.json", { ...combined, not: {} });
        assert.match(await validate(), /does not validate/);
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

/**
 * Run the `jexs-mcp` bin in `cwd` for one short session, and stop it when `session` is done.
 * `send` gives the response to one message.
 * @template T
 * @param {string} cwd
 * @param {(send: (message: { method: string, params?: unknown }) => Promise<RpcResponse>) => Promise<T>} session
 * @returns {Promise<T>}
 */
async function binSession(cwd, session) {
  const proc = spawn("node", [path.join(repoRoot, "mcp", "bin", "jexs-mcp.mjs")], { cwd });
  const exited = once(proc, "exit");
  /** @type {Map<number, (r: RpcResponse) => void>} */
  const waiting = new Map();
  createInterface({ input: proc.stdout }).on("line", line => {
    if (!line.trim()) return;
    const msg = JSON.parse(line);
    waiting.get(msg.id)?.(msg);
  });
  let id = 0;
  try {
    return await session(message => new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`bin gave no response to ${message.method}`)), 30000);
      waiting.set(++id, r => { clearTimeout(timer); resolve(r); });
      proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, ...message }) + "\n");
    }));
  } finally {
    // Wait for the exit: on Windows a live process holds its cwd, so the caller couldn't remove it yet.
    proc.kill();
    await exited;
  }
}

describe("jexs-mcp bin", () => {
  const init = { method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "0" } } };

  test("starts the same server as `jexs run @jexs/mcp`", async () => {
    const [i, list] = await binSession(repoRoot, send => Promise.all([send(init), send({ method: "tools/list" })]));
    assert.equal(i.result?.serverInfo?.name, "jexs");
    assert.ok((list.result?.tools ?? []).some(t => t.name === "search_expressions"));
  });

  /** @param {string[]} args */
  const shell = (...args) => spawnSync("node", [path.join(repoRoot, "mcp", "bin", "jexs-mcp.mjs"), ...args], { cwd: repoRoot, encoding: "utf8", timeout: 60000 });

  test("given a tool's name, it answers once with the text the server gives, and exits", async () => {
    const fixture = "mcp/test/fixtures/invalid.json";
    /** @type {Array<[string[], string, Record<string, unknown>]>} */
    const calls = [
      [["search_expressions", "sort", "--package", "@jexs/core"], "search_expressions", { query: "sort", package: "@jexs/core" }],
      // A longer input needs no quotes.
      [["search_expressions", "query", "string"], "search_expressions", { query: "query string" }],
      [["describe_expression", "map"], "describe_expression", { name: "map" }],
      [["list_nodes", "--package", "@jexs/client"], "list_nodes", { package: "@jexs/client" }],
      [["validate_file", fixture], "validate_file", { filePath: fixture }],
    ];
    for (const [argv, name, args] of calls) {
      const run = shell(...argv);
      const { text, isError } = await callTool(name, args);
      assert.equal(run.status, isError ? 1 : 0, run.stderr);
      if (isError) assert.ok(run.stderr.includes(text), run.stderr);
      else assert.equal(run.stdout, text + "\n");
    }
  });

  test("a tool that is unknown, or missing its input, fails with the usage", () => {
    const unknown = shell("find_ops", "sort");
    assert.equal(unknown.status, 1);
    assert.match(unknown.stderr, /"find_ops" is not a tool[\s\S]*search_expressions <query>/);

    const missing = shell("describe_expression");
    assert.equal(missing.status, 1);
    assert.match(missing.stderr, /describe_expression needs <name>/);

    // An expression in a shell argument is `jexs eval`'s job.
    assert.match(shell("resolve_expression", "{}").stderr, /npx jexs eval/);
    assert.match(shell("--help").stdout, /^usage: npx jexs-mcp/);
  });

  test("outside a Jexs project, tools point the reader at `npm create @jexs`", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "jexs-mcp-"));
    try {
      const call = await binSession(dir, send => send({ method: "tools/call", params: { name: "search_expressions", arguments: { query: "concat" } } }));
      assert.match(String(call.result?.content?.[0]?.text), /npm create @jexs/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
