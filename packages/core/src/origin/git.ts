import { execFile } from "node:child_process";

const MAX_BUFFER = 64 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 30_000;

/** The codes an `OriginError` carries. */
export type OriginErrorCode = "shallow_clone" | "head_mismatch" | "git_failed" | "git_timeout";

/** A bug-origin error with a stable `code`, so a command can print one line that names the problem. */
export class OriginError extends Error {
  constructor(
    readonly code: OriginErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "OriginError";
  }
}

/** A git call that exited non-zero or ran past its timeout. */
export class OriginGitError extends OriginError {
  constructor(
    code: "git_failed" | "git_timeout",
    /** The first argument of the call (`blame`, `log`, ...). */
    readonly command: string,
    /** The trimmed stderr of the call. */
    readonly stderr: string,
  ) {
    super(
      code,
      code === "git_timeout"
        ? `git ${command} timed out${stderr === "" ? "" : `: ${stderr}`}`
        : `git ${command} failed${stderr === "" ? "" : `: ${stderr}`}`,
    );
    this.name = "OriginGitError";
  }
}

export interface RunGitOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
}

/**
 * Runs `git <args>` in `cwd` and resolves with its stdout. Reads only: `--no-optional-locks` keeps a read from
 * refreshing the index, the locale is fixed, no prompt can block, and no pager starts. A non-zero exit or a timeout
 * throws `OriginGitError`.
 */
export function runGit(cwd: string, args: readonly string[], opts: RunGitOptions = {}): Promise<string> {
  const timeout = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  return new Promise((resolve, reject) => {
    execFile(
      "git",
      ["--no-pager", "--no-optional-locks", "-c", "core.quotepath=off", ...args],
      {
        cwd,
        maxBuffer: MAX_BUFFER,
        timeout,
        encoding: "utf8",
        env: { ...process.env, LC_ALL: "C", GIT_TERMINAL_PROMPT: "0" },
        ...(opts.signal === undefined ? {} : { signal: opts.signal }),
      },
      (err, stdout, stderr) => {
        if (err === null) return resolve(stdout);
        const first = args[0] ?? "";
        const text = String(stderr ?? "").trim();
        const killed = (err as { killed?: boolean }).killed === true;
        if (opts.signal?.aborted === true && !killed) return reject(err);
        reject(new OriginGitError(killed ? "git_timeout" : "git_failed", first, text));
      },
    );
  });
}

/** Throws `OriginError("shallow_clone", ...)` when the clone in `cwd` lacks the full history. */
export async function assertFullHistory(cwd: string): Promise<void> {
  const out = await runGit(cwd, ["rev-parse", "--is-shallow-repository"]);
  if (out.trim() === "true") {
    throw new OriginError(
      "shallow_clone",
      "bug origin needs the full git history: run git fetch --unshallow (in CI, set fetch-depth: 0)",
    );
  }
}
