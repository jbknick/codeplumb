import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { snapshot, tempCtx } from "./harness.testkit.js";
import { runSetup, runSetupUninstall } from "./index.js";
import { recordAntigravity } from "./state.js";

let done: (() => void) | undefined;
afterEach(() => {
  done?.();
  vi.unstubAllEnvs();
});

const all = ["codex", "grok", "opencode", "copilot"] as const;
const opts = { harnesses: [...all], cliPath: "/x/cli.js", nodePath: "/x/node" };

/** Every file under `dir`, as relative paths. */
const files = (dir: string): string[] => Object.keys(snapshot(dir));

describe("uninstall leftovers", () => {
  it("leaves no backup, shim, setup.json or trust entry once no harness is set up", () => {
    // Each of these, when set (a CI runner sets XDG_CONFIG_HOME), moves a harness's config out of the temporary home.
    for (const k of ["CODEX_HOME", "COPILOT_HOME", "XDG_CONFIG_HOME"]) vi.stubEnv(k, undefined);
    const t = tempCtx();
    done = t.done;
    const dir = path.join(t.home, ".codex");
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, "config.toml"), 'model = "x"\n');
    fs.writeFileSync(path.join(dir, "hooks.json"), "{}\n");
    runSetup(t.ctx, opts);
    const hooksFile = path.join(dir, "hooks.json");
    fs.appendFileSync(
      path.join(dir, "config.toml"),
      `\n[hooks.state."${hooksFile}:stop:0:0"]\ntrusted_hash = "abc"\n\n[other]\nk = 1\n`,
    );
    fs.mkdirSync(path.join(t.home, ".config", "opencode"), { recursive: true });
    recordAntigravity(t.home);
    runSetupUninstall(t.ctx);
    const left = files(t.home);
    expect(left.filter((f) => f.endsWith(".codeplumb.bak"))).toEqual([]);
    expect(left.filter((f) => f.startsWith(path.join(".codeplumb", "bin")))).toEqual([]);
    expect(left).not.toContain(path.join(".codeplumb", "setup.json"));
    const toml = fs.readFileSync(path.join(dir, "config.toml"), "utf8");
    expect(toml).not.toContain("hooks.state");
    expect(toml).not.toContain("codeplumb");
    expect(toml).toContain('model = "x"');
    expect(toml).toContain("[other]\nk = 1");
  });

  it("removes the backup of an empty or {} original hooks.json", () => {
    for (const original of ["", "{}", "{}\n"]) {
      const t = tempCtx();
      const dir = path.join(t.home, ".codex");
      fs.mkdirSync(dir);
      fs.writeFileSync(path.join(dir, "hooks.json"), original);
      runSetup(t.ctx, { ...opts, harnesses: ["codex"] });
      expect(fs.existsSync(path.join(dir, "hooks.json.codeplumb.bak"))).toBe(true);
      runSetupUninstall(t.ctx);
      expect(files(t.home).filter((f) => f.endsWith(".codeplumb.bak"))).toEqual([]);
      t.done();
    }
  });

  it("keeps the shim while a harness is still set up", () => {
    const t = tempCtx();
    done = t.done;
    runSetup(t.ctx, opts);
    const hooks = path.join(t.home, ".copilot", "hooks", "codeplumb.json");
    // a user file the remover cannot parse keeps its entries, so the shim must stay
    fs.writeFileSync(path.join(t.home, ".codex", "hooks.json"), "{nope .codeplumb/bin/codeplumb");
    runSetupUninstall(t.ctx);
    expect(fs.existsSync(hooks)).toBe(false);
    expect(fs.existsSync(t.ctx.shim)).toBe(true);
  });
});
