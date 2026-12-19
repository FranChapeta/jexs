import { Node, isObject } from "@jexs/core";
import type { JexsNodeSchema, Methods } from "@jexs/core";

const schemaDefs = {
    _pushSubscription: {
      type: "object",
      description: "A Web Push subscription as the browser serializes it: what the server needs to send to this browser.",
      properties: {
        endpoint: { type: "string", description: "The push service URL for this subscription." },
        expirationTime: { type: ["number", "null"], description: "When it expires, in ms since the epoch, or `null` if it doesn't." },
        keys: {
          type: "object",
          properties: { p256dh: { type: "string" }, auth: { type: "string" } },
          description: "The keys the server encrypts each message with.",
        },
      },
    },
};

const schema = {
    pushSubscribe: {
      type: "string",
      output: { $ref: "#/$defs/_pushSubscription" },
      markdownDescription: "Requests notification permission and subscribes to Web Push using the given VAPID public key.\nReturns the `PushSubscription` JSON, which you send to your server to enable push delivery.\nRequires a registered service worker with `PushManager` support. A browser without it, a missing key, or a permission not granted is an error.",
      examples: [
        "{ \"$pushSubscribe\": { \"$var\": \"vapidPublicKey\" } }",
      ],
    },
    pushUnsubscribe: {
      $ref: "#/$defs/_pushSubscription",
      output: "boolean",
      markdownDescription: "Unsubscribes this browser from Web Push. Pass the stored `PushSubscription` JSON, so a subscription for another endpoint is left alone.\nReturns `true` once unsubscribed, `false` when this browser holds no such subscription. A browser without Web Push, or a value that is not a subscription, is an error.",
      examples: [
        "{ \"$pushUnsubscribe\": { \"$var\": \"session.pushSubscription\" } }",
      ],
    },
} as const satisfies JexsNodeSchema;

export class PushNode extends Node implements Methods<typeof schema> {
  static schema = schema;
  static schemaDefs = schemaDefs;

  async pushSubscribe(vapidKey: string): Promise<PushSubscriptionJSON> {
    if (!("serviceWorker" in navigator) || !("PushManager" in window)) {
      throw new Error("$pushSubscribe: this browser has no Web Push (it needs a service worker and PushManager)");
    }
    if (!vapidKey) throw new Error("$pushSubscribe needs the server's VAPID public key");
    const permission = await Notification.requestPermission();
    if (permission !== "granted") throw new Error(`$pushSubscribe: notification permission is ${permission}`);
    const registration = await navigator.serviceWorker.ready;
    const subscription = await registration.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: urlBase64ToUint8Array(vapidKey),
    });
    return subscription.toJSON();
  }

  async pushUnsubscribe(stored: unknown): Promise<boolean> {
    if (!("serviceWorker" in navigator) || !("PushManager" in window)) {
      throw new Error("$pushUnsubscribe: this browser has no Web Push (it needs a service worker and PushManager)");
    }
    if (!isObject(stored) || typeof stored.endpoint !== "string") {
      throw new Error("$pushUnsubscribe takes the subscription to drop, `{ endpoint, keys }` as `$pushSubscribe` returned it");
    }
    const registration = await navigator.serviceWorker.ready;
    const existing = await registration.pushManager.getSubscription();
    // A removal, so a subscription that is already gone is reported, not an error.
    if (!existing || existing.endpoint !== stored.endpoint) return false;
    return existing.unsubscribe();
  }
}

function urlBase64ToUint8Array(base64String: string): Uint8Array<ArrayBuffer> {
  const padding = "=".repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, "+").replace(/_/g, "/");
  const raw = atob(base64);
  const bytes = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
  return bytes;
}
