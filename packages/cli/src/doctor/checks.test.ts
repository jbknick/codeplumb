import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { recordAntigravity } from "../setup/state.js";
import { checkHarness } from "./checks.js";
import {
  installAntigravityPlugin,
  installClaudePlugin,
  setup,
  type Temp,
  tempDoctor,
  trustCodex,
  writeExec,
} from "./fixtures.testkit.js";
import type { CheckResult } from "./report.js";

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
    it("fails untrusted hooks and says how to re-trust", () => {
      t = tempDoctor(["codex"]);
      setup(t, "codex");
      const r = row(checkHarness("codex", { ctx: t.ctx }), "trust");
      expect(r).toMatchObject({ status: "FAIL", detail: "hooks changed and not re-trusted" });
      expect(r?.fix).toContain("/hooks");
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
  });
});
