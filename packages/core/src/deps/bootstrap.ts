// dist/bootstrap.js, what plugin/bin/codeplumb runs: checks the Node version, makes the core dependency set resolvable
// on an installed plugin (spec section 4, "deps/"), then imports dist/cli.js in the same process. Node built-ins only.
// Hooks never wait for an install: SessionStart starts one in the background and says so, the others exit 0.
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  type DepsOptions,
  type DepsSet,
  depsDataBase,
  depsLayout,
  depsState,
  ensureDeps,
  INSTALLING_LINE,
  linkDeps,
  nodeVersionProblem,
  usesDepsInstall,
} from "./index.js";

const INSTALL_ARG = "__install-deps";

function logLine(opts: DepsOptions, line: string): void {
  try {
    const dir = path.join(opts.dataBase, "logs");
    fs.mkdirSync(dir, { recursive: true });
    fs.appendFileSync(path.join(dir, "deps.log"), `[${new Date().toISOString()}] ${line}\n`);
  } catch {
    // fail open
  }
}

/** Start `bootstrap.js __install-deps <set>` detached, so the caller can exit at once. */
export function startDetachedInstall(bootstrapPath: string, set: DepsSet): void {
  const child = spawn(process.execPath, [bootstrapPath, INSTALL_ARG, set], {
    detached: true,
    stdio: "ignore",
    env: process.env,
  });
  child.unref();
}

function isAntigravityHost(argv: string[]): boolean {
  const i = argv.indexOf("--host");
  if (i !== -1 && argv[i + 1] === "antigravity") return true;
  return argv.includes("--host=antigravity");
}

/** The hook path: never waits on npm. Returns true when the CLI may run. */
function hookDepsReady(argv: string[], opts: DepsOptions, bootstrapPath: string): boolean {
  const agy = isAntigravityHost(argv);
  try {
    const layout = depsLayout("core", opts);
    const state = depsState(layout);
    if (state === "ready") {
      linkDeps(layout);
      return true;
    }
    if (argv[1] === "session-start") {
      if (state === "missing") startDetachedInstall(bootstrapPath, "core");
      if (agy) {
        process.stdout.write(
          `${JSON.stringify({ injectSteps: [{ systemMessage: { systemMessage: INSTALLING_LINE } }] })}\n`,
        );
      } else {
        process.stdout.write(`${INSTALLING_LINE}\n`);
      }
    } else if (agy) {
      process.stdout.write("{}\n");
    }
  } catch (e) {
    logLine(opts, `hook ${argv[1] ?? ""}: ${(e as Error).message}`);
    if (agy) process.stdout.write("{}\n");
  }
  return false;
}

export async function main(argv: string[] = process.argv.slice(2)): Promise<void> {
  const bootstrapPath = fileURLToPath(import.meta.url);
  const dist = path.dirname(bootstrapPath);
  const pluginRoot = path.dirname(dist);
  const isHook = argv[0] === "hook";
  if (isHook && process.env.CODEPLUMB_WORKER === "1") return;

  const problem = nodeVersionProblem();
  if (problem) {
    if (isHook) {
      if (isAntigravityHost(argv)) process.stdout.write("{}\n");
      return; // fail open
    }
    process.stderr.write(`${problem}\n`);
    process.exitCode = 1;
    return;
  }

  const opts: DepsOptions = {
    pluginRoot,
    dataBase: depsDataBase(pluginRoot),
    onProgress: (line) => process.stderr.write(`${line}\n`),
  };

  if (argv[0] === INSTALL_ARG) {
    try {
      await ensureDeps((argv[1] === "embed" ? "embed" : "core") as DepsSet, {
        ...opts,
        onProgress: undefined,
      });
    } catch (e) {
      logLine(opts, (e as Error).message);
      process.exitCode = 1;
    }
    return;
  }

  if (usesDepsInstall(pluginRoot)) {
    if (isHook) {
      if (!hookDepsReady(argv, opts, bootstrapPath)) return;
    } else {
      try {
        await ensureDeps("core", opts);
      } catch (e) {
        process.stderr.write(`${(e as Error).message}\n`);
        process.exitCode = 1;
        return;
      }
    }
  }
  await import(pathToFileURL(path.join(dist, "cli.js")).href);
}

await main();
