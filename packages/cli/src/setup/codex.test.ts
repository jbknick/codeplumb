import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { applyChange, dropBackupIfRestored } from "./files.js";
import { snapshot, tempCtx } from "./harness.testkit.js";
import { runSetup, runSetupUninstall } from "./index.js";

const opts = { harnesses: ["codex" as const], cliPath: "/x/cli.js", nodePath: "/x/node" };
let done: (() => void) | undefined;
afterEach(() => done?.());

describe("codex setup", () => {
  it("writes hooks.json and an MCP block on a fresh HOME", () => {
    const t = tempCtx();
    done = t.done;
    runSetup(t.ctx, opts);
    const hooks = JSON.parse(fs.readFileSync(path.join(t.home, ".codex", "hooks.json"), "utf8"));
    expect(Object.keys(hooks.hooks)).toEqual(["SessionStart", "PostToolUse", "Stop"]);
    expect(hooks.hooks.Stop[0].hooks[0].command).toBe(`"${t.ctx.shim}" hook stop --host codex`);
    const toml = fs.readFileSync(path.join(t.home, ".codex", "config.toml"), "utf8");
    expect(toml).toContain("# >>> codeplumb >>>");
    expect(toml).toContain('[mcp_servers.codeplumb]\ncommand = "npx"\nargs = ["-y", "codeplumb", "mcp"]');
    expect(fs.statSync(t.ctx.shim).mode & 0o111).not.toBe(0);
  });

  it("keeps unrelated config and user hooks, and backs files up once", () => {
    const t = tempCtx();
    done = t.done;
    const dir = path.join(t.home, ".codex");
    fs.mkdirSync(dir);
    const userHooks = { other: 1, hooks: { Stop: [{ hooks: [{ type: "command", command: "echo mine" }] }] } };
    fs.writeFileSync(path.join(dir, "hooks.json"), JSON.stringify(userHooks));
    fs.writeFileSync(path.join(dir, "config.toml"), 'model = "x"\n[profiles.a]\nk = 1\n');
    runSetup(t.ctx, opts);
    const hooks = JSON.parse(fs.readFileSync(path.join(dir, "hooks.json"), "utf8"));
    expect(hooks.other).toBe(1);
    expect(hooks.hooks.Stop).toHaveLength(2);
    expect(hooks.hooks.Stop[0].hooks[0].command).toBe("echo mine");
    const toml = fs.readFileSync(path.join(dir, "config.toml"), "utf8");
    expect(toml.startsWith('model = "x"\n[profiles.a]\nk = 1\n')).toBe(true);
    expect(fs.readFileSync(path.join(dir, "hooks.json.codeplumb.bak"), "utf8")).toBe(
      JSON.stringify(userHooks),
    );
    expect(fs.readFileSync(path.join(dir, "config.toml.codeplumb.bak"), "utf8")).toBe(
      'model = "x"\n[profiles.a]\nk = 1\n',
    );
  });

  it("changes nothing when run twice", () => {
    const t = tempCtx();
    done = t.done;
    fs.mkdirSync(path.join(t.home, ".codex"));
    fs.writeFileSync(path.join(t.home, ".codex", "config.toml"), 'model = "x"\n');
    runSetup(t.ctx, opts);
    const first = snapshot(t.home);
    const lines = runSetup(t.ctx, opts);
    expect(snapshot(t.home)).toEqual(first);
    expect(lines.join("\n")).toContain("already set up");
  });

  it("does not add a second server when the user registered one", () => {
    const t = tempCtx();
    done = t.done;
    fs.mkdirSync(path.join(t.home, ".codex"));
    const own = '[mcp_servers.codeplumb]\ncommand = "mine"\n';
    fs.writeFileSync(path.join(t.home, ".codex", "config.toml"), own);
    runSetup(t.ctx, opts);
    expect(fs.readFileSync(path.join(t.home, ".codex", "config.toml"), "utf8")).toBe(own);
  });

  it("restores the original files on uninstall and removes ones it created", () => {
    const t = tempCtx();
    done = t.done;
    const dir = path.join(t.home, ".codex");
    fs.mkdirSync(dir);
    fs.writeFileSync(
      path.join(dir, "hooks.json"),
      '{ "hooks": {"Stop": [{"hooks":[{"type":"command","command":"mine"}]}]} }\n',
    );
    fs.writeFileSync(path.join(dir, "config.toml"), 'model = "x"\n');
    const before = snapshot(t.home);
    runSetup(t.ctx, opts);
    runSetupUninstall(t.ctx);
    expect(snapshot(t.home)).toEqual(before);

    const t2 = tempCtx();
    runSetup(t2.ctx, opts);
    runSetupUninstall(t2.ctx);
    expect(snapshot(t2.home)).toEqual({});
    t2.done();
  });

  it("dry run prints planned writes and touches nothing", () => {
    const t = tempCtx();
    done = t.done;
    const lines = runSetup(t.ctx, { ...opts, dryRun: true });
    expect(lines.filter((l) => l.includes("would write"))).toHaveLength(3);
    expect(fs.readdirSync(t.home)).toEqual([]);
  });

  it("writes project-level config with --project", () => {
    const t = tempCtx({ project: true });
    done = t.done;
    runSetup(t.ctx, { ...opts, project: true });
    expect(fs.existsSync(path.join(t.cwd, ".codex", "hooks.json"))).toBe(true);
    expect(fs.existsSync(path.join(t.home, ".codex"))).toBe(false);
  });

  it("prints the re-trust step", () => {
    const t = tempCtx();
    done = t.done;
    expect(runSetup(t.ctx, opts).join("\n")).toContain("/hooks");
  });

  it("refuses invalid JSON without writing", () => {
    const t = tempCtx();
    done = t.done;
    fs.mkdirSync(path.join(t.home, ".codex"));
    fs.writeFileSync(path.join(t.home, ".codex", "hooks.json"), "{nope");
    expect(() => runSetup(t.ctx, opts)).toThrow(/not valid JSON/);
  });
});

describe("file helpers", () => {
  it("applyChange then dropBackupIfRestored leaves no backup", () => {
    const t = tempCtx();
    done = t.done;
    const f = path.join(t.home, "a.txt");
    fs.writeFileSync(f, "one");
    applyChange({ file: f, before: "one", after: "two" });
    expect(fs.existsSync(`${f}.codeplumb.bak`)).toBe(true);
    applyChange({ file: f, before: undefined, after: "one" });
    dropBackupIfRestored(f);
    expect(fs.existsSync(`${f}.codeplumb.bak`)).toBe(false);
  });
});
