// Pure helpers of the Plan layer (spec section 11): where an estimate's nodes sit on the map and how the panel
// lists them. Names and paths come from the repository and are only ever rendered as text.
import type { AreaEntry, EstimateDetail, Filters } from "../api.ts";
import { fileIdOfSymId, nameOfSymId, pathOfId } from "../ids.ts";

export const MAX_AREA_NODES = 40;
export const TOO_MANY = "A planned area holds at most 40 nodes. Remove one to add another.";

/** The route's filters without `plan`: choosing an estimate is not a filter of the view, so the map stays put. */
export function viewFilters(filters: Filters): Filters {
  if (filters.plan === undefined) return filters;
  const { plan: _plan, ...rest } = filters;
  return rest;
}

/** The three highlight steps: under 0.4, 0.4 to 0.7, above 0.7. */
export const confidenceStep = (c: number): 1 | 2 | 3 => (c < 0.4 ? 1 : c <= 0.7 ? 2 : 3);

/** True for the ids an area can hold: functions and other symbols, files and workspaces. */
export const isAreaId = (id: string): boolean => /^(sym|file|ws):/.test(id);

export interface PlanRow {
  id: string;
  name: string;
  confidence: number;
}

/** The area's indexed nodes grouped by file, in the area's order (most confident first). */
export function planGroups(detail: EstimateDetail): { path: string; rows: PlanRow[] }[] {
  const nodes = new Map(detail.nodes.map((n) => [n.id, n]));
  const groups = new Map<string, PlanRow[]>();
  for (const { id, confidence } of detail.estimate.area) {
    const node = nodes.get(id);
    if (!node) continue;
    const rows = groups.get(node.path) ?? [];
    rows.push({ id, name: node.name, confidence });
    groups.set(node.path, rows);
  }
  return [...groups].map(([path, rows]) => ({ path, rows }));
}

/** An id that left the index, named from the id itself. */
export const missingName = (id: string): string => nameOfSymId(id) ?? pathOfId(id) ?? id;

export interface MapTree {
  /** Id -> index of the node on the map. */
  index: ReadonlyMap<string, number>;
  nodes: readonly { id: string; kind: string; path?: string }[];
}

export interface PlanTile {
  index: number;
  /** The highest confidence of the area's nodes that this tile shows. */
  confidence: number;
}

/**
 * The tiles that show an area: a node itself when the map draws it, else its file, else the deepest folder that holds
 * it, else its workspace. A node the map does not show at all (hidden by a filter) has no tile.
 */
export function planTiles(map: MapTree, area: readonly AreaEntry[], detail: EstimateDetail): PlanTile[] {
  const nodes = new Map(detail.nodes.map((n) => [n.id, n]));
  const best = new Map<number, number>();
  for (const { id, confidence } of area) {
    const node = nodes.get(id);
    if (!node) continue;
    const file = fileIdOfSymId(id);
    let at = map.index.get(id) ?? (file === undefined ? undefined : map.index.get(file));
    if (at === undefined) {
      let depth = -1;
      map.nodes.forEach((n, i) => {
        if (n.kind !== "dir" || n.path === undefined || n.path.length <= depth) return;
        if (!node.path.startsWith(`${n.path}/`)) return;
        depth = n.path.length;
        at = i;
      });
    }
    if (at === undefined && node.ws !== null) at = map.index.get(node.ws);
    if (at !== undefined) best.set(at, Math.max(best.get(at) ?? 0, confidence));
  }
  return [...best].map(([index, confidence]) => ({ index, confidence }));
}

/** Below 1400px the inspector stays mounted but hidden while the Plan layer is on (plan.css). */
export function inspectorHidden(): boolean {
  const el = document.querySelector(".inspector");
  return el !== null && getComputedStyle(el).display === "none";
}

/** What a plan id says about where the plan came from. It never holds the plan's text. */
export function planSource(planId: string): { name: string; from: string } {
  if (planId.startsWith("plan:file:")) return { name: planId.slice("plan:file:".length), from: "from file" };
  return { name: planId.slice(planId.lastIndexOf(":") + 1), from: "from pasted text" };
}
