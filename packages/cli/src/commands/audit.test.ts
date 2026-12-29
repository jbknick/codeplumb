import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Command } from "commander";
import { afterEach, describe, expect, it } from "vitest";
import { registerAudit } from "./audit.js";

const dirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

function makeFixtureRepo(): string {
  const dir = makeTempDir("codeplumb-cli-audit-");
  fs.mkdirSync(path.join(dir, "src"), { recursive: true });
  fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "cli-audit-demo" }));
  fs.writeFileSync(path.join(dir, "src/index.ts"), "export function greet(): string { return 'hi'; }\n");
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
  execFileSync("git", ["config", "commit.gpgsign", "false"], { cwd: dir });
  execFileSync("git", ["add", "-A"], { cwd: dir });
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: dir });
  return dir;
}

async function runCli(repo: string, args: string[]): Promise<{ code: number; out: string; err: string }> {
  const dataDir = makeTempDir("codeplumb-cli-audit-data-");
  const prevCwd = process.cwd();
  const prevData = process.env.CODEPLUMB_DATA_DIR;
  const prevExit = process.exitCode;
  const prevOut = process.stdout.write;
  const prevErr = process.stderr.write;
  let out = "";
  let err = "";
  process.stdout.write = ((chunk: string | Uint8Array) => {
    out += String(chunk);
    return true;
  }) as typeof process.stdout.write;
  process.stderr.write = ((chunk: string | Uint8Array) => {
    err += String(chunk);
    return true;
  }) as typeof process.stderr.write;
  process.chdir(repo);
  process.env.CODEPLUMB_DATA_DIR = dataDir;
  process.exitCode = undefined;
  try {
    const program = new Command().name("codeplumb").exitOverride();
    registerAudit(program);
    await program.parseAsync(["node", "codeplumb", "audit", ...args]);
    return { code: Number(process.exitCode ?? 0), out, err };
  } finally {
    process.chdir(prevCwd);
    if (prevData === undefined) process.env.CODEPLUMB_DATA_DIR = undefined;
    else process.env.CODEPLUMB_DATA_DIR = prevData;
    process.exitCode = prevExit;
    process.stdout.write = prevOut;
    process.stderr.write = prevErr;
  }
}

afterEach(() => {
  while (dirs.length > 0) {
    const d = dirs.pop();
    if (d) fs.rmSync(d, { recursive: true, force: true });
  }
});

describe("codeplumb audit CLI", () => {
  it("prints text summary by default", async () => {
    const repo = makeFixtureRepo();
    const res = await runCli(repo, []);
    expect(res.code).toBe(0);
    expect(res.out).toContain("CodePlumb Audit:");
    expect(res.out).toContain("AI-Readiness:");
    expect(res.out).toContain("Badge: [![CodePlumb AI-Readiness]");
  });

  it("prints deterministic JSON with --json", async () => {
    const repo = makeFixtureRepo();
    const a = await runCli(repo, ["--json"]);
    const b = await runCli(repo, ["--json"]);
    expect(a.code).toBe(0);
    expect(b.code).toBe(0);
    expect(a.out).toBe(b.out);
    const parsed = JSON.parse(a.out);
    expect(parsed.readiness.score).toBeGreaterThanOrEqual(0);
    expect(parsed.duplication).toBeDefined();
    expect(parsed.cycles).toBeDefined();
    expect(parsed.boundaries).toBeDefined();
    expect(parsed.recipe).toBeDefined();
    expect(parsed.instructions).toBeDefined();
    expect(parsed.hubs).toBeDefined();
    expect(parsed.badge.markdown).toContain("img.shields.io/badge/AI--readiness-");
  });

  it("prints copyable Markdown summary and badge snippet with --markdown", async () => {
    const repo = makeFixtureRepo();
    const res = await runCli(repo, ["--markdown"]);
    expect(res.code).toBe(0);
    expect(res.out).toContain("## CodePlumb Architecture & AI-Readiness Audit");
    expect(res.out).toContain("| Signal | Value |");
    expect(res.out).toContain("```markdown");
    expect(res.out).toContain("[![CodePlumb AI-Readiness]");
  });

  it("exits 2 when both --json and --markdown are given", async () => {
    const repo = makeFixtureRepo();
    const res = await runCli(repo, ["--json", "--markdown"]);
    expect(res.code).toBe(2);
    expect(res.err).toContain("choose either --json or --markdown");
  });
});
