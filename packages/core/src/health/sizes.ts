import { isGeneratedPath, isTestPath } from "../dup/filters.js";
import { repoOfId } from "../ids.js";
import { languageOfPath } from "../lang/index.js";
import type { Group } from "../overlay/types.js";
import { loadRules } from "../rules/load.js";
import { DEFAULT_SIZE_LIMITS } from "../rules/schema.js";
import type { Store } from "../store/index.js";
import { groupOfFileOrdered, matchOrder } from "./group-of-file.js";
import { repoWorkspaceIds } from "./scopes.js";
import type { FileSizeMetrics, HealthScope } from "./types.js";

/** The key of a scope in the map `computeFileSizes` returns. */
export const scopeKey = (s: Pick<HealthScope, "kind" | "id">): string => `${s.kind}\n${s.id}`;

/**
 * File sizes per scope (spec section 7): `large_files` is the number of files with more lines than `maxLines`, and
 * `max_file_lines` the line count of the largest file counted, 0 when none. Counted: an indexable source file of `opts.repo` that is
 * not deleted and is neither a test file (`isTestPath`) nor a generated one (`isGeneratedPath`), the files the size
 * check leaves out. Scopes are those of `computeHealth` (the repo, its workspaces, the groups of `groups`), keyed by
 * `scopeKey`. A scope with a counted file that has no recorded line count (`files.lines`; a file indexed before the
 * column existed has none until it is indexed again) has no entry at all: a partial number would be wrong, and so
 * would a zero. Reads only.
 */
export function computeFileSizes(
  store: Store,
  groups: Group[],
  opts: { repo: string; maxLines: number },
): Map<string, FileSizeMetrics> {
  const repoWorkspaces = repoWorkspaceIds(store, opts.repo);
  const out = new Map<string, FileSizeMetrics>();
  const incomplete = new Set<string>();
  const scope = (kind: HealthScope["kind"], id: string): FileSizeMetrics => {
    const key = scopeKey({ kind, id });
    let m = out.get(key);
    if (!m) {
      m = { large_files: 0, max_file_lines: 0 };
      out.set(key, m);
    }
    return m;
  };
  const repoScope = scope("repo", opts.repo);
  for (const id of repoWorkspaces) scope("workspace", id);
  for (const g of groups) scope("group", g.id);

  const ordered = matchOrder(groups);
  for (const f of store.effectiveFiles()) {
    if (repoOfId(f.id) !== opts.repo) continue;
    // The files the size check looks at: indexable source files, not tests and not generated. A manifest or another
    // file with no language neither counts nor makes a scope incomplete.
    if (languageOfPath(f.path) === undefined || isTestPath(f.path) || isGeneratedPath(f.path)) continue;
    const ws = f.workspaceId !== null && repoWorkspaces.has(f.workspaceId) ? f.workspaceId : null;
    const group = groupOfFileOrdered(ordered, f.path, {
      id: f.id,
      ...(ws !== null ? { workspace: ws } : {}),
    });
    const hit = [
      repoScope,
      ...(ws !== null ? [scope("workspace", ws)] : []),
      ...(group !== null ? [scope("group", group)] : []),
    ];
    if (f.lines === undefined) {
      for (const [key, m] of out) if (hit.includes(m)) incomplete.add(key);
      continue;
    }
    for (const m of hit) {
      if (f.lines > opts.maxLines) m.large_files += 1;
      if (f.lines > m.max_file_lines) m.max_file_lines = f.lines;
    }
  }
  for (const key of incomplete) out.delete(key);
  return out;
}

/**
 * The size limit of the checkout at `root`: `size.maxLines` of its rules file, 600 when there is no rules file or no
 * `size` block, whether or not `checks.size` is on. `rulesUnreadable` is true when the rules file exists but cannot be
 * read or is invalid (`loadRules` reports an error): the default limit is then used, and the caller says so.
 */
export function sizeLimitOfCheckout(root: string): { maxLines: number; rulesUnreadable: boolean } {
  const loaded = loadRules(root);
  return {
    maxLines: (loaded.rules.size ?? DEFAULT_SIZE_LIMITS).maxLines,
    rulesUnreadable: loaded.errors.length > 0,
  };
}
