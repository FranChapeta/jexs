import { test } from "node:test";
import assert from "node:assert/strict";
import { createResolver, coreNodes } from "@jexs/core";
import { hydrate } from "../src/events.js";
import { registerBridges } from "../src/registerNodes.js";
import { installDom } from "./dom.js";

const window = installDom();
let onLine = true;
Object.defineProperty(globalThis, "navigator", { value: { get onLine() { return onLine; } }, configurable: true });
registerBridges();

const settle = () => new Promise(r => setImmediate(r));

/** Put an element on the page that pushes each `connectionchange` value it receives onto `heard`. */
async function listen(context: Record<string, unknown>): Promise<Element> {
  const el = document.createElement("div");
  el.setAttribute("data-jexs-events", JSON.stringify([
    { type: "connectionchange", do: [{ $push: [{ $var: "heard" }, { $var: "value" }] }] },
  ]));
  document.body.append(el);
  hydrate(el, context);
  await settle();
  return el;
}

async function setOnline(online: boolean): Promise<void> {
  onLine = online;
  window.dispatchEvent(new window.Event(online ? "online" : "offline"));
  await settle();
}

test("connectionchange says whether the browser is online, at once on a page already offline", async () => {
  const context: Record<string, unknown> = { heard: [] };
  createResolver(coreNodes(), { context });

  const first = await listen(context);
  assert.deepEqual(context.heard, [], "nothing is sent while online");
  await setOnline(false);
  await setOnline(true);
  assert.deepEqual(context.heard, [false, true]);

  // Going offline finds no element left, so the next one to handle the event
  // starts its bridge again: it finds the page offline, and hears each change once.
  first.remove();
  await setOnline(false);
  await listen(context);
  assert.deepEqual(context.heard, [false, true, false]);
  await setOnline(true);
  assert.deepEqual(context.heard, [false, true, false, true]);
});
