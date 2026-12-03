// dist/mcp.js, the MCP server Claude Code starts: on an installed plugin it waits (up to 120 s) for the core dependency
// set, installing it when no other process is, then imports dist/mcp-server.js, which reads the client's requests from
// stdin (they wait in the pipe meanwhile). When the install fails or times out it answers every request itself with
// one error line naming the log. Node built-ins only; stdout carries protocol frames only.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { serveError } from "./error-server.js";
import { depsDataBase, ensureDeps, nodeVersionProblem, usesDepsInstall } from "./index.js";

export const MCP_DEPS_WAIT_MS = 120_000;

function pluginVersion(pluginRoot: string): string {
  try {
    const file = path.join(pluginRoot, ".claude-plugin", "plugin.json");
    return (JSON.parse(fs.readFileSync(file, "utf8")) as { version: string }).version;
  } catch {
    return "0.0.0";
  }
}

async function main(): Promise<void> {
  const dist = path.dirname(fileURLToPath(import.meta.url));
  const pluginRoot = path.dirname(dist);
  const problem = nodeVersionProblem();
  if (problem) return serveError(problem, pluginVersion(pluginRoot));
  if (usesDepsInstall(pluginRoot)) {
    const dataBase = depsDataBase(pluginRoot);
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        ensureDeps("core", {
          pluginRoot,
          dataBase,
          waitMs: MCP_DEPS_WAIT_MS,
          onProgress: (line) => process.stderr.write(`codeplumb-mcp: ${line}\n`),
        }),
        new Promise((_, reject) => {
          timer = setTimeout(
            () =>
              reject(
                new Error(
                  `CodePlumb: dependencies are not installed yet; see ${path.join(dataBase, "logs", "deps.log")}`,
                ),
              ),
            MCP_DEPS_WAIT_MS,
          );
        }),
      ]);
    } catch (e) {
      return serveError((e as Error).message, pluginVersion(pluginRoot));
    } finally {
      clearTimeout(timer);
    }
  }
  await import(pathToFileURL(path.join(dist, "mcp-server.js")).href);
}

await main();
