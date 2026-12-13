import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { checkHarness } from "../doctor/checks.js";
import { snapshot, tempCtx } from "./harness.testkit.js";
import { runSetup, runSetupUninstall } from "./index.js";

const opts = { harnesses: ["copilot" as const], cliPath: "/x/cli.js", nodePath: "/x/node" };
let done: (() => void) | undefined;
afterEach(() => done?.());

const read = (file: string): string => fs.readFileSync(file, "utf8");
const hooksFile = (home: string): string => path.join(home, ".copilot", "hooks", "codeplumb.json");
const mcpFile = (home: string): string => path.join(home, ".copilot", "mcp-config.json");

describe("copilot setup", () => {
  it("writes the three hooks with a 5 s timeout and the MCP server", () => {
    const t = tempCtx();
    done = t.done;
    runSetup(t.ctx, opts);
    const doc = JSON.parse(read(hooksFile(t.home)));
    expect(doc.version).toBe(1);
    expect(Object.keys(doc.hooks)).toEqual(["sessionStart", "postToolUse", "agentStop"]);
    expect(doc.hooks.agentStop[0]).toEqual({
      type: "command",
      bash: `"${t.ctx.shim}" hook stop --host copilot`,
      command: `"${t.ctx.shim}" hook stop --host copilot`,
      timeoutSec: 5,
    });
    expect(JSON.parse(read(mcpFile(t.home)))).toEqual({
      mcpServers: {
        codeplumb: { type: "local", command: "npx", args: ["-y", "codeplumb", "mcp"], tools: ["*"] },
      },
    });
  });

  it("keeps the user's servers and hooks, and re-runs without change", () => {
    const t = tempCtx();
    done = t.done;
    fs.mkdirSync(path.dirname(hooksFile(t.home)), { recursive: true });
    fs.writeFileSync(
      hooksFile(t.home),
      JSON.stringify({ version: 1, hooks: { agentStop: [{ type: "command", bash: "mine.sh" }] } }),
    );
    fs.writeFileSync(
      mcpFile(t.home),
      JSON.stringify({ mcpServers: { mine: { type: "local", command: "x" } } }),
    );
    runSetup(t.ctx, opts);
    const hooks = JSON.parse(read(hooksFile(t.home)));
    expect(hooks.hooks.agentStop).toHaveLength(2);
    expect(hooks.hooks.agentStop[0].bash).toBe("mine.sh");
    expect(Object.keys(JSON.parse(read(mcpFile(t.home))).mcpServers)).toEqual(["mine", "codeplumb"]);
    const first = snapshot(t.home);
    runSetup(t.ctx, opts);
    expect(snapshot(t.home)).toEqual(first);
  });

  it("restores the original files on uninstall", () => {
    const t = tempCtx();
    done = t.done;
    fs.mkdirSync(path.dirname(hooksFile(t.home)), { recursive: true });
    fs.writeFileSync(hooksFile(t.home), '{"version":1,\n "hooks":{"agentStop":[{"bash":"mine.sh"}]}}\n');
    fs.writeFileSync(mcpFile(t.home), '{\n "mcpServers": {"mine": {"command": "x"}}\n}\n');
    const before = snapshot(t.home);
    runSetup(t.ctx, opts);
    runSetupUninstall(t.ctx);
    expect(snapshot(t.home)).toEqual(before);
  });

  it("removes created files on uninstall and leaves the user's own codeplumb entry", () => {
    const t = tempCtx();
    done = t.done;
    runSetup(t.ctx, opts);
    runSetupUninstall(t.ctx);
    expect(snapshot(t.home)).toEqual({});
    const mine = JSON.stringify({ mcpServers: { codeplumb: { command: "mine" } } });
    fs.mkdirSync(path.dirname(mcpFile(t.home)), { recursive: true });
    fs.writeFileSync(mcpFile(t.home), mine);
    runSetup(t.ctx, opts);
    expect(read(mcpFile(t.home))).toBe(mine);
    runSetupUninstall(t.ctx);
    expect(read(mcpFile(t.home))).toBe(mine);
  });

  it("uninstall leaves a malformed file untouched and keeps going", () => {
    const t = tempCtx();
    done = t.done;
    const bad = "{ // codeplumb .codeplumb/bin/codeplumb\n";
    fs.mkdirSync(path.dirname(hooksFile(t.home)), { recursive: true });
    fs.writeFileSync(hooksFile(t.home), bad);
    fs.writeFileSync(mcpFile(t.home), "{ codeplumb");
    const err = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    expect(() => runSetupUninstall(t.ctx)).not.toThrow();
    err.mockRestore();
    expect(read(hooksFile(t.home))).toBe(bad);
    expect(read(mcpFile(t.home))).toBe("{ codeplumb");
  });

  it("honors COPILOT_HOME, and --project writes .github/hooks and .github/mcp.json", () => {
    const t = tempCtx({ project: true });
    done = t.done;
    const custom = path.join(t.cwd, "copilot-home");
    runSetup({ ...t.ctx, project: false, env: { ...t.ctx.env, COPILOT_HOME: custom } }, opts);
    expect(fs.existsSync(path.join(custom, "hooks", "codeplumb.json"))).toBe(true);
    expect(fs.existsSync(path.join(t.home, ".copilot"))).toBe(false);
    const lines = runSetup(t.ctx, { ...opts, project: true });
    expect(fs.existsSync(path.join(t.cwd, ".github", "hooks", "codeplumb.json"))).toBe(true);
    expect(fs.existsSync(path.join(t.cwd, ".github", "mcp.json"))).toBe(true);
    expect(fs.existsSync(path.join(t.cwd, ".mcp.json"))).toBe(false);
    expect(lines.join("\n")).toContain("trust the folder");
  });

  it("never touches a project .mcp.json, even with an identical user entry", () => {
    const t = tempCtx({ project: true });
    done = t.done;
    const mine = JSON.stringify({
      mcpServers: { codeplumb: { type: "local", command: "npx", args: ["-y", "codeplumb", "mcp"] } },
    });
    const file = path.join(t.cwd, ".mcp.json");
    fs.writeFileSync(file, mine);
    runSetup(t.ctx, { ...opts, project: true });
    expect(read(file)).toBe(mine);
    expect(fs.existsSync(`${file}.codeplumb.bak`)).toBe(false);
    runSetupUninstall(t.ctx);
    expect(read(file)).toBe(mine);
    expect(fs.existsSync(path.join(t.cwd, ".github", "mcp.json"))).toBe(false);
    const checks = checkHarness("copilot", { ctx: t.ctx });
    expect(checks.find((c) => c.check === "mcp")?.detail ?? "").not.toContain(".mcp.json");
    expect(read(file)).toBe(mine);
  });

  it("keeps a hand-written identical user entry on uninstall", () => {
    const t = tempCtx();
    done = t.done;
    const mine = `${JSON.stringify(
      {
        mcpServers: {
          codeplumb: { type: "local", command: "npx", args: ["-y", "codeplumb", "mcp"], tools: ["*"] },
        },
      },
      null,
      2,
    )}\n`;
    fs.mkdirSync(path.dirname(mcpFile(t.home)), { recursive: true });
    fs.writeFileSync(mcpFile(t.home), mine);
    runSetup(t.ctx, opts);
    runSetupUninstall(t.ctx);
    expect(read(mcpFile(t.home))).toBe(mine);
  });

  it("dry run touches nothing", () => {
    const t = tempCtx();
    done = t.done;
    const lines = runSetup(t.ctx, { ...opts, dryRun: true });
    expect(lines.filter((l) => l.includes("would write"))).toHaveLength(4);
    expect(lines.join("\n")).toContain(path.join(t.home, ".codeplumb", "setup.json"));
    expect(fs.readdirSync(t.home)).toEqual([]);
  });
});
