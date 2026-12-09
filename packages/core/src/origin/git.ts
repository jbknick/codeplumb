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
  | "unsupported_object_format"
  | "git_output_too_large"
  | "git_too_old"
  | "stale_index"
  | "pr_not_found";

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
  /** Largest stdout, in bytes (default 64 MiB). A call that prints more fails with `git_output_too_large`. */
  maxBufferBytes?: number;
}

/** The oldest git the flags used here need: `rev-parse` accepts `--end-of-options` from 2.30 (`--show-object-format` exists from 2.25). */
export const MIN_GIT_VERSION = [2, 30] as const;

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
        maxBuffer: opts.maxBufferBytes ?? MAX_BUFFER,
        timeout,
        encoding: "utf8",
        env: { ...process.env, LC_ALL: "C", GIT_TERMINAL_PROMPT: "0", GIT_LITERAL_PATHSPECS: "1" },
        ...(opts.signal === undefined ? {} : { signal: opts.signal }),
      },
      (err, stdout, stderr) => {
        if (err === null) return resolve(stdout);
        const first = args[0] ?? "";
        if ((err as { code?: string }).code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER")
          return reject(
            new OriginError(
              "git_output_too_large",
              `git ${first} printed more than ${opts.maxBufferBytes ?? MAX_BUFFER} bytes`,
            ),
          );
        const text = String(stderr ?? "").trim();
        const killed = (err as { killed?: boolean }).killed === true;
        if (opts.signal?.aborted === true && !killed) return reject(err);
        reject(new OriginGitError(killed ? "git_timeout" : "git_failed", first, text));
      },
    );
  });
}

/** Reads `major.minor` from the output of `git version` ("git version 2.43.0", "git version 2.39.3 (Apple Git-146)"). */
export function parseGitVersion(text: string): [number, number] | undefined {
  const m = /^git version (\d{1,6})\.(\d{1,6})/.exec(text);
  return m === null ? undefined : [Number(m[1]), Number(m[2])];
}

/** Throws `OriginError("git_too_old", ...)` when the text of `git version` names a version below `MIN_GIT_VERSION`. */
export function checkGitVersion(text: string): void {
  const v = parseGitVersion(text);
  const [maj, min] = MIN_GIT_VERSION;
  if (v === undefined || v[0] < maj || (v[0] === maj && v[1] < min))
    throw new OriginError(
      "git_too_old",
      `bug origin needs git ${maj}.${min} or newer (found: ${text.trim() || "unknown"})`,
    );
}

let versionChecked: Promise<void> | undefined;

/**
 * Fails with `OriginError("git_too_old", ...)` when the installed git is older than `MIN_GIT_VERSION` (2.30). The
 * check runs once per process; a failed check or a failed call is not cached, so the next call asks again.
 */
export function assertGitVersion(cwd: string): Promise<void> {
  if (versionChecked === undefined) {
    const check = runGit(cwd, ["version"]).then(checkGitVersion);
    versionChecked = check;
    check.catch(() => {
      if (versionChecked === check) versionChecked = undefined;
    });
  }
  return versionChecked;
}

/**
 * Throws `OriginError("git_too_old", ...)` for a git older than 2.30, `OriginError("shallow_clone", ...)` when the clone in `cwd` lacks the full history, and
 * `OriginError("unsupported_object_format", ...)` for a repository that names objects with SHA-256 (the report's
 * commit ids are 40 hex characters, so bug origin supports SHA-1 repositories only).
 */
export async function assertFullHistory(cwd: string): Promise<void> {
  await assertGitVersion(cwd);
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
