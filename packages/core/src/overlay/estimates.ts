import { computeImpact, modifiedChanges } from "../review/impact.js";
import type { Store } from "../store/index.js";
import {
  type AreaEntry,
  AreaEntrySchema,
  MAX_AREA_NODES,
  type PlanEstimate,
  PlanEstimateSchema,
} from "./types.js";

/** The reader and writer of the overlay's estimates table (spec section 9). */

/** At most this many symbols stand for an area when its blast radius is computed. */
export const MAX_AREA_SYMBOLS = 2000;

/** Confidences rounded to 2 places, one entry per id (the highest), by confidence descending then id, at most 40. */
export function normalizeArea(area: readonly AreaEntry[]): AreaEntry[] {
  const best = new Map<string, number>();
  for (const a of area) {
    const confidence = Math.round(a.confidence * 100) / 100;
    best.set(a.id, Math.max(best.get(a.id) ?? 0, confidence));
  }
  return [...best]
    .map(([id, confidence]) => ({ id, confidence }))
    .sort((a, b) => b.confidence - a.confidence || (a.id < b.id ? -1 : 1))
    .slice(0, MAX_AREA_NODES);
}

/**
 * The symbol ids a blast radius is computed from: a symbol id stands for itself, a `file:` id for every symbol of the
 * file, a `ws:` id for the symbols of every file of the workspace. Sorted, without repeats, at most 2,000.
 */
export function areaSymbols(store: Store, area: readonly { id: string }[]): string[] {
  const out = new Set<string>();
  const fileIds = new Set<string>();
  const workspaces = new Set<string>();
  for (const { id } of area) {
    if (id.startsWith("file:")) fileIds.add(id);
    else if (id.startsWith("ws:")) workspaces.add(id);
    else out.add(id);
  }
  if (workspaces.size > 0) {
    for (const f of store.effectiveFiles()) {
      if (f.workspaceId !== null && workspaces.has(f.workspaceId)) fileIds.add(f.id);
    }
  }
  for (const fileId of fileIds) {
    for (const s of store.effectiveSymbols({ fileId })) out.add(s.id);
  }
  return [...out].sort().slice(0, MAX_AREA_SYMBOLS);
}

/** True when an area id names a file, workspace or symbol of the index. */
export function isAreaNode(store: Store, id: string): boolean {
  if (id.startsWith("file:")) return store.effectiveFile(id)?.deleted === false;
  if (id.startsWith("ws:")) return store.listWorkspaces().some((w) => w.id === id);
  return store.getSymbol(id) !== undefined;
}

/** What a change of the area affects: at hop 1, at hops 2 and 3, and at hop 4 or later; with the hubs it stops at. */
export function areaImpact(store: Store, area: readonly { id: string }[]) {
  const impact = computeImpact(store, modifiedChanges(store, areaSymbols(store, area)));
  const atHop = (from: number, to: number): number =>
    impact.callersByHop.filter((h) => h.hop >= from && h.hop <= to).reduce((n, h) => n + h.ids.length, 0);
  return {
    radius: { direct: atHop(1, 1), potential: atHop(2, 3), reachable: impact.reachable.total },
    hubs: impact.hubs,
  };
}

interface Row {
  plan_id: string;
  state: string;
  base_sha: string;
  area: string;
}

const fromRow = (r: Row): PlanEstimate => PlanEstimateSchema.parse({ ...r, area: JSON.parse(r.area) });

/** Saves the estimate of a plan, replacing the one it had. The area is normalized first. */
export function saveEstimate(store: Store, estimate: PlanEstimate): PlanEstimate {
  // Checked before normalizing, which would turn a negative confidence into 0.
  const area = AreaEntrySchema.array().parse(estimate.area);
  const e = PlanEstimateSchema.parse({ ...estimate, area: normalizeArea(area) });
  store.tx(() => {
    store.db
      .prepare(
        "INSERT INTO overlay.estimates(plan_id, state, base_sha, area) VALUES (?, ?, ?, ?) ON CONFLICT(plan_id) DO UPDATE SET state = excluded.state, base_sha = excluded.base_sha, area = excluded.area",
      )
      .run(e.plan_id, e.state, e.base_sha, JSON.stringify(e.area));
  });
  return e;
}

export function readEstimate(store: Store, planId: string): PlanEstimate | undefined {
  const r = store.db.prepare("SELECT * FROM overlay.estimates WHERE plan_id = ?").get(planId) as
    | Row
    | undefined;
  return r ? fromRow(r) : undefined;
}

export function listEstimates(store: Store): PlanEstimate[] {
  return (store.db.prepare("SELECT * FROM overlay.estimates ORDER BY plan_id").all() as Row[]).map(fromRow);
}

/** False when the plan has no estimate. */
export function deleteEstimate(store: Store, planId: string): boolean {
  return store.tx(
    () => store.db.prepare("DELETE FROM overlay.estimates WHERE plan_id = ?").run(planId).changes > 0,
  );
}
