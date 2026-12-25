import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { assertTempHome } from "../hooks/testkit.js";
import { runCheck } from "./run.js";

let dir: string;
let repo: string;
const saved = { ...process.env };
const g = (...a: string[]): string =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...a], {
    cwd: repo,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  }).trim();
const put = (rel: string, text: string): void => {
  fs.mkdirSync(path.dirname(path.join(repo, rel)), { recursive: true });
  fs.writeFileSync(path.join(repo, rel), text);
};
const cases = (n: number): string =>
  Array.from({ length: n }, (_, i) => `it("case ${i}", () => {\n  expect(${i}).toBe(${i});\n});\n`).join("");

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "codeplumb-rename-check-"));
  process.env.HOME = path.join(dir, "home");
  process.env.CLAUDE_PLUGIN_DATA = path.join(dir, "data");
  delete process.env.CODEX_HOME;
  assertTempHome();
  repo = path.join(dir, "repo");
  fs.mkdirSync(repo);
  g("init", "-b", "main");
  put("package.json", JSON.stringify({ name: "demo", version: "1.0.0" }));
});
afterEach(() => {
  process.env = { ...saved };
  fs.rmSync(dir, { recursive: true, force: true });
});

/** Commit the base, cut a feature branch, run `change`, commit it and check against main. */
async function checked(change: () => void) {
  g("add", "-A");
  g("commit", "-m", "base");
  g("checkout", "-b", "feature");
  change();
  g("add", "-A");
  g("commit", "-m", "head");
  const report = await runCheck(repo, { base: "main", quiet: true });
  return report.findings.map((f) => ({ check: f.check, path: f.path, message: f.message }));
}

describe("codeplumb check follows a renamed file to its base copy", () => {
  it("a renamed test file that loses 10 of 30 test cases reports `10 test cases removed`", async () => {
    put("src/old.test.ts", cases(30));
    const found = await checked(() => {
      g("mv", "src/old.test.ts", "src/new.test.ts");
      put("src/new.test.ts", cases(20));
    });
    expect(found.filter((f) => f.check === "suppression")).toEqual([
      expect.objectContaining({
        path: "src/new.test.ts",
        message: expect.stringContaining("10 test cases removed"),
      }),
    ]);
  });

  it("a pure rename of a file that already has a cast reports nothing", async () => {
    put("src/old.ts", "export const a = JSON.parse('1') as any;\nexport const b = 2;\n");
    const found = await checked(() => g("mv", "src/old.ts", "src/new.ts"));
    expect(found).toEqual([]);
  });

  it("a forbid match that was already in a renamed file is not new", async () => {
    put(
      ".codeplumb/rules.json",
      JSON.stringify({
        version: 1,
        forbid: [
          { id: "no-inner-html", files: ["**/*.tsx"], regex: "dangerouslySetInnerHTML", message: "no" },
        ],
      }),
    );
    put(
      "src/old.tsx",
      "export const b = <p dangerouslySetInnerHTML={{ __html: 'x' }} />;\nexport const a = 1;\n",
    );
    const found = await checked(() => g("mv", "src/old.tsx", "src/new.tsx"));
    expect(found.filter((f) => f.check === "forbid")).toEqual([]);
  });

  const scoped = (): void =>
    put(
      ".codeplumb/rules.json",
      JSON.stringify({
        version: 1,
        forbid: [{ id: "no-call", files: ["src/orders/**"], regex: "badCall\\(", message: "no" }],
      }),
    );

  it("a file moved into a forbid rule's scope has every match new", async () => {
    scoped();
    put("src/misc/util.ts", "export const a = badCall(1);\nexport const b = 2;\n");
    const found = await checked(() => {
      fs.mkdirSync(path.join(repo, "src/orders"), { recursive: true });
      g("mv", "src/misc/util.ts", "src/orders/util.ts");
    });
    expect(found.filter((f) => f.check === "forbid")).toEqual([
      expect.objectContaining({ path: "src/orders/util.ts" }),
    ]);
  });

  it("a file moved within the scope keeps the matches it had", async () => {
    scoped();
    put("src/orders/util.ts", "export const a = badCall(1);\nexport const b = 2;\n");
    const found = await checked(() => {
      fs.mkdirSync(path.join(repo, "src/orders/sub"), { recursive: true });
      g("mv", "src/orders/util.ts", "src/orders/sub/util.ts");
    });
    expect(found.filter((f) => f.check === "forbid")).toEqual([]);
  });
});
