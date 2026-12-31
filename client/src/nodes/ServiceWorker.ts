import { Node, Context } from "@jexs/core";
import type { JexsNodeSchema, Methods, Options } from "@jexs/core";

/** The event a handler runs for, on its context for the sw-* ops. A symbol, so no
 *  template can read or set it. */
export const SW_EVENT = Symbol("jexs.swEvent");

/** The service worker global scope. Throws anywhere else, so a stray op fails loudly. */
export function swScope(): ServiceWorkerGlobalScope {
  const g: object = globalThis;
  if (!("registration" in g) || !("clients" in g) || !("skipWaiting" in g)) {
    throw new Error("The service worker expressions (`$swNotify`, `$swOpen`, ...) run only inside a service worker.");
  }
  return g as ServiceWorkerGlobalScope;
}

function toNotification(v: unknown): Notification | null {
  if (typeof v !== "object" || v === null || !("notification" in v)) return null;
  const n = v.notification;
  return typeof n === "object" && n !== null && "close" in n ? n as Notification : null;
}

function toMessageSource(v: unknown): Client | null {
  if (typeof v !== "object" || v === null || !("source" in v)) return null;
  const s = v.source;
  return typeof s === "object" && s !== null && "postMessage" in s ? s as Client : null;
}

const schema = {
    swNotify: {
      type: "string",
      output: "null",
      markdownDescription: "Shows a notification, usually from a `push` handler. The value is the title; the rest are siblings.",
      examples: [
        "{ \"$swNotify\": { \"$var\": \"push.title\" }, \"body\": { \"$var\": \"push.body\" }, \"icon\": \"/icon.png\", \"data\": { \"url\": { \"$var\": \"push.data.url\" } } }",
      ],
      siblings: {
        body: {
          type: "string",
          description: "Notification body text.",
        },
        icon: {
          type: "string",
          description: "URL of the notification icon.",
        },
        badge: {
          type: "string",
          description: "URL of a small monochrome image shown where there is no room for the icon.",
        },
        image: {
          type: "string",
          description: "URL of a larger image shown in the notification body.",
        },
        tag: {
          type: "string",
          description: "Notification tag: a new notification with the same tag replaces the old one.",
        },
        actions: {
          type: "array",
          items: {
            type: "object",
            properties: {
              action: { type: "string", description: "Id read back as `action` in `notificationclick`." },
              title: { type: "string", description: "Button label." },
              icon: { type: "string", description: "Button icon URL." },
            },
          },
          description: "Buttons on the notification. The one clicked is `action` in the `notificationclick` context.",
        },
        requireInteraction: {
          type: "boolean",
          description: "Keep the notification on screen until the user dismisses or clicks it.",
        },
        silent: {
          type: "boolean",
          description: "Show it without sound or vibration.",
        },
        data: {
          description: "Arbitrary data attached to the notification, read back as `notification.data` in `notificationclick`.",
        },
      },
    },
    swOpen: {
      type: "string",
      // A URL that resolves to nothing (a notification without one) opens the scope's root.
      default: "/",
      output: "null",
      markdownDescription: "Handles a `notificationclick`: closes the notification, then focuses a window already at the URL, or opens a new one. The URL is resolved against the worker's scope.",
      examples: [
        "{ \"$swOpen\": { \"$var\": \"notification.data.url\" } }",
        "{ \"$swOpen\": \"/inbox\", \"navigate\": true }",
      ],
      siblings: {
        navigate: {
          type: "boolean",
          description: "When no window is at the URL, navigate an open app window there instead of opening a new one.",
        },
      },
    },
    swPost: {
      output: "null",
      markdownDescription: "Sends a message to pages. In a `message` handler it replies to the page that sent the message; anywhere else it goes to every open window. Pages receive it through an `sw-message` event, with the message as `value`.",
      examples: [
        "{ \"$swPost\": { \"type\": \"updated\" } }",
      ],
    },
} as const satisfies JexsNodeSchema;

export class ServiceWorkerNode extends Node implements Methods<typeof schema> {
  static schema = schema;

  async swNotify(title: string, { body, icon, badge, image, tag, data, requireInteraction, silent, actions }: Options<typeof schema.swNotify>): Promise<null> {
    if (!title) throw new Error("$swNotify needs a title");
    const opts: NotificationOptions & { image?: string; actions?: { action: string; title: string; icon?: string }[] } = {};
    if (body !== undefined) opts.body = body;
    if (icon !== undefined) opts.icon = icon;
    if (badge !== undefined) opts.badge = badge;
    if (image !== undefined) opts.image = image;
    if (tag !== undefined) opts.tag = tag;
    if (data !== undefined) opts.data = data;
    if (requireInteraction !== undefined) opts.requireInteraction = requireInteraction;
    if (silent !== undefined) opts.silent = silent;
    if (actions !== undefined) {
      opts.actions = Array.from(actions).flatMap(a => {
        if (typeof a !== "object" || a === null || !("action" in a) || !("title" in a)) return [];
        const icon = "icon" in a && a.icon != null ? { icon: String(a.icon) } : {};
        return [{ action: String(a.action), title: String(a.title), ...icon }];
      });
    }
    await swScope().registration.showNotification(title, opts);
    return null;
  }

  async swOpen(url: string, { navigate }: Options<typeof schema.swOpen>, context: Context): Promise<null> {
    const sw = swScope();
    const target = new URL(url || "/", sw.registration.scope).href;
    toNotification(Reflect.get(context, SW_EVENT))?.close();

    const windows = await sw.clients.matchAll({ type: "window", includeUncontrolled: true });
    const open = windows.find(c => c.url === target);
    if (open) {
      await open.focus();
      return null;
    }
    if (navigate) {
      // Only a window this worker controls can be navigated.
      const [controlled] = await sw.clients.matchAll({ type: "window" });
      if (controlled) {
        const focused = await controlled.focus();
        await focused.navigate(target);
        return null;
      }
    }
    await sw.clients.openWindow(target);
    return null;
  }

  async swPost(message: unknown, _options: unknown, context: Context): Promise<null> {
    const source = toMessageSource(Reflect.get(context, SW_EVENT));
    if (source) {
      source.postMessage(message);
      return null;
    }
    const windows = await swScope().clients.matchAll({ type: "window", includeUncontrolled: true });
    for (const client of windows) client.postMessage(message);
    return null;
  }
}
