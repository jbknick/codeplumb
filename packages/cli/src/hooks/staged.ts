import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import {
  backlogPriority,
  buildFactSheet,
  type CodePlumbPaths,
  contentKey,
  describeWithRetry,
  type FactSheet,
  ForbidRunner,
  FUNCTION_LIKE_KINDS,
  fileId,
  forbidFindings,
  type Group,
  indexRepo,
  isIndexable,
  isSensitive,
  loadConfig,
  loadRules,
  openStore,
  parseFile,
  pathOfFileId,
  readOverlay,
  rulesBoundaryGroups,
  type Store,
  type SymbolRecord,
  syncBacklog,
  writeCatalogDebounced,
} from "@codeplumb/core";
import { crossingFindings } from "./boundaries.js";
import {
  changedSymbols,
  duplicateFindings,
  type Finding,
  formatLines,
  formatRecipeLine,
  importFindings,
  uncoveredSiteGained,
} from "./findings.js";
import { logHook } from "./log.js";

const GIT_MAX_BUFFER = 512 * 1024 * 1024;

/** `status` is null when git did not run to an exit, a `timeoutMs` expiry included. */
export function git(
  root: string,
  args: string[],
  timeoutMs?: number,
): { ok: boolean; out: Buffer; status: number | null } {
  const r = spawnSync("git", ["-c", "core.quotepath=off", ...args], {
    cwd: root,
    maxBuffer: GIT_MAX_BUFFER,
    stdio: ["ignore", "pipe", "ignore"],
    ...(timeoutMs === undefined ? {} : { timeout: timeoutMs }),
  });
  return { ok: r.status === 0, out: r.stdout ?? Buffer.alloc(0), status: r.error ? null : r.status };
}

function stagedPaths(root: string): string[] {
  const r = git(root, ["diff", "--cached", "--name-only", "-z", "--diff-filter=ACMR"]);
  return r.ok
    ? r.out
        .toString("utf8")
        .split("\0")
        .filter((p) => p !== "")
    : [];
}

interface StagedContext {
  real: Store;
  sources: Map<string, string>;
  staged: SymbolRecord[];
  scratch: Store;
}

/**
 * Parses the staged blobs in memory on a scratch copy of the store (the real store is never given the staged
 * rows) and hands both stores to `fn`. Returns undefined when there is nothing to do.
 */
async function withStaged<T>(
  paths: CodePlumbPaths,
  fn: (c: StagedContext) => Promise<T>,
  onFindings?: (lines: string[]) => void,
): Promise<T | undefined> {
  const config = loadConfig(paths);
  const files = stagedPaths(paths.root).filter((p) => isIndexable(p, config));
  if (files.length === 0 || !fs.existsSync(paths.dbPath)) return undefined;

  const sources = new Map<string, string>();
  for (const p of files) {
    const r = git(paths.root, ["show", `:${p}`]);
    if (r.ok) sources.set(p, r.out.toString("utf8"));
  }
  if (sources.size === 0) return undefined;

  const scratchPath = path.join(paths.dataDir, `precommit-${process.pid}.db`);
  const real = openStore(paths.dbPath, { overlayPath: paths.overlayPath, repo: paths.repo });
  let scratch: Store | undefined;
  try {
    real.db.exec(`VACUUM INTO '${scratchPath.replace(/'/g, "''")}'`);
    scratch = openStore(scratchPath, { overlayPath: paths.overlayPath, repo: paths.repo });
    await indexRepo(paths, { layer: "working", files: [...sources.keys()], sources, store: scratch });
    const s = scratch;
    const staged = [...sources.keys()].flatMap((p) => s.effectiveSymbols({ fileId: fileId(s.repo(), p) }));
    if (onFindings) {
      try {
        const lines = await stagedFindings(paths, { real, scratch: s, sources, staged });
        if (lines.length > 0) onFindings(lines);
      } catch {
        // findings are advice; they never fail a commit
      }
    }
    return await fn({ real, scratch: s, sources, staged });
  } finally {
    scratch?.close();
    real.close();
    for (const ext of ["", "-wal", "-shm"]) fs.rmSync(scratchPath + ext, { force: true });
  }
}

/** Overlay groups plus the committed `.codeplumb/rules.json` boundary groups; an overlay group wins an id clash. */
function boundaryGroupsWithRules(paths: CodePlumbPaths, store: Store): Group[] {
  let local: Group[] = [];
  try {
    local = readOverlay(store).groups;
  } catch {
    return [];
  }
  try {
    const taken = new Set(local.map((x) => x.id));
    return [...local, ...rulesBoundaryGroups(loadRules(paths.root).rules).filter((x) => !taken.has(x.id))];
  } catch {
    return local;
  }
}

/**
 * Duplicate, import and group-boundary findings for the staged function-like symbols that are new or changed against the
 * index (spec sections 11 and 14), as printable lines (same formatter as the PostToolUse hook, at most 10).
 */
async function stagedFindings(paths: CodePlumbPaths, c: StagedContext): Promise<string[]> {
  const config = loadConfig(paths);
  // Against the main layer (what the last commit indexed), not the effective view: PostToolUse already put an
  // edited-but-uncommitted file into the working layer, and a copy it flagged there must be flagged again here.
  const rows = c.real.db.prepare("SELECT id, exact_hash FROM symbols WHERE layer = 'main'").all() as {
    id: string;
    exact_hash: string;
  }[];
  const previous = new Map(rows.map((r) => [r.id, r.exact_hash]));
  const changed = changedSymbols(c.staged, previous);
  const findings: Finding[] = await duplicateFindings(c.scratch, changed, config);
  // `checks.crossings: off` leaves out the crossings of overlay and rules.json groups.
  const rules = loadRules(paths.root).rules;
  const groups = rules.checks.crossings === "off" ? [] : boundaryGroupsWithRules(paths, c.scratch);
  // Forbid rules (spec section 14): the staged text against HEAD; one lazy regex runner for the whole commit.
  const forbid = rules.checks.forbid === "off" ? [] : rules.forbid;
  const runner = new ForbidRunner((m) => logHook(paths, "pre-commit", m));
  try {
    for (const [p, text] of [...c.sources].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
      const head = git(paths.root, ["show", `HEAD:${p}`]);
      const headText = head.ok ? head.out.toString("utf8") : undefined;
      const before = headText !== undefined ? parseFile(c.scratch.repo(), p, headText) : undefined;
      for (const h of forbidFindings(runner, forbid, p, text, headText))
        findings.push({ kind: "forbid", ...h });
      for (const f of importFindings(c.scratch, p, parseFile(c.scratch.repo(), p, text), before)) {
        findings.push({ ...f, action: `${p}: ${f.action}` });
      }
      findings.push(
        ...crossingFindings(
          c.scratch,
          changed.filter((x) => x.fileId === fileId(c.scratch.repo(), p)),
          [p],
          { groups },
        ),
      );
    }
  } finally {
    runner.close();
  }
  const lines = formatLines(findings, 10);
  // The recipe line (spec section 14): stored sites only, no model call (D8), once per commit, after the findings.
  for (const p of [...c.sources.keys()].sort()) {
    const site = uncoveredSiteGained(c.scratch, p);
    if (site !== undefined) {
      lines.push(formatRecipeLine(site));
      break;
    }
  }
  return lines;
}

/** Pre-commit with `precommit.mode` off: index the staged blobs on a scratch copy of the store and enqueue undescribed functions. */
export async function preCommit(
  paths: CodePlumbPaths,
  onFindings?: (lines: string[]) => void,
): Promise<number> {
  const r = await withStaged(
    paths,
    async ({ real, sources, staged }) => syncBacklog(real, { root: paths.root, sources, symbols: staged }),
    onFindings,
  );
  return r?.enqueued ?? 0;
}

export interface StagedDescribeResult {
  enqueued: number;
  /** Staged functions that had no description after templating. */
  undescribed: number;
  described: number;
  /** Staged functions still without a description afterwards (pending or failed in the backlog). */
  queued: number;
  failed: number;
  inputTokens: number;
  outputTokens: number;
  ms: number;
}

export interface StagedDescribeOptions {
  env?: NodeJS.ProcessEnv;
  /** When the surrounding command started; the `timeboxed` budget counts from here. Default: now. */
  startedAt?: number;
  /** Receives the printable duplicate/import findings for the staged symbols (pre-commit stderr). */
  onFindings?: (lines: string[]) => void;
}

/**
 * `codeplumb describe --staged` (spec sections 10 and 11): enqueue what the commit adds, then describe the staged
 * undescribed functions (priority order, at most `precommit.maxFunctions`) with the headless worker.
 * `timeboxed` kills the worker when `precommit.budgetMs` is used up (counted from `startedAt`); `strict` has no
 * deadline. Whatever is not described stays in the backlog. Returns undefined when nothing is staged.
 */
export async function describeStaged(
  paths: CodePlumbPaths,
  opts: StagedDescribeOptions = {},
): Promise<StagedDescribeResult | undefined> {
  const env = opts.env ?? process.env;
  const startedAt = opts.startedAt ?? Date.now();
  if (env.CODEPLUMB_WORKER === "1") return undefined; // a describer's own commit: never recurse
  const config = loadConfig(paths);
  return withStaged(
    paths,
    async ({ real, scratch, sources, staged }) => {
      const sync = syncBacklog(real, { root: paths.root, sources, symbols: staged });

      const isDescribed = real.db.prepare("SELECT 1 FROM descriptions WHERE content_key = ?");
      const byKey = new Map<string, { sym: SymbolRecord; priority: number }>();
      for (const sym of [...staged].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))) {
        if (!FUNCTION_LIKE_KINDS.includes(sym.kind) || sym.exactHash === "") continue;
        const p = pathOfFileId(sym.fileId);
        if (isSensitive(p)) continue;
        const key = contentKey(sym.exactHash);
        if (isDescribed.get(key)) continue;
        const priority = backlogPriority(sym.kind, sym.exported, p);
        const prev = byKey.get(key);
        if (!prev || priority < prev.priority) byKey.set(key, { sym, priority });
      }
      const ordered = [...byKey].sort(
        (a, b) => a[1].priority - b[1].priority || (a[1].sym.id < b[1].sym.id ? -1 : 1),
      );
      const chosen = ordered.slice(0, config.precommit.maxFunctions);

      const sheets: FactSheet[] = [];
      for (const [, { sym }] of chosen) {
        const source = sources.get(pathOfFileId(sym.fileId));
        if (source === undefined) continue;
        try {
          sheets.push(buildFactSheet(scratch, sym.id, source));
        } catch {
          // sensitive or vanished symbol: stays in the backlog untouched
        }
      }

      const result: StagedDescribeResult = {
        enqueued: sync.enqueued,
        undescribed: ordered.length,
        described: 0,
        queued: ordered.length,
        failed: 0,
        inputTokens: 0,
        outputTokens: 0,
        ms: 0,
      };
      if (sheets.length === 0) return result;

      const deadlineMs =
        config.precommit.mode === "strict"
          ? Number.POSITIVE_INFINITY
          : Math.max(0, config.precommit.budgetMs - (Date.now() - startedAt));
      const r = await describeWithRetry(real, sheets, {
        task: "describe.precommit",
        deadlineMs,
        config,
        env,
      });
      result.described = r.described;
      if (r.described > 0) {
        try {
          writeCatalogDebounced(real, paths); // same debounced catalog write as after an MCP submit
        } catch {
          // the catalog is a convenience; never fail a commit over it
        }
      }
      result.failed = r.failed;
      result.queued = Math.max(0, ordered.length - r.described);
      result.inputTokens = r.inputTokens;
      result.outputTokens = r.outputTokens;
      result.ms = r.ms;
      return result;
    },
    opts.onFindings,
  );
}
