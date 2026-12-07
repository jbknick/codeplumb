// Subsystems of the project map: a big monorepo (cal.com: 112 workspaces, 80 of them app-store integrations) is drawn
// as a few labeled blocks instead of one box per workspace. Pure and deterministic; runs before `buildScene`.
//
// 1. Workspaces are grouped by the repo and the folder that holds them (`packages/app-store/zoomvideo` ->
//    `packages/app-store`). In a store of one repo, a folder with at least two boxes is drawn as a labeled container
//    (a `repo`-kind node, which `buildScene` turns into a container around its members). In a store of several repos
//    the repos stay the containers (one level of containers only) and the folders only decide the clusters below.
// 2. Inside a subsystem with more than `MAX_VISIBLE` workspaces, workspaces whose names end the same way
//    (`googlecalendar`, `larkcalendar`, `zohocalendar`) form a family, small workspaces (at most `SMALL_SHARE` of the
//    biggest workspace's functions) form `small`, and what still does not fit forms `other`. Each of these is one box
//    (a cluster) until it is expanded.
// 3. Links into or out of a cluster are merged into one link per pair and kind (the "bus"), weights summed.
// 4. Every box of a subsystem shares one color.
import type { GraphEdge, GraphNode } from "../api.ts";

/** Most boxes a subsystem shows before families, `small` and `other` are formed. */
export const MAX_VISIBLE = 12;
/** Fewest workspaces that make a family, and fewest a subsystem needs to be split at all. */
export const FAMILY_MIN = 3;
/** A workspace with at most this share of the biggest workspace's functions counts as small (below 5 always does). */
export const SMALL_SHARE = 0.01;
const SMALL_FLOOR = 5;
/** Shortest shared name ending that makes a family. */
const SUFFIX_MIN = 4;

export const CLUSTER_PREFIX = "sub:";
export const SUBSYSTEM_PREFIX = "subsystem:";

export interface Cluster {
  id: string;
  /** "calendar", "small", "other". */
  name: string;
  members: string[];
}

export interface Subsystem {
  /** The repo node the workspaces sit in, in a store of several repos. */
  repo?: string;
  /** The folder that holds the workspaces ("" for the repo root). */
  dir: string;
  id: string;
  /** Workspace ids, sorted. */
  members: string[];
  clusters: Cluster[];
  /** Color rank shared by every box of the subsystem. */
  colorRank: number;
}

export interface SubsystemPlan {
  subsystems: Subsystem[];
  /** Workspace id -> its subsystem. */
  subsystemOf: Map<string, Subsystem>;
  /** Workspace id -> the cluster it is drawn in, while that cluster is collapsed. */
  clusterOf: Map<string, Cluster>;
  /** Color rank of every workspace and cluster id. */
  colorRank: Map<string, number>;
}

const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

export function parentDir(path: string | undefined): string {
  if (!path) return "";
  const parts = path.split("/").filter(Boolean);
  return parts.slice(0, -1).join("/");
}

/** The name a family match looks at: the short name, lowercase, letters and digits only. */
function bareName(ws: GraphNode): string {
  const name = ws.shortLabel ?? ws.label;
  const base = name.includes("/") ? name.slice(name.lastIndexOf("/") + 1) : name;
  return base.toLowerCase().replace(/[^a-z0-9]/g, "");
}

/**
 * Families: greedily the longest ending (at least `SUFFIX_MIN` letters) shared by the most workspaces, at least
 * `FAMILY_MIN` of them, while the ending is not a whole name (`video` alone would swallow `zoomvideo` but say nothing).
 * A name that ends in the ending of a bigger family joins that one. Deterministic: ties go to the longer, then the
 * alphabetically first ending.
 */
export function nameFamilies(names: Map<string, string>): Map<string, string[]> {
  const left = new Map(names);
  const out = new Map<string, string[]>();
  for (;;) {
    const count = new Map<string, string[]>();
    for (const [id, name] of left) {
      for (let k = SUFFIX_MIN; k < name.length; k++) {
        const suf = name.slice(name.length - k);
        const list = count.get(suf);
        if (list) list.push(id);
        else count.set(suf, [id]);
      }
    }
    let best: [string, string[]] | null = null;
    for (const [suf, ids] of count) {
      if (ids.length < FAMILY_MIN) continue;
      if (
        !best ||
        ids.length > best[1].length ||
        (ids.length === best[1].length && suf.length > best[0].length) ||
        (ids.length === best[1].length && suf.length === best[0].length && suf < best[0])
      )
        best = [suf, ids];
    }
    if (!best) return out;
    const ids = [...best[1]].sort(cmp);
    out.set(best[0], ids);
    for (const id of ids) left.delete(id);
  }
}

/** A top-level box of the map: a workspace with no parent, or one directly under a repo node. */
function isTopWorkspace(n: GraphNode, repos: ReadonlySet<string>): boolean {
  return n.kind === "workspace" && (n.parent === undefined || repos.has(n.parent));
}

/** The plan for `nodes` (the project map's nodes). Works for one repo, several repos and the Repos level (no-op). */
export function planSubsystems(nodes: readonly GraphNode[]): SubsystemPlan {
  const plan: SubsystemPlan = {
    subsystems: [],
    subsystemOf: new Map(),
    clusterOf: new Map(),
    colorRank: new Map(),
  };
  const repos = new Set(nodes.filter((n) => n.kind === "repo").map((n) => n.id));
  const workspaces = nodes.filter((n) => isTopWorkspace(n, repos));
  const fnOf = (w: GraphNode) => w.stats?.functions ?? 0;
  const biggest = workspaces.reduce((m, w) => Math.max(m, fnOf(w)), 0);
  const small = Math.max(SMALL_FLOOR, biggest * SMALL_SHARE);
  const byDir = new Map<string, GraphNode[]>();
  for (const w of workspaces) {
    const d = `${w.parent ?? ""}\0${parentDir(w.path)}`;
    const list = byDir.get(d);
    if (list) list.push(w);
    else byDir.set(d, [w]);
  }
  // Colors go out biggest subsystem first, so the subsystems with most boxes get the most distinct hues.
  const dirs = [...byDir.keys()].sort(
    (a, b) => (byDir.get(b)?.length ?? 0) - (byDir.get(a)?.length ?? 0) || cmp(a, b),
  );
  dirs.forEach((repoDir, rank) => {
    const [repo, dir] = repoDir.split("\0") as [string, string];
    const ws = (byDir.get(repoDir) as GraphNode[]).sort((a, b) => cmp(a.id, b.id));
    const sub: Subsystem = {
      ...(repo ? { repo } : {}),
      dir,
      id: `${SUBSYSTEM_PREFIX}${repo ? `${repo}:` : ""}${dir || "."}`,
      members: ws.map((w) => w.id),
      clusters: [],
      colorRank: rank,
    };
    plan.subsystems.push(sub);
    for (const w of ws) {
      plan.subsystemOf.set(w.id, sub);
      plan.colorRank.set(w.id, rank);
    }
    if (ws.length <= MAX_VISIBLE) return;
    const key = `${repo ? `${repo}:` : ""}${dir || "."}`;
    const families = nameFamilies(new Map(ws.map((w) => [w.id, bareName(w)])));
    const inFamily = new Set<string>();
    for (const [suffix, ids] of [...families].sort((a, b) => cmp(a[0], b[0]))) {
      sub.clusters.push({ id: `${CLUSTER_PREFIX}${key}#${suffix}`, name: suffix, members: ids });
      for (const id of ids) inFamily.add(id);
    }
    const rest = ws.filter((w) => !inFamily.has(w.id));
    const smallOnes = rest.filter((w) => fnOf(w) <= small);
    const big = rest.filter((w) => fnOf(w) > small).sort((a, b) => fnOf(b) - fnOf(a) || cmp(a.id, b.id));
    if (smallOnes.length >= 2)
      sub.clusters.push({
        id: `${CLUSTER_PREFIX}${key}#small`,
        name: "small",
        members: smallOnes.map((w) => w.id),
      });
    const room = Math.max(0, MAX_VISIBLE - sub.clusters.length);
    const overflow = big.length > room ? big.slice(Math.max(0, room - 1)) : [];
    if (overflow.length >= 2)
      sub.clusters.push({
        id: `${CLUSTER_PREFIX}${key}#other`,
        name: "other",
        members: overflow.map((w) => w.id).sort(cmp),
      });
    for (const c of sub.clusters) {
      plan.colorRank.set(c.id, rank);
      for (const id of c.members) plan.clusterOf.set(id, c);
    }
  });
  return plan;
}

/** Top-level box (workspace) of every node id: itself for a workspace; a repo node is its own root. */
function rootsOf(nodes: readonly GraphNode[]): Map<string, string> {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const root = new Map<string, string>();
  const find = (id: string): string | undefined => {
    const known = root.get(id);
    if (known !== undefined) return known;
    const n = byId.get(id);
    if (!n) return undefined;
    const p = n.parent === undefined ? undefined : byId.get(n.parent);
    const r = p === undefined || p.kind === "repo" ? n.id : find(p.id);
    if (r !== undefined) root.set(id, r);
    return r;
  };
  for (const n of nodes) find(n.id);
  return root;
}

/**
 * The workspaces affected by a change to `selected`: its workspace and the workspaces that depend on it, at most
 * `maxHops` links away (0: no limit; reverse reachability over workspace-to-workspace links; declared-only links count
 * when `declared` is set). Workspace-level cycles make an unlimited radius cover most of a big monorepo, so the map
 * defaults to direct dependents. Null when `selected` is not on the map.
 */
export function affectedWorkspaces(
  nodes: readonly GraphNode[],
  edges: readonly GraphEdge[],
  selected: string,
  declared = false,
  maxHops = 0,
): Set<string> | null {
  const root = rootsOf(nodes);
  const start = root.get(selected);
  if (start === undefined) return null;
  const importers = new Map<string, Set<string>>();
  for (const e of edges) {
    if (e.kind === "depends_on" && !declared) continue;
    const a = root.get(e.src);
    const b = root.get(e.dst);
    if (a === undefined || b === undefined || a === b) continue;
    const set = importers.get(b);
    if (set) set.add(a);
    else importers.set(b, new Set([a]));
  }
  const seen = new Set([start]);
  let frontier = [start];
  for (let hop = 1; frontier.length > 0 && (maxHops <= 0 || hop <= maxHops); hop++) {
    const next: string[] = [];
    for (const cur of frontier) {
      for (const up of importers.get(cur) ?? []) {
        if (!seen.has(up)) {
          seen.add(up);
          next.push(up);
        }
      }
    }
    frontier = next;
  }
  return seen;
}

/** Keeps the nodes of the `keep` workspaces (and their contents) and the edges between kept nodes. */
export function keepWorkspaces(
  nodes: readonly GraphNode[],
  edges: readonly GraphEdge[],
  keep: ReadonlySet<string>,
): { nodes: GraphNode[]; edges: GraphEdge[] } {
  const root = rootsOf(nodes);
  const kept = nodes.filter((n) => keep.has(root.get(n.id) ?? n.id));
  const ids = new Set(kept.map((n) => n.id));
  return { nodes: kept, edges: edges.filter((e) => ids.has(e.src) && ids.has(e.dst)) };
}

export interface SubsystemView {
  nodes: GraphNode[];
  edges: GraphEdge[];
  plan: SubsystemPlan;
}

/**
 * The map with subsystems applied: containers around the workspaces of each subsystem, collapsed clusters as one box
 * each (the contents of their members dropped), and links lifted to the boxes and merged per pair and kind.
 * `expanded` lists the cluster ids drawn as their members. The plan comes from `nodes` unless one is passed (so a
 * filtered map keeps the clusters of the whole map).
 */
export function applySubsystems(
  nodes: readonly GraphNode[],
  edges: readonly GraphEdge[],
  expanded: ReadonlySet<string>,
  given?: SubsystemPlan,
): SubsystemView {
  const plan = given ?? planSubsystems(nodes);
  if (plan.subsystems.length === 0) return { nodes: [...nodes], edges: [...edges], plan };
  const root = rootsOf(nodes);
  const repos = new Set(nodes.filter((n) => n.kind === "repo").map((n) => n.id));
  const present = new Set(nodes.filter((n) => isTopWorkspace(n, repos)).map((n) => n.id));
  const collapsedOf = (ws: string): Cluster | undefined => {
    const c = plan.clusterOf.get(ws);
    return c && !expanded.has(c.id) ? c : undefined;
  };
  // A cluster with a single member on this map is drawn as that member.
  const presentCount = new Map<string, number>();
  for (const id of present) {
    const c = collapsedOf(id);
    if (c) presentCount.set(c.id, (presentCount.get(c.id) ?? 0) + 1);
  }
  const boxOf = (ws: string): string => {
    const c = collapsedOf(ws);
    return c && (presentCount.get(c.id) ?? 0) >= 2 ? c.id : ws;
  };
  const boxes = new Map<string, Set<string>>(); // box id -> workspace ids in it
  for (const id of present) {
    if (!plan.subsystemOf.has(id)) continue;
    const b = boxOf(id);
    const set = boxes.get(b);
    if (set) set.add(id);
    else boxes.set(b, new Set([id]));
  }
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const containerOf = new Map<string, string>(); // box id -> subsystem container id
  const containers = new Map<string, Subsystem>();
  for (const sub of plan.subsystems) {
    if (sub.repo) continue; // several repos: the repo is the container
    const subBoxes = [...boxes.keys()].filter((b) => {
      const first = [...(boxes.get(b) as Set<string>)][0] as string;
      return plan.subsystemOf.get(first) === sub;
    });
    if (subBoxes.length < 2) continue;
    containers.set(sub.id, sub);
    for (const b of subBoxes) containerOf.set(b, sub.id);
  }

  const out: GraphNode[] = [];
  for (const sub of containers.values()) {
    out.push({
      id: sub.id,
      kind: "repo",
      label: sub.dir || "(repo root)",
      size: 1,
      ...(sub.dir ? { path: sub.dir } : {}),
    });
  }
  for (const [box, members] of [...boxes].sort((a, b) => cmp(a[0], b[0]))) {
    if (!box.startsWith(CLUSTER_PREFIX)) continue;
    const cluster = plan.clusterOf.get([...members][0] as string) as Cluster;
    let functions = 0;
    let files = 0;
    for (const id of members) {
      functions += byId.get(id)?.stats?.functions ?? 0;
      files += byId.get(id)?.stats?.files ?? 0;
    }
    const container = containerOf.get(box) ?? plan.subsystemOf.get([...members][0] as string)?.repo;
    out.push({
      id: box,
      kind: "workspace",
      label: `${cluster.name} ×${members.size}`,
      size: members.size,
      badges: ["group"],
      stats: { functions, files },
      ...(container ? { parent: container } : {}),
    });
  }
  const hidden = new Set<string>(); // nodes inside a collapsed cluster
  for (const n of nodes) {
    const r = root.get(n.id) ?? n.id;
    const box = plan.subsystemOf.has(r) ? boxOf(r) : r;
    if (box !== r) {
      hidden.add(n.id);
      continue;
    }
    const container = n.parent === undefined && n.kind !== "repo" ? containerOf.get(n.id) : undefined;
    out.push(container ? { ...n, parent: container } : n);
  }

  const lift = (id: string): string | undefined => {
    if (!hidden.has(id)) return byId.has(id) ? id : undefined;
    const r = root.get(id);
    return r === undefined ? undefined : boxOf(r);
  };
  const merged = new Map<string, GraphEdge>();
  for (const e of edges) {
    const src = lift(e.src);
    const dst = lift(e.dst);
    if (!src || !dst || src === dst) continue;
    if (src === e.src && dst === e.dst) {
      merged.set(e.id, e);
      continue;
    }
    const id = `${src}|${e.kind}|${dst}`;
    const cur = merged.get(id);
    if (cur) cur.weight = (cur.weight || 0) + (e.weight || 1);
    else merged.set(id, { ...e, id, src, dst, weight: e.weight || 1 });
  }
  return { nodes: out, edges: [...merged.values()], plan };
}

/** Links each box keeps by default: its heaviest outgoing links, and at least its heaviest incoming one. */
export const LINKS_PER_BOX = 2;

/**
 * The overview's links: for links between two top-level boxes, only the pairs that are among the `perBox` heaviest
 * outgoing pairs of their source or the heaviest incoming pair of their target (imports and uses count; a
 * declared-only pair weighs nothing). Every link of a kept pair stays, links inside boxes are untouched. Returns the
 * kept edges and how many box-to-box pairs there were and are kept.
 */
export function thinLinks(
  nodes: readonly GraphNode[],
  edges: readonly GraphEdge[],
  perBox = LINKS_PER_BOX,
): { edges: GraphEdge[]; pairs: number; kept: number } {
  const repos = new Set(nodes.filter((n) => n.kind === "repo").map((n) => n.id));
  const top = new Set(nodes.filter((n) => isTopWorkspace(n, repos) || repos.has(n.id)).map((n) => n.id));
  const weight = new Map<string, { src: string; dst: string; w: number }>();
  for (const e of edges) {
    if (!top.has(e.src) || !top.has(e.dst)) continue;
    const key = `${e.src}\0${e.dst}`;
    const cur = weight.get(key) ?? { src: e.src, dst: e.dst, w: 0 };
    if (e.kind !== "depends_on") cur.w += e.weight || 1;
    weight.set(key, cur);
  }
  const order = [...weight.entries()].sort((a, b) => b[1].w - a[1].w || cmp(a[0], b[0]));
  const keep = new Set<string>();
  const outSeen = new Map<string, number>();
  const inSeen = new Set<string>();
  for (const [key, p] of order) {
    if (p.w === 0) continue;
    const k = outSeen.get(p.src) ?? 0;
    if (k < perBox || !inSeen.has(p.dst)) keep.add(key);
    outSeen.set(p.src, k + 1);
    inSeen.add(p.dst);
  }
  const out = edges.filter((e) => !top.has(e.src) || !top.has(e.dst) || keep.has(`${e.src}\0${e.dst}`));
  return { edges: out, pairs: [...weight.values()].filter((p) => p.w > 0).length, kept: keep.size };
}
