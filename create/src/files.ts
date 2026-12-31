import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { GUIDE_TITLE } from "./guide.js";

type JsonObject = Record<string, unknown>;

function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** `current` with the lines of `added` it does not have yet. */
function mergeLines(current: string, added: string): string {
  const have = new Set(current.split(/\r?\n/));
  const missing = added.split("\n").filter(line => line !== "" && !have.has(line));
  return missing.length === 0 ? current : append(current, missing.join("\n") + "\n", "\n");
}

/** `current`, then `added` after `gap`. */
function append(current: string, added: string, gap: string): string {
  return current.trim() === "" ? added : current.replace(/\s*$/, gap) + added;
}

/** `added` laid under `current`: objects key by key, lists as a union, and `current`'s own value for anything else. */
function mergeJson(current: unknown, added: unknown): unknown {
  if (current === undefined) return added;
  if (Array.isArray(current) && Array.isArray(added)) return [...new Set([...current, ...added])];
  if (!isObject(current) || !isObject(added)) return current;
  const merged: JsonObject = { ...current };
  for (const [key, value] of Object.entries(added)) merged[key] = mergeJson(merged[key], value);
  return merged;
}

/** Parse a config file, which has to hold an object for the scaffold's keys to go in. */
function parseConfig(source: string): JsonObject {
  const value: unknown = JSON.parse(source.replace(/^\uFEFF/, ""));
  if (!isObject(value)) throw new Error("it does not hold an object");
  return value;
}

function mergeMcp(current: string, added: string): string {
  const config = parseConfig(current);
  // A `jexs` server already set up is the user's own: taken whole, not mixed with this one.
  if (isObject(config.mcpServers) && "jexs" in config.mcpServers) return current;
  return JSON.stringify(mergeJson(config, JSON.parse(added)), null, 2) + "\n";
}

/** The files a project may already have that the scaffold adds to; any other one is left alone. */
const MERGES: Record<string, (current: string, added: string) => string> = {
  ".mcp.json": mergeMcp,
  ".claude/settings.json": (current, added) => JSON.stringify(mergeJson(parseConfig(current), JSON.parse(added)), null, 2) + "\n",
  ".gitignore": mergeLines,
  ".gitattributes": mergeLines,
  "AGENTS.md": (current, added) => current.includes(GUIDE_TITLE) ? current : append(current, added, "\n\n"),
  "CLAUDE.md": (current, added) => current.includes("@AGENTS.md") ? current : append(current, added, "\n\n"),
};

/**
 * Write the project's files into `dir`, adding to the ones in `MERGES` that are
 * there already. Every file is worked out before the first is written, so when
 * one is in the way nothing changes, and what is in the way is returned.
 */
export function writeProject(dir: string, files: ReadonlyMap<string, string>): string[] {
  const problems: string[] = [];
  const output = new Map<string, string>();
  for (const [name, content] of files) {
    const file = join(dir, name);
    if (!existsSync(file)) { output.set(file, content); continue; }
    const current = readFileSync(file, "utf8");
    if (current === content) continue;
    const merge = MERGES[name];
    if (!merge) { problems.push(`${name} already exists`); continue; }
    try {
      output.set(file, merge(current, content));
    } catch (error) {
      problems.push(`${name} could not be added to: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (problems.length > 0) return problems;
  for (const [file, content] of output) {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content);
  }
  return [];
}
