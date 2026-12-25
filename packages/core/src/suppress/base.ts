import { type SpawnSyncReturns, spawnSync } from "node:child_process";

const GIT_MAX_BUFFER = 64 * 1024 * 1024;
/** A reader of the gate keeps a text it read up to this size, so a file asked for again costs no second git call. */
const KEEP_BYTES = 1024 * 1024;
/** The most paths, and about the most bytes of paths, one `git ls-tree` is given: a command line has a limit. */
const PATHS_PER_CALL = 1000;
const PATH_BYTES_PER_CALL = process.platform === "win32" ? 30_000 : 100_000;
/**
 * After a hook reader's batched read failed or was cut short, the files it did not answer are asked again in batches of
 * this many paths (one `git cat-file --batch` each), so a batch that failed for its size still reads them.
 */
export const BASE_RETRY_CHUNK = 50;
/**
 * The most files a hook reader reads one `git show` at a time once its batched read has failed. A file past the cap
 * is not read: its base counts as unreadable (the checks fail open, as for any unreadable base) and `notCompared`
 * counts it, so the hook can say how many files were not compared.
 */
export const BASE_FALLBACK_MAX_READS = 50;
/** Every git call of a hook is capped; a timeout or error counts as "no base" and the check fails open. */
export const GIT_TIMEOUT_MS = 500;
/**
 * The cap of the gate's git calls. A caller that passes a `timeoutMs` to the functions here also gets a `GitError`
 * for a git call that fails or times out, instead of "no base" or "no file".
 */
export const GATE_GIT_TIMEOUT_MS = 30_000;

/** A git call that failed or ran out of time. Only thrown to callers that pass a `timeoutMs`. */
export class GitError extends Error {}

/** Git wrote more than the buffer holds: what it was asked for is too large to read, which is not a failure of git. */
const overflowed = (error: Error | undefined): boolean =>
  (error as NodeJS.ErrnoException | undefined)?.code === "ENOBUFS";

function gitError(command: string, error: Error | undefined, timeoutMs: number): GitError {
  const timedOut = (error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT";
  return new GitError(`git ${command} ${timedOut ? `timed out after ${timeoutMs / 1000} s` : "failed"}`);
}

/** For `rev-parse --verify`, `merge-base` and `symbolic-ref`: exit 1 is git's "there is none", not a failure. */
function git(root: string, args: string[], timeoutMs?: number): { ok: boolean; out: string } {
  const r = spawnSync("git", ["-c", "core.quotepath=off", ...args], {
    cwd: root,
    maxBuffer: GIT_MAX_BUFFER,
    timeout: timeoutMs ?? GIT_TIMEOUT_MS,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  });
  if (timeoutMs !== undefined && (r.error !== undefined || (r.status !== 0 && r.status !== 1)))
    throw gitError(args[0] ?? "", r.error, timeoutMs);
  return { ok: r.status === 0, out: (r.stdout ?? "").trim() };
}

/** `paths` in runs that each fit one command line; a path longer than the byte cap goes alone. */
function chunks(paths: readonly string[]): string[][] {
  const out: string[][] = [];
  let chunk: string[] = [];
  let bytes = 0;
  for (const p of paths) {
    const size = Buffer.byteLength(p) + 1;
    if (chunk.length > 0 && (chunk.length === PATHS_PER_CALL || bytes + size > PATH_BYTES_PER_CALL)) {
      out.push(chunk);
      chunk = [];
      bytes = 0;
    }
    chunk.push(p);
    bytes += size;
  }
  if (chunk.length > 0) out.push(chunk);
  return out;
}

/** The output of a git call that has to exit 0, or a `GitError`; undefined when it is more than the buffer holds. */
function gitOutput(root: string, args: string[], command: string, timeoutMs: number): string | undefined {
  const r = spawnSync("git", ["-c", "core.quotepath=off", ...args], {
    cwd: root,
    maxBuffer: GIT_MAX_BUFFER,
    timeout: timeoutMs,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  });
  if (overflowed(r.error)) return undefined;
  if (r.error !== undefined || r.status !== 0) throw gitError(command, r.error, timeoutMs);
  return r.stdout;
}

const commitOf = (root: string, ref: string, timeoutMs?: number): string | undefined => {
  if (ref === "" || ref.startsWith("-")) return undefined;
  const r = git(root, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], timeoutMs);
  return r.ok && r.out !== "" ? r.out : undefined;
};

/**
 * The commit the turn-end check compares against (spec section 14): `configBase` (`check.base`) when it names a
 * commit; else the merge-base of HEAD with `origin/<default branch>`; else `main` or `master`; else HEAD. Undefined
 * when the directory is no git repository with a commit.
 */
export function resolveBaseRef(root: string, configBase?: string, timeoutMs?: number): string | undefined {
  const head = commitOf(root, "HEAD", timeoutMs);
  if (head === undefined) return undefined;
  const mergeBase = (ref: string): string | undefined => {
    const c = commitOf(root, ref, timeoutMs);
    if (c === undefined) return undefined;
    const m = git(root, ["merge-base", "HEAD", c], timeoutMs);
    return m.ok && m.out !== "" ? m.out : c;
  };
  if (configBase !== undefined) {
    const c = commitOf(root, configBase, timeoutMs);
    if (c !== undefined) return c;
  }
  const sym = git(root, ["symbolic-ref", "--quiet", "refs/remotes/origin/HEAD"], timeoutMs);
  if (sym.ok && sym.out.startsWith("refs/remotes/")) {
    const m = mergeBase(sym.out);
    if (m !== undefined) return m;
  }
  for (const name of ["main", "master"]) {
    const m = mergeBase(`refs/heads/${name}`);
    if (m !== undefined) return m;
  }
  return head;
}

/**
 * The merge-base of HEAD with `ref` (a branch, tag or commit named by the caller, as `codeplumb check --base`), or
 * undefined when `ref` is no commit of this repository. Unlike `resolveBaseRef` it never falls back to another base.
 */
export function resolveExplicitBase(root: string, ref: string, timeoutMs?: number): string | undefined {
  const head = commitOf(root, "HEAD", timeoutMs);
  const c = commitOf(root, ref, timeoutMs);
  if (head === undefined || c === undefined) return undefined;
  const m = git(root, ["merge-base", head, c], timeoutMs);
  return m.ok && m.out !== "" ? m.out : c;
}

export interface BaseReader {
  /** The base commit, or undefined when there is none. */
  readonly ref: string | undefined;
  /** The text of `relPath` at the base; undefined when the file is not there (or there is no base). */
  read(relPath: string): string | undefined;
  /**
   * True when the base has the file and `read` gives no text because it is more than the buffer holds. Only a reader
   * made with a `timeoutMs` answers true.
   */
  tooLarge(relPath: string): boolean;
  /**
   * Like `read`, but tells "the base has no such file" (`ok`, `text` undefined) from a read that failed, timed out
   * or was too large (`ok: false`). A reader made with a `timeoutMs` throws a `GitError` on a failed call instead.
   */
  readOutcome(relPath: string): { ok: true; text: string | undefined } | { ok: false };
  /**
   * Asks git about these paths in one call, so a later `read` of each needs no lookup of its own. Does nothing on a
   * reader made without a `timeoutMs`.
   */
  lookUp(relPaths: readonly string[]): void;
  /** Reads these files at the base in one git call, so the next `read` of each is answered without a spawn. */
  prefetch(relPaths: readonly string[]): void;
  /** How many files were not read because the one-by-one fallback reached `BASE_FALLBACK_MAX_READS`. */
  notCompared(): number;
}

/**
 * The blobs named by `specs` (`<rev>:<path>`), read with one `git cat-file --batch` call instead of one `git show`
 * each. A spec maps to its text, or to undefined when git has no such object. A spec that git did not answer as a
 * plain blob (a tree, an ambiguous name, a timeout, more output than the buffer holds) is absent from the map: the
 * caller reads it the old way.
 */
export function readBlobs(
  root: string,
  specs: readonly string[],
  timeoutMs?: number,
): Map<string, string | undefined> {
  const out = new Map<string, string | undefined>();
  const asked = specs.filter((s) => !/[\n\r]/.test(s));
  if (asked.length === 0) return out;
  const r = spawnSync("git", ["-c", "core.quotepath=off", "cat-file", "--batch"], {
    cwd: root,
    input: `${asked.join("\n")}\n`,
    maxBuffer: GIT_MAX_BUFFER,
    timeout: timeoutMs ?? GIT_TIMEOUT_MS,
    stdio: ["pipe", "pipe", "ignore"],
  });
  if (overflowed(r.error)) return out;
  if (timeoutMs !== undefined && (r.error !== undefined || r.status !== 0))
    throw gitError("cat-file", r.error, timeoutMs);
  if (r.status !== 0 || !Buffer.isBuffer(r.stdout)) return out;
  const buf = r.stdout;
  let at = 0;
  for (const spec of asked) {
    const nl = buf.indexOf(0x0a, at);
    if (nl < 0) break;
    const head = buf.toString("utf8", at, nl);
    at = nl + 1;
    if (head === `${spec} missing`) {
      out.set(spec, undefined);
      continue;
    }
    const m = /^[0-9a-f]+ (\w+) (\d+)$/.exec(head);
    if (m === null) {
      if (/ ambiguous$/.test(head)) continue;
      break; // not the format we know: stop, the rest is read one by one
    }
    const size = Number(m[2]);
    if (m[1] === "blob") out.set(spec, buf.toString("utf8", at, at + size));
    at += size + 1;
  }
  return out;
}

/** One `git show <spec>` of a hook reader (capped at `GIT_TIMEOUT_MS`): the single read `read` and `readOutcome` share. */
function gitShow(root: string, spec: string): SpawnSyncReturns<string> {
  return spawnSync("git", ["-c", "core.quotepath=off", "show", spec], {
    cwd: root,
    maxBuffer: GIT_MAX_BUFFER,
    timeout: GIT_TIMEOUT_MS,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  });
}

/**
 * The paths of `relPaths` that `ref` lists nothing for, by one `git ls-tree` per run of paths that fits a command
 * line. `ls-tree` descends into a directory, so the path of a directory the base has lists its entries under other
 * names and reads as absent here; for a file of the working copy that is the same as no file at the base. A run whose call fails or times out adds none: those paths are read one by one.
 */
function absentAtBase(root: string, ref: string, relPaths: readonly string[]): string[] {
  const absent: string[] = [];
  for (const chunk of chunks([...new Set(relPaths)])) {
    try {
      const out = gitOutput(
        root,
        ["--literal-pathspecs", "ls-tree", "-z", ref, "--", ...chunk],
        "ls-tree",
        GIT_TIMEOUT_MS,
      );
      if (out === undefined) continue;
      const listed = new Set(out.split("\0").map((e) => e.slice(e.indexOf("\t") + 1)));
      for (const p of chunk) if (!listed.has(p)) absent.push(p);
    } catch {
      // this run is read one by one
    }
  }
  return absent;
}

/** Resolves the base once and reads files at it through git. Make one per Stop. */
export function baseReader(root: string, configBase?: string, timeoutMs?: number): BaseReader {
  const ref = resolveBaseRef(root, configBase, timeoutMs);
  const fetched = new Map<string, string | undefined>();
  // With a `timeoutMs` the tree says whether a file is there, before it is read: `git show` exits the same way for an
  // absent path and for a failure, and `cat-file --batch` answers "missing" for an object it cannot read. The tree is
  // never asked for sizes: in a blobless clone that fetches every blob. `null`: the base has no file at the path.
  const oids = new Map<string, string | null>();
  const overflows = new Set<string>();
  // Set once a prefetch of a hook reader was not fully answered: the fallback then asks git no more than the caps allow.
  let degraded = false;
  let singleReads = 0;
  const skipped = new Set<string>();
  /** One `git show` of the fallback, or undefined (and the file counted as not compared) past `BASE_FALLBACK_MAX_READS`. */
  const show = (spec: string, relPath: string): SpawnSyncReturns<string> | undefined => {
    if (degraded && singleReads >= BASE_FALLBACK_MAX_READS) {
      skipped.add(relPath);
      return undefined;
    }
    singleReads++;
    const r = gitShow(root, spec);
    if (degraded && r.error === undefined && r.status === 0) fetched.set(spec, r.stdout);
    return r;
  };
  const lookUp = (relPaths: readonly string[], ms: number): void => {
    for (const chunk of chunks([...new Set(relPaths)].filter((p) => !oids.has(p)))) {
      const args = ["--literal-pathspecs", "ls-tree", "-z", ref as string, "--", ...chunk];
      const out = gitOutput(root, args, "ls-tree", ms);
      if (out === undefined) throw new GitError("git ls-tree failed");
      for (const p of chunk) oids.set(p, null);
      for (const entry of out.split("\0")) {
        const m = /^\d+ blob ([0-9a-f]+)\t([\s\S]+)$/.exec(entry);
        if (m !== null) oids.set(m[2] as string, m[1] as string);
      }
    }
  };
  const fromTree = (relPath: string, ms: number): string | undefined => {
    lookUp([relPath], ms);
    const oid = oids.get(relPath);
    if (oid === null || oid === undefined) return undefined;
    const text = gitOutput(root, ["cat-file", "blob", oid], "cat-file", ms);
    if (text === undefined) overflows.add(relPath);
    return text;
  };
  return {
    ref,
    tooLarge(relPath) {
      if (ref === undefined || timeoutMs === undefined) return false;
      this.read(relPath);
      return overflows.has(relPath);
    },
    readOutcome(relPath) {
      if (ref === undefined) return { ok: true, text: undefined };
      const spec = `${ref}:${relPath}`;
      if (fetched.has(spec)) return { ok: true, text: fetched.get(spec) };
      if (timeoutMs !== undefined) {
        const text = this.read(relPath);
        return overflows.has(relPath) ? { ok: false } : { ok: true, text };
      }
      const shown = show(spec, relPath);
      if (shown === undefined || shown.error !== undefined) return { ok: false };
      if (shown.status === 0) return { ok: true, text: shown.stdout };
      // After a failed batch the prefetch's one `ls-tree` has already said which paths are absent: a failed read is a failure.
      if (degraded) return { ok: false };
      // `git show` exits the same way for an absent path and for a failure: the tree says which (empty: absent).
      const tree = spawnSync(
        "git",
        ["-c", "core.quotepath=off", "--literal-pathspecs", "ls-tree", "-z", ref, "--", relPath],
        { cwd: root, timeout: GIT_TIMEOUT_MS, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
      );
      return tree.error === undefined && tree.status === 0 && tree.stdout === ""
        ? { ok: true, text: undefined }
        : { ok: false };
    },
    lookUp(relPaths) {
      if (ref !== undefined && timeoutMs !== undefined) lookUp(relPaths, timeoutMs);
    },
    prefetch(relPaths) {
      if (ref === undefined) return;
      let wanted = relPaths;
      if (timeoutMs !== undefined) {
        lookUp(relPaths, timeoutMs);
        wanted = relPaths.filter((p) => oids.get(p) !== null);
      }
      // With a `timeoutMs` a "missing" answer for a file the tree lists is left to `read`, which fails on it.
      const answered = readBlobs(
        root,
        wanted.map((p) => `${ref}:${p}`),
        timeoutMs,
      );
      for (const [spec, text] of answered)
        if (text !== undefined || timeoutMs === undefined) fetched.set(spec, text);
      if (timeoutMs !== undefined) return;
      // A hook reader whose batch failed or was cut short: one `git ls-tree` per run of paths finds the files the base
      // does not have, so each of them costs no `git show` (and no `ls-tree`) of its own; the others are read one by one.
      const unanswered = wanted.filter((p) => !answered.has(`${ref}:${p}`));
      if (unanswered.length === 0) return;
      degraded = true;
      const absent = new Set(absentAtBase(root, ref, unanswered));
      for (const p of absent) fetched.set(`${ref}:${p}`, undefined);
      // The files the base has: asked again in smaller batches, so one that failed for its size can still be read.
      const present = unanswered.filter((p) => !absent.has(p));
      for (let i = 0; i < present.length; i += BASE_RETRY_CHUNK)
        for (const [spec, text] of readBlobs(
          root,
          present.slice(i, i + BASE_RETRY_CHUNK).map((p) => `${ref}:${p}`),
        ))
          fetched.set(spec, text);
    },
    notCompared: () => skipped.size,
    read(relPath) {
      if (ref === undefined) return undefined;
      const spec = `${ref}:${relPath}`;
      if (fetched.has(spec)) return fetched.get(spec);
      if (timeoutMs !== undefined) {
        const text = overflows.has(relPath) ? undefined : fromTree(relPath, timeoutMs);
        if ((text?.length ?? 0) <= KEEP_BYTES) fetched.set(spec, text);
        return text;
      }
      const r = show(spec, relPath);
      return r?.status === 0 ? r.stdout : undefined;
    },
  };
}
