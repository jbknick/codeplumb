import {
  type CodePlumbPaths,
  ensureDataDir,
  LONG_CREATE_WAIT_MS,
  loadConfig,
  NotAGitRepoError,
  openStore,
  resetStaleStore,
  resolvePaths,
  teamOriginUploadOn,
  telemetryTeamOrg,
} from "@codeplumb/core";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { cachedEmbedder } from "./embedder.js";
import {
  envelope,
  errorEnvelope,
  InvalidInputError,
  MAX_RESPONSE_CHARS,
  type ToolResponse,
} from "./envelope.js";
import { createLogger, type Logger } from "./log.js";
import { lazyRefresh } from "./refresh.js";
import { createSessionUploader, type SessionUploader, type SessionUploaderOptions } from "./sessionUpload.js";
import { createTeamPuller, type TeamPuller } from "./team-pull.js";
import { createTelemetryRecorder, type TelemetryRecorderOptions } from "./telemetry.js";
import type { Tool, ToolContext } from "./tool.js";
import { TOOLS } from "./tools/index.js";
import { originUploadTool } from "./tools/origin-upload.js";

export const SERVER_NAME = "codeplumb";

export interface ServerOptions {
  /** Directory the repo is resolved from. Default `process.cwd()`. */
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  /** From plugin.json. */
  version?: string;
  /** Default: the registry in `tools/index.ts`. */
  tools?: Tool[];
  log?: Logger;
  /** Default: the embedding model if it is already cached, else none. */
  getEmbedder?: ToolContext["getEmbedder"];
  /** For tests: the fetch and the clock of the team pull. */
  teamPull?: { fetch?: typeof fetch; now?: () => number };
  /** For tests: the fetch, the clock and the timers of the session change set upload. */
  sessionUpload?: Pick<SessionUploaderOptions, "fetch" | "now" | "setTimer" | "randomBytes">;
  /** For tests: the key, the fetch and the timer of the usage analytics. */
  telemetry?: Pick<TelemetryRecorderOptions, "key" | "fetch" | "setTimer">;
}

/** What closes a server's session change set and sends its last usage counts; see `closeServer`. */
const closers = new WeakMap<McpServer, () => Promise<void>>();

/**
 * Closes the session change set the server uploaded (a no-op when it uploaded none), within 2 s whatever the team
 * server does, and sends the last usage counts within 1 s, then closes the server. Call it when stdin closes or the process is told to stop.
 */
export async function closeServer(server: McpServer): Promise<void> {
  await closers.get(server)?.();
  await server.close();
}

/**
 * One tool call: `resolvePaths` -> team pull when the cache is over 60 s old (spec section 11) -> lazy refresh (`heal` only if `HEAD` moved, then `refreshWorking`) -> handler ->
 * envelope. Any failure becomes an `isError` payload `{ error, message }`; the process never crashes.
 */
async function runTool(
  tool: Tool,
  args: unknown,
  o: {
    cwd: string;
    env: NodeJS.ProcessEnv;
    log: Logger;
    version: string | undefined;
    clientName: string | undefined;
    getEmbedder: ToolContext["getEmbedder"];
    teamPuller: TeamPuller;
    uploader: SessionUploader | undefined;
    /** The wait for a store that another process is creating: given once, to the server's first open. */
    takeCreateWait: () => number | undefined;
  },
): Promise<ToolResponse> {
  try {
    let paths: CodePlumbPaths;
    try {
      paths = resolvePaths(o.cwd, o.env);
    } catch (err) {
      if (err instanceof NotAGitRepoError) return errorEnvelope("not_a_git_repo", err.message);
      throw err;
    }
    resetStaleStore(paths);
    ensureDataDir(paths);
    await o.teamPuller.beforeCall(paths);
    await lazyRefresh(paths, o.log, o.takeCreateWait());
    // The PostToolUse hook indexes an edit into the working layer before the next call, so this refresh can find
    // nothing new even though the session changed code: every call tells the uploader, which does nothing unless
    // `team.upload.working` is on, spaces its uploads 60 s apart and sends nothing when the payload is the same.
    o.uploader?.notifyChanged();
    const store = openStore(paths.dbPath, {
      overlayPath: paths.overlayPath,
      repo: paths.repo,
    });
    try {
      const result = await tool.run(args, {
        paths,
        store,
        log: o.log,
        env: o.env,
        ...(o.version === undefined ? {} : { version: o.version }),
        ...(o.clientName === undefined ? {} : { clientName: o.clientName }),
        getEmbedder: o.getEmbedder,
      });
      return envelope(result, tool.maxResponseChars ?? MAX_RESPONSE_CHARS);
    } finally {
      store.close();
    }
  } catch (err) {
    if (err instanceof InvalidInputError) return errorEnvelope("invalid_input", err.message);
    o.log.error(`tool ${tool.name} failed`, err);
    return errorEnvelope("internal_error", err instanceof Error ? err.message : String(err));
  }
}

/**
 * The tools the server offers: `codeplumb_origin_upload` is left out when the config of this machine sets
 * `team.originUpload` to `false`. Outside a repository, or with a config that cannot be read, nothing is left out.
 */
function offered(tools: Tool[], paths: CodePlumbPaths | undefined): Tool[] {
  try {
    if (paths === undefined || teamOriginUploadOn(loadConfig(paths))) return tools;
  } catch {
    return tools;
  }
  return tools.filter((t) => t.name !== originUploadTool.name);
}

/** The `codeplumb` MCP server with every registered tool attached. Connect it to a transport to serve. */
export function createServer(opts: ServerOptions = {}): McpServer {
  const cwd = opts.cwd ?? process.cwd();
  const env = opts.env ?? process.env;
  let logsDir: string | undefined;
  let startPaths: CodePlumbPaths | undefined;
  try {
    startPaths = resolvePaths(cwd, env);
    logsDir = startPaths.logsDir;
  } catch {
    // not a git repo: stderr only
  }
  const log = opts.log ?? createLogger(() => logsDir);
  const getEmbedder = opts.getEmbedder ?? cachedEmbedder();
  const server = new McpServer({ name: SERVER_NAME, version: opts.version ?? "0.0.0" });
  const teamPuller = createTeamPuller({ cwd, env, log, ...opts.teamPull });
  teamPuller.atStart(); // not awaited: the server starts either way
  const sessionPaths = startPaths;
  const uploader =
    sessionPaths === undefined
      ? undefined
      : createSessionUploader({
          paths: sessionPaths,
          log,
          env,
          openStore: () =>
            openStore(sessionPaths.dbPath, {
              overlayPath: sessionPaths.overlayPath,
              repo: sessionPaths.repo,
            }),
          ...opts.sessionUpload,
        });
  const telemetry = createTelemetryRecorder({
    env,
    version: opts.version,
    agent: () => server.server.getClientVersion()?.name,
    teamOrg: () => (sessionPaths === undefined ? undefined : telemetryTeamOrg(loadConfig(sessionPaths), env)),
    ...opts.telemetry,
  });
  closers.set(server, async () => {
    await Promise.all([uploader?.close(), telemetry.close()]);
  });

  // Only the first call may block for the creation of the store; a later one must answer soon.
  let createWaitMs: number | undefined = LONG_CREATE_WAIT_MS;
  const takeCreateWait = (): number | undefined => {
    const wait = createWaitMs;
    createWaitMs = undefined;
    return wait;
  };

  // Calls run one at a time: the refresh and the claim bookkeeping write the same database.
  let queue: Promise<unknown> = Promise.resolve();
  for (const tool of offered(opts.tools ?? TOOLS, startPaths)) {
    server.registerTool(
      tool.name,
      { description: tool.description, inputSchema: tool.inputSchema },
      (args: unknown) => {
        const run = queue.then(() =>
          runTool(tool, args, {
            cwd,
            env,
            log,
            version: opts.version,
            clientName: server.server.getClientVersion()?.name,
            getEmbedder,
            teamPuller,
            uploader,
            takeCreateWait,
          }),
        );
        queue = run.catch(() => undefined);
        void run.then((r) => telemetry.record(tool.name, r)).catch(() => undefined);
        return run;
      },
    );
  }
  return server;
}
