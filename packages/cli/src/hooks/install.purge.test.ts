import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { pruneEmptyDirs, purgeHome, purgeList, purgeTarget, removeDataDir } from "./install.js";
import { assertTempHome } from "./testkit.js";

const roots: string[] = [];
afterEach(() => {
  for (const r of roots.splice(0)) fs.rmSync(r, { recursive: true, force: true });
});
const tempRoot = (): string => {
  const r = fs.mkdtempSync(path.join(os.tmpdir(), "cp-purge-"));
  roots.push(r);
  return r;
};

describe("removeDataDir", () => {
  const fake = (dataDir: string, workspaceFile: string | null) =>
    ({ dataDir, worktreeHash: "aaaaaaaaaaaaaaaa", workspace: { file: workspaceFile, repos: [] } }) as never;

  it("removes the workspace data dir and keeps other repos' dirs", () => {
    const home = tempRoot();
    assertTempHome(home);
    const base = path.join(home, ".codeplumb", "data");
    const ws = path.join(base, "workspaces", "0123456789abcdef");
    const other = path.join(base, "repos", "bbbbbbbbbbbbbbbb");
    for (const d of [ws, other]) {
      fs.mkdirSync(d, { recursive: true });
      fs.writeFileSync(path.join(d, "codeplumb.db"), "x");
    }
    expect(removeDataDir(fake(ws, "/w/codeplumb.workspace.json"))).toBe(true);
    expect(fs.existsSync(ws)).toBe(false);
    expect(fs.existsSync(other)).toBe(true);
    expect(removeDataDir(fake(path.join(base, "workspaces", "0123456789abcdef"), null))).toBe(false);
    expect(removeDataDir(fake(base, null))).toBe(false);
    pruneEmptyDirs(path.join(home, ".codeplumb"));
    expect(fs.existsSync(other)).toBe(true);
    expect(fs.existsSync(path.join(base, "workspaces"))).toBe(false);
  });
});

describe("pruneEmptyDirs", () => {
  it("removes empty folders up to and including the root, keeps others", () => {
    const home = tempRoot();
    const root = path.join(home, ".codeplumb");
    fs.mkdirSync(path.join(root, "bin"), { recursive: true });
    fs.mkdirSync(path.join(root, "data", "repos"), { recursive: true });
    pruneEmptyDirs(root);
    expect(fs.existsSync(root)).toBe(false);
    fs.mkdirSync(path.join(root, "models"), { recursive: true });
    fs.writeFileSync(path.join(root, "models", "m"), "x");
    fs.mkdirSync(path.join(root, "bin"));
    pruneEmptyDirs(root);
    expect(fs.readdirSync(root)).toEqual(["models"]);
  });
});

describe("purge", () => {
  it("lists then deletes ~/.codeplumb", () => {
    const home = tempRoot();
    const root = path.join(home, ".codeplumb");
    fs.mkdirSync(path.join(root, "models"), { recursive: true });
    fs.writeFileSync(path.join(root, "config.json"), "{}");
    fs.writeFileSync(path.join(home, "keep.txt"), "x");
    const target = purgeTarget(home);
    expect(target).toBe(path.join(fs.realpathSync(home), ".codeplumb"));
    const lines = purgeList(target);
    expect(lines).toHaveLength(2);
    expect(lines.join("\n")).toContain("config.json");
    expect(lines.join("\n")).toContain(`models${path.sep}`);
    expect(fs.existsSync(root)).toBe(true);
    purgeHome(target);
    expect(fs.existsSync(root)).toBe(false);
    expect(fs.existsSync(path.join(home, "keep.txt"))).toBe(true);
  });

  it("refuses a symlinked .codeplumb that points outside HOME", () => {
    const home = tempRoot();
    const outside = tempRoot();
    fs.writeFileSync(path.join(outside, "precious"), "x");
    fs.symlinkSync(outside, path.join(home, ".codeplumb"));
    expect(() => purgeTarget(home)).toThrow(/refusing to purge/);
    expect(fs.existsSync(path.join(outside, "precious"))).toBe(true);
  });

  it("reports a missing ~/.codeplumb", () => {
    expect(() => purgeTarget(tempRoot())).toThrow(/nothing to purge/);
  });
});
