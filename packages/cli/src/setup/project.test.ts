import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { HARNESS_IDS } from "./detect.js";
import { MISSING_NOTE, readIfExists } from "./files.js";
import { snapshot, tempCtx } from "./harness.testkit.js";
import { runSetup, runSetupUninstall } from "./index.js";

const SHIM_IDS = ["codex", "grok", "opencode", "copilot"] as const;
const opts = { cliPath: "/nope/cli.js", project: true };

/** Every `command` or `bash` string in the project's hook files. */
function projectCommands(cwd: string): string[] {
  const out: string[] = [];
  const walk = (v: unknown): void => {
    if (Array.isArray(v)) for (const x of v) walk(x);
    else if (v !== null && typeof v === "object")
      for (const [k, x] of Object.entries(v)) {
        if ((k === "command" || k === "bash") && typeof x === "string") out.push(x);
        else walk(x);
      }
  };
  for (const [rel, text] of Object.entries(snapshot(cwd)))
    if (rel.endsWith(".json") && /hooks/.test(rel)) walk(JSON.parse(text));
  return out;
}

describe("setup --project", () => {
  it("writes nothing under HOME", () => {
    const t = tempCtx({ project: true });
    try {
      runSetup(t.ctx, { ...opts, harnesses: [...SHIM_IDS] });
      expect(fs.readdirSync(t.home)).toEqual([]);
    } finally {
      t.done();
    }
  });

  it("calls codeplumb from PATH, never a home path", () => {
    const t = tempCtx({ project: true });
    try {
      runSetup(t.ctx, { ...opts, harnesses: ["codex", "grok", "copilot"] });
      const commands = projectCommands(t.cwd);
      expect(commands.length).toBeGreaterThan(0);
      for (const c of commands) {
        expect(c).not.toContain(t.home);
        expect(c).not.toContain(".codeplumb/bin");
        expect(c).toContain("exec codeplumb hook ");
      }
      expect(readIfExists(path.join(t.cwd, ".opencode", "plugins", "codeplumb.js"))).toBeUndefined();
      runSetup(t.ctx, { ...opts, harnesses: ["opencode"] });
      const plugin = fs.readFileSync(path.join(t.cwd, ".opencode", "plugins", "codeplumb.js"), "utf8");
      expect(plugin).toContain('const SHIM = "codeplumb";');
      expect(plugin).not.toContain(t.home);
    } finally {
      t.done();
    }
  });

  it("a hook exits 0 with a one-line install note when codeplumb is missing", () => {
    const t = tempCtx({ project: true });
    try {
      runSetup(t.ctx, { ...opts, harnesses: ["codex"] });
      const [command] = projectCommands(t.cwd);
      const r = spawnSync("sh", ["-c", command as string], {
        env: { PATH: "/usr/bin:/bin" },
        input: "{}",
        encoding: "utf8",
      });
      expect(r.status).toBe(0);
      expect(r.stderr.trim()).toBe(MISSING_NOTE);
      expect(r.stderr.trim().split("\n")).toHaveLength(1);
    } finally {
      t.done();
    }
  });

  it("passes the exit code of a found codeplumb through (2 blocks)", () => {
    const t = tempCtx({ project: true });
    try {
      runSetup(t.ctx, { ...opts, harnesses: ["codex"] });
      const [command] = projectCommands(t.cwd);
      const bin = path.join(t.home, "bin");
      fs.mkdirSync(bin);
      fs.writeFileSync(path.join(bin, "codeplumb"), "#!/bin/sh\nexit 2\n", { mode: 0o755 });
      const r = spawnSync("sh", ["-c", command as string], {
        env: { PATH: `${bin}:/usr/bin:/bin` },
        input: "{}",
        encoding: "utf8",
      });
      expect(r.status).toBe(2);
    } finally {
      t.done();
    }
  });

  it("uninstall removes the project hooks and MCP entry it wrote", () => {
    const t = tempCtx({ project: true });
    try {
      runSetup(t.ctx, { ...opts, harnesses: ["copilot", "opencode"] });
      expect(projectCommands(t.cwd).length).toBeGreaterThan(0);
      runSetupUninstall(t.ctx);
      expect(snapshot(t.cwd)).toEqual({});
      expect(fs.readdirSync(t.home)).toEqual([]);
    } finally {
      t.done();
    }
  });

  it("the project setup.json holds project-relative paths only, and uninstall deletes it", () => {
    const t = tempCtx({ project: true });
    try {
      runSetup(t.ctx, { ...opts, harnesses: ["copilot", "opencode"] });
      const file = path.join(t.cwd, ".codeplumb", "setup.json");
      const text = fs.readFileSync(file, "utf8");
      expect(JSON.parse(text).mcp).toEqual([".github/mcp.json", "opencode.json"]);
      expect(text).not.toContain(t.cwd);
      expect(text).not.toContain(t.home);
      runSetupUninstall(t.ctx);
      expect(fs.existsSync(file)).toBe(false);
    } finally {
      t.done();
    }
  });

  it("Copilot project hooks use the bash field only (no POSIX snippet in the cross-platform field)", () => {
    const t = tempCtx({ project: true });
    try {
      runSetup(t.ctx, { ...opts, harnesses: ["copilot"] });
      const doc = JSON.parse(
        fs.readFileSync(path.join(t.cwd, ".github", "hooks", "codeplumb.json"), "utf8"),
      ) as {
        hooks: Record<string, Record<string, unknown>[]>;
      };
      const entries = Object.values(doc.hooks).flat();
      expect(entries).toHaveLength(3);
      for (const e of entries) {
        expect(e.command).toBeUndefined();
        expect(String(e.bash)).toContain("exec codeplumb hook ");
      }
    } finally {
      t.done();
    }
  });

  it("the install note holds no single quote (it is single-quoted in the hook command)", () => {
    expect(MISSING_NOTE).not.toContain("'");
  });

  it("keeps the user-level shim command", () => {
    const t = tempCtx();
    try {
      runSetup(t.ctx, { ...opts, project: false, harnesses: ["codex"] });
      const hooks = fs.readFileSync(path.join(t.home, ".codex", "hooks.json"), "utf8");
      expect(hooks).toContain(t.ctx.shim);
      expect(fs.existsSync(t.ctx.shim)).toBe(true);
      expect(HARNESS_IDS.length).toBeGreaterThan(0);
    } finally {
      t.done();
    }
  });
});
