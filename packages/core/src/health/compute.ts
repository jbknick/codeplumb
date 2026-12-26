import { isExcludedPath, kindFamily } from "../dup/filters.js";
import { repoOfId } from "../ids.js";
import type { Group } from "../overlay/types.js";
import { CONSUMER_KINDS } from "../review/consumers.js";
import { DEFAULT_SIZE_LIMITS } from "../rules/schema.js";
import type { Store } from "../store/index.js";
import { DUP_TIERS, HUB_FAN_IN } from "./constants.js";
import { groupOfFileOrdered, matchOrder } from "./group-of-file.js";
import { repoWorkspaceIds } from "./scopes.js";
import { computeFileSizes, scopeKey } from "./sizes.js";
import type { HealthMetrics, HealthScope, HealthSnapshot } from "./types.js";

const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const round4 = (n: number): number => Math.round(n * 10_000) / 10_000;

interface Fn {
  id: string;
  workspace: string | null;
  group: string | null;
}

interface Acc {
  kind: HealthScope["kind"];
  id: string;
  fns: string[];
  dupGroups: number;
  dupFns: number;
  out: number;
  in: number;
}

/** Union-find over ids; the smaller id is always the root, so the result does not depend on edge order. */
function components(links: [string, string][]): Map<string, string[]> {
  const parent = new Map<string, string>();
  const find = (x: string): string => {
    let r = parent.get(x);
    if (r === undefined) {
      parent.set(x, x);
      return x;
    }
    while (r !== parent.get(r)) r = parent.get(r) as string;
    parent.set(x, r);
    return r;
  };
  for (const [a, b] of links) {
    const ra = find(a);
    const rb = find(b);
    if (ra === rb) continue;
    if (ra < rb) parent.set(rb, ra);
    else parent.set(ra, rb);
  }
  const out = new Map<string, string[]>();
  for (const id of [...parent.keys()]) {
    const r = find(id);
    const list = out.get(r);
    if (list) list.push(id);
    else out.set(r, [id]);
  }
  return out;
}

/**
 * The duplicate groups of the index: the connected components, of two members or more, of the stored exact and near
 * `similar_to` links between `knownFns` (dismissed pairs left out). Each group lists its member ids.
 */
export function duplicateGroups(
  store: Store,
  knownFns: ReadonlySet<string>,
  opts: { ignoreDismissals?: boolean } = {},
): string[][] {
  const dismissed = new Set(
    opts.ignoreDismissals === true
      ? []
      : (store.db.prepare("SELECT a, b FROM overlay.dismissals").all() as { a: string; b: string }[]).map(
          (r) => `${r.a}\n${r.b}`,
        ),
  );
  const links: [string, string][] = [];
  for (const e of store.effectiveEdges({ kind: ["similar_to"] })) {
    if (!DUP_TIERS.includes(e.evidence[0] ?? "")) continue;
    const [lo, hi] = e.src < e.dst ? [e.src, e.dst] : [e.dst, e.src];
    if (!knownFns.has(lo) || !knownFns.has(hi) || dismissed.has(`${lo}\n${hi}`)) continue;
    links.push([lo, hi]);
  }
  return [...components(links).values()].filter((members) => members.length >= 2);
}

/**
 * The ids of the function-like symbols outside excluded paths (tests, fixtures, generated code), of any repo of the
 * index: the only ends a duplicate link can have.
 */
export function knownFunctionIds(store: Store): Set<string> {
  const files = new Map(store.effectiveFiles().map((f) => [f.id, f]));
  const out = new Set<string>();
  for (const s of store.effectiveSymbols()) {
    if (kindFamily(s.kind) === null) continue;
    const f = files.get(s.fileId);
    if (f && !isExcludedPath(f.path)) out.add(s.id);
  }
  return out;
}

/**
 * The health snapshot of `opts.repo` in the index: duplication, coupling and hubs for the repo, each of its
 * workspaces and each group of `groups`. Reads the store once and writes nothing; the same index gives the same
 * snapshot. Tests, fixtures and generated files never count (`isExcludedPath`). `large_files` and `max_file_lines`
 * come from `computeFileSizes` with `opts.maxLines` (default 600); a scope with a counted file that has no recorded
 * line count carries neither key.
 */
export function computeHealth(
  store: Store,
  groups: Group[],
  opts: { repo: string; sha: string; committedAt: string; ignoreDismissals?: boolean; maxLines?: number },
): HealthSnapshot {
  const files = new Map(store.effectiveFiles().map((f) => [f.id, f]));
  const repoWorkspaces = repoWorkspaceIds(store, opts.repo);
  const ordered = matchOrder(groups);
  const groupOfPath = new Map<string, string | null>();

  // The functions of the repo: function-like, outside excluded paths.
  const fns = new Map<string, Fn>();
  // Function-like symbols of any repo outside excluded paths: duplicate links may cross repos.
  const knownFns = new Set<string>();
  for (const s of store.effectiveSymbols()) {
    if (kindFamily(s.kind) === null) continue;
    const f = files.get(s.fileId);
    if (!f || isExcludedPath(f.path)) continue;
    knownFns.add(s.id);
    if (repoOfId(s.id) !== opts.repo) continue;
    const ws = f.workspaceId !== null && repoWorkspaces.has(f.workspaceId) ? f.workspaceId : null;
    const key = `${f.id}\n${ws ?? ""}`;
    let group = groupOfPath.get(key);
    if (group === undefined) {
      group = groupOfFileOrdered(ordered, f.path, { id: f.id, ...(ws !== null ? { workspace: ws } : {}) });
      groupOfPath.set(key, group);
    }
    fns.set(s.id, { id: s.id, workspace: ws, group });
  }

  // Counted edges: a use between two different functions. An external end is never a function, a test or generated
  // file holds no function of `fns`, so those ends drop out here.
  const fanSources = new Map<string, Set<string>>();
  const counted: [Fn, Fn][] = [];
  for (const e of store.effectiveEdges({ kind: [...CONSUMER_KINDS] })) {
    if (e.src === e.dst) continue;
    const a = fns.get(e.src);
    const b = fns.get(e.dst);
    if (!a || !b) continue;
    counted.push([a, b]);
    let set = fanSources.get(b.id);
    if (!set) {
      set = new Set();
      fanSources.set(b.id, set);
    }
    set.add(a.id);
  }
  const fanIn = (id: string): number => fanSources.get(id)?.size ?? 0;

  // Scopes.
  const repoScope: Acc = {
    kind: "repo",
    id: opts.repo,
    fns: [...fns.keys()],
    dupGroups: 0,
    dupFns: 0,
    out: 0,
    in: 0,
  };
  const wsScopes = new Map<string, Acc>(
    [...repoWorkspaces].map((id) => [
      id,
      { kind: "workspace", id, fns: [], dupGroups: 0, dupFns: 0, out: 0, in: 0 },
    ]),
  );
  const groupScopes = new Map<string, Acc>(
    groups.map((g) => [g.id, { kind: "group", id: g.id, fns: [], dupGroups: 0, dupFns: 0, out: 0, in: 0 }]),
  );
  for (const f of fns.values()) {
    if (f.workspace !== null) wsScopes.get(f.workspace)?.fns.push(f.id);
    if (f.group !== null) groupScopes.get(f.group)?.fns.push(f.id);
  }

  // Coupling.
  for (const [a, b] of counted) {
    if (a.workspace !== b.workspace) {
      repoScope.out += 1;
      repoScope.in += 1;
      if (a.workspace !== null) (wsScopes.get(a.workspace) as Acc).out += 1;
      if (b.workspace !== null) (wsScopes.get(b.workspace) as Acc).in += 1;
    }
    if (a.group !== b.group) {
      if (a.group !== null) (groupScopes.get(a.group) as Acc).out += 1;
      if (b.group !== null) (groupScopes.get(b.group) as Acc).in += 1;
    }
  }

  // Duplication: connected components of the stored exact and near links between known functions (any repo of the
  // index), so a copy in another repo still makes a group; each scope then counts only its own members.
  for (const members of duplicateGroups(store, knownFns, {
    ignoreDismissals: opts.ignoreDismissals === true,
  })) {
    const inScope = new Map<Acc, number>();
    const bump = (acc: Acc | undefined): void => {
      if (acc) inScope.set(acc, (inScope.get(acc) ?? 0) + 1);
    };
    for (const id of members) {
      const f = fns.get(id);
      if (!f) continue;
      bump(repoScope);
      if (f.workspace !== null) bump(wsScopes.get(f.workspace));
      if (f.group !== null) bump(groupScopes.get(f.group));
    }
    for (const [acc, n] of inScope) {
      acc.dupGroups += 1;
      acc.dupFns += n;
    }
  }

  const sizes = computeFileSizes(store, groups, {
    repo: opts.repo,
    maxLines: opts.maxLines ?? DEFAULT_SIZE_LIMITS.maxLines,
  });
  const metricsOf = (acc: Acc): HealthMetrics => {
    const fans = acc.fns.map(fanIn);
    const total = fans.reduce((s, n) => s + n, 0);
    return {
      functions: acc.fns.length,
      dup_groups: acc.dupGroups,
      dup_functions: acc.dupFns,
      dup_rate: acc.fns.length === 0 ? 0 : round4(acc.dupFns / acc.fns.length),
      cross_out: acc.out,
      cross_in: acc.in,
      hubs: fans.filter((n) => n > HUB_FAN_IN).length,
      max_fan_in: fans.reduce((m, n) => Math.max(m, n), 0),
      avg_direct_consumers: fans.length === 0 ? 0 : round4(total / fans.length),
      ...sizes.get(scopeKey(acc)),
    };
  };
  const byId = (a: Acc, b: Acc): number => cmp(a.id, b.id);
  const scopes: HealthScope[] = [
    repoScope,
    ...[...wsScopes.values()].sort(byId),
    ...[...groupScopes.values()].sort(byId),
  ].map((acc) => ({ kind: acc.kind, id: acc.id, metrics: metricsOf(acc) }));

  return { repo: opts.repo, sha: opts.sha, committed_at: opts.committedAt, scopes };
}
