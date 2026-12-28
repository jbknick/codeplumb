import fs from "node:fs";
import {
  type CodePlumbPaths,
  heal,
  loadConfig,
  openStore,
  pathOfSymId,
  resolvePaths,
  StaleStoreError,
} from "@codeplumb/core";
import { logHook } from "./log.js";
import {
  type HookHost,
  MAX_STDIN,
  POST_TOOL_BUDGET_MS,
  parsePostToolInput,
  parseSessionStartInput,
  parseStopInput,
  postToolUse,
  settleBatch,
} from "./postToolUse.js";
import { type HookResult, PASS } from "./result.js";
import { INIT_REMINDER, sessionStart } from "./sessionStart.js";
import { describeStaged, git, preCommit } from "./staged.js";

export { logHook, preCommit };

/** Time kept back from the hook budget for formatting and printing after the last file is checked. */
const STOP_MARGIN_MS = 300;

export const HOOK_NAMES = [
  "session-start",
  "post-tool-use",
  "stop",
  "pre-commit",
  "pre-push",
  "post-checkout",
  "post-merge",
  "post-rewrite",
] as const;
export type HookName = (typeof HOOK_NAMES)[number];

/** One log line for an error: a stale store is named plainly (hooks never rebuild it), anything else keeps its stack. */
function errorLine(err: unknown): string {
  if (err instanceof StaleStoreError)
    return `stale store (schema ${err.found}, now ${err.expected}); left for the next non-hook command`;
  return `error: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`;
}

/** Number of pending/claimed backlog items, restricted to files changed on the way to the upstream when known. */
function pushBacklog(paths: CodePlumbPaths): number {
  if (!fs.existsSync(paths.dbPath)) return 0;
  const store = openStore(paths.dbPath, { overlayPath: paths.overlayPath, repo: paths.repo });
  try {
    const rows = store.db
      .prepare("SELECT symbol_id FROM backlog WHERE status IN ('pending','claimed')")
      .all() as { symbol_id: string }[];
    const up = git(paths.root, ["diff", "--name-only", "-z", "@{upstream}...HEAD"]);
    if (!up.ok) return rows.length;
    const pushed = new Set(
      up.out
        .toString("utf8")
        .split("\0")
        .filter((p) => p !== ""),
    );
    return rows.filter((r) => pushed.has(pathOfSymId(r.symbol_id) ?? "")).length;
  } finally {
    store.close();
  }
}

/** Why a hook's stdin can not be read at all (empty, too long, or not JSON); undefined when it parses. */
function unusableInput(stdin: string | undefined): string | undefined {
  if (stdin === undefined || stdin.trim() === "") return "empty input";
  if (stdin.length > MAX_STDIN) return "input too long";
  try {
    JSON.parse(stdin);
    return undefined;
  } catch {
    return "input is not valid JSON";
  }
}

function sessionResult(line: string | undefined): HookResult {
  return line ? { kind: "context", text: line } : PASS;
}

/**
 * Runs one hook. Never throws and never writes to stdout except where the spec says so (session-start's
 * single line or Antigravity JSON, post-tool-use's and stop's JSON); the caller exits 0 regardless. Returns
 * a structured result; `runWrapped` (wrapper.ts) formats it per host. `stdin` is the hook's input text (post-tool-use, stop, and Antigravity session-start).
 */
export async function runHook(
  name: string,
  _args: string[],
  cwd: string = process.cwd(),
  env: NodeJS.ProcessEnv = process.env,
  errOut: (s: string) => void = (s) => void process.stderr.write(s),
  stdin?: string,
  host?: HookHost,
  pre?: { stop?: ReturnType<typeof parseStopInput>; paths?: CodePlumbPaths },
): Promise<HookResult> {
  const sessionInput = name === "session-start" ? parseSessionStartInput(stdin, host) : undefined;
  const toolInput = name === "post-tool-use" ? parsePostToolInput(stdin, host) : undefined;
  const stopInput = name === "stop" ? (pre?.stop ?? parseStopInput(stdin, host)) : undefined;
  const effectiveHost: HookHost =
    host ?? sessionInput?.host ?? toolInput?.host ?? stopInput?.host ?? "claude";
  if (env.CODEPLUMB_WORKER === "1") return PASS;
  const startedAt = Date.now();
  let paths: CodePlumbPaths;
  if ((name === "post-tool-use" && !toolInput) || (name === "stop" && !stopInput)) {
    // Nothing to check. Input that is empty or not JSON at all is a fault of the host, so it leaves one line in the
    // hook log (a valid JSON input for a tool that is not an edit is normal and stays silent).
    const why = unusableInput(stdin);
    if (why !== undefined) {
      try {
        logHook(pre?.paths ?? resolvePaths(cwd, env), name, `${why}: nothing checked`);
      } catch {
        // not a repo: nowhere to log
      }
    }
    return PASS;
  }
  if (toolInput && !toolInput.host && effectiveHost === "antigravity") toolInput.host = "antigravity";
  // The rule review words its request by host (spec section 14), so the Stop input always carries the effective one.
  if (stopInput && !stopInput.host) stopInput.host = effectiveHost;
  if (pre?.paths) paths = pre.paths;
  else {
    try {
      paths = resolvePaths(sessionInput?.cwd ?? toolInput?.cwd ?? stopInput?.cwd ?? cwd, env);
    } catch {
      return PASS; // not a repo: nowhere to log, nothing to do
    }
  }
  if (toolInput?.truncated)
    logHook(
      paths,
      name,
      `apply_patch names too many paths or is too long: checked the first ${toolInput.filePaths?.length ?? 0}`,
    );
  try {
    switch (name as HookName) {
      case "post-checkout":
      case "post-merge":
      case "post-rewrite":
        if (fs.existsSync(paths.dbPath)) await heal(paths, { repo: paths.repo });
        return PASS;
      case "pre-push": {
        if (fs.existsSync(paths.dbPath)) await heal(paths, { repo: paths.repo });
        const n = pushBacklog(paths);
        if (n > 0) {
          errOut(
            `codeplumb: ${n} function${n === 1 ? "" : "s"} in this push ${n === 1 ? "has" : "have"} no description yet\n`,
          );
        }
        return PASS;
      }
      case "pre-commit": {
        const printFindings = (lines: string[]): void => {
          for (const l of lines) errOut(`${l}\n`);
        };
        // `off` (the default) only enqueues; `timeboxed` and `strict` also run the headless describer.
        if (loadConfig(paths).precommit.mode === "off") {
          await preCommit(paths, printFindings);
          return PASS;
        }
        const r = await describeStaged(paths, { env, startedAt, onFindings: printFindings });
        if (r && r.undescribed > 0) errOut(`codeplumb: described ${r.described}, queued ${r.queued}\n`);
        return PASS;
      }
      case "session-start":
        try {
          return sessionResult(await sessionStart(paths));
        } catch (err) {
          if (!(err instanceof StaleStoreError)) throw err;
          logHook(paths, name, errorLine(err));
          return sessionResult(INIT_REMINDER);
        }
      case "post-tool-use":
      case "stop": {
        const budget = Number(env.CODEPLUMB_POST_TOOL_BUDGET_MS);
        const ms =
          env.CODEPLUMB_POST_TOOL_BUDGET_MS && Number.isFinite(budget) && budget >= 0
            ? budget
            : POST_TOOL_BUDGET_MS;
        let timer: NodeJS.Timeout | undefined;
        const late = new Promise<undefined>((resolve) => {
          timer = setTimeout(() => resolve(undefined), ms);
        });
        // Stop no file after this point, so the findings of the files already checked are printed in time.
        const settleOpts = {
          env,
          deadline: startedAt + ms - Math.min(STOP_MARGIN_MS, ms / 4),
          log: (message: string) => logHook(paths, name, message),
        };
        const job =
          name === "stop"
            ? settleBatch(paths, stopInput as NonNullable<typeof stopInput>, settleOpts)
            : postToolUse(paths, toolInput as NonNullable<typeof toolInput>, settleOpts);
        const work = job.catch((err) => {
          logHook(paths, name, errorLine(err));
          return PASS;
        });
        const r = await Promise.race([work, late]);
        clearTimeout(timer);
        if (r === undefined && Date.now() - startedAt >= ms)
          logHook(paths, name, `budget of ${ms} ms exceeded`);
        return r ?? PASS;
      }
      default:
        logHook(paths, name, "unknown hook name");
        return PASS;
    }
  } catch (err) {
    logHook(paths, name, errorLine(err));
    return PASS;
  }
}
