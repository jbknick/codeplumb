// The other open pull requests against the same base branch that change the same files (issue #430). One list call,
// then the changed files by one `git fetch`, or by the API on a shallow checkout or when the fetch fails. Only that one
// child process gets the GitHub token, in its environment. It never fails the job: anything wrong means no section.
import { matchesAny } from "../../packages/core/src/config/index.js";
import { loadIgnores } from "../../packages/core/src/ignore/load.js";
import { ApiError, githubRequest } from "./github.js";
import type { Exec, ExecResult } from "./run.js";

export interface Overlap {
  /** The other pull request. */
  number: number;
  /** The files both change, in path order. Untrusted text. */
  paths: string[];
}

export interface OverlapContext {
  env: NodeJS.ProcessEnv;
  exec: Exec;
  cwd: string;
  /** The children's environment, without the GitHub token. */
  plainEnv: NodeJS.ProcessEnv;
  token: string;
  repo: string;
  pr: number;
  baseBranch: string;
  /** The reviewed range. */
  base: string;
  head: string;
  log: (line: string) => void;
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  /** Called with the headers of every API answer (the token check). */
  onHeaders?: (headers: Headers) => void;
  /** The time limit for the whole lookup. */
  limitMs?: number;
}

export const OVERLAP_LIMIT_MS = 20_000;
const CLEANUP_LIMIT_MS = 5_000;
const LISTED = 20;
const MIN_REQUESTS_LEFT = 200;
const PARALLEL = 5;
const REFS = "refs/codeplumb/overlap/";

const LOCKFILES = new Set([
  "package-lock.json",
  "npm-shrinkwrap.json",
  "pnpm-lock.yaml",
  "yarn.lock",
  "bun.lock",
  "bun.lockb",
  "go.sum",
  "Cargo.lock",
  "poetry.lock",
  "uv.lock",
  "Pipfile.lock",
  "Gemfile.lock",
  "composer.lock",
  "packages.lock.json",
  "gradle.lockfile",
]);
const CHANGELOG = /^changelog(\..*)?$/i;

/** Hands out the token on `get` only; it reads it from the environment, so it is in no argument. */
const CREDENTIAL_HELPER =
  '!f() { test "$1" = get || exit 0; echo username=x-access-token; echo "password=$GH_TOKEN"; }; f';

interface ApiPull {
  number?: unknown;
  user?: { login?: string; type?: string } | null;
}
interface ApiFile {
  filename?: unknown;
  previous_filename?: unknown;
}

const isDependencyBot = (p: ApiPull): boolean =>
  p.user?.type === "Bot" && /dependabot|renovate/.test(p.user.login ?? "");

/** The overlapping pull requests, most recently updated first; empty when there are none or they cannot be known. */
export async function findOverlap(ctx: OverlapContext): Promise<Overlap[]> {
  const limit = ctx.limitMs ?? OVERLAP_LIMIT_MS;
  const deadline = Date.now() + limit;
  const signal = AbortSignal.timeout(limit);
  let timedOut = false;
  const expired = (): boolean => timedOut || signal.aborted || Date.now() >= deadline;
  const checkTime = (): void => {
    if (expired()) throw new Error("time limit");
  };
  const gitEnv = ctx.plainEnv;

  const git = async (args: string[], env = gitEnv): Promise<ExecResult> => {
    checkTime();
    const r = await ctx.exec("git", args, ctx.cwd, env, Math.max(1, deadline - Date.now()));
    if (r.timedOut) timedOut = true;
    checkTime();
    return r;
  };

  let remaining: number | undefined;
  const doFetch = ctx.fetch ?? fetch;
  const apiUrl = (ctx.env.GITHUB_API_URL || "https://api.github.com").replace(/\/+$/, "");
  const get = async <T>(path: string): Promise<T> => {
    checkTime();
    const res = await githubRequest(
      (url, init) => doFetch(url, { ...init, signal }),
      ctx.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms))),
      ctx.token,
      "GET",
      `${apiUrl}/repos/${ctx.repo}${path}`,
      undefined,
      (headers) => {
        ctx.onHeaders?.(headers);
        const left = headers.get("x-ratelimit-remaining");
        if (left !== null) remaining = Number(left);
      },
    );
    return (await res.json()) as T;
  };
  const lowOnRequests = (): boolean => remaining !== undefined && remaining < MIN_REQUESTS_LEFT;

  let globs: string[] = [];
  const shared = (paths: Iterable<string>): string[] =>
    [...new Set(paths)].filter((p) => {
      const name = p.slice(p.lastIndexOf("/") + 1);
      return p !== "" && !LOCKFILES.has(name) && !CHANGELOG.test(name) && !matchesAny(globs, p);
    });

  /** The files `head` changes since its merge base with `base`, a rename under both names; null when git cannot say. */
  const changed = async (base: string, head: string): Promise<string[] | null> => {
    const mb = await git(["merge-base", "--end-of-options", base, head]);
    if (mb.code !== 0) return null;
    const diff = await git([
      "diff",
      "--name-only",
      "--no-renames",
      "--no-relative",
      "-z",
      "--end-of-options",
      mb.stdout.trim(),
      head,
      "--",
    ]);
    return diff.code === 0 ? shared(diff.stdout.split("\0")) : null;
  };

  const overlapOf = (number: number, files: string[], own: Set<string>): Overlap[] => {
    const paths = files.filter((p) => own.has(p)).sort();
    return paths.length === 0 ? [] : [{ number, paths }];
  };

  /** By git; null when the fetch is not possible or refused, so the API has to answer. */
  const byGit = async (numbers: number[], own: Set<string>): Promise<Overlap[] | null> => {
    const server = (ctx.env.GITHUB_SERVER_URL ?? "").replace(/\/+$/, "");
    const repository = ctx.env.GITHUB_REPOSITORY ?? "";
    if (server === "" || repository === "") return null;
    const shallow = await git(["rev-parse", "--is-shallow-repository"]);
    if (shallow.stdout.trim() !== "false") return null;
    // The helper is bound to the server's own address, so a rewritten URL (`insteadOf`) or a redirect gets nothing.
    const { protocol, host } = new URL(server);
    const scoped = `credential.${protocol}//${host}.helper`;
    try {
      const fetched = await git(
        [
          // No hook and no maintenance run, which would inherit the token.
          ...["-c", "core.hooksPath=/dev/null", "-c", "maintenance.auto=false", "-c", "gc.auto=0"],
          ...["-c", "credential.helper=", "-c", `${scoped}=`, "-c", `${scoped}=${CREDENTIAL_HELPER}`],
          ...["fetch", "--no-tags", "--no-recurse-submodules", "--no-write-fetch-head"],
          `${server}/${repository}.git`,
          `+refs/heads/${ctx.baseBranch}:${REFS}base`,
          ...numbers.map((n) => `+refs/pull/${n}/head:${REFS}pr-${n}`),
        ],
        { ...gitEnv, GH_TOKEN: ctx.token, GIT_TERMINAL_PROMPT: "0" },
      );
      if (fetched.code !== 0) return null;
      const found: Overlap[] = [];
      for (const n of numbers) {
        const theirs = `${REFS}pr-${n}`;
        // Stacked: one head contains the other.
        const below = await git(["merge-base", "--is-ancestor", theirs, ctx.head]);
        const above = await git(["merge-base", "--is-ancestor", ctx.head, theirs]);
        if (below.code === 0 || above.code === 0) continue;
        const files = await changed(`${REFS}base`, theirs);
        if (files !== null) found.push(...overlapOf(n, files, own));
      }
      return found;
    } finally {
      await removeRefs(ctx, gitEnv);
    }
  };

  /** One page of files per pull request, `PARALLEL` at a time. Stacked pull requests cannot be told apart here. */
  const byApi = async (numbers: number[], own: Set<string>): Promise<Overlap[]> => {
    const results: Overlap[][] = numbers.map(() => []);
    let next = 0;
    const worker = async (): Promise<void> => {
      while (next < numbers.length) {
        const i = next++;
        const n = numbers[i] as number;
        try {
          const files = await get<ApiFile[]>(`/pulls/${n}/files?per_page=100`);
          const names = files
            .flatMap((f) => [f.filename, f.previous_filename])
            .filter((p): p is string => typeof p === "string");
          results[i] = overlapOf(n, shared(names), own);
        } catch (err) {
          const limited = err instanceof ApiError && err.status === 429;
          // The other workers take no further pull request.
          if (limited) next = numbers.length;
          if (limited || expired()) throw err;
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(PARALLEL, numbers.length) }, worker));
    checkTime();
    return results.flat();
  };

  try {
    const pulls = await get<ApiPull[]>(
      `/pulls?state=open&base=${encodeURIComponent(ctx.baseBranch)}&sort=updated&direction=desc&per_page=${LISTED}`,
    );
    if (lowOnRequests()) return [];
    const numbers = pulls
      .filter((p) => p.number !== ctx.pr && !isDependencyBot(p))
      .map((p) => p.number)
      .filter((n): n is number => Number.isSafeInteger(n) && (n as number) > 0);
    if (numbers.length === 0) return [];
    globs = loadIgnores(ctx.cwd).ignores.entries.map((e) => e.glob);
    const ownFiles = await changed(ctx.base, ctx.head);
    if (ownFiles === null || ownFiles.length === 0) return [];
    const own = new Set(ownFiles);
    return (await byGit(numbers, own)) ?? (await byApi(numbers, own));
  } catch (err) {
    if (expired()) {
      ctx.log(`codeplumb-action: open pull request overlap left out: it took over ${limit / 1000} s`);
    } else if (!(err instanceof ApiError && (err.status === 429 || lowOnRequests()))) {
      const reason = (err instanceof Error ? err.message : String(err))
        .split(ctx.token)
        .join("***")
        .replace(/[\r\n]+/g, " ")
        .slice(0, 300);
      ctx.log(`codeplumb-action: open pull request overlap unavailable: ${reason}`);
    }
    return [];
  }
}

/** Deletes the private refs, with its own time limit so that it also runs after the lookup's has passed. */
async function removeRefs(ctx: OverlapContext, env: NodeJS.ProcessEnv): Promise<void> {
  const run = (args: string[]) => ctx.exec("git", args, ctx.cwd, env, CLEANUP_LIMIT_MS);
  const list = await run(["for-each-ref", "--format=%(refname)", REFS]);
  for (const ref of list.stdout.split("\n").filter((r) => r.startsWith(REFS)))
    await run(["update-ref", "-d", ref]);
}
