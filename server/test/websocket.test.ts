import { test } from "node:test";
import assert from "node:assert/strict";
import WebSocket from "ws";
import { Node, createResolver, coreNodes, type Context } from "@jexs/core";
import { ServerNode } from "../src/nodes/Server.js";
import { WebSocketNode } from "../src/nodes/WebSocket.js";

/** A resolver with a listener, on a free port, whose sockets join `lobby` and
 *  answer any message with the room's size. */
async function server(options: Record<string, unknown> = {}) {
  const resolver = createResolver([...coreNodes(), new ServerNode(), new WebSocketNode()]);
  const port = await resolver({
    $listen: 0,
    ...options,
    do: [{
      "$socketAccept": true,
      onOpen: [{ "$socketJoin": "lobby" }],
      onMessage: [{ "$socketSend": { "$socketCount": "lobby" } }],
    }],
  }, {});
  return { resolver, port };
}

function connect(port: unknown): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/`);
    ws.once("open", () => resolve(ws));
    ws.once("error", reject);
  });
}

function ask(ws: WebSocket): Promise<string> {
  return new Promise(resolve => {
    ws.once("message", data => resolve(data.toString()));
    ws.send("{}");
  });
}

// An upgrade runs the listener's steps as a request does: a `$return` before the
// accept ends them, refusing the socket, and its handlers see the same `baseUrl`.
test("an upgrade runs the listener's steps as a request does", { timeout: 5000 }, async () => {
  const resolver = createResolver([...coreNodes(), new ServerNode(), new WebSocketNode()]);
  try {
    const port = await resolver({
      $listen: 0,
      do: [
        { $if: { $eq: [{ $var: "request.query.deny" }, "1"] }, then: { $return: "refused" } },
        { "$socketAccept": true, onMessage: [{ "$socketSend": { $var: "baseUrl" } }] },
      ],
    }, {});
    const ws = await connect(port);
    try {
      assert.equal(await ask(ws), `http://127.0.0.1:${port}`);
    } finally {
      ws.close();
    }
    await assert.rejects(new Promise((resolve, reject) => {
      const refused = new WebSocket(`ws://127.0.0.1:${port}/?deny=1`);
      refused.once("open", () => resolve(refused));
      refused.once("error", reject);
    }));
  } finally {
    resolver.destroy();
  }
});

// Rooms, ids and counts belong to the resolver whose listener upgraded the
// socket, so two resolvers in one process never see each other's connections.
test("two resolvers' sockets do not share rooms", async () => {
  const a = await server();
  const b = await server();
  const clients = [await connect(a.port), await connect(b.port)];
  try {
    await new Promise(r => setTimeout(r, 50)); // let onOpen join the room
    assert.equal(await ask(clients[0]), "1");
    assert.equal(await ask(clients[1]), "1");
  } finally {
    for (const ws of clients) ws.close();
    a.resolver.destroy();
    b.resolver.destroy();
  }
});

// Each event runs in a scope of its own under the connection's, so a handler's
// own variables are gone after it, and what it bubbles stays with the connection.
test("a connection's handlers share its id and what they bubble, and onClose gets the close code", { timeout: 5000 }, async () => {
  const closes: unknown[] = [];
  class SeenNode extends Node {
    static schema = { seen: {} };
    seen(_value: unknown, _options: unknown, context: Context) {
      closes.push({ id: context.id, code: context.code, reason: context.reason, name: context.name, reply: context.reply });
      return null;
    }
  }
  const resolver = createResolver([...coreNodes(), new ServerNode(), new WebSocketNode(), new SeenNode()]);
  const port = await resolver({
    $listen: 0,
    do: [{
      "$socketAccept": true,
      onMessage: [
        { $if: { $var: "message.name" }, then: { $setVars: { name: { $var: "message.name" } }, $bubble: true } },
        { $concat: [{ $var: "id" }, "|", { $var: "name" }], $as: "reply" },
        { "$socketSend": { $var: "reply" } },
      ],
      onClose: [{ $seen: true }],
    }],
  }, {});
  try {
    const ws = await connect(port);
    const first = (await new Promise<string>(resolve => {
      ws.once("message", data => resolve(data.toString()));
      ws.send(JSON.stringify({ name: "ada" }));
    })).split("|");
    assert.match(first[0], /^[0-9a-f-]{36}$/, "the connection's id");
    assert.equal(first[1], "ada");
    assert.deepEqual(await ask(ws), `${first[0]}|ada`, "a later message reads what an earlier one bubbled");

    ws.close(4000, "bye");
    await new Promise(r => setTimeout(r, 100));
    assert.deepEqual(closes, [{ id: first[0], code: 4000, reason: "bye", name: "ada", reply: undefined }]);
  } finally {
    resolver.destroy();
  }
});

test("a connection's messages are handled in the order they came, after onOpen, and onClose after them", { timeout: 5000 }, async () => {
  const seen: unknown[] = [];
  class SeenNode extends Node {
    static schema = { seen: {} };
    seen(value: unknown, _options: unknown, context: Context) {
      seen.push(value === true ? (context.message as { name: string }).name : value);
      return null;
    }
  }
  const resolver = createResolver([...coreNodes(), new ServerNode(), new WebSocketNode(), new SeenNode()]);
  const port = await resolver({
    $listen: 0,
    do: [{
      "$socketAccept": true,
      onOpen: [{ $sleep: 60 }, { $setVars: { ready: "yes" }, $bubble: true }, { $seen: "open" }],
      onMessage: [
        { $sleep: { $var: "message.wait" } },
        { $seen: true },
        { "$socketSend": { $concat: [{ $var: "message.name" }, ":", { $var: "ready" }] } },
      ],
      onClose: [{ $seen: "close" }],
    }],
  }, {});
  try {
    const ws = await connect(port);
    const replies: string[] = [];
    const got = new Promise<void>(resolve => ws.on("message", data => { replies.push(data.toString()); if (replies.length === 3) resolve(); }));
    ws.send(JSON.stringify({ name: "slow", wait: 80 }));
    ws.send(JSON.stringify({ name: "fast", wait: 0 }));
    ws.send(JSON.stringify({ name: "last", wait: 10 }));
    await got;
    assert.deepEqual(replies, ["slow:yes", "fast:yes", "last:yes"], "each after the one before it, and after onOpen");
    ws.close();
    await new Promise(r => setTimeout(r, 100));
    assert.deepEqual(seen, ["open", "slow", "fast", "last", "close"]);
  } finally {
    resolver.destroy();
  }
});

test("a message handled after its connection closed cannot join it to a room", { timeout: 5000 }, async () => {
  let failed!: (message: string) => void;
  const failure = new Promise<string>(resolve => { failed = resolve; });
  const resolver = createResolver([...coreNodes(), new ServerNode(), new WebSocketNode()], {
    logger: { info: () => {}, warn: () => {}, error: (_message, err) => failed(err instanceof Error ? err.message : String(err)) },
  });
  const port = await resolver({
    $listen: 0,
    do: [{
      "$socketAccept": true,
      onMessage: {
        $if: { $var: "message.count" },
        then: { "$socketSend": { "$socketCount": "late" } },
        else: [{ $sleep: 50 }, { "$socketJoin": "late" }],
      },
    }],
  }, {});
  try {
    const leaving = await connect(port);
    leaving.send(JSON.stringify({}));
    leaving.close();
    assert.equal(await failure, "$socketJoin: the connection is closed");

    const ws = await connect(port);
    try {
      const count = new Promise<string>(resolve => ws.once("message", data => resolve(data.toString())));
      ws.send(JSON.stringify({ count: true }));
      assert.equal(await count, "0");
    } finally {
      ws.close();
    }
  } finally {
    resolver.destroy();
  }
});

test("socketList reports each connection's id and the meta it was accepted with", { timeout: 5000 }, async () => {
  const resolver = createResolver([...coreNodes(), new ServerNode(), new WebSocketNode()]);
  const port = await resolver({
    $listen: 0,
    do: [{
      "$socketAccept": true,
      meta: { name: { $var: "request.query.name" } },
      onOpen: [{ "$socketJoin": "lobby" }],
      onMessage: [{ "$socketSend": { "$socketList": "lobby" } }],
    }],
  }, {});
  try {
    const ws = await new Promise<WebSocket>((resolve, reject) => {
      const socket = new WebSocket(`ws://127.0.0.1:${port}/?name=ada`);
      socket.once("open", () => resolve(socket));
      socket.once("error", reject);
    });
    await new Promise(r => setTimeout(r, 50)); // let onOpen join the room
    const list = JSON.parse(await ask(ws)) as Array<Record<string, unknown>>;
    assert.equal(list.length, 1);
    assert.equal(list[0].name, "ada");
    assert.match(String(list[0].id), /^[0-9a-f-]{36}$/);
    ws.close();
  } finally {
    resolver.destroy();
  }
});

/** The close code the server ends `ws` with after it is sent `bytes` of payload. */
function closeCodeAfterSending(ws: WebSocket, bytes: number): Promise<number> {
  return new Promise(resolve => {
    ws.once("close", code => resolve(code));
    ws.send(JSON.stringify({ pad: "x".repeat(bytes) }));
  });
}

// The limit is enforced by the ws server while the frame arrives, so an oversized
// message is never buffered whole: the socket closes with 1009 (message too big).
test("a message over the listener's maxMessageSize closes the socket with 1009", { timeout: 5000 }, async () => {
  const { resolver, port } = await server({ maxMessageSize: 1024 });
  try {
    const ws = await connect(port);
    assert.equal(await ask(ws), "1", "a message within the limit is handled");
    assert.equal(await closeCodeAfterSending(ws, 2048), 1009);
  } finally {
    resolver.destroy();
  }
});

test("messages are limited to 64 KiB by default", { timeout: 5000 }, async () => {
  const { resolver, port } = await server();
  try {
    const ws = await connect(port);
    assert.equal(await closeCodeAfterSending(ws, 70_000), 1009);
  } finally {
    resolver.destroy();
  }
});
