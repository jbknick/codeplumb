import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { type CanaryRecord, canaryFile, runWrapped } from "../hooks/wrapper.js";
import { judge, runLive } from "./canary.js";
import { type Temp, tempDoctor, writeExec } from "./fixtures.testkit.js";

const PASS_SCRIPT = (n: string): string =>
  [
    "#!/bin/sh",
    'f="$CODEPLUMB_CANARY_DIR/canary.jsonl"',
    'mkdir -p "$CODEPLUMB_CANARY_DIR"',
    ...["session-start", "post-tool-use", "stop", "stop"].map(
      (h) => `echo '{"nonce":"'"$CODEPLUMB_CANARY"'","host":"${n}","hook":"${h}","ts":1}' >> "$f"`,
    ),
    "",
  ].join("\n");

describe("doctor live canary", () => {
  let t: Temp;
  afterEach(() => t.done());

  it("passes when every hook fired and the re-prompt was honored", async () => {
    t = tempDoctor([]);
    writeExec(path.join(t.bin, "claude"), PASS_SCRIPT("claude"));
    const [r] = await runLive(["claude"], { ctx: t.ctx });
    expect(r).toMatchObject({ harness: "claude", check: "canary", status: "PASS" });
  });

  it("fails when a hook never fired", async () => {
    t = tempDoctor([]);
    writeExec(path.join(t.bin, "codex"), PASS_SCRIPT("codex").replace(/.*post-tool-use.*\n/, ""));
    const [r] = await runLive(["codex"], { ctx: t.ctx });
    expect(r?.status).toBe("FAIL");
    expect(r?.detail).toContain("post-tool-use");
  });

  it("fails when the stop re-prompt was not honored", async () => {
    t = tempDoctor([]);
    const once = PASS_SCRIPT("grok").split("\n");
    once.splice(
      once.findLastIndex((l) => l.includes('"stop"')),
      1,
    );
    writeExec(path.join(t.bin, "grok"), once.join("\n"));
    const [r] = await runLive(["grok"], { ctx: t.ctx });
    expect(r?.status).toBe("FAIL");
    expect(r?.detail).toContain("second stop");
  });

  it("fails with timed out, and skips a harness that is not installed", async () => {
    t = tempDoctor([]);
    writeExec(path.join(t.bin, "agy"), "#!/bin/sh\nsleep 5\n");
    const rs = await runLive(["antigravity", "claude"], { ctx: t.ctx, timeoutMs: 300 });
    expect(rs[0]).toMatchObject({ status: "FAIL", detail: "timed out" });
    expect(rs[1]).toMatchObject({ status: "SKIP" });
    expect(rs[1]?.detail).toContain("not found");
  });

  it("kills the whole process group on timeout", async () => {
    t = tempDoctor([]);
    // The orphan would outlive the shell by 30 s; its pid is written first, so the check asks the system whether it is
    // gone instead of waiting a fixed time for a marker (a busy machine stretches both the timeout and the wait).
    const pidFile = path.join(t.home, "orphan.pid");
    writeExec(path.join(t.bin, "agy"), `#!/bin/sh\nsleep 30 &\necho $! > "${pidFile}"\nsleep 30\n`);
    const [r] = await runLive(["antigravity"], { ctx: t.ctx, timeoutMs: 5000 });
    expect(r?.detail).toBe("timed out");
    const pid = Number(fs.readFileSync(pidFile, "utf8").trim());
    const alive = (): boolean => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    for (let i = 0; i < 100 && alive(); i++) await new Promise((res) => setTimeout(res, 50));
    const survived = alive();
    if (survived) process.kill(pid, "SIGKILL"); // do not leave the orphan behind when the test fails
    expect(survived).toBe(false);
  });

  it("ignores records of another nonce", () => {
    t = tempDoctor([]);
    const f = path.join(t.home, "canary.jsonl");
    fs.writeFileSync(f, `${JSON.stringify({ nonce: "other", host: "claude", hook: "stop", ts: 1 })}\n`);
    expect(judge("claude", f, "mine").status).toBe("FAIL");
  });
});

describe("wrapper canary", () => {
  let t: Temp;
  afterEach(() => t.done());

  const stopInput = (cwd: string): string =>
    JSON.stringify({ session_id: "s", cwd, hook_event_name: "Stop", stop_hook_active: false });

  it("logs each hook and re-prompts on the first Stop only", async () => {
    t = tempDoctor([]);
    const dir = path.join(t.home, "canary");
    const env = { ...t.ctx.env, CODEPLUMB_CANARY: "n1", CODEPLUMB_CANARY_DIR: dir };
    const run = async (): Promise<string | undefined> =>
      (
        await runWrapped(
          { name: "stop", args: [], cwd: t.cwd, env, stdin: stopInput(t.cwd), host: "claude" },
          async () => ({ kind: "pass" }),
        )
      ).stdout;
    expect(await run()).toBe(JSON.stringify({ decision: "block", reason: "codeplumb canary n1" }));
    expect(await run()).toBeUndefined();
    await runWrapped({ name: "session-start", args: [], cwd: t.cwd, env, host: "claude" }, async () => ({
      kind: "pass",
    }));
    const lines = fs
      .readFileSync(canaryFile(undefined, env) as string, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as CanaryRecord);
    expect(lines.map((l) => l.hook)).toEqual(["stop", "stop", "session-start"]);
    expect(lines[0]).toMatchObject({ nonce: "n1", host: "claude" });
    expect(typeof lines[0]?.ts).toBe("number");
  });

  it("ignores a nonce that is not 1-64 of [A-Za-z0-9_-]", async () => {
    t = tempDoctor([]);
    const dir = path.join(t.home, "canary");
    for (const bad of ["a b", "x/../y", "a".repeat(65), 'q"z']) {
      const env = { ...t.ctx.env, CODEPLUMB_CANARY: bad, CODEPLUMB_CANARY_DIR: dir };
      const out = await runWrapped(
        { name: "stop", args: [], cwd: t.cwd, env, stdin: stopInput(t.cwd), host: "claude" },
        async () => ({ kind: "pass" }),
      );
      expect(out.stdout).toBeUndefined();
    }
    expect(fs.existsSync(dir)).toBe(false);
  });

  it("does nothing without CODEPLUMB_CANARY", async () => {
    t = tempDoctor([]);
    const dir = path.join(t.home, "canary");
    const env = { ...t.ctx.env, CODEPLUMB_CANARY_DIR: dir };
    const out = await runWrapped(
      { name: "stop", args: [], cwd: t.cwd, env, stdin: stopInput(t.cwd), host: "claude" },
      async () => ({ kind: "pass" }),
    );
    expect(out.stdout).toBeUndefined();
    expect(fs.existsSync(dir)).toBe(false);
  });
});
