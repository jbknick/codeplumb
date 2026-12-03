import "./stdout-guard.js"; // must stay first: stdout carries protocol frames only

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { closeServer, createServer } from "./server.js";

// Bundled to plugin/dist/mcp.js, so plugin.json is one level up.
function pluginVersion(): string {
  try {
    const file = join(dirname(fileURLToPath(import.meta.url)), "..", ".claude-plugin", "plugin.json");
    return (JSON.parse(readFileSync(file, "utf8")) as { version: string }).version;
  } catch {
    return "0.0.0";
  }
}

async function main(): Promise<void> {
  const server = createServer({ version: pluginVersion() });
  await server.connect(new StdioServerTransport());
  // The client has gone (stdin closed) or the process is told to stop: close the session's change set, which waits
  // for the team server at most 2 s, then leave.
  let leaving = false;
  const leave = (): void => {
    if (leaving) return;
    leaving = true;
    // Whatever the close or the transport does, the process is gone about 3 s after the signal.
    setTimeout(() => process.exit(0), 3000).unref();
    void closeServer(server)
      .catch(() => undefined)
      .finally(() => process.exit(0));
  };
  process.stdin.on("end", leave);
  process.stdin.on("close", leave);
  process.once("SIGTERM", leave);
  process.once("SIGINT", leave);
}

process.on("unhandledRejection", (err) => console.error("codeplumb-mcp: unhandled rejection", err));
process.on("uncaughtException", (err) => console.error("codeplumb-mcp: uncaught exception", err));

main().catch((err) => {
  console.error("codeplumb-mcp: failed to start", err);
  process.exit(1);
});
