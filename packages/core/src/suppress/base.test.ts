import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  baseReader,
  GATE_GIT_TIMEOUT_MS,
  GitError,
  readBlobs,
  resolveBaseRef,
  resolveExplicitBase,
} from "./base.js";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function repo(): string {
  const d = realpathSync(mkdtempSync(join(tmpdir(), "cp-base-")));
  dirs.push(d);
  return d;
}
const g = (d: string, ...a: string[]): string =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...a], {
    cwd: d,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  }).trim();
const commit = (d: string, file: string, text: string): string => {
  mkdirSync(join(d, file, ".."), { recursive: true });
  writeFileSync(join(d, file), text);
  g(d, "add", "-A");
  g(d, "commit", "-m", "c");
  return g(d, "rev-parse", "HEAD");
};

describe("resolveBaseRef", () => {
  it("is undefined outside a git repository or without a commit", () => {
    const d = repo();
    expect(resolveBaseRef(d)).toBeUndefined();
    g(d, "init", "-b", "main");
    expect(resolveBaseRef(d)).toBeUndefined();
  });

  it("uses the merge-base with main on a feature branch, and reads files at it", () => {
    const d = repo();
    g(d, "init", "-b", "main");
    const first = commit(d, "a.ts", "one\n");
    g(d, "checkout", "-b", "feature");
    commit(d, "a.ts", "two\n");
    expect(resolveBaseRef(d)).toBe(first);
    const r = baseReader(d);
    expect(r.read("a.ts")).toBe("one\n");
    expect(r.read("missing.ts")).toBeUndefined();
  });

  it("falls back to master, then HEAD", () => {
    const d = repo();
    g(d, "init", "-b", "trunk");
    const first = commit(d, "a.ts", "one\n");
    expect(resolveBaseRef(d)).toBe(first);
    g(d, "branch", "master");
    const second = commit(d, "a.ts", "two\n");
    expect(resolveBaseRef(d)).toBe(first);
    expect(second).not.toBe(first);
  });

  it("prefers the merge-base with origin's default branch", () => {
    const d = repo();
    g(d, "init", "-b", "main");
    const first = commit(d, "a.ts", "one\n");
    g(d, "branch", "dev");
    commit(d, "a.ts", "two\n");
    g(d, "update-ref", "refs/remotes/origin/dev", "dev");
    g(d, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/dev");
    g(d, "checkout", "-b", "feature");
    commit(d, "a.ts", "three\n");
    expect(resolveBaseRef(d)).toBe(first);
  });

  it("honors check.base, and ignores a ref that is missing or looks like an option", () => {
    const d = repo();
    g(d, "init", "-b", "main");
    const first = commit(d, "a.ts", "one\n");
    commit(d, "a.ts", "two\n");
    g(d, "tag", "v1", first);
    expect(resolveBaseRef(d, "v1")).toBe(first);
    expect(resolveBaseRef(d, "nope")).toBe(g(d, "rev-parse", "main"));
    expect(resolveBaseRef(d, "--help")).toBe(g(d, "rev-parse", "main"));
  });
});

describe("resolveExplicitBase", () => {
  it("is the merge-base with the named ref, and undefined for an unknown one", () => {
    const d = repo();
    g(d, "init", "-b", "main");
    const first = commit(d, "a.ts", "export const a = 1;\n");
    g(d, "checkout", "-b", "feature");
    commit(d, "b.ts", "export const b = 1;\n");
    g(d, "checkout", "main");
    commit(d, "c.ts", "export const c = 1;\n");
    g(d, "checkout", "feature");
    expect(resolveExplicitBase(d, "main")).toBe(first);
    expect(resolveExplicitBase(d, "nope")).toBeUndefined();
    expect(resolveExplicitBase(d, "--evil")).toBeUndefined();
  });
});

describe("readBlobs and prefetch", () => {
  it("reads many blobs in one call: text (with non-ASCII and blank lines), missing, and a tree left out", () => {
    const d = repo();
    g(d, "init", "-b", "main");
    commit(d, "a.ts", "one \u00e9\n\n\ntwo\n");
    commit(d, "dir/b.ts", "");
    const got = readBlobs(d, ["HEAD:a.ts", "HEAD:nope.ts", "HEAD:dir/b.ts", "HEAD:dir", "HEAD:a.ts"]);
    expect(got.get("HEAD:a.ts")).toBe("one \u00e9\n\n\ntwo\n");
    expect(got.has("HEAD:nope.ts")).toBe(true);
    expect(got.get("HEAD:nope.ts")).toBeUndefined();
    expect(got.get("HEAD:dir/b.ts")).toBe("");
    expect(got.has("HEAD:dir")).toBe(false);
    expect(readBlobs(d, []).size).toBe(0);
  });

  it("a prefetched reader answers like an unfetched one", () => {
    const d = repo();
    g(d, "init", "-b", "main");
    commit(d, "a.ts", "one\n");
    g(d, "checkout", "-b", "feature");
    commit(d, "a.ts", "two\n");
    const plain = baseReader(d);
    const fetched = baseReader(d);
    fetched.prefetch(["a.ts", "gone.ts"]);
    for (const f of ["a.ts", "gone.ts", "other.ts"]) expect(fetched.read(f)).toBe(plain.read(f));
    expect(fetched.read("a.ts")).toBe("one\n");
  });
});

describe("the batched read and the one-by-one read agree", () => {
  it("on new, changed, renamed, deleted and absent files and on a directory", () => {
    const d = repo();
    g(d, "init", "-b", "main");
    commit(d, "changed.ts", "one\n");
    commit(d, "old-name.ts", "kept\n");
    commit(d, "deleted.ts", "bye\n");
    commit(d, "dir/x.ts", "x\n");
    g(d, "checkout", "-b", "feature");
    commit(d, "changed.ts", "two\nthree\n");
    g(d, "mv", "old-name.ts", "new-name.ts");
    g(d, "rm", "-q", "deleted.ts");
    commit(d, "brand-new.ts", "n\n");
    // The size and suppression checks ask for the base copy at the old path of a renamed file.
    const asked = [
      "changed.ts",
      "old-name.ts",
      "new-name.ts",
      "deleted.ts",
      "brand-new.ts",
      "dir",
      "nope/x.ts",
    ];
    const plain = baseReader(d, "main");
    const batched = baseReader(d, "main");
    batched.prefetch(asked);
    for (const f of asked) {
      expect(batched.readOutcome(f)).toEqual(plain.readOutcome(f));
      expect(batched.read(f)).toBe(plain.read(f));
    }
    expect(batched.readOutcome("old-name.ts")).toEqual({ ok: true, text: "kept\n" });
    expect(batched.readOutcome("brand-new.ts")).toEqual({ ok: true, text: undefined });
    expect(batched.notCompared()).toBe(0);
  });
});

describe("a reader of the gate (with a timeout)", () => {
  it("reads a file, gives undefined for an absent one and throws for one git cannot read", () => {
    const d = repo();
    g(d, "init", "-b", "main");
    commit(d, "a.ts", "one\n");
    commit(d, "dir/b.ts", "two\n");
    const r = baseReader(d, "main", GATE_GIT_TIMEOUT_MS);
    r.prefetch(["a.ts", "gone.ts"]);
    expect(r.read("a.ts")).toBe("one\n");
    expect(r.read("dir/b.ts")).toBe("two\n");
    for (const absent of ["gone.ts", "dir/gone.ts", "dir"]) expect(r.read(absent)).toBeUndefined();

    // The tree lists the file but its object is gone: `cat-file --batch` calls that "missing".
    const oid = g(d, "rev-parse", "main:a.ts");
    rmSync(join(d, ".git/objects", oid.slice(0, 2), oid.slice(2)));
    const broken = baseReader(d, "main", GATE_GIT_TIMEOUT_MS);
    broken.prefetch(["a.ts"]);
    expect(() => broken.read("a.ts")).toThrow(GitError);
    expect(baseReader(d, "main").read("a.ts")).toBeUndefined();
  });

  it("an unknown ref is still no base, not a failure", () => {
    const d = repo();
    g(d, "init", "-b", "main");
    commit(d, "a.ts", "one\n");
    expect(resolveExplicitBase(d, "nope", GATE_GIT_TIMEOUT_MS)).toBeUndefined();
    expect(resolveExplicitBase(d, "HEAD:a.ts", GATE_GIT_TIMEOUT_MS)).toBeUndefined();
  });
});

describe("a reader of the gate and large files", () => {
  it("reads a file up to the buffer size and calls a larger one too large", () => {
    const d = repo();
    g(d, "init", "-b", "main");
    const big = "x".repeat(2 * 1024 * 1024);
    commit(d, "big.ts", big);
    commit(d, "huge.bin", "\0".repeat(64 * 1024 * 1024 + 1));
    const r = baseReader(d, "main", GATE_GIT_TIMEOUT_MS);
    r.lookUp(["big.ts", "huge.bin", "gone.ts"]);
    expect(r.read("big.ts")).toBe(big);
    expect(r.read("huge.bin")).toBeUndefined();
    expect(r.tooLarge("huge.bin")).toBe(true);
    for (const f of ["big.ts", "gone.ts"]) expect(r.tooLarge(f)).toBe(false);
  });
});

describe("readOutcome: an absent file is not a failed read", () => {
  it("reports text, absence and failure apart, with and without a timeout", () => {
    for (const ms of [undefined, GATE_GIT_TIMEOUT_MS]) {
      const d = repo();
      g(d, "init", "-b", "main");
      commit(d, "a.ts", "one\n");
      const r = baseReader(d, "main", ms);
      expect(r.readOutcome("a.ts")).toEqual({ ok: true, text: "one\n" });
      expect(r.readOutcome("src/gone.ts")).toEqual({ ok: true, text: undefined });
      expect(r.readOutcome("-weird")).toEqual({ ok: true, text: undefined });
    }
  });

  it("is a failure, not an absence, when git cannot answer", () => {
    const d = repo();
    g(d, "init", "-b", "main");
    commit(d, "a.ts", "one\n");
    const r = baseReader(d, "main");
    rmSync(join(d, ".git"), { recursive: true, force: true });
    expect(r.readOutcome("a.ts")).toEqual({ ok: false });
    expect(r.readOutcome("src/gone.ts")).toEqual({ ok: false });
  });

  it("has no base: nothing is there", () => {
    const d = repo();
    g(d, "init", "-b", "main");
    expect(baseReader(d).readOutcome("a.ts")).toEqual({ ok: true, text: undefined });
  });
});
