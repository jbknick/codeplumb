import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runGate } from "./check.js";
import {
  ENDPOINTS,
  endpointFor,
  grants,
  MODES,
  type Mode,
  PERMISSIONS,
  permissionsBlock,
  SCOPES,
} from "./permissions.js";
import { type Exec, run } from "./run.js";
import { sampleDuplicates, sampleReview } from "./sample.js";
import { type FakeGithub, startFakeGithub } from "./testkit.js";

const BASE = "a".repeat(40);
const HEAD = "b".repeat(40);
const actionDir = join(import.meta.dirname, "..");

let dir: string;
let fake: FakeGithub | undefined;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "codeplumb-permissions-test-"));
});
afterEach(async () => {
  await fake?.close();
  fake = undefined;
  rmSync(dir, { recursive: true, force: true });
});

/** A stand-in CLI: a gate with one warning, a review, duplicates, `git show` and the team call all answered. */
const exec: Exec = async (file, args) => {
  const a = args[0];
  // git: one file changed under .codeplumb/ and a CODEOWNERS at the base, so the approval reads the reviews
  if (file === "git") {
    if (args[0] === "diff") return { code: 0, stdout: ".codeplumb/waivers.json\0", stderr: "" };
    if (args[0] === "ls-tree") {
      const path = args[args.length - 1] ?? "";
      return { code: 0, stdout: path === ".github/CODEOWNERS" ? `${path}\0` : "", stderr: "" };
    }
    if (args[0] === "show" && args[1]?.endsWith(":.github/CODEOWNERS"))
      return { code: 0, stdout: "/.codeplumb/ @lead-ana\n", stderr: "" };
    return { code: 128, stdout: "", stderr: "fatal" };
  }
  if (a === "check") {
    const finding = {
      rule: "codeplumb/boundary",
      check: "boundary",
      path: "src/a.ts",
      line: 2,
      message: "Orders must not use Catalog",
      key: "k",
      level: "warning",
      status: "new",
    };
    const report = { policy: BASE, blocking: 0, existing: 0, waived: 0, findings: [finding] };
    return { code: 0, stdout: JSON.stringify(report), stderr: "" };
  }
  if (a === "review") return { code: 0, stdout: JSON.stringify(sampleReview()), stderr: "" };
  if (a === "duplicates") return { code: 0, stdout: JSON.stringify(sampleDuplicates()), stderr: "" };
  return { code: 1, stdout: "", stderr: "" };
};

function env(mode: Mode, api: FakeGithub): NodeJS.ProcessEnv {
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
    CODEPLUMB_MODE: mode,
    CODEPLUMB_TOKEN: "test-token",
    CODEPLUMB_HEAD_SHA: HEAD,
    GITHUB_API_URL: api.url,
    GITHUB_REPOSITORY: "octo/repo",
    GITHUB_EVENT_PATH: eventPath,
    GITHUB_OUTPUT: join(dir, "output.txt"),
    GITHUB_STEP_SUMMARY: join(dir, "summary.md"),
    RUNNER_TEMP: join(dir, "temp"),
  };
}
const deps = { exec, log: () => undefined, sleep: async () => undefined };
const requests = (api: FakeGithub): string[] => api.calls.map((c) => `${c.method} ${c.path}`);

describe("permissions", () => {
  it("no mode grants contents write", () => {
    for (const mode of MODES) expect(PERMISSIONS[mode].contents).toBe("read");
    for (const e of ENDPOINTS) expect(e.scope === "contents" && e.level === "write").toBe(false);
  });

  it("only the three scopes appear", () => {
    expect([...SCOPES]).toEqual(["contents", "checks", "pull-requests"]);
    for (const mode of MODES) {
      for (const scope of Object.keys(PERMISSIONS[mode])) expect(SCOPES).toContain(scope);
    }
    for (const e of ENDPOINTS) expect(SCOPES).toContain(e.scope);
  });

  it("check mode does not grant pull-requests write", () => {
    expect(PERMISSIONS.check["pull-requests"]).toBe("read");
    expect(PERMISSIONS.comment.checks).toBeUndefined();
  });

  it("each endpoint's permission is granted by every mode that uses it", () => {
    for (const e of ENDPOINTS) {
      expect(e.modes.length).toBeGreaterThan(0);
      for (const mode of e.modes) expect(grants(PERMISSIONS[mode][e.scope], e.level)).toBe(true);
    }
  });

  it("permissionsBlock lists the granted scopes in table order", () => {
    expect(permissionsBlock("comment")).toBe("permissions:\n  contents: read\n  pull-requests: write\n");
    expect(permissionsBlock("check")).toBe(
      "permissions:\n  contents: read\n  checks: write\n  pull-requests: read\n",
    );
    expect(permissionsBlock("both")).toBe(
      "permissions:\n  contents: read\n  checks: write\n  pull-requests: write\n",
    );
  });

  it("the README blocks equal permissionsBlock, and every permissions block in it is one of them", () => {
    const readme = readFileSync(join(actionDir, "README.md"), "utf8");
    const blocks = [...readme.matchAll(/^permissions:\n(?: {2}[a-z-]+: (?:read|write)\n)+/gm)].map(
      (m) => m[0],
    );
    const known = MODES.map((m) => permissionsBlock(m));
    for (const b of blocks) expect(known).toContain(b);
    for (const k of known) expect(blocks).toContain(k);
    // the "Add it" example is the default mode's block
    const addIt = readme.slice(readme.indexOf("## Add it"), readme.indexOf("## Permissions"));
    expect(addIt).toContain(permissionsBlock("comment"));
  });

  it("makes no GitHub call outside ENDPOINTS in check mode (runGate)", async () => {
    fake = await startFakeGithub({ token: "test-token" });
    await runGate(env("check", fake), deps);
    expect(requests(fake)).toEqual([
      "GET /repos/octo/repo/pulls/7/reviews",
      "POST /repos/octo/repo/check-runs",
    ]);
    for (const c of fake.calls) expect(endpointFor("check", c.method, c.path)).toBeDefined();
  });

  it("makes no GitHub call outside ENDPOINTS in comment and both mode (run and runGate)", async () => {
    for (const mode of ["comment", "both"] as const) {
      fake = await startFakeGithub({ token: "test-token" });
      await runGate(env(mode, fake), deps);
      await run(env(mode, fake), deps);
      expect(fake.calls.length).toBeGreaterThan(0);
      for (const c of fake.calls) {
        expect(endpointFor(mode, c.method, c.path), `${mode}: ${c.method} ${c.path}`).toBeDefined();
      }
      const made = requests(fake);
      expect(made).toContain("GET /repos/octo/repo/pulls/7/reviews");
      expect(made.some((r) => r.includes("/issues/"))).toBe(true);
      expect(made.some((r) => r.includes("/check-runs"))).toBe(mode === "both");
      if (process.env.CODEPLUMB_SHOW_REQUESTS === "1") process.stdout.write(`${mode}: ${made.join(" | ")}\n`);
      await fake.close();
      fake = undefined;
    }
  });
});
