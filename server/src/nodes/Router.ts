import { Node, Context, isStep, resolve, runSteps, createHttpError, isObject } from "@jexs/core";
import { readRequestBody } from "../request/body.js";
import type { JexsNodeSchema, Methods } from "@jexs/core";
import { assertValid } from "./Schema.js";

/**
 * Route handler structure.
 *
 * `queryParams` and `body` are standard JSON Schema (draft 2020-12) objects,
 * validated through the resolver's SchemaNode against the request's query string /
 * parsed body. URL path params are matched and constrained structurally via
 * `paramName` / `paramRegex` at each route node, not by a handler schema.
 */
/** A route leaf: a `$file` step (the router's `queryParams`/`body` ride along
 *  as its own fields), or a `do` step list. */
interface RouteHandler {
  $file?: unknown;
  do?: unknown;
  queryParams?: Record<string, unknown>;
  body?: Record<string, unknown>;
  /** The file fields of a multipart form the handler takes, each with its rules. */
  upload?: unknown;
  /** Leave the body a stream for `do` to read, checked as it is read. */
  stream?: boolean;
}

/**
 * Route node structure
 */
interface RouteNode {
  paramName?: string;
  paramRegex?: string;
  methods?: Record<string, RouteHandler>;
  children?: Record<string, RouteNode>;
}

/**
 * The route node `value` stands for. A literal node is used as written. A step
 * (`{ "$var": "adminRoutes" }`, or an `$if` returning one) is resolved when the
 * matcher reaches it, so it sees the params captured above it and never runs for
 * a path that does not reach it. Resolving the whole tree up front would instead
 * run every step inside it: each `$file` leaf would render before matching.
 * Nothing there, or a falsy result (an `$if` whose condition failed), means no
 * node, and matching moves on.
 */
async function nodeAt(value: unknown, where: string, context: Context): Promise<RouteNode | null> {
  if (!isStep(value)) return isObject(value) ? value as RouteNode : null;
  const node = await resolve(value, context);
  if (!node) return null;
  if (!isObject(node) || isStep(node)) {
    throw createHttpError(500, `${where}: a route node must be, or resolve to, a route tree`);
  }
  return node as RouteNode;
}

/** Where a node sits, for an error: the path segments matched so far, then its key. */
function nodePath(segments: string[], index: number, key: string): string {
  return "/" + [...segments.slice(0, index), key].join("/");
}

/** Compiled `paramRegex` by route entry, with the pattern it was built from. */
type ParamRegexes = WeakMap<RouteNode, { pattern: string; re: RegExp }>;

/** The route entry's `paramRegex`, anchored to the whole value: the group keeps an
 *  alternation like `new|edit` from matching `newsletter`. The stored pattern
 *  catches an entry whose `paramRegex` was reassigned. */
function getParamRegex(paramRegexes: ParamRegexes, node: RouteNode, pattern: string): RegExp {
  const hit = paramRegexes.get(node);
  if (hit && hit.pattern === pattern) return hit.re;
  let re: RegExp;
  try {
    re = new RegExp(`^(?:${pattern})$`);
  } catch (e) {
    throw new Error(`Invalid paramRegex "${pattern}": ${e instanceof Error ? e.message : String(e)}`);
  }
  paramRegexes.set(node, { pattern, re });
  return re;
}

const schema = {
    routes: {
      $ref: "#/$defs/_routesSlot",
      // The tree is walked as written: a node written as a step resolves only
      // when the matcher reaches it, after the params above it.
      lazy: true,
      markdownDescription: "Runs the handler of the request's path and method, from a tree of routes: `methods` handles a node's own path, by method, and `children` its next segment by name. `*` takes any one segment, read as `request.params.<paramName>` and limited by `paramRegex`, which matches the whole of it; `**` takes the rest of the path.\n\nA handler is a `$file` or a `do` of steps. Its `queryParams` and `body` are JSON Schemas the request is checked against, a 400 when it fails, and `upload` names the file fields a form may send: `{ \"photo\": { \"types\": [\"image/*\"] } }`. The steps then read `request.body`. With `stream: true` they read it as it arrives. A `WS` handler takes a WebSocket with `$socketAccept`.\n\nA route node may be an expression, resolved when it is reached: `{ \"$if\": { \"$var\": \"session.admin\" }, \"then\": { \"$var\": \"adminRoutes\" } }`. Load the tree it gives with `data: true`, or its handlers run. The README of @jexs/server covers uploads and streaming.",
      outputDescription: "The matched handler's result, as it stands: a rendered `$file` page, or what its `do` yields. As the value a `$listen` request's steps end with, it is the response. Throws a 404 HTTP error when no route matches, so use a catch-all route (`**`) or wrap calls in `$catch` to handle not-found.",
      examples: [
        "{ \"$routes\": { \"children\": { \"users\": { \"methods\": { \"GET\": { \"$file\": \"pages/users.json\" } } } } } }",
      ],
    },
} as const satisfies JexsNodeSchema;

export class RouterNode extends Node implements Methods<typeof schema> {
  static schema = schema;

  static schemaDefs = {
    // A route node, or a step that produces one (resolved when reached).
    _routesSlot: {
      if: { type: "object", propertyNames: { not: { pattern: "^\\$" } } },
      then: { $ref: "#/$defs/_routeNode" },
      else: { $ref: "#/$defs/exprFlat" },
    },
    _routeNode: {
      type: "object",
      properties: {
        paramName:  { type: "string" },
        paramRegex: { type: "string", format: "regex" },
        methods:    { $ref: "#/$defs/_routeMethods" },
        children:   { type: "object", additionalProperties: { $ref: "#/$defs/_routesSlot" } },
      },
      additionalProperties: false,
    },
    _routeMethods: {
      type: "object",
      patternProperties: {
        "^(GET|POST|PUT|DELETE|PATCH|WS|HEAD|OPTIONS)$": { $ref: "#/$defs/_routeHandler" },
      },
      additionalProperties: false,
    },
    _routeHandler: {
      type: "object",
      properties: {
        // The leaf is a FileNode step, resolved as one, so its path takes an expression too.
        $file:   { $ref: "#/$defs/strOrExpr" },
        do:      { $ref: "#/$defs/steps" },
        // `queryParams`/`body` values are themselves JSON Schemas — describe them with
        // the 2020-12 meta-schema so editors give full JSON-Schema autocomplete
        // inside them (NOT exprFlat: these are static author-time schemas).
        queryParams: { $ref: "#/$defs/_jsonSchema" },
        body:        { $ref: "#/$defs/_jsonSchema" },
        // The file fields a multipart form may send, as `$requestBody` takes them, and whether the body is left a stream.
        upload:      { $ref: "#/$defs/_upload" },
        stream:      { type: "boolean", description: "Leave the body a stream for `do` to read as it arrives, rather than reading it whole first." },
      },
      // One node to an object: a handler is a template, a step list or a bare
      // expression, never two. A step list already covers both, file last:
      //   { "do": [ { …, "$as": "user" }, { "$file": "pages/user.json" } ] }
      not: { required: ["$file", "do"] },
    },
    _jsonSchema: { $ref: "https://json-schema.org/draft/2020-12/schema" },
  };

  /**
   * Compiled `paramRegex`, per RouterNode so resolvers never share an entry.
   * Keyed by the route entry, so each one lives exactly as long as the route
   * tree that declared it.
   */
  private readonly paramRegexes: ParamRegexes = new WeakMap();

  routes(tree: unknown, _options: unknown, context: Context): Promise<unknown> {
    const method = context.request?.method?.toUpperCase() ?? "GET";
    const path = context.request?.path ?? "/";
    // Captured params land here as matching goes, so a node resolved on the way
    // and the handler both read them as `request.params`.
    const params: Record<string, string> = {};
    if (isObject(context.request)) context.request.params = params;
    return (async () => {
      const root = await nodeAt(tree, "/", context);
      const handler = root ? await matchRoute(this.paramRegexes, root, path, method, context, params) : null;
      if (!handler) throw createHttpError(404, "Not Found");
      if (isHandlerShape(handler)) return executeHandler(handler, context);

      // Not a `$file`/`do` object, so the handler is an expression that has to
      // produce one. What it produces is the handler, `queryParams` and `body`
      // included, and takes the same path as an inline object.
      return resolve(handler, context, value => {
        if (!isHandlerShape(value)) {
          throw createHttpError(500, `${method} ${path}: a route handler must be, or resolve to, a "$file" step or a "do" object`);
        }
        return executeHandler(value, context);
      });
    })() as Promise<unknown>;
  }
}

/** One request's match: what it looks for, and where captured params go. */
interface Match {
  paramRegexes: ParamRegexes;
  segments: string[];
  method: string;
  context: Context;
  params: Record<string, string>;
}

/**
 * The node's handler for `method`. A HEAD asks for the headers a GET would get
 * (RFC 9110 §9.3.2), so a node without one of its own answers it with its GET.
 */
function handlerFor(node: RouteNode, method: string): RouteHandler | null {
  return node.methods?.[method] ?? (method === "HEAD" ? node.methods?.GET : undefined) ?? null;
}

/**
 * Match route against path starting from root node. Params are captured into
 * `params` as they are matched, and a node written as a step is resolved when
 * reached.
 */
async function matchRoute(
  paramRegexes: ParamRegexes,
  root: RouteNode,
  urlPath: string,
  method: string,
  context: Context,
  params: Record<string, string>,
): Promise<RouteHandler | null> {
  const segments = urlPath.split("/").filter(Boolean);

  // If path is "/" (no segments), check root methods
  if (segments.length === 0) {
    return handlerFor(root, method);
  }

  // Match segments starting from root's children
  if (root.children) {
    return matchSegments({ paramRegexes, segments, method, context, params }, root.children, 0);
  }

  return null;
}

/**
 * Recursively match segments against children
 */
async function matchSegments(
  match: Match,
  children: Record<string, RouteNode>,
  index: number,
): Promise<RouteHandler | null> {
  const { paramRegexes, segments, context, params } = match;
  const segment = segments[index];

  // 1. Try exact match
  if (segment in children) {
    const node = await nodeAt(children[segment], nodePath(segments, index, segment), context);
    if (node) {
      const result = await matchNode(match, node, index);
      if (result) return result;
    }
  }

  // 2. Try * (single param). Resolved first: its paramRegex and paramName are on the node.
  if ("*" in children) {
    const node = await nodeAt(children["*"], nodePath(segments, index, "*"), context);
    if (node && (!node.paramRegex || getParamRegex(paramRegexes, node, node.paramRegex).test(segment))) {
      if (node.paramName) params[node.paramName] = segment;
      const result = await matchNode(match, node, index);
      if (result) return result;
      // Matched no further down, so the segment is not this param.
      if (node.paramName) delete params[node.paramName];
    }
  }

  // 3. Try ** (catch-all)
  return tryCatchAll(match, children, index);
}

/**
 * Try to match catch-all route
 */
async function tryCatchAll(
  { paramRegexes, segments, method, context, params }: Match,
  children: Record<string, RouteNode>,
  index: number,
): Promise<RouteHandler | null> {
  if ("**" in children) {
    const node = await nodeAt(children["**"], nodePath(segments, index, "**"), context);
    if (!node) return null;
    const rest = segments.slice(index).join("/");

    // Validate against paramRegex before capturing — a non-matching rest-path
    // means this catch-all does not apply (mirrors the `*` single-param check).
    if (node.paramRegex && !getParamRegex(paramRegexes, node, node.paramRegex).test(rest)) {
      return null;
    }

    const handler = handlerFor(node, method);
    if (handler && node.paramName) params[node.paramName] = rest;
    return handler;
  }

  return null;
}

/**
 * Match a specific node (after segment matched).
 */
async function matchNode(match: Match, node: RouteNode, index: number): Promise<RouteHandler | null> {
  const nextIndex = index + 1;
  const isLast = nextIndex >= match.segments.length;

  if (isLast) {
    return handlerFor(node, match.method);
  }

  if (node.children) {
    return matchSegments(match, node.children, nextIndex);
  }

  return null;
}

/**
 * Execute route handler
 */
async function executeHandler(handler: RouteHandler, context: Context): Promise<unknown> {
  // The request checks a handler declares: its query/body schemas and the files
  // it takes. Read from the handler that runs, so an expression handler's come
  // from whatever it resolved to. The schemas validate through the resolver's
  // SchemaNode, so they can `$ref` registered schemas, `table/<name>` included.
  // The query is checked before the body is read, so a request it refuses has
  // none of its files stored. The body is then read whole, checked as it is
  // read, and made `request.body`, as `$requestBody` does it.
  if (handler.queryParams) assertValid(context, handler.queryParams, context.request?.query ?? {}, "query");
  await readRequestBody(context, "route", { schema: handler.body, upload: handler.upload, stream: handler.stream === true });

  if (handler.do !== undefined) {
    return (await runSteps(handler.do, context)) ?? null;
  }
  // A `$file` step, then, since `isHandlerShape` admits nothing else. Resolved through
  // the resolver so FileNode loads it and ElementNode renders it.
  return resolve(handler, context);
}

/**
 * A value the router can execute as a handler rather than send as a body. Tests
 * what the branches above actually act on, so a match always leaves by one of
 * them and the resolve below never reaches this function twice.
 */
function isHandlerShape(value: unknown): value is RouteHandler {
  return isObject(value) && (value.do !== undefined || !!value.$file);
}
