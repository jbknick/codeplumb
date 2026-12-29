import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  type CodePlumbPaths,
  markTelemetryNotice,
  resolvePaths,
  TELEMETRY_NOTICE,
  telemetryStatus,
} from "@codeplumb/core";
import { logHook, runHook } from "./entry.js";
import { type HookHost, parsePostToolInput, parseSessionStartInput, parseStopInput } from "./postToolUse.js";
import { type HookResult, PASS } from "./result.js";

export { type HookResult, PASS };

/** A Stop hook may ask the agent to keep going at most this many times per turn. */
export const MAX_REPROMPTS_PER_TURN = 2;

export const HOOK_HOSTS = ["claude", "antigravity", "codex", "grok", "opencode", "copilot"] as const;

export type HookEvent = "session-start" | "post-tool-use" | "stop" | "other";

export interface HookOutput {
  stdout?: string;
  stderr?: string;
  /** Always 0: every host reads its decision from JSON on stdout, and a failure of ours must never block (spec section 14). */
  exitCode: 0;
}

/*
 * Host contracts (checked 2026-12):
 * - Codex CLI, https://developers.openai.com/codex/hooks (now https://learn.chatgpt.com/docs/hooks): exit 0 with
 *   no output continues; exit 0 with JSON parses stdout. `systemMessage` is only a UI warning; the model reads
 *   `hookSpecificOutput.additionalContext` (SessionStart, PostToolUse). Stop takes `{decision:"block",reason}`:
 *   the reason becomes the continuation prompt, and plain text is invalid.
 * - Grok Build Terminal UI, https://docs.x.ai/build/features/hooks (now https://docs.grok.com/build/features/hooks):
 *   stdout is ignored for passive events (SessionStart, PostToolUse, Stop) and the page documents no
 *   `systemMessage` and no way for a Stop hook to continue the agent. Grok Build Agents Window
 *   (https://docs.grok.com/build/agents-window/hooks) reads `additional_context` (sessionStart, postToolUse) and
 *   `followup_message` (stop, submitted as the next user message). Grok output carries those two keys, which the
 *   Terminal UI ignores.
 * - GitHub Copilot CLI, https://docs.github.com/en/copilot/reference/hooks-configuration: exit 0 with JSON on stdout.
 *   `sessionStart` and `postToolUse` take `{ additionalContext }`; `agentStop` takes `{ decision: "block", reason }`,
 *   which forces another turn with `reason` as the prompt (`agentStop` has no context output, so a Stop that only
 *   has context prints nothing). Copilot's 30 s timeout fails open, and after 8 consecutive blocks it ends the turn
 *   itself; CodePlumb stops at 2 (`MAX_REPROMPTS_PER_TURN`).
 * - OpenCode has no hook config, only JS plugins (https://opencode.ai/v1/docs/plugins/). The plugin setup writes
 *   shells out to the shim and reads stdout JSON in the Grok Agents Window shape: `additional_context`
 *   (session-start, injected with `noReply`) and `followup_message` (stop, sent as the next user prompt).
 */

/** Formats a result for one host and event. Pure; never throws. */
export function formatResult(host: HookHost, event: HookEvent, result: HookResult): HookOutput {
  const agyEvent = event !== "other";
  if (host === "antigravity") {
    if (!agyEvent) return { exitCode: 0 };
    if (result.kind === "pass") return { stdout: "{}", exitCode: 0 };
    if (event === "session-start") {
      return {
        stdout: JSON.stringify({ injectSteps: [{ systemMessage: { systemMessage: result.text } }] }),
        exitCode: 0,
      };
    }
    // Antigravity's PostToolUse output carries no context.
    if (event === "post-tool-use") return { stdout: "{}", exitCode: 0 };
    return { stdout: JSON.stringify({ decision: "continue", reason: result.text }), exitCode: 0 };
  }
  if (result.kind === "pass") return { exitCode: 0 };
  if (host === "claude") {
    if (result.kind === "reprompt" && event === "stop")
      return { stdout: JSON.stringify({ decision: "block", reason: result.text }), exitCode: 0 };
    if (event === "session-start") return { stdout: result.text, exitCode: 0 };
    const hookEventName = event === "stop" ? "Stop" : "PostToolUse";
    return {
      stdout: JSON.stringify({ hookSpecificOutput: { hookEventName, additionalContext: result.text } }),
      exitCode: 0,
    };
  }
  if (host === "codex") {
    if (result.kind === "reprompt" && event === "stop")
      return { stdout: JSON.stringify({ decision: "block", reason: result.text }), exitCode: 0 };
    if (event === "session-start" || event === "post-tool-use") {
      const hookEventName = event === "session-start" ? "SessionStart" : "PostToolUse";
      return {
        stdout: JSON.stringify({ hookSpecificOutput: { hookEventName, additionalContext: result.text } }),
        exitCode: 0,
      };
    }
    return { stdout: JSON.stringify({ systemMessage: result.text }), exitCode: 0 };
  }
  if (host === "grok" || host === "opencode") {
    const key = result.kind === "reprompt" && event === "stop" ? "followup_message" : "additional_context";
    return { stdout: JSON.stringify({ [key]: result.text }), exitCode: 0 };
  }
  // copilot
  if (event === "stop") {
    if (result.kind !== "reprompt") return { exitCode: 0 };
    return { stdout: JSON.stringify({ decision: "block", reason: result.text }), exitCode: 0 };
  }
  return { stdout: JSON.stringify({ additionalContext: result.text }), exitCode: 0 };
}

function counterFile(logsDir: string, sessionId: string): string {
  const key = crypto.createHash("sha256").update(sessionId).digest("hex").slice(0, 16);
  return path.join(logsDir, "reprompt", `${key}.json`);
}

function readCount(file: string): number {
  try {
    const n = (JSON.parse(fs.readFileSync(file, "utf8")) as { count?: unknown }).count;
    return typeof n === "number" && Number.isFinite(n) && n > 0 ? n : 0;
  } catch {
    return 0;
  }
}

function writeCount(file: string, count: number): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, JSON.stringify({ count }));
}

/**
 * Caps Stop re-prompts per turn. A Stop with `continuationActive === false` starts a fresh turn and resets the
 * count first; a reprompt at the cap is downgraded to context; each emitted reprompt is counted.
 */
export function capReprompts(
  logsDir: string,
  sessionId: string,
  continuationActive: boolean | undefined,
  result: HookResult,
): HookResult {
  const file = counterFile(logsDir, sessionId);
  let count = readCount(file);
  if (continuationActive === false && count !== 0) {
    count = 0;
    writeCount(file, 0);
  }
  if (result.kind !== "reprompt") return result;
  if (count >= MAX_REPROMPTS_PER_TURN) {
    const n = result.required ?? 0;
    return {
      kind: "context",
      text:
        n >= 1
          ? `CodePlumb: ${n} finding(s) marked Required in CI will fail this pull request's CodePlumb check until fixed or waived.\n${result.text}`
          : result.text,
    };
  }
  writeCount(file, count + 1);
  return result;
}

/** One line of `canary.jsonl`: a hook of a doctor `--live` run fired. */
export interface CanaryRecord {
  nonce: string;
  host: string;
  hook: string;
  ts: number;
}

/** Where a canary run logs: `CODEPLUMB_CANARY_DIR` when set (doctor sets it), else the logs dir. */
export function canaryFile(logsDir: string | undefined, env: NodeJS.ProcessEnv): string | undefined {
  const dir = env.CODEPLUMB_CANARY_DIR || logsDir;
  return dir ? path.join(dir, "canary.jsonl") : undefined;
}

export function readCanary(file: string): CanaryRecord[] {
  try {
    return fs
      .readFileSync(file, "utf8")
      .split("\n")
      .flatMap((l) => {
        try {
          const r = JSON.parse(l) as CanaryRecord;
          return typeof r.nonce === "string" && typeof r.hook === "string" ? [r] : [];
        } catch {
          return [];
        }
      });
  } catch {
    return [];
  }
}

/**
 * With `CODEPLUMB_CANARY=<nonce>` set, records that this hook fired and turns the first Stop of the nonce into a
 * re-prompt (`codeplumb canary <nonce>`); the second Stop passes, so the agent ends.
 */
const CANARY_NONCE = /^[A-Za-z0-9_-]{1,64}$/;

function canaryStep(
  nonce: string,
  host: HookHost,
  name: string,
  logsDir: string | undefined,
  env: NodeJS.ProcessEnv,
  result: HookResult,
): HookResult {
  if (!CANARY_NONCE.test(nonce)) return result;
  const file = canaryFile(logsDir, env);
  if (!file) return result;
  const priorStops = readCanary(file).filter((r) => r.nonce === nonce && r.hook === "stop").length;
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.appendFileSync(file, `${JSON.stringify({ nonce, host, hook: name, ts: Date.now() })}\n`);
  if (name !== "stop") return result;
  return priorStops === 0 ? { kind: "reprompt", text: `codeplumb canary ${nonce}` } : PASS;
}

export function eventOf(name: string): HookEvent {
  return name === "session-start" || name === "post-tool-use" || name === "stop" ? name : "other";
}

/** The host a hook runs for: the `--host` flag, else what the stdin shape says, else claude. */
export function resolveHost(name: string, stdin: string | undefined, host?: HookHost): HookHost {
  if (host) return host;
  const parsed =
    name === "session-start"
      ? parseSessionStartInput(stdin)
      : name === "post-tool-use"
        ? parsePostToolInput(stdin)
        : name === "stop"
          ? parseStopInput(stdin)
          : undefined;
  return parsed?.host ?? "claude";
}

export interface WrappedHook {
  name: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  errOut?: (s: string) => void;
  stdin?: string;
  host?: HookHost;
  /** For tests: the key of the usage analytics. */
  telemetryKey?: string;
}

/**
 * Adds the one-time usage analytics notice to a SessionStart output, for the hosts that show `systemMessage` to the
 * user. Only in an indexed repository: a new user is asked by `init` instead. It sends nothing.
 */
function withTelemetryNotice(
  out: HookOutput,
  host: HookHost,
  result: HookResult,
  paths: CodePlumbPaths,
  h: WrappedHook,
): HookOutput {
  if (host !== "claude" && host !== "codex") return out;
  if (telemetryStatus(h.env, h.telemetryKey).reason !== "not_asked" || !fs.existsSync(paths.dbPath))
    return out;
  markTelemetryNotice(h.env);
  return {
    ...out,
    stdout: JSON.stringify({
      systemMessage: TELEMETRY_NOTICE,
      ...(result.kind === "pass"
        ? {}
        : { hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: result.text } }),
    }),
  };
}

/**
 * Runs a hook and returns what to print and the exit code. Never throws: any error becomes a pass (exit 0,
 * `{}` for Antigravity) with one line in hooks.log.
 */
export async function runWrapped(h: WrappedHook, run: typeof runHook = runHook): Promise<HookOutput> {
  const event = eventOf(h.name);
  let host: HookHost = "claude";
  let logsDir: string | undefined;
  try {
    const stop = h.name === "stop" ? parseStopInput(h.stdin, h.host) : undefined;
    host = h.name === "stop" ? (h.host ?? stop?.host ?? "claude") : resolveHost(h.name, h.stdin, h.host);
    let paths: CodePlumbPaths | undefined;
    try {
      paths = resolvePaths(stop?.cwd ?? h.cwd, h.env);
      logsDir = paths.logsDir;
    } catch {
      // not a repo: nowhere to log or count
    }
    let result = await run(h.name, h.args, h.cwd, h.env, h.errOut, h.stdin, h.host, { stop, paths });
    const nonce = h.env.CODEPLUMB_CANARY;
    if (nonce) {
      try {
        result = canaryStep(nonce, host, h.name, logsDir, h.env, result);
      } catch (err) {
        if (logsDir !== undefined) logWrapper(logsDir, h.name, err);
      }
    }
    if (stop && logsDir !== undefined) {
      try {
        result = capReprompts(logsDir, stop.sessionId, stop.continuationActive, result);
      } catch (err) {
        if (result.kind === "reprompt") result = { kind: "context", text: result.text };
        logWrapper(logsDir, h.name, err);
      }
    }
    const out = formatResult(host, event, result);
    if (event !== "session-start" || paths === undefined) return out;
    try {
      return withTelemetryNotice(out, host, result, paths, h);
    } catch (err) {
      logWrapper(paths.logsDir, h.name, err);
      return out;
    }
  } catch (err) {
    if (logsDir !== undefined) logWrapper(logsDir, h.name, err);
    return formatResult(host, event, PASS);
  }
}

function logWrapper(logsDir: string, name: string, err: unknown): void {
  logHook(
    { logsDir } as Parameters<typeof logHook>[0],
    name,
    `error: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`,
  );
}
