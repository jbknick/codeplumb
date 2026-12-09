import type { Command } from "commander";
import type { HookHost } from "../hooks/postToolUse.js";
import { formatResult, HOOK_HOSTS, runWrapped } from "../hooks/wrapper.js";

/** Reads the hook input from stdin; gives up quietly after `ms` (hosts close the pipe after writing). */
function readStdin(ms: number): Promise<string> {
  return new Promise((resolve) => {
    if (process.stdin.isTTY) return resolve("");
    let data = "";
    const done = (): void => {
      clearTimeout(t);
      process.stdin.removeAllListeners("data");
      process.stdin.removeAllListeners("end");
      process.stdin.removeAllListeners("error");
      resolve(data);
    };
    const t = setTimeout(done, ms);
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (c: string) => {
      data += c;
      if (data.length > 1024 * 1024) done();
    });
    process.stdin.on("end", done);
    process.stdin.on("error", done);
  });
}

export function registerHook(program: Command): void {
  program
    .command("hook")
    .description("Hook entry point called by git, Antigravity, and Claude Code hooks; always exits 0")
    .argument(
      "<name>",
      "session-start|post-tool-use|stop|pre-commit|pre-push|post-checkout|post-merge|post-rewrite",
    )
    .argument("[args...]", "arguments git passes to the hook")
    .option("--host <host>", `hook host format: ${HOOK_HOSTS.join(", ")} (default: claude)`)
    .allowUnknownOption()
    .action(async (name: string, args: string[], opts: { host?: string }) => {
      process.exitCode = 0;
      const host: HookHost | undefined = (HOOK_HOSTS as readonly string[]).includes(opts.host ?? "")
        ? (opts.host as HookHost)
        : undefined;
      let exitCode = 0;
      // Worker guard first: no CodePlumb code runs for a describer's own commits.
      if (process.env.CODEPLUMB_WORKER === "1") {
        if (host === "antigravity") process.stdout.write("{}\n");
        return;
      }
      try {
        const needsStdin =
          name === "post-tool-use" || name === "stop" || (name === "session-start" && host === "antigravity");
        const stdin = needsStdin ? await readStdin(500) : undefined;
        const out = await runWrapped({ name, args, cwd: process.cwd(), env: process.env, stdin, host });
        exitCode = out.exitCode;
        if (out.stderr) process.stderr.write(`${out.stderr}\n`);
        if (out.stdout) process.stdout.write(`${out.stdout}\n`);
      } catch {
        // fail open
        const out = formatResult(host ?? "claude", "other", { kind: "pass" });
        if (host === "antigravity") process.stdout.write("{}\n");
        exitCode = out.exitCode;
      }
      process.exitCode = exitCode;
      // A timed-out post-tool-use or stop may still have work in flight; do not wait for it.
      if (name === "post-tool-use" || name === "stop") process.stdout.write("", () => process.exit(exitCode));
    });
}
