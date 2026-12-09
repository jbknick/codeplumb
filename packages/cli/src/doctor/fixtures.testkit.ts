import fs from "node:fs";
import path from "node:path";
import { tempCtx } from "../setup/harness.testkit.js";
import { runSetup } from "../setup/index.js";

export type Temp = ReturnType<typeof tempCtx> & { bin: string };

/** A temp HOME with a bin dir of fake harness binaries on PATH. */
export function tempDoctor(bins: string[]): Temp {
  const t = tempCtx();
  const bin = path.join(path.dirname(t.home), "bin");
  fs.mkdirSync(bin);
  for (const b of bins) writeExec(path.join(bin, b), "#!/bin/sh\nexit 0\n");
  t.ctx.env = { ...t.ctx.env, PATH: `${bin}:/usr/bin:/bin` };
  return { ...t, bin };
}

export function writeExec(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, { mode: 0o755 });
  fs.chmodSync(file, 0o755);
}

/** Runs setup for the harness; the shim it writes exits 0 at once because its CLI path does not exist. */
export function setup(t: Temp, id: "codex" | "grok" | "opencode" | "copilot"): void {
  runSetup(t.ctx, { harnesses: [id], cliPath: path.join(t.home, "no-cli.js") });
}

/** Marks Codex's hooks as reviewed: a trust entry in config.toml, newer than hooks.json. */
export function trustCodex(t: Temp): void {
  const dir = path.join(t.home, ".codex");
  const config = path.join(dir, "config.toml");
  const hooks = path.join(dir, "hooks.json");
  fs.appendFileSync(config, `\n[hooks.state."${hooks}:stop:0:0"]\ntrusted_hash = "sha256:abc"\n`);
  const later = new Date(fs.statSync(hooks).mtimeMs + 5000);
  fs.utimesSync(config, later, later);
}

/** A Claude Code plugin install whose Stop hook runs `stop` (a shell body). */
export function installClaudePlugin(t: Temp, stop = "exit 0"): void {
  const root = path.join(t.home, ".claude", "plugins", "cache", "codeplumb", "0.1.0");
  writeExec(path.join(root, "bin", "codeplumb"), `#!/bin/sh\n${stop}\n`);
  const cmd = (n: string): unknown[] => [
    { hooks: [{ type: "command", command: `"\${CLAUDE_PLUGIN_ROOT}/bin/codeplumb" hook ${n}` }] },
  ];
  fs.mkdirSync(path.join(root, "hooks"), { recursive: true });
  fs.writeFileSync(
    path.join(root, "hooks", "hooks.json"),
    JSON.stringify({
      hooks: { SessionStart: cmd("session-start"), PostToolUse: cmd("post-tool-use"), Stop: cmd("stop") },
    }),
  );
  fs.writeFileSync(
    path.join(t.home, ".claude", "plugins", "installed_plugins.json"),
    JSON.stringify({ plugins: { "codeplumb@codeplumb": [{ installPath: root }] } }),
  );
}

/** An Antigravity plugin dir with the repo's real hooks.json layout and a fake bin/codeplumb. */
export function installAntigravityPlugin(t: Temp): void {
  const root = path.join(t.home, ".gemini", "config", "plugins", "codeplumb");
  writeExec(path.join(root, "bin", "codeplumb"), "#!/bin/sh\nexit 0\n");
  const hook = (n: string): Record<string, unknown> => ({
    type: "command",
    command: `./bin/codeplumb hook ${n} --host antigravity`,
  });
  fs.writeFileSync(
    path.join(root, "hooks.json"),
    JSON.stringify({
      "codeplumb-reuse-guard": {
        SessionStart: [hook("session-start")],
        PostToolUse: [{ matcher: "write_file", hooks: [hook("post-tool-use")] }],
        Stop: [hook("stop")],
      },
    }),
  );
}
