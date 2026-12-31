import { Node, trackStream, type Context } from "./Node.js";
import { getBytes, closeStream, isStream, makeStream, splitStream, createStream, writeStream, type StreamKind } from "../streams.js";
import { ENDIANS, TYPE_NAMES, decodeNumbers } from "./Bytes.js";
import type { JexsNodeSchema, List, Methods, Options, Step } from "../schema.js";

/** What `$streamSplit` splits bytes into: what a `$fetch` stream splits into by Content-Type, lines, and numbers. */
const SPLIT_KINDS = ["text", "lines", "ndjson", "sse", "numbers"] as const satisfies readonly (StreamKind | "numbers")[];

const schema = {
    stream: {
      type: "array",
      output: { $ref: "#/$defs/_stream" },
      markdownDescription: "Makes a stream of values, starting with those given (`[]` for none). Write to it with `$streamWrite`, end it with `$streamClose`, and read it with `$foreach`, `$map`, `$filter`, `$find` or `$reduce`. As a route's `response`, each value is sent as it arrives.\n\nA write waits until the last value is read. A route's response is read only once its steps return, so write from a `$then`: a second write in the steps themselves would wait forever. The stream ends with the request that made it.",
      examples: [
        "{ \"$stream\": [\"a\", \"b\"], \"$as\": \"out\" }",
        "[{ \"$stream\": [], \"$as\": \"out\" }, { \"$streamWrite\": [{ \"$var\": \"out\" }, \"first\"], \"$then\": { \"$streamClose\": { \"$var\": \"out\" } } }, { \"response\": { \"$var\": \"out\" }, \"responseType\": \"sse\" }]",
      ],
    },
    streamWrite: {
      tuple: 2,
      prefixItems: [
        { $ref: "#/$defs/_stream", description: "The stream to write to, made by `stream`." },
        { description: "The value to write. `undefined` writes nothing." },
      ],
      output: { $ref: "#/$defs/_stream" },
      markdownDescription: "Writes a value to a stream `stream` made, resolving to the stream once the value is queued: while the stream holds a value its reader has not taken, the write waits. Throws when the stream is closed or its reader has cancelled it (a client that went away), which stops the steps writing to it.",
      examples: [
        "{ \"$streamWrite\": [{ \"$var\": \"out\" }, { \"$var\": \"message\" }] }",
      ],
    },
    streamClose: {
      $ref: "#/$defs/_stream",
      output: "null",
      markdownDescription: "Ends a stream `stream` made: its reader gets the values still queued, then the end. With `error`, the stream fails instead, so a server response sending it is cut and the client sees it fail. Closing a stream that has ended already does nothing.",
      examples: [
        "{ \"$streamClose\": { \"$var\": \"out\" } }",
        "{ \"$streamClose\": { \"$var\": \"out\" }, \"error\": { \"$var\": \"error.message\" } }",
      ],
      siblings: {
        error: {
          type: "string",
          description: "Fail the stream with this message instead of ending it. Given at all, it fails the stream, even when it resolves to nothing.",
        },
      },
    },
    streamSplit: {
      $ref: "#/$defs/_stream",
      output: { $ref: "#/$defs/_stream" },
      markdownDescription: "Splits a stream of bytes into the messages they carry, keeping whole one cut across two chunks: a request's `request.body`, a `$fetch` with `stream` and `raw`, a file's `$blobStream`. It reads that stream only as the new one is read.",
      outputDescription: "A stream of the messages.",
      examples: [
        "{ \"$foreach\": { \"$streamSplit\": { \"$var\": \"request.body\" }, \"kind\": \"ndjson\" }, \"item\": \"row\", \"do\": [{ \"$queryInsert\": \"events\", \"data\": { \"$var\": \"row\" } }] }",
        "{ \"$streamSplit\": { \"$blobStream\": { \"$file\": \"/logs/today.log\", \"raw\": true } }, \"kind\": \"lines\" }",
        "{ \"$foreach\": { \"$streamSplit\": { \"$blobStream\": { \"$file\": \"/data/index.f32\", \"raw\": true } }, \"kind\": \"numbers\", \"type\": \"float32\", \"count\": 1536 }, \"item\": \"embedding\", \"do\": { \"$vectorDot\": [{ \"$var\": \"embedding\" }, { \"$var\": \"query\" }] } }",
      ],
      siblings: {
        kind: {
          type: "string",
          enum: SPLIT_KINDS,
          required: true,
          markdownDescription: "What the bytes are split into: what a `$fetch` stream splits a response into by its Content-Type, lines, or numbers.",
          variants: {
            text: { markdownDescription: "UTF-8 text as it arrives, a string per chunk: a character split across two chunks is kept whole." },
            lines: { markdownDescription: "One string per line, without its line break." },
            ndjson: { markdownDescription: "One parsed JSON value per non-blank line." },
            sse: { markdownDescription: "Server-Sent Events: each event's `data`, parsed as JSON when it parses." },
            numbers: {
              markdownDescription: "Arrays of the numbers the bytes hold, each of the number `type`, as `$fromBytes` reads them whole: with `count`, one array of that many per message, such as one embedding of a stored index; without, the numbers each chunk completes. A number split across two chunks is kept whole, and a stream that ends partway through a number or a record fails.",
              siblings: {
                type: {
                  type: "string",
                  enum: TYPE_NAMES,
                  required: true,
                  description: "The number type the bytes hold: `\"int8\"`, `\"uint8\"`, `\"int16\"`, `\"uint16\"`, `\"int32\"`, `\"uint32\"`, `\"float32\"` or `\"float64\"`.",
                },
                endian: {
                  type: "string",
                  enum: ENDIANS,
                  default: "little",
                  description: "The byte order of numbers wider than one byte: `\"little\"` or `\"big\"`.",
                },
                count: {
                  type: "number",
                  description: "How many numbers make one message, a record. Without it, a message holds the numbers each chunk completes.",
                },
              },
            },
          },
        },
      },
    },
} as const satisfies JexsNodeSchema;

const schemaDefs = {
  _stream: {
    type: "object",
    not: {},
    description: "A stream of values read as they arrive, from `stream` or `$fetch` with `stream`. It is never written as data, only held in a variable.",
  },
};

export class StreamNode extends Node implements Methods<typeof schema> {
  static schema = schema;
  static schemaDefs = schemaDefs;

  stream(values: List, _options: unknown, context: Context): ReadableStream<unknown> {
    const stream = makeStream(Array.from(values));
    trackStream(context, stream);
    return stream;
  }

  streamWrite(target: unknown, value: unknown): Promise<unknown> {
    return writeStream("streamWrite", target, value).then(() => target);
  }

  streamClose(target: unknown, { error }: Options<typeof schema.streamClose>, _context: Context, step: Step): null {
    // Written at all, `error` fails the stream: a `$catch` passing on a message
    // it could not find still means the writing failed.
    closeStream("streamClose", target, step.error === undefined ? undefined : error || "the stream failed");
    return null;
  }

  streamSplit(source: unknown, { kind, type, endian, count }: Options<typeof schema.streamSplit>): ReadableStream<unknown> {
    if (!isStream(source)) throw new Error(`$streamSplit takes a stream of bytes, got ${source === null ? "null" : typeof source}`);
    if (kind !== "numbers") {
      const [chunks, cancel] = byteChunks(source);
      return splitStream(createStream(chunks, cancel), kind);
    }
    // Checked before the stream is read, so a wrong option leaves it unread.
    if (count !== undefined && (!Number.isInteger(count) || count < 1)) {
      throw new Error(`$streamSplit count takes how many numbers make a record, a whole number above 0, got ${JSON.stringify(count)}`);
    }
    if (type === undefined) throw new Error("$streamSplit needs a `type` with \"kind\": \"numbers\"");
    const [chunks, cancel] = byteChunks(source);
    return createStream(decodeNumbers(chunks, type, endian !== "big", count), cancel);
  }
}

/** A stream's values, each checked to be bytes, so a stream of anything else fails saying so; and how to cancel it. */
function byteChunks(source: ReadableStream<unknown>): [AsyncGenerator<Uint8Array>, (reason: unknown) => Promise<void>] {
  const reader = source.getReader();
  const chunks = (async function* (): AsyncGenerator<Uint8Array> {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      const chunk = getBytes(value);
      if (!chunk) throw new Error(`$streamSplit takes a stream of bytes, and this one holds ${value === null ? "null" : typeof value}`);
      yield chunk;
    }
  })();
  return [chunks, reason => reader.cancel(reason)];
}
