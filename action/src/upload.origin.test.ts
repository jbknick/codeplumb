// The upload of a fix pull request's bug-origin report (upload.ts), after the change set upload. The first part runs
// runUpload with a fake `exec` and files in a temporary RUNNER_TEMP: when the CLI is asked and with what, and what the
// one log line says. The second part runs the real CLI (bundled the way tsup builds plugin/dist/upload.js) against the
// fake protocol server, on a copy of fixtures/pnpm-turbo. No network beyond 127.0.0.1.
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, request as httpRequest } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { type BugOriginReport, BugOriginReportSchema } from "../../packages/protocol/src/origin.js";
import { type FakeServer, startFakeServer } from "../../packages/protocol/src/testing/index.js";
import { ORIGIN_FILE } from "./origin.js";
import { defaultUploadExec, ORIGIN_UPLOAD_LIMIT_MS, runUpload, type UploadExec } from "./upload.js";

const TOKEN = "gct_secret-9f3a1c";
const BASE = "a".repeat(40);
const HEAD = "b".repeat(40);
const examples = join(import.meta.dirname, "../../packages/protocol/examples");
const exampleReport = (
  JSON.parse(readFileSync(join(examples, "bug-origin-upload.json"), "utf8")) as { report: BugOriginReport }
).report;

/** The example report, made the report of pull request `pr` at `head`. */
const reportFor = (pr: number, head: string, base = BASE): BugOriginReport =>
  BugOriginReportSchema.parse({ ...exampleReport, fix: { ...exampleReport.fix, pr, head, base } });

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const tmp = (): string => {
  const d = mkdtempSync(join(tmpdir(), "codeplumb-origin-upload-"));
  dirs.push(d);
  return d;
};

describe("runUpload: the bug-origin report of a fix pull request", () => {
  interface Call {
    args: string[];
    env: NodeJS.ProcessEnv;
    timeoutMs?: number;
  }
  let temp: string;
  let calls: Call[];
  let lines: string[];
  beforeEach(() => {
    temp = tmp();
    calls = [];
    lines = [];
  });

  const prEnv = (over: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv => ({
    CODEPLUMB_HOME: "/codeplumb",
    CODEPLUMB_SERVER: "https://team.example.test",
    CODEPLUMB_ORG: "acme",
    CODEPLUMB_TOKEN: TOKEN,
    GITHUB_REPOSITORY: "acme/repo",
    GITHUB_TOKEN: "ghs_actions-token-4e7b2d",
    RUNNER_TEMP: temp,
    CODEPLUMB_EVENT: "pull_request",
    CODEPLUMB_EVENT_ACTION: "synchronize",
    CODEPLUMB_PR: "7",
    CODEPLUMB_PR_BASE_SHA: BASE,
    CODEPLUMB_PR_HEAD_SHA: HEAD,
    CODEPLUMB_HEAD_REPO: "acme/repo",
    ...over,
  });
  const leaveReport = (report: BugOriginReport = reportFor(7, HEAD)): string => {
    const file = join(temp, ORIGIN_FILE);
    writeFileSync(file, JSON.stringify(report));
    return file;
  };
  /** Answers the change set upload with `upload` and the report upload (`origin`) with `origin`. */
  const exec =
    (
      origin: { code?: number; stdout?: string; stderr?: string; timedOut?: true } = {
        stderr: "report uploaded (PR #7)\n",
      },
      upload: { code?: number; stderr?: string } = {},
    ): UploadExec =>
    async (_file, args, _cwd, env, timeoutMs) => {
      calls.push({ args, env, ...(timeoutMs === undefined ? {} : { timeoutMs }) });
      if (args[0] === "origin") {
        return {
          code: origin.code ?? 0,
          stdout: origin.stdout ?? "",
          stderr: origin.stderr ?? "",
          ...origin,
        };
      }
      return { code: upload.code ?? 0, stdout: "", stderr: upload.stderr ?? "" };
    };
  const run = (env: NodeJS.ProcessEnv, e: UploadExec) =>
    runUpload(env, { exec: e, log: (l) => lines.push(l), cwd: "/work" });
  const originCalls = (): Call[] => calls.filter((c) => c.args[0] === "origin");
  const reportLines = (): string[] => lines.filter((l) => l.includes("bug-origin report"));

  it("after the change set upload, runs the CLI once on the report file, with the 60 s limit", async () => {
    const file = leaveReport();
    const r = await run(prEnv(), exec());
    expect(r.outcome).toBe("uploaded");
    expect(calls.map((c) => c.args[0])).toEqual(["upload", "origin"]);
    expect(originCalls()[0]?.args).toEqual([
      "origin",
      "--pr",
      "7",
      "--report",
      file,
      "--head",
      HEAD,
      "--upload",
    ]);
    expect(originCalls()[0]?.timeoutMs).toBe(ORIGIN_UPLOAD_LIMIT_MS);
    expect(ORIGIN_UPLOAD_LIMIT_MS).toBe(60_000);
    expect(reportLines()).toEqual(["codeplumb-upload: bug-origin report uploaded (PR #7)"]);
  });

  it("gives the CLI the environment of the change set upload, and logs no token or report text", async () => {
    leaveReport();
    await run(
      prEnv(),
      exec({ stdout: JSON.stringify(reportFor(7, HEAD)), stderr: "report uploaded (PR #7)\n" }),
    );
    const env = originCalls()[0]?.env ?? {};
    expect(env.CODEPLUMB_TOKEN).toBe(TOKEN);
    expect(env.CODEPLUMB_SERVER).toBe("https://team.example.test");
    expect(env.GITHUB_TOKEN).toBeUndefined();
    expect(lines.join("\n")).not.toContain(TOKEN);
    expect(lines.join("\n")).not.toContain("untrusted_title");
    // the change set upload's call has the same environment names
    expect(Object.keys(env).sort()).toEqual(
      Object.keys(calls.find((c) => c.args[0] === "upload")?.env ?? {}).sort(),
    );
  });

  it("sends nothing when the comment step left no report (not a fix, shallow checkout, check mode)", async () => {
    const r = await run(prEnv(), exec());
    expect(r.outcome).toBe("uploaded");
    expect(originCalls()).toEqual([]);
    expect(reportLines()).toEqual([]);
  });

  it("sends nothing when the file is the report of another pull request or head, or is not a report", async () => {
    for (const content of [
      JSON.stringify(reportFor(8, HEAD)),
      JSON.stringify(reportFor(7, "c".repeat(40))),
      "not json",
      "{}",
    ]) {
      writeFileSync(join(temp, ORIGIN_FILE), content);
      await run(prEnv(), exec());
    }
    expect(originCalls()).toEqual([]);
    expect(reportLines()).toEqual([]);
  });

  it("sends nothing with origin: off, even with a report left in the file", async () => {
    leaveReport();
    await run(prEnv({ CODEPLUMB_ORIGIN: "off" }), exec());
    await run(prEnv({ CODEPLUMB_ORIGIN: "OFF" }), exec());
    expect(originCalls()).toEqual([]);
  });

  it("sends nothing from a fork, and makes no request at all", async () => {
    leaveReport();
    const r = await run(prEnv({ CODEPLUMB_HEAD_REPO: "someone/repo" }), exec());
    expect(r.outcome).toBe("skipped");
    expect(calls).toEqual([]);
  });

  it("sends nothing when the change set upload did not run or did not succeed", async () => {
    leaveReport();
    await run(prEnv({ CODEPLUMB_INDEX_FAILED: "1" }), exec());
    await run(prEnv({ CODEPLUMB_EVENT_ACTION: "closed" }), exec());
    await run(prEnv(), exec({}, { code: 1, stderr: "boom\n" }));
    await run(prEnv(), exec({}, { code: 3, stderr: "team_rejected: no\n" }));
    await run(
      {
        ...prEnv(),
        CODEPLUMB_EVENT: "push",
        CODEPLUMB_REF_NAME: "main",
        GITHUB_REF: "refs/heads/main",
        CODEPLUMB_DEFAULT_BRANCH: "main",
      },
      exec(),
    );
    expect(originCalls()).toEqual([]);
  });

  it("a refusal of the report is one warning with the client's reason, and the run still uploaded", async () => {
    leaveReport();
    const r = await run(
      prEnv(),
      exec({ stderr: "report not uploaded: the team server does not support bug-origin reports yet\n" }),
    );
    expect(r.outcome).toBe("uploaded");
    expect(reportLines()).toEqual([
      "::warning title=CodePlumb::bug-origin report not uploaded: the team server does not support bug-origin reports yet",
    ]);
  });

  it("a CLI that exits non-zero, or says nothing, is one warning with a fixed reason and no CLI text", async () => {
    leaveReport();
    const a = await run(prEnv(), exec({ code: 2, stderr: `codeplumb: secret ${TOKEN} text\n` }));
    expect(a.outcome).toBe("uploaded");
    await run(prEnv(), exec({ code: 0, stderr: "something else\n" }));
    expect(reportLines()).toEqual([
      "::warning title=CodePlumb::bug-origin report not uploaded: the CLI exited with code 2",
      "::warning title=CodePlumb::bug-origin report not uploaded: the CLI gave no answer",
    ]);
    expect(lines.join("\n")).not.toContain(TOKEN);
  });

  it("a time out is one warning", async () => {
    leaveReport();
    const r = await run(prEnv(), exec({ code: 1, timedOut: true }));
    expect(r.outcome).toBe("uploaded");
    expect(reportLines()).toEqual([
      "::warning title=CodePlumb::bug-origin report not uploaded: it did not finish in 60 s",
    ]);
  });

  it("an exec that throws on the report is one warning, never an exception", async () => {
    leaveReport();
    const throwing: UploadExec = async (_f, args) => {
      if (args[0] === "origin") throw new Error(`cannot start with ${TOKEN}`);
      return { code: 0, stdout: "", stderr: "" };
    };
    const r = await run(prEnv(), throwing);
    expect(r.outcome).toBe("uploaded");
    expect(reportLines()).toEqual([
      "::warning title=CodePlumb::bug-origin report not uploaded: unexpected error",
    ]);
  });

  it("a server answer with escape text in the reason cannot start a workflow command", async () => {
    leaveReport();
    await run(prEnv(), exec({ stderr: "report not uploaded: the server refused it (x)%0A::error::boom\n" }));
    expect(reportLines()[0]).not.toMatch(/%0A/);
    expect(reportLines()[0]?.startsWith("::warning title=CodePlumb::bug-origin report not uploaded: ")).toBe(
      true,
    );
  });

  it("sends nothing when the report path is a pipe or a directory", async () => {
    execFileSync("mkfifo", [join(temp, ORIGIN_FILE)]);
    await run(prEnv(), exec());
    rmSync(join(temp, ORIGIN_FILE));
    mkdirSync(join(temp, ORIGIN_FILE));
    await run(prEnv(), exec());
    expect(originCalls()).toEqual([]);
  });

  it("defaultUploadExec kills the whole process group at the limit, a grandchild holding the pipe included", async () => {
    const t0 = Date.now();
    const script = `const {spawn}=require("child_process");const c=spawn(process.execPath,["-e","setTimeout(()=>{},30000)"],{stdio:["ignore","inherit","inherit"]});console.log(c.pid);setTimeout(()=>{},30000)`;
    const r = await defaultUploadExec(process.execPath, ["-e", script], tmp(), process.env, 500);
    expect(r.timedOut).toBe(true);
    expect(Date.now() - t0).toBeLessThan(10_000);
    const grandchild = Number(r.stdout.trim());
    await new Promise((res) => setTimeout(res, 200));
    let alive = true;
    try {
      process.kill(grandchild, 0);
    } catch {
      alive = false;
    }
    expect(alive).toBe(false);
  });

  it("without a limit defaultUploadExec waits for the child as before", async () => {
    const r = await defaultUploadExec(process.execPath, ["-e", "console.log('ok')"], tmp(), process.env);
    expect(r).toEqual({ code: 0, stdout: "ok\n", stderr: "" });
  });

  it("defaultUploadExec kills a child that outlives its limit", async () => {
    const t0 = Date.now();
    const r = await defaultUploadExec(
      process.execPath,
      ["-e", "setTimeout(() => {}, 30000)"],
      tmp(),
      process.env,
      300,
    );
    expect(r.timedOut).toBe(true);
    expect(Date.now() - t0).toBeLessThan(10_000);
  });
});

// ---------------------------------------------------------------------------------------------------------------------

interface TestBundle {
  home: string;
  cleanup(): void;
}
// The shared helper (scripts/testBundle.ts) is outside this project's file list, so it is loaded by a computed path.
const helperPath = "../../scripts/testBundle.js";
const { bundlePlugin } = (await import(/* @vite-ignore */ helperPath)) as {
  bundlePlugin: (names: string[]) => Promise<TestBundle>;
};

const REPO = "fixture/pnpm-turbo";
const root = join(import.meta.dirname, "../..");

describe("the bug-origin report upload, end to end with the real CLI and the fake team server", () => {
  let bundle: TestBundle;
  let work: string;
  let dir: string;
  let main: string;
  let feature: string;
  let fake: FakeServer;
  let data: string;
  let temp: string;

  const git = (cwd: string, ...args: string[]): string =>
    spawnSync("git", args, {
      cwd,
      encoding: "utf8",
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "E2E",
        GIT_AUTHOR_EMAIL: "e2e@example.invalid",
        GIT_COMMITTER_NAME: "E2E",
        GIT_COMMITTER_EMAIL: "e2e@example.invalid",
        GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z",
        GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z",
      },
    }).stdout.trim();

  beforeAll(async () => {
    bundle = await bundlePlugin(["cli", "upload"]);
    work = mkdtempSync(join(tmpdir(), "codeplumb-origin-upload-e2e-"));
    mkdirSync(join(work, "home"));
    dir = join(work, "pnpm-turbo");
    if (spawnSync("cp", ["-R", join(root, "fixtures/pnpm-turbo"), dir]).status !== 0) {
      throw new Error("cannot copy the fixture");
    }
    git(dir, "init", "-q", "-b", "main");
    git(dir, "config", "commit.gpgsign", "false");
    git(dir, "remote", "add", "origin", `https://github.com/${REPO}.git`);
    git(dir, "add", "-A", "-f");
    git(dir, "commit", "-q", "-m", "base");
    main = git(dir, "rev-parse", "HEAD");
    git(dir, "checkout", "-q", "-b", "fix/slug");
    const slug = join(dir, "packages/utils/src/slug.ts");
    writeFileSync(
      slug,
      readFileSync(slug, "utf8").replace(
        'dashed.replace(/[^a-z0-9-]/g, "")',
        'dashed.replace(/[^a-z0-9_-]/g, "")',
      ),
    );
    git(dir, "add", "-A", "-f");
    git(dir, "commit", "-q", "-m", "fix");
    feature = git(dir, "rev-parse", "HEAD");
    git(dir, "checkout", "-q", "main");
  }, 60_000);

  afterAll(() => {
    if (work) rmSync(work, { recursive: true, force: true });
    bundle?.cleanup();
  });

  beforeEach(async () => {
    data = mkdtempSync(join(work, "data-"));
    temp = mkdtempSync(join(work, "temp-"));
    fake = await startFakeServer({ tokens: [TOKEN], repo: REPO });
  });
  afterEach(() => fake.close());

  const withFake = async (opts: Parameters<typeof startFakeServer>[0]): Promise<void> => {
    await fake.close();
    fake = await startFakeServer({ tokens: [TOKEN], repo: REPO, ...opts });
  };

  const leaveReport = (head = feature): void =>
    writeFileSync(join(temp, ORIGIN_FILE), JSON.stringify(reportFor(1, head, main)));

  function runStep(over: Record<string, string> = {}): Promise<{ code: number; out: string }> {
    return new Promise((resolve) => {
      const child = spawn("node", [join(bundle.home, "dist/upload.js")], {
        cwd: dir,
        env: {
          PATH: process.env.PATH ?? "",
          HOME: join(work, "home"),
          CLAUDE_PLUGIN_DATA: data,
          CODEPLUMB_CREDENTIALS_FILE: join(work, "no-credentials.json"),
          CODEPLUMB_HOME: bundle.home,
          GITHUB_REPOSITORY: REPO,
          RUNNER_TEMP: temp,
          CODEPLUMB_SERVER: fake.url,
          CODEPLUMB_ORG: "acme",
          CODEPLUMB_TOKEN: TOKEN,
          CODEPLUMB_EVENT: "pull_request",
          CODEPLUMB_EVENT_ACTION: "synchronize",
          CODEPLUMB_PR: "1",
          CODEPLUMB_PR_BASE_SHA: main,
          CODEPLUMB_PR_HEAD_SHA: feature,
          CODEPLUMB_PR_OWNER: "maya",
          CODEPLUMB_PR_TITLE: "Fix: allow underscores in slugs",
          CODEPLUMB_PR_HEAD_REF: "fix/slug",
          CODEPLUMB_PR_BASE_BRANCH: "main",
          CODEPLUMB_PR_CREATED_AT: "2026-01-01T00:00:00Z",
          CODEPLUMB_HEAD_REPO: REPO,
          ...over,
        },
      });
      let out = "";
      child.stdout.on("data", (b: Buffer) => {
        out += b.toString("utf8");
      });
      child.stderr.on("data", (b: Buffer) => {
        out += b.toString("utf8");
      });
      child.on("close", (code) => resolve({ code: code ?? 1, out }));
    });
  }
  const reportLines = (out: string): string[] =>
    out.split("\n").filter((l) => l.includes("bug-origin report"));

  it("a fix pull request stores one bug origin, and a second run replaces it", async () => {
    leaveReport();
    const first = await runStep();
    expect(first.code).toBe(0);
    expect(reportLines(first.out)).toEqual(["codeplumb-upload: bug-origin report uploaded (PR #1)"]);
    const stored = fake.state.bugOrigins(REPO);
    expect(stored).toHaveLength(1);
    expect(stored[0]?.pr).toBe(1);
    expect(stored[0]?.report).toEqual(reportFor(1, feature, main));
    expect(stored[0]?.explanation).toBeNull();
    const second = await runStep();
    expect(reportLines(second.out)).toEqual(["codeplumb-upload: bug-origin report uploaded (PR #1)"]);
    expect(fake.state.bugOrigins(REPO)).toHaveLength(1);
  }, 60_000);

  it("a pull request with no report (not a fix, origin: off, shallow checkout) stores none", async () => {
    const none = await runStep();
    expect(none.code).toBe(0);
    expect(reportLines(none.out)).toEqual([]);
    leaveReport();
    const off = await runStep({ CODEPLUMB_ORIGIN: "off" });
    expect(reportLines(off.out)).toEqual([]);
    expect(fake.state.bugOrigins(REPO)).toEqual([]);
  }, 60_000);

  it("a fork stores none and makes no request", async () => {
    leaveReport();
    const r = await runStep({ CODEPLUMB_HEAD_REPO: "someone/pnpm-turbo" });
    expect(r.code).toBe(0);
    expect(r.out).toContain("fork: upload skipped");
    expect(fake.state.bugOrigins(REPO)).toEqual([]);
  }, 60_000);

  it("a server below the protocol version of the route gets no request, and the run says so in one line", async () => {
    await withFake({ protocolMax: 9 });
    leaveReport();
    const r = await runStep();
    expect(r.code).toBe(0);
    expect(reportLines(r.out)).toEqual([
      "::warning title=CodePlumb::bug-origin report not uploaded: the team server does not support bug-origin reports yet",
    ]);
    expect(fake.state.bugOrigins(REPO)).toEqual([]);
  }, 60_000);

  it("a 500 on the report route is one warning with the status, and the run still succeeds", async () => {
    leaveReport();
    const target = new URL(fake.url);
    const proxy = createServer((req, res) => {
      if ((req.url ?? "").includes("/bug-origin")) {
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "invalid", message: `secret server text ${TOKEN}` }));
        req.resume();
        return;
      }
      const up = httpRequest(
        { host: target.hostname, port: target.port, path: req.url, method: req.method, headers: req.headers },
        (r) => {
          res.writeHead(r.statusCode ?? 502, r.headers);
          r.pipe(res);
        },
      );
      req.pipe(up);
    });
    await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", () => resolve()));
    try {
      const r = await runStep({
        CODEPLUMB_SERVER: `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`,
      });
      expect(r.code).toBe(0);
      expect(reportLines(r.out)).toEqual([
        "::warning title=CodePlumb::bug-origin report not uploaded: the server answered 500",
      ]);
      expect(r.out).not.toContain("secret server text");
      expect(fake.state.bugOrigins(REPO)).toEqual([]);
    } finally {
      await new Promise((resolve) => proxy.close(resolve));
    }
  }, 60_000);
});
