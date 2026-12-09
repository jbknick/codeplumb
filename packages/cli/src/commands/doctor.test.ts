import fs from "node:fs";
import path from "node:path";
import { Command } from "commander";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type Temp, tempDoctor } from "../doctor/fixtures.testkit.js";
import { registerDoctor } from "./doctor.js";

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
});
