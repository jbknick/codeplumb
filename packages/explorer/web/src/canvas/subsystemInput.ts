// What the project map canvas draws, from the view's nodes and edges: the blast-radius filter ("Affected only"),
// then subsystems (`subsystems.ts`) when the map has more workspaces than fit (`MAX_VISIBLE`). A map of a few
// workspaces is left exactly as the server sent it.
import type { GraphEdge, GraphNode } from "../api.ts";
import { mapView } from "./mapView.ts";
import {
  affectedWorkspaces,
  applySubsystems,
  CLUSTER_PREFIX,
  keepWorkspaces,
  MAX_VISIBLE,
  planSubsystems,
  type SubsystemPlan,
  thinLinks,
} from "./subsystems.ts";

export interface SubsystemInputOptions {
  /** False outside the project map (and on the review layer): nodes and edges pass through. */
  on: boolean;
  subsystems: boolean;
  expanded: ReadonlySet<string>;
  /** The selected node while "Affected only" is on, else null. */
  affectedOf: string | null;
  /** Declared-only links count for the blast radius. */
  declared: boolean;
  /** Blast radius reach in links (0: no limit). */
  hops: number;
  /** Keep every box-to-box link instead of the heaviest of each box. */
  allLinks: boolean;
}

export interface SubsystemInput {
  nodes: GraphNode[];
  edges: GraphEdge[];
  /** Color rank per box id, or null to keep the default colors. */
  colorRank: ReadonlyMap<string, number> | null;
  /** Changes whenever the drawn picture changes (part of the layout's route key). */
  key: string;
  plan: SubsystemPlan | null;
  /** Workspaces kept by "Affected only" (selected one first), or null when the filter is off or has no target. */
  affected: string[] | null;
  /** Box-to-box link pairs on the map and how many are drawn, when links were thinned. */
  links: { pairs: number; kept: number } | null;
  /** A click on a cluster expands it instead of selecting it. */
  wrapSelect(onSelect: (id: string | null) => void): (id: string | null) => void;
}

const passSelect = (onSelect: (id: string | null) => void) => onSelect;
const clusterSelect = (onSelect: (id: string | null) => void) => (id: string | null) => {
  if (id?.startsWith(CLUSTER_PREFIX)) mapView.toggleExpanded(id);
  else onSelect(id);
};

/** True when a map has enough top-level workspaces to be drawn as subsystems. */
export function wantsSubsystems(nodes: readonly GraphNode[]): boolean {
  const repos = new Set(nodes.filter((n) => n.kind === "repo").map((n) => n.id));
  let count = 0;
  for (const n of nodes)
    if (n.kind === "workspace" && (n.parent === undefined || repos.has(n.parent))) count++;
  return count > MAX_VISIBLE;
}

export function subsystemInput(
  nodes: GraphNode[],
  edges: GraphEdge[],
  opts: SubsystemInputOptions,
): SubsystemInput {
  const plain: SubsystemInput = {
    nodes,
    edges,
    colorRank: null,
    key: "",
    plan: null,
    affected: null,
    links: null,
    wrapSelect: passSelect,
  };
  if (!opts.on) return plain;
  let curNodes = nodes;
  let curEdges = edges;
  let affected: string[] | null = null;
  if (opts.affectedOf) {
    const set = affectedWorkspaces(nodes, edges, opts.affectedOf, opts.declared, opts.hops);
    if (set) {
      affected = [...set];
      const kept = keepWorkspaces(nodes, edges, set);
      curNodes = kept.nodes;
      curEdges = kept.edges;
    }
  }
  const affectedKey = affected ? `affected:${opts.hops}:${affected.length}:${opts.affectedOf}` : "";
  if (!opts.subsystems || !wantsSubsystems(nodes)) {
    return { ...plain, nodes: curNodes, edges: curEdges, affected, key: affectedKey };
  }
  // The plan comes from the whole map, so filtering never renames or regroups a cluster.
  const plan = planSubsystems(nodes);
  const out = applySubsystems(curNodes, curEdges, opts.expanded, plan);
  const thin = opts.allLinks ? null : thinLinks(out.nodes, out.edges);
  return {
    nodes: out.nodes,
    edges: thin ? thin.edges : out.edges,
    links: thin ? { pairs: thin.pairs, kept: thin.kept } : null,
    colorRank: plan.colorRank,
    key: `sub:${[...opts.expanded].sort().join(",")}|${affectedKey}|${opts.allLinks ? "all" : "thin"}`,
    plan,
    affected,
    wrapSelect: clusterSelect,
  };
}
