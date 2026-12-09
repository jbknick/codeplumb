import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { snapshot, tempCtx } from "./harness.testkit.js";
import { runSetup, runSetupUninstall } from "./index.js";

const opts = { harnesses: ["grok" as const], cliPath: "/x/cli.js", nodePath: "/x/node" };
let done: (() => void) | undefined;
afterEach(() => done?.());

describe("grok setup", () => {
  it("writes Terminal UI hooks, Agents Window hooks and the MCP block", () => {
    const t = tempCtx();
    done = t.done;
    runSetup(t.ctx, opts);
    const tui = JSON.parse(fs.readFileSync(path.join(t.home, ".grok", "hooks", "codeplumb.json"), "utf8"));
    expect(Object.keys(tui.hooks)).toEqual(["SessionStart", "PostToolUse", "Stop"]);
    expect(tui.hooks.PostToolUse[0].hooks[0].command).toBe(`"${t.ctx.shim}" hook post-tool-use --host grok`);
    expect(JSON.stringify(tui)).not.toContain("failClosed");
    const agents = JSON.parse(fs.readFileSync(path.join(t.home, ".cursor", "hooks.json"), "utf8"));
    expect(agents.version).toBe(1);
    expect(agents.hooks.stop[0]).toMatchObject({ failClosed: true, loop_limit: 2 });
    expect(agents.hooks.sessionStart[0].failClosed).toBe(true);
    const toml = fs.readFileSync(path.join(t.home, ".grok", "config.toml"), "utf8");
    expect(toml).toContain("[mcp_servers.codeplumb]");
  });

  it("keeps existing Cursor hooks and unrelated config, and re-runs without change", () => {
    const t = tempCtx();
    done = t.done;
    fs.mkdirSync(path.join(t.home, ".cursor"));
    const mine = { version: 1, hooks: { stop: [{ command: "mine.sh" }] }, extra: true };
    fs.writeFileSync(path.join(t.home, ".cursor", "hooks.json"), JSON.stringify(mine));
    fs.mkdirSync(path.join(t.home, ".grok"));
    fs.writeFileSync(path.join(t.home, ".grok", "config.toml"), 'theme = "dark"\n');
    runSetup(t.ctx, opts);
    const agents = JSON.parse(fs.readFileSync(path.join(t.home, ".cursor", "hooks.json"), "utf8"));
    expect(agents.extra).toBe(true);
    expect(agents.hooks.stop).toHaveLength(2);
    expect(agents.hooks.stop[0].command).toBe("mine.sh");
    expect(
      fs.readFileSync(path.join(t.home, ".grok", "config.toml"), "utf8").startsWith('theme = "dark"\n'),
    ).toBe(true);
    const first = snapshot(t.home);
    runSetup(t.ctx, opts);
    expect(snapshot(t.home)).toEqual(first);
  });

  it("restores the original files on uninstall", () => {
    const t = tempCtx();
    done = t.done;
    fs.mkdirSync(path.join(t.home, ".cursor"));
    fs.writeFileSync(
      path.join(t.home, ".cursor", "hooks.json"),
      '{"version":1,\n "hooks":{"stop":[{"command":"mine.sh"}]}}\n',
    );
    fs.mkdirSync(path.join(t.home, ".grok"));
    fs.writeFileSync(path.join(t.home, ".grok", "config.toml"), 'theme = "dark"\n');
    const before = snapshot(t.home);
    runSetup(t.ctx, opts);
    runSetupUninstall(t.ctx);
    expect(snapshot(t.home)).toEqual(before);
  });

  it("removes created files on uninstall", () => {
    const t = tempCtx();
    done = t.done;
    runSetup(t.ctx, opts);
    runSetupUninstall(t.ctx);
    expect(snapshot(t.home)).toEqual({});
  });

  it("dry run touches nothing", () => {
    const t = tempCtx();
    done = t.done;
    const lines = runSetup(t.ctx, { ...opts, dryRun: true });
    expect(lines.filter((l) => l.includes("would write"))).toHaveLength(4);
    expect(fs.readdirSync(t.home)).toEqual([]);
  });

  it("writes project-level files with --project", () => {
    const t = tempCtx({ project: true });
    done = t.done;
    const lines = runSetup(t.ctx, { ...opts, project: true });
    expect(fs.existsSync(path.join(t.cwd, ".grok", "hooks", "codeplumb.json"))).toBe(true);
    expect(fs.existsSync(path.join(t.cwd, ".cursor", "hooks.json"))).toBe(true);
    expect(fs.existsSync(path.join(t.cwd, ".grok", "config.toml"))).toBe(true);
    expect(fs.existsSync(path.join(t.home, ".grok"))).toBe(false);
    expect(lines.join("\n")).toContain("/hooks-trust");
  });
});
