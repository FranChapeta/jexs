import { Node, Context, childContext, runStepsDetached } from "@jexs/core";
import type { JexsNodeSchema, Methods, Options, Step } from "@jexs/core";
import { buildMenuTemplate } from "./Menu.js";

/**
 * The live Tray, held at module scope.
 *
 * This is load-bearing, not incidental: Electron's Tray is garbage collected
 * like any object, and a tray whose only reference was a local would have its
 * icon vanish from the system bar at the next GC, with no error anywhere.
 */
let tray: Electron.Tray | null = null;

/** Whether a tray is currently installed. The runner's quit rule depends on it. */
export function hasTray(): boolean {
  return tray !== null;
}

/** Test seam. */
export function resetTray(): void {
  tray = null;
}

const schema = {
    tray: {
      type: "string",
      output: "null",
      markdownDescription:
        "Put an icon in the system tray. The value is the icon path, relative to the project root.\nCalling it again updates the existing tray in place rather than adding a second one, so this doubles as the update path for the tooltip or the menu.\n**A tray app outlives its windows**: closing the last window no longer quits on Windows or Linux, because minimize-to-tray is the whole point. Give the tray menu a Quit item, or the app becomes unkillable from the UI.",
      examples: [
        "{ \"$tray\": \"assets/icon.png\", \"tooltip\": \"My App\", \"menu\": [{ \"label\": \"Quit\", \"role\": \"quit\" }] }",
      ],
      siblings: {
        tooltip: { type: "string", description: "Hover text for the tray icon." },
        // Read by the menu builder, which runs each item's steps itself.
        menu: {
          type: "array",
          lazy: true,
          items: { $ref: "#/$defs/_menuItem" },
          description: "Right-click menu, using the same item shape as `$menu`.",
        },
        do: { steps: true, description: "Steps run in the main process when the icon is clicked." },
      },
    },
    trayDestroy: {
      output: "null",
      markdownDescription: "Remove the tray icon. This also restores the normal quit rule, so closing the last window ends the app again.",
      examples: ["{ \"$trayDestroy\": true }"],
    },
} as const satisfies JexsNodeSchema;

export class TrayNode extends Node implements Methods<typeof schema> {
  static schema = schema;

  async tray(iconPath: string, { tooltip, menu, do: steps }: Options<typeof schema.tray>, context: Context, step: Step): Promise<null> {
    const { Tray, nativeImage, Menu } = await import("electron");

    if (!tray) {
      tray = new Tray(nativeImage.createFromPath(iconPath));
    } else if (iconPath) {
      tray.setImage(nativeImage.createFromPath(iconPath));
    }

    if (tooltip !== undefined) tray.setToolTip(tooltip);

    if (menu !== undefined) {
      const template = await buildMenuTemplate(menu, context, (raw, itemSteps, item) => {
        const extra = { menuLabel: item.label, menuId: item.id, menuChecked: item.checked };
        void runStepsDetached(itemSteps, childContext(context, extra), { step: raw, logAs: `[TrayNode] "${String(item.label ?? "item")}" failed:` });
      });
      tray.setContextMenu(Menu.buildFromTemplate(template));
    }

    if (steps !== undefined) {
      tray.removeAllListeners("click");
      tray.on("click", () => {
        void runStepsDetached(steps, childContext(context), { step, logAs: "[TrayNode] click handler failed:" });
      });
    }

    return null;
  }

  trayDestroy(): null {
    tray?.destroy();
    tray = null;
    return null;
  }
}
