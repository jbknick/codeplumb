import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  type CatchCheckedFile,
  type CatchEntry,
  type CatchNotRun,
  type CodePlumbConfig,
  type CodePlumbPaths,
  cleanUntrustedText,
  countLines,
  DEFAULT_SIZE_LIMITS,
  type ForbidRule,
  ForbidRunner,
  fileId,
  forbidFindings,
  type Group,
  indexRepo,
  isGeneratedPath,
  isIndexable,
  isQueryFile,
  isRuleFile,
  isTestPath,
  type JudgmentRule,
  loadConfig,
  loadRecipe,
  loadRules,
  mergedGroups,
  newCyclePaths,
  openStore,
  openTeamCache,
  parseFile,
  pathsForRepo,
  type Rules,
  readBlobs,
  readOverlay,
  readTeamBoundaryMode,
  readTeamRepo,
  repoOfPath,
  rulesBoundaryGroups,
  type SizeLimits,
  type Store,
  sizeFinding,
  type TeamCache,
} from "@codeplumb/core";
import { crossingFindings } from "./boundaries.js";
import { isCaught, logCatches, openChangedCodeCatches } from "./catchLog.js";
import {
  type CrossingFinding,
  type CycleFinding,
  changedSymbols,
  diskCheck,
  duplicateFindings,
  type Finding,
  type ForbidFinding,
  formatCapped,
  formatCappedWithNote,
  formatRecipeLine,
  importFindings,
  type UncoveredSite,
  uncoveredSiteGained,
} from "./findings.js";
import { type LintAsk, lintRequest, lintWanted } from "./lintRequest.js";
import { markRequired } from "./required.js";
import { type HookResult, PASS } from "./result.js";
import { hasReviewWork, reviewStep, trackReviewFiles } from "./review.js";
import { git } from "./staged.js";
import { type SuppressionLookup, suppressionFindings } from "./suppressions.js";
import { TEAM_LINE_BUDGET_MS, teamLineForRepo } from "./teamLines.js";
import { timed } from "./timing.js";

/** Spec section 14: the per-edit hook and the end-of-batch check each finish inside this budget or print nothing. */
export const POST_TOOL_BUDGET_MS = 1500;
export const MAX_STDIN = 1024 * 1024;
/** Paths read from one Codex `apply_patch` (spec section 14); the rest are dropped with a log line. */
export const MAX_PATCH_PATHS = 500;
const PATCH_MARKERS = ["*** Add File: ", "*** Update File: ", "*** Delete File: ", "*** Move to: "];
/** Source files re-indexed per committed step when a manifest is in the batch. */
const REINDEX_CHUNK = 8;
/** New-cycle findings reported per turn (spec section 14). */
const MAX_CYCLE_FINDINGS = 3;
/** Files whose open duplicate or boundary catches one settle checks again; the rest stay open. */
const MAX_CATCH_RECHECKS = 10;
/** Key of a batch row's baseline JSON that holds the path a Codex patch moved the file to (no symbol id looks like it). */
const MOVED_TO_KEY = "moved_to";
/** Key of a batch row's baseline JSON that holds the file's imports as the first edit of the batch found them. */
const IMPORTS_KEY = "imports";
/** Key of a batch row's baseline JSON that holds the file's line count as the first edit of the batch found it (0: a file the index did not have). */
const LINES_KEY = "lines";
/** Batch rows older than this belong to sessions that never reached Stop and are pruned. */
const PENDING_TTL_MS = 24 * 60 * 60 * 1000;

/**
 * Files other than sources whose edit can change a finding (spec section 14): a package.json (name, dependencies,
 * exports), a tsconfig (paths and aliases) and the pnpm workspace list.
 */
export const MANIFEST_RE = /(^|\/)(package\.json|tsconfig[^/]*\.json|pnpm-workspace\.yaml)$/;

export type HookHost = "claude" | "antigravity" | "codex" | "grok" | "opencode" | "copilot";

export interface PostToolInput {
  toolName: string;
  filePath: string;
  cwd?: string;
  /** Session or conversation id, the key of the batch. Without it the edit is a batch of one, checked at once. */
  sessionId?: string;
  host?: HookHost;
  /** Codex `apply_patch`: every path the patch adds, updates, moves or deletes (`filePath` is the first). */
  filePaths?: string[];
  /** Codex `apply_patch`: the (old, new) pairs of its `*** Move to:` lines; a moved test is not a deleted one. */
  moves?: [string, string][];
  /** Codex `apply_patch`: the patch named more paths than `MAX_PATCH_PATHS`, or was longer than `MAX_STDIN`. */
  truncated?: boolean;
}

export interface StopInput {
  sessionId: string;
  cwd?: string;
  host?: HookHost;
  /** Antigravity `continuationActive` or Claude Code `stop_hook_active`: true when a Stop hook already continued this turn. */
  continuationActive?: boolean;
}

function firstAbsoluteDir(cwd: unknown, workspacePaths: unknown): string | undefined {
  if (typeof cwd === "string" && path.isAbsolute(cwd)) return cwd;
  if (Array.isArray(workspacePaths)) {
    const first = workspacePaths[0];
    if (typeof first === "string" && path.isAbsolute(first)) return first;
  }
  return undefined;
}

const asString = (v: unknown): string | undefined => (typeof v === "string" && v !== "" ? v : undefined);
const asRecord = (v: unknown): Record<string, unknown> | undefined =>
  v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;

/**
 * Grok Build input. The Terminal UI sends camelCase (`sessionId`, `hookEventName`, `workspaceRoot`, `toolName`,
 * `toolInput`); the Agents Window sends snake_case with `conversation_id`, `workspace_roots`, `loop_count` and, for
 * afterFileEdit, a top-level `file_path`. Undefined when the object is neither.
 */
function grokFields(
  j: Record<string, unknown>,
):
  | { sessionId?: string; cwd?: string; filePath?: string; toolName?: string; loopCount?: number }
  | undefined {
  const sessionId = asString(j.sessionId) ?? asString(j.conversation_id);
  if (sessionId === undefined && asString(j.workspaceRoot) === undefined) return undefined;
  const input = asRecord(j.toolInput) ?? asRecord(j.tool_input);
  const dir = firstAbsoluteDir(j.cwd ?? j.workspaceRoot, j.workspace_roots);
  return {
    ...(sessionId ? { sessionId } : {}),
    ...(dir ? { cwd: dir } : {}),
    filePath:
      asString(j.file_path) ??
      asString(input?.file_path) ??
      asString(input?.filePath) ??
      asString(input?.path),
    toolName: asString(j.toolName) ?? asString(j.tool_name),
    ...(typeof j.loop_count === "number" ? { loopCount: j.loop_count } : {}),
  };
}

/**
 * OpenCode and Copilot CLI input. The OpenCode plugin (setup/opencode.ts) sends `{ host, sessionId, cwd, filePath,
 * continuationActive }`. Copilot CLI sends camelCase `sessionId`, `cwd`, `toolName`, `toolArgs` (an object or a JSON
 * string, https://docs.github.com/en/copilot/reference/hooks-configuration) and, for agentStop, `stop_hook_active`.
 */
function flatFields(j: Record<string, unknown>): {
  sessionId?: string;
  cwd?: string;
  filePath?: string;
  toolName?: string;
  continuationActive?: boolean;
} {
  let args = j.toolArgs ?? j.tool_args ?? j.toolInput ?? j.tool_input;
  if (typeof args === "string") {
    try {
      args = JSON.parse(args);
    } catch {
      args = undefined;
    }
  }
  const a = asRecord(args);
  const dir = firstAbsoluteDir(j.cwd, undefined);
  const active = j.continuationActive ?? j.stop_hook_active ?? j.stopHookActive;
  const sessionId = asString(j.sessionId) ?? asString(j.session_id);
  const filePath =
    asString(j.filePath) ?? asString(a?.path) ?? asString(a?.file_path) ?? asString(a?.filePath);
  const toolName = asString(j.toolName) ?? asString(j.tool_name);
  return {
    ...(sessionId ? { sessionId } : {}),
    ...(dir ? { cwd: dir } : {}),
    ...(filePath ? { filePath } : {}),
    ...(toolName ? { toolName } : {}),
    ...(typeof active === "boolean" ? { continuationActive: active } : {}),
  };
}

/** Copilot CLI tools that only read: their `path` argument is not an edit. Other and unknown names go through. */
const COPILOT_READ_ONLY = new Set([
  "view",
  "read",
  "read_file",
  "list",
  "ls",
  "glob",
  "grep",
  "search",
  "find",
  "web_fetch",
  "web_search",
]);

const isFlatHost = (host: HookHost | undefined): host is "opencode" | "copilot" =>
  host === "opencode" || host === "copilot";

function parseJsonRecord(text: string | undefined): Record<string, unknown> | undefined {
  if (!text || text.length > MAX_STDIN) return undefined;
  try {
    return asRecord(JSON.parse(text));
  } catch {
    return undefined;
  }
}

/** Parses SessionStart stdin JSON (Antigravity sends cwd/workspacePaths); undefined if not JSON. */
export function parseSessionStartInput(
  text: string | undefined,
  hint?: HookHost,
): { cwd?: string; host?: HookHost } | undefined {
  if (isFlatHost(hint)) {
    const j = parseJsonRecord(text);
    return j && { ...(flatFields(j).cwd ? { cwd: flatFields(j).cwd } : {}), host: hint };
  }
  if (!text || text.length > MAX_STDIN) return undefined;
  try {
    const j = JSON.parse(text) as {
      cwd?: unknown;
      workspacePaths?: unknown;
      conversationId?: unknown;
      hookEventName?: unknown;
    };
    const out: { cwd?: string; host?: HookHost } = {};
    const grok = grokFields(j as Record<string, unknown>);
    if (grok && typeof j.conversationId !== "string") {
      if (grok.cwd) out.cwd = grok.cwd;
      out.host = "grok";
      return out;
    }
    const dir = firstAbsoluteDir(j.cwd, j.workspacePaths);
    if (dir) out.cwd = dir;
    if (typeof j.conversationId === "string" || typeof j.hookEventName === "string") out.host = "antigravity";
    return out;
  } catch {
    return undefined;
  }
}

/** True for a patch path that stays inside the repo: no NUL, no `..` segment, no segment that starts with `-`. */
function safePatchPath(p: string): boolean {
  if (p === "" || p.includes("\0")) return false;
  for (const seg of p.split(/[\\/]/)) {
    if (seg === ".." || seg.startsWith("-")) return false;
  }
  return true;
}

/**
 * The paths of a Codex `apply_patch` text (spec section 14), in order and without repeats: the value of each
 * `*** Add File:`, `*** Update File:`, `*** Delete File:` and `*** Move to:` line, relative to `cwd`. Line by line with
 * `indexOf` and `startsWith`, no regex; each pass advances `pos`, so the loop ends. Stops at `MAX_PATCH_PATHS`
 * (`truncated`). Text that is not a patch gives no paths. `moves` pairs each `*** Update File:` with the
 * `*** Move to:` line that follows it (old, new), so a rename is not read as a deletion.
 */
export function patchPaths(
  text: string,
  cwd?: string,
): { paths: string[]; moves: [string, string][]; truncated: boolean } {
  const paths: string[] = [];
  const moves: [string, string][] = [];
  const seen = new Set<string>();
  if (text.length > MAX_STDIN) return { paths, moves, truncated: true };
  // The last `*** Update File:` path, still waiting for its `*** Move to:` line.
  let updating: string | undefined;
  let pos = 0;
  while (pos < text.length) {
    const nl = text.indexOf("\n", pos);
    const end = nl === -1 ? text.length : nl;
    let line = text.slice(pos, end);
    pos = end + 1;
    if (line.endsWith("\r")) line = line.slice(0, -1);
    if (!line.startsWith("*")) continue;
    const marker = PATCH_MARKERS.find((m) => line.startsWith(m));
    if (marker === undefined) continue;
    const p = line.slice(marker.length).trim();
    const from = updating;
    updating = undefined;
    if (!safePatchPath(p)) continue;
    const full = cwd && !path.isAbsolute(p) ? path.join(cwd, p) : p;
    if (marker === "*** Update File: ") updating = full;
    else if (marker === "*** Move to: " && from !== undefined && from !== full) moves.push([from, full]);
    if (seen.has(full)) continue;
    if (paths.length >= MAX_PATCH_PATHS) return { paths, moves, truncated: true };
    seen.add(full);
    paths.push(full);
  }
  return { paths, moves, truncated: false };
}

/** The `tool_input.command` of a Codex `apply_patch` (https://learn.chatgpt.com/docs/hooks): a string, or an array of strings. */
function patchText(input: unknown): string | undefined {
  const c = asRecord(input)?.command;
  if (typeof c === "string") return c;
  if (Array.isArray(c) && c.length <= 16 && c.every((x) => typeof x === "string")) return c.join("\n");
  return undefined;
}

/** Parses the hook's stdin JSON; accepts Claude Code and Codex (snake_case), Antigravity and Grok (camelCase) shapes. */
export function parsePostToolInput(text: string | undefined, hint?: HookHost): PostToolInput | undefined {
  if (isFlatHost(hint)) {
    const j = parseJsonRecord(text);
    const f = j && flatFields(j);
    if (!f || f.filePath === undefined) return undefined;
    if (hint === "copilot" && f.toolName && COPILOT_READ_ONLY.has(f.toolName.toLowerCase())) return undefined;
    return {
      toolName: f.toolName ?? "",
      filePath: f.filePath,
      host: hint,
      ...(f.cwd ? { cwd: f.cwd } : {}),
      ...(f.sessionId ? { sessionId: f.sessionId } : {}),
    };
  }
  if (!text || text.length > MAX_STDIN) return undefined;
  try {
    const j = JSON.parse(text) as {
      tool_name?: unknown;
      tool_input?: { file_path?: unknown };
      toolCall?: { name?: unknown; args?: { Path?: unknown; TargetFile?: unknown; file_path?: unknown } };
      cwd?: unknown;
      workspacePaths?: unknown;
      session_id?: unknown;
      conversationId?: unknown;
      hookEventName?: unknown;
    };
    if (j.toolCall && typeof j.toolCall === "object") {
      const args = j.toolCall.args;
      const filePath = args?.Path ?? args?.TargetFile ?? args?.file_path;
      if (typeof filePath !== "string" || filePath === "") return undefined;
      const out: PostToolInput = {
        toolName: typeof j.toolCall.name === "string" ? j.toolCall.name : "",
        filePath,
        host: "antigravity",
      };
      const dir = firstAbsoluteDir(j.cwd, j.workspacePaths);
      if (dir) out.cwd = dir;
      if (typeof j.conversationId === "string" && j.conversationId !== "") out.sessionId = j.conversationId;
      return out;
    }
    const grok = grokFields(j as Record<string, unknown>);
    if (grok) {
      if (grok.filePath === undefined) return undefined;
      const out: PostToolInput = { toolName: grok.toolName ?? "", filePath: grok.filePath, host: "grok" };
      if (grok.cwd) out.cwd = grok.cwd;
      if (grok.sessionId) out.sessionId = grok.sessionId;
      return out;
    }
    const filePath = j.tool_input?.file_path;
    const cwd = typeof j.cwd === "string" && path.isAbsolute(j.cwd) ? j.cwd : undefined;
    let out: PostToolInput;
    if (typeof filePath === "string" && filePath !== "") {
      out = { toolName: typeof j.tool_name === "string" ? j.tool_name : "", filePath };
    } else if (hint === "codex" && j.tool_name === "apply_patch") {
      const text = patchText(j.tool_input);
      if (text === undefined) return undefined;
      const { paths, moves, truncated } = patchPaths(text, cwd);
      const first = paths[0];
      if (first === undefined) return undefined;
      out = { toolName: "apply_patch", filePath: first, filePaths: paths, host: "codex" };
      if (moves.length > 0) out.moves = moves;
      if (truncated) out.truncated = true;
    } else return undefined;
    if (cwd) out.cwd = cwd;
    if (typeof j.session_id === "string" && j.session_id !== "") out.sessionId = j.session_id;
    return out;
  } catch {
    return undefined;
  }
}

/** Parses the Stop hook's stdin JSON; accepts both Claude Code (`session_id`) and Antigravity (`conversationId`). */
export function parseStopInput(text: string | undefined, hint?: HookHost): StopInput | undefined {
  if (isFlatHost(hint)) {
    const j = parseJsonRecord(text);
    const f = j && flatFields(j);
    if (!f?.sessionId) return undefined;
    return {
      sessionId: f.sessionId,
      host: hint,
      ...(f.cwd ? { cwd: f.cwd } : {}),
      // A missing flag counts as a fresh turn, so the per-turn re-prompt count cannot stay used up for good.
      continuationActive: f.continuationActive ?? false,
    };
  }
  if (!text || text.length > MAX_STDIN) return undefined;
  try {
    const j = JSON.parse(text) as {
      session_id?: unknown;
      conversationId?: unknown;
      cwd?: unknown;
      workspacePaths?: unknown;
      continuationActive?: unknown;
      stop_hook_active?: unknown;
    };
    if (typeof j.conversationId === "string" && j.conversationId !== "") {
      const out: StopInput = {
        sessionId: j.conversationId,
        host: "antigravity",
        continuationActive: j.continuationActive === true,
      };
      const dir = firstAbsoluteDir(j.cwd, j.workspacePaths);
      if (dir) out.cwd = dir;
      return out;
    }
    const grok = grokFields(j as Record<string, unknown>);
    if (grok?.sessionId) {
      // The Terminal UI cannot continue a turn, so every Stop starts a fresh one; the Agents Window counts follow-ups.
      const out: StopInput = {
        sessionId: grok.sessionId,
        host: "grok",
        continuationActive: (grok.loopCount ?? 0) > 0,
      };
      if (grok.cwd) out.cwd = grok.cwd;
      return out;
    }
    if (typeof j.session_id !== "string" || j.session_id === "") return undefined;
    const out: StopInput = { sessionId: j.session_id };
    if (typeof j.stop_hook_active === "boolean") out.continuationActive = j.stop_hook_active;
    if (typeof j.cwd === "string" && path.isAbsolute(j.cwd)) out.cwd = j.cwd;
    return out;
  } catch {
    return undefined;
  }
}

/** realpath of a path that may be gone (a deleted file): the nearest existing ancestor's realpath plus the rest. */
function realpathOrAncestor(full: string): string {
  let cur = full;
  const rest: string[] = [];
  for (let i = 0; i < 256; i++) {
    try {
      return path.join(fs.realpathSync(cur), ...rest);
    } catch {
      const parent = path.dirname(cur);
      if (parent === cur) break;
      rest.unshift(path.basename(cur));
      cur = parent;
    }
  }
  return full;
}

/** The path itself when it exists, else its nearest existing ancestor (bounded walk). */
function existingAncestor(full: string): string {
  let cur = full;
  for (let i = 0; i < 256 && !fs.existsSync(cur); i++) {
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return cur;
}

function repoRelative(root: string, abs: string): string | undefined {
  try {
    const realRoot = fs.realpathSync(root);
    const full = path.isAbsolute(abs) ? abs : path.join(root, abs);
    const real = realpathOrAncestor(full);
    const rel = path.relative(realRoot, real);
    if (rel === "" || rel.startsWith("..") || path.isAbsolute(rel)) return undefined;
    return rel.split(path.sep).join("/");
  } catch {
    return undefined;
  }
}

/**
 * PostToolUse for Write/Edit/MultiEdit (spec section 14): the trigger. Records the edited file in the session's
 * batch, with the hashes its functions had before the batch first touched it, and re-indexes a source file into the
 * working layer. With a session id it prints nothing: the checks run once the batch settles, at Stop
 * (`settleBatch`). Without one the edit is a batch of one, under a key of its own, and is settled at once.
 * Never calls a model.
 */
export async function postToolUse(
  workspacePaths: CodePlumbPaths,
  input: PostToolInput,
  opts: SettleOptions = {},
): Promise<HookResult> {
  const files = input.filePaths ?? [];
  if (files.length <= 1) return postToolUseOne(workspacePaths, input, opts);
  // A Codex patch names several files: every path is recorded first (reindexed = 0), then indexed while the deadline
  // allows. A path not reached stays in the batch, and Stop indexes it.
  const session = input.sessionId ?? `once:${randomUUID()}`;
  const stores = new Map<string, { paths: CodePlumbPaths; store: Store; config: CodePlumbConfig }>();
  const todo: { repo: string; rel: string; at: string }[] = [];
  try {
    const moveTo = new Map(input.moves ?? []);
    for (const filePath of files) {
      const c = classifyEdit(workspacePaths, filePath);
      if (c === undefined) continue;
      let h = stores.get(c.paths.repo);
      if (h === undefined) {
        h = {
          paths: c.paths,
          store: openStore(c.paths.dbPath, { overlayPath: c.paths.overlayPath, repo: c.paths.repo }),
          config: c.config,
        };
        stores.set(c.paths.repo, h);
      }
      // A moved file keeps its new path (same repo only), so Stop can tell a rename from a deletion.
      const target = moveTo.get(filePath);
      const moved = target === undefined ? undefined : classifyMove(workspacePaths, c.paths.repo, target);
      const at = recordEdit(h.store, session, c.rel, c.source, !c.source && !c.query && !c.deleted, moved);
      if (c.source || c.query) todo.push({ repo: c.paths.repo, rel: c.rel, at });
    }
    for (const t of todo) {
      if (opts.deadline !== undefined && Date.now() > opts.deadline) break;
      const h = stores.get(t.repo);
      if (h === undefined) continue;
      await indexRepo(h.paths, { layer: "working", files: [t.rel], store: h.store, deferAdapters: true });
      h.store.db
        .prepare(
          "UPDATE pending_files SET reindexed = 1 WHERE session_id = ? AND repo = ? AND path = ? AND created_at = ?",
        )
        .run(session, h.paths.repo, t.rel, t.at);
    }
    if (input.sessionId !== undefined) return PASS;
    const texts: string[] = [];
    for (const h of stores.values()) {
      const r = await settle(h.paths, h.store, session, h.config, opts);
      const text = formatCapped([...r.findings, ...r.teamFindings], 600);
      if (text !== "") texts.push(text);
    }
    for (const h of stores.values())
      h.store.db.prepare("DELETE FROM pending_files WHERE session_id = ?").run(session);
    return texts.length === 0 ? PASS : { kind: "context", text: texts.join("\n") };
  } finally {
    for (const h of stores.values()) h.store.close();
  }
}

/** The repo-relative path a patch moved a file to, when it lies in the repo `repo`; undefined otherwise. */
function classifyMove(workspacePaths: CodePlumbPaths, repo: string, target: string): string | undefined {
  const t = repoOfPath(
    workspacePaths,
    existingAncestor(path.isAbsolute(target) ? target : path.join(workspacePaths.root, target)),
  );
  return t?.repo === repo ? repoRelative(t.root, target) : undefined;
}

/** The repo, repo-relative path and kind of an edited file, or undefined when it is not one the hook records. */
function classifyEdit(
  workspacePaths: CodePlumbPaths,
  filePath: string,
):
  | {
      paths: CodePlumbPaths;
      rel: string;
      config: CodePlumbConfig;
      source: boolean;
      query: boolean;
      deleted: boolean;
    }
  | undefined {
  if (!fs.existsSync(workspacePaths.dbPath)) return undefined;
  // The edited file's repo is found from its path; only that repo's working layer is refreshed. A deleted file is
  // found through its nearest existing directory.
  const paths = repoOfPath(
    workspacePaths,
    existingAncestor(path.isAbsolute(filePath) ? filePath : path.join(workspacePaths.root, filePath)),
  );
  if (paths === undefined) return undefined;
  const rel = repoRelative(paths.root, filePath);
  if (rel === undefined) return undefined;
  const config = loadConfig(paths);
  const source = isIndexable(rel, config);
  // A query file of the recipe has no syntax tree, but the edges of the Go files that run it come from it.
  const query =
    !source &&
    isQueryFile(
      loadRecipe(paths.root, { layer: "working" }, { requireApproval: config.recipes.requireApproval })
        .recipe,
      rel,
    );
  // A deleted file of any kind is recorded: Stop's suppression check can see a deleted test file.
  const deleted = !source && !query && !fs.existsSync(path.join(paths.root, rel));
  if (!source && !query && !deleted && !MANIFEST_RE.test(rel) && !isRuleFile(rel)) return undefined;
  return { paths, rel, config, source, query, deleted };
}

async function postToolUseOne(
  workspacePaths: CodePlumbPaths,
  input: PostToolInput,
  opts: SettleOptions,
): Promise<HookResult> {
  const c = classifyEdit(workspacePaths, input.filePath);
  if (c === undefined) return PASS;
  const { paths, rel, config, source, query, deleted } = c;
  const store = openStore(paths.dbPath, { overlayPath: paths.overlayPath, repo: paths.repo });
  try {
    const session = input.sessionId ?? `once:${randomUUID()}`;
    const recorded = recordEdit(store, session, rel, source, !source && !query && !deleted);
    if (source || query) {
      await indexRepo(paths, { layer: "working", files: [rel], store, deferAdapters: true });
      // Only now is the file indexed: a trigger cut off before this line leaves reindexed = 0, and Stop indexes it.
      store.db
        .prepare(
          "UPDATE pending_files SET reindexed = 1 WHERE session_id = ? AND repo = ? AND path = ? AND created_at = ?",
        )
        .run(session, paths.repo, rel, recorded);
    }
    if (input.sessionId !== undefined) return PASS;
    const r = await settle(paths, store, session, config, opts);
    // A batch of one that could not finish is not left behind under its throwaway key.
    store.db.prepare("DELETE FROM pending_files WHERE session_id = ?").run(session);
    // Antigravity's PostToolUse output carries no context; the wrapper prints `{}` for it.
    const text = formatCappedWithNote([...r.findings, ...r.teamFindings], undefined, 600, settleNotes(r));
    return text === "" ? PASS : { kind: "context", text };
  } finally {
    store.close();
  }
}

/** Fixed text (no repo-written text) for what a settle could not do: lines for the end of the note. */
export function settleNotes(r: {
  rulesUnreadable?: boolean;
  remaining: number;
  baseNotCompared?: number;
}): string[] {
  const notes: string[] = [];
  if (r.rulesUnreadable === true)
    notes.push("CodePlumb: .codeplumb/rules.json cannot be read, so its rules were not applied this turn.");
  if (r.baseNotCompared !== undefined && r.baseNotCompared > 0)
    notes.push(
      `CodePlumb: ${r.baseNotCompared} file${r.baseNotCompared === 1 ? " was" : "s were"} not compared with the base branch this turn (git could not read ${r.baseNotCompared === 1 ? "its base copy" : "their base copies"} in time).`,
    );
  if (r.remaining > 0)
    notes.push(
      `CodePlumb: ${r.remaining} edited file${r.remaining === 1 ? " was" : "s were"} not checked this turn (out of time or the index was busy); the next turn-end check covers ${r.remaining === 1 ? "it" : "them"}.`,
    );
  return notes;
}

/**
 * Stop (spec section 14): the turn's batch of edits has settled. Re-indexes the batch when it touched a manifest,
 * checks the changed functions for duplicates and the added imports for undeclared packages, double-checks each
 * finding against disk, removes each file from the batch once it is checked and returns the Stop hook's stdout JSON,
 * or undefined when there is nothing to say. Files it had no time for stay in the batch for the next Stop.
 */
export async function settleBatch(
  paths: CodePlumbPaths,
  input: StopInput,
  opts: SettleOptions = {},
): Promise<HookResult> {
  const agy = input.host === "antigravity";
  if (agy && input.continuationActive) return PASS;
  if (!fs.existsSync(paths.dbPath)) return PASS;
  const open = (p: CodePlumbPaths) => openStore(p.dbPath, { overlayPath: p.overlayPath, repo: p.repo });
  // A batch can hold edits of several repos of the workspace; each repo's files are settled against that repo.
  const first = open(paths);
  let repos: string[];
  try {
    repos = (
      first.db
        .prepare("SELECT DISTINCT repo FROM pending_files WHERE session_id = ? ORDER BY repo")
        .all(input.sessionId) as { repo: string }[]
    )
      .map((r) => r.repo)
      .filter((r) => paths.workspace.repos.some((m) => m.name === r));
  } finally {
    first.close();
  }
  const findings: Finding[] = [];
  const teamFindings: Finding[] = [];
  // The one catch log of a workspace covers every repo of it, so each entry says which repo it is from.
  const findingRepo = new Map<Finding, string>();
  let cycleCount = 0;
  let teamLine: { line: string; n: number; path: string } | undefined;
  let recipeSite: UncoveredSite | undefined;
  let settled = 0;
  let remaining = 0;
  let rulesUnreadable = false;
  let baseNotCompared = 0;
  const lintAsks: LintAsk[] = [];
  const checked: CatchCheckedFile[] = [];
  const sizeNotRun: CatchNotRun[] = [];
  const stillCaught: Finding[] = [];
  const openCatches = openChangedCodeCatches(paths.logsDir, input.sessionId, opts.now);
  let teamSpentMs = 0;
  for (const repo of repos) {
    const p = pathsForRepo(paths, repo);
    const store = open(p);
    try {
      const config = loadConfig(p);
      const r = await settle(p, store, input.sessionId, config, {
        ...opts,
        maxFiles: (opts.maxFiles ?? Number.POSITIVE_INFINITY) - settled,
        openCatches,
      });
      stillCaught.push(...(r.stillCaught ?? []));
      // Required in CI (spec section 14): marked from this repo's base rules.json, before the lines are printed.
      markRequired(r.findings, r.baseRules?.());
      const inRepo = paths.workspace.file === null ? {} : { repo };
      if (inRepo.repo !== undefined) {
        for (const f of [...r.findings, ...r.teamFindings, ...(r.stillCaught ?? [])])
          findingRepo.set(f, repo);
      }
      // At most 3 new-cycle findings per turn, across the repos of the workspace.
      findings.push(...r.findings.filter((f) => f.kind !== "cycle" || cycleCount++ < MAX_CYCLE_FINDINGS));
      teamFindings.push(...r.teamFindings);
      recipeSite ??= r.recipeSite;
      settled += r.settled;
      remaining += r.remaining;
      rulesUnreadable ||= r.rulesUnreadable === true;
      baseNotCompared += r.baseNotCompared ?? 0;
      checked.push(...r.files.map((file) => ({ path: file, ...inRepo })));
      for (const f of r.sizeNotRun ?? []) sizeNotRun.push({ check: "size", path: f, ...inRepo });
      sizeNotRun.push(...(r.notRun ?? []).map((n) => ({ ...n, ...inRepo })));
      // Spec section 14, "Lint at Stop": the settled files a lint rule covers and no receipt speaks for.
      const unlinted = timed("lintRequest", () =>
        lintWanted(p, r.files, {
          ...(opts.env === undefined ? {} : { env: opts.env }),
          ...(opts.deadline === undefined ? {} : { deadline: opts.deadline }),
          ...(opts.now === undefined ? {} : { now: opts.now }),
          ...(opts.log === undefined ? {} : { log: opts.log }),
        }),
      );
      if (unlinted.length > 0)
        lintAsks.push({ ...(repo === paths.repo ? {} : { dir: p.root }), files: unlinted });
      // A settled file a judgment rule covers waits for its review, even when this Stop sends the agent back for
      // something else (spec section 14).
      try {
        trackReviewFiles(p, input.sessionId, r.files, r.judgment);
      } catch (err) {
        opts.log?.(`rule review: files not tracked: ${err instanceof Error ? err.message : String(err)}`);
      }
      // The team line (spec section 14): from the files this Stop settled. One 300 ms budget serves every repo of the
      // workspace, and no lookup starts when the hook's deadline has passed or the budget is spent.
      if (r.files.length > 0) {
        const clock = opts.now ?? Date.now;
        const left = Math.min(
          TEAM_LINE_BUDGET_MS - teamSpentMs,
          opts.deadline === undefined ? Number.POSITIVE_INFINITY : opts.deadline - clock(),
        );
        if (left <= 0) continue;
        const t0 = clock();
        const t = timed("teamLine", () =>
          teamLineForRepo(p, config, store, r.files, {
            budgetMs: left,
            ...(opts.now === undefined ? {} : { now: opts.now }),
          }),
        );
        teamSpentMs += clock() - t0;
        // One line for the whole workspace: the file with the most change sets, the first by path on a tie (then the
        // first repo); its path is relative to that repo.
        if (
          t.line !== undefined &&
          t.n !== undefined &&
          t.path !== undefined &&
          (teamLine === undefined || t.n > teamLine.n || (t.n === teamLine.n && t.path < teamLine.path))
        )
          teamLine = { line: t.line, n: t.n, path: t.path };
      }
    } finally {
      store.close();
    }
  }
  // Team findings come after every other finding, so the cap drops them first; the recipe line (once per turn) and
  // then the team line come last of all.
  const all = [...findings, ...teamFindings];
  // The catch log (spec section 14, #234): marks earlier catches of the re-checked files fixed, records the new ones.
  // The catches found again are only logged (they stay open): they are not printed and send nothing back.
  timed("catchLog", () =>
    logCatches(
      paths.logsDir,
      input.sessionId,
      [...all, ...stillCaught],
      checked,
      opts.now?.(),
      sizeNotRun,
      (f) => findingRepo.get(f),
    ),
  );
  const text = formatCappedWithNote(
    all,
    [recipeSite === undefined ? undefined : formatRecipeLine(recipeSite), teamLine?.line],
    600,
    settleNotes({ rulesUnreadable, remaining, baseNotCompared }),
  );
  // The turn-end check (spec section 14): a boundary crossing, a new import cycle, a new duplicate, a suppression or a forbidden line sends the agent
  // back (the wrapper caps it at 2 per turn); an undeclared import, the recipe line and the team line stay context.
  // `settle` has already left out the findings of a check set to `off` in rules.json.
  const blocking = all.filter(
    (f) =>
      f.kind === "crossing" ||
      f.kind === "cycle" ||
      f.kind === "duplicate" ||
      f.kind === "suppression" ||
      f.kind === "forbid",
  );
  const elsewhere = lintAsks.some((a) => a.dir !== undefined);
  const asked = lintRequest(
    elsewhere ? lintAsks.map((a) => ({ dir: a.dir ?? paths.root, files: a.files })) : lintAsks,
    opts.log,
  );
  if (text !== "" && blocking.length > 0) {
    const required = blocking.filter((f) => f.requiredInCi === true).length;
    return {
      kind: "reprompt",
      text: `CodePlumb turn-end check found ${blocking.length} issue(s). Fix them or say why they are intended:\n${text}${asked === "" ? "" : `\n${asked}`}`,
      ...(required > 0 ? { required } : {}),
    };
  }
  // The lint request comes after the checks' findings and before the review, which keeps its files for the next Stop.
  if (asked !== "") return { kind: "reprompt", text: text === "" ? asked : `${asked}\n${text}` };
  // The rule review (spec section 14): only when every check passed, the whole batch was settled and there is time
  // left. It never calls a model: it asks the agent to have the diff reviewed. The wrapper's cap counts it.
  if (remaining === 0 && hasReviewWork(paths, input.sessionId)) {
    let ask: string | undefined;
    try {
      ask = reviewStep(paths, input.sessionId, {
        host: input.host,
        ...(opts.deadline === undefined ? {} : { deadline: opts.deadline }),
        ...(opts.now === undefined ? {} : { now: opts.now }),
        ...(opts.log === undefined ? {} : { log: opts.log }),
      });
    } catch (err) {
      opts.log?.(`rule review failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (ask !== undefined) return { kind: "reprompt", text: text === "" ? ask : `${ask}\n${text}` };
  }
  return text === "" ? PASS : { kind: "context", text };
}

/**
 * Adds `rel` to the session's batch and returns the row's `created_at`. The first baseline wins; a later edit of the
 * same file moves `created_at` (so a settle that read the row before that edit does not delete it) and sets
 * `reindexed` back to 0 until that edit's own index finishes.
 */
export function recordEdit(
  store: Store,
  session: string,
  rel: string,
  source: boolean,
  manifest: boolean = !source,
  movedTo?: string,
): string {
  const baseline: Record<string, string | number> = source
    ? {
        ...Object.fromEntries(
          store.effectiveSymbols({ fileId: fileId(store.repo(), rel) }).map((s) => [s.id, s.exactHash]),
        ),
        [IMPORTS_KEY]: importsOf(store, rel),
        ...turnStartLines(store, rel),
      }
    : {};
  const at = stamp();
  store.db
    .prepare(
      `INSERT INTO pending_files(session_id, repo, path, baseline, created_at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(session_id, repo, path) DO UPDATE SET created_at = excluded.created_at, reindexed = 0`,
    )
    .run(session, store.repo(), rel, JSON.stringify(baseline), at);
  if (movedTo !== undefined) {
    const row = store.db
      .prepare("SELECT baseline FROM pending_files WHERE session_id = ? AND repo = ? AND path = ?")
      .get(session, store.repo(), rel) as { baseline: string } | undefined;
    store.db
      .prepare("UPDATE pending_files SET baseline = ? WHERE session_id = ? AND repo = ? AND path = ?")
      .run(withMovedTo(row?.baseline, movedTo), session, store.repo(), rel);
  }
  // A manifest edit changes how every file of the batch resolves: all of them are re-indexed again at Stop.
  if (manifest) {
    store.db
      .prepare("UPDATE pending_files SET reindexed = 0 WHERE session_id = ? AND repo = ?")
      .run(session, store.repo());
  }
  return at;
}

/**
 * `{ lines }` for a batch row's baseline: the file's line count in the index before this edit is indexed (so the count
 * at the start of the turn), 0 for a file the index does not have yet (created this turn), nothing when the index has
 * the file without a count (the size check then compares with the base only, as it always did).
 */
function turnStartLines(store: Store, rel: string): { [LINES_KEY]?: number } {
  const f = store.effectiveFile(fileId(store.repo(), rel));
  if (f === undefined) return { [LINES_KEY]: 0 };
  return f.lines === undefined ? {} : { [LINES_KEY]: f.lines };
}

/** A batch row's baseline text with the path the file was moved to under `MOVED_TO_KEY` (other entries kept). */
function withMovedTo(baseline: string | undefined, movedTo: string): string {
  let base: Record<string, unknown> = {};
  try {
    const j = JSON.parse(baseline ?? "{}") as unknown;
    if (j !== null && typeof j === "object" && !Array.isArray(j)) base = j as Record<string, unknown>;
  } catch {
    // an unreadable baseline starts again
  }
  return JSON.stringify({ ...base, [MOVED_TO_KEY]: movedTo });
}

/** The files `rel` imports, as one stable string: what a comment-only edit cannot change. */
function importsOf(store: Store, rel: string): string {
  return JSON.stringify(
    store
      .effectiveEdges({ src: fileId(store.repo(), rel), kind: ["imports"] })
      .map((e) => e.dst)
      .sort(),
  );
}

/** True when the file's functions (by exact hash) and imports are what the batch's first edit found. */
function sameCode(
  store: Store,
  rel: string,
  baseline: Record<string, string>,
  importsBefore: string | undefined,
): boolean {
  if (importsBefore === undefined || importsBefore !== importsOf(store, rel)) return false;
  const now = store.effectiveSymbols({ fileId: fileId(store.repo(), rel) });
  if (now.length !== Object.keys(baseline).length) return false;
  return now.every((s) => baseline[s.id] === s.exactHash);
}

/** The imports a batch row's baseline recorded at the first edit, or undefined when it recorded none. */
function parseBaselineImports(text: string): string | undefined {
  try {
    const v = (JSON.parse(text) as Record<string, unknown> | null)?.[IMPORTS_KEY];
    return typeof v === "string" ? v : undefined;
  } catch {
    return undefined;
  }
}

/** The line count a batch row's baseline recorded at the first edit, or undefined when it recorded none. */
function parseBaselineLines(text: string): number | undefined {
  try {
    const v = (JSON.parse(text) as Record<string, unknown> | null)?.[LINES_KEY];
    return typeof v === "number" && Number.isInteger(v) && v >= 0 ? v : undefined;
  } catch {
    return undefined;
  }
}

/** The symbol hashes of a batch row's baseline text; `{}` when it is not valid. The move marker is not included. */
function parseBaseline(text: string): Record<string, string> {
  try {
    const j = JSON.parse(text) as unknown;
    if (j === null || typeof j !== "object" || Array.isArray(j)) return {};
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(j))
      if (k !== MOVED_TO_KEY && k !== IMPORTS_KEY && k !== LINES_KEY && typeof v === "string") out[k] = v;
    return out;
  } catch {
    return {};
  }
}

/** The path a batch row's baseline says the file was moved to, if any. */
function parseBaselineMove(text: string): string | undefined {
  try {
    const j = JSON.parse(text) as Record<string, unknown> | null;
    const to = j?.[MOVED_TO_KEY];
    return typeof to === "string" && to !== "" ? to : undefined;
  } catch {
    return undefined;
  }
}

/** ISO time with a per-process counter, so two edits in the same millisecond still get different stamps. */
let stampSeq = 0;
function stamp(): string {
  stampSeq = (stampSeq + 1) % 1_000_000;
  return `${new Date().toISOString()}#${process.pid}.${String(stampSeq).padStart(6, "0")}`;
}

export interface SettleOptions {
  /** Epoch ms after which no further file is started (the rest stays in the batch). Default: no deadline. */
  deadline?: number;
  /** How long to wait for the store's write lock before giving up (fail open). Default 200 ms. */
  lockWaitMs?: number;
  /** At most this many source files per settle (the rest stays in the batch). Default: no cap. */
  maxFiles?: number;
  /** The session's open duplicate and boundary catches, checked again when the batch holds one of their files. */
  openCatches?: readonly CatchEntry[];
  /** Test seam: runs right after the batch rows are read. */
  afterRead?: () => void;
  /** Test seam: the clock compared with `deadline`. Default `Date.now`. */
  now?: () => number;
  /** Where the lint request looks for linters; `process.env` when absent. */
  env?: NodeJS.ProcessEnv;
  /** One line for the hook log (the entry point writes it): what the settle could not do, and why. */
  log?: (message: string) => void;
}

export interface SettleResult {
  findings: Finding[];
  /** Crossings of the team's groups (spec section 14): printed after every other finding. */
  teamFindings: Finding[];
  /** Files checked and removed from the batch. */
  settled: number;
  /** The source files among them, in path order: what the turn edited, for the team line. */
  files: string[];
  /** The files of `files` whose functions and imports are as the first edit of the batch found them (a comment-only edit). */
  untouched?: string[];
  /** The first file of the batch (path order) that gained a probe site no approved rule covers (spec section 14). */
  recipeSite?: UncoveredSite;
  /** Findings of open catches that are still there (`openCatches`): for the catch log only. */
  stillCaught?: Finding[];
  /** Files left in the batch: out of time, or the write lock was busy. */
  remaining: number;
  /** Files not compared with the base branch because git could not read their base copy quickly enough. */
  baseNotCompared?: number;
  /** The files whose size check did not run this turn (check off, rules unreadable, base unreadable) or was held back (the file did not grow): an earlier size catch of them stays open. */
  sizeNotRun?: string[];
  /** Other checks that did not evaluate a file because a base copy could not be read: an earlier catch of the pair stays open. */
  notRun?: { check: string; path: string }[];
  /** `.codeplumb/rules.json` exists but cannot be read or is invalid, so none of its rules were applied. */
  rulesUnreadable?: boolean;
  /** The base copy of rules.json the batch's suppression lookup read (read once): what `markRequired` uses. */
  baseRules?: () => Rules | undefined;
  /** The judgment rules of rules.json (the rule review tracks the settled files they cover). */
  judgment?: JudgmentRule[];
}

/**
 * The end-of-batch pipeline shared by Stop and a batch of one (spec section 14).
 *
 * 1. Rows older than 24 h are pruned first, before any other work.
 * 2. Every step takes the store's write lock with a short wait (`lockWaitMs`); when another settle or index holds it,
 *    the step is skipped and its files stay in the batch (fail open).
 * 3. If the batch touched a manifest (package.json, tsconfig, pnpm-workspace.yaml), its source files are re-indexed
 *    together, which re-reads the workspaces from disk; otherwise only the source files that are gone from disk are
 *    (PostToolUse already indexed the others).
 * 4. Each source file is checked, then its row is deleted in the same transaction, by the (path, created_at) that was
 *    read, so a file edited again meanwhile stays in the batch. No file is started after `deadline`.
 * Findings are per file in path order: duplicates (lowest in the file first), then imports, then group-boundary crossings.
 * The crossings of team groups (`teamFindings`) are kept apart, so the caller can print them after everything else.
 */
export async function settle(
  paths: CodePlumbPaths,
  store: Store,
  session: string,
  config: CodePlumbConfig,
  opts: SettleOptions = {},
): Promise<SettleResult> {
  const deadline = opts.deadline ?? Number.POSITIVE_INFINITY;
  const now = opts.now ?? Date.now;
  // A step is started only if the longest step so far would still end before the deadline.
  let longest = 0;
  const late = (): boolean => now() + longest > deadline;
  const step = async (fn: () => Promise<void>): Promise<boolean> => {
    const t0 = Date.now();
    const ok = await locked(store, lockWait, fn);
    longest = Math.max(longest, Date.now() - t0);
    return ok;
  };
  const lockWait = opts.lockWaitMs ?? 200;
  const out: SettleResult = { findings: [], teamFindings: [], settled: 0, files: [], remaining: 0 };
  const cutoff = new Date(Date.now() - PENDING_TTL_MS).toISOString();
  await locked(store, lockWait, async () => {
    store.db.prepare("DELETE FROM pending_files WHERE created_at < ?").run(cutoff);
  });

  const rows = store.db
    .prepare(
      "SELECT path, baseline, created_at, reindexed FROM pending_files WHERE session_id = ? AND repo = ? ORDER BY path",
    )
    .all(session, store.repo()) as {
    path: string;
    baseline: string;
    created_at: string;
    reindexed: number;
  }[];
  if (rows.length === 0) return out;
  opts.afterRead?.();
  const del = store.db.prepare(
    "DELETE FROM pending_files WHERE session_id = ? AND repo = ? AND path = ? AND created_at = ?",
  );
  const loaded = loadRules(paths.root);
  const checks = loaded.rules.checks;
  out.judgment = loaded.rules.judgment;
  if (loaded.errors.length > 0) {
    out.rulesUnreadable = true;
    opts.log?.(
      `rules file cannot be read, its rules were not applied: ${cleanUntrustedText(loaded.errors.join("; "), 300)}`,
    );
  }
  // A file a patch moved is not a deleted one: the lookup is told where each moved file went.
  const moves = new Map<string, string>();
  for (const r of rows) {
    const to = parseBaselineMove(r.baseline);
    if (to !== undefined) moves.set(r.path, to);
  }
  const supp = suppressionFindings(paths.root, config, moves);
  out.baseRules = supp.baseRules;
  const sources = rows.filter((r) => isIndexable(r.path, config));
  // A file a patch moved is compared with HEAD's copy at its old path: the same single batched read.
  const headPathOf = (p: string): string => supp.baseOf?.(p) ?? p;
  // The size check's turn-start line count of a file: from its own row, or for a moved file from the row of its old path
  // (the new path had no copy in the index). Undefined: not recorded, the check then compares with the base only.
  const turnStartLinesOf = (r: { path: string; baseline: string }): number | undefined => {
    const old = headPathOf(r.path);
    if (old === r.path) return parseBaselineLines(r.baseline);
    const from = rows.find((x) => x.path === old);
    return from === undefined ? undefined : parseBaselineLines(from.baseline);
  };
  // The git reads of the whole batch in two calls (base copies for the suppression check, HEAD copies for the import
  // check) instead of one spawn per file; a file git did not answer is read one by one as before.
  timed("gitBlobs", () => supp.prefetch?.(rows.map((r) => r.path)));
  supp.changeSet?.(rows.map((r) => r.path));
  const headText = timed("gitBlobs", () =>
    readBlobs(
      paths.root,
      sources.map((r) => `HEAD:${headPathOf(r.path)}`),
    ),
  );
  const recipe = loadRecipe(
    paths.root,
    { layer: "working" },
    { requireApproval: config.recipes.requireApproval },
  ).recipe;
  const queries = rows.filter((r) => !isIndexable(r.path, config) && isQueryFile(recipe, r.path));
  const manifests = rows.filter((r) => !isIndexable(r.path, config) && !isQueryFile(recipe, r.path));
  out.remaining = rows.length;

  // Re-index step, in chunks that each commit, so a batch too large for one Stop still makes progress.
  const gone = (r: { path: string }): boolean => !fs.existsSync(path.join(paths.root, r.path));
  // Not indexed since its last edit (a trigger cut off before its index, or a manifest edited since), or gone.
  const todo = [...sources, ...queries].filter((r) => r.reindexed === 0 || gone(r));
  const mark = store.db.prepare(
    "UPDATE pending_files SET reindexed = 1 WHERE session_id = ? AND repo = ? AND path = ? AND created_at = ?",
  );
  for (let i = 0; i < todo.length; i += REINDEX_CHUNK) {
    if (late()) return out;
    const chunk = todo.slice(i, i + REINDEX_CHUNK);
    const ok = await step(async () => {
      await timed("reindex", () =>
        indexRepo(paths, { layer: "working", files: chunk.map((r) => r.path), store, deferAdapters: true }),
      );
      for (const r of chunk) mark.run(session, store.repo(), r.path, r.created_at);
    });
    if (!ok) return out;
  }
  if (queries.length > 0) {
    if (late()) return out;
    // A query file has nothing to check once its Go files are re-indexed: its row leaves the batch.
    const ok = await step(async () => {
      for (const q of queries) del.run(session, store.repo(), q.path, q.created_at);
    });
    if (!ok) return out;
    for (const q of queries) out.findings.push(...supp(q.path));
    out.settled += queries.length;
    out.remaining -= queries.length;
  }
  if (manifests.length > 0) {
    if (late()) return out;
    // The suppression check is per file: a file not reached before the deadline stays in the batch for the next Stop.
    const taken: typeof manifests = [];
    for (const m of manifests) {
      if (late()) break;
      out.findings.push(...supp(m.path));
      taken.push(m);
    }
    const ok = await step(async () => {
      if (todo.length === 0 && taken.some((m) => MANIFEST_RE.test(m.path)))
        await indexRepo(paths, { layer: "working", files: [], store }); // workspaces from disk
      for (const m of taken) del.run(session, store.repo(), m.path, m.created_at);
    });
    if (!ok) return out;
    out.settled += taken.length;
    out.remaining -= taken.length;
  }

  const ctx = timed("context", () =>
    checkContext(paths, store, config, checks, supp, loaded.rules, opts.log),
  );
  try {
    for (const r of sources) {
      if (
        late() ||
        out.settled - manifests.length - queries.length >= (opts.maxFiles ?? Number.POSITIVE_INFINITY)
      )
        break;
      let found: Finding[] = [];
      let foundTeam: Finding[] = [];
      const ok = await step(async () => {
        const baseline = parseBaseline(r.baseline);
        const startLines = turnStartLinesOf(r);
        let sizeNotRun: boolean | undefined;
        let notRun: string[] | undefined;
        ({ found, foundTeam, sizeNotRun, notRun } = await timed("checkFile", () =>
          checkFile(ctx, r.path, baseline, {
            ...(headText.has(`HEAD:${headPathOf(r.path)}`)
              ? { before: { text: headText.get(`HEAD:${headPathOf(r.path)}`) } }
              : {}),
            importsBefore: parseBaselineImports(r.baseline),
            ...(startLines === undefined ? {} : { turnStartLines: startLines }),
          }),
        ));
        // Rules that cannot be read leave every check that takes its switch or its rules from the file unevaluated.
        const skipped = loaded.errors.length > 0 ? RULES_FILE_CHECKS : [];
        for (const check of [...(notRun ?? []), ...skipped]) {
          out.notRun ??= [];
          out.notRun.push({ check, path: r.path });
        }
        if (sizeNotRun === true) {
          out.sizeNotRun ??= [];
          out.sizeNotRun.push(r.path);
        }
        del.run(session, store.repo(), r.path, r.created_at);
      });
      if (!ok) break;
      out.findings.push(...found);
      out.teamFindings.push(...foundTeam);
      out.files.push(r.path);
      // A comment-only edit leaves every function and import as it was: the file is still settled (team line), and the
      // checks that read its text (forbid, suppression, size, imports) evaluated it as usual. The checks that look only
      // at changed functions or edges (duplicate, boundary, cycle) had nothing to look at, so they are not run for it:
      // an earlier catch of theirs stays open and none is added.
      if (sameCode(store, r.path, parseBaseline(r.baseline), parseBaselineImports(r.baseline))) {
        out.untouched ??= [];
        out.untouched.push(r.path);
        out.notRun ??= [];
        for (const check of CHANGED_CODE_CHECKS) out.notRun.push({ check, path: r.path });
      }
      if (out.recipeSite === undefined && !late()) {
        const site = timed("recipeSite", () => uncoveredSiteGained(store, r.path));
        if (site !== undefined) out.recipeSite = site;
      }
      out.settled++;
      out.remaining--;
    }
    if (opts.openCatches !== undefined)
      await timed("recheck", () =>
        recheckCatches(ctx, opts.openCatches ?? [], out, loaded.errors.length > 0, late, opts.log),
      );
    // New import cycles (spec section 14): from the files this settle checked, after the loop so that the whole batch is
    // in the working layer. Read-only; fails open.
    if (checks.cycles === "off") {
      out.notRun ??= [];
      for (const f of out.files) out.notRun.push({ check: "cycle", path: f });
    }
    if (checks.cycles !== "off" && out.files.length > 0) {
      const repo = store.repo();
      for (const files of timed("cycles", () =>
        newCyclePaths(
          store,
          out.files.map((p) => fileId(repo, p)),
        ),
      ))
        out.findings.push({ kind: "cycle", files } satisfies CycleFinding);
    }
  } finally {
    closeContext(ctx);
    const notCompared = supp.notCompared?.() ?? 0;
    if (notCompared > 0) out.baseNotCompared = notCompared;
  }
  return out;
}

/**
 * The duplicate and boundary checks look only at the functions and edges a turn changed, so an edit elsewhere in a
 * file would close its catch. Each open one whose path or member is in this batch is run again on the catch's file,
 * with all its functions treated as changed; what is still there goes to `out.stillCaught`. A check that cannot run
 * (switched off, rules unreadable, file unreadable, out of time or over the cap) marks the catch's files as not run.
 */
async function recheckCatches(
  ctx: CheckContext,
  open: readonly CatchEntry[],
  out: SettleResult,
  rulesUnreadable: boolean,
  late: () => boolean,
  log: SettleOptions["log"],
): Promise<void> {
  const inBatch = new Set(out.files);
  const repo = ctx.store.repo();
  // The one log of a workspace holds every repo's catches: a path means a file of the catch's own repo only.
  const own = open.filter((e) => e.repo === undefined || e.repo === repo);
  const touched = own.filter((e) => [e.path, ...(e.members ?? [])].some((p) => inBatch.has(p)));
  const done = new Map<string, boolean>();
  let runs = 0;
  for (const e of touched) {
    const id = `${e.check}\0${e.path}`;
    let ran = done.get(id);
    if (ran === undefined) {
      const off = e.check === "duplicate" ? ctx.checks.duplicates : ctx.checks.crossings;
      // Each of the catch's files must be readable or gone (ENOTDIR: its folder became a file). Its own file counts
      // as gone only when this batch saw it go: the same path can be missing in another repo of the workspace.
      const canEvaluate = (p: string): boolean => {
        try {
          fs.accessSync(path.join(ctx.paths.root, p), fs.constants.R_OK);
          return true;
        } catch (err) {
          const code = (err as NodeJS.ErrnoException).code;
          return (code === "ENOENT" || code === "ENOTDIR") && (p !== e.path || inBatch.has(p));
        }
      };
      ran =
        !rulesUnreadable &&
        off !== "off" &&
        runs < MAX_CATCH_RECHECKS &&
        !late() &&
        [e.path, ...(e.members ?? [])].every(canEvaluate);
      if (ran) {
        runs++;
        // A failed re-check must not lose the Stop's findings.
        try {
          const changed = changedSymbols(
            ctx.store.effectiveSymbols({ fileId: fileId(repo, e.path) }),
            new Map(),
          );
          const found: Finding[] = [];
          if (e.check === "duplicate")
            found.push(...(await duplicateFindings(ctx.store, changed, ctx.config, ctx.check, true)));
          else {
            const opts = { allEdges: true };
            const local = ctx.groups.local ? { groups: ctx.groups.local } : {};
            found.push(...crossingFindings(ctx.store, changed, [e.path], { ...local, ...opts }));
            if (ctx.groups.team.length > 0)
              found.push(
                ...crossingFindings(ctx.store, changed, [e.path], { groups: ctx.groups.team, ...opts }),
              );
          }
          out.stillCaught ??= [];
          out.stillCaught.push(...found.filter((f) => ctx.check(f) && isCaught(f, own)));
        } catch (err) {
          ran = false;
          log?.(`catch re-check failed: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
      done.set(id, ran);
    }
    if (!ran) {
      out.notRun ??= [];
      for (const p of [e.path, ...(e.members ?? [])]) out.notRun.push({ check: e.check, path: p });
    }
  }
}

/** The catch-log checks whose switch or rules come from `.codeplumb/rules.json` of the working copy. */
const RULES_FILE_CHECKS = ["duplicate", "boundary", "cycle", "forbid"];
/** The catch-log checks that look only at the functions and import edges a file changed since the turn began. */
const CHANGED_CODE_CHECKS = ["duplicate", "boundary", "cycle"];

/** What `checkFile` needs: one per settle (or per `codeplumb check` run), built once so the base is resolved once. */
export interface CheckContext {
  paths: CodePlumbPaths;
  store: Store;
  config: CodePlumbConfig;
  /** Rule switches of rules.json (`off` checks find nothing). */
  checks: ReturnType<typeof loadRules>["rules"]["checks"];
  /** The disk double-check of the findings. */
  check: (f: Finding) => boolean;
  groups: { local?: Group[]; team: Group[]; required?: boolean };
  /** Report every boundary crossing of a changed function, not only the edges the main layer lacks (`codeplumb check`). */
  allEdges?: boolean;
  /** Per-file suppression lookup against the base branch. */
  supp: SuppressionLookup;
  /** The forbid rules of rules.json and the one lazy regex runner of this run; close it with `closeContext`. */
  forbid: { rules: ForbidRule[]; runner: ForbidRunner };
  /** The size check's limits; undefined while `checks.size` is `off` (the default). */
  size?: SizeLimits;
}

/** Ends the run a `CheckContext` was made for (stops the forbid regex worker, if one was started). */
export function closeContext(ctx: CheckContext): void {
  ctx.forbid.runner.close();
}

export function checkContext(
  paths: CodePlumbPaths,
  store: Store,
  config: CodePlumbConfig,
  checks: CheckContext["checks"],
  supp: CheckContext["supp"],
  rules?: Rules,
  log?: (message: string) => void,
  /** The startup allowance of `pattern` forbid rules; a hook takes the default. */
  patternStartupMs?: number,
): CheckContext {
  return {
    paths,
    store,
    config,
    checks,
    supp,
    check: diskCheck(paths.root, store, config),
    groups: withRulesGroups(boundaryGroups(paths, store), paths, store, rules),
    forbid: {
      rules: (rules ?? loadRules(paths.root).rules).forbid,
      runner: new ForbidRunner(log, undefined, undefined, patternStartupMs),
    },
    ...sizeLimitsOf(rules ?? loadRules(paths.root).rules),
  };
}

/** `{ size }` while the size check is on (`checks.size: warn`), else nothing: a repository that did not ask sees no change. */
function sizeLimitsOf(rules: Rules): { size?: SizeLimits } {
  return rules.checks.size === "warn" ? { size: rules.size ?? DEFAULT_SIZE_LIMITS } : {};
}

/**
 * The per-file checks of the turn-end pipeline (spec section 14), for a source file that is already indexed into the
 * working layer: duplicates of the functions that differ from `baseline` (symbol id to exact hash), added imports,
 * boundary crossings (local, then team) and suppressions. `before` is the text of the file the imports are compared
 * with (undefined: the file is new); when the key is absent it is read from `HEAD`. Shared by `settle` and
 * `codeplumb check`; it touches no batch row and no lock.
 */
export async function checkFile(
  ctx: CheckContext,
  rel: string,
  baseline: Record<string, string>,
  opts: {
    before?: { text: string | undefined };
    /** The path `before` was read at, when the file was renamed (default: `rel`). */
    beforePath?: string;
    importsBefore?: string | undefined;
    /** The file's line count when the turn began (0: created this turn): a size finding needs the file to be longer now. Absent: not known. */
    turnStartLines?: number;
  } = {},
): Promise<{ found: Finding[]; foundTeam: Finding[]; sizeNotRun?: boolean; notRun?: string[] }> {
  const { paths, store, config, checks, check, groups, supp } = ctx;
  const edges = ctx.allEdges === true ? { allEdges: true } : {};
  const found: Finding[] = [];
  const foundTeam: Finding[] = [];
  let sizeNotRun = false;
  // Checks that could not compare the file with a copy that exists but could not be read (not the same as a new file).
  const notRun: string[] = [];
  const current = timed("cf.symbols", () => store.effectiveSymbols({ fileId: fileId(store.repo(), rel) }));
  const changed = changedSymbols(current, new Map(Object.entries(baseline)));
  // A file whose imports are what they were when the batch began adds no import edge: a comment-only edit logs no
  // crossing, whether or not an earlier crossing of the file is still unresolved. The first edit of a batch records them.
  const edgeFiles =
    opts.importsBefore !== undefined && opts.importsBefore === importsOf(store, rel) ? [] : [rel];
  if (checks.duplicates !== "off")
    found.push(...(await timed("cf.duplicates", () => duplicateFindings(store, changed, config, check))));
  else notRun.push("duplicate");
  let text: string | undefined;
  try {
    text = fs.readFileSync(path.join(paths.root, rel), "utf8");
  } catch (err) {
    text = undefined;
    // A file that is gone is not an unreadable one: its checks have nothing left to find. Any other failure is.
    if ((err as NodeJS.ErrnoException).code !== "ENOENT")
      notRun.push("forbid", "import", "size", "suppression");
  }
  if (text !== undefined) {
    let beforeText: string | undefined;
    let beforeUnreadable = false;
    if (opts.before !== undefined) beforeText = opts.before.text;
    else {
      // A file the patch moved is compared with its old copy (the same one git call, at the old path).
      const old = supp.baseOf?.(rel) ?? rel;
      const head = git(paths.root, ["show", `HEAD:${old}`]);
      beforeText = head.ok ? head.out.toString("utf8") : undefined;
      // `git show` fails the same way for an absent path and for a copy it cannot read: HEAD's tree says which.
      if (!head.ok) {
        const listed = git(paths.root, ["--literal-pathspecs", "ls-tree", "-z", "HEAD", "--", old]);
        beforeUnreadable = listed.ok && listed.out.length > 0;
      }
    }
    // Forbid rules (spec section 14): a matching line the file did not have at HEAD. `checks.forbid: off` finds nothing.
    if (beforeUnreadable) notRun.push("forbid", "import");
    // A check that is off, or has no rule to apply, did not evaluate the file: an earlier forbid catch stays open.
    if (checks.forbid === "off" || ctx.forbid.rules.length === 0) notRun.push("forbid");
    if (checks.forbid !== "off" && ctx.forbid.rules.length > 0 && !beforeUnreadable)
      found.push(
        ...timed("cf.forbid", () =>
          forbidFindings(
            ctx.forbid.runner,
            ctx.forbid.rules,
            rel,
            text,
            beforeText,
            opts.beforePath ?? supp.baseOf?.(rel),
          ).map((h): ForbidFinding => ({ kind: "forbid", ...h })),
        ),
      );
    // Size (spec section 14): a source file over the limit that this change made larger. Not a test file or a generated one.
    // `sizeNotRun`: the check did not evaluate the file (off, no or unreadable base) or held its finding back because the
    // turn did not make the file longer; an earlier size catch of the file is then not closed.
    if (!isTestPath(rel) && !isGeneratedPath(rel)) {
      const base = ctx.size === undefined ? undefined : supp.baseText?.(rel);
      if (ctx.size === undefined || base === undefined) sizeNotRun = true;
      else {
        const lines = countLines(text);
        const v = sizeFinding(base.text === undefined ? undefined : countLines(base.text), lines, ctx.size);
        if (v !== undefined) {
          if (opts.turnStartLines !== undefined && lines <= opts.turnStartLines) sizeNotRun = true;
          else found.push({ kind: "size", path: rel, line: 0, ...v });
        }
      }
    }
    const before = beforeText !== undefined ? parseFile(store.repo(), rel, beforeText) : undefined;
    if (!beforeUnreadable)
      found.push(
        ...timed("cf.imports", () =>
          importFindings(store, rel, parseFile(store.repo(), rel, text), before).filter(check),
        ),
      );
  }
  // Group boundaries (spec section 14): reads overlay.db, never writes it; same disk double-check.
  // `checks.crossings: off` leaves out the crossings of overlay and rules.json groups; team crossings stay.
  if (checks.crossings === "off") notRun.push("boundary");
  else
    found.push(
      ...timed("cf.crossings", () =>
        crossingFindings(store, changed, edgeFiles, {
          ...(groups.local ? { groups: groups.local } : {}),
          ...edges,
        }).filter(check),
      ),
    );
  // Team groups (spec section 14): from the cache read before the loop, never from a server.
  if (groups.team.length > 0)
    foundTeam.push(
      ...crossingFindings(store, changed, edgeFiles, { groups: groups.team, ...edges })
        .map(
          (f): CrossingFinding => ({
            ...f,
            team: true,
            ...(groups.required ? { required: true as const } : {}),
          }),
        )
        .filter(check),
    );
  found.push(...timed("cf.supp", () => supp(rel)));
  if (supp.unreadable?.(rel) === true) notRun.push("suppression");
  return {
    found,
    foundTeam,
    ...(sizeNotRun ? { sizeNotRun } : {}),
    ...(notRun.length > 0 ? { notRun } : {}),
  };
}

/**
 * Adds the approved (or confident) groups of `.codeplumb/rules.json` to the local groups. An overlay group wins an id
 * clash with rules.json, and a team group wins over both. Fails open: no rules file, or an unreadable overlay, leaves
 * `g` as it was.
 */
function withRulesGroups(
  g: { local?: Group[]; team: Group[]; required?: boolean },
  paths: CodePlumbPaths,
  store: Store,
  rules?: Rules,
): { local?: Group[]; team: Group[]; required?: boolean } {
  try {
    const extra = rulesBoundaryGroups(rules ?? loadRules(paths.root).rules);
    if (extra.length === 0) return g;
    const local = g.local ?? readOverlay(store).groups;
    const taken = new Set([...local, ...g.team].map((x) => x.id));
    return { ...g, local: [...local, ...extra.filter((x) => !taken.has(x.id))] };
  } catch {
    return g;
  }
}

/**
 * The groups of the team cache that can be boundaries, and, when the team has any group, the local groups that no
 * team group shadows (the local rule then follows the team's id clash rule, spec section 7). Reads the cache file
 * once, read-only and with no network, and closes it. The cache is ignored when it is missing, holds another repo's
 * data or has no groups; then `local` is undefined and the local call reads the overlay as before. `required` is
 * true when the cache says the repo's boundary mode is `check` (the team lines then end `Required check in CI.`).
 */
function boundaryGroups(
  paths: CodePlumbPaths,
  store: Store,
): { local?: Group[]; team: Group[]; required?: boolean } {
  const none = { team: [] };
  let cache: TeamCache | undefined;
  try {
    cache = openTeamCache(paths, { readonly: true });
  } catch {
    return none;
  }
  if (cache === undefined) return none;
  try {
    if (readTeamRepo(cache) !== store.repo()) return none;
    const merged = mergedGroups(store, cache);
    const team = merged.filter((g) => g.origin === "team");
    if (team.length === 0) return none;
    return {
      local: merged.filter((g) => g.origin === "local" && g.shadowed !== true),
      // The whole list: a group with `mayUse: null` is no boundary, but a call into it is still a crossing.
      team,
      // The repo's boundary mode from the same read: `check` only changes the ending of the team lines.
      required: readTeamBoundaryMode(cache) === "check",
    };
  } catch {
    return none;
  } finally {
    cache.close();
  }
}

/**
 * Runs `fn` inside `BEGIN IMMEDIATE`, waiting at most `waitMs` for the write lock. False when the lock was busy
 * (nothing ran) or `fn` threw (rolled back). The indexer's own transactions nest inside as savepoints.
 */
async function locked(store: Store, waitMs: number, fn: () => Promise<void>): Promise<boolean> {
  const prev = store.db.pragma("busy_timeout", { simple: true }) as number;
  store.db.pragma(`busy_timeout = ${Math.max(0, Math.floor(waitMs))}`);
  try {
    store.db.exec("BEGIN IMMEDIATE");
  } catch {
    store.db.pragma(`busy_timeout = ${prev}`);
    return false;
  }
  store.db.pragma(`busy_timeout = ${prev}`);
  try {
    await fn();
    store.db.exec("COMMIT");
    return true;
  } catch {
    if (store.db.inTransaction) store.db.exec("ROLLBACK");
    return false;
  }
}
