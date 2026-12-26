import { execFileSync } from "node:child_process";
import { rmSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { expectProportional } from "../testing/ratio.js";
import {
  assertFullHistory,
  assertGitVersion,
  checkGitVersion,
  OriginError,
  OriginGitError,
  parseGitVersion,
  runGit,
} from "./git.js";
import { buildHistory, type History } from "./testkit.js";

const made: History[] = [];
const dirs: string[] = [];
afterEach(() => {
  for (const h of made.splice(0)) h.cleanup();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const history = (...a: Parameters<typeof buildHistory>): History => {
  const h = buildHistory(...a);
  made.push(h);
  return h;
};

describe("runGit", () => {
  it("returns stdout", async () => {
    const h = history([{ label: "a", message: "first", files: { "a.txt": "x\n" } }]);
    expect((await runGit(h.dir, ["rev-parse", "HEAD"])).trim()).toBe(h.shas.a);
  });

  it("throws git_failed with the first argument and the trimmed stderr", async () => {
    const h = history([{ label: "a", message: "first", files: { "a.txt": "x\n" } }]);
    const err = await runGit(h.dir, ["cat-file", "-p", "deadbeef"]).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(OriginGitError);
    const e = err as OriginGitError;
    expect(e.code).toBe("git_failed");
    expect(e.command).toBe("cat-file");
    expect(e.stderr).toBe(e.stderr.trim());
    expect(e.stderr).not.toBe("");
  });

  it("throws git_timeout when the call outlasts the timeout", async () => {
    const h = history([{ label: "a", message: "first", files: { "a.txt": "x\n" } }]);
    const err = await runGit(h.dir, ["hash-object", "--stdin"], { timeoutMs: 1 }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(OriginGitError);
    expect((err as OriginGitError).code).toBe("git_timeout");
  });
});

describe("runGit output limit", () => {
  it("names the limit when the output is larger than the buffer", async () => {
    const h = history([{ label: "a", message: "first", files: { "a.txt": "x".repeat(5000) } }]);
    const err = await runGit(h.dir, ["cat-file", "-p", "HEAD:a.txt"], { maxBufferBytes: 1024 }).catch(
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(OriginError);
    expect(err).not.toBeInstanceOf(OriginGitError);
    expect(err).toMatchObject({ code: "git_output_too_large" });
    expect((err as OriginError).message).toBe("git cat-file printed more than 1024 bytes");
  });
});

describe("git version", () => {
  it("reads major and minor from the usual spellings", () => {
    expect(parseGitVersion("git version 2.43.0\n")).toEqual([2, 43]);
    expect(parseGitVersion("git version 2.39.3 (Apple Git-146)")).toEqual([2, 39]);
    expect(parseGitVersion("git version 2.47.1.windows.1")).toEqual([2, 47]);
    expect(parseGitVersion("nothing")).toBeUndefined();
    expect(parseGitVersion("a 2.3")).toBeUndefined();
  });

  it("reads a long run of digits in time proportional to its length", { timeout: 120_000, retry: 2 }, () => {
    const parse = (n: number) => () => {
      expect(parseGitVersion(`git version ${"1".repeat(n)}x`)).toBeUndefined();
      expect(parseGitVersion(`${"1".repeat(n)}.`)).toBeUndefined();
    };
    expectProportional(parse(25_000), parse(200_000), 8);
  });

  it("accepts 2.30 and newer and refuses older or unreadable output with git_too_old", () => {
    expect(() => checkGitVersion("git version 2.30.0")).not.toThrow();
    expect(() => checkGitVersion("git version 3.0.1")).not.toThrow();
    for (const text of ["git version 2.29.9", "git version 1.9.5", "garbage"])
      expect(() => checkGitVersion(text)).toThrow(expect.objectContaining({ code: "git_too_old" }));
  });

  it("passes on the installed git, once", async () => {
    const h = history([{ label: "a", message: "first", files: { "a.txt": "x\n" } }]);
    await expect(assertGitVersion(h.dir)).resolves.toBeUndefined();
    expect(assertGitVersion(h.dir)).toBe(assertGitVersion(h.dir));
  });
});

describe("assertFullHistory", () => {
  it("refuses a SHA-256 repository with a clear error", async () => {
    const h = history([{ label: "a", message: "first", files: { "a.txt": "x\n" } }]);
    const dir = `${h.dir}-sha256`;
    dirs.push(dir);
    execFileSync("git", ["init", "-q", "--object-format=sha256", dir]);
    const err = await assertFullHistory(dir).catch((e: unknown) => e);
    expect(err).toMatchObject({ code: "unsupported_object_format" });
  });

  it("passes on a full clone", async () => {
    const h = history([{ label: "a", message: "first", files: { "a.txt": "x\n" } }]);
    await expect(assertFullHistory(h.dir)).resolves.toBeUndefined();
  });

  it("fails on a shallow clone with the unshallow advice", async () => {
    const h = history([
      { label: "a", message: "first", files: { "a.txt": "x\n" } },
      { label: "b", message: "second", files: { "a.txt": "y\n" } },
    ]);
    const target = `${h.dir}-shallow`;
    dirs.push(target);
    execFileSync("git", ["clone", "-q", "--depth", "1", `file://${h.dir}`, target], { stdio: "ignore" });
    const err = await assertFullHistory(target).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(OriginError);
    expect((err as OriginError).code).toBe("shallow_clone");
    expect((err as OriginError).message).toBe(
      "bug origin needs the full git history: run git fetch --unshallow (in CI, set fetch-depth: 0)",
    );
  });
});
