// `codeplumb upload --pr ... --counts <file>`: the gate's counts ride with the change set as one `q` record, only to a
// server that takes them, and a file that cannot be used costs the counts and never the upload.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  buildCiCounts,
  type CodePlumbPaths,
  indexRepo,
  resetTeamProtocolCache,
  resolvePaths,
} from "@codeplumb/core";
import { decodePart, FIELD_SINCE } from "@codeplumb/protocol";
import { type FakeServer, startFakeServer } from "@codeplumb/protocol/testing";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { runUpload, type UploadOptions } from "./upload.js";

/** One below the protocol version that introduced drift counts (`FIELD_SINCE.drift_counts`): an older server. */
const BELOW_COUNTS = (FIELD_SINCE.drift_counts ?? 1) - 1;

interface UploadFixture {
  dir: string;
  git: (args: string[]) => string;
  cleanup(): Promise<void>;
}
const helperPath = "../../../core/test/helpers/upload-fixture.js";
const { materializeUploadFixture } = (await import(/* @vite-ignore */ helperPath)) as {
  materializeUploadFixture: (
    name: string,
    opts: {
      dirName: string;
      origin?: string;
      branch?: string;
      edit?: { file: string; from: string; to: string };
    },
  ) => Promise<UploadFixture>;
};

const REPO = "fixture/pnpm-turbo";
const PR_ID = `cs:pr:${REPO}#1`;
const CI_TOKEN = "gct_ci-counts-5d1a";
const here = dirname(fileURLToPath(import.meta.url));
const SAMPLE = join(here, "testdata/check-report.json");
/** The clock of these runs: December 2026. */
const NOW = Date.UTC(2026, 11, 11, 12);

let fx: UploadFixture;
let data: string;
let paths: CodePlumbPaths;
let fake: FakeServer;

beforeAll(async () => {
  fx = await materializeUploadFixture("pnpm-turbo", {
    dirName: "pnpm-turbo",
    origin: "https://github.com/fixture/pnpm-turbo.git",
    branch: "feat/slug-edit",
    edit: {
      file: "packages/utils/src/slug.ts",
      from: 'dashed.replace(/[^a-z0-9-]/g, "")',
      to: 'dashed.replace(/[^a-z0-9_-]/g, "")',
    },
  });
  data = mkdtempSync(join(tmpdir(), "codeplumb-upload-counts-"));
  paths = resolvePaths(fx.dir, { HOME: join(data, "home"), CLAUDE_PLUGIN_DATA: data });
  await indexRepo(paths, { layer: "main" });
  fx.git(["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"]);
}, 60_000);
afterAll(async () => {
  rmSync(data, { recursive: true, force: true });
  await fx.cleanup();
});
beforeEach(async () => {
  resetTeamProtocolCache();
  fake = await startFakeServer({ tokens: [CI_TOKEN], repo: REPO });
});
afterEach(async () => {
  await fake.close();
});

interface Run {
  code: number;
  out: string;
  err: string;
  bodies: string[];
  raws: Uint8Array[];
}

// The fixture uploads a pull request from a checkout of `main`, where moved routes are not looked for.
const NOT_AT_HEAD =
  "routes moved from another file were not looked for: the checkout is not the head of the change";
async function upload(opts: UploadOptions): Promise<Run> {
  const run: Run = { code: 0, out: "", err: "", bodies: [], raws: [] };
  run.code = await runUpload(
    {
      paths,
      env: {
        CODEPLUMB_CREDENTIALS_FILE: join(data, "no-credentials.json"),
        CODEPLUMB_SERVER: fake.url,
        CODEPLUMB_ORG: "acme",
        CODEPLUMB_TOKEN: CI_TOKEN,
      },
      out: (t) => {
        run.out += t;
      },
      err: (t) => {
        run.err += t;
      },
      now: () => NOW,
      sleep: async () => undefined,
      fetch: async (input, init) => {
        const body = init?.body;
        if (typeof body === "string") run.bodies.push(body);
        if (body instanceof Uint8Array) run.raws.push(body);
        return fetch(input, init);
      },
    },
    opts,
  );
  run.err = run.err.replace(`${NOT_AT_HEAD}\n`, "");
  return run;
}

const PR: UploadOptions = {
  pr: "1",
  base: "main",
  head: "feat/slug-edit",
  owner: "maya",
  headRef: "feat/slug-edit",
  baseBranch: "main",
  title: "Allow underscores in slugs",
};

const beginOf = (run: Run) =>
  JSON.parse(run.bodies.find((b) => b.includes('"kind":"change_set"')) ?? "{}") as {
    counts: Record<string, number>;
  };
const recordsOf = (run: Run) => run.raws.flatMap((raw) => decodePart(raw, undefined, "change_set"));

/** What the sample report counts to, written out by hand (no rules.json at the base, so no groups). */
const EXPECTED = buildCiCounts({
  month: "2026-12",
  findings: [
    { check: "boundary", group: null, status: "blocking" },
    { check: "duplicate", group: null, status: "warning" },
    { check: "duplicate", group: null, status: "warning" },
    { check: "suppression", group: null, status: "waived" },
  ],
  existing: { cycles: 2, duplicates: 1 },
});

describe("codeplumb upload --pr --counts", () => {
  it("stores the gate's counts of the sample with the change set, and sends counts.drift_counts 1", async () => {
    const run = await upload({ ...PR, counts: SAMPLE });
    expect(run).toMatchObject({ code: 0, err: "" });
    expect(beginOf(run).counts.drift_counts).toBe(1);
    expect(fake.state.changeSets.get(PR_ID)?.drift_counts).toEqual(EXPECTED);
    const q = recordsOf(run).filter((r) => r.t === "q");
    expect(q).toHaveLength(1);
    expect(recordsOf(run).at(-1)?.t).toBe("q");
  });

  it("sends no q record and no count to a server below the counts version, and says why", async () => {
    await fake.close();
    fake = await startFakeServer({ tokens: [CI_TOKEN], repo: REPO, protocolMax: BELOW_COUNTS });
    const run = await upload({ ...PR, counts: SAMPLE });
    expect(run.code).toBe(0);
    expect(run.err).toContain(`drift_counts: not sent (server protocol ${BELOW_COUNTS})\n`);
    expect(beginOf(run).counts).not.toHaveProperty("drift_counts");
    expect(recordsOf(run).some((r) => r.t === "q")).toBe(false);
    expect(fake.state.changeSets.get(PR_ID)?.drift_counts).toBeUndefined();
  });

  it("uploads without a q record when the file is missing, and prints the reason", async () => {
    const run = await upload({ ...PR, counts: join(data, "missing.json") });
    expect(run.code).toBe(0);
    expect(run.err).toBe("drift_counts: not sent (the report file is missing or unreadable)\n");
    expect(recordsOf(run).some((r) => r.t === "q")).toBe(false);
    expect(fake.state.changeSets.has(PR_ID)).toBe(true);
  });

  it("uploads without a q record when the file is not JSON or reports a failed gate", async () => {
    const bad = join(data, "bad.json");
    writeFileSync(bad, "not json");
    const a = await upload({ ...PR, counts: bad });
    expect(a.code).toBe(0);
    expect(a.err).toBe("drift_counts: not sent (the report file is not JSON)\n");
    const failed = join(data, "failed.json");
    writeFileSync(
      failed,
      JSON.stringify({ failed: "boom", base: null, policy: null, files: [], findings: [] }),
    );
    const b = await upload({ ...PR, counts: failed });
    expect(b.code).toBe(0);
    expect(b.err).toBe("drift_counts: not sent (the gate failed)\n");
    expect(recordsOf(b).some((r) => r.t === "q")).toBe(false);
  });

  it("exits 2 for --counts with --close, and for --counts without --pr", async () => {
    const closed = await upload({ ...PR, close: true, counts: SAMPLE });
    expect(closed.code).toBe(2);
    expect(closed.err).toContain("--counts only applies to a --pr upload");
    const main = await upload({ counts: SAMPLE });
    expect(main.code).toBe(2);
    expect(closed.bodies).toEqual([]);
  });

  it("the dry run says the row count on stderr and keeps stdout to what would be sent", async () => {
    const run = await upload({ ...PR, counts: SAMPLE, dryRun: true, summary: true });
    expect(run.code).toBe(0);
    expect(run.err).toContain(`drift_counts: ${EXPECTED.rows.length} rows (month 2026-12)\n`);
    expect(run.out).not.toContain("drift_counts:");
    const plain = await upload({ ...PR, dryRun: true, summary: true });
    expect(plain.err).not.toContain("drift_counts");
  });
});
