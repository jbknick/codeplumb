import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Command } from "commander";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { assertTempHome } from "../hooks/testkit.js";
import { registerSetup } from "./setup.js";

describe("codeplumb setup", () => {
  let root: string;
  const prev = {
    HOME: process.env.HOME,
    PATH: process.env.PATH,
    CODEX_HOME: process.env.CODEX_HOME,
    cwd: process.cwd(),
  };
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "cp-setupcmd-"));
    fs.mkdirSync(path.join(root, "home", ".codex"), { recursive: true });
    process.env.HOME = path.join(root, "home");
    process.env.PATH = "";
    delete process.env.CODEX_HOME;
    process.chdir(root);
    assertTempHome();
  });
  afterEach(() => {
    process.chdir(prev.cwd);
    process.env.HOME = prev.HOME;
    process.env.PATH = prev.PATH;
    if (prev.CODEX_HOME === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = prev.CODEX_HOME;
    vi.restoreAllMocks();
    fs.rmSync(root, { recursive: true, force: true });
  });

  const run = async (...args: string[]): Promise<string> => {
    let out = "";
    vi.spyOn(process.stdout, "write").mockImplementation((s) => {
      out += String(s);
      return true;
    });
    const program = new Command().exitOverride();
    registerSetup(program);
    await program.parseAsync(["node", "codeplumb", "setup", ...args]);
    return out;
  };

  it("--dry-run prints the planned writes and writes nothing", async () => {
    const out = await run("--dry-run");
    expect(out).toContain("would write");
    expect(out).toContain(path.join(root, "home", ".codex", "hooks.json"));
    expect(fs.readdirSync(path.join(root, "home", ".codex"))).toEqual([]);
  });

  it("sets up the detected harness, and --harness picks one", async () => {
    await run();
    expect(fs.existsSync(path.join(root, "home", ".codex", "hooks.json"))).toBe(true);
    expect(fs.existsSync(path.join(root, "home", ".grok"))).toBe(false);
    await run("--harness", "grok");
    expect(fs.existsSync(path.join(root, "home", ".grok", "config.toml"))).toBe(true);
    process.exitCode = 0;
  });

  it("rejects an unknown harness", async () => {
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    await run("--harness", "vim");
    expect(process.exitCode).toBe(1);
    process.exitCode = 0;
  });

  const writtenFiles = (dir: string): Record<string, string> => {
    const out: Record<string, string> = {};
    const walk = (d: string): void => {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        const f = path.join(d, e.name);
        if (e.isDirectory()) walk(f);
        else out[f] = fs.readFileSync(f, "utf8");
      }
    };
    walk(dir);
    return out;
  };
  const registerAntigravity = (): void => {
    const dir = path.join(root, "home", ".gemini", "config");
    fs.mkdirSync(dir, { recursive: true });
    // A real clone, as doctor resolves it: the entry's path holds `plugin/hooks.json` with a CodePlumb hook.
    const clone = path.join(root, "work", "clone");
    fs.mkdirSync(path.join(clone, "plugin"), { recursive: true });
    fs.writeFileSync(
      path.join(clone, "plugin", "hooks.json"),
      JSON.stringify({
        g: { Stop: [{ type: "command", command: "./bin/codeplumb hook stop --host antigravity" }] },
      }),
    );
    fs.writeFileSync(path.join(dir, "plugins.json"), JSON.stringify({ entries: [{ path: clone }] }));
  };
  const listed = (out: string): string[] =>
    out
      .split("\n")
      .map((l) => /^\s*(?:would write|wrote) (.+)$/.exec(l)?.[1])
      .filter((f): f is string => f !== undefined)
      .sort();

  it("--dry-run lists every file setup writes, the Antigravity state file included", async () => {
    registerAntigravity();
    const home = path.join(root, "home");
    const before = writtenFiles(home);
    const plan = listed(await run("--dry-run", "--harness", "codex,antigravity"));
    expect(plan).toContain(path.join(home, ".codeplumb", "setup.json"));
    expect(writtenFiles(home)).toEqual(before);
    const done = listed(await run("--harness", "codex,antigravity"));
    expect(done).toEqual(plan);
    const after = writtenFiles(home);
    const touched = Object.keys(after).filter((f) => before[f] !== after[f] && !f.endsWith(".codeplumb.bak"));
    expect(touched.sort()).toEqual(plan);
    // A second run changes nothing and lists nothing.
    expect(listed(await run("--harness", "codex,antigravity"))).toEqual([]);
  });

  it.skipIf(process.getuid?.() === 0)(
    "on a read-only home names every file it could not write and writes none",
    async () => {
      registerAntigravity();
      const home = path.join(root, "home");
      const plan = listed(await run("--dry-run", "--harness", "codex,grok,antigravity"));
      expect(plan.length).toBeGreaterThan(3);
      const before = writtenFiles(home);
      const err: string[] = [];
      vi.spyOn(process.stderr, "write").mockImplementation((s) => {
        err.push(String(s));
        return true;
      });
      const modes = [
        home,
        path.join(home, ".codex"),
        path.join(home, ".gemini", "config"),
        path.join(home, ".gemini"),
      ];
      for (const d of modes) fs.chmodSync(d, 0o555);
      try {
        process.exitCode = undefined;
        await run("--harness", "codex,grok,antigravity");
        expect(process.exitCode).toBe(1);
      } finally {
        process.exitCode = undefined;
        for (const d of modes) fs.chmodSync(d, 0o755);
      }
      const lines = err
        .join("")
        .split("\n")
        .filter((l) => l.startsWith("codeplumb: cannot write "));
      for (const f of plan) expect(lines.some((l) => l.includes(f))).toBe(true);
      expect(lines).toHaveLength(plan.length);
      expect(writtenFiles(home)).toEqual(before);
    },
  );
});
