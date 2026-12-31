const TEXT = String.raw`(?:"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|${"`"}(?:[^${"`"}\\]|\\[^])*${"`"})`;

/** What is matched outside the group is kept: matching a comment or a string
 *  whole steps over whatever in it looks like a description. */
const DOCS = new RegExp([
  String.raw`\/\/.*|\/\*[^]*?\*\/`,
  // The description after a `pattern` is the error for a value that misses it.
  String.raw`\bpattern:\s*${TEXT},\s*\w+:\s*${TEXT}`,
  String.raw`(\b(?:(?:description|markdownDescription|outputDescription):\s*${TEXT}(?:\s*\+\s*${TEXT})*|examples:\s*\[(?:\s*${TEXT},?)*\s*\])\s*(?:,|(?=\})))`,
  TEXT,
].join("|"), "g");

/** A node's compiled code without the descriptions and examples of its schema,
 *  which editors and the MCP server read from `.jexs/` and a page never does. */
export function stripDescriptions(code: string): string {
  return code.replace(DOCS, (all: string, docs?: string) => docs === undefined ? all : "");
}
