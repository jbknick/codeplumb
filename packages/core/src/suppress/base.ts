import { spawnSync } from "node:child_process";

const GIT_MAX_BUFFER = 64 * 1024 * 1024;
/** Every git call here is capped; a timeout or error counts as "no base" and the check fails open. */
export const GIT_TIMEOUT_MS = 500;

function git(root: string, args: string[]): { ok: boolean; out: string } {
  const r = spawnSync("git", ["-c", "core.quotepath=off", ...args], {
    cwd: root,
    maxBuffer: GIT_MAX_BUFFER,
    timeout: GIT_TIMEOUT_MS,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  });
  return { ok: r.status === 0, out: (r.stdout ?? "").trim() };
}

const commitOf = (root: string, ref: string): string | undefined => {
  if (ref === "" || ref.startsWith("-")) return undefined;
  const r = git(root, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]);
  return r.ok && r.out !== "" ? r.out : undefined;
};

/**
 * The commit the turn-end check compares against (spec section 14): `configBase` (`check.base`) when it names a
 * commit; else the merge-base of HEAD with `origin/<default branch>`; else `main` or `master`; else HEAD. Undefined
 * when the directory is no git repository with a commit.
 */
export function resolveBaseRef(root: string, configBase?: string): string | undefined {
  const head = commitOf(root, "HEAD");
  if (head === undefined) return undefined;
  const mergeBase = (ref: string): string | undefined => {
    const c = commitOf(root, ref);
    if (c === undefined) return undefined;
    const m = git(root, ["merge-base", "HEAD", c]);
    return m.ok && m.out !== "" ? m.out : c;
  };
  if (configBase !== undefined) {
    const c = commitOf(root, configBase);
    if (c !== undefined) return c;
  }
  const sym = git(root, ["symbolic-ref", "--quiet", "refs/remotes/origin/HEAD"]);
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
export function resolveExplicitBase(root: string, ref: string): string | undefined {
  const head = commitOf(root, "HEAD");
  const c = commitOf(root, ref);
  if (head === undefined || c === undefined) return undefined;
  const m = git(root, ["merge-base", head, c]);
  return m.ok && m.out !== "" ? m.out : c;
}

export interface BaseReader {
  /** The base commit, or undefined when there is none. */
  readonly ref: string | undefined;
  /** The text of `relPath` at the base; undefined when the file is not there (or there is no base). */
  read(relPath: string): string | undefined;
  /** Reads these files at the base in one git call, so the next `read` of each is answered without a spawn. */
  prefetch(relPaths: readonly string[]): void;
}

/**
 * The blobs named by `specs` (`<rev>:<path>`), read with one `git cat-file --batch` call instead of one `git show`
 * each. A spec maps to its text, or to undefined when git has no such object. A spec that git did not answer as a
 * plain blob (a tree, an ambiguous name, a timeout) is absent from the map: the caller reads it the old way.
 */
export function readBlobs(root: string, specs: readonly string[]): Map<string, string | undefined> {
  const out = new Map<string, string | undefined>();
  const asked = specs.filter((s) => !/[\n\r]/.test(s));
  if (asked.length === 0) return out;
  const r = spawnSync("git", ["-c", "core.quotepath=off", "cat-file", "--batch"], {
    cwd: root,
    input: `${asked.join("\n")}\n`,
    maxBuffer: GIT_MAX_BUFFER,
    timeout: GIT_TIMEOUT_MS,
    stdio: ["pipe", "pipe", "ignore"],
  });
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

/** Resolves the base once and reads files at it through git. Make one per Stop. */
export function baseReader(root: string, configBase?: string): BaseReader {
  const ref = resolveBaseRef(root, configBase);
  const fetched = new Map<string, string | undefined>();
  return {
    ref,
    prefetch(relPaths) {
      if (ref === undefined) return;
      for (const [spec, text] of readBlobs(
        root,
        relPaths.map((p) => `${ref}:${p}`),
      ))
        fetched.set(spec, text);
    },
    read(relPath) {
      if (ref === undefined) return undefined;
      if (fetched.has(`${ref}:${relPath}`)) return fetched.get(`${ref}:${relPath}`);
      const r = spawnSync("git", ["-c", "core.quotepath=off", "show", `${ref}:${relPath}`], {
        cwd: root,
        maxBuffer: GIT_MAX_BUFFER,
        timeout: GIT_TIMEOUT_MS,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      });
      return r.status === 0 ? r.stdout : undefined;
    },
  };
}
