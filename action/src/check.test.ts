import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ERROR_LINES_MAX, escapeCommand, escapeProperty, gateExitCode, runGate } from "./check.js";
import type { Exec } from "./run.js";
import { type FakeGithub, startFakeGithub } from "./testkit.js";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "codeplumb-gate-test-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const BASE = "a".repeat(40);
const HEAD = "b".repeat(40);

const finding = (over: Record<string, unknown> = {}) => ({
  rule: "codeplumb/boundary",
  check: "boundary",
  path: "src/orders/invoice.ts",
  line: 3,
  message: "Orders must not use Catalog",
  key: "k1",
  level: "error",
  status: "new",
  ...over,
});
const report = (over: Record<string, unknown> = {}) => ({
  base: BASE,
  policy: BASE,
  files: ["src/orders/invoice.ts"],
  blocking: 0,
  existing: 0,
  existingBy: { cycles: 0, duplicates: 0 },
  waived: 0,
  findings: [],
  ...over,
});

interface Call {
  file: string;
  args: string[];
  env: NodeJS.ProcessEnv | undefined;
}
/** A stand-in CLI: `check` answers as given, `team boundaries` as given (default: not linked). */
function stub(
  check: { code: number; stdout: string; stderr?: string },
  team?: { code: number; stdout: string; stderr?: string },
): Exec & { calls: Call[] } {
  const calls: Call[] = [];
  const exec: Exec = async (file, args, _cwd, env) => {
    calls.push({ file, args, env });
    const a = args[0] === "team" ? team : check;
    if (a === undefined) return { code: 1, stdout: "", stderr: "not linked to a team\n" };
    return { code: a.code, stdout: a.stdout, stderr: a.stderr ?? "" };
  };
  return Object.assign(exec, { calls });
}
const ok = (r: unknown, code = 0) => ({ code, stdout: `${JSON.stringify(r, null, 2)}\n` });

function env(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const eventPath = join(dir, "event.json");
  writeFileSync(
    eventPath,
    JSON.stringify({
      number: 7,
      pull_request: {
        number: 7,
        base: { sha: BASE, repo: { full_name: "octo/repo" } },
        head: { sha: HEAD, repo: { full_name: "octo/repo" } },
      },
    }),
  );
  return {
    CODEPLUMB_BIN: "codeplumb",
    GITHUB_EVENT_PATH: eventPath,
    GITHUB_OUTPUT: join(dir, "output.txt"),
    RUNNER_TEMP: join(dir, "temp"),
    ...extra,
  };
}
const gateJson = () => JSON.parse(readFileSync(join(dir, "temp/codeplumb/gate.json"), "utf8"));
const output = (): string => {
  try {
    return readFileSync(join(dir, "output.txt"), "utf8");
  } catch {
    return "";
  }
};
async function go(exec: Exec, extra: Record<string, string> = {}) {
  const logs: string[] = [];
  const fetchSpy = vi.fn();
  const r = await runGate(env(extra), { exec, log: (l) => logs.push(l), fetch: fetchSpy as never });
  return { r, logs, fetchSpy };
}

const TEAM = {
  CODEPLUMB_TEAM_SERVER: "https://team.example.test",
  CODEPLUMB_TEAM_ORG: "acme",
  CODEPLUMB_TEAM_TOKEN: "gct_secret",
};
const crossing = (over: Record<string, unknown> = {}) => ({
  kind: "crossing",
  srcName: "totalDue",
  srcPath: "src/orders/invoice.ts",
  srcLine: 3,
  srcGroup: "Orders",
  dstName: "formatPrice",
  dstPath: "src/catalog/price.ts",
  dstLine: 1,
  dstGroup: "Catalog",
  team: true,
  ...over,
});

describe("runGate", () => {
  it("is a success with no findings: exit 0, title No findings", async () => {
    const exec = stub(ok(report()));
    const { r, logs } = await go(exec);
    expect(r).toMatchObject({ conclusion: "success", title: "No findings", blocking: 0, warnings: 0 });
    expect(gateExitCode(r)).toBe(0);
    // the policy is the base commit's, and the head is never passed
    expect(exec.calls[0]).toEqual({
      file: "codeplumb",
      args: ["check", "--base", BASE, "--policy-from", BASE, "--json"],
      env: expect.any(Object),
    });
    expect(logs).toContain("codeplumb-action: gate success: 0 blocking, 0 warnings");
    expect(output()).toBe("gate-conclusion=success\n");
  });

  it("is a success with warnings only: exit 0, title with the count", async () => {
    const w = [finding({ level: "warning", key: "w1" }), finding({ level: "warning", key: "w2", line: 9 })];
    const { r } = await go(stub(ok(report({ findings: w }))));
    expect(r).toMatchObject({
      conclusion: "success",
      title: "No blocking findings (2 warnings)",
      warnings: 2,
    });
    expect(gateExitCode(r)).toBe(0);
  });

  it("fails on exit 1 with blocking findings, listed in path then line order, with the notes", async () => {
    const f = [
      finding({ path: "src/b.ts", line: 2 }),
      finding({ path: "src/a.ts", line: 9, key: "k2" }),
      finding({ path: "src/a.ts", line: 1, key: "k3" }),
      finding({
        check: "cycles",
        level: "warning",
        key: "w",
        note: "block not applied: python edge precision 0.9 is below 0.97",
      }),
      finding({
        check: "cycles",
        level: "warning",
        key: "w2",
        note: "block not applied: python edge precision 0.9 is below 0.97",
      }),
    ];
    const { r, logs } = await go(stub(ok(report({ blocking: 3, existing: 4, waived: 1, findings: f }), 1)));
    expect(r.conclusion).toBe("failure");
    expect(r.title).toBe("3 blocking finding(s)");
    expect(r).toMatchObject({
      blocking: 3,
      existing: 4,
      waived: 1,
      policy: BASE,
      blockingMore: 0,
      warnings: 2,
    });
    expect(r.blockingFindings.map((x) => `${x.path}:${x.line}`)).toEqual([
      "src/a.ts:1",
      "src/a.ts:9",
      "src/b.ts:2",
    ]);
    expect(r.notes).toEqual(["block not applied: python edge precision 0.9 is below 0.97"]);
    expect(gateExitCode(r)).toBe(1);
    expect(logs.filter((l) => l.startsWith("::error"))).toHaveLength(3);
    expect(output()).toBe("gate-conclusion=failure\n");
  });

  it("is neutral on exit 2, with the reason, and exits 0 after one warning", async () => {
    const { r, logs } = await go(stub({ code: 2, stdout: "", stderr: "codeplumb: unknown ref\n" }));
    expect(r.conclusion).toBe("neutral");
    expect(r.title).toBe("CodePlumb could not check this pull request");
    expect(r.reason).toContain("exit 2");
    expect(r.reason).toContain("unknown ref");
    expect(gateExitCode(r)).toBe(0);
    expect(
      logs.filter((l) => l.startsWith("::warning title=CodePlumb::the gate failed open: ")),
    ).toHaveLength(1);
    expect(output()).toBe("gate-conclusion=neutral\n");
  });

  it("is neutral when the JSON says failed", async () => {
    const { r } = await go(
      stub(
        ok({
          failed: "rules.json is unreadable",
          base: null,
          policy: null,
          files: [],
          blocking: 0,
          existing: 0,
          existingBy: { cycles: 0, duplicates: 0 },
          waived: 0,
          findings: [],
        }),
      ),
    );
    expect(r.conclusion).toBe("neutral");
    expect(r.reason).toBe("rules.json is unreadable");
    expect(gateExitCode(r)).toBe(0);
  });

  it("is neutral when the output is not JSON, and writes no check.json (an earlier one is removed)", async () => {
    mkdirSync(join(dir, "temp/codeplumb"), { recursive: true });
    writeFileSync(join(dir, "temp/codeplumb/check.json"), "{}");
    const { r } = await go(stub({ code: 0, stdout: "Segmentation noise" }));
    expect(r.conclusion).toBe("neutral");
    expect(r.reason).toBe("codeplumb check did not print JSON");
    expect(existsSync(join(dir, "temp/codeplumb/check.json"))).toBe(false);
    expect(existsSync(join(dir, "temp/codeplumb/gate.json"))).toBe(true);
  });

  it("is neutral when an earlier step failed and never runs the CLI", async () => {
    const exec = stub(ok(report()));
    const { r } = await go(exec, { CODEPLUMB_FAILURE: "codeplumb init failed (exit 1)" });
    expect(r.conclusion).toBe("neutral");
    expect(r.reason).toBe("codeplumb init failed (exit 1)");
    expect(exec.calls).toEqual([]);
  });

  it("drops a malformed finding and counts it in one log line", async () => {
    const f = [
      finding(),
      { rule: "x" },
      finding({ level: "fatal" }),
      finding({ status: "later" }),
      null,
      finding({ line: "3" }),
    ];
    const { r, logs } = await go(stub(ok(report({ blocking: 1, findings: f }), 1)));
    expect(r.blockingFindings).toHaveLength(1);
    expect(logs.filter((l) => l.includes("dropped"))).toEqual([
      "codeplumb-action: dropped 5 malformed finding(s)",
    ]);
  });

  it("reads a report without existingBy, and one with a malformed existingBy, as zeros", async () => {
    const { existingBy: _drop, ...bare } = report();
    const a = await go(stub(ok(bare)));
    expect(a.r.conclusion).toBe("success");
    const b = await go(stub(ok(report({ existingBy: { cycles: "x" } }))));
    expect(b.r.conclusion).toBe("success");
    // a report without its counts is not a report
    const c = await go(stub(ok({ policy: BASE, findings: [] })));
    expect(c.r.conclusion).toBe("neutral");
  });

  it("makes team crossings blocking with server mode check and warnings with warn, and never counts one twice", async () => {
    const teamAnswer = (mode: string) =>
      ok({
        boundary_mode: mode,
        crossings: [crossing(), crossing({ srcPath: "src/x.ts", srcLine: 4, srcName: "x" })],
      });
    const blocked = await go(stub(ok(report()), teamAnswer("check")), TEAM);
    expect(blocked.r.conclusion).toBe("failure");
    expect(blocked.r.blocking).toBe(2);
    expect(gateExitCode(blocked.r)).toBe(1);
    expect(blocked.r.blockingFindings[0]).toMatchObject({
      check: "team-boundary",
      path: "src/orders/invoice.ts",
      line: 3,
    });
    // the workflow can turn it off
    const off = await go(stub(ok(report()), teamAnswer("check")), {
      ...TEAM,
      CODEPLUMB_TEAM_BOUNDARY_CHECK: "off",
    });
    expect(off.r).toMatchObject({ conclusion: "success", warnings: 2 });
    const warned = await go(stub(ok(report()), teamAnswer("warn")), TEAM);
    expect(warned.r).toMatchObject({
      conclusion: "success",
      title: "No blocking findings (2 warnings)",
      blocking: 0,
    });
    // a crossing the CLI already reports at the same path and line is not added again
    const same = finding({ path: "src/orders/invoice.ts", line: 3 });
    const dup = await go(stub(ok(report({ blocking: 1, findings: [same] }), 1), teamAnswer("check")), TEAM);
    expect(dup.r.blocking).toBe(2);
    expect(dup.r.blockingFindings.map((x) => x.check).sort()).toEqual(["boundary", "team-boundary"]);
    // the team call runs with the team token as CODEPLUMB_TOKEN, and the check child never sees the team values
    const exec = stub(ok(report()), teamAnswer("warn"));
    await go(exec, TEAM);
    expect(exec.calls[0]?.env?.CODEPLUMB_TEAM_TOKEN).toBeUndefined();
    expect(exec.calls[1]?.env?.CODEPLUMB_TOKEN).toBe("gct_secret");
    // a fork gets no team call
    const forkExec = stub(ok(report()), teamAnswer("check"));
    await go(forkExec, { ...TEAM, CODEPLUMB_FORK: "true" });
    expect(forkExec.calls).toHaveLength(1);
  });

  it("never lets dedup drop a blocking team crossing, and records whether team boundaries were evaluated", async () => {
    const teamAnswer = ok({ boundary_mode: "check", crossings: [crossing()] });
    // the CLI reports the same place at warn level: the team crossing still blocks
    const warnSame = finding({ level: "warning", path: "src/orders/invoice.ts", line: 3 });
    const a = await go(stub(ok(report({ findings: [warnSame] })), teamAnswer), TEAM);
    expect(a.r).toMatchObject({ conclusion: "failure", blocking: 1, teamChecked: true, teamBlocking: 1 });
    expect(gateJson()).toMatchObject({ teamChecked: true, teamBlocking: 1 });
    // the gate's own team call failed: nothing was evaluated, and gate.json says so
    const b = await go(stub(ok(report()), { code: 1, stdout: "", stderr: "boom" }), TEAM);
    expect(b.r.conclusion).toBe("success");
    expect(b.r.teamChecked).toBe(false);
    expect(b.logs.some((l) => l.includes("team boundaries unavailable"))).toBe(true);
    // server mode warn: not evaluated in check mode
    const c = await go(stub(ok(report()), ok({ boundary_mode: "warn", crossings: [crossing()] })), TEAM);
    expect(c.r.teamChecked).toBe(false);
  });

  it("prints at most 50 ::error lines for a failure", async () => {
    const many = Array.from({ length: 70 }, (_, i) =>
      finding({ path: `src/f${String(i).padStart(2, "0")}.ts`, key: `k${i}` }),
    );
    const { r, logs } = await go(stub(ok(report({ blocking: 70, findings: many }), 1)));
    expect(logs.filter((l) => l.startsWith("::error"))).toHaveLength(ERROR_LINES_MAX);
    expect(r.blockingFindings).toHaveLength(20);
    expect(r.blockingMore).toBe(50);
    expect(logs).toContain("codeplumb-action: and 20 more blocking finding(s)");
  });

  it("keeps a hostile path and a message with a line break on one escaped line", async () => {
    const hostile = finding({
      path: "src/a%0A::warning::x,y:z.ts",
      message: "first\nsecond ::warning::x 100%",
    });
    const { logs } = await go(stub(ok(report({ blocking: 1, findings: [hostile] }), 1)));
    const lines = logs.filter((l) => l.includes("::error"));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toBe(
      "::error file=src/a%250A%3A%3Awarning%3A%3Ax%2Cy%3Az.ts,line=3,title=codeplumb/boundary::first%0Asecond ::warning::x 100%25",
    );
    expect(lines[0]).not.toContain("\n");
    expect(logs.some((l) => l.startsWith("::warning"))).toBe(false);
    expect(escapeCommand("a\r\nb%")).toBe("a%0D%0Ab%25");
    expect(escapeProperty("a:b,c")).toBe("a%3Ab%2Cc");
  });

  it("in comment mode makes no GitHub call, writes check.json and gate.json, and exits 1 on a block", async () => {
    const raw = ok(report({ blocking: 1, findings: [finding()] }), 1);
    const { r, logs, fetchSpy } = await go(stub(raw), {
      CODEPLUMB_MODE: "comment",
      CODEPLUMB_TOKEN: "ghs_x",
    });
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(gateExitCode(r)).toBe(1);
    // check.json is the CLI's stdout as is
    expect(readFileSync(join(dir, "temp/codeplumb/check.json"), "utf8")).toBe(raw.stdout);
    expect(gateJson()).toEqual({
      conclusion: "failure",
      title: "1 blocking finding(s)",
      blocking: 1,
      warnings: 0,
      existing: 0,
      waived: 0,
      policy: BASE,
      blockingFindings: [
        { path: "src/orders/invoice.ts", line: 3, check: "boundary", message: "Orders must not use Catalog" },
      ],
      blockingMore: 0,
      notes: [],
      teamChecked: false,
      teamBlocking: 0,
    });
    expect(logs.some((l) => l.includes("check runs need a newer version"))).toBe(false);
  });

  it("in check and both mode writes the same files and output, and no longer logs the notice", async () => {
    for (const mode of ["check", "both"]) {
      rmSync(join(dir, "output.txt"), { force: true });
      // no token: no check run can be made, and the gate's own result is untouched
      const { r, logs, fetchSpy } = await go(stub(ok(report({ blocking: 1, findings: [finding()] }), 1)), {
        CODEPLUMB_MODE: mode,
      });
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(r.conclusion).toBe("failure");
      expect(gateJson().conclusion).toBe("failure");
      expect(existsSync(join(dir, "temp/codeplumb/check.json"))).toBe(true);
      expect(output()).toBe("gate-conclusion=failure\ncheck-run-url=\n");
      expect(logs.some((l) => l.includes("check runs need a newer version"))).toBe(false);
    }
  });
});

describe("check run", () => {
  const TOKEN = "ghs_unit";
  let github: FakeGithub | undefined;
  afterEach(async () => {
    await github?.close();
    github = undefined;
  });
  const HEAD_SHA = "c".repeat(40);

  async function goRun(exec: Exec, extra: Record<string, string> = {}, fake: { refuseChecks?: number } = {}) {
    github = await startFakeGithub({ token: TOKEN, ...fake });
    const logs: string[] = [];
    const e = env({
      GITHUB_API_URL: github.url,
      GITHUB_REPOSITORY: "octo/repo",
      CODEPLUMB_TOKEN: TOKEN,
      CODEPLUMB_HEAD_SHA: HEAD_SHA,
      GITHUB_STEP_SUMMARY: join(dir, "summary.md"),
      ...extra,
    });
    const r = await runGate(e, { exec, log: (l) => logs.push(l), sleep: async () => undefined });
    return { r, logs, github };
  }
  const summaryFile = (): string => {
    try {
      return readFileSync(join(dir, "summary.md"), "utf8");
    } catch {
      return "";
    }
  };
  const blocked = () => stub(ok(report({ blocking: 1, findings: [finding()] }), 1));

  it("creates one run on the head commit in check mode and writes check-run-url, and none in comment mode", async () => {
    const a = await goRun(blocked(), { CODEPLUMB_MODE: "check" });
    expect(gateExitCode(a.r)).toBe(1);
    expect(a.github.checkRuns).toHaveLength(1);
    const run = a.github.checkRuns[0];
    expect(run).toMatchObject({
      name: "CodePlumb",
      head_sha: HEAD_SHA,
      status: "completed",
      conclusion: "failure",
    });
    expect(run?.annotations).toEqual([
      {
        path: "src/orders/invoice.ts",
        start_line: 3,
        end_line: 3,
        annotation_level: "failure",
        title: "codeplumb/boundary",
        message: "Orders must not use Catalog",
      },
    ]);
    expect(a.github.calls.map((c) => `${c.method} ${c.path}`)).toEqual(["POST /repos/octo/repo/check-runs"]);
    expect(output()).toBe(`gate-conclusion=failure\ncheck-run-url=${run?.html_url}\n`);
    await a.github.close();
    rmSync(join(dir, "output.txt"), { force: true });

    const b = await goRun(blocked(), { CODEPLUMB_MODE: "comment" });
    expect(gateExitCode(b.r)).toBe(1);
    expect(b.github.calls).toHaveLength(0);
    expect(output()).toBe("gate-conclusion=failure\n");
    expect(b.logs.filter((l) => l.startsWith("::error"))).toHaveLength(1);
  });

  it("creates the run in both mode, still writes gate.json and prints no ::error line", async () => {
    const { r, logs, github: g } = await goRun(blocked(), { CODEPLUMB_MODE: "both" });
    expect(gateExitCode(r)).toBe(1);
    expect(g.checkRuns).toHaveLength(1);
    expect(gateJson().conclusion).toBe("failure");
    expect(logs.some((l) => l.startsWith("::error"))).toBe(false);
    expect(logs.some((l) => l.startsWith("::notice"))).toBe(false);
  });

  it("makes no run for a fork or a run without a pull request, and prints escaped workflow commands instead", async () => {
    const hostile = "src/a%0A::warning::x,b:c.ts";
    const findings = [
      finding({ path: hostile, message: "bad\n::error::injected %", line: 4 }),
      finding({ path: "src/w.ts", line: 9, level: "warning", message: "careful" }),
    ];
    const exec = () => stub(ok(report({ blocking: 1, findings }), 1));
    const fork = await goRun(exec(), { CODEPLUMB_MODE: "check", CODEPLUMB_FORK: "true" });
    expect(gateExitCode(fork.r)).toBe(1);
    expect(fork.github.calls).toHaveLength(0);
    expect(fork.logs).toContain(
      "::error file=src/a%250A%3A%3Awarning%3A%3Ax%2Cb%3Ac.ts,line=4,title=codeplumb/boundary::bad ::error::injected %25",
    );
    expect(fork.logs).toContain("::warning file=src/w.ts,line=9,title=codeplumb/boundary::careful");
    expect(fork.logs.filter((l) => l.startsWith("::notice"))).toEqual([
      "::notice title=CodePlumb::No check run created (pull request from a fork: its token cannot create check runs). The findings are in the job summary.",
    ]);
    expect(summaryFile()).toContain("## CodePlumb: 1 blocking, 1 warnings");
    expect(summaryFile()).toContain("`src/w.ts:9`");
    await fork.github.close();

    // no pull request: an event without one, with the base and head inputs set
    const eventPath = join(dir, "dispatch.json");
    writeFileSync(eventPath, "{}");
    rmSync(join(dir, "output.txt"), { force: true });
    const none = await goRun(exec(), {
      CODEPLUMB_MODE: "both",
      GITHUB_EVENT_PATH: eventPath,
      CODEPLUMB_BASE: BASE,
      CODEPLUMB_HEAD: HEAD,
      CODEPLUMB_PR: "",
    });
    expect(gateExitCode(none.r)).toBe(1);
    expect(none.github.calls).toHaveLength(0);
    expect(none.logs.some((l) => l.includes("this run is not for a pull request"))).toBe(true);
    expect(output()).toBe("gate-conclusion=failure\ncheck-run-url=\n");
  });

  it("logs the notice and keeps the exit code when the token is refused with 403", async () => {
    const { r, logs, github: g } = await goRun(blocked(), { CODEPLUMB_MODE: "check" }, { refuseChecks: 403 });
    expect(gateExitCode(r)).toBe(1);
    expect(g.checkRuns).toHaveLength(0);
    expect(g.calls.map((c) => c.status)).toEqual([403]);
    const notice = logs.find((l) => l.startsWith("::notice"));
    expect(notice).toContain("No check run created (the token cannot create check runs (HTTP 403");
    expect(notice).toContain(`add "checks: write" to the job's permissions`);
    expect(logs.some((l) => l.startsWith("::error file=src/orders/invoice.ts,line=3"))).toBe(true);
    expect(summaryFile()).toContain("### Blocking");
    expect(output()).toContain("check-run-url=\n");
  });

  it("makes no run without a token, logs the reason, and a warning-only gate still exits 0", async () => {
    const warn = stub(ok(report({ findings: [finding({ level: "warning" })] }), 0));
    const { r, logs, github: g } = await goRun(warn, { CODEPLUMB_MODE: "check", CODEPLUMB_TOKEN: "" });
    expect(gateExitCode(r)).toBe(0);
    expect(g.calls).toHaveLength(0);
    expect(logs.filter((l) => l.startsWith("::notice"))).toEqual([
      "::notice title=CodePlumb::No check run created (no github-token or repository to create a check run with). The findings are in the job summary.",
    ]);
    expect(logs.some((l) => l.startsWith("::warning file=src/orders/invoice.ts,line=3"))).toBe(true);
  });
});
