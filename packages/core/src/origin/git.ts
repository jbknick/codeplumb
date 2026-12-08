import { execFile } from "node:child_process";

const MAX_BUFFER = 64 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 30_000;

/** The codes an `OriginError` carries. */
export type OriginErrorCode =
  | "shallow_clone"
  | "head_mismatch"
  | "git_failed"
  | "git_timeout"
  | "bad_ref"
  | "unsupported_object_format";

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
 * Settings the parsers in this folder rely on, pinned so a user's or a machine's git config cannot change the output:
 * no color, plain paths, the default diff algorithm and hunk merging, standard prefixes, rename detection on, no blame
 * markers (the ignore-revs list is reset with `--ignore-revs-file=` on the blame call: an empty `-c` value does not reset it), no signature text in logs, UTF-8 output. (An external diff driver and text conversion are
 * switched off per call with `--no-ext-diff` and `--no-textconv`; paths are read literally via `GIT_LITERAL_PATHSPECS`.)
 */
const PINNED_CONFIG = [
  "core.quotepath=off",
  "color.ui=false",
  "diff.algorithm=myers",
  "diff.interHunkContext=0",
  "diff.noprefix=false",
  "diff.mnemonicPrefix=false",
  "diff.renames=true",
  "diff.renameLimit=0",
  "diff.indentHeuristic=true",
  "blame.markIgnoredLines=false",
  "blame.markUnblamableLines=false",
  "log.showSignature=false",
  "i18n.logOutputEncoding=UTF-8",
];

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
      ["--no-pager", "--no-optional-locks", ...PINNED_CONFIG.flatMap((c) => ["-c", c]), ...args],
      {
        cwd,
        maxBuffer: MAX_BUFFER,
        timeout,
        encoding: "utf8",
        env: { ...process.env, LC_ALL: "C", GIT_TERMINAL_PROMPT: "0", GIT_LITERAL_PATHSPECS: "1" },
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

/**
 * Throws `OriginError("shallow_clone", ...)` when the clone in `cwd` lacks the full history, and
 * `OriginError("unsupported_object_format", ...)` for a repository that names objects with SHA-256 (the report's
 * commit ids are 40 hex characters, so bug origin supports SHA-1 repositories only).
 */
export async function assertFullHistory(cwd: string): Promise<void> {
  const format = (await runGit(cwd, ["rev-parse", "--show-object-format"])).trim();
  if (format !== "sha1") {
    throw new OriginError(
      "unsupported_object_format",
      `bug origin supports SHA-1 repositories only (this one uses ${format})`,
    );
  }
  const out = await runGit(cwd, ["rev-parse", "--is-shallow-repository"]);
  if (out.trim() === "true") {
    throw new OriginError(
      "shallow_clone",
      "bug origin needs the full git history: run git fetch --unshallow (in CI, set fetch-depth: 0)",
    );
  }
}

/** Resolves `ref` to a full commit sha. A ref that starts with `-` or is empty is refused; nothing is read as an option. */
export async function resolveCommit(cwd: string, ref: string): Promise<string> {
  if (ref === "" || ref.startsWith("-")) throw new OriginError("bad_ref", `invalid git ref: "${ref}"`);
  try {
    return (
      await runGit(cwd, ["rev-parse", "--verify", "--quiet", "--end-of-options", `${ref}^{commit}`])
    ).trim();
  } catch (err) {
    if (err instanceof OriginGitError && err.code === "git_failed")
      throw new OriginError("bad_ref", `unknown git ref: ${ref}`);
    throw err;
  }
}
