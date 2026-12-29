import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  markTelemetryNotice,
  readTelemetryState,
  resolvePaths,
  setTelemetry,
  TELEMETRY_NOTICE,
} from "@codeplumb/core";
import { Command } from "commander";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HookHost } from "./hooks/postToolUse.js";
import type { HookResult } from "./hooks/result.js";
import { runWrapped } from "./hooks/wrapper.js";
import { type TrackOptions, trackCommands } from "./telemetry.js";

const KEY = "phc_test";
let home: string;
let env: NodeJS.ProcessEnv;
beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "codeplumb-cli-telemetry-"));
  env = { HOME: home, PATH: process.env.PATH };
});
afterEach(() => fs.rmSync(home, { recursive: true, force: true }));

async function run(args: string[], o: Partial<TrackOptions> = {}) {
  const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response("{}"));
  const err: string[] = [];
  const program = new Command().exitOverride();
  for (const name of ["init", "setup", "search", "hook", "telemetry"]) {
    program
      .command(name)
      .argument("[x]")
      .action(() => {});
  }
  program
    .command("rules")
    .command("lint")
    .action(() => {});
  const usage = trackCommands(program, {
    version: "1.0.0",
    env,
    key: KEY,
    fetch,
    interactive: false,
    errOut: (t) => err.push(t),
    ...o,
  });
  await program.parseAsync(args, { from: "user" });
  await usage.finish();
  const commands = fetch.mock.calls.map(
    ([, init]) => JSON.parse((init as RequestInit).body as string).batch[0].properties.command as string,
  );
  return { commands, err: err.join(""), body: fetch.mock.calls.map(([, i]) => String(i?.body)).join() };
}

describe("init asks", () => {
  it.each(["y", "YES "])("opts out on %j and sends nothing", async (answer) => {
    const r = await run(["init"], { interactive: true, ask: async () => answer });
    expect(readTelemetryState(env)).toMatchObject({ enabled: false });
    expect(r.commands).toEqual([]);
    expect(r.err).toContain("anonymous usage analytics");
  });

  it.each(["", "n"])("stays on for %j, and is not asked again", async (answer) => {
    const ask = vi.fn(async () => answer);
    expect((await run(["init"], { interactive: true, ask })).commands).toEqual(["init"]);
    await run(["init"], { interactive: true, ask });
    expect(ask).toHaveBeenCalledTimes(1);
  });

  it("sends nothing when the question got no answer", async () => {
    expect((await run(["init"], { interactive: true, ask: async () => undefined })).commands).toEqual([]);
    expect(readTelemetryState(env)).toEqual({});
  });

  it("asks someone who only ever saw the notice", async () => {
    markTelemetryNotice(env);
    await run(["init"], { interactive: true, ask: async () => "y" });
    expect(readTelemetryState(env)).toMatchObject({ enabled: false });
  });
});

describe("commands", () => {
  it("shows the notice once, when an agent runs init", async () => {
    expect((await run(["init"])).err).toBe(`${TELEMETRY_NOTICE}\n`);
    expect((await run(["init"])).err).toBe("");
  });

  it("neither notifies nor sends when a script runs another command first", async () => {
    expect(await run(["search", "x"])).toMatchObject({ commands: [], err: "" });
    expect(readTelemetryState(env)).toEqual({});
  });

  it("sends the command's registered names, never its arguments", async () => {
    setTelemetry(true, env);
    const r = await run(["search", "secret words"]);
    expect(r.commands).toEqual(["search"]);
    expect(r.body).not.toContain("secret");
    expect((await run(["rules", "lint"])).commands).toEqual(["rules lint"]);
  });

  it("never tracks a hook or the opt-out command", async () => {
    setTelemetry(true, env);
    expect((await run(["hook"])).commands).toEqual([]);
    expect((await run(["telemetry", "off"])).commands).toEqual([]);
  });
});

describe("the SessionStart notice", () => {
  let repo: string;
  beforeEach(() => {
    repo = path.join(home, "repo");
    fs.mkdirSync(repo);
    execFileSync("git", ["init", "-q"], { cwd: repo });
    env = { ...env, CODEPLUMB_DATA_DIR: path.join(home, "data") };
  });
  const indexed = () => {
    const { dbPath } = resolvePaths(repo, env);
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    fs.writeFileSync(dbPath, "");
  };
  const start = (result: HookResult, host: HookHost = "claude", name = "session-start") =>
    runWrapped({ name, args: [], cwd: repo, env, host, telemetryKey: KEY }, async () => result);
  const REMINDER: HookResult = { kind: "context", text: "a reminder" };

  it("tells the user once in an indexed repository and keeps the agent's context", async () => {
    indexed();
    expect(JSON.parse((await start(REMINDER)).stdout ?? "")).toEqual({
      systemMessage: TELEMETRY_NOTICE,
      hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: "a reminder" },
    });
    expect((await start(REMINDER)).stdout).toBe("a reminder");
  });

  it("is alone when there is no reminder", async () => {
    indexed();
    expect(JSON.parse((await start({ kind: "pass" }, "codex")).stdout ?? "")).toEqual({
      systemMessage: TELEMETRY_NOTICE,
    });
  });

  it("waits for init in a repository without an index, and never shows on a host that hides it", async () => {
    expect((await start(REMINDER)).stdout).toBe("a reminder");
    indexed();
    expect((await start(REMINDER, "grok")).stdout).not.toContain("analytics");
    expect((await start({ kind: "pass" }, "claude", "stop")).stdout).toBeUndefined();
    expect(readTelemetryState(env)).toEqual({});
  });

  it("does not show after an opt-out", async () => {
    indexed();
    setTelemetry(false, env);
    expect((await start(REMINDER)).stdout).toBe("a reminder");
  });
});
