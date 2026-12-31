import { createHttpError } from "../errors.js";
import { SNIFF_BYTES, acceptType, blobRule } from "../media-type.js";
import { getBytes, isStream, readEach } from "../streams.js";
import { Node } from "./Node.js";
import type { JexsNodeSchema, Methods, Options } from "../schema.js";

const schema = {
    blob: {
      output: { $ref: "#/$defs/_blob" },
      markdownDescription: "Makes a blob, bytes with a media type, from text, bytes or a stream of either, read to its end. With `name` it is a file. An upload in `request.body` and a `$fetch` with `raw: true` are blobs too: read their `name`, `type` and `size` with `$var`, and give them to what takes one, such as a `$file` `write`, a `$fetch` `body` or a response.",
      outputDescription: "The blob; a file when `name` is given.",
      examples: [
        "{ \"$blob\": \"id,name\\n1,Ada\\n\", \"type\": \"text/csv\", \"name\": \"people.csv\" }",
        "{ \"$blob\": { \"$fromBase64\": { \"$var\": \"picture\" }, \"encoding\": \"bytes\" }, \"type\": \"image/png\" }",
      ],
      siblings: {
        type: { type: "string", description: "Its media type, such as `\"text/csv\"`. None when omitted." },
        name: { type: "string", description: "Its file name, which makes it a file." },
      },
    },
    blobBytes: {
      $ref: "#/$defs/_blob",
      output: { type: "object", $ref: "#/$defs/_bytes" },
      markdownDescription: "Reads a blob's or file's bytes, all of them, into memory. For its text, give the blob to `$fromBytes`; to read a large one piece by piece, use `$blobStream`.",
      outputDescription: "The bytes.",
      examples: [
        "{ \"$blobBytes\": { \"$var\": \"request.body.avatar\" } }",
      ],
    },
    blobStream: {
      $ref: "#/$defs/_blob",
      output: { type: "object", $ref: "#/$defs/_stream" },
      markdownDescription: "A blob's or file's bytes as a stream, read from it only as the stream is read, so one too large to hold is read piece by piece with `$foreach`, `$map` or `$reduce`.",
      outputDescription: "A stream of its bytes, in chunks.",
      examples: [
        "{ \"$foreach\": { \"$streamSplit\": { \"$blobStream\": { \"$var\": \"request.body.log\" } }, \"kind\": \"lines\" }, \"do\": { \"$queryInsert\": \"log_lines\", \"data\": { \"line\": { \"$var\": \"item\" } } } }",
      ],
    },
    blobCheck: {
      $ref: "#/$defs/_blob",
      output: { $ref: "#/$defs/_blob" },
      markdownDescription: "Checks a blob's or file's type and size, wherever it came from. A known format (a PNG, a PDF, a ZIP) is told by its first bytes, whatever type it says it is. One that isn't among `types` fails with status 415, and one larger than `maxSize` with 413.",
      outputDescription: "The blob or file, its `type` the one its bytes show.",
      examples: [
        "{ \"$blobCheck\": { \"$fetch\": { \"$var\": \"url\" }, \"raw\": true }, \"types\": [\"image/*\"], \"maxSize\": 1048576 }",
      ],
      siblings: {
        types: { type: "array", items: { type: "string" }, description: "Media types it may be: `\"image/png\"`, or `\"image/*\"` for any image but an SVG, which can hold scripts and is taken only when named. Any type when omitted." },
        maxSize: { type: "number", description: "Its largest size in bytes. Any size when omitted." },
      },
    },
} as const satisfies JexsNodeSchema;

const schemaDefs = {
  _blob: {
    type: "object",
    not: {},
    description: "A blob or file: bytes with a `type` and `size`, and for a file a `name`. From `$blob`, a file upload, `$fetch` with `raw: true`, or `$file` with `raw: true`. It is never written as data, only held in a variable.",
  },
};

export class BlobNode extends Node implements Methods<typeof schema> {
  static schema = schema;
  static schemaDefs = schemaDefs;

  blob(content: unknown, { name, type }: Options<typeof schema.blob>): Blob | Promise<Blob> {
    const options = { type: type ?? "" };
    const make = (parts: BlobPart[]): Blob => name === undefined ? new Blob(parts, options) : new File(parts, name, options);
    if (!isStream(content)) return make([toBlobPart(content)]);
    const parts: BlobPart[] = [];
    return readEach(content, value => void parts.push(toBlobPart(value))).then(() => make(parts));
  }

  async blobBytes(blob: unknown): Promise<Uint8Array> {
    return new Uint8Array(await checkBlob("$blobBytes", blob).arrayBuffer());
  }

  blobStream(blob: unknown): ReadableStream<Uint8Array> {
    return checkBlob("$blobStream", blob).stream();
  }

  async blobCheck(value: unknown, { types, maxSize }: Options<typeof schema.blobCheck>): Promise<Blob> {
    const blob = checkBlob("$blobCheck", value);
    const rule = blobRule("$blobCheck", { types: types ?? null, maxSize: maxSize ?? null });
    const label = blob instanceof File ? `"${blob.name}"` : "The blob";
    if (blob.size > rule.maxSize) throw createHttpError(413, `${label} is larger than ${rule.maxSize} bytes`);
    const head = new Uint8Array(await blob.slice(0, SNIFF_BYTES).arrayBuffer());
    const type = acceptType(head, blob.type, rule.types, label);
    if (type === blob.type) return blob;
    return blob instanceof File ? new File([blob], blob.name, { type }) : new Blob([blob], { type });
  }
}

/** A value as a part of a blob: text, a blob, or bytes, copied so the blob's bytes are its own and of a plain buffer. */
function toBlobPart(value: unknown): BlobPart {
  if (typeof value === "string" || value instanceof Blob) return value;
  const bytes = getBytes(value);
  if (!bytes) throw new Error(`$blob takes bytes or text, or a stream of them, got ${value === null ? "null" : typeof value}`);
  return new Uint8Array(bytes);
}

function checkBlob(op: string, value: unknown): Blob {
  if (value instanceof Blob) return value;
  throw new Error(`${op} takes a blob or file, got ${value === null ? "null" : typeof value}`);
}
