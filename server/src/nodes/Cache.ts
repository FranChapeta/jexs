import { Node, Context, getLogger, getResolver } from "@jexs/core";
import type { CacheAdapter, CacheConfig } from "../cache/CacheAdapter.js";
import { MemoryCache } from "../cache/MemoryCache.js";
import { RedisCache } from "../cache/RedisCache.js";
import { MemcachedCache } from "../cache/MemcachedCache.js";
import { parseTls, TLS_STRINGS } from "../connection.js";
import { isProduction } from "../env.js";
import type { JexsNodeSchema, JexsPropertySchema, Methods, Options } from "@jexs/core";

/** The adapter a `$cacheConnect` config asks for. */
function createAdapter(config: CacheConfig): CacheAdapter {
  switch (config.type) {
    case "redis":
      return new RedisCache({ ...config.redis, prefix: config.prefix });
    case "memcached":
      return new MemcachedCache({ ...config.memcached, prefix: config.prefix });
    case "memory":
    default:
      return new MemoryCache({ prefix: config.prefix, ...config.memory });
  }
}

export class CacheNode extends Node implements Methods<Schema, typeof CacheNode.commonSiblings> {
  /** This resolver's caches by name, and whichever connected first. Instance
   *  fields, so one resolver's `$cacheConnect`, `close` or `clear` never touches
   *  another's; `dispose` closes them. */
  private readonly adapters = new Map<string, CacheAdapter>();
  private defaultName: string | null = null;

  /**
   * One of the resolver's caches, which its sessions and translations use too:
   * the one under `name`, or the default without one. In development the
   * default is an in-memory cache until `$cacheConnect` opens another; in
   * production it must be connected, since sessions kept in one process's memory
   * are lost on restart and not shared between instances. A named cache must have
   * been connected. Static, since every method on a Node registers as an op.
   */
  static getCache(context: Context, name?: string): CacheAdapter {
    const node = getResolver(context).getNode("cache");
    if (!(node instanceof CacheNode)) {
      throw new Error("No CacheNode in this resolver; build it with serverNodes().");
    }
    const key = name ?? node.defaultName ?? "default";
    const adapter = node.adapters.get(key);
    if (adapter) return adapter;
    if (name !== undefined) {
      throw new Error(`Cache "${name}" is not connected. Open it with { "$cacheConnect": "memory", "connection": "${name}" }`);
    }
    if (isProduction()) {
      throw new Error('No cache is connected. In production, connect one, e.g. { "$cacheConnect": "redis", "url": ... }, or { "$cacheConnect": "memory" } to keep it in this process on purpose');
    }
    getLogger(context).warn("[cache] Not connected, using memory cache");
    const fallback = new MemoryCache();
    node.adapters.set(key, fallback);
    node.defaultName ??= key;
    return fallback;
  }

  dispose(): void {
    for (const adapter of this.adapters.values()) void adapter.close().catch(() => {});
    this.adapters.clear();
    this.defaultName = null;
  }

  static schema = {
    cacheConnect: {
      type: "string",
      enum: ["redis", "memory", "memcached"],
      output: "string",
      markdownDescription: "Opens a named cache, replacing any already open under that name. The first one opened is the default, which the other `cache-*` ops, sessions and translations use unless told otherwise. The value selects the driver; connection details vary by driver. Redis also accepts a `url` connection string in place of the discrete host/port properties — memcached does not, because its connection format is the server list itself.",
      outputDescription: "The connected driver name (`\"memory\"`, `\"redis\"`, or `\"memcached\"`).",
      examples: [
        "{ \"$cacheConnect\": \"memory\" }",
        "{ \"$cacheConnect\": \"redis\", \"host\": \"localhost\", \"port\": 6379 }",
        "{ \"$cacheConnect\": \"redis\", \"url\": { \"$var\": \"env.REDIS_URL\" } }",
        "{ \"$cacheConnect\": \"memcached\", \"servers\": [\"localhost:11211\"] }",
        "{ \"$cacheConnect\": \"redis\", \"connection\": \"sessions\", \"url\": { \"$var\": \"env.REDIS_URL\" } }",
      ],
      siblings: {
        prefix:     { type: "string", description: "Key prefix applied to every operation." },
      },
      variants: {
        redis: {
          markdownDescription: "Redis driver.",
          siblings: {
            tls: {
              type: ["boolean", "string", "object"],
              enum: TLS_STRINGS,
              markdownDescription: "TLS for the connection. `true` encrypts AND verifies against the system trust store — the strictest setting, which fails on a private CA. An object takes `ca`, `cert`, `key`, `passphrase`, `servername`, `rejectUnauthorized`, `minVersion` and `ciphers`. The string forms (`\"true\"`, `\"1\"`, `\"require\"`, `\"false\"`, `\"0\"`, `\"disable\"`) are for a value arriving from `env` as text. Implied by a `rediss://` url.\n\nCertificates are PEM **content**, not paths: load the file first with `{ \"$fromBytes\": { \"$file\": \"/certs/redis-ca.pem\" }, \"$as\": \"ca\" }` and pass `{ \"$var\": \"ca\" }`.",
              examples: [
                "true",
                "{ \"ca\": { \"$var\": \"ca\" }, \"servername\": \"cache.internal\" }",
              ],
            },
          },
          variants: {
            url: {
              type: "string",
              markdownDescription: "Connection string, e.g. `rediss://user:pass@host:6379/0`. `redis://` is plaintext, `rediss://` negotiates TLS. Carries host, port, credentials and database index, so it replaces `host`.",
            },
            host: {
              type: "string",
              markdownDescription: "Redis hostname, spelling the endpoint out instead of passing a `url`.",
              siblings: {
                port:     { type: "number", description: "Redis port (default 6379)." },
                user:     { type: "string", description: "ACL username (Redis 6+)." },
                password: { type: "string", description: "Auth password." },
                db:       { type: "number", description: "Database index." },
              },
            },
          },
        },
        memcached: {
          markdownDescription: "Memcached driver. There is no `url` here as there is for `redis`: memcached's connection format is the `host:port` server list itself, with credentials alongside, which is what providers hand you. TLS is not supported by the underlying `memjs` client — tunnel it (stunnel, a service mesh) or use Redis where the traffic must be encrypted.",
          variants: {
            servers: {
              type: "array",
              items: { type: "string" },
              markdownDescription: "Server list as `host:port` strings.",
              siblings: {
                user:     { type: "string", description: "SASL username." },
                password: { type: "string", description: "SASL password." },
              },
            },
            host: {
              type: "string",
              markdownDescription: "Hostname of a single server, the shorthand for a one-entry `servers`.",
              siblings: {
                port:     { type: "number", description: "Port (default 11211)." },
                user:     { type: "string", description: "SASL username." },
                password: { type: "string", description: "SASL password." },
              },
            },
          },
        },
        memory: {
          markdownDescription: "In-memory driver.",
          siblings: {
            maxSize:     { type: "number", description: "Maximum entry count." },
            checkPeriod: { type: "number", description: "How often, in milliseconds, expired entries are swept out (default 60000, one minute); `0` turns the sweep off, leaving an expired entry to go when it is next read." },
          },
        },
      },
    },
    cacheGet: {
      type: "string",
      markdownDescription: "Reads the value stored under `key`.",
      outputDescription: "The stored value (any JSON type), or `null` if the key is absent or expired.",
      examples: [
        "{ \"$cacheGet\": \"user:42\" }",
      ],
    },
    cacheSet: {
      type: "string",
      output: "any",
      markdownDescription: "Writes the `value` sibling under the given key. Optional `ttl` sibling sets expiry in seconds.",
      outputDescription: "The value it stored, once it is stored, so the step can stand where the value is needed.",
      examples: [
        "{ \"$cacheSet\": \"user:42\", \"value\": { \"$var\": \"user\" }, \"ttl\": 3600 }",
      ],
      siblings: {
        value: { required: true, description: "Value to store." },
        ttl:   { type: "number", description: "Time-to-live in seconds." },
      },
    },
    cacheIncrement: {
      type: "string",
      output: "number",
      markdownDescription: "Adds to the number stored under the key, in one step on the cache itself, so requests counting at once never lose a count: what a rate limit counts with. A missing key starts at 0 and expires after `ttl` seconds; adding to a key that exists keeps its expiry, so the count resets a fixed time after it began.",
      outputDescription: "The number after adding.",
      examples: [
        "{ \"$cacheIncrement\": { \"$concat\": [\"login:\", { \"$var\": \"request.ip\" }] }, \"ttl\": 900, \"$as\": \"attempts\" }",
      ],
      siblings: {
        by:  { type: "number", description: "What to add (default 1). Memcached takes only whole numbers." },
        ttl: { type: "number", description: "Seconds the count lives, from the step that made it." },
      },
    },
    cacheDecrement: {
      type: "string",
      output: "number",
      markdownDescription: "Takes from the number stored under the key, in one step on the cache itself, as `cacheIncrement` adds: what gives back a slot a count took, such as a connection that closed. A missing key starts at 0 and expires after `ttl` seconds; taking from a key that exists keeps its expiry. On Memcached the count stops at 0; elsewhere it can go below.",
      outputDescription: "The number after taking.",
      examples: [
        "{ \"$cacheDecrement\": { \"$concat\": [\"online:\", { \"$var\": \"room\" }] } }",
      ],
      siblings: {
        by:  { type: "number", description: "What to take (default 1). Memcached takes only whole numbers." },
        ttl: { type: "number", description: "Seconds the count lives, from the step that made it." },
      },
    },
    cacheDelete: {
      type: "string",
      output: "boolean",
      markdownDescription: "Removes the entry under `key`.",
      outputDescription: "`true` if the key existed and was removed, otherwise `false`.",
      examples: [
        "{ \"$cacheDelete\": \"user:42\" }",
      ],
    },
    cacheHas: {
      type: "string",
      output: "boolean",
      markdownDescription: "Checks whether `key` is present in the cache.",
      outputDescription: "`true` if the key is present (and unexpired), otherwise `false`.",
      examples: [
        "{ \"$cacheHas\": \"user:42\" }",
      ],
    },
    // Keyless lifecycle / bulk ops fold into the bare `cache` key (value-mode):
    // their value carries no key, so the op name takes the value slot. Keyed CRUD
    // (`cacheGet`/`set`/`has`/`delete`) and the driver-valued `cacheConnect`
    // keep their prefix.
    cache: {
      type: "string",
      enum: ["close", "clear", "stats"],
      markdownDescription: "Cache lifecycle / bulk operation (the value is the op).",
      examples: [
        "{ \"$cache\": \"stats\" }",
        "{ \"$cache\": \"clear\" }",
      ],
      variants: {
        close: { output: "null", markdownDescription: "Closes a cache. Closing the default leaves an in-memory default until another cache is opened." },
        clear: { output: "null", markdownDescription: "Removes every entry.", outputDescription: "Always `null`." },
        stats: {
          output: {
            type: "object",
            properties: {
              type: { type: "string", description: "The driver: `memory`, `redis` or `memcached`." },
              size: { type: "number", description: "How many entries it holds." },
              maxSize: { type: "number", description: "Memory driver: its entry limit." },
              bytes: { type: "number", description: "Redis and memcached: the memory in use." },
              maxBytes: { type: "number", description: "The memory limit, where the driver reports one." },
            },
          },
          markdownDescription: "Reports driver statistics.",
          outputDescription: "The entry count and, where the driver knows them, its limits and memory use.",
        },
      },
    },
  } as const satisfies JexsNodeSchema;

  static commonSiblings = {
    connection: {
      type: "string",
      description: "Name of the cache connection (default `\"default\"`, or whichever cache connected first).",
    },
  } as const satisfies Record<string, JexsPropertySchema>;

  cacheConnect(type: CacheConfig["type"], o: Options<Schema["cacheConnect"]> & OnConnection, context: Context): string {
    const config: CacheConfig = { type };

    if (o.prefix) config.prefix = o.prefix;
    requireOneEndpoint(o, type);

    if (type === "redis") {
      config.redis = {};
      if (o.url) {
        config.redis.url = o.url;
      } else {
        if (o.host) config.redis.host = o.host;
        if (o.port) config.redis.port = o.port;
        if (o.user) config.redis.username = o.user;
        if (o.password) config.redis.password = o.password;
        if (o.db) config.redis.db = o.db;
      }
      const tls = parseTls(o.tls);
      if (tls !== undefined) config.redis.tls = tls;
    }

    if (type === "memcached") {
      // memjs dials over a plain socket, so silently accepting a `tls` here
      // would ship unencrypted traffic while the template says otherwise.
      if (o.tls !== undefined) {
        throw new Error("the memcached driver does not support TLS; tunnel it or use redis");
      }
      config.memcached = {};
      if (o.servers !== undefined) {
        config.memcached.servers = Array.from(o.servers, String);
      } else if (o.host) {
        config.memcached.servers = [`${o.host}:${o.port || 11211}`];
      }
      if (o.user) config.memcached.username = o.user;
      if (o.password) config.memcached.password = o.password;
    }

    if (type === "memory") {
      config.memory = {};
      if (o.maxSize) config.memory.maxSize = o.maxSize;
      if (o.checkPeriod !== undefined) {
        if (!Number.isFinite(o.checkPeriod) || o.checkPeriod < 0) {
          throw new Error(`$cacheConnect: checkPeriod ${JSON.stringify(o.checkPeriod)} is not a number of milliseconds`);
        }
        config.memory.checkPeriod = o.checkPeriod;
      }
    }

    // Replacing a name closes the cache it had.
    const name = o.connection ?? "default";
    void this.adapters.get(name)?.close().catch(() => {});
    this.adapters.set(name, createAdapter(config));
    this.defaultName ??= name;
    getLogger(context).info(`[cache] Connected to cache "${name}" (${type})`);
    return type;
  }

  ["cache"](op: "close" | "clear" | "stats", { connection: name }: OnConnection, context: Context): unknown {
    switch (op) {
      case "close": {
        const key = name ?? this.defaultName ?? "default";
        const adapter = this.adapters.get(key);
        this.adapters.delete(key);
        if (this.defaultName === key) this.defaultName = null;
        return adapter?.close() ?? null;
      }
      case "clear": return CacheNode.getCache(context, name).clear();
      case "stats": return CacheNode.getCache(context, name).stats();
    }
  }

  cacheGet(key: string, { connection }: OnConnection, context: Context): Promise<unknown> {
    return CacheNode.getCache(context, connection).get(key);
  }

  async cacheSet(key: string, { value, ttl, connection }: Options<Schema["cacheSet"]> & OnConnection, context: Context): Promise<unknown> {
    await CacheNode.getCache(context, connection).set(key, value, ttl);
    return value;
  }

  cacheIncrement(key: string, o: Options<Schema["cacheIncrement"]> & OnConnection, context: Context): Promise<number> {
    return CacheNode.getCache(context, o.connection).increment(key, o.by ?? 1, o.ttl);
  }

  cacheDecrement(key: string, o: Options<Schema["cacheDecrement"]> & OnConnection, context: Context): Promise<number> {
    return CacheNode.getCache(context, o.connection).increment(key, -(o.by ?? 1), o.ttl);
  }

  cacheDelete(key: string, { connection }: OnConnection, context: Context): Promise<boolean> {
    return CacheNode.getCache(context, connection).delete(key);
  }

  cacheHas(key: string, { connection }: OnConnection, context: Context): Promise<boolean> {
    return CacheNode.getCache(context, connection).has(key);
  }
}

type Schema = typeof CacheNode.schema;

/** The cache an op uses, by name. */
interface OnConnection { readonly connection?: string }

// Per driver, the properties a `url` already carries
// Only redis takes a `url`, so it is the only driver with a second spelling of
// the endpoint to rule out.
const ENDPOINT_SIBLINGS: Record<string, readonly string[]> = {
  redis: ["host", "port", "user", "password", "db"],
};

/**
 * Refuse a `url` given alongside the discrete endpoint properties
 */
function requireOneEndpoint(r: Readonly<Record<string, unknown>>, type: string): void {
  if (!r.url) return;
  const also = (ENDPOINT_SIBLINGS[type] ?? []).filter(k => r[k] != null);
  if (also.length > 0) {
    throw new Error(`"url" already carries the endpoint: drop ${also.map(k => `"${k}"`).join(", ")}, or drop the url and spell it out`);
  }
}
