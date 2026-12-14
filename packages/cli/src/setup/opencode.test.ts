import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { snapshot, tempCtx } from "./harness.testkit.js";
import { runSetup, runSetupUninstall } from "./index.js";
import { OPENCODE_MARKER, pluginSource } from "./opencode.js";

const opts = { harnesses: ["opencode" as const], cliPath: "/x/cli.js", nodePath: "/x/node" };
let done: (() => void) | undefined;
afterEach(() => done?.());

const configDir = (home: string): string => path.join(home, ".config", "opencode");
const read = (file: string): string => fs.readFileSync(file, "utf8");

describe("opencode setup", () => {
  it("writes the plugin and registers the MCP server", () => {
    const t = tempCtx();
    done = t.done;
    const lines = runSetup(t.ctx, opts);
    const plugin = read(path.join(configDir(t.home), "plugins", "codeplumb.js"));
    expect(plugin.startsWith(OPENCODE_MARKER)).toBe(true);
    expect(plugin).toContain(JSON.stringify(t.ctx.shim));
    expect(plugin).toContain('"session.created"');
    expect(plugin).toContain('"file.edited"');
    expect(plugin).toContain('"session.idle"');
    expect(JSON.parse(read(path.join(configDir(t.home), "opencode.json")))).toEqual({
      $schema: "https://opencode.ai/config.json",
      mcp: { codeplumb: { type: "local", command: ["npx", "-y", "codeplumb", "mcp"], enabled: true } },
    });
    expect(lines.join("\n")).toContain("restart it");
  });

  it("re-runs without change and keeps the user's config and its backup", () => {
    const t = tempCtx();
    done = t.done;
    fs.mkdirSync(configDir(t.home), { recursive: true });
    const mine = '{"theme":"dark","mcp":{"mine":{"type":"local","command":["x"]}}}\n';
    fs.writeFileSync(path.join(configDir(t.home), "opencode.json"), mine);
    runSetup(t.ctx, opts);
    const doc = JSON.parse(read(path.join(configDir(t.home), "opencode.json")));
    expect(doc.theme).toBe("dark");
    expect(Object.keys(doc.mcp)).toEqual(["mine", "codeplumb"]);
    expect(read(path.join(configDir(t.home), "opencode.json.codeplumb.bak"))).toBe(mine);
    const first = snapshot(t.home);
    const again = runSetup(t.ctx, opts);
    expect(snapshot(t.home)).toEqual(first);
    expect(again.filter((l) => l.includes("wrote"))).toEqual([]);
  });

  it("leaves a plugin file and an MCP entry the user wrote alone", () => {
    const t = tempCtx();
    done = t.done;
    const dir = configDir(t.home);
    fs.mkdirSync(path.join(dir, "plugins"), { recursive: true });
    fs.writeFileSync(path.join(dir, "plugins", "codeplumb.js"), "export const Mine = async () => ({})\n");
    const mine = JSON.stringify({ mcp: { codeplumb: { type: "local", command: ["my-server"] } } });
    fs.writeFileSync(path.join(dir, "opencode.json"), mine);
    const lines = runSetup(t.ctx, opts);
    expect(read(path.join(dir, "plugins", "codeplumb.js"))).toBe("export const Mine = async () => ({})\n");
    expect(read(path.join(dir, "opencode.json"))).toBe(mine);
    expect(lines.join("\n")).toContain("is not CodePlumb's");
    runSetupUninstall(t.ctx);
    expect(read(path.join(dir, "plugins", "codeplumb.js"))).toBe("export const Mine = async () => ({})\n");
    expect(read(path.join(dir, "opencode.json"))).toBe(mine);
  });

  it("keeps a hand-written identical MCP entry on uninstall", () => {
    const t = tempCtx();
    done = t.done;
    const file = path.join(configDir(t.home), "opencode.json");
    const mine = `${JSON.stringify({ mcp: { codeplumb: { type: "local", command: ["npx", "-y", "codeplumb", "mcp"], enabled: true } } }, null, 2)}\n`;
    fs.mkdirSync(configDir(t.home), { recursive: true });
    fs.writeFileSync(file, mine);
    runSetup(t.ctx, opts);
    runSetupUninstall(t.ctx);
    expect(read(file)).toBe(mine);
  });

  it("does not edit an opencode.jsonc and says what to add", () => {
    const t = tempCtx();
    done = t.done;
    fs.mkdirSync(configDir(t.home), { recursive: true });
    fs.writeFileSync(path.join(configDir(t.home), "opencode.jsonc"), "{ // mine\n}\n");
    const lines = runSetup(t.ctx, opts);
    expect(fs.existsSync(path.join(configDir(t.home), "opencode.json"))).toBe(false);
    expect(lines.join("\n")).toContain("add the MCP server by hand");
  });

  it("restores the original config and removes our plugin on uninstall", () => {
    const t = tempCtx();
    done = t.done;
    fs.mkdirSync(configDir(t.home), { recursive: true });
    fs.writeFileSync(path.join(configDir(t.home), "opencode.json"), '{\n "theme": "dark"\n}\n');
    const before = snapshot(t.home);
    runSetup(t.ctx, opts);
    runSetupUninstall(t.ctx);
    expect(snapshot(t.home)).toEqual(before);
  });

  it("removes every created file on uninstall, also after a changed shim path", () => {
    const t = tempCtx();
    done = t.done;
    runSetup(t.ctx, opts);
    runSetup({ ...t.ctx, shim: path.join(t.home, "other", "codeplumb") }, opts);
    expect(fs.existsSync(path.join(configDir(t.home), "plugins", "codeplumb.js.codeplumb.bak"))).toBe(false);
    runSetupUninstall(t.ctx);
    expect(Object.keys(snapshot(t.home))).toEqual([path.join("other", "codeplumb")]);
  });

  it("uninstall leaves a malformed config untouched and keeps going", () => {
    const t = tempCtx();
    done = t.done;
    const file = path.join(configDir(t.home), "opencode.json");
    fs.mkdirSync(configDir(t.home), { recursive: true });
    fs.writeFileSync(file, "{ // codeplumb, hand-edited\n");
    const err = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    expect(() => runSetupUninstall(t.ctx)).not.toThrow();
    err.mockRestore();
    expect(read(file)).toBe("{ // codeplumb, hand-edited\n");
  });

  it("dry run touches nothing; --project writes under the project", () => {
    const t = tempCtx({ project: true });
    done = t.done;
    // The plugin, opencode.json and the project's own setup.json; no shim, nothing under HOME.
    expect(runSetup(t.ctx, { ...opts, dryRun: true }).filter((l) => l.includes("would write"))).toHaveLength(
      3,
    );
    expect(fs.readdirSync(t.home)).toEqual([]);
    runSetup(t.ctx, { ...opts, project: true });
    expect(fs.existsSync(path.join(t.cwd, ".opencode", "plugins", "codeplumb.js"))).toBe(true);
    expect(fs.existsSync(path.join(t.cwd, "opencode.json"))).toBe(true);
    expect(fs.existsSync(path.join(t.home, ".config"))).toBe(false);
  });

  it("records the MCP files already written when a later write fails", () => {
    const t = tempCtx();
    done = t.done;
    const real = fs.writeFileSync;
    vi.spyOn(fs, "writeFileSync").mockImplementation(((f: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
      if (String(f).includes(`${path.sep}.copilot${path.sep}hooks`)) throw new Error("EIO: forced failure");
      return (real as (...a: unknown[]) => void)(f, ...rest);
    }) as typeof fs.writeFileSync);
    expect(() =>
      runSetup(t.ctx, { harnesses: ["opencode", "copilot"], cliPath: "/x/cli.js", nodePath: "/x/node" }),
    ).toThrow(/cannot write .*\.copilot/);
    vi.restoreAllMocks();
    const state = JSON.parse(read(path.join(t.home, ".codeplumb", "setup.json"))) as { mcp: string[] };
    expect(state.mcp).toContain(path.join(configDir(t.home), "opencode.json"));
    expect(state.mcp.some((f) => f.includes(`${path.sep}hooks${path.sep}`))).toBe(false);
  });

  it("generates a plugin that parses and drives the hooks", async () => {
    const t = tempCtx();
    done = t.done;
    const shim = path.join(t.home, "shim.sh");
    // Prints a follow-up for `stop` unless the input says a follow-up is already running.
    fs.writeFileSync(
      shim,
      `#!/bin/sh\ncat > "${t.home}/in-$2.json"\ncase "$2" in\n  session-start) echo '{"additional_context":"hello"}';;\n  stop) grep -q '"continuationActive":true' "${t.home}/in-stop.json" || echo '{"followup_message":"again"}';;\nesac\n`,
      { mode: 0o755 },
    );
    const file = path.join(t.home, "plugin.mjs");
    fs.writeFileSync(file, pluginSource(shim));
    expect(spawnSync(process.execPath, ["--check", file]).status).toBe(0);
    const mod = (await import(file)) as { CodePlumb: (c: unknown) => Promise<Record<string, unknown>> };
    const sent: { id: string; text: string; noReply: boolean }[] = [];
    const client = {
      session: {
        prompt: async (r: {
          path: { id: string };
          body: { noReply: boolean; parts: { text: string }[] };
        }) => {
          sent.push({ id: r.path.id, text: r.body.parts[0]?.text ?? "", noReply: r.body.noReply });
        },
      },
    };
    const hooks = await mod.CodePlumb({ client, directory: t.cwd });
    const event = hooks.event as (e: unknown) => Promise<void>;
    await event({ event: { type: "session.created", properties: { info: { id: "s1" } } } });
    await event({ event: { type: "file.edited", properties: { file: path.join(t.cwd, "a.ts") } } });
    await event({ event: { type: "session.idle", properties: { sessionID: "s1" } } });
    await event({ event: { type: "session.idle", properties: { sessionID: "s1" } } });
    expect(sent).toEqual([
      { id: "s1", text: "hello", noReply: true },
      { id: "s1", text: "again", noReply: false },
    ]);
    expect(JSON.parse(read(path.join(t.home, "in-post-tool-use.json")))).toMatchObject({
      host: "opencode",
      sessionId: "s1",
      filePath: path.join(t.cwd, "a.ts"),
    });
    expect(JSON.parse(read(path.join(t.home, "in-stop.json")))).toMatchObject({ continuationActive: true });
  });
});
