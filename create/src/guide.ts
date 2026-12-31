import { readFileSync } from "node:fs";

/** The first line of the guide, by which a second run finds it in an existing file. */
export const GUIDE_TITLE = "# Jexs project";

function template(name: string): string {
  // A checkout on Windows may have CRLF, which a generated project should not.
  return readFileSync(new URL(`../templates/${name}.md`, import.meta.url), "utf8").replaceAll("\r\n", "\n");
}

/** The generated project's AGENTS.md: the shared guide, that for games with physics and gl, then the layout and scripts of its kind of project. */
export function buildGuide(env: "server" | "client" | "both" | "electron", physics = false): string {
  return ["AGENTS", ...(physics ? ["games"] : []), env === "both" ? "server" : env].map(template).join("\n");
}
