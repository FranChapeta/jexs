/**
 * Tells an app what its bodies run into: which handlers are for two that touch, when they
 * began to and when they no longer do.
 */
import { childContext, runSteps, type Context } from "@jexs/core";
import { F_FLAGS, FLAG_SLEEPING, STRIDE, type EntityMeta, type EntityStore } from "./EntityStore.js";
import { findBody, isMovable } from "./family.js";
import type { Contact } from "./nodes/Physics.js";

/** When a handler runs: as two begin to touch, in every step they do, or once they no longer do. */
export const CONTACT_WHENS = ["start", "stay", "end"] as const;
export type ContactWhen = (typeof CONTACT_WHENS)[number];

export interface CollisionHandler {
  id: string;
  groups: [string, string];
  on: ContactWhen;
  do: unknown;
  /** The scope it was set up in. */
  context: Context;
}

/** Two that touch, as one handler sees them. */
interface Touching { handler: CollisionHandler; a: EntityMeta; b: EntityMeta; seen: number }

/** How many steps two may be apart and still touch: what lies on another can be lifted off it by nothing for a step or two. */
const APART_STEPS = 3;

export class ContactWatch {
  handlers: CollisionHandler[] = [];
  /** What touched of late, for the handlers that ask when that began or ended. */
  private touching = new Map<string, Touching>();
  private step = 0;

  /** Add a handler, or have it take the place of the one with its id and groups, with what that one saw begin. */
  put(handler: CollisionHandler): void {
    const { handlers, touching } = this, { id, groups } = handler;
    const at = handlers.findIndex(h => h.id === id && h.groups[0] === groups[0] && h.groups[1] === groups[1]);
    if (at === -1) { handlers.push(handler); return; }
    const old = handlers[at];
    handlers[at] = handler;
    for (const [key, known] of touching) {
      if (known.handler !== old) continue;
      if (handler.on === "stay") touching.delete(key);
      else known.handler = handler;
    }
  }

  /** Forget what a handler was told of. */
  drop(gone: (handler: CollisionHandler) => boolean): void {
    this.handlers = this.handlers.filter(h => !gone(h));
    for (const [key, { handler }] of this.touching) if (gone(handler)) this.touching.delete(key);
  }

  /** Run the handlers for the contacts of a step, one after the other. */
  fire(store: EntityStore, contacts: Contact[]): void | Promise<void> {
    if (this.handlers.length === 0) return;
    const { touching } = this, step = ++this.step;
    // Sync-fast-path: all are run inline, and there is only a promise when one of them returns one
    let chain: Promise<unknown> | null = null;
    const run = (handler: CollisionHandler, extra: Record<string, unknown>): void => {
      const steps = (): unknown => runSteps(handler.do, childContext(handler.context, extra));
      if (chain) { chain = chain.then(steps); return; }
      const result = steps();
      if (result instanceof Promise) chain = result;
    };

    for (const contact of contacts) {
      const ma = store.meta[contact.slotA], mb = store.meta[contact.slotB];
      if (!ma || !mb) continue;
      for (const handler of this.handlers) {
        if (Array.isArray(handler.do) && handler.do.length === 0) continue;
        const [g1, g2] = handler.groups;
        let a = findIn(store, ma, g1), b = a && findIn(store, mb, g2), way = 1;
        if (!a || !b) { a = findIn(store, mb, g1); b = a && findIn(store, ma, g2); way = -1; }
        if (!a || !b) continue;
        if (handler.on !== "stay") {
          const key = `${handler.id}\n${g1}\n${g2}\n${a.id}\n${b.id}`, known = touching.get(key);
          if (known && known.a === a && known.b === b) { known.seen = step; continue; }
          touching.set(key, { handler, a, b, seen: step });
          if (handler.on === "end") continue;
        }
        const partA = partOf(way === 1 ? ma : mb, a), partB = partOf(way === 1 ? mb : ma, b);
        run(handler, {
          collisionA: a.id, collisionB: b.id, collisionPartA: partA, collisionPartB: partB,
          collisionNx: contact.nx * way, collisionNy: contact.ny * way, collisionNz: contact.nz * way,
          collisionPoint: contact.at ?? null, collisionSpeed: contact.speed ?? 0, collisionImpulse: contact.impulse ?? 0,
        });
      }
    }

    for (const [key, { handler, a, b, seen }] of touching) {
      const gone = store.meta[store.slot(a.id)] !== a || store.meta[store.slot(b.id)] !== b;
      if (!gone && step - seen < APART_STEPS) continue;
      // What fell asleep on another is still there, though nothing has to hold it
      if (!gone && !isAwake(store, a) && !isAwake(store, b)) continue;
      touching.delete(key);
      if (handler.on === "end") run(handler, { collisionA: a.id, collisionB: b.id });
    }
    return chain ? (chain as Promise<unknown>).then(() => undefined) : undefined;
  }
}

function isAwake(store: EntityStore, { id }: EntityMeta): boolean {
  const body = findBody(store, store.slot(id));
  return isMovable(store, body) && !(store.rows[body * STRIDE + F_FLAGS] & FLAG_SLEEPING);
}

/** The entity of `group` that one is or is a part of. */
function findIn(store: EntityStore, meta: EntityMeta, group: string): EntityMeta | null {
  if ((meta.collider?.group ?? meta.group) === group) return meta;
  const owner = meta.owner === undefined ? null : store.meta[store.slot(meta.owner)];
  return owner && owner.group === group ? owner : null;
}

/** The name a part has in `of`, or `null` for `of` itself. */
const partOf = (meta: EntityMeta, of: EntityMeta): string | null => meta === of ? null : meta.id.slice(of.id.length + 1);
