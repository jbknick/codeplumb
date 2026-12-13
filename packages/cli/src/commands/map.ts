import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  type CodePlumbPaths,
  ensureDataDir,
  openStore,
  rebuildIndex,
  resetStaleStore,
} from "@codeplumb/core";
import { startOrReuseExplorer } from "@codeplumb/explorer";
import { type Command, Option } from "commander";
import { resolveCliPaths, WORKSPACE_FLAG } from "./shared.js";

/** Best-effort browser launch; never throws and never keeps the process alive. */
export function openBrowser(url: string): void {
  const cmd = process.platform === "darwin" ? "open" : "xdg-open";
  try {
    const child = spawn(cmd, [url], { stdio: "ignore", detached: true });
    child.on("error", () => {});
    child.unref();
  } catch {
    // no opener available; the URL is printed anyway
  }
}

/** The line `codeplumb map` prints when there is nothing to show; the explorer page says the same. */
export const NO_INDEX_HINT =
  "this repository has no index yet. Run `codeplumb init` in it, then reload the explorer page";

/** True when the repo has no index: no database yet, or one that holds no file. Never throws and never creates a database. */
export function hasNoIndex(paths: CodePlumbPaths): boolean {
  if (!existsSync(paths.dbPath)) return true;
  try {
    const store = openStore(paths.dbPath, { overlayPath: paths.overlayPath, repo: paths.repo });
    try {
      return store.db.prepare("SELECT 1 FROM files LIMIT 1").get() === undefined;
    } finally {
      store.close();
    }
  } catch {
    return false; // unreadable: the explorer reports it; do not claim there is no index
  }
}

export function registerMap(program: Command): void {
  program
    .command("map")
    .description("Start the explorer server (or reuse the running one) and open it")
    .option("--port <port>", "port to bind on 127.0.0.1 (default: OS-assigned)")
    .option("--no-open", "do not open the browser")
    .addOption(
      new Option(
        "--no-url",
        "print the address without the access token (used when output goes to a log)",
      ).hideHelp(),
    )
    .addOption(
      new Option(
        "--idle-timeout <minutes>",
        "exit after this many minutes without a request (default: never)",
      )
        .argParser(Number)
        .hideHelp(),
    )
    .option(...WORKSPACE_FLAG)
    .action(
      async (opts: {
        port?: string;
        open: boolean;
        url: boolean;
        idleTimeout?: number;
        workspace?: string;
      }) => {
        let port: number | undefined;
        if (opts.port !== undefined) {
          port = Number(opts.port);
          if (!Number.isInteger(port) || port < 0 || port > 65535) {
            process.stderr.write(`Invalid --port: ${opts.port}\n`);
            process.exitCode = 1;
            return;
          }
        }
        const paths = resolveCliPaths(opts);
        // A store built by another version of CodePlumb is deleted and rebuilt in full first, so the views show a whole
        // index. Fails open: the explorer then serves whatever index there is.
        const reset = resetStaleStore(paths);
        ensureDataDir(paths);
        if (reset.reset) {
          try {
            const t0 = Date.now();
            await rebuildIndex(paths);
            process.stderr.write(`codeplumb map: re-indexed in ${Date.now() - t0} ms\n`);
          } catch (err) {
            process.stderr.write(
              `codeplumb map: re-index failed: ${err instanceof Error ? err.message : String(err)}\n`,
            );
          }
        }
        // Bundled to plugin/dist/cli.js; the Vite build lives in plugin/dist/explorer/.
        const staticDir = join(dirname(fileURLToPath(import.meta.url)), "explorer");
        // Accepted for v1: the printed/opened URL carries `?t=<token>`, so the token is visible in process
        // arguments (`open <url>`) and browser history. The server strips it on first load and sets a cookie.
        const idleMin = opts.idleTimeout;
        if (idleMin !== undefined && (!Number.isFinite(idleMin) || idleMin <= 0)) {
          process.stderr.write(`Invalid --idle-timeout: ${idleMin}\n`);
          process.exitCode = 1;
          return;
        }
        const noIndex = hasNoIndex(paths);
        let running: Awaited<ReturnType<typeof startOrReuseExplorer>>;
        try {
          running = await startOrReuseExplorer({
            paths,
            port,
            staticDir,
            ...(idleMin ? { idleTimeoutMs: idleMin * 60_000, onIdle: () => process.exit(0) } : {}),
          });
        } catch (err) {
          process.stderr.write(`codeplumb map: ${err instanceof Error ? err.message : String(err)}\n`);
          process.exitCode = 1;
          return;
        }
        // `--no-url`: the token never reaches a log file; the URL is in explorer.json (0600) for whoever needs it.
        process.stdout.write(
          opts.url ? `${running.url}\n` : `Explorer listening on http://127.0.0.1:${running.port}/\n`,
        );
        if (noIndex) process.stderr.write(`codeplumb map: ${NO_INDEX_HINT}\n`);
        if (opts.open) openBrowser(running.url);
        if (running.reused || !running.server) return; // the other process keeps serving

        const server = running.server;
        const stop = () => {
          void server.close().finally(() => process.exit(0));
        };
        process.on("SIGINT", stop);
        process.on("SIGTERM", stop);
      },
    );
}
