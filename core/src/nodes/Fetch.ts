import { Node, childScope, trackStream, type Context } from "./Node.js";
import { runSteps } from "../Resolver.js";
import { createHttpError } from "../errors.js";
import { jsonOrText, readMessages, createStream, type StreamKind } from "../streams.js";
import type { JexsNodeSchema, JexsPropertySchema, Methods, Options } from "../schema.js";

const TEXT_EXT = new Set([
  "txt", "html", "htm", "css", "svg", "md", "js", "ts", "tsx", "jsx",
  "glsl", "frag", "vert", "xml", "yaml", "yml", "csv", "log",
]);
const JSON_EXT = new Set(["json", "gltf"]);

type DecodeKind = "json" | "text" | "binary";

const METHODS = ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"] as const;
const NDJSON_TYPES = ["application/x-ndjson", "application/ndjson", "application/jsonl", "application/x-jsonl"];
const CREDENTIALS = ["omit", "same-origin", "include"] as const satisfies readonly RequestCredentials[];
const MODES = ["cors", "no-cors", "same-origin", "navigate"] as const satisfies readonly RequestMode[];
const REDIRECTS = ["follow", "error", "manual"] as const satisfies readonly RequestRedirect[];
const CACHES = ["default", "no-store", "reload", "no-cache", "force-cache", "only-if-cached"] as const satisfies readonly RequestCache[];

const BODY = {
  markdownDescription: "Request body. Strings, ArrayBuffers, typed arrays, `Blob`, `FormData` and `URLSearchParams` are sent verbatim; any other value is JSON-serialized and defaults `Content-Type` to `application/json`.",
} as const satisfies JexsPropertySchema;

/** Methods that change nothing on the server, so they carry no CSRF token. */
const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

/**
 * In a page, the CSRF token a Jexs server keeps in the `csrf` cookie, for a
 * state-changing request to the page's own origin; null in a worker, on the
 * server, or for any other request. Sending it is what lets the page's own
 * `$fetch` and form posts through the server's session check.
 */
export function pageCsrfToken(url: string, method: string): string | null {
  if (typeof document === "undefined" || typeof location === "undefined" || SAFE_METHODS.has(method)) return null;
  if (new URL(url, location.href).origin !== location.origin) return null;
  const match = /(?:^|;\s*)csrf=([^;]*)/.exec(document.cookie);
  return match ? decodeURIComponent(match[1]) : null;
}

/** Classify URL by file extension. Returns "json" | "text" | "binary" | "unknown". */
function classifyUrlExt(url: string): "json" | "text" | "binary" | "unknown" {
  const q = url.indexOf("?");
  const pathPart = q < 0 ? url : url.slice(0, q);
  const dot = pathPart.lastIndexOf(".");
  const slash = pathPart.lastIndexOf("/");
  if (dot < 0 || dot < slash) return "unknown";
  const ext = pathPart.slice(dot + 1).toLowerCase();
  if (JSON_EXT.has(ext)) return "json";
  if (TEXT_EXT.has(ext)) return "text";
  if (ext.length > 0 && ext.length <= 5) return "binary";
  return "unknown";
}

function isRawBody(value: unknown): value is BodyInit {
  return typeof value === "string"
    || value instanceof ArrayBuffer
    || ArrayBuffer.isView(value)
    || (typeof Blob !== "undefined" && value instanceof Blob)
    || (typeof FormData !== "undefined" && value instanceof FormData)
    || (typeof URLSearchParams !== "undefined" && value instanceof URLSearchParams);
}

/** URL extension first, then the response Content-Type, then bytes. */
function sniffKind(url: string, response: Response): DecodeKind {
  const ext = classifyUrlExt(url);
  if (ext !== "unknown") return ext;
  const contentType = response.headers.get("content-type") ?? "";
  if (contentType.includes("application/json") || contentType.includes("+json")) return "json";
  if (contentType.startsWith("text/")) return "text";
  return "binary";
}

/** How a streamed body splits into messages, from its Content-Type alone. */
function sniffStream(response: Response): StreamKind {
  const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
  if (contentType.startsWith("text/event-stream")) return "sse";
  if (NDJSON_TYPES.some(type => contentType.startsWith(type))) return "ndjson";
  if (contentType.startsWith("text/") || contentType.includes("application/json") || contentType.includes("+json")) return "text";
  return "binary";
}


function decode(response: Response, kind: DecodeKind): Promise<unknown> {
  if (kind === "text") return response.text();
  if (kind === "binary") return response.arrayBuffer();
  // An empty body reads as null rather than a parse error: endpoints that answer
  // a write with 200 and nothing else are common enough to not be an error here.
  return response.text().then(text => (text.trim() === "" ? null : JSON.parse(text)));
}

/** One-line excerpt of a failing response body, for the thrown message. */
function excerpt(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > 200 ? `${flat.slice(0, 200)}…` : flat;
}

/**
 * The body of a failing response, read from its own Content-Type rather than the
 * URL extension, and never left `raw`: an error page comes from the server's error
 * handler, not from the endpoint whose shape the URL advertises. Text either way,
 * parsed when it says JSON, so `response` stays something a template can read
 * and a worker can clone.
 */
function errorBody(response: Response, text: string): unknown {
  const contentType = response.headers.get("content-type") ?? "";
  return contentType.includes("application/json") || contentType.includes("+json") ? jsonOrText(text) : text;
}

const schema = {
    fetch: {
      type: "string",
      output: "any",
      markdownDescription: "Makes an HTTP request: a GET, or a write with `method` and `body`.\n\nThe response is decoded by the URL's extension when it has a known one, else by its Content-Type: JSON is parsed, text is a string, anything else is bytes. `raw` gives it undecoded, and `full` with its status and headers.\n\nA status outside 2xx throws. In `$catch`, `error.status` is that status and `response.body` what the server answered; a request that never completed has no `response`.\n\nHTML comes as a string, which content shows as text. To insert a fragment your own server rendered, trust it with `{ \"$html\": { \"$fetch\": \"/fragment\" } }`.\n\n`onMessage` and `stream` read a response as it arrives, such as an LLM's. A page of a Jexs server sends the session's CSRF token on its own.",
      outputDescription: "The decoded response body: a parsed value for JSON, a string for text, an ArrayBuffer for binary. With `raw`, a blob. With `stream` and no `onMessage`, a `ReadableStream` of the messages. A `204`/`205` response, any HEAD request and a body streamed to `onMessage` resolve to `null`.",
      examples: [
        "{ \"$fetch\": \"/api/users\", \"method\": \"POST\", \"body\": { \"name\": { \"$var\": \"name\" } } }\n{ \"$fetch\": \"/api/me\", \"headers\": { \"Authorization\": { \"$concat\": [\"Bearer \", { \"$var\": \"token\" }] } } }\n{ \"$fetch\": \"/api/flaky\", \"timeout\": 5000, \"$catch\": [{ \"$concat\": [\"failed: \", { \"$var\": \"error.status\" }] }] }\n{ \"$fetch\": \"/models/Duck.glb\", \"$as\": \"buf\" }\n{ \"$fetch\": \"https://api.anthropic.com/v1/messages\", \"method\": \"POST\", \"headers\": { \"x-api-key\": { \"$var\": \"env.ANTHROPIC_API_KEY\" }, \"anthropic-version\": \"2023-06-01\" }, \"body\": { \"model\": \"claude-opus-5-5\", \"max_tokens\": 1024, \"stream\": true, \"messages\": [{ \"role\": \"user\", \"content\": { \"$var\": \"prompt\" } }] }, \"onMessage\": [{ \"$if\": { \"$eq\": [{ \"$var\": \"message.type\" }, \"content_block_delta\"] }, \"then\": { \"$socketSend\": { \"$var\": \"message.delta.text\" } } }] }",
      ],
      // A sibling's value variants decide the output in the order the siblings
      // are declared: `full` before everything, `method` (HEAD's `null`) next,
      // and `stream` before `raw`, whose bytes it streams.
      siblings: {
        full: {
          type: "boolean",
          markdownDescription: "Gives the whole response instead of its body: `status`, `ok`, `headers`, `body` and `url`. A status outside 2xx still throws. A Server-Sent Events stream gives whole events, `{ event, data, id }`, instead of their `data`.",
          examples: [
            "{ \"$fetch\": \"/api/thing\", \"full\": true, \"$as\": \"res\" }",
          ],
          variants: {
            true: { output: { $ref: "#/$defs/_fetchResponse" }, outputDescription: "The whole response: `status`, `ok`, `headers`, the decoded `body` and the final `url`." },
          },
        },
        method: {
          type: "string",
          enum: METHODS,
          default: "GET",
          description: "HTTP method (default `\"GET\"`). `GET` and `HEAD` never send a body.",
          variants: {
            HEAD: { output: "null", markdownDescription: "Fetches only the headers, so the step resolves to `null` (pass `full` to read them)." },
            // Every method the runtime sends a body with carries the `body` sibling.
            POST: { siblings: { body: BODY } },
            PUT: { siblings: { body: BODY } },
            PATCH: { siblings: { body: BODY } },
            DELETE: { siblings: { body: BODY } },
            OPTIONS: { siblings: { body: BODY } },
          },
        },
        stream: {
          type: "boolean",
          variants: {
            true: { output: { type: "object", $ref: "#/$defs/_stream" }, outputDescription: "The body's messages as a stream, as soon as the status is in, or with `raw` its bytes as they arrive (with `onMessage` as well, `onMessage` takes them and the step gives `null`)." },
          },
          markdownDescription: "Gives the body as a stream of messages, read as they arrive. The Content-Type says how it splits: `text/event-stream` gives each event's `data` (parsed when it is JSON; the whole event with `full`), NDJSON one value per line, other text its chunks, and anything else chunks of bytes. With `raw` it is always bytes, for `$streamSplit`.\n\nSent as a route's `response`, it is relayed to the client as it arrives. Read it, send it or cancel it: one left alone keeps its request open.",
          examples: [
            "{ \"response\": { \"$fetch\": \"https://api.example.com/events\", \"stream\": true }, \"responseType\": \"sse\" }",
            "{ \"$streamSplit\": { \"$fetch\": \"https://example.com/export.log\", \"stream\": true, \"raw\": true }, \"kind\": \"lines\" }",
          ],
        },
        raw: {
          type: "boolean",
          markdownDescription: "Gives the body as a blob, undecoded, with the media type the server sent as its `type`. The whole body is downloaded to make it; for one too large to hold, use `stream`, with which `raw` gives the body's bytes as they arrive instead. With `full`, the blob is the response's `body`.",
          examples: [
            "{ \"$file\": \"/downloads/report.pdf\", \"write\": { \"$fetch\": { \"$var\": \"url\" }, \"raw\": true } }",
            "{ \"$parseJSON\": { \"$fetch\": \"https://example.com/feed\", \"raw\": true } }",
          ],
          variants: {
            true: { output: { type: "object", $ref: "#/$defs/_blob" }, outputDescription: "The body as a blob." },
          },
        },
        headers: {
          map: true,
          markdownDescription: "Request headers: a map, or a step resolving to one. Each value is resolved as an expression and matched case-insensitively, so an explicit `Content-Type` replaces the `application/json` default. Entries resolving to `null`/`undefined` are dropped.",
          examples: [
            "{ \"headers\": { \"Authorization\": { \"$concat\": [\"Bearer \", { \"$var\": \"token\" }] }, \"Accept\": \"application/json\" } }",
          ],
        },
        timeout: {
          type: "number",
          default: 0,
          markdownDescription: "Abort the request after this many milliseconds and throw a `408`. `0` (the default) waits indefinitely. It covers the whole exchange, so leave it at `0` for a stream that may run long.",
        },
        credentials: {
          type: "string",
          enum: CREDENTIALS,
          description: "Whether the browser sends cookies and HTTP auth. Use `\"include\"` for cross-origin cookie auth. Ignored outside the browser.",
        },
        mode: {
          type: "string",
          enum: MODES,
          description: "Browser request mode. Ignored outside the browser.",
        },
        redirect: {
          type: "string",
          enum: REDIRECTS,
          default: "follow",
          markdownDescription: "How to treat a 3xx: follow it (default), throw, or with `\"manual\"` give it as the result (with `full`, to read its `location`). A browser hides a manual redirect's status and headers: `status` is `0`.",
        },
        cache: {
          type: "string",
          enum: CACHES,
          description: "HTTP cache mode. Ignored outside the browser.",
        },
      },
      variants: {
        onMessage: {
          steps: true,
          output: "null",
          outputDescription: "`null`, once the body ends; with `full`, the response with a `null` body.",
          markdownDescription: "Steps run for each message as it arrives, in order, with `message` in scope. The body splits into messages as with `stream`. The step gives `null` once the body ends, so gather what the messages carry with a `$bubble` write as they come. An error in the steps cancels the rest and reaches this step's `$catch`.",
          examples: [
            "{ \"$fetch\": \"/api/events\", \"onMessage\": [{ \"$push\": [{ \"$var\": \"events\" }, { \"$var\": \"message\" }] }] }",
          ],
          // Inside onMessage, as the messages take the body: full still gives the response, its body null.
          siblings: {
            full: {
              type: "boolean",
              description: "Resolves to the whole response once the body ends, its `body` `null`.",
              variants: {
                true: { output: { $ref: "#/$defs/_fetchResponse" }, outputDescription: "The response, its `body` `null` as the messages took it." },
              },
            },
          },
        },
      },
    },
} as const satisfies JexsNodeSchema;

const schemaDefs = {
  _fetchResponse: {
    type: "object",
    description: "A response as `full` returns it, and as a failed `$fetch` hands `$catch` in `response`.",
    properties: {
      status: { type: "number", description: "HTTP status code; `0` when the request never got a response." },
      ok: { type: "boolean", description: "Whether the status is 2xx." },
      headers: { type: "object", additionalProperties: { type: "string" }, description: "Response headers, names lowercased." },
      body: { description: "The decoded body: JSON, a string, or an ArrayBuffer, as the response decides, or a blob with `raw`." },
      url: { type: "string", description: "The final URL, after any redirects." },
    },
  },
};

export class FetchNode extends Node implements Methods<typeof schema> {
  static schema = schema;
  static schemaDefs = schemaDefs;

  async fetch(url: string, o: Options<typeof schema.fetch>, context: Context): Promise<unknown> {
    const method = o.method;
    const full = o.full === true;
    const headers = new Headers();
    const options: RequestInit = { method, headers };
    // The schema gives `body` only with a method that sends one.
    if (o.body !== null && o.body !== undefined) {
      // A raw body goes out verbatim so a custom Content-Type (form-encoded,
      // plain text, XML) describes the payload it was written for, and so a
      // binary upload survives the trip.
      if (isRawBody(o.body)) {
        options.body = o.body;
      } else {
        headers.set("Content-Type", "application/json");
        options.body = JSON.stringify(o.body);
      }
    }
    const csrf = pageCsrfToken(url, method);
    if (csrf) headers.set("x-csrf-token", csrf);
    // Applied last, and `set` is case-insensitive, so an author's Content-Type
    // replaces the default rather than appending a second value to it.
    for (const [name, value] of Object.entries(o.headers ?? {})) {
      if (value === null || value === undefined) continue;
      headers.set(name, String(value));
    }
    if (o.credentials !== undefined) options.credentials = o.credentials;
    if (o.mode !== undefined) options.mode = o.mode;
    if (o.cache !== undefined) options.cache = o.cache;
    options.redirect = o.redirect;
    const raw = o.raw === true;
    // Steps run per message, so they stay a template rather than resolving here.
    const onMessage = o.onMessage;
    const streamed = onMessage !== undefined || o.stream === true;
    const timeout = o.timeout;
    if (timeout > 0) options.signal = AbortSignal.timeout(timeout);

    let response: Response;
    try {
      response = await fetch(url, options);
    } catch (err) {
      if (timeout > 0 && err instanceof Error && err.name === "TimeoutError") {
        throw createHttpError(408, `${method} ${url} timed out after ${timeout}ms`);
      }
      throw err;
    }

    // Derived rather than read off `response.ok`: that is exactly how the spec
    // defines the property, and a Response-like that omits it (a polyfill, a
    // stub) would otherwise read as a failure and throw on a perfectly good 200.
    const ok = response.status >= 200 && response.status < 300;
    // A manual redirect asked for the 3xx (an opaque one in the browser), so it
    // is the answer rather than a failure.
    const redirected = options.redirect === "manual"
      && ((response.status >= 300 && response.status < 400) || response.type === "opaqueredirect");
    if (!ok && !redirected) {
      const text = await response.text().catch(() => "");
      const reason = excerpt(text) || response.statusText;
      throw createHttpError(
        response.status,
        `${method} ${url} failed with ${response.status}${reason ? `: ${reason}` : ""}`,
        {
          response: {
            ok: false,
            status: response.status,
            headers: Object.fromEntries(response.headers.entries()),
            body: errorBody(response, text),
            url: response.url,
          },
        },
      );
    }

    // 204/205 and HEAD carry no body by spec, so there is nothing to decode.
    const bodyless = method === "HEAD" || response.status === 204 || response.status === 205;
    let body: unknown = null;
    if (streamed) {
      if (!bodyless && response.body) {
        const reader = response.body.getReader();
        const messages = readMessages(reader, raw ? "binary" : sniffStream(response), full);
        if (onMessage === undefined) {
          const stream = createStream(messages, reason => reader.cancel(reason));
          trackStream(context, stream);
          body = stream;
        } else {
          // Each message's steps finish before the next is read: they run in order,
          // and a slow handler slows the reading rather than piling up behind it.
          for await (const message of messages) {
            await runSteps(onMessage, childScope(context, "message", message));
          }
        }
      }
    } else if (!bodyless) {
      body = raw ? await response.blob() : await decode(response, sniffKind(url, response));
    }

    if (!full) return body;
    return {
      status: response.status,
      ok,
      headers: Object.fromEntries(response.headers.entries()),
      body,
      url: response.url,
    };
  }
}
