import { type HealthSnapshot, healthOfCheckout, type Store } from "@codeplumb/core";
import type { ApiContext } from "../types.js";

/** `GET /api/health`: the health snapshot of the open repo, read from the local store and git only. */
let cache = new WeakMap<Store, HealthSnapshot>();

export function healthSnapshot(ctx: ApiContext): HealthSnapshot {
  let found = cache.get(ctx.store);
  if (!found) {
    found = healthOfCheckout(ctx.store, ctx.paths.root);
    cache.set(ctx.store, found);
  }
  return found;
}

/** A refresh or a write (a dismissal, a group) changes the numbers. */
export function clearHealthCache(): void {
  cache = new WeakMap();
}
