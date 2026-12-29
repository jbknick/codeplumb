import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Command } from "commander";
import { afterEach, describe, expect, it } from "vitest";
import { registerReview } from "./review.js";

const dirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

function makeBranchRepo(): string {
  const dir = makeTempDir("codeplumb-cli-review-");
  fs.mkdirSync(path.join(dir, "src"), { recursive: true });
  fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "review-demo" }));
  fs.writeFileSync(path.join(dir, "src/index.ts"), "export function greet(): string { return 'hi'; }\n");
  const git = (args: string[]) => execFileSync("git", args, { cwd: dir, stdio: "ignore" });
  git(["init", "-q", "-b", "main"]);
  git(["config", "user.name", "Test"]);
  git(["config", "user.email", "test@example.com"]);
  git(["config", "commit.gpgsign", "false"]);
  git(["add", "-A"]);
  git(["commit", "-q", "-m", "main commit"]);
  git(["checkout", "-q", "-b", "feature"]);
  fs.writeFileSync(
    path.join(dir, "src/index.ts"),
    "export function greet(name = 'world'): string { return `hi ${name}`; }\n",
  );
  git(["add", "-A"]);
  git(["commit", "-q", "-m", "feature commit"]);
  return dir;
}

async function runCli(repo: string, args: string[]): Promise<{ code: number; out: string; err: string }> {
  const dataDir = makeTempDir("codeplumb-cli-review-data-");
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
    registerReview(program);
    await program.parseAsync(["node", "codeplumb", "review", ...args]);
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

describe("codeplumb review default range (#721)", () => {
  it("defaults to main...HEAD and notes uncommitted edits when dirty", async () => {
    const repo = makeBranchRepo();
    const clean = await runCli(repo, []);
    expect(clean.code).toBe(0);
    expect(clean.out).toContain("Review main...HEAD:");
    expect(clean.out).not.toContain("Working tree has uncommitted edits outside HEAD.");

    fs.writeFileSync(path.join(repo, "UNCOMMITTED.txt"), "dirty");
    const dirty = await runCli(repo, []);
    expect(dirty.code).toBe(0);
    expect(dirty.out).toContain("Review main...HEAD:");
    expect(dirty.out).toContain("Working tree has uncommitted edits outside HEAD.");

    const dirtyJson = await runCli(repo, ["--json"]);
    expect(dirtyJson.code).toBe(0);
    const parsed = JSON.parse(dirtyJson.out);
    expect(parsed.base).toBe("main");
    expect(parsed.head).toBe("HEAD");
    expect(parsed.uncommitted_edits).toBe(true);
  });

  it("rejects passing both range and --pr", async () => {
    const repo = makeBranchRepo();
    const res = await runCli(repo, ["main...HEAD", "--pr", "1"]);
    expect(res.code).toBe(1);
    expect(res.err).toContain("not both");
  });
});
