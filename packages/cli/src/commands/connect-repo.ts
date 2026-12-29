import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import {
  cleanUntrustedText,
  loadConfig,
  loadWorkspaceFile,
  looksLikeUrl,
  openStore,
  repoName,
  resolvePaths,
  resolveTeamSettings,
  WORKSPACE_FILE,
  WorkspaceFileSchema,
} from "@codeplumb/core";
import type { Command } from "commander";
import { EXIT_ERROR, EXIT_OK, fail, writeStdout } from "./shared.js";

export interface ConnectedRepoReport {
  name: string;
  path: string;
  root: string;
  initialized: boolean;
  team: { server: string; org: string } | null;
  http_requests?: number;
  endpoints?: number;
}

export interface ConnectRepoResult {
  workspace_file: string;
  dry_run: boolean;
  wrote: boolean;
  repos: ConnectedRepoReport[];
}

function realOrUndefined(p: string): string | undefined {
  try {
    return fs.realpathSync(p);
  } catch {
    return undefined;
  }
}

function gitTopLevel(dir: string): string | undefined {
  const res = spawnSync("git", ["rev-parse", "--show-toplevel"], {
    cwd: dir,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  });
  if (res.error || res.status !== 0) return undefined;
  const top = res.stdout.trim();
  return top === "" ? undefined : top;
}

function portablePath(baseDir: string, targetRoot: string): string {
  const rel = path.relative(baseDir, targetRoot).replace(/\\/g, "/");
  if (rel === "") return ".";
  if (rel.startsWith("../") || rel === "..") return rel;
  return rel.startsWith("./") ? rel : `./${rel}`;
}

function inspectRepo(
  name: string,
  root: string,
  entryPath: string,
  env: NodeJS.ProcessEnv,
): ConnectedRepoReport {
  const paths = resolvePaths(root, env);
  const standaloneDbPath = path.join(
    path.dirname(path.dirname(paths.dataDir)),
    "repos",
    paths.worktreeHash,
    path.basename(paths.dbPath),
  );
  const dbPath = fs.existsSync(paths.dbPath)
    ? paths.dbPath
    : fs.existsSync(standaloneDbPath)
      ? standaloneDbPath
      : undefined;
  const initialized = dbPath !== undefined;
  const config = loadConfig(paths);
  const teamSettings = resolveTeamSettings(config, env);
  const team =
    teamSettings.server !== undefined && teamSettings.org !== undefined
      ? { server: teamSettings.server, org: teamSettings.org }
      : null;

  let httpRequests: number | undefined;
  let endpoints: number | undefined;
  if (dbPath !== undefined) {
    try {
      const store = openStore(dbPath, {
        overlayPath: path.join(path.dirname(dbPath), path.basename(paths.overlayPath)),
        repo: paths.repo,
      });
      try {
        const reqRow = store.db
          .prepare(
            "SELECT COUNT(*) AS n FROM recipe_sites WHERE repo = ? AND layer = 'main' AND probe = 'http-request'",
          )
          .get(store.repo()) as { n: number } | undefined;
        const epRow = store.db
          .prepare(
            "SELECT COUNT(*) AS n FROM adapter_nodes WHERE repo = ? AND layer = 'main' AND kind IN ('endpoint', 'route')",
          )
          .get(store.repo()) as { n: number } | undefined;
        httpRequests = Number(reqRow?.n ?? 0);
        endpoints = Number(epRow?.n ?? 0);
      } finally {
        store.close();
      }
    } catch {
      // leave counts undefined when an existing store is unreadable
    }
  }

  return {
    name,
    path: entryPath,
    root,
    initialized,
    team,
    ...(httpRequests !== undefined ? { http_requests: httpRequests } : {}),
    ...(endpoints !== undefined ? { endpoints } : {}),
  };
}

function writeFileAtomic(file: string, content: string): void {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, `.${path.basename(file)}.${process.pid}.tmp`);
  fs.writeFileSync(tmp, content, "utf8");
  fs.renameSync(tmp, file);
}

/**
 * Links one or more local git repositories in `codeplumb-workspace.json`, merging with any existing entries,
 * reporting initialization and team link status, and validating the written file with `loadWorkspaceFile`.
 */
export function connectRepos(
  rawPaths: readonly string[],
  opts: { workspace?: string; dryRun?: boolean; cwd?: string; env?: NodeJS.ProcessEnv } = {},
): ConnectRepoResult {
  const cwd = opts.cwd ?? process.cwd();
  const env = opts.env ?? process.env;
  const workspaceFile = path.resolve(cwd, opts.workspace ?? WORKSPACE_FILE);
  const wsDir = realOrUndefined(path.dirname(workspaceFile)) ?? path.dirname(workspaceFile);

  const byRoot = new Map<string, { name: string; root: string; entryPath: string }>();

  if (fs.existsSync(workspaceFile)) {
    const existing = loadWorkspaceFile(workspaceFile);
    for (const r of existing.repos) {
      byRoot.set(r.root, { name: r.name, root: r.root, entryPath: portablePath(wsDir, r.root) });
    }
  }

  for (const raw of rawPaths) {
    if (looksLikeUrl(raw)) {
      throw new Error(`repository path must be a local directory, not a URL: ${raw}`);
    }
    const resolved = path.resolve(cwd, raw);
    const real = realOrUndefined(resolved);
    const top = real === undefined ? undefined : gitTopLevel(real);
    const topReal = top === undefined ? undefined : realOrUndefined(top);
    if (real === undefined || topReal === undefined || topReal !== real) {
      throw new Error(`not the root of a git repository: ${raw}`);
    }
    if (!byRoot.has(real)) {
      byRoot.set(real, { name: repoName(real), root: real, entryPath: portablePath(wsDir, real) });
    }
  }

  if (byRoot.size === 0) {
    throw new Error(`no repositories given and ${workspaceFile} does not exist yet`);
  }

  const byName = new Map<string, string>();
  const entries = [...byRoot.values()].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  for (const entry of entries) {
    const prev = byName.get(entry.name);
    if (prev !== undefined && prev !== entry.root) {
      throw new Error(`duplicate repository name "${entry.name}" for ${prev} and ${entry.root}`);
    }
    byName.set(entry.name, entry.root);
  }

  const repos = entries.map((e) => inspectRepo(e.name, e.root, e.entryPath, env));
  const doc = WorkspaceFileSchema.parse({
    repos: entries.map((e) => ({ path: e.entryPath })),
  });
  const text = `${JSON.stringify(doc, null, 2)}\n`;
  const dryRun = opts.dryRun === true;
  if (!dryRun) {
    writeFileAtomic(workspaceFile, text);
    loadWorkspaceFile(workspaceFile);
  }

  return {
    workspace_file: workspaceFile,
    dry_run: dryRun,
    wrote: !dryRun,
    repos,
  };
}

export function formatConnectRepo(result: ConnectRepoResult): string {
  const heading = result.dry_run
    ? `Would write ${result.workspace_file}:`
    : `Wrote ${result.workspace_file}:`;
  const lines = [heading];
  for (const r of result.repos) {
    const initLabel = r.initialized ? "initialized" : "not initialized (run /codeplumb:init)";
    const teamLabel = r.team ? `team: ${cleanUntrustedText(r.team.org, 60)}` : "team: unlinked";
    const probes =
      r.http_requests !== undefined && r.endpoints !== undefined
        ? `, ${r.http_requests} http-request sites, ${r.endpoints} endpoints/routes`
        : "";
    lines.push(`  - ${cleanUntrustedText(r.name, 80)} (${r.path}): ${initLabel}, ${teamLabel}${probes}`);
  }
  return `${lines.join("\n")}\n`;
}

export function registerConnectRepo(program: Command): void {
  program
    .command("connect-repo")
    .description("Link multiple local git repositories in codeplumb-workspace.json")
    .argument("[paths...]", "local git repository root paths to connect")
    .option("--workspace <file>", `path to workspace file (default: ${WORKSPACE_FILE})`)
    .option("--dry-run", "preview the workspace file without writing")
    .option("--json", "print result as JSON")
    .action((rawPaths: string[], opts: { workspace?: string; dryRun?: boolean; json?: boolean }) => {
      try {
        const result = connectRepos(rawPaths, {
          ...(opts.workspace !== undefined ? { workspace: opts.workspace } : {}),
          ...(opts.dryRun === true ? { dryRun: true } : {}),
        });
        writeStdout(opts.json ? `${JSON.stringify(result, null, 2)}\n` : formatConnectRepo(result));
        process.exitCode = EXIT_OK;
      } catch (err) {
        process.stderr.write(`codeplumb: ${err instanceof Error ? err.message : String(err)}\n`);
        process.exitCode = err instanceof Error ? EXIT_ERROR : fail(err);
      }
    });
}
