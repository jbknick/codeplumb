import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  addReviewFiles,
  clearReviewFiles,
  isAccepted,
  isReviewId,
  MAX_REVIEW_DIFF_CHARS,
  MAX_STORED_REVIEWS,
  markAccepted,
  prepareReview,
  prepareReviewResult,
  readReview,
  readReviewFiles,
  settleReview,
  validateFindings,
} from "./judgment.js";

let dir: string;
let data: string;
const git = (...args: string[]): void => {
  execFileSync("git", args, { cwd: dir, stdio: "ignore" });
};
const write = (rel: string, text: string | Buffer): void => {
  mkdirSync(dirname(join(dir, rel)), { recursive: true });
  writeFileSync(join(dir, rel), text);
};
const paths = () => ({ root: dir, repo: "repo", dataDir: data });
const RULES = [{ id: "r1", files: ["src/**"], text: "Be kind." }];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "codeplumb-review-repo-"));
  data = mkdtempSync(join(tmpdir(), "codeplumb-review-data-"));
  git("init", "-q", "-b", "main");
  git("config", "user.name", "t");
  git("config", "user.email", "t@example.invalid");
  git("config", "commit.gpgsign", "false");
  write("src/a.ts", "export const a = 1;\n");
  git("add", "-A");
  git("commit", "-qm", "init");
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  rmSync(data, { recursive: true, force: true });
});

describe("prepareReview", () => {
  it("builds the diff of a changed file and an untracked one, in path order, and is stable", () => {
    write("src/a.ts", "export const a = 2;\n");
    write("src/new.ts", "export const n = 1;\n");
    const rec = prepareReview(paths(), RULES, ["src/new.ts", "src/a.ts"]);
    expect(rec?.files).toEqual(["src/a.ts", "src/new.ts"]);
    expect(rec?.diff).toContain("-export const a = 1;\n+export const a = 2;");
    expect(rec?.diff).toContain("new file mode 100644\n--- /dev/null\n+++ b/src/new.ts");
    const again = prepareReview(paths(), RULES, ["src/a.ts", "src/new.ts"]);
    expect(again?.id).toBe(rec?.id);
    expect(isReviewId(rec?.id)).toBe(true);
    expect(statSync(join(data, "reviews", `${rec?.id}.json`)).mode & 0o777).toBe(0o600);
  });

  it("leaves out sensitive, binary and oversized files, and returns nothing when no rule matches or the diff is empty", () => {
    write(".env", "SECRET=1\n");
    write("src/.env", "SECRET=2\n");
    write("src/bin.dat", Buffer.from([1, 0, 2, 0]));
    write("src/big.ts", `${"x".repeat(1024 * 1024 + 10)}\n`);
    expect(
      prepareReview(
        paths(),
        [{ id: "r", files: ["**"], text: "t" }],
        [".env", "src/.env", "src/bin.dat", "src/big.ts"],
      ),
    ).toBeUndefined();
    write("src/a.ts", "export const a = 3;\n");
    const rec = prepareReview(paths(), [{ id: "r", files: ["**"], text: "t" }], [".env", "src/a.ts"]);
    expect(rec?.diff).not.toContain("SECRET");
    expect(rec?.files).toEqual(["src/a.ts"]);
    expect(
      prepareReview(paths(), [{ id: "r", files: ["docs/**"], text: "t" }], ["src/a.ts"]),
    ).toBeUndefined();
    git("checkout", "--", "src/a.ts");
    expect(prepareReview(paths(), RULES, ["src/a.ts"])).toBeUndefined();
  });

  it("cuts the diff at 16 KB on file boundaries and says which files were left out", () => {
    const line = `${"y".repeat(80)}\n`;
    for (const n of ["b", "c", "d"]) write(`src/${n}.ts`, line.repeat(70));
    const rec = prepareReview(paths(), RULES, ["src/b.ts", "src/c.ts", "src/d.ts"]);
    expect(rec?.diff.length).toBeLessThanOrEqual(MAX_REVIEW_DIFF_CHARS);
    expect(rec?.files).toEqual(["src/b.ts", "src/c.ts"]);
    expect(rec?.notes.join(" ")).toContain("src/d.ts");
  });

  it("shows a deleted file as a deletion", () => {
    rmSync(join(dir, "src/a.ts"));
    expect(prepareReview(paths(), RULES, ["src/a.ts"])?.diff).toContain("deleted file mode");
  });

  it("refuses unsafe paths", () => {
    expect(
      prepareReview(paths(), [{ id: "r", files: ["**"], text: "t" }], ["../x.ts", "/etc/passwd", "a/../b"]),
    ).toBeUndefined();
  });

  it("answers failed, not none, when git fails or has no time left", () => {
    write("src/a.ts", "export const a = 2;\n");
    write("src/new.ts", "export const n = 1;\n");
    const notRepo = mkdtempSync(join(tmpdir(), "codeplumb-review-norepo-"));
    try {
      mkdirSync(join(notRepo, "src"));
      writeFileSync(join(notRepo, "src/a.ts"), "x\n");
      expect(
        prepareReviewResult({ root: notRepo, repo: "r", dataDir: data }, RULES, ["src/a.ts"]).status,
      ).toBe("failed");
    } finally {
      rmSync(notRepo, { recursive: true, force: true });
    }
    // 3 git reads (ls-files, diff, ls-files --others): the clock jumps to 10 ms before the deadline before the third.
    const times = [0, 0, 995];
    const r = prepareReviewResult(paths(), RULES, ["src/a.ts", "src/new.ts"], {
      deadline: 1000,
      now: () => times.shift() ?? 995,
    });
    expect(r.status).toBe("failed");
    expect(prepareReviewResult(paths(), RULES, ["src/a.ts", "src/new.ts"]).status).toBe("review");
    // none stays none: no diff at all
    git("checkout", "--", "src/a.ts");
    expect(prepareReviewResult(paths(), RULES, ["src/a.ts"]).status).toBe("none");
  });

  it("gives each git read the time that is left, never more than the cap", () => {
    write("src/a.ts", "export const a = 3;\n");
    const seen: number[] = [];
    const times = [0, 400];
    prepareReviewResult(paths(), RULES, ["src/a.ts"], {
      deadline: 1000,
      timeoutMs: 700,
      now: () => {
        const t = times.shift() ?? 400;
        seen.push(1000 - t);
        return t;
      },
    });
    expect(seen.slice(0, 2)).toEqual([1000, 600]);
  });

  it("never reads an untracked symbolic link, or a file behind a linked folder", () => {
    const outside = mkdtempSync(join(tmpdir(), "codeplumb-review-outside-"));
    try {
      writeFileSync(join(outside, "secret.txt"), "TOP-SECRET-CONTENT\n");
      mkdirSync(join(dir, "src"), { recursive: true });
      symlinkSync(join(outside, "secret.txt"), join(dir, "src/link.ts"));
      symlinkSync(outside, join(dir, "src/linked"));
      write("src/a.ts", "export const a = 4;\n");
      const rec = prepareReview(paths(), RULES, ["src/a.ts", "src/link.ts", "src/linked/secret.txt"]);
      expect(rec?.diff).not.toContain("TOP-SECRET");
      expect(rec?.files).toEqual(["src/a.ts"]);
      expect(rec?.notes.join(" ")).toContain("symbolic link");
      expect(rec?.notes.join(" ")).toContain("src/link.ts");
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it("keeps the 50 newest reviews", () => {
    for (let i = 0; i < MAX_STORED_REVIEWS + 5; i++) {
      write("src/a.ts", `export const a = ${i + 10};\n`);
      prepareReview(paths(), RULES, ["src/a.ts"]);
    }
    expect(readdirSync(join(data, "reviews")).filter((n) => /^[0-9a-f]{16}\.json$/.test(n))).toHaveLength(
      MAX_STORED_REVIEWS,
    );
  });
});

describe("review state", () => {
  it("accepts a review when every finding is disputed, and remembers only the last 200 hashes", () => {
    write("src/a.ts", "export const a = 5;\n");
    const rec = prepareReview(paths(), RULES, ["src/a.ts"]);
    if (!rec) throw new Error("no review");
    const v = validateFindings(rec, [
      { rule_id: "r1", path: "src/a.ts", line: 1, evidence: "+export const a = 5;", fix: "f" },
    ]);
    if (!v.ok) throw new Error("rejected");
    rec.findings = v.findings;
    expect(settleReview(paths(), rec)).toBe("findings");
    expect(isAccepted(paths(), rec.hash)).toBe(false);
    for (const f of rec.findings) f.disputed = true;
    expect(settleReview(paths(), rec)).toBe("accepted");
    expect(readReview(paths(), rec.id)?.status).toBe("accepted");
    for (let i = 0; i < 205; i++) markAccepted(paths(), `h${i}`);
    expect(isAccepted(paths(), rec.hash)).toBe(false);
    expect(isAccepted(paths(), "h204")).toBe(true);
    expect(isAccepted(paths(), "h4")).toBe(false);
  });

  it("never reads a path for an id that is not 16 hex characters", () => {
    expect(readReview(paths(), "../../x")).toBeUndefined();
    expect(readReview(paths(), "ABCDEF0123456789")).toBeUndefined();
  });

  it("tracks files per session and repo", () => {
    addReviewFiles(paths(), "s", "repo", ["b.ts", "a.ts"]);
    addReviewFiles(paths(), "s", "other", ["c.ts"]);
    expect(readReviewFiles(paths(), "s")).toEqual({ repo: ["a.ts", "b.ts"], other: ["c.ts"] });
    expect(readReviewFiles(paths(), "t")).toEqual({});
    clearReviewFiles(paths(), "s", "repo");
    expect(readReviewFiles(paths(), "s")).toEqual({ other: ["c.ts"] });
    clearReviewFiles(paths(), "s", "other");
    expect(readReviewFiles(paths(), "s")).toEqual({});
  });
});
