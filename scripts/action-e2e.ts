// Local end-to-end run of the pull request comment Action (issue #282), with no network and no GitHub:
// a copy of fixtures/pnpm-turbo gets a branch that adds a copy of `slugify`, the built CLI indexes it, and the built
// Action script (plugin/dist/action.js) runs twice against a fake GitHub API on node:http.
// The gate step's script (plugin/dist/check.js) runs first, as the composite runs it, and its result is the first line.
// Expected output: `gate: success`, `created`, `updated`, `comments: 1`, `check-runs: 0`. Run `pnpm build` first;
// `pnpm action:e2e [--mode comment|check|both] [--body]` runs this (`comment` is the default). In `check` mode only the
// gate step runs: it creates the CodePlumb check run (`check-run: success`, `annotations: 3`, all warnings: the two
// matches of the copied slugify and the rules.json that `codeplumb init` wrote into the working tree) and no comment (`comments: 0`, `check-runs: 1`); `both` runs the comment step as well.
// `pnpm action:e2e --write-pair <dir>` also writes the review and duplicates JSON of that branch (review.json,
// duplicates.json) into <dir>; the commits have fixed dates, so the two files are the same bytes on every run. The
// pair committed under action/testdata/ is made this way and is what the snapshot test renders.
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startFakeGithub } from "../action/src/testkit.js";

const USAGE = "usage: pnpm action:e2e [--mode comment|check|both] [--body] [--write-pair <dir>]";
const modeFlag = process.argv.indexOf("--mode");
const modeArg = modeFlag === -1 ? "comment" : process.argv[modeFlag + 1];
if (modeArg !== "comment" && modeArg !== "check" && modeArg !== "both") {
  console.error(USAGE);
  process.exit(2);
}
const mode: "comment" | "check" | "both" = modeArg;

const root = join(import.meta.dirname, "..");
const cli = join(root, "plugin/dist/cli.js");
const action = join(root, "plugin/dist/action.js");
const gateScript = join(root, "plugin/dist/check.js");
for (const f of [cli, action, gateScript]) {
  if (!existsSync(f)) {
    console.error(`${f} is missing: run pnpm build first`);
    process.exit(1);
  }
}

const FIXED_DATE = "2026-01-01T00:00:00Z";
const work = mkdtempSync(join(tmpdir(), "codeplumb-action-e2e-"));
const repo = join(work, "pnpm-turbo");
const git = (...args: string[]): string =>
  execFileSync("git", args, {
    cwd: repo,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, GIT_AUTHOR_DATE: FIXED_DATE, GIT_COMMITTER_DATE: FIXED_DATE },
  }).trim();

function runScript(
  script: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
): Promise<{ status: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn("node", [script], { cwd, env });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (b: Buffer) => {
      stdout += b.toString("utf8");
    });
    child.stderr.on("data", (b: Buffer) => {
      stderr += b.toString("utf8");
    });
    child.on("close", (status) => resolve({ status: status ?? 1, stdout, stderr }));
  });
}

const fake = await startFakeGithub({ pageSize: 2 });
try {
  cpSync(join(root, "fixtures/pnpm-turbo"), repo, { recursive: true });
  git("init", "-b", "main");
  git("config", "user.name", "CodePlumb E2E");
  git("config", "user.email", "e2e@example.invalid");
  git("config", "commit.gpgsign", "false");
  git("add", "-A", "-f");
  git("commit", "-m", "base");
  const base = git("rev-parse", "HEAD");
  git("checkout", "-b", "feature");
  cpSync(join(repo, "packages/utils/src/slug.ts"), join(repo, "packages/ui/src/slug-copy.ts"));
  git("add", "-A");
  git("commit", "-m", "add a copy of slugify");
  const head = git("rev-parse", "HEAD");

  const dataDir = join(work, "data");
  mkdirSync(dataDir);
  const env = { ...process.env, CLAUDE_PLUGIN_DATA: dataDir };
  const init = spawnSync("node", [cli, "init"], { cwd: repo, env, encoding: "utf8" });
  if (init.status !== 0) throw new Error(`codeplumb init failed: ${init.stderr}`);

  const pairFlag = process.argv.indexOf("--write-pair");
  if (pairFlag !== -1) {
    const outDir = process.argv[pairFlag + 1];
    if (!outDir) throw new Error("--write-pair needs a directory");
    mkdirSync(outDir, { recursive: true });
    const json = (args: string[]): string => {
      const r = spawnSync("node", [cli, ...args], { cwd: repo, env, encoding: "utf8", maxBuffer: 1 << 28 });
      if (r.status !== 0) throw new Error(`codeplumb ${args[0]} failed: ${r.stderr}`);
      return r.stdout;
    };
    writeFileSync(join(outDir, "review.json"), json(["review", `${base}...${head}`, "--json"]));
    writeFileSync(join(outDir, "duplicates.json"), json(["duplicates", "--since", base, "--json"]));
    console.log(`wrote review.json and duplicates.json to ${outDir}`);
  }

  const eventPath = join(work, "event.json");
  const sameRepo = { full_name: "octo/fixture" };
  writeFileSync(
    eventPath,
    JSON.stringify({
      number: 1,
      pull_request: { number: 1, base: { sha: base, repo: sameRepo }, head: { sha: head, repo: sameRepo } },
    }),
  );
  const summaryPath = join(work, "summary.md");
  const actionEnv = {
    ...env,
    CODEPLUMB_BIN: join(root, "plugin/bin/codeplumb"),
    CODEPLUMB_TOKEN: "test-token",
    GITHUB_API_URL: fake.url,
    GITHUB_REPOSITORY: "octo/fixture",
    GITHUB_EVENT_PATH: eventPath,
    GITHUB_STEP_SUMMARY: summaryPath,
  };
  // The gate step, as the composite runs it before the comment step. Its conclusion is the first line printed.
  const outputPath = join(work, "output.txt");
  const gate = await runScript(gateScript, repo, {
    ...actionEnv,
    CODEPLUMB_MODE: mode,
    CODEPLUMB_HEAD_SHA: head,
    RUNNER_TEMP: join(work, "temp"),
    GITHUB_OUTPUT: outputPath,
  });
  const conclusion = /^gate-conclusion=(.*)$/m.exec(
    existsSync(outputPath) ? readFileSync(outputPath, "utf8") : "",
  )?.[1];
  console.log(`gate: ${conclusion ?? "unknown"}`);
  const run = fake.checkRuns[0];
  if (run) {
    console.log(`check-run: ${run.conclusion}`);
    console.log(`annotations: ${run.annotations.length}`);
  }
  if (gate.status !== 0 || conclusion !== "success") {
    throw new Error(`check.js did not pass (${gate.status}): ${gate.stdout}${gate.stderr}`);
  }
  const results: string[] = [];
  // The comment step runs in `comment` and `both` only, as the composite's `if` says.
  for (let i = 0; i < (mode === "check" ? 0 : 2); i++) {
    // Asynchronous: the fake API answers from this process, so a blocking spawn would deadlock it.
    const r = await runScript(action, repo, { ...actionEnv, RUNNER_TEMP: join(work, "temp") });
    if (r.status !== 0) throw new Error(`action.js failed (${r.status}): ${r.stdout}${r.stderr}`);
    const word = /^codeplumb-action: (created|updated|summary)$/m.exec(r.stdout)?.[1];
    results.push(word ?? "unknown");
  }
  for (const word of results) console.log(word);
  console.log(`comments: ${fake.comments.length}`);
  console.log(`check-runs: ${fake.checkRuns.length}`);
  const body = fake.comments[0]?.body ?? "";
  if (mode !== "check") console.log(`body: ${body.length} characters`);
  if (process.argv.includes("--body"))
    console.log(`\n${mode === "check" ? (run?.output.summary ?? "") : body}`);
  const commentOk =
    mode === "check"
      ? fake.comments.length === 0
      : results[0] === "created" && results[1] === "updated" && fake.comments.length === 1;
  const checkOk =
    mode === "comment"
      ? fake.checkRuns.length === 0
      : fake.checkRuns.length === 1 && run?.conclusion === "success" && run.annotations.length > 0;
  const ok = commentOk && checkOk;
  if (!ok) process.exitCode = 1;
} finally {
  await fake.close();
  rmSync(work, { recursive: true, force: true });
}
