import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { resolvePaths } from "@codeplumb/core";
import { cpuMs } from "@codeplumb/core/testing/ratio";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { HookHost } from "./postToolUse.js";
import { parseStopInput } from "./postToolUse.js";
import type { HookResult } from "./result.js";
import { assertTempHome } from "./testkit.js";
import {
  capReprompts,
  formatResult,
  HOOK_HOSTS,
  type HookEvent,
  MAX_REPROMPTS_PER_TURN,
  runWrapped,
} from "./wrapper.js";

const TEXT = "codeplumb: note";
const RESULTS: Record<string, HookResult> = {
  pass: { kind: "pass" },
  context: { kind: "context", text: TEXT },
  reprompt: { kind: "reprompt", text: TEXT },
};

/** [host, event, result] -> [stdout, stderr, exitCode]. */
const TABLE: Record<
  string,
  Record<string, Record<string, [string | undefined, string | undefined, number]>>
> = {
  claude: {
    stop: {
      pass: [undefined, undefined, 0],
      context: [
        JSON.stringify({ hookSpecificOutput: { hookEventName: "Stop", additionalContext: TEXT } }),
        undefined,
        0,
      ],
      reprompt: [JSON.stringify({ decision: "block", reason: TEXT }), undefined, 0],
    },
    "post-tool-use": {
      pass: [undefined, undefined, 0],
      context: [
        JSON.stringify({ hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: TEXT } }),
        undefined,
        0,
      ],
      reprompt: [
        JSON.stringify({ hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: TEXT } }),
        undefined,
        0,
      ],
    },
  },
  antigravity: {
    stop: {
      pass: ["{}", undefined, 0],
      context: [JSON.stringify({ decision: "continue", reason: TEXT }), undefined, 0],
      reprompt: [JSON.stringify({ decision: "continue", reason: TEXT }), undefined, 0],
    },
    "post-tool-use": {
      pass: ["{}", undefined, 0],
      context: ["{}", undefined, 0],
      reprompt: ["{}", undefined, 0],
    },
  },
};
const out = (o: unknown): string => JSON.stringify(o);
TABLE.codex = {
  stop: {
    pass: [undefined, undefined, 0],
    context: [out({ systemMessage: TEXT }), undefined, 0],
    reprompt: [out({ decision: "block", reason: TEXT }), undefined, 0],
  },
  "post-tool-use": {
    pass: [undefined, undefined, 0],
    context: [
      out({ hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: TEXT } }),
      undefined,
      0,
    ],
    reprompt: [
      out({ hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: TEXT } }),
      undefined,
      0,
    ],
  },
  "session-start": {
    pass: [undefined, undefined, 0],
    context: [
      out({ hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: TEXT } }),
      undefined,
      0,
    ],
    reprompt: [
      out({ hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: TEXT } }),
      undefined,
      0,
    ],
  },
};
{
  const row: Record<string, [string | undefined, string | undefined, number]> = {
    pass: [undefined, undefined, 0],
    context: [out({ additional_context: TEXT }), undefined, 0],
    reprompt: [out({ additional_context: TEXT }), undefined, 0],
  };
  TABLE.grok = {
    stop: { ...row, reprompt: [out({ followup_message: TEXT }), undefined, 0] },
    "post-tool-use": row,
    "session-start": row,
  };
}
{
  const row: Record<string, [string | undefined, string | undefined, number]> = {
    pass: [undefined, undefined, 0],
    context: [out({ additional_context: TEXT }), undefined, 0],
    reprompt: [out({ additional_context: TEXT }), undefined, 0],
  };
  TABLE.opencode = {
    stop: { ...row, reprompt: [out({ followup_message: TEXT }), undefined, 0] },
    "post-tool-use": row,
    "session-start": row,
  };
  const ctx: Record<string, [string | undefined, string | undefined, number]> = {
    pass: [undefined, undefined, 0],
    context: [out({ additionalContext: TEXT }), undefined, 0],
  };
  TABLE.copilot = {
    stop: {
      pass: [undefined, undefined, 0],
      context: [undefined, undefined, 0],
      reprompt: [out({ decision: "block", reason: TEXT }), undefined, 0],
    },
    "post-tool-use": { ...ctx, reprompt: [out({ additionalContext: TEXT }), undefined, 0] },
    "session-start": { ...ctx, reprompt: [out({ additionalContext: TEXT }), undefined, 0] },
  };
}

describe("formatResult", () => {
  it("covers every host", () => {
    expect(Object.keys(TABLE).sort()).toEqual([...HOOK_HOSTS].sort());
  });
  for (const [host, events] of Object.entries(TABLE)) {
    for (const [event, results] of Object.entries(events)) {
      for (const [kind, [stdout, stderr, exitCode]] of Object.entries(results)) {
        it(`${host} ${event} ${kind}`, () => {
          const out = formatResult(host as HookHost, event as HookEvent, RESULTS[kind] as HookResult);
          expect(out.stdout).toBe(stdout);
          expect(out.stderr).toBe(stderr);
          expect(out.exitCode).toBe(exitCode);
          expect(out.exitCode).toBe(0);
        });
      }
    }
  }

  it("session-start keeps its existing formats", () => {
    const ctx: HookResult = { kind: "context", text: TEXT };
    expect(formatResult("claude", "session-start", ctx).stdout).toBe(TEXT);
    expect(formatResult("antigravity", "session-start", ctx).stdout).toBe(
      JSON.stringify({ injectSteps: [{ systemMessage: { systemMessage: TEXT } }] }),
    );
    expect(formatResult("antigravity", "session-start", { kind: "pass" }).stdout).toBe("{}");
  });
});

describe("re-prompt cap and failure handling", () => {
  let dir: string;
  const prevHome = process.env.HOME;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "cp-wrapper-"));
    process.env.HOME = dir;
    assertTempHome();
  });
  afterEach(() => {
    process.env.HOME = prevHome;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const re: HookResult = { kind: "reprompt", text: TEXT };

  it("downgrades the third reprompt of a turn to context", () => {
    expect(MAX_REPROMPTS_PER_TURN).toBe(2);
    expect(capReprompts(dir, "s", false, re)).toEqual(re);
    expect(capReprompts(dir, "s", true, re)).toEqual(re);
    expect(capReprompts(dir, "s", true, re)).toEqual({ kind: "context", text: TEXT });
  });

  it("stop_hook_active false starts a fresh turn", () => {
    capReprompts(dir, "s", false, re);
    capReprompts(dir, "s", true, re);
    expect(capReprompts(dir, "s", false, re)).toEqual(re);
    expect(capReprompts(dir, "other", undefined, re)).toEqual(re);
  });

  it("parseStopInput reads stop_hook_active", () => {
    expect(
      parseStopInput(JSON.stringify({ session_id: "a", stop_hook_active: true }))?.continuationActive,
    ).toBe(true);
    expect(
      parseStopInput(JSON.stringify({ session_id: "a", stop_hook_active: false }))?.continuationActive,
    ).toBe(false);
    expect(parseStopInput(JSON.stringify({ session_id: "a" }))?.continuationActive).toBeUndefined();
  });

  it("a throw inside runHook exits 0 with no stdout ({} for antigravity) and logs a line", async () => {
    const boom = async (): Promise<HookResult> => {
      throw new Error("boom");
    };
    const env = { ...process.env, HOME: dir };
    const repo = path.join(dir, "repo");
    fs.mkdirSync(repo);
    execFileSync("git", ["init", "-q"], { cwd: repo });
    const run = (host?: HookHost) =>
      runWrapped(
        {
          name: "stop",
          args: [],
          cwd: repo,
          env,
          stdin: JSON.stringify({ session_id: "s", cwd: repo }),
          host,
        },
        boom,
      );
    expect(await run()).toEqual({ exitCode: 0 });
    expect(await run("antigravity")).toEqual({ stdout: "{}", exitCode: 0 });
    expect(await run("codex")).toEqual({ exitCode: 0 });
    const log = fs.readFileSync(path.join(resolvePaths(repo, env).logsDir, "hooks.log"), "utf8");
    expect(log).toContain("stop error: Error: boom");
  });

  it("adds under 5 ms of overhead", () => {
    // CPU time, the best of three rounds: a busy machine takes the CPU away for stretches that wall time counts.
    let best = Number.POSITIVE_INFINITY;
    for (let round = 0; round < 3; round++) {
      const t = cpuMs();
      for (let i = 0; i < 100; i++) formatResult("codex", "stop", { kind: "context", text: TEXT });
      capReprompts(dir, "perf", false, { kind: "context", text: TEXT });
      best = Math.min(best, (cpuMs() - t) / 100);
    }
    expect(best).toBeLessThan(5);
  });
});
