import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { CodePlumbPaths } from "../paths/index.js";
import { BUILTIN_EXCLUDES, CodePlumbConfigSchema, loadConfig, saveProjectConfig } from "./index.js";

let tmp: string;
let p: CodePlumbPaths;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "codeplumb-config-"));
  p = {
    root: tmp,
    repo: "repo",
    workspace: { file: null, repos: [{ name: "repo", root: tmp }] },
    worktreeHash: "0".repeat(16),
    dataDir: path.join(tmp, "data"),
    dbPath: path.join(tmp, "data", "codeplumb.db"),
    overlayPath: path.join(tmp, "data", "overlay.db"),
    configPath: path.join(tmp, "data", "config.json"),
    catalogDir: path.join(tmp, "data", "catalog"),
    logsDir: path.join(tmp, "data", "logs"),
    globalConfigPath: path.join(tmp, "global.json"),
    shimPath: path.join(tmp, "codeplumb"),
  };
  fs.mkdirSync(p.dataDir);
});
afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(tmp, { recursive: true, force: true });
});

test("defaults match spec section 5", () => {
  expect(loadConfig(p)).toMatchInlineSnapshot(`
    {
      "backlogReminderThreshold": 100,
      "duplicates": {
        "ignore": [],
        "mode": "warn",
        "thresholds": {
          "codeVector": 0.98,
          "codeVectorTokenJaccard": 0.5,
          "nearJaccard": 0.85,
          "nearTokenJaccard": 0.75,
          "semantic": 0.6,
        },
      },
      "exclude": [],
      "recipes": {
        "minMatches": 2,
        "requireApproval": true,
        "reviewSample": 10,
      },
      "renameSuggestions": false,
      "workspaces": {
        "overrides": {},
      },
    }
  `);
  expect(CodePlumbConfigSchema.safeParse(loadConfig(p)).success).toBe(true);
});

test("layers merge: objects merge, arrays replace", () => {
  fs.writeFileSync(
    p.globalConfigPath,
    JSON.stringify({ duplicates: { mode: "block" }, exclude: ["a", "b"] }),
  );
  fs.writeFileSync(p.configPath, JSON.stringify({ duplicates: { ignore: ["x"] }, exclude: ["c"] }));
  const c = loadConfig(p);
  expect(c.duplicates.mode).toBe("block");
  expect(c.duplicates.ignore).toEqual(["x"]);
  expect(c.exclude).toEqual(["c"]);
});

test("invalid project config warns on stderr and falls back to global", () => {
  const warn = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  fs.writeFileSync(p.globalConfigPath, JSON.stringify({ duplicates: { mode: "block" } }));
  fs.writeFileSync(p.configPath, JSON.stringify({ duplicates: { mode: "bogus" } }));
  expect(loadConfig(p).duplicates.mode).toBe("block");
  expect(warn).toHaveBeenCalledOnce();
  expect(String(warn.mock.calls[0]?.[0])).toContain(p.configPath);
});

test("strictly rejects removed worker and precommit keys", () => {
  const warn = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  expect(CodePlumbConfigSchema.safeParse({ ...loadConfig(p), precommit: { mode: "off" } }).success).toBe(
    false,
  );
  expect(CodePlumbConfigSchema.safeParse({ ...loadConfig(p), worker: { binary: "claude" } }).success).toBe(
    false,
  );
  expect(CodePlumbConfigSchema.safeParse({ ...loadConfig(p), routing: {} }).success).toBe(false);
  fs.writeFileSync(p.configPath, JSON.stringify({ worker: { binary: "claude" }, exclude: ["a"] }));
  expect(loadConfig(p).exclude).toEqual([]);
  expect(warn).toHaveBeenCalled();
  expect(() => saveProjectConfig(p, { precommit: { mode: "off" } } as never)).toThrow();
  expect(() => saveProjectConfig(p, { worker: { binary: "claude" } } as never)).toThrow();
});

test("unparseable JSON does not throw", () => {
  const warn = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  fs.writeFileSync(p.configPath, "{nope");
  expect(loadConfig(p).duplicates.mode).toBe("warn");
  expect(warn).toHaveBeenCalled();
});

test("saveProjectConfig merges, persists only the patch, leaves no temp files", () => {
  saveProjectConfig(p, { duplicates: { mode: "block" } });
  const c = saveProjectConfig(p, { exclude: ["x"] });
  expect(c.duplicates.mode).toBe("block");
  expect(JSON.parse(fs.readFileSync(p.configPath, "utf8"))).toEqual({
    duplicates: { mode: "block" },
    exclude: ["x"],
  });
  expect(loadConfig(p)).toEqual(c);
  expect(fs.readdirSync(p.dataDir)).toEqual(["config.json"]);
});

test("saveProjectConfig rejects invalid patch without writing", () => {
  expect(() => saveProjectConfig(p, { duplicates: { mode: "nope" as never } })).toThrow();
  expect(fs.existsSync(p.configPath)).toBe(false);
});

test("BUILTIN_EXCLUDES includes spec entries", () => {
  for (const e of ["node_modules", "**/routeTree.gen.ts", ".env*", "*.tfvars", ".npmrc"]) {
    expect(BUILTIN_EXCLUDES).toContain(e);
  }
});

test("precise.goos is a list of lower-case operating system names", () => {
  const precise = CodePlumbConfigSchema.shape.precise.unwrap();
  expect(precise.parse({ goos: ["linux", "windows"] }).goos).toEqual(["linux", "windows"]);
  expect(precise.safeParse({ goos: ["Linux; rm"] }).success).toBe(false);
});
