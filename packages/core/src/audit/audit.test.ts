import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { rebuildSimilarEdges } from "../dup/index.js";
import { indexRepo } from "../indexer.js";
import { resolvePaths } from "../paths/index.js";
import { openStore } from "../store/index.js";
import { computeAudit, formatAuditMarkdown, formatAuditText } from "./index.js";

const dirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

function writeFiles(root: string, files: Record<string, string>): void {
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(root, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
  }
}

function initGitRepo(root: string): void {
  const run = (args: string[]) => execFileSync("git", args, { cwd: root, stdio: "ignore" });
  run(["init", "-q", "-b", "main"]);
  run(["config", "user.name", "Test"]);
  run(["config", "user.email", "test@example.com"]);
  run(["config", "commit.gpgsign", "false"]);
  run(["add", "-A"]);
  run(["commit", "-q", "-m", "initial"]);
}

function snapshotTree(root: string): Map<string, string> {
  const out = new Map<string, string>();
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === ".git") continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else out.set(path.relative(root, full), fs.readFileSync(full, "utf8"));
    }
  };
  walk(root);
  return out;
}

afterEach(() => {
  while (dirs.length > 0) {
    const d = dirs.pop();
    if (d) fs.rmSync(d, { recursive: true, force: true });
  }
});

describe("computeAudit", () => {
  it("reports duplication, cycles, boundary crossings, stale refs, hubs, and stays read-only & deterministic", async () => {
    const repo = makeTempDir("codeplumb-audit-repo-");
    const dataHome = makeTempDir("codeplumb-audit-data-");
    const prevData = process.env.CODEPLUMB_DATA_DIR;
    process.env.CODEPLUMB_DATA_DIR = dataHome;
    try {
      const dupBody = [
        "  const trimmed = input.trim();",
        "  if (trimmed.length === 0) return 'empty';",
        "  const lowered = trimmed.toLowerCase();",
        "  const collapsed = lowered.replace(/\\s+/g, ' ');",
        "  const parts = collapsed.split(' ');",
        "  const filtered = parts.filter((p) => p.length > 1);",
        "  const sliced = filtered.map((p) => p.slice(0, 8));",
        "  const deduped = sliced.filter((p, i) => sliced.indexOf(p) === i);",
        "  const joined = deduped.join('-');",
        "  return joined.length > 0 ? joined : 'fallback';",
      ].join("\n");

      writeFiles(repo, {
        "package.json": JSON.stringify({ name: "audit-fixture", scripts: { test: "echo ok" } }, null, 2),
        "CLAUDE.md": [
          "# Instructions",
          "- Existing file: `src/shared.ts`",
          "- Missing file: `src/ghost.ts`",
          "- Missing script: `pnpm nonexistent-script`",
          "- Existing script: `pnpm test`",
        ].join("\n"),
        ".codeplumb/rules.json": JSON.stringify(
          {
            version: 1,
            groups: [
              {
                id: "ui",
                name: "UI",
                selectors: [{ type: "glob", glob: "src/ui/**" }],
                mayUse: ["shared"],
                source: "manual",
                approved: true,
              },
              {
                id: "db",
                name: "DB",
                selectors: [{ type: "glob", glob: "src/db/**" }],
                mayUse: ["shared"],
                source: "manual",
                approved: true,
              },
              {
                id: "shared",
                name: "Shared",
                selectors: [{ type: "glob", glob: "src/shared.ts" }],
                mayUse: [],
                source: "manual",
                approved: true,
              },
            ],
            checks: { cycles: "warn", duplicates: "warn", suppressions: "warn" },
          },
          null,
          2,
        ),
        "src/shared.ts": "export function helper(v: string): string {\n  return v.trim();\n}\n",
        "src/db/repo.ts": "export function readRow(id: string): string {\n  return id;\n}\n",
        "src/ui/view.ts": [
          "import { readRow } from '../db/repo.js';",
          "import { helper } from '../shared.js';",
          "export function renderView(id: string): string {",
          "  return helper(readRow(id));",
          "}",
        ].join("\n"),
        "src/cycleA.ts":
          "import { b } from './cycleB.js';\nexport function a(x: number): number { return x > 0 ? b(x - 1) : 0; }\n",
        "src/cycleB.ts":
          "import { a } from './cycleA.js';\nexport function b(x: number): number { return x > 0 ? a(x - 1) : 1; }\n",
        "src/dupA.ts": `export function formatAlpha(input: string): string {\n${dupBody}\n}\n`,
        "src/dupB.ts": `export function formatBeta(input: string): string {\n${dupBody}\n}\n`,
      });
      initGitRepo(repo);

      const before = snapshotTree(repo);
      const paths = resolvePaths(repo);
      await indexRepo(paths, { layer: "main" });

      const store = openStore(paths.dbPath, { overlayPath: paths.overlayPath, repo: paths.repo });
      try {
        await rebuildSimilarEdges(store, { tiers: ["exact", "near"], repo: paths.repo });
        const first = computeAudit(store, paths);
        const second = computeAudit(store, paths);

        // Deterministic output
        expect(first).toEqual(second);

        // Signals
        expect(first.duplication.dup_groups).toBeGreaterThanOrEqual(1);
        expect(first.duplication.duplicate_lines).toBeGreaterThan(0);
        expect(first.cycles.count).toBe(1);
        expect(first.cycles.examples[0]?.paths).toEqual(["src/cycleA.ts", "src/cycleB.ts"]);
        expect(first.boundaries.configured_groups).toBe(3);
        expect(first.boundaries.crossings).toBeGreaterThanOrEqual(1);
        expect(first.boundaries.examples.some((e) => e.src_group === "UI" && e.dst_group === "DB")).toBe(
          true,
        );
        expect(first.instructions.files_checked).toBe(1);
        expect(first.instructions.stale_refs).toBe(2);
        expect(first.instructions.examples.map((e) => e.untrusted_ref)).toContain("src/ghost.ts");
        expect(first.instructions.examples.map((e) => e.untrusted_ref)).toContain("nonexistent-script");
        expect(first.hubs.top.some((h) => h.name === "helper")).toBe(true);
        expect(first.readiness.score).toBeGreaterThanOrEqual(0);
        expect(first.readiness.score).toBeLessThan(100);
        expect(first.badge.markdown).toContain("img.shields.io/badge/AI--readiness-");

        // Formatters
        const text = formatAuditText(first);
        expect(text).toContain("CodePlumb Audit:");
        expect(text).toContain("Import cycles:     1");
        expect(text).toContain("Badge:");

        const md = formatAuditMarkdown(first);
        expect(md).toContain("## CodePlumb Architecture & AI-Readiness Audit");
        expect(md).toContain("| Signal | Value |");
        expect(md).toContain("### README badge");
        expect(md).toContain(first.badge.markdown);
      } finally {
        store.close();
      }

      // Target repo untouched
      const after = snapshotTree(repo);
      expect(after).toEqual(before);
    } finally {
      if (prevData === undefined) process.env.CODEPLUMB_DATA_DIR = undefined;
      else process.env.CODEPLUMB_DATA_DIR = prevData;
    }
  });

  it("sanitizes untrusted text in instruction refs and markdown output", async () => {
    const repo = makeTempDir("codeplumb-audit-untrusted-");
    const dataHome = makeTempDir("codeplumb-audit-untrusted-data-");
    const prevData = process.env.CODEPLUMB_DATA_DIR;
    process.env.CODEPLUMB_DATA_DIR = dataHome;
    try {
      writeFiles(repo, {
        "package.json": JSON.stringify({ name: "untrusted-fixture" }),
        "CLAUDE.md": "- Refer to `src/bad\u200bfile.ts`\n",
        "src/ok.ts": "export function ok(): number { return 1; }\n",
      });
      initGitRepo(repo);

      const paths = resolvePaths(repo);
      await indexRepo(paths, { layer: "main" });
      const store = openStore(paths.dbPath, { overlayPath: paths.overlayPath, repo: paths.repo });
      try {
        const report = computeAudit(store, paths);
        const bad = report.instructions.examples[0];
        expect(bad).toBeDefined();
        expect(bad?.untrusted_ref).not.toContain("\u200b");
        expect(bad?.untrusted_ref).not.toContain("`");
        const pipedReport = {
          ...report,
          instructions: {
            ...report.instructions,
            examples: [{ path: "CLAUDE.md", line: 1, kind: "path" as const, untrusted_ref: "src/a|b`c.ts" }],
          },
        };
        const md = formatAuditMarkdown(pipedReport);
        expect(md).not.toContain("\u200b");
        expect(md).toContain("src/a\\|b'c.ts");
      } finally {
        store.close();
      }
    } finally {
      if (prevData === undefined) process.env.CODEPLUMB_DATA_DIR = undefined;
      else process.env.CODEPLUMB_DATA_DIR = prevData;
    }
  });
});
