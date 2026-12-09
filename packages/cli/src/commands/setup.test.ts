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
});
