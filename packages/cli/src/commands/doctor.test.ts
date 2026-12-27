import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { Command } from "commander";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type Temp, tempDoctor } from "../doctor/fixtures.testkit.js";
import { findOnPath } from "../setup/detect.js";
import { registerDoctor } from "./doctor.js";
import { registerSetup } from "./setup.js";

describe("codeplumb doctor", () => {
  let t: Temp;
  const prev = {
    HOME: process.env.HOME,
    PATH: process.env.PATH,
    CODEX_HOME: process.env.CODEX_HOME,
    COPILOT_HOME: process.env.COPILOT_HOME,
    XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
  };
  beforeEach(() => {
    delete process.env.CODEX_HOME;
    delete process.env.COPILOT_HOME;
    delete process.env.XDG_CONFIG_HOME;
    process.exitCode = 0;
  });
  afterEach(() => {
    process.env.HOME = prev.HOME;
    process.env.PATH = prev.PATH;
    for (const k of ["CODEX_HOME", "COPILOT_HOME", "XDG_CONFIG_HOME"] as const) {
      if (prev[k] === undefined) delete process.env[k];
      else process.env[k] = prev[k];
    }
    process.exitCode = 0;
    vi.restoreAllMocks();
    t.done();
  });

  const runCli = async (cmd: "setup" | "doctor", ...args: string[]): Promise<string> => {
    let out = "";
    vi.spyOn(process.stdout, "write").mockImplementation((s) => {
      out += String(s);
      return true;
    });
    const program = new Command().exitOverride();
    registerSetup(program);
    registerDoctor(program);
    await program.parseAsync(["node", "codeplumb", cmd, ...args]);
    vi.restoreAllMocks();
    return out;
  };

  const run = async (...args: string[]): Promise<string> => {
    let out = "";
    vi.spyOn(process.stdout, "write").mockImplementation((s) => {
      out += String(s);
      return true;
    });
    const program = new Command().exitOverride();
    registerDoctor(program);
    await program.parseAsync(["node", "codeplumb", "doctor", ...args]);
    return out;
  };

  it("exits 1 and prints JSON when a harness has no hooks", async () => {
    t = tempDoctor(["codex"]);
    process.env.HOME = t.home;
    process.env.PATH = t.ctx.env.PATH as string;
    const out = JSON.parse(await run("--json", "--harness", "codex"));
    expect(out.ok).toBe(false);
    expect(out.results.find((r: { check: string }) => r.check === "hooks").status).toBe("FAIL");
    expect(process.exitCode).toBe(1);
  });

  it("exits 0 when nothing fails, listing every harness", async () => {
    t = tempDoctor([]);
    process.env.HOME = t.home;
    process.env.PATH = t.ctx.env.PATH as string;
    const out = await run();
    expect(process.exitCode).toBe(0);
    for (const h of ["claude", "codex", "antigravity", "grok", "opencode", "copilot"])
      expect(out).toContain(h);
    expect(out).toContain("SKIP");
    expect(fs.existsSync(path.join(t.home, ".codeplumb"))).toBe(false);
  });
  describe("--deps", () => {
    const startCwd = process.cwd();
    afterEach(() => process.chdir(startCwd));

    it("prints one error line and exits 1 outside a git repo", async () => {
      t = tempDoctor([]);
      process.env.HOME = t.home;
      process.chdir(fs.realpathSync(t.cwd));
      let err = "";
      vi.spyOn(process.stderr, "write").mockImplementation((s) => {
        err += String(s);
        return true;
      });
      const out = await run("--deps");
      expect(out).toBe("");
      expect(err.trim().split("\n")).toHaveLength(1);
      expect(process.exitCode).toBe(1);
    });

    it("lists only the dependency rows, with install in --json", async () => {
      t = tempDoctor([]);
      process.env.HOME = t.home;
      process.env.PATH = t.ctx.env.PATH as string;
      const root = fs.realpathSync(t.cwd);
      spawnSync("git", ["init", "-q"], { cwd: root });
      fs.writeFileSync(path.join(root, "a.go"), "package a\n");
      process.chdir(root);
      // git and nothing else on PATH: a machine with `go` in /usr/bin would have no toolchain row.
      fs.symlinkSync(findOnPath("git", { PATH: "/usr/bin:/bin" }) as string, path.join(t.bin, "git"));
      process.env.PATH = t.bin;
      const out = JSON.parse(await run("--deps", "--json")) as {
        ok: boolean;
        results: { harness: string; check: string; status: string }[];
      };
      expect(out.results.every((r) => r.harness === "precise")).toBe(true);
      expect(out.results.map((r) => r.check)).toEqual(["go", "go-toolchain"]);
      expect(out.ok).toBe(true);
      expect(process.exitCode).toBe(0);
    });
  });
  describe("project hooks written by `setup --project`", () => {
    const startCwd = process.cwd();
    afterEach(() => process.chdir(startCwd));
    const prepare = (bins: string[]): string => {
      t = tempDoctor(bins);
      process.env.HOME = t.home;
      // No `codeplumb` on PATH: only the fake harness binaries.
      process.env.PATH = t.ctx.env.PATH as string;
      return fs.realpathSync(t.cwd);
    };

    it("counts them as installed: WARN about PATH, no FAIL, exit 0", async () => {
      process.chdir(prepare(["codex", "grok"]));
      await runCli("setup", "--project", "--harness", "codex,grok");
      expect(fs.existsSync(path.join(t.home, ".codex"))).toBe(false);
      process.exitCode = 0;
      const out = JSON.parse(await runCli("doctor", "--json", "--harness", "codex,grok")) as {
        results: { harness: string; check: string; status: string; detail: string }[];
      };
      expect(out.results.filter((r) => r.status === "FAIL")).toEqual([]);
      for (const h of ["codex", "grok"]) {
        const shim = out.results.find((r) => r.harness === h && r.check === "shim");
        expect(shim?.status).toBe("WARN");
        expect(shim?.detail).toContain("project hooks are installed but codeplumb is not on PATH");
      }
      expect(process.exitCode).toBe(0);
    });

    it("are found from a subfolder of the git repo", async () => {
      const root = prepare(["codex"]);
      process.chdir(root);
      await runCli("setup", "--project", "--harness", "codex");
      spawnSync("git", ["init", "-q"], { cwd: root });
      fs.mkdirSync(path.join(root, "src", "deep"), { recursive: true });
      process.chdir(path.join(root, "src", "deep"));
      process.exitCode = 0;
      const out = JSON.parse(await runCli("doctor", "--json", "--harness", "codex")) as {
        results: { check: string; status: string }[];
      };
      expect(out.results.filter((r) => r.status === "FAIL")).toEqual([]);
      expect(process.exitCode).toBe(0);
    });

    it("leave a harness with hooks in neither home nor project as a FAIL", async () => {
      process.chdir(prepare(["codex", "grok"]));
      await runCli("setup", "--project", "--harness", "codex");
      process.exitCode = 0;
      const out = JSON.parse(await runCli("doctor", "--json", "--harness", "codex,grok")) as {
        results: { harness: string; check: string; status: string }[];
      };
      expect(out.results.find((r) => r.harness === "grok" && r.check === "hooks")?.status).toBe("FAIL");
      expect(out.results.find((r) => r.harness === "codex" && r.check === "hooks")?.status).toBe("PASS");
      expect(process.exitCode).toBe(1);
    });
  });
});
