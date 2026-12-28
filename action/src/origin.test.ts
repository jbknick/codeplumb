// detectOrigin and the possible causes in a run, with the fake GitHub API (its GraphQL lookup) and a fake CLI. No real
// git, no real CLI and no network beyond 127.0.0.1.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { BugOriginReportSchema } from "../../packages/protocol/src/origin.js";
import {
  detectOrigin,
  GIT_LIMIT_MS,
  LOOKUP_LIMIT_MS,
  ORIGIN_FILE,
  ORIGIN_LIMIT_MS,
  ORIGIN_MAX_SECONDS,
  type OriginDeps,
  originFilePath,
  readReport,
  SHALLOW_NOTE,
} from "./origin.js";
import { endpointFor } from "./permissions.js";
import { type Exec, type ExecResult, run } from "./run.js";
import { sampleDuplicates, sampleOriginReport, sampleReview } from "./sample.js";
import { type FakeGithub, startFakeGithub } from "./testkit.js";

const BASE = "a".repeat(40);
const HEAD = "b".repeat(40);
const MERGE = "d".repeat(40);

let dir: string;
let fake: FakeGithub | undefined;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "codeplumb-origin-test-"));
  mkdirSync(join(dir, "temp"));
});
afterEach(async () => {
  await fake?.close();
  fake = undefined;
  rmSync(dir, { recursive: true, force: true });
});

const file = (): string => join(dir, "temp", ORIGIN_FILE);

function event(over: { title?: string; number?: number } = {}): { pull_request: Record<string, unknown> } {
  return {
    pull_request: {
      number: over.number ?? 7,
      title: over.title ?? "fix: keep underscores in slugs",
      base: { sha: BASE, ref: "main", repo: { full_name: "octo/repo" } },
      head: { sha: HEAD, ref: "fix/slugs", repo: { full_name: "octo/repo" } },
      user: { login: "ana" },
    },
  };
}

function env(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  return {
    CODEPLUMB_TOKEN: "test-token",
    GITHUB_API_URL: fake?.url ?? "http://127.0.0.1:1",
    GITHUB_REPOSITORY: "octo/repo",
    GITHUB_EVENT_NAME: "pull_request",
    RUNNER_TEMP: join(dir, "temp"),
    ...extra,
  };
}

interface Fake {
  exec: Exec & {
    calls: { file: string; args: string[]; env: NodeJS.ProcessEnv | undefined; timeout?: number }[];
  };
}

/** A fake CLI: `git rev-list` answers with the checkout, `codeplumb origin` with `origin`. */
function fakeExec(
  over: {
    checkout?: "head" | "merge" | "other";
    origin?: Partial<ExecResult>;
    gitFails?: boolean;
    shallow?: boolean;
  } = {},
): Fake["exec"] {
  const calls: Fake["exec"]["calls"] = [];
  const exec: Exec = async (f, args, _cwd, childEnv, timeout) => {
    calls.push({ file: f, args, env: childEnv, ...(timeout === undefined ? {} : { timeout }) });
    if (f === "git") {
      if (over.gitFails) return { code: 128, stdout: "", stderr: "fatal" };
      if (args[0] === "rev-parse")
        return { code: 0, stdout: over.shallow ? "true\n" : "false\n", stderr: "" };
      const kind = over.checkout ?? "merge";
      const line =
        kind === "head"
          ? `${HEAD} ${BASE}`
          : kind === "merge"
            ? `${MERGE} ${BASE} ${HEAD}`
            : `${MERGE} ${BASE}`;
      return { code: 0, stdout: `${line}\n`, stderr: "" };
    }
    return {
      code: 0,
      stdout: `${JSON.stringify(sampleOriginReport(), null, 2)}\n`,
      stderr: "",
      ...over.origin,
    };
  };
  return Object.assign(exec, { calls });
}

const originCalls = (exec: Fake["exec"]) => exec.calls.filter((c) => c.file === "codeplumb");

function deps(exec: Exec, over: Partial<OriginDeps> = {}, logs: string[] = []): OriginDeps {
  return {
    exec,
    codeplumb: "codeplumb",
    cwd: dir,
    childEnv: { PATH: "/usr/bin" },
    event: event(),
    log: (l) => logs.push(l),
    sleep: async () => undefined,
    ...over,
  };
}

const warnings = (logs: string[]): string[] => logs.filter((l) => l.startsWith("::warning"));

describe("detectOrigin", () => {
  it("a fix pull request writes the report file and returns the report", async () => {
    fake = await startFakeGithub({ pullFacts: { 7: { title: "fix: x", labels: ["bug"], closes: [] } } });
    const exec = fakeExec();
    const logs: string[] = [];
    const found = await detectOrigin(env(), deps(exec, {}, logs));
    expect(found?.evidence).toEqual(["label", "title"]);
    expect(found?.report).toEqual(sampleOriginReport());
    expect(found?.note).toBeUndefined();
    expect(warnings(logs)).toEqual([]);
    // The file is exactly what the CLI printed, and a report of this pull request.
    const text = readFileSync(file(), "utf8");
    expect(BugOriginReportSchema.parse(JSON.parse(text))).toEqual(sampleOriginReport());
    expect(text).toBe(`${JSON.stringify(sampleOriginReport(), null, 2)}\n`);
    expect(originFilePath(env())).toBe(file());
    expect(fake.graphql).toEqual([{ owner: "octo", name: "repo", number: 7 }]);
  });

  it("runs the CLI with an argument list, the head-is-checkout flag on a merge checkout, and a time limit", async () => {
    fake = await startFakeGithub({ pullFacts: { 7: { title: "", labels: [], closes: [] } } });
    const exec = fakeExec({ checkout: "merge" });
    await detectOrigin(env(), deps(exec));
    expect(originCalls(exec)).toEqual([
      {
        file: "codeplumb",
        args: [
          "origin",
          "--pr",
          "7",
          "--base",
          BASE,
          "--head",
          HEAD,
          "--title=fix: keep underscores in slugs",
          "--max-seconds",
          String(ORIGIN_MAX_SECONDS),
          "--head-is-checkout",
          "--json",
        ],
        env: { PATH: "/usr/bin" },
        timeout: ORIGIN_LIMIT_MS,
      },
    ]);
    expect(ORIGIN_LIMIT_MS).toBe(120_000);
    expect(ORIGIN_MAX_SECONDS).toBe(60);
    expect(LOOKUP_LIMIT_MS).toBe(15_000);
  });

  it("leaves the flag out when the checkout is the pull request's head", async () => {
    fake = await startFakeGithub({ pullFacts: { 7: { title: "", labels: [], closes: [] } } });
    const exec = fakeExec({ checkout: "head" });
    expect(await detectOrigin(env(), deps(exec))).not.toBeNull();
    expect(originCalls(exec)[0]?.args).not.toContain("--head-is-checkout");
  });

  it("a checkout that is neither the head nor a merge of it logs one warning and runs nothing", async () => {
    fake = await startFakeGithub({ pullFacts: { 7: { title: "", labels: [], closes: [] } } });
    const exec = fakeExec({ checkout: "other" });
    const logs: string[] = [];
    expect(await detectOrigin(env(), deps(exec, {}, logs))).toBeNull();
    expect(originCalls(exec)).toEqual([]);
    expect(warnings(logs)).toHaveLength(1);
    expect(existsSync(file())).toBe(false);
  });

  it("a pull request that is not a fix returns null, runs nothing and makes one lookup", async () => {
    fake = await startFakeGithub({
      pullFacts: { 7: { title: "Add a cache", labels: ["feature"], closes: [{ labels: ["enhancement"] }] } },
    });
    const exec = fakeExec();
    const logs: string[] = [];
    expect(
      await detectOrigin(env(), deps(exec, { event: event({ title: "Add a cache" }) }, logs)),
    ).toBeNull();
    expect(exec.calls).toEqual([]);
    expect(logs).toEqual([]);
    expect(fake.graphql).toHaveLength(1);
    expect(existsSync(file())).toBe(false);
  });

  it("a closed issue with the bug label makes it a fix", async () => {
    fake = await startFakeGithub({
      pullFacts: { 7: { title: "Handle underscores", labels: [], closes: [{ labels: ["Bug"] }] } },
    });
    const exec = fakeExec();
    const found = await detectOrigin(env(), deps(exec, { event: event({ title: "Handle underscores" }) }));
    expect(found?.evidence).toEqual(["closes_bug"]);
  });

  it("counts the labels of origin-bug-labels, in any case, instead of bug", async () => {
    const closes = [{ labels: ["Kind/Bug"] }];
    fake = await startFakeGithub({ pullFacts: { 7: { title: "Add", labels: ["Type: Bug"], closes } } });
    const run = (value: string) => {
      const exec = fakeExec();
      return detectOrigin(
        env({ CODEPLUMB_ORIGIN_BUG_LABELS: value }),
        deps(exec, { event: event({ title: "Add" }) }),
      );
    };
    expect((await run("type: bug, kind/bug"))?.evidence).toEqual(["closes_bug", "label"]);
    expect((await run("\n  kind/bug \n"))?.evidence).toEqual(["closes_bug"]);
    // Whole names only.
    expect(await run("type, kind")).toBeNull();
  });

  it("an origin-bug-labels value that names no label counts as bug, and a list replaces bug", async () => {
    fake = await startFakeGithub({ pullFacts: { 7: { title: "Add", labels: ["bug"], closes: [] } } });
    const run = (value: string) =>
      detectOrigin(
        env({ CODEPLUMB_ORIGIN_BUG_LABELS: value }),
        deps(fakeExec(), { event: event({ title: "Add" }) }),
      );
    for (const value of ["", " , \n"]) expect((await run(value))?.evidence).toEqual(["label"]);
    expect(await run("kind/bug")).toBeNull();
  });

  it("a token that cannot read issues still finds a fix by its title", async () => {
    fake = await startFakeGithub({
      pullFacts: { 7: { title: "fix: x", labels: [], closes: [{ labels: ["bug"] }] } },
      graphqlIssuesRefused: true,
    });
    const found = await detectOrigin(env(), deps(fakeExec()));
    expect(found?.evidence).toEqual(["title"]);
  });

  it("origin off runs nothing, not even the lookup, and removes an old file", async () => {
    fake = await startFakeGithub({ pullFacts: { 7: { title: "fix: x", labels: ["bug"], closes: [] } } });
    writeFileSync(file(), "stale");
    const exec = fakeExec();
    expect(await detectOrigin(env({ CODEPLUMB_ORIGIN: " OFF " }), deps(exec))).toBeNull();
    expect(exec.calls).toEqual([]);
    expect(fake.graphql).toEqual([]);
    expect(existsSync(file())).toBe(false);
  });

  it("nothing runs for an event that is not a pull_request", async () => {
    fake = await startFakeGithub({ pullFacts: { 7: { title: "fix: x", labels: ["bug"], closes: [] } } });
    const exec = fakeExec();
    for (const name of ["pull_request_target", "push", "workflow_dispatch", undefined]) {
      const e = env();
      if (name === undefined) delete e.GITHUB_EVENT_NAME;
      else e.GITHUB_EVENT_NAME = name;
      expect(await detectOrigin(e, deps(exec))).toBeNull();
    }
    expect(exec.calls).toEqual([]);
    expect(fake.graphql).toEqual([]);
  });

  it("nothing runs without a usable event, token or repository", async () => {
    fake = await startFakeGithub({ pullFacts: { 7: { title: "fix: x", labels: ["bug"], closes: [] } } });
    const exec = fakeExec();
    const odd = [
      deps(exec, { event: {} }),
      deps(exec, { event: { pull_request: { number: 0 } } }),
      deps(exec, { event: { pull_request: { number: 7, base: { sha: "main" }, head: { sha: HEAD } } } }),
      deps(exec, {
        event: { pull_request: { number: 7, base: { sha: BASE }, head: { sha: `--${HEAD.slice(2)}` } } },
      }),
    ];
    for (const d of odd) expect(await detectOrigin(env(), d)).toBeNull();
    expect(await detectOrigin(env({ CODEPLUMB_TOKEN: "" }), deps(exec))).toBeNull();
    expect(await detectOrigin(env({ GITHUB_REPOSITORY: "" }), deps(exec))).toBeNull();
    expect(exec.calls).toEqual([]);
    expect(fake.graphql).toEqual([]);
  });

  it("a shallow checkout returns the note and no report", async () => {
    fake = await startFakeGithub({ pullFacts: { 7: { title: "fix: x", labels: [], closes: [] } } });
    const exec = fakeExec({
      origin: {
        code: 1,
        stdout: "",
        stderr:
          "codeplumb: bug origin needs the full git history: run git fetch --unshallow (in CI, set fetch-depth: 0)\n",
      },
    });
    const logs: string[] = [];
    const found = await detectOrigin(env(), deps(exec, {}, logs));
    expect(found).toEqual({ evidence: ["title"], report: null, note: SHALLOW_NOTE });
    expect(SHALLOW_NOTE).toBe("needs fetch-depth: 0");
    expect(logs).toEqual([]);
    expect(existsSync(file())).toBe(false);
  });

  it("a shallow clone gets the note without running the CLI, whatever its merge commit shows", async () => {
    fake = await startFakeGithub({ pullFacts: { 7: { title: "fix: x", labels: [], closes: [] } } });
    const exec = fakeExec({ shallow: true, checkout: "other" });
    const logs: string[] = [];
    expect(await detectOrigin(env(), deps(exec, {}, logs))).toEqual({
      evidence: ["title"],
      report: null,
      note: SHALLOW_NOTE,
    });
    expect(originCalls(exec)).toEqual([]);
    expect(logs).toEqual([]);
  });

  it("another CLI failure logs one warning and returns null", async () => {
    fake = await startFakeGithub({ pullFacts: { 7: { title: "fix: x", labels: [], closes: [] } } });
    const exec = fakeExec({ origin: { code: 1, stdout: "", stderr: "codeplumb: a git call timed out\n" } });
    const logs: string[] = [];
    expect(await detectOrigin(env(), deps(exec, {}, logs))).toBeNull();
    expect(warnings(logs)).toEqual([
      "::warning title=CodePlumb::Possible causes of the bug are not shown: codeplumb origin failed (exit 1): codeplumb: a git call timed out",
    ]);
    expect(existsSync(file())).toBe(false);
  });

  it("a CLI that runs out of time logs one warning and returns null", async () => {
    fake = await startFakeGithub({ pullFacts: { 7: { title: "fix: x", labels: [], closes: [] } } });
    const exec = fakeExec({ origin: { code: 1, stdout: "", stderr: "", timedOut: true } });
    const logs: string[] = [];
    expect(await detectOrigin(env(), deps(exec, { limitMs: 3000 }, logs))).toBeNull();
    expect(warnings(logs)).toEqual([
      "::warning title=CodePlumb::Possible causes of the bug are not shown: codeplumb origin did not finish in 3 s",
    ]);
    expect(originCalls(exec)[0]?.timeout).toBe(3000);
  });

  it("output that is not a report, or is another pull request's, logs one warning and returns null", async () => {
    fake = await startFakeGithub({ pullFacts: { 7: { title: "fix: x", labels: [], closes: [] } } });
    const other = sampleOriginReport();
    other.fix.pr = 8;
    for (const stdout of ["not json", "{}", `${JSON.stringify(other)}\n`, "x".repeat(1024 * 1024 + 1)]) {
      const logs: string[] = [];
      expect(await detectOrigin(env(), deps(fakeExec({ origin: { stdout } }), {}, logs))).toBeNull();
      expect(warnings(logs)).toHaveLength(1);
      expect(existsSync(file())).toBe(false);
    }
  });

  it("a failed lookup logs one warning, runs nothing and returns null", async () => {
    for (const opts of [
      { refuseGraphql: 403 },
      { refuseGraphql: 500 },
      { graphqlErrors: [{ message: "boom" }] },
      {},
    ]) {
      fake = await startFakeGithub(opts);
      const exec = fakeExec();
      const logs: string[] = [];
      expect(await detectOrigin(env(), deps(exec, {}, logs))).toBeNull();
      expect(exec.calls).toEqual([]);
      expect(warnings(logs)).toHaveLength(1);
      expect(warnings(logs)[0]).toContain("the pull request lookup failed");
      await fake.close();
    }
    fake = undefined;
  });

  it("a lookup that hangs is cut off at its limit", async () => {
    const hang: typeof fetch = (_url, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
      });
    const exec = fakeExec();
    const logs: string[] = [];
    const t0 = Date.now();
    expect(await detectOrigin(env(), deps(exec, { fetch: hang, lookupLimitMs: 40 }, logs))).toBeNull();
    expect(Date.now() - t0).toBeLessThan(2000);
    expect(warnings(logs)).toEqual([
      "::warning title=CodePlumb::Possible causes of the bug are not shown: the pull request lookup timed out",
    ]);
    expect(exec.calls).toEqual([]);
  });

  it("each git call before the CLI has a 10 second limit and a hung one leaves the section out", async () => {
    fake = await startFakeGithub({ pullFacts: { 7: { title: "fix: x", labels: [], closes: [] } } });
    const calls: { args: string[]; timeout?: number }[] = [];
    const exec = fakeExec();
    await detectOrigin(env(), deps(exec));
    for (const c of exec.calls.filter((x) => x.file === "git"))
      calls.push({ args: c.args, ...(c.timeout === undefined ? {} : { timeout: c.timeout }) });
    expect(calls.map((c) => c.args[0])).toEqual(["rev-parse", "rev-list"]);
    expect(calls.map((c) => c.timeout)).toEqual([10_000, 10_000]);
    expect(GIT_LIMIT_MS).toBe(10_000);
    for (const which of ["rev-parse", "rev-list"]) {
      rmSync(file(), { force: true });
      const hung: Exec = async (f, args) =>
        f === "git" && args[0] === which
          ? { code: 1, stdout: "", stderr: "", timedOut: true }
          : {
              code: 0,
              stdout: args[0] === "rev-parse" ? "false\n" : `${MERGE} ${BASE} ${HEAD}\n`,
              stderr: "",
            };
      const ran: string[] = [];
      const logs: string[] = [];
      const wrapped: Exec = async (f, args, ...rest) => {
        ran.push(f);
        return hung(f, args, ...rest);
      };
      expect(await detectOrigin(env(), deps(wrapped, { gitLimitMs: 3000 }, logs))).toBeNull();
      expect(ran).not.toContain("codeplumb");
      expect(warnings(logs)).toEqual([
        "::warning title=CodePlumb::Possible causes of the bug are not shown: git did not answer in 3 s",
      ]);
      expect(existsSync(file())).toBe(false);
    }
  });

  it("a git that cannot read HEAD logs one warning and returns null", async () => {
    fake = await startFakeGithub({ pullFacts: { 7: { title: "fix: x", labels: [], closes: [] } } });
    const logs: string[] = [];
    expect(await detectOrigin(env(), deps(fakeExec({ gitFails: true }), {}, logs))).toBeNull();
    expect(warnings(logs)).toHaveLength(1);
  });

  it("the second call reads the file and does not run the CLI", async () => {
    fake = await startFakeGithub({ pullFacts: { 7: { title: "fix: x", labels: ["bug"], closes: [] } } });
    const exec = fakeExec();
    const first = await detectOrigin(env(), deps(exec));
    const second = await detectOrigin(env(), deps(exec));
    expect(second).toEqual(first);
    expect(originCalls(exec)).toHaveLength(1);
    expect(exec.calls.filter((c) => c.file === "git")).toHaveLength(2); // the shallow check and HEAD, once
  });

  it("a file of another pull request or another head is not read, and is replaced", async () => {
    fake = await startFakeGithub({ pullFacts: { 7: { title: "fix: x", labels: [], closes: [] } } });
    const old = sampleOriginReport();
    old.fix.head = "e".repeat(40);
    writeFileSync(file(), JSON.stringify(old));
    const exec = fakeExec();
    const found = await detectOrigin(env(), deps(exec));
    expect(found?.report?.fix.head).toBe(HEAD);
    expect(originCalls(exec)).toHaveLength(1);
    expect(JSON.parse(readFileSync(file(), "utf8")).fix.head).toBe(HEAD);
    // An unreadable file is no report either.
    writeFileSync(file(), "{");
    expect(await detectOrigin(env(), deps(fakeExec()))).not.toBeNull();
  });

  it("an old file is removed when the pull request is not a fix or the CLI fails", async () => {
    fake = await startFakeGithub({ pullFacts: { 7: { title: "Add", labels: [], closes: [] } } });
    writeFileSync(file(), JSON.stringify(sampleOriginReport()));
    expect(await detectOrigin(env(), deps(fakeExec(), { event: event({ title: "Add" }) }))).toBeNull();
    expect(existsSync(file())).toBe(false);
    await fake.close();
    fake = await startFakeGithub({ pullFacts: { 7: { title: "fix: x", labels: [], closes: [] } } });
    writeFileSync(file(), JSON.stringify(sampleOriginReport()));
    // a report of this pull request's other head
    const exec = fakeExec({ origin: { code: 2, stdout: "", stderr: "usage" } });
    const stale = sampleOriginReport();
    stale.fix.head = "f".repeat(40);
    writeFileSync(file(), JSON.stringify(stale));
    expect(await detectOrigin(env(), deps(exec))).toBeNull();
    expect(existsSync(file())).toBe(false);
  });

  it("without RUNNER_TEMP the report is returned and no file is written", async () => {
    fake = await startFakeGithub({ pullFacts: { 7: { title: "fix: x", labels: [], closes: [] } } });
    const e = env();
    delete e.RUNNER_TEMP;
    expect((await detectOrigin(e, deps(fakeExec())))?.report).not.toBeNull();
    expect(originFilePath(e)).toBeUndefined();
    expect(existsSync(file())).toBe(false);
  });

  it("an unwritable file location is one plain line, and the report is still returned", async () => {
    fake = await startFakeGithub({ pullFacts: { 7: { title: "fix: x", labels: [], closes: [] } } });
    const logs: string[] = [];
    const found = await detectOrigin(env({ RUNNER_TEMP: join(dir, "missing") }), deps(fakeExec(), {}, logs));
    expect(found?.report).not.toBeNull();
    expect(logs).toHaveLength(1);
    expect(logs[0]).toContain("not left for later steps");
  });

  describe("an untrusted title", () => {
    const titles = [
      "fix: x; rm -rf /",
      "fix: $(touch /tmp/pwned) `id` && echo",
      "--help",
      "-x fix: nothing",
      "fix: line one\nline two\r\n::error::forged",
      `fix: ${"é".repeat(500)}`,
      "fix: nul\u0000byte",
    ];
    for (const title of titles) {
      it(`is one argument of the child, never part of a command line: ${JSON.stringify(title.slice(0, 24))}`, async () => {
        fake = await startFakeGithub({ pullFacts: { 7: { title, labels: ["bug"], closes: [] } } });
        const exec = fakeExec();
        await detectOrigin(env(), deps(exec, { event: event({ title }) }));
        const call = originCalls(exec)[0];
        expect(call?.file).toBe("codeplumb");
        const titleArgs = (call?.args ?? []).filter((a) => a.startsWith("--title"));
        expect(titleArgs).toHaveLength(1);
        const value = (titleArgs[0] ?? "").slice("--title=".length);
        expect(value).not.toMatch(/[\n\r\0]/);
        expect([...value].length).toBeLessThanOrEqual(200);
        // The other arguments are the fixed ones, whatever the title says.
        expect((call?.args ?? []).filter((a) => !a.startsWith("--title")).slice(0, 7)).toEqual([
          "origin",
          "--pr",
          "7",
          "--base",
          BASE,
          "--head",
          HEAD,
        ]);
      });
    }

    it("is left out when nothing is left of it, and a forged log line cannot start a workflow command", async () => {
      fake = await startFakeGithub({ pullFacts: { 7: { title: "", labels: ["bug"], closes: [] } } });
      const exec = fakeExec({ origin: { code: 1, stdout: "", stderr: "x\n::error::forged\n" } });
      const logs: string[] = [];
      await detectOrigin(env(), deps(exec, { event: event({ title: "\u200b\u0000" }) }, logs));
      expect(originCalls(exec)[0]?.args.some((a) => a.startsWith("--title"))).toBe(false);
      expect(logs).toHaveLength(1);
      expect(logs[0]?.split("\n")).toHaveLength(1);
      expect(logs[0]?.startsWith("::warning title=CodePlumb::")).toBe(true);
    });
  });
});

describe("in a run", () => {
  const originRuns = (e: Fake["exec"]) => e.calls.filter((c) => c.args[0] === "origin");
  const LOCK = "{}";
  /** A stand-in for the installed CLI for a whole run: canned review and duplicates, and the origin report. */
  function runExec(origin: Partial<ExecResult> = {}): Fake["exec"] {
    const calls: Fake["exec"]["calls"] = [];
    const exec: Exec = async (f, args, _cwd, childEnv, timeout) => {
      calls.push({ file: f, args, env: childEnv, ...(timeout === undefined ? {} : { timeout }) });
      if (f === "git") {
        if (args[0] === "rev-list") return { code: 0, stdout: `${MERGE} ${BASE} ${HEAD}\n`, stderr: "" };
        if (args[0] === "rev-parse") return { code: 0, stdout: "false\n", stderr: "" };
        return { code: 128, stdout: LOCK, stderr: "" };
      }
      if (args[0] === "origin")
        return { code: 0, stdout: `${JSON.stringify(sampleOriginReport())}\n`, stderr: "", ...origin };
      if (args[0] === "review") return { code: 0, stdout: JSON.stringify(sampleReview()), stderr: "" };
      if (args[0] === "duplicates")
        return { code: 0, stdout: JSON.stringify(sampleDuplicates()), stderr: "" };
      return { code: 1, stdout: "", stderr: "not linked to a team\n" };
    };
    return Object.assign(exec, { calls });
  }

  function runEnv(title: string, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
    const eventPath = join(dir, "event.json");
    writeFileSync(eventPath, JSON.stringify(event({ title })));
    return {
      ...env(extra),
      CODEPLUMB_BIN: "codeplumb",
      GITHUB_EVENT_PATH: eventPath,
      GITHUB_STEP_SUMMARY: join(dir, "summary.md"),
      GITHUB_OUTPUT: join(dir, "output.txt"),
    };
  }

  const runDeps = (exec: Exec, logs: string[] = []) => ({
    exec,
    log: (l: string) => logs.push(l),
    sleep: async () => undefined,
  });

  it("a fix gets the section once, and the second run updates the same comment", async () => {
    fake = await startFakeGithub({ pullFacts: { 7: { title: "fix: x", labels: ["bug"], closes: [] } } });
    const exec = runExec();
    const first = await run(runEnv("fix: keep underscores in slugs"), runDeps(exec));
    const second = await run(runEnv("fix: keep underscores in slugs"), runDeps(exec));
    expect([first.comment, second.comment]).toEqual(["created", "updated"]);
    expect(fake.comments).toHaveLength(1);
    const body = fake.comments[0]?.body ?? "";
    expect(body.match(/Possible causes of this bug/g)).toHaveLength(1);
    expect(body).toContain("This looks like a fix (bug label, title).");
    expect(body).toContain(
      "1. #40 Add the slug cache (merged 2026-03-04): last wrote 75% of the fixed lines; edited the fixed function",
    );
    // The CLI ran once for the two runs: the second read the file.
    expect(originRuns(exec)).toHaveLength(1);
    expect(existsSync(file())).toBe(true);
  });

  it("a pull request that is not a fix gets the same comment as before, byte for byte", async () => {
    fake = await startFakeGithub({ pullFacts: { 7: { title: "Add", labels: [], closes: [] } } });
    const exec = runExec();
    const logs: string[] = [];
    const withStep = await run(runEnv("Add"), runDeps(exec, logs));
    const without = await run(runEnv("Add", { GITHUB_EVENT_NAME: "" }), runDeps(runExec()));
    expect(withStep.body).toBe(without.body);
    expect(withStep.body).not.toContain("Possible causes");
    expect(originRuns(exec)).toEqual([]);
    expect(logs.some((l) => l.includes("possible causes"))).toBe(false);
  });

  it("makes only GitHub calls that the permissions table lists", async () => {
    fake = await startFakeGithub({ pullFacts: { 7: { title: "fix: x", labels: ["bug"], closes: [] } } });
    await run(runEnv("fix: x"), runDeps(runExec()));
    expect(fake.calls.some((c) => c.path === "/graphql")).toBe(true);
    for (const c of fake.calls)
      expect(endpointFor("comment", c.method, c.path), `${c.method} ${c.path}`).toBeDefined();
  });

  it("origin off leaves the section out and makes no lookup", async () => {
    fake = await startFakeGithub({ pullFacts: { 7: { title: "fix: x", labels: ["bug"], closes: [] } } });
    const r = await run(runEnv("fix: x", { CODEPLUMB_ORIGIN: "off" }), runDeps(runExec()));
    expect(r.body).not.toContain("Possible causes");
    expect(fake.graphql).toEqual([]);
  });

  it("a shallow checkout gets the one-line note in the section", async () => {
    fake = await startFakeGithub({ pullFacts: { 7: { title: "fix: x", labels: [], closes: [] } } });
    const exec = runExec({
      code: 1,
      stdout: "",
      stderr: "codeplumb: bug origin needs the full git history: run git fetch\n",
    });
    const r = await run(runEnv("fix: x"), runDeps(exec));
    expect(r.body).toContain(
      "Possible causes could not be computed: this checkout is shallow. Set fetch-depth: 0 on the checkout step.",
    );
    expect(r.comment).toBe("created");
  });

  it("a failing origin step leaves the section out and changes neither the outputs nor the result", async () => {
    fake = await startFakeGithub({ pullFacts: { 7: { title: "fix: x", labels: [], closes: [] } } });
    const logs: string[] = [];
    const failed = await run(
      runEnv("fix: x"),
      runDeps(runExec({ code: 1, stdout: "", stderr: "git failed" }), logs),
    );
    expect(failed.body).not.toContain("Possible causes");
    expect(failed.comment).toBe("created");
    expect(failed.boundaryCheck).toBe("off");
    expect(logs.filter((l) => l.includes("Possible causes of the bug are not shown"))).toHaveLength(1);
    expect(readFileSync(join(dir, "output.txt"), "utf8")).toBe(
      `comment=created\ncomment-url=${failed.url}\n`,
    );
    // A lookup that is refused is the same.
    await fake.close();
    fake = await startFakeGithub({ refuseGraphql: 403 });
    const refused = await run(runEnv("fix: x"), runDeps(runExec()));
    expect(refused.body).not.toContain("Possible causes");
    expect(refused.comment).toBe("created");
  });

  it("a fork's pull request still gets the section", async () => {
    fake = await startFakeGithub({ pullFacts: { 7: { title: "fix: x", labels: [], closes: [] } } });
    const e = runEnv("fix: x");
    const forked = event({ title: "fix: x" });
    (forked.pull_request.head as { repo: { full_name: string } }).repo.full_name = "someone/repo";
    writeFileSync(e.GITHUB_EVENT_PATH as string, JSON.stringify(forked));
    const r = await run(e, runDeps(runExec()));
    expect(r.body).toContain("Possible causes of this bug");
    expect(r.comment).toBe("summary");
  });

  it("mode check makes no lookup", async () => {
    fake = await startFakeGithub({ pullFacts: { 7: { title: "fix: x", labels: ["bug"], closes: [] } } });
    const r = await run(runEnv("fix: x", { CODEPLUMB_MODE: "check" }), runDeps(runExec()));
    expect(r.body).not.toContain("Possible causes");
    expect(fake.graphql).toEqual([]);
  });
});

describe("readReport", () => {
  it("reads a report file of this pull request and head, and refuses a pipe, a directory or another head", () => {
    const report = sampleOriginReport();
    const { pr, head } = report.fix as { pr: number; head: string };
    writeFileSync(file(), JSON.stringify(report));
    expect(readReport(file(), pr, head)?.fix.pr).toBe(pr);
    expect(readReport(file(), pr + 1, head)).toBeNull();
    expect(readReport(file(), pr, "c".repeat(40))).toBeNull();
    rmSync(file());
    execFileSync("mkfifo", [file()]);
    expect(readReport(file(), pr, head)).toBeNull();
    rmSync(file());
    mkdirSync(file());
    expect(readReport(file(), pr, head)).toBeNull();
    expect(readReport("/dev/zero", pr, head)).toBeNull();
    expect(readReport(undefined, pr, head)).toBeNull();
  });
});
