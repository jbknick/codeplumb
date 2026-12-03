// The MCP loader's answer when the dependencies cannot be installed: a minimal stdio JSON-RPC server that tells the
// client, on every request, what failed and where the log is. Node built-ins only.
import readline from "node:readline";

interface Request {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: { protocolVersion?: string };
}

/** The reply to one request in error mode, or undefined for a notification. */
export function errorModeReply(req: Request, message: string, version: string): object | undefined {
  if (req.id === undefined || req.id === null) return undefined;
  const ok = (result: object) => ({ jsonrpc: "2.0", id: req.id, result });
  switch (req.method) {
    case "initialize":
      return ok({
        protocolVersion: req.params?.protocolVersion ?? "2025-06-18",
        capabilities: { tools: {} },
        serverInfo: { name: "codeplumb", version },
        instructions: message,
      });
    case "ping":
      return ok({});
    case "tools/list":
      return ok({ tools: [] });
    case "tools/call":
      return ok({ content: [{ type: "text", text: message }], isError: true });
    default:
      return { jsonrpc: "2.0", id: req.id, error: { code: -32601, message } };
  }
}

/** Answer newline-delimited JSON-RPC on stdin with `errorModeReply` until stdin closes. */
export function serveError(message: string, version: string): void {
  process.stderr.write(`codeplumb-mcp: ${message}\n`);
  const rl = readline.createInterface({ input: process.stdin });
  rl.on("line", (line) => {
    if (!line.trim()) return;
    let req: Request;
    try {
      req = JSON.parse(line) as Request;
    } catch {
      return;
    }
    const reply = errorModeReply(req, message, version);
    if (reply) process.stdout.write(`${JSON.stringify(reply)}\n`);
  });
  rl.on("close", () => process.exit(0));
}
