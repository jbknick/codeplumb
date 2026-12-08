import {
  type BugOriginReport,
  BugOriginReportSchema,
  type Candidate,
  ORIGIN_ORDER,
} from "@codeplumb/protocol";
import type { CodePlumbPaths } from "../paths/index.js";
import { reviewDiff, reviewWorkingTree } from "../review/diff.js";
import type { Store } from "../store/index.js";
import { blameFix, fixedFiles, isGeneratedFile, isTestFile } from "./blame.js";
import { assertFullHistory, OriginError, resolveCommit, runGit } from "./git.js";
import {
  allFailed,
  type BudgetOptions,
  DEFAULT_MAX_SECONDS,
  dependencyClosure,
  fileHistory,
  functionHistory,
  type HistoryCommit,
  type HistoryNode,
  startBudget,
} from "./history.js";
import { mapCommitsToChanges } from "./prmap.js";
import { capReport, rankCandidates } from "./rank.js";

export interface OriginInput {
  /** The open index of the checkout. Its repository root is where git runs. */
  paths: CodePlumbPaths;
  store: Store;
  /** The fix's base ref; the merge base of `base` and `head` is what everything is read against. */
  base: string;
  /** The fix's head ref, or `null` for the working tree. */
  head: string | null;
  /**
   * True when the checkout is deliberately not the fix head (a merge-ref checkout in CI): `fix.head` and `age_days`
   * then use `head`, while closure ranges and history stay at the commit the index was built at.
   */
  headIsCheckout?: boolean;
  fix: { kind: "pr" | "range" | "working"; pr: number | null; untrusted_title: string | null };
  cliVersion: string;
  /** The time the history phase may take, in seconds. Default 120. */
  maxSeconds?: number;
  /** Counts of incoming consumers from the review impact, or `null` to leave them out. */
  context?: { direct: number; potential: number } | null;
}

export interface OriginDeps {
  /** Replaces `runGit` for the history calls only (tests use it to stall or fail one call). */
  runGit?: typeof runGit;
  /** Called with the name and the duration in milliseconds of each phase; never written into the report. */
  onTiming?: (name: "targets" | "blame" | "history" | "mapping" | "assemble", ms: number) => void;
  /** Test hooks for the limits: the number of concurrent git calls and the timeout of one call. */
  poolSize?: number;
  callTimeoutMs?: number;
}

/** Most targets and target files a report lists. */
export const MAX_TARGETS = 20;
const FUNCTION_KINDS = new Set(["function", "method", "component", "hook"]);
const MAX_TITLE = 200;
const DAY = 86400;

const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const round3 = (x: number): number => Math.round(x * 1000) / 1000;
const utc = (epoch: number): string => `${new Date(epoch * 1000).toISOString().slice(0, 19)}Z`;

/** Cuts text to `max` UTF-16 units without ending on half a surrogate pair. */
function clip(text: string, max: number): string {
  if (text.length <= max) return text;
  const last = text.charCodeAt(max - 1);
  return text.slice(0, last >= 0xd800 && last <= 0xdbff ? max - 1 : max);
}

/** One reason a commit is a candidate: it edited this node (or file) at this distance from the fix. */
interface Hit {
  hop: number;
  file: boolean;
  /** Sort key and identity: the node id, or the path for a file. */
  id: string;
  name: string;
  path: string;
}

/** Throws `git_failed` with git's own message when every history call that was made failed. */
function failAll(results: readonly { commits: unknown; failure?: string }[]): void {
  const stderr = allFailed(results as Parameters<typeof allFailed>[0]);
  if (stderr !== undefined)
    throw new OriginError("git_failed", `git log failed${stderr === "" ? "" : `: ${stderr}`}`);
}

/** Files with uncommitted edits, staged or not, and untracked files (repo-relative, forward slashes). */
async function dirtyPaths(cwd: string): Promise<Set<string>> {
  const raw = await runGit(cwd, ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--no-renames"]);
  const out = new Set<string>();
  for (const entry of raw.split("\0")) if (entry.length > 3) out.add(entry.slice(3));
  return out;
}

async function committerTime(cwd: string, sha: string): Promise<number> {
  const out = (await runGit(cwd, ["log", "-1", "--format=%ct", sha, "--"])).trim();
  const at = Number(out);
  if (!Number.isInteger(at)) throw new OriginError("git_failed", `no commit time for ${sha}`);
  return at;
}

/**
 * Builds the bug-origin report of a fix. Steps, in order: refuse a shallow clone and a checkout that is not the fix
 * head; find the changed functions (targets) and blame the lines the fix replaced; read the history of each target and
 * of what it depends on (at most 3 steps, 60 nodes) through a pool of 4 git calls under a per-call timeout and a total
 * deadline; map the commits found to pull requests; rank. `X`, the commit the index was built at, is `HEAD` of the
 * checkout. Unless `headIsCheckout`, a pull request or range whose head is not `X` is refused with
 * `OriginError("head_mismatch", ...)`.
 *
 * The result validates against `BugOriginReportSchema` and fits `MAX_REPORT_BYTES`. It holds no clock reading and no
 * timing, every set is sorted and every key has its place, so the same repository and range give the same bytes
 * unless a limit was hit (`limits.history_skipped` says so). A history call that timed out, was not started before the
 * deadline or failed is skipped and counted (when every call that was made failed with a git error, the run throws
 * `git_failed` instead); a failure of the blame or the pull request mapping propagates. Reads git only: no network, no
 * model, nothing written.
 *
 * The index must be at `HEAD` (`stale_index` otherwise). Targets, closure nodes or files that the report cannot
 * hold (a path or id over 500 characters) and, on a pull request or range run, closure nodes in files with
 * uncommitted edits are left out; the report then has `truncated: true`.
 *
 * `untrusted_title` of the fix and of every candidate is text from git history and may hold control characters
 * (escape sequences, newlines) and markup: every renderer, the command's text output included, must strip or escape
 * them before it prints.
 */
export async function buildOriginReport(input: OriginInput, deps: OriginDeps = {}): Promise<BugOriginReport> {
  const cwd = input.paths.root;
  const timed = async <T>(
    name: Parameters<NonNullable<OriginDeps["onTiming"]>>[0],
    f: () => Promise<T>,
  ): Promise<T> => {
    const t0 = performance.now();
    try {
      return await f();
    } finally {
      deps.onTiming?.(name, performance.now() - t0);
    }
  };

  await assertFullHistory(cwd);
  const working = input.fix.kind === "working";
  if (working !== (input.head === null))
    throw new OriginError("bad_ref", "a working-tree fix has no head; a pull request or range fix needs one");
  if (input.fix.kind === "pr" && input.fix.pr === null)
    throw new OriginError("bad_ref", "a pull request fix needs its number");

  const head0 = await resolveCommit(cwd, "HEAD");
  const indexed = input.store.headSha(input.paths.repo);
  if (indexed === undefined || indexed !== head0)
    throw new OriginError(
      "stale_index",
      `the index is at ${indexed === undefined ? "no commit" : indexed.slice(0, 7)}, not HEAD (${head0.slice(0, 7)}): sync the index first`,
    );
  const headSha = input.head === null ? null : await resolveCommit(cwd, input.head);
  if (headSha !== null && headSha !== indexed && input.headIsCheckout !== true)
    throw new OriginError(
      "head_mismatch",
      `the checkout is at ${indexed.slice(0, 7)}, not the fix head ${headSha.slice(0, 7)}`,
    );
  const fixTime = await committerTime(cwd, headSha ?? indexed);

  // Targets: the functions the fix changed or removed, seen from the base side.
  const { set, targets, targetsTotal, droppedTargets } = await timed("targets", async () => {
    const set = await fixedFiles(cwd, input.base, input.head);
    const diff =
      input.head === null
        ? await reviewWorkingTree(input.paths, input.base)
        : await reviewDiff(input.paths, input.base, input.head);
    const byId = new Map<string, HistoryNode>();
    let droppedTargets = 0;
    for (const c of diff.changes) {
      const b = c.before;
      if (c.kind === "added" || b === undefined || !FUNCTION_KINDS.has(b.kind)) continue;
      if (isTestFile(b.path) || isGeneratedFile(b.path)) continue;
      if (byId.has(b.id)) continue;
      if (b.id.length > 500 || b.path.length > 500) {
        droppedTargets += 1;
        continue;
      }
      byId.set(b.id, {
        id: b.id,
        name: clip(b.id.slice(b.id.lastIndexOf("#") + 1), 200),
        path: b.path,
        start: b.line,
        end: Math.max(b.line, b.endLine),
        hop: 0,
      });
    }
    const all = [...byId.values()].sort(
      (a, b) => cmp(a.path, b.path) || a.start - b.start || cmp(a.id, b.id),
    );
    return { set, targets: all.slice(0, MAX_TARGETS), targetsTotal: all.length, droppedTargets };
  });

  const blame = await timed("blame", () => blameFix(cwd, set));

  // History: the targets at the base, what they depend on at the indexed commit; or the files when no function changed.
  const budget = startBudget({
    maxSeconds: input.maxSeconds ?? DEFAULT_MAX_SECONDS,
    ...(deps.runGit === undefined ? {} : { runGit: deps.runGit }),
    ...(deps.poolSize === undefined ? {} : { poolSize: deps.poolSize }),
    ...(deps.callTimeoutMs === undefined ? {} : { callTimeoutMs: deps.callTimeoutMs }),
  } satisfies BudgetOptions);
  const hits = new Map<string, Hit[]>();
  const addHits = (commits: readonly HistoryCommit[], hit: Hit): void => {
    for (const c of commits) {
      const list = hits.get(c.sha);
      if (list === undefined) hits.set(c.sha, [hit]);
      else list.push(hit);
    }
  };
  let skipped = 0;
  let dropped = droppedTargets;
  let graph: BugOriginReport["computed"]["graph"] = "none";
  let targetFiles: string[] = [];
  await timed("history", async () => {
    if (targets.length > 0) {
      // Ranges come from the index, which also holds uncommitted edits; on a pull request or range run those files are left out.
      const dirty = input.head === null ? new Set<string>() : await dirtyPaths(cwd);
      const closure = dependencyClosure(input.store, targets, dirty);
      dropped += closure.dropped;
      if (closure.edgesUsed === 0) graph = "deterministic";
      else
        graph =
          closure.edgesPrecise === closure.edgesUsed
            ? "precise"
            : closure.edgesPrecise === 0
              ? "deterministic"
              : "mixed";
      const results = await functionHistory(budget, {
        cwd,
        base: set.base,
        indexed,
        targets,
        closure: closure.nodes,
      });
      failAll(results);
      for (const r of results) {
        if (r.commits === null) skipped += 1;
        else
          addHits(r.commits, {
            hop: r.item.hop,
            file: false,
            id: r.item.id,
            name: r.item.name,
            path: r.item.path,
          });
      }
    } else {
      const files = set.files
        .slice(0, MAX_TARGETS)
        .filter((f) => f.path.length <= 500 && f.oldPath.length <= 500);
      targetFiles = files.map((f) => f.path);
      const results = await fileHistory(
        budget,
        cwd,
        set.base,
        files.map((f) => f.oldPath),
      );
      failAll(results);
      results.forEach((r, i) => {
        const path = (files[i] as { path: string }).path;
        if (r.commits === null) skipped += 1;
        else addHits(r.commits, { hop: 0, file: true, id: path, name: path, path });
      });
    }
  });

  // Group the commits by the change that brought them in.
  const shas = [...new Set([...blame.byCommit.keys(), ...hits.keys()])].sort(cmp);
  const groups = await timed("mapping", () => mapCommitsToChanges(cwd, set.base, shas, input.fix.pr));

  return timed("assemble", async () => {
    const candidates: Candidate[] = groups.map((g) => {
      let lines = 0;
      let adjacent = 0;
      const found: Hit[] = [];
      for (const sha of g.commits) {
        const b = blame.byCommit.get(sha);
        if (b !== undefined) {
          lines += b.lines;
          adjacent += b.adjacent;
        }
        found.push(...(hits.get(sha) ?? []));
      }
      const best = found.length === 0 ? null : Math.min(...found.map((h) => h.hop));
      const atBest = new Map<string, Hit>();
      for (const h of found) if (h.hop === best && !atBest.has(h.id)) atBest.set(h.id, h);
      const via = [...atBest.values()]
        .sort((a, b) => cmp(a.id, b.id))
        .slice(0, 3)
        .map((h) => ({ name: clip(h.name, 200), path: h.path }));
      const isFile = best !== null && [...atBest.values()].some((h) => h.file);
      const match: Candidate["match"] =
        best === null ? null : isFile ? "file" : best === 0 ? "changed" : best === 1 ? "direct" : "potential";
      return {
        key: g.key,
        pr: g.pr,
        sha: g.sha,
        untrusted_title: clip(g.untrusted_title, MAX_TITLE),
        merged_at: g.merged_at,
        age_days: Math.max(0, Math.floor((fixTime - Date.parse(g.merged_at) / 1000) / DAY)),
        blame:
          lines === 0 ? null : { lines, share: round3(lines / blame.blamed_lines), adjacent_lines: adjacent },
        match,
        hop: best,
        via,
      };
    });
    const ranked = rankCandidates(candidates);
    const report: BugOriginReport = {
      v: 1,
      fix: {
        kind: input.fix.kind,
        pr: input.fix.pr,
        base: set.base,
        head: headSha,
        date: utc(fixTime),
        untrusted_title:
          input.fix.untrusted_title === null ? null : clip(input.fix.untrusted_title, MAX_TITLE),
      },
      targets: targets.map((t) => ({ id: t.id, name: t.name, path: t.path, line: t.start })),
      targets_total: targetsTotal,
      target_files: targetFiles,
      blame: { mode: blame.mode, fixed_lines: blame.fixed_lines, blamed_lines: blame.blamed_lines },
      likely: ranked.likely,
      possible: ranked.possible,
      candidates_total: ranked.candidates_total,
      truncated: ranked.truncated || dropped > 0,
      no_likely_reason: ranked.no_likely_reason,
      context: input.context ?? null,
      limits: { history_skipped: skipped },
      computed: { cli_version: clip(input.cliVersion, 64), graph, order: ORIGIN_ORDER },
    };
    return capReport(BugOriginReportSchema.parse(report));
  });
}
