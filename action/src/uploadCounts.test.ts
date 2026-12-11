// The upload step hands the gate's report to `codeplumb upload` as `--counts` for the events that upload a pull
// request's change set, when the gate step left the file.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runUpload, type UploadExec } from "./upload.js";

const BASE = "a".repeat(40);
const HEAD = "b".repeat(40);
const OPENED = ["upload", "--pr", "7", "--base", BASE, "--head", HEAD];

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** A RUNNER_TEMP, with the gate step's report when `file` is true. */
function runnerTemp(file: boolean): string {
  const dir = mkdtempSync(join(tmpdir(), "codeplumb-upload-counts-"));
  dirs.push(dir);
  if (file) {
    mkdirSync(join(dir, "codeplumb"));
    writeFileSync(join(dir, "codeplumb", "check.json"), "{}\n");
  }
  return dir;
}

function env(extra: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return {
    CODEPLUMB_HOME: "/codeplumb",
    CODEPLUMB_SERVER: "https://team.example.test",
    CODEPLUMB_ORG: "acme",
    CODEPLUMB_TOKEN: "gct_counts-3c9e",
    GITHUB_REPOSITORY: "acme/repo",
    CODEPLUMB_EVENT: "pull_request",
    CODEPLUMB_PR: "7",
    CODEPLUMB_PR_BASE_SHA: BASE,
    CODEPLUMB_PR_HEAD_SHA: HEAD,
    CODEPLUMB_PR_OWNER: "octocat",
    CODEPLUMB_PR_TITLE: "Fix the slug",
    CODEPLUMB_PR_HEAD_REF: "feat/slug",
    CODEPLUMB_PR_BASE_BRANCH: "main",
    CODEPLUMB_PR_CREATED_AT: "2026-01-01T00:00:00Z",
    CODEPLUMB_HEAD_REPO: "acme/repo",
    CODEPLUMB_EVENT_ACTION: "synchronize",
    ...extra,
  };
}

async function argsOf(e: NodeJS.ProcessEnv): Promise<string[] | undefined> {
  let args: string[] | undefined;
  const exec: UploadExec = async (_file, a) => {
    args = a;
    return { code: 0, stdout: "", stderr: "" };
  };
  await runUpload(e, { exec, log: () => undefined, cwd: "/work" });
  return args;
}

describe("runUpload: the gate's report", () => {
  it("passes --counts with the path under RUNNER_TEMP when the file exists", async () => {
    const dir = runnerTemp(true);
    for (const action of ["opened", "synchronize", "reopened"]) {
      expect(await argsOf(env({ RUNNER_TEMP: dir, CODEPLUMB_EVENT_ACTION: action }))).toEqual([
        ...OPENED,
        "--counts",
        join(dir, "codeplumb", "check.json"),
      ]);
    }
  });

  it("passes nothing when the file does not exist, RUNNER_TEMP is empty or it is not set", async () => {
    for (const e of [{ RUNNER_TEMP: runnerTemp(false) }, { RUNNER_TEMP: "" }, {}]) {
      expect(await argsOf(env(e))).toEqual(OPENED);
    }
  });

  it("passes it to no other upload: not a close, not the main graph, not a fork", async () => {
    const dir = runnerTemp(true);
    expect(await argsOf(env({ RUNNER_TEMP: dir, CODEPLUMB_EVENT_ACTION: "closed" }))).toEqual([
      "upload",
      "--pr",
      "7",
      "--head",
      HEAD,
      "--close",
    ]);
    const push = {
      RUNNER_TEMP: dir,
      CODEPLUMB_EVENT: "push",
      CODEPLUMB_REF_NAME: "main",
      CODEPLUMB_DEFAULT_BRANCH: "main",
      GITHUB_REF: "refs/heads/main",
    };
    expect(await argsOf(env(push))).toEqual(["upload", "--force-main"]);
    expect(await argsOf(env({ RUNNER_TEMP: dir, CODEPLUMB_HEAD_REPO: "evil/repo" }))).toBeUndefined();
  });
});
