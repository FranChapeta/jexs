import { Node, Context, childContext, runStepsDetached } from "@jexs/core";
import type { JexsNodeSchema, Methods, Options, Step } from "@jexs/core";

/** Build NotificationConstructorOptions from resolved siblings. Pure. */
export function notificationOptions(r: Record<string, unknown>): Electron.NotificationConstructorOptions {
  const opts: Electron.NotificationConstructorOptions = {
    title: typeof r.notify === "string" ? r.notify : "",
  };
  if (typeof r.body === "string") opts.body = r.body;
  if (typeof r.subtitle === "string") opts.subtitle = r.subtitle;
  if (typeof r.silent === "boolean") opts.silent = r.silent;
  if (typeof r.icon === "string") opts.icon = r.icon;
  return opts;
}

const schema = {
  notify: {
    type: "string",
    output: "null",
    markdownDescription:
      "Show a native desktop notification. The value is the title.\nThis is the OS notification centre, not the Web Notification API — it needs no permission prompt and no service worker, unlike the browser `swNotify` path.",
    examples: ["{ \"$notify\": \"Export finished\", \"body\": \"saves/game1.json\" }"],
    siblings: {
      body: { type: "string", description: "Message text below the title." },
      subtitle: { type: "string", description: "Secondary line (macOS only)." },
      silent: { type: "boolean", description: "Suppress the notification sound." },
      icon: { type: "string", description: "Path to an image shown alongside." },
      do: { steps: true, description: "Steps run in the main process when the notification is clicked." },
    },
  },
} as const satisfies JexsNodeSchema;

export class NotificationNode extends Node implements Methods<typeof schema> {
  static schema = schema;

  async notify(title: string, o: Options<typeof schema.notify>, context: Context, step: Step): Promise<null> {
    const { Notification } = await import("electron");
    if (!Notification.isSupported()) return null;

    const notification = new Notification(notificationOptions({ ...o, notify: title }));
    const steps = o.do;
    if (steps !== undefined) {
      notification.on("click", () => {
        void runStepsDetached(steps, childContext(context), { step, logAs: "[NotificationNode] click handler failed:" });
      });
    }
    notification.show();
    return null;
  }
}
