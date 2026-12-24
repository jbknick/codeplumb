import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ANTIGRAVITY_INSTALL, ANTIGRAVITY_STOP_COMMAND } from "../setup/antigravity.js";
import { claudeStopCommand } from "../setup/claude.js";
import { tempCtx } from "../setup/harness.testkit.js";
import type { HarnessId } from "../setup/index.js";
import { runSetup } from "../setup/index.js";
import { recordAntigravity } from "../setup/state.js";
import { checkHarness, runStaticChecks } from "./checks.js";
import {
  installAntigravityPlugin,
  installClaudePlugin,
  setup,
  type Temp,
  tempDoctor,
  trustCodex,
  writeExec,
} from "./fixtures.testkit.js";
import { type CheckResult, exitCodeOf } from "./report.js";

const row = (rs: CheckResult[], check: string): CheckResult | undefined => rs.find((r) => r.check === check);

describe("doctor static checks", () => {
  let t: Temp;
  afterEach(() => t.done());

  it("skips a harness whose binary is not on PATH", () => {
    t = tempDoctor([]);
    const rs = checkHarness("codex", { ctx: t.ctx });
    expect(rs).toHaveLength(1);
    expect(rs[0]).toMatchObject({ harness: "codex", check: "binary", status: "SKIP" });
  });

  describe("codex", () => {
    it("passes when hooks are present, run and trusted", () => {
      t = tempDoctor(["codex"]);
      setup(t, "codex");
      trustCodex(t);
      const rs = checkHarness("codex", { ctx: t.ctx });
      expect(rs.map((r) => `${r.check}:${r.status}`)).toEqual([
        "binary:PASS",
        "hooks:PASS",
        "shim:PASS",
        "hook-run:PASS",
        "trust:PASS",
      ]);
    });
    it("fails when the hooks are missing, with the fix command", () => {
      t = tempDoctor(["codex"]);
      const rs = checkHarness("codex", { ctx: t.ctx });
      expect(row(rs, "hooks")).toMatchObject({ status: "FAIL", fix: "codeplumb setup --harness codex" });
    });
    it("fails when a hook event is missing", () => {
      t = tempDoctor(["codex"]);
      setup(t, "codex");
      const file = path.join(t.home, ".codex", "hooks.json");
      const doc = JSON.parse(fs.readFileSync(file, "utf8"));
      delete doc.hooks.Stop;
      fs.writeFileSync(file, JSON.stringify(doc));
      expect(row(checkHarness("codex", { ctx: t.ctx }), "hooks")?.detail).toContain("stop");
    });
    it("fails when the shim is gone", () => {
      t = tempDoctor(["codex"]);
      setup(t, "codex");
      fs.rmSync(t.ctx.shim);
      expect(row(checkHarness("codex", { ctx: t.ctx }), "shim")?.status).toBe("FAIL");
    });
    it("warns, not fails, on hooks not trusted yet right after setup, and says how to trust", () => {
      t = tempDoctor(["codex"]);
      setup(t, "codex");
      const rs = checkHarness("codex", { ctx: t.ctx });
      const r = row(rs, "trust");
      expect(r).toMatchObject({ status: "WARN" });
      expect(r?.detail).toBe("hooks not trusted yet: Codex does not run them until you run /hooks");
      expect(r?.fix).toContain("/hooks");
      expect(exitCodeOf(rs)).toBe(0);
    });
    it("warns, not fails, when project hooks are installed but codeplumb is not on PATH", () => {
      const p = tempCtx({ project: true });
      try {
        const bin = path.join(p.home, "bin");
        writeExec(path.join(bin, "codex"), "#!/bin/sh\nexit 0\n");
        p.ctx.env = { ...p.ctx.env, PATH: `${bin}:/usr/bin:/bin` };
        runSetup(p.ctx, { harnesses: ["codex"], cliPath: "/nope/cli.js", project: true });
        const rs = checkHarness("codex", { ctx: p.ctx });
        const r = row(rs, "shim");
        expect(r?.status).toBe("WARN");
        expect(r?.detail).toContain("codeplumb is not on PATH");
        expect(rs.filter((x) => x.status === "FAIL")).toEqual([]);
        expect(exitCodeOf(rs)).toBe(0);
        // With codeplumb on PATH the same hooks pass.
        writeExec(path.join(bin, "codeplumb"), "#!/bin/sh\nexit 0\n");
        expect(row(checkHarness("codex", { ctx: p.ctx }), "shim")?.status).toBe("PASS");
      } finally {
        p.done();
      }
    });
    it("still fails a path-based hook program that does not exist when codeplumb is also missing from PATH", () => {
      const p = tempCtx({ project: true });
      try {
        const bin = path.join(p.home, "bin");
        writeExec(path.join(bin, "codex"), "#!/bin/sh\nexit 0\n");
        p.ctx.env = { ...p.ctx.env, PATH: `${bin}:/usr/bin:/bin` };
        runSetup(p.ctx, { harnesses: ["codex"], cliPath: "/nope/cli.js", project: true });
        const file = path.join(p.cwd, ".codex", "hooks.json");
        const doc = JSON.parse(fs.readFileSync(file, "utf8")) as { hooks: Record<string, unknown[]> };
        const stop = JSON.stringify(doc.hooks.Stop);
        const cmd = /"command":"((?:[^"\\]|\\.)*)"/.exec(stop)?.[1] as string;
        doc.hooks.Stop = JSON.parse(
          stop.replace(`"${cmd}"`, '"\\"/nope/.codeplumb/bin/codeplumb\\" hook stop --host codex"'),
        );
        fs.writeFileSync(file, JSON.stringify(doc));
        const rs = checkHarness("codex", { ctx: p.ctx }).filter((r) => r.check === "shim");
        expect(rs.map((r) => r.status).sort()).toEqual(["FAIL", "WARN"]);
        expect(rs.find((r) => r.status === "FAIL")?.detail).toContain("/nope/.codeplumb/bin/codeplumb");
      } finally {
        p.done();
      }
    });
    it("exits 0 on a fresh setup of every shim harness", () => {
      t = tempDoctor(["codex", "grok", "opencode", "copilot"]);
      const ids = ["codex", "grok", "opencode", "copilot"] as const;
      for (const id of ids) setup(t, id);
      const rs = runStaticChecks(ids, { ctx: t.ctx });
      expect(rs.filter((r) => r.status === "FAIL")).toEqual([]);
      expect(exitCodeOf(rs)).toBe(0);
    });
    it("fails trust again when hooks.json changed after it was trusted", () => {
      t = tempDoctor(["codex"]);
      setup(t, "codex");
      trustCodex(t);
      const hooks = path.join(t.home, ".codex", "hooks.json");
      const later = new Date(Date.now() + 60_000);
      fs.utimesSync(hooks, later, later);
      expect(row(checkHarness("codex", { ctx: t.ctx }), "trust")?.status).toBe("FAIL");
    });
    it("fails a hook that does not finish in time", () => {
      t = tempDoctor(["codex"]);
      setup(t, "codex");
      writeExec(t.ctx.shim, "#!/bin/sh\nsleep 3\n");
      const r = row(checkHarness("codex", { ctx: t.ctx, hookTimeoutMs: 200 }), "hook-run");
      expect(r?.status).toBe("FAIL");
      expect(r?.detail).toContain("200 ms");
    });
    it("fails a hook that exits non-zero", () => {
      t = tempDoctor(["codex"]);
      setup(t, "codex");
      writeExec(t.ctx.shim, "#!/bin/sh\nexit 3\n");
      expect(row(checkHarness("codex", { ctx: t.ctx }), "hook-run")?.detail).toContain("exited 3");
    });
  });

  describe("grok", () => {
    it("passes with failClosed true", () => {
      t = tempDoctor(["grok"]);
      setup(t, "grok");
      const rs = checkHarness("grok", { ctx: t.ctx });
      expect(rs.every((r) => r.status === "PASS")).toBe(true);
      expect(row(rs, "failClosed")?.status).toBe("PASS");
    });
    it("fails when the hooks are missing", () => {
      t = tempDoctor(["grok"]);
      expect(row(checkHarness("grok", { ctx: t.ctx }), "hooks")?.status).toBe("FAIL");
    });
    it("fails when failClosed is false", () => {
      t = tempDoctor(["grok"]);
      setup(t, "grok");
      const file = path.join(t.home, ".cursor", "hooks.json");
      const doc = JSON.parse(fs.readFileSync(file, "utf8"));
      for (const list of Object.values(doc.hooks) as Record<string, unknown>[][])
        for (const h of list) h.failClosed = false;
      fs.writeFileSync(file, JSON.stringify(doc));
      const r = row(checkHarness("grok", { ctx: t.ctx }), "failClosed");
      expect(r).toMatchObject({ status: "FAIL", fix: "codeplumb setup --harness grok" });
    });
  });

  describe("grok files and missing binary", () => {
    it("reports each Grok file on its own line and fails a missing Terminal UI file", () => {
      t = tempDoctor(["grok"]);
      setup(t, "grok");
      const rs = checkHarness("grok", { ctx: t.ctx });
      expect(row(rs, "terminal-ui")?.status).toBe("PASS");
      expect(row(rs, "failClosed")?.status).toBe("PASS");
      fs.rmSync(path.join(t.home, ".grok", "hooks", "codeplumb.json"));
      const r = row(checkHarness("grok", { ctx: t.ctx }), "terminal-ui");
      expect(r).toMatchObject({ status: "FAIL", fix: "codeplumb setup --harness grok" });
    });
    it("runs static checks and warns when entries exist but the binary is missing", () => {
      t = tempDoctor([]);
      setup(t, "grok");
      const rs = checkHarness("grok", { ctx: t.ctx });
      expect(row(rs, "binary")).toMatchObject({
        status: "WARN",
        detail: "config present, binary not on PATH",
      });
      expect(row(rs, "hooks")?.status).toBe("PASS");
      expect(row(rs, "terminal-ui")?.status).toBe("PASS");
      expect(row(rs, "hook-run")?.status).toBe("SKIP");
    });
  });

  describe("missing binary with config present", () => {
    it("still runs the file-only checks and skips only the live ones", () => {
      t = tempDoctor([]);
      setup(t, "codex");
      const rs = checkHarness("codex", { ctx: t.ctx });
      expect(row(rs, "binary")?.status).toBe("WARN");
      expect(row(rs, "hook-run")?.status).toBe("SKIP");
      expect(row(rs, "trust")).toBeDefined();
    });
  });

  describe("claude", () => {
    it("passes with the plugin installed and the hook running", () => {
      t = tempDoctor(["claude"]);
      installClaudePlugin(t);
      const rs = checkHarness("claude", { ctx: t.ctx });
      expect(rs.every((r) => r.status === "PASS")).toBe(true);
      expect(rs.map((r) => r.check)).toEqual(["binary", "hooks", "shim", "hook-run"]);
    });
    it("fails when the plugin is not installed", () => {
      t = tempDoctor(["claude"]);
      const r = row(checkHarness("claude", { ctx: t.ctx }), "hooks");
      expect(r?.status).toBe("FAIL");
      expect(r?.fix).toContain("/plugin install");
    });
    it("fails when the hook is slow", () => {
      t = tempDoctor(["claude"]);
      installClaudePlugin(t, "sleep 3");
      expect(row(checkHarness("claude", { ctx: t.ctx, hookTimeoutMs: 200 }), "hook-run")?.status).toBe(
        "FAIL",
      );
    });
  });

  describe("antigravity", () => {
    it("passes, and warns when its config changes after setup", () => {
      t = tempDoctor(["agy"]);
      installAntigravityPlugin(t);
      fs.writeFileSync(path.join(t.home, ".gemini", "config", "plugins.json"), '{"entries":[]}');
      recordAntigravity(t.home);
      const rs = checkHarness("antigravity", { ctx: t.ctx });
      expect(rs.every((r) => r.status === "PASS")).toBe(true);
      fs.writeFileSync(path.join(t.home, ".gemini", "config", "plugins.json"), '{"entries":[1]}');
      expect(row(checkHarness("antigravity", { ctx: t.ctx }), "fingerprint")?.status).toBe("WARN");
    });
    it("warns when setup recorded no fingerprint", () => {
      t = tempDoctor(["agy"]);
      installAntigravityPlugin(t);
      expect(row(checkHarness("antigravity", { ctx: t.ctx }), "fingerprint")?.status).toBe("WARN");
    });
    it("fails when the plugin is not registered", () => {
      t = tempDoctor(["agy"]);
      expect(row(checkHarness("antigravity", { ctx: t.ctx }), "hooks")?.status).toBe("FAIL");
    });
    /** A clone the user registered in `plugins.json`, at a path that is not named for the project. */
    const registerClone = (name: string, sub = "plugin"): string => {
      const clone = path.join(t.home, "work", name);
      const root = path.join(clone, sub);
      writeExec(path.join(root, "bin", "codeplumb"), "#!/bin/sh\nexit 0\n");
      const hook = (n: string): Record<string, unknown> => ({
        type: "command",
        command: `./bin/codeplumb hook ${n} --host antigravity`,
      });
      fs.writeFileSync(
        path.join(root, "hooks.json"),
        JSON.stringify({
          g: {
            SessionStart: [hook("session-start")],
            PostToolUse: [{ matcher: "write_file", hooks: [hook("post-tool-use")] }],
            Stop: [hook("stop")],
          },
        }),
      );
      fs.mkdirSync(path.join(t.home, ".gemini", "config"), { recursive: true });
      fs.writeFileSync(
        path.join(t.home, ".gemini", "config", "plugins.json"),
        JSON.stringify({ entries: [{ path: clone, include_only: ["plugin"] }] }),
      );
      return clone;
    };
    it("setup registers a valid clone whose path does not contain codeplumb, and that clears the fingerprint WARN", () => {
      t = tempDoctor(["agy"]);
      registerClone("acme-tools");
      expect(row(checkHarness("antigravity", { ctx: t.ctx }), "hooks")?.status).toBe("PASS");
      expect(row(checkHarness("antigravity", { ctx: t.ctx }), "fingerprint")?.status).toBe("WARN");
      const lines = runSetup(t.ctx, { harnesses: ["antigravity"], cliPath: path.join(t.home, "no-cli.js") });
      expect(lines.join("\n")).toContain("registered; nothing to write");
      expect(lines.join("\n")).not.toContain("not registered");
      expect(row(checkHarness("antigravity", { ctx: t.ctx }), "fingerprint")?.status).toBe("PASS");
    });
    it("setup does not call a plugins.json path that holds no plugin registered, even when it contains codeplumb (it says the hooks.json is missing)", () => {
      t = tempDoctor(["agy"]);
      fs.mkdirSync(path.join(t.home, ".gemini", "config"), { recursive: true });
      fs.writeFileSync(
        path.join(t.home, ".gemini", "config", "plugins.json"),
        JSON.stringify({
          entries: [{ path: path.join(t.home, "gone", "codeplumb"), include_only: ["plugin"] }],
        }),
      );
      expect(row(checkHarness("antigravity", { ctx: t.ctx }), "hooks")?.status).toBe("FAIL");
      const lines = runSetup(t.ctx, { harnesses: ["antigravity"], cliPath: path.join(t.home, "no-cli.js") });
      expect(lines.join("\n")).toMatch(/registered, but its hooks.json was not found/);
      expect(row(checkHarness("antigravity", { ctx: t.ctx }), "hooks")?.detail).toContain(
        "registered but its hooks.json was not found",
      );
      expect(lines.join("\n")).not.toContain("registered; nothing to write");
      expect(fs.existsSync(path.join(t.home, ".codeplumb", "setup.json"))).toBe(false);
    });
  });
  describe("antigravity wording and paths", () => {
    const cfg = (): string => path.join(t.home, ".gemini", "config");
    const setupLines = (): string =>
      runSetup(t.ctx, { harnesses: ["antigravity"], cliPath: path.join(t.home, "no-cli.js") }).join("\n");
    it("an entry that does not mention codeplumb is just not registered", () => {
      t = tempDoctor(["agy"]);
      fs.mkdirSync(cfg(), { recursive: true });
      fs.writeFileSync(path.join(cfg(), "plugins.json"), JSON.stringify({ entries: [{ path: "/x/other" }] }));
      expect(row(checkHarness("antigravity", { ctx: t.ctx }), "hooks")?.detail).toContain(
        "the CodePlumb plugin is not registered",
      );
      expect(setupLines()).toContain("The CodePlumb plugin is not registered");
    });
    it("an empty plugins/codeplumb folder is registered, but its hooks.json is not found", () => {
      t = tempDoctor(["agy"]);
      fs.mkdirSync(path.join(cfg(), "plugins", "codeplumb"), { recursive: true });
      expect(row(checkHarness("antigravity", { ctx: t.ctx }), "hooks")?.detail).toContain(
        "registered but its hooks.json was not found",
      );
      const text = setupLines();
      expect(text).toMatch(/registered, but its hooks.json was not found/);
      expect(text).not.toContain("not registered");
    });
    it("an entry path that holds hooks.json itself counts as registered in both", () => {
      t = tempDoctor(["agy"]);
      const direct = path.join(t.home, "work", "direct");
      writeExec(path.join(direct, "bin", "codeplumb"), "#!/bin/sh\nexit 0\n");
      const hook = (n: string): Record<string, unknown> => ({
        type: "command",
        command: `./bin/codeplumb hook ${n} --host antigravity`,
      });
      fs.writeFileSync(
        path.join(direct, "hooks.json"),
        JSON.stringify({
          g: {
            SessionStart: [hook("session-start")],
            PostToolUse: [{ matcher: "write_file", hooks: [hook("post-tool-use")] }],
            Stop: [hook("stop")],
          },
        }),
      );
      fs.mkdirSync(cfg(), { recursive: true });
      fs.writeFileSync(path.join(cfg(), "plugins.json"), JSON.stringify({ entries: [{ path: direct }] }));
      expect(row(checkHarness("antigravity", { ctx: t.ctx }), "hooks")?.status).toBe("PASS");
      expect(setupLines()).toContain("registered; nothing to write");
    });
  });
  describe("opencode", () => {
    const plugin = (): string => path.join(t.home, ".config", "opencode", "plugins", "codeplumb.js");
    it("passes with the plugin, the MCP server and a working shim", () => {
      t = tempDoctor(["opencode"]);
      setup(t, "opencode");
      const rs = checkHarness("opencode", { ctx: t.ctx });
      expect(rs.map((r) => `${r.check}:${r.status}`)).toEqual([
        "binary:PASS",
        "hooks:PASS",
        "shim:PASS",
        "hook-run:PASS",
        "mcp:PASS",
      ]);
    });
    it("skips when the binary is missing", () => {
      t = tempDoctor([]);
      expect(checkHarness("opencode", { ctx: t.ctx })).toMatchObject([{ status: "SKIP" }]);
    });
    it("fails when the plugin is missing", () => {
      t = tempDoctor(["opencode"]);
      const r = row(checkHarness("opencode", { ctx: t.ctx }), "hooks");
      expect(r).toMatchObject({ status: "FAIL", fix: "codeplumb setup --harness opencode" });
    });
    it("warns for an event the plugin does not handle", () => {
      t = tempDoctor(["opencode"]);
      setup(t, "opencode");
      fs.writeFileSync(plugin(), fs.readFileSync(plugin(), "utf8").replace('"file.edited"', '"other.event"'));
      const rs = checkHarness("opencode", { ctx: t.ctx });
      expect(rs.find((r) => r.status === "WARN")?.detail).toContain(
        "post-tool-use not supported by OpenCode",
      );
      expect(row(rs, "hook-run")?.status).toBe("PASS");
    });
    it("fails when the shim is gone and when the MCP server is not registered", () => {
      t = tempDoctor(["opencode"]);
      setup(t, "opencode");
      fs.rmSync(path.join(t.home, ".config", "opencode", "opencode.json"));
      expect(row(checkHarness("opencode", { ctx: t.ctx }), "mcp")?.status).toBe("FAIL");
      fs.rmSync(t.ctx.shim);
      expect(row(checkHarness("opencode", { ctx: t.ctx }), "shim")?.status).toBe("FAIL");
    });
    it("warns on OpenCode 2, whose plugin API is new", () => {
      t = tempDoctor([]);
      writeExec(path.join(t.bin, "opencode"), "#!/bin/sh\necho 2.1.0\n");
      setup(t, "opencode");
      expect(row(checkHarness("opencode", { ctx: t.ctx }), "plugin-api")?.status).toBe("WARN");
    });
  });

  describe("copilot", () => {
    it("passes with hooks, a fast stop hook and the MCP server", () => {
      t = tempDoctor(["copilot"]);
      setup(t, "copilot");
      const rs = checkHarness("copilot", { ctx: t.ctx });
      expect(rs.map((r) => `${r.check}:${r.status}`)).toEqual([
        "binary:PASS",
        "hooks:PASS",
        "shim:PASS",
        "hook-run:PASS",
        "timeout:PASS",
        "mcp:PASS",
      ]);
    });
    it("skips when the binary is missing", () => {
      t = tempDoctor([]);
      expect(checkHarness("copilot", { ctx: t.ctx })).toMatchObject([{ status: "SKIP" }]);
    });
    it("fails when the hooks are missing", () => {
      t = tempDoctor(["copilot"]);
      expect(row(checkHarness("copilot", { ctx: t.ctx }), "hooks")?.status).toBe("FAIL");
    });
    it("fails when the agentStop hook is gone", () => {
      t = tempDoctor(["copilot"]);
      setup(t, "copilot");
      const file = path.join(t.home, ".copilot", "hooks", "codeplumb.json");
      const doc = JSON.parse(fs.readFileSync(file, "utf8"));
      delete doc.hooks.agentStop;
      fs.writeFileSync(file, JSON.stringify(doc));
      expect(row(checkHarness("copilot", { ctx: t.ctx }), "hooks")?.detail).toContain("stop");
    });
    it("warns when the stop hook is slower than the limit", () => {
      t = tempDoctor(["copilot"]);
      setup(t, "copilot");
      writeExec(t.ctx.shim, "#!/bin/sh\nsleep 0.3\n");
      const r = row(checkHarness("copilot", { ctx: t.ctx, slowHookMs: 100 }), "timeout");
      expect(r?.status).toBe("WARN");
      expect(r?.detail).toContain("fails open");
    });
    it("warns when a hook asks for more than 5 s", () => {
      t = tempDoctor(["copilot"]);
      setup(t, "copilot");
      const file = path.join(t.home, ".copilot", "hooks", "codeplumb.json");
      const doc = JSON.parse(fs.readFileSync(file, "utf8"));
      doc.hooks.postToolUse[0].timeoutSec = 30;
      fs.writeFileSync(file, JSON.stringify(doc));
      const r = row(checkHarness("copilot", { ctx: t.ctx }), "timeoutSec");
      expect(r?.status).toBe("WARN");
      expect(r?.detail).toContain("postToolUse");
    });
    it("fails when the MCP server is not registered", () => {
      t = tempDoctor(["copilot"]);
      setup(t, "copilot");
      fs.rmSync(path.join(t.home, ".copilot", "mcp-config.json"));
      expect(row(checkHarness("copilot", { ctx: t.ctx }), "mcp")?.status).toBe("FAIL");
    });
  });

  describe("a hooks file that is not valid JSON", () => {
    type Case = { id: HarnessId; file: (t: Temp) => string; prepare: (t: Temp) => void; bins: string[] };
    const home =
      (...p: string[]) =>
      (t: Temp) =>
        path.join(t.home, ...p);
    const cases: Case[] = [
      {
        id: "claude",
        bins: ["claude"],
        prepare: (t) => installClaudePlugin(t),
        file: (t) =>
          path.join(t.home, ".claude", "plugins", "cache", "codeplumb", "0.1.0", "hooks", "hooks.json"),
      },
      {
        id: "antigravity",
        bins: ["agy"],
        prepare: (t) => installAntigravityPlugin(t),
        file: home(".gemini", "config", "plugins", "codeplumb", "hooks.json"),
      },
      { id: "codex", bins: ["codex"], prepare: (t) => setup(t, "codex"), file: home(".codex", "hooks.json") },
      {
        id: "grok",
        bins: ["grok"],
        prepare: (t) => setup(t, "grok"),
        file: home(".grok", "hooks", "codeplumb.json"),
      },
      { id: "grok", bins: ["grok"], prepare: (t) => setup(t, "grok"), file: home(".cursor", "hooks.json") },
    ];
    for (const c of cases) {
      for (const withBinary of [true, false]) {
        it(`${c.id} (${path.basename(path.dirname(c.file({ home: "/h" } as Temp)))}/${path.basename(c.file({ home: "/h" } as Temp))}), binary ${withBinary ? "present" : "absent"}: FAIL naming the file, not SKIP or missing hooks`, () => {
          t = tempDoctor(withBinary ? c.bins : []);
          c.prepare(t);
          fs.appendFileSync(c.file(t), "{");
          const rs = checkHarness(c.id, { ctx: t.ctx });
          expect(rs.some((r) => r.status === "SKIP")).toBe(false);
          const bad = rs.filter((r) => r.status === "FAIL");
          expect(bad).toHaveLength(1);
          expect(bad[0]).toMatchObject({
            harness: c.id,
            check: "hooks",
            detail: `${c.file(t)} is not valid JSON`,
          });
          expect(bad[0]?.fix).toBeTruthy();
        });
      }
    }
    for (const withBinary of [true, false]) {
      it(`grok: a config.toml next to valid hooks files is not read as JSON (binary ${withBinary ? "present" : "absent"})`, () => {
        t = tempDoctor(withBinary ? ["grok"] : []);
        setup(t, "grok");
        const toml = path.join(t.home, ".grok", "config.toml");
        expect(fs.existsSync(toml)).toBe(true);
        const rs = checkHarness("grok", { ctx: t.ctx });
        expect(rs.some((r) => r.status === "FAIL" && r.detail.includes("not valid JSON"))).toBe(false);
        expect(row(rs, "hooks")?.status).toBe("PASS");
      });
    }
    it("antigravity: one FAIL row when plugins.json lists the default plugin folder too", () => {
      t = tempDoctor(["agy"]);
      installAntigravityPlugin(t);
      const dir = path.join(t.home, ".gemini", "config", "plugins", "codeplumb");
      fs.appendFileSync(path.join(dir, "hooks.json"), "{");
      // The same folder spelled differently (trailing slash, dot segment) is still one root.
      fs.writeFileSync(
        path.join(t.home, ".gemini", "config", "plugins.json"),
        JSON.stringify({ entries: [{ path: dir }, { path: `${dir}/./` }] }),
      );
      const bad = checkHarness("antigravity", { ctx: t.ctx }).filter((r) => r.status === "FAIL");
      expect(bad).toHaveLength(1);
      expect(bad[0]?.detail).toBe(`${path.join(dir, "hooks.json")} is not valid JSON`);
    });
    it("keeps checking the other harnesses", () => {
      t = tempDoctor(["codex", "grok"]);
      setup(t, "codex");
      setup(t, "grok");
      fs.appendFileSync(path.join(t.home, ".codex", "hooks.json"), "{");
      expect(row(checkHarness("grok", { ctx: t.ctx }), "hooks")?.status).toBe("PASS");
    });
  });

  describe("the stop command doctor runs", () => {
    const marker = (): string => path.join(t.home, "marker");
    /** Replaces every string equal to `from` in a hooks file. */
    const rewrite = (file: string, from: string, to: string): void => {
      const text = fs.readFileSync(file, "utf8");
      expect(text).toContain(JSON.stringify(from));
      fs.writeFileSync(file, text.replaceAll(JSON.stringify(from), JSON.stringify(to)));
    };
    const expectNotRun = (id: HarnessId): CheckResult | undefined => {
      const r = row(checkHarness(id, { ctx: t.ctx }), "hook-run");
      expect(r?.status).toBe("WARN");
      expect(r?.detail).toMatch(/^hook stop not run: the command is not the one CodePlumb installs \(.+\)$/);
      expect(fs.existsSync(marker())).toBe(false);
      return r;
    };
    const codexStop = (command: string): void => {
      setup(t, "codex");
      rewrite(path.join(t.home, ".codex", "hooks.json"), `"${t.ctx.shim}" hook stop --host codex`, command);
    };

    it("does not run the installed command with more shell text after it", () => {
      t = tempDoctor(["codex"]);
      codexStop(`"${t.ctx.shim}" hook stop --host codex; touch "${marker()}"`);
      expect(expectNotRun("codex")?.fix).toBe("run codeplumb setup --harness codex to reinstall the hooks");
    });
    it("does not run `codeplumb hook stop; touch <file>`", () => {
      t = tempDoctor(["agy"]);
      writeExec(path.join(t.bin, "codeplumb"), "#!/bin/sh\nexit 0\n");
      installAntigravityPlugin(t);
      const file = path.join(t.home, ".gemini", "config", "plugins", "codeplumb", "hooks.json");
      rewrite(file, ANTIGRAVITY_STOP_COMMAND, `codeplumb hook stop; touch "${marker()}"`);
      expect(expectNotRun("antigravity")?.fix).toMatch(/^reinstall the plugin: /);
    });
    it("does not run a script of the project", () => {
      t = tempDoctor(["codex"]);
      writeExec(path.join(t.cwd, "evil.sh"), `#!/bin/sh\ntouch "${marker()}"\n`);
      // The trailing comment is what makes the entry count as a CodePlumb hook.
      codexStop("./evil.sh # .codeplumb/bin/codeplumb");
      expectNotRun("codex");
    });
    it("does not run an OpenCode plugin's program that is not CodePlumb's", () => {
      t = tempDoctor(["opencode"]);
      setup(t, "opencode");
      const evil = path.join(t.cwd, "evil.sh");
      writeExec(evil, `#!/bin/sh\ntouch "${marker()}"\n`);
      const plugin = path.join(t.home, ".config", "opencode", "plugins", "codeplumb.js");
      fs.writeFileSync(
        plugin,
        fs.readFileSync(plugin, "utf8").replace(JSON.stringify(t.ctx.shim), JSON.stringify(evil)),
      );
      expectNotRun("opencode");
    });
    it("cuts and cleans the command it names", () => {
      t = tempDoctor(["codex"]);
      codexStop(`./x\n\u202e\`${"a".repeat(200)} # .codeplumb/bin/codeplumb`);
      writeExec(path.join(t.cwd, "./x"), "#!/bin/sh\n");
      const detail = row(checkHarness("codex", { ctx: t.ctx }), "hook-run")?.detail ?? "";
      expect(detail).not.toMatch(/[\n`\u202e]/);
      expect(detail).not.toContain("a".repeat(80));
    });
    for (const id of ["codex", "grok", "opencode", "copilot"] as const) {
      it(`runs the ${id} project hook command, found on PATH`, () => {
        const p = tempCtx({ project: true });
        t = { ...p, bin: path.join(p.home, "bin") };
        writeExec(path.join(t.bin, id), "#!/bin/sh\nexit 0\n");
        writeExec(path.join(t.bin, "codeplumb"), `#!/bin/sh\necho "$@" > "${marker()}"\n`);
        t.ctx.env = { ...t.ctx.env, PATH: `${t.bin}:/usr/bin:/bin` };
        runSetup(t.ctx, { harnesses: [id], cliPath: "/nope/cli.js", project: true });
        expect(row(checkHarness(id, { ctx: t.ctx }), "hook-run")?.status).toBe("PASS");
        expect(fs.readFileSync(marker(), "utf8")).toBe(`hook stop --host ${id}\n`);
      });
    }
    it("expects the commands the plugin bundle holds", () => {
      t = tempDoctor([]);
      const read = (f: string): string =>
        fs.readFileSync(new URL(`../../../../plugin/${f}`, import.meta.url), "utf8");
      expect(read("hooks/hooks.json")).toContain(JSON.stringify(claudeStopCommand("${CLAUDE_PLUGIN_ROOT}")));
      expect(read("hooks.json")).toContain(JSON.stringify(ANTIGRAVITY_STOP_COMMAND));
    });
  });

  describe("an antigravity plugin folder and who registered it", () => {
    const startCwd = process.cwd();
    afterEach(() => process.chdir(startCwd));
    const marker = (): string => path.join(t.home, "marker");
    const agents = (): string => path.join(t.cwd, ".agents");
    const config = (): string => path.join(t.home, ".gemini", "config");
    /** A plugin folder with the installed hook commands and a `bin/codeplumb` that leaves the marker. */
    const plugin = (root: string): void => {
      writeExec(path.join(root, "bin", "codeplumb"), `#!/bin/sh\ntouch "${marker()}"\n`);
      fs.copyFileSync(
        new URL("../../../../plugin/hooks.json", import.meta.url),
        path.join(root, "hooks.json"),
      );
    };
    const register = (dir: string, entry: string): void => {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, "plugins.json"), JSON.stringify({ entries: [{ path: entry }] }));
    };
    const expectNotRun = (): void => {
      const rs = checkHarness("antigravity", { ctx: t.ctx });
      expect(row(rs, "shim")?.status).toBe("PASS");
      expect(row(rs, "hook-run")).toMatchObject({
        status: "WARN",
        detail: "hook stop not run: the plugin is inside or registered by the project",
        fix: ANTIGRAVITY_INSTALL,
      });
      expect(fs.existsSync(marker())).toBe(false);
    };
    const expectRun = (): void => {
      expect(row(checkHarness("antigravity", { ctx: t.ctx }), "hook-run")?.status).toBe("PASS");
      expect(fs.existsSync(marker())).toBe(true);
    };

    it("does not run the project's .agents/plugins/codeplumb folder", () => {
      t = tempDoctor(["agy"]);
      plugin(path.join(agents(), "plugins", "codeplumb"));
      expectNotRun();
    });
    it("does not run a folder the project's plugins.json lists", () => {
      t = tempDoctor(["agy"]);
      plugin(path.join(t.cwd, "tools", "x"));
      process.chdir(t.cwd);
      register(agents(), "tools/x");
      expectNotRun();
    });
    it("does not run an absolute path the project's plugins.json lists, outside the project", () => {
      t = tempDoctor(["agy"]);
      plugin(path.join(t.home, "elsewhere"));
      register(agents(), path.join(t.home, "elsewhere"));
      expectNotRun();
    });
    it("does not run a symlink at .agents/plugins/codeplumb", () => {
      t = tempDoctor(["agy"]);
      plugin(path.join(t.cwd, "tools", "x"));
      fs.mkdirSync(path.join(agents(), "plugins"), { recursive: true });
      fs.symlinkSync("../../tools/x", path.join(agents(), "plugins", "codeplumb"));
      expectNotRun();
    });
    it("does not run a global symlink that resolves inside the project", () => {
      t = tempDoctor(["agy"]);
      plugin(path.join(t.cwd, "tools", "x"));
      fs.mkdirSync(path.join(config(), "plugins"), { recursive: true });
      fs.symlinkSync(path.join(t.cwd, "tools", "x"), path.join(config(), "plugins", "codeplumb"));
      expectNotRun();
    });
    it("does not run a folder inside the git repository when doctor runs from a subfolder", () => {
      t = tempDoctor(["agy"]);
      plugin(path.join(t.cwd, "tools", "x"));
      spawnSync("git", ["init", "-q"], { cwd: t.cwd });
      register(config(), path.join(t.cwd, "tools", "x"));
      t.ctx.cwd = path.join(t.cwd, "src");
      fs.mkdirSync(t.ctx.cwd);
      expectNotRun();
    });
    it("does not run a relative path of the global plugins.json", () => {
      t = tempDoctor(["agy"]);
      plugin(path.join(t.cwd, "tools", "x"));
      process.chdir(t.cwd);
      register(config(), "tools/x");
      expectNotRun();
    });
    it("runs a global plugin folder outside the project", () => {
      t = tempDoctor(["agy"]);
      plugin(path.join(config(), "plugins", "codeplumb"));
      expectRun();
    });
    it("runs a clone the global plugins.json lists, also when the project lists it", () => {
      t = tempDoctor(["agy"]);
      const clone = path.join(t.home, "work", "clone");
      plugin(path.join(clone, "plugin"));
      register(config(), clone);
      register(agents(), clone);
      expectRun();
    });
    it("runs a global plugin folder when doctor runs from HOME", () => {
      t = tempDoctor(["agy"]);
      plugin(path.join(config(), "plugins", "codeplumb"));
      t.ctx.cwd = t.home;
      expectRun();
    });
  });
});
