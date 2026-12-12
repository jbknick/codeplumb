import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadRules, openStore, resolvePaths } from "@codeplumb/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { assertTempHome } from "../hooks/testkit.js";
import { runRulesMode } from "./rules.js";

// Under this table typescript is below the bar and zig has no row; go meets it.
vi.mock("@codeplumb/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@codeplumb/core")>()),
  precisionTable: () => ({ bar: 0.97, languages: { typescript: 0.9, go: 0.99 }, source: "test" }),
}));

let dir: string;
let repo: string;
const saved = { ...process.env };
let out: string[];
let err: string[];

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "codeplumb-rules-mode-"));
  process.env.HOME = path.join(dir, "home");
  process.env.CLAUDE_PLUGIN_DATA = path.join(dir, "data");
  delete process.env.CODEX_HOME;
  assertTempHome();
  repo = path.join(dir, "repo");
  fs.mkdirSync(repo, { recursive: true });
  execFileSync("git", ["init", "-q"], { cwd: repo });
  vi.spyOn(process, "cwd").mockReturnValue(repo);
  out = [];
  err = [];
  vi.spyOn(process.stdout, "write").mockImplementation((s) => {
    out.push(String(s));
    return true;
  });
  vi.spyOn(process.stderr, "write").mockImplementation((s) => {
    err.push(String(s));
    return true;
  });
});
afterEach(() => {
  process.env = { ...saved };
  vi.restoreAllMocks();
  fs.rmSync(dir, { recursive: true, force: true });
});

const rulesFile = () => path.join(repo, ".codeplumb", "rules.json");
function writeV1(): string {
  fs.mkdirSync(path.dirname(rulesFile()), { recursive: true });
  const group = {
    id: "ui",
    name: "UI",
    selectors: [{ type: "glob", glob: "src/ui/**" }],
    mayUse: [],
    source: "manual",
    approved: true,
  };
  const checks = { cycles: "warn", duplicates: "warn", suppressions: "warn" };
  const text = `${JSON.stringify({ version: 1, groups: [group], checks }, null, 2)}\n`;
  fs.writeFileSync(rulesFile(), text);
  return text;
}
function index(langs: string[]): void {
  const paths = resolvePaths(repo);
  const store = openStore(paths.dbPath, { repo: paths.repo });
  langs.forEach((lang, i) => {
    store.db
      .prepare("INSERT INTO files(id, layer, repo, path, lang, deleted) VALUES (?, 'main', ?, ?, ?, 0)")
      .run(`f${i}`, paths.repo, `src/f${i}`, lang);
  });
  store.close();
}

describe("codeplumb rules mode", () => {
  it("a block on a version 1 file writes version 2 and says so", () => {
    writeV1();
    expect(runRulesMode("duplicates", "block")).toBe(0);
    expect(out.join("")).toBe("Set checks.duplicates to block.\n.codeplumb/rules.json is now version 2.\n");
    const r = loadRules(repo).rules;
    expect([r.version, r.checks.duplicates]).toEqual([2, "block"]);
  });

  it("sets a group's mode", () => {
    writeV1();
    expect(runRulesMode("ui", "block")).toBe(0);
    expect(out.join("")).toContain("Set group ui mode to block.\n");
    expect(loadRules(repo).rules.groups[0]?.mode).toBe("block");
  });

  it("an unchanged value writes nothing", () => {
    const before = writeV1();
    expect(runRulesMode("cycles", "warn")).toBe(0);
    expect(out.join("")).toBe("Nothing to change.\n");
    expect(fs.readFileSync(rulesFile(), "utf8")).toBe(before);
  });

  it("is refused when every indexed language is below the bar, and keeps the bytes", () => {
    const before = writeV1();
    index(["typescript", "zig"]);
    expect(runRulesMode("cycles", "block")).toBe(1);
    expect(err.join("")).toBe(
      "block not applied: typescript edge precision 0.9 is below 0.97\nblock not applied: zig edge precision unknown is below 0.97\n.codeplumb/rules.json not changed.\n",
    );
    expect(fs.readFileSync(rulesFile(), "utf8")).toBe(before);
  });

  it("an unknown target exits 1 and leaves the file", () => {
    const before = writeV1();
    expect(runRulesMode("nope", "block")).toBe(1);
    expect(err.join("")).toBe("codeplumb: unknown check or group: nope\n");
    expect(fs.readFileSync(rulesFile(), "utf8")).toBe(before);
  });
});
