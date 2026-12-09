import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { resolvePaths } from "@codeplumb/core";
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
  exitCode: 0 | 2;
}

/*
 * Host contracts (checked 2026-12):
 * - Codex CLI, https://developers.openai.com/codex/hooks (now https://learn.chatgpt.com/docs/hooks): exit 0 with
 *   no output continues; exit 0 with JSON parses stdout (`systemMessage` is a common field; Stop requires JSON,
 *   plain text is invalid); exit 2 blocks/redirects using stderr as the reason (Stop: stderr is the continuation
 *   reason). Stderr is not read on exit 0.
 * - Grok Build, https://docs.x.ai/build/features/hooks (now https://docs.grok.com/build/features/hooks): exit 0
 *   allows, exit 2 denies, anything else is fail-open; for passive events stdout is ignored. The page documents no
 *   `systemMessage` or Stop output contract, so Grok follows the Codex shape (spec default) until it does.
 * - opencode and copilot follow the Codex shape for now.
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
  // codex, grok, opencode, copilot
  if (result.kind === "reprompt") return { stderr: result.text, exitCode: 2 };
  return { stdout: JSON.stringify({ systemMessage: result.text }), exitCode: 0 };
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
  if (count >= MAX_REPROMPTS_PER_TURN) return { kind: "context", text: result.text };
  writeCount(file, count + 1);
  return result;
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
    host = resolveHost(h.name, h.stdin, h.host);
    const stop = h.name === "stop" ? parseStopInput(h.stdin) : undefined;
    try {
      logsDir = resolvePaths(stop?.cwd ?? h.cwd, h.env).logsDir;
    } catch {
      // not a repo: nowhere to log or count
    }
    let result = await run(h.name, h.args, h.cwd, h.env, h.errOut, h.stdin, h.host);
    if (stop && logsDir !== undefined) {
      try {
        result = capReprompts(logsDir, stop.sessionId, stop.continuationActive, result);
      } catch (err) {
        if (result.kind === "reprompt") result = { kind: "context", text: result.text };
        logWrapper(logsDir, h.name, err);
      }
    }
    return formatResult(host, event, result);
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
