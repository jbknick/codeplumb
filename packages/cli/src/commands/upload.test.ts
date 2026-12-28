import { spawn } from "node:child_process";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";
import {
  buildMainSnapshot,
  type CodePlumbPaths,
  dumpGraph,
  healthOfCheckout,
  indexRepo,
  openStore,
  resetTeamProtocolCache,
  resolvePaths,
  type Store,
  snapshotRecords,
  storeDescriptions,
  summarisePayload,
  writeCredential,
} from "@codeplumb/core";
import {
  assertNoSource,
  decodePart,
  FIELD_SINCE,
  PROTOCOL_VERSION,
  splitIntoParts,
} from "@codeplumb/protocol";
import { type FakeServer, startFakeServer } from "@codeplumb/protocol/testing";
import { build } from "tsup";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { buildUploadParts, runUpload, serialiseBody, type UploadOptions } from "./upload.js";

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
const CI_TOKEN = "gct_ci-7c1e5b9a";
const USER_TOKEN = "tok-user-4d2f8e";
const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, "../../../..");

let fx: UploadFixture;
let data: string;
let paths: CodePlumbPaths;
let store: Store;
let headSha: string;
let prHeadSha: string;
let fake: FakeServer;
const printed: string[] = [];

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
  data = mkdtempSync(join(tmpdir(), "codeplumb-upload-data-"));
  paths = resolvePaths(fx.dir, { HOME: join(data, "home"), CLAUDE_PLUGIN_DATA: data });
  await indexRepo(paths, { layer: "main" });
  store = openStore(paths.dbPath);
  headSha = fx.git(["rev-parse", "main"]).trim();
  prHeadSha = fx.git(["rev-parse", "feat/slug-edit"]).trim();
  fx.git(["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"]);
}, 60_000);
afterAll(async () => {
  store.close();
  rmSync(data, { recursive: true, force: true });
  await fx.cleanup();
});

beforeEach(async () => {
  resetTeamProtocolCache();
  printed.length = 0;
  fake = await startFakeServer({ tokens: [CI_TOKEN, USER_TOKEN], repo: REPO });
});
afterEach(async () => {
  await fake.close();
});

interface Call {
  method: string;
  url: string;
  headers: Record<string, string>;
  body: string | undefined;
  /** The bytes of a binary body (a gzipped part). */
  raw?: Uint8Array;
}

interface Run {
  code: number;
  out: string;
  err: string;
  calls: Call[];
}

type Intercept = (call: Call, clock: { t: number }) => Response | undefined;

const json = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "x-codeplumb-protocol-max": "1" },
  });
const statusBody = (status: string, error?: string) => ({
  status,
  ...(error === undefined ? {} : { error }),
  parts: { total: 1, received: 1, done: 1, failed: 0 },
});

// The fixture uploads a pull request from a checkout of `main`, where moved routes are not looked for.
const NOT_AT_HEAD =
  "routes moved from another file were not looked for: the checkout is not the head of the change";

/** Runs the command in this process against the fake server, with a clock that only `sleep` and the hook move. */
async function upload(
  opts: UploadOptions,
  o: {
    env?: Record<string, string | undefined>;
    intercept?: Intercept;
    statusMs?: number;
    buildMs?: number;
    paths?: CodePlumbPaths;
    /** Where the clock starts, in ms since the epoch; it sets `updated_at` of a branch change set. */
    clockStart?: number;
  } = {},
): Promise<Run> {
  const clock = { t: o.clockStart ?? 0 };
  const calls: Call[] = [];
  let out = "";
  let err = "";
  const env: NodeJS.ProcessEnv = {
    CODEPLUMB_CREDENTIALS_FILE: join(data, "no-credentials.json"),
    CODEPLUMB_SERVER: fake.url,
    CODEPLUMB_ORG: "acme",
    CODEPLUMB_TOKEN: CI_TOKEN,
    ...o.env,
  };
  const code = await runUpload(
    {
      paths: o.paths ?? paths,
      env,
      out: (t) => {
        // the "Uploading ..." line is printed when the local build is over: this is how long that took
        if (t.startsWith("Uploading")) clock.t += o.buildMs ?? 0;
        out += t;
      },
      err: (t) => {
        err += t;
      },
      now: () => clock.t,
      sleep: async (ms) => {
        clock.t += ms;
      },
      fetch: async (input, init) => {
        const body = init?.body;
        const call: Call = {
          method: init?.method ?? "GET",
          url: String(input),
          headers: { ...(init?.headers as Record<string, string> | undefined) },
          body: typeof body === "string" ? body : undefined,
          ...(body instanceof Uint8Array ? { raw: body } : {}),
        };
        calls.push(call);
        if (call.method === "GET" && call.url.includes("/v1/uploads/")) clock.t += o.statusMs ?? 0;
        return o.intercept?.(call, clock) ?? fetch(input, init);
      },
    },
    opts,
  );
  printed.push(out, err);
  return { code, out, err: err.replace(`${NOT_AT_HEAD}\n`, ""), calls };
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

describe("codeplumb upload: the main snapshot", () => {
  it("sends the graph of main and prints the UI guide's two lines", async () => {
    const run = await upload({}, { statusMs: 4100 });
    expect(run).toMatchObject({ code: 0, err: "" });
    expect(run.out).toBe(`Uploading main snapshot for ${REPO} (${headSha.slice(0, 7)})...\ndone in 4.1 s\n`);
    const stored = fake.state.snapshots.get(REPO);
    const dump = dumpGraph(store);
    expect(stored?.sha).toBe(headSha);
    expect(stored?.workspaces).toHaveLength(dump.workspaces.length);
    expect(stored?.files).toHaveLength(dump.files.length);
    expect(stored?.symbols).toHaveLength(dump.symbols.length);
    expect(stored?.edges).toHaveLength(dump.edges.length);
  });

  it("does not count the local build in --timeout or in `done in`", async () => {
    const run = await upload({ timeout: "5" }, { statusMs: 1800, buildMs: 1_000_000 });
    expect(run).toMatchObject({ code: 0, err: "" });
    expect(run.out).toMatch(/\ndone in 1\.8 s\n$/);
  });

  it("sends the target percent-encoded, a sorted begin body, and never an organization with a CI token", async () => {
    const run = await upload({});
    const begin = run.calls.find((c) => c.method === "POST");
    expect(begin?.url).toBe(`${fake.url}/v1/repos/fixture%2Fpnpm-turbo/uploads`);
    expect(begin?.headers["X-CodePlumb-Target"]).toBe("main");
    expect(begin?.body).toBe(
      serialiseBody("main", {
        kind: "main",
        sha: headSha,
        committed_at: healthOfCheckout(store, fx.dir, { shared: true }).committed_at,
        counts: {
          health_scopes: healthOfCheckout(store, fx.dir, { shared: true }).scopes.length,
          workspaces: dumpGraph(store).workspaces.length,
          files: dumpGraph(store).files.length,
          symbols: dumpGraph(store).symbols.length,
          edges: dumpGraph(store).edges.length,
          adapter_nodes: buildMainSnapshot(store, paths).adapter_nodes.length,
          endpoint_records: buildMainSnapshot(store, paths).endpoints?.length ?? 0,
        },
      }),
    );
    expect(run.calls.every((c) => c.headers["X-CodePlumb-Org"] === undefined)).toBe(true);
    expect(run.calls.every((c) => c.headers.Authorization === `Bearer ${CI_TOKEN}`)).toBe(true);
    expect(run.calls.filter((c) => c.method === "PUT").length).toBeGreaterThan(0);
  });

  it("sends the endpoint records and their count to a server that supports them", async () => {
    const run = await upload({});
    expect(run).toMatchObject({ code: 0, err: "" });
    const begin = JSON.parse(run.calls.find((c) => c.method === "POST")?.body ?? "{}") as {
      counts: Record<string, number>;
    };
    const x = run.calls
      .filter((c) => c.method === "PUT" && c.raw !== undefined)
      .flatMap((c) => decodePart(c.raw as Uint8Array))
      .filter((r) => r.t === "x");
    expect(x.map((r) => `${r.side} ${r.method} /${r.segs.join("/")}`)).toEqual([
      "serves GET /posts/{}",
      "serves POST /posts",
    ]);
    expect(begin.counts.endpoint_records).toBe(x.length);
    expect(fake.state.endpoints.get(REPO)?.main).toHaveLength(x.length);
  });

  it("sends an older server no x record, no count and no message", async () => {
    await fake.close();
    fake = await startFakeServer({
      tokens: [CI_TOKEN],
      repo: REPO,
      protocolMax: (FIELD_SINCE.endpoints ?? 7) - 1,
    });
    const run = await upload({});
    expect(run).toMatchObject({ code: 0, err: "" });
    expect(run.out).not.toMatch(/endpoint/);
    const begin = JSON.parse(run.calls.find((c) => c.method === "POST")?.body ?? "{}") as {
      counts: Record<string, number>;
    };
    expect(begin.counts).not.toHaveProperty("endpoint_records");
    const records = run.calls
      .filter((c) => c.method === "PUT" && c.raw !== undefined)
      .flatMap((c) => decodePart(c.raw as Uint8Array));
    expect(records.some((r) => r.t === "x")).toBe(false);
    expect(fake.state.snapshots.get(REPO)?.sha).toBe(headSha);
  });

  it("sends the organization with a user token", async () => {
    const run = await upload({}, { env: { CODEPLUMB_TOKEN: USER_TOKEN } });
    // the fake server takes uploads from CI tokens only, so this ends at the first refusal; the header is what counts
    expect(run.code).toBe(1);
    expect(run.err).toMatch(/^team_forbidden: /);
    expect(run.calls.length).toBeGreaterThan(0);
    expect(run.calls.every((c) => c.headers["X-CodePlumb-Org"] === "acme")).toBe(true);
  });

  it("splits the records into several parts when the server's limits are small", async () => {
    await fake.close();
    fake = await startFakeServer({
      tokens: [CI_TOKEN],
      repo: REPO,
      limits: { part_max_records: 50 },
    });
    const run = await upload({});
    expect(run.code).toBe(0);
    const puts = run.calls.filter((c) => c.method === "PUT");
    expect(puts.length).toBeGreaterThan(3);
    expect(new Set(puts.map((c) => c.headers["X-CodePlumb-Part-Count"])).size).toBe(1);
    expect(puts.every((c) => c.headers["Content-Encoding"] === "gzip")).toBe(true);
    expect(puts.every((c) => c.headers["Content-Type"] === "application/x-ndjson")).toBe(true);
  });

  it("reports superseded and exits 0", async () => {
    const run = await upload(
      {},
      {
        intercept: (c) =>
          c.method === "GET" && c.url.includes("/v1/uploads/")
            ? json(200, statusBody("superseded"))
            : undefined,
      },
    );
    expect(run.code).toBe(0);
    expect(run.out).toMatch(/^Uploading main snapshot for .*\nsuperseded by a newer upload after 0\.0 s\n$/);
  });

  it("reports the server's error when the upload failed, and exits 1", async () => {
    const run = await upload(
      {},
      {
        intercept: (c) =>
          c.method === "GET" && c.url.includes("/v1/uploads/")
            ? json(200, statusBody("failed", "counts differ"))
            : undefined,
      },
    );
    expect(run.code).toBe(1);
    expect(run.err).toBe("codeplumb: upload failed: counts differ\n");
  });

  it("polls every 2 s, prints each state change once, and times out with exit 1", async () => {
    const run = await upload(
      { timeout: "5" },
      {
        intercept: (c) =>
          c.method === "GET" && c.url.includes("/v1/uploads/") ? json(200, statusBody("loading")) : undefined,
      },
    );
    expect(run.code).toBe(1);
    expect(run.out).toBe(`Uploading main snapshot for ${REPO} (${headSha.slice(0, 7)})...\nloading\n`);
    expect(run.err).toBe("codeplumb: timed out after 5 s; the server had not finished the upload.\n");
    expect(run.calls.filter((c) => c.method === "GET" && c.url.includes("/v1/uploads/"))).toHaveLength(4);
  });

  it("answers `Daily upload budget used; try again later.` when the server's capacity is used", async () => {
    await fake.close();
    fake = await startFakeServer({ tokens: [CI_TOKEN], repo: REPO, budgetExhausted: true });
    const run = await upload({});
    expect(run.code).toBe(1);
    expect(run.err).toBe("Daily upload budget used; try again later.\n");
  });

  it("stops at a 409 conflict with the server's error and does not resend the part", async () => {
    const run = await upload(
      {},
      {
        intercept: (c) =>
          c.method === "PUT"
            ? json(409, { error: "conflict", message: "the upload is superseded" })
            : undefined,
      },
    );
    expect(run.code).toBe(1);
    expect(run.err).toBe("team_rejected: the upload is superseded\n");
    expect(run.calls.filter((c) => c.method === "PUT")).toHaveLength(1);
  });

  it("prints the server's message for a 402 plan_required answer", async () => {
    const message = "This repository is private. Uploads for private repositories need a paid plan.";
    const run = await upload(
      {},
      {
        intercept: (c) =>
          c.method === "POST" && c.url.includes("/uploads")
            ? json(402, { error: "plan_required", need: "solo", reason: "plan", message })
            : undefined,
      },
    );
    expect(run.code).toBe(3);
    expect(run.err).toBe(`team_rejected: ${message}\n`);
  });

  it("sends a part again after a 5xx or a dropped connection, up to 3 times", async () => {
    let failures = 0;
    const run = await upload(
      {},
      {
        intercept: (c) => {
          if (c.method !== "PUT" || failures >= 3) return undefined;
          failures += 1;
          if (failures === 2) throw new TypeError("fetch failed");
          return json(503, { error: "invalid", message: "try again" });
        },
      },
    );
    expect(run.code).toBe(0);
    expect(failures).toBe(3);
    expect(run.out).toMatch(/done in /);

    resetTeamProtocolCache();
    const never = await upload({}, { intercept: (c) => (c.method === "PUT" ? json(500, {}) : undefined) });
    expect(never.code).toBe(1);
    expect(never.err).toMatch(/^team_rejected: /);
    expect(never.calls.filter((c) => c.method === "PUT")).toHaveLength(4);
  });
});

describe("codeplumb upload --json on a failed request", () => {
  it("prints one failed object on a budget 409", async () => {
    await fake.close();
    fake = await startFakeServer({ tokens: [CI_TOKEN], repo: REPO, budgetExhausted: true });
    const run = await upload({ json: true });
    expect(run.code).toBe(1);
    expect(run.out.trim().split("\n")).toHaveLength(1);
    expect(JSON.parse(run.out)).toMatchObject({
      kind: "main",
      status: "failed",
      error: "Daily upload budget used; try again later.",
    });
  });

  it("prints one failed object on a network failure, with the token scrubbed", async () => {
    const run = await upload(
      { json: true },
      {
        intercept: (c) => {
          if (c.method === "POST") throw new TypeError(`fetch failed for ${CI_TOKEN}`);
          return undefined;
        },
      },
    );
    expect(run.code).toBe(1);
    const body = JSON.parse(run.out) as { status: string; error: string };
    expect(body.status).toBe("failed");
    expect(body.error).toMatch(/^team_unreachable: /);
    expect(run.out).not.toContain(CI_TOKEN);
  });
});

describe("codeplumb upload --json: every non-usage exit prints exactly one object", () => {
  const only = (out: string): Record<string, unknown> => {
    expect(out.trim().split("\n")).toHaveLength(1);
    return JSON.parse(out) as Record<string, unknown>;
  };

  it("skipped, with exit 0, when no team is configured", async () => {
    const run = await upload(
      { json: true, forceMain: true },
      { env: { CODEPLUMB_SERVER: "", CODEPLUMB_ORG: "" } },
    );
    expect(run).toMatchObject({ code: 0, err: "", calls: [] });
    expect(only(run.out)).toEqual({ kind: "main", status: "skipped", seconds: 0 });
  });

  it("failed, with the reason, when there is no token", async () => {
    const run = await upload({ json: true, forceMain: true }, { env: { CODEPLUMB_TOKEN: "" } });
    expect(run.code).toBe(1);
    expect(only(run.out)).toMatchObject({
      kind: "main",
      status: "failed",
      error: "No token. Set CODEPLUMB_TOKEN, or run codeplumb team login.",
    });
  });

  it("failed on another branch, on a detached head and when the default branch is unknown", async () => {
    fx.git(["checkout", "-q", "-b", "elsewhere"]);
    try {
      const run = await upload({ json: true });
      expect(run.code).toBe(1);
      expect(only(run.out)).toMatchObject({
        status: "failed",
        error: expect.stringMatching(/^Not on the default branch/),
      });
    } finally {
      fx.git(["checkout", "-q", "main"]);
      fx.git(["branch", "-q", "-D", "elsewhere"]);
    }
    fx.git(["checkout", "-q", "--detach"]);
    try {
      const run = await upload({ json: true });
      expect(run.code).toBe(1);
      expect(only(run.out)).toMatchObject({
        status: "failed",
        error: expect.stringMatching(/^Cannot tell whether/),
      });
    } finally {
      fx.git(["checkout", "-q", "main"]);
    }
    fx.git(["symbolic-ref", "--delete", "refs/remotes/origin/HEAD"]);
    try {
      const run = await upload({ json: true });
      expect(only(run.out)).toMatchObject({
        status: "failed",
        error: expect.stringMatching(/^Cannot tell whether/),
      });
    } finally {
      fx.git(["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"]);
    }
  });

  it("failed when the upload needs more parts than the server takes", async () => {
    await fake.close();
    fake = await startFakeServer({
      tokens: [CI_TOKEN],
      repo: REPO,
      limits: { part_max_records: 50, max_parts: 1 },
    });
    const run = await upload({ json: true });
    expect(run.code).toBe(1);
    expect(only(run.out)).toMatchObject({
      status: "failed",
      error: expect.stringMatching(/^The upload needs \d+ parts; the server takes at most 1\.$/),
    });
  });
});

describe("codeplumb upload: the default branch", () => {
  const clean = (): void => {
    fx.git(["checkout", "-q", "main"]);
    fx.git(["branch", "-q", "-D", "elsewhere"]);
  };

  it("refuses to send another branch as main, and sends nothing", async () => {
    fx.git(["checkout", "-q", "-b", "elsewhere"]);
    try {
      const run = await upload({});
      expect(run).toMatchObject({
        code: 1,
        out: "",
        err: "Not on the default branch. Pass --force-main to upload this checkout as main.\n",
      });
      expect(run.calls).toEqual([]);
      const forced = await upload({ forceMain: true });
      expect(forced.code).toBe(0);
    } finally {
      clean();
    }
  });

  it("refuses when HEAD is detached", async () => {
    fx.git(["checkout", "-q", "--detach"]);
    try {
      const run = await upload({});
      expect(run).toMatchObject({
        code: 1,
        err: "Cannot tell whether this is the default branch. Pass --force-main to upload this checkout as main.\n",
      });
      expect(run.calls).toEqual([]);
      expect((await upload({ forceMain: true })).code).toBe(0);
    } finally {
      fx.git(["checkout", "-q", "main"]);
    }
  });

  it("refuses when the default branch is unknown", async () => {
    fx.git(["symbolic-ref", "--delete", "refs/remotes/origin/HEAD"]);
    try {
      const run = await upload({});
      expect(run.err).toBe(
        "Cannot tell whether this is the default branch. Pass --force-main to upload this checkout as main.\n",
      );
      expect(run.code).toBe(1);
    } finally {
      fx.git(["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"]);
    }
  });
});

describe("codeplumb upload: no team, no token", () => {
  it("sends nothing and exits 0 with no server and organization", async () => {
    for (const env of [
      { CODEPLUMB_SERVER: "", CODEPLUMB_ORG: "", CODEPLUMB_TOKEN: "" },
      { CODEPLUMB_ORG: "" },
      { CODEPLUMB_SERVER: "" },
    ]) {
      const run = await upload({ forceMain: true }, { env });
      expect(run).toEqual({ code: 0, out: "No team configured; nothing uploaded.\n", err: "", calls: [] });
    }
  });

  it("asks for a token when there is a server and organization but none", async () => {
    const run = await upload({ forceMain: true }, { env: { CODEPLUMB_TOKEN: "" } });
    expect(run).toEqual({
      code: 1,
      out: "",
      err: "No token. Set CODEPLUMB_TOKEN, or run codeplumb team login.\n",
      calls: [],
    });
  });
});

describe("codeplumb upload --pr", () => {
  it("sends the change set of a pull request", async () => {
    const run = await upload(PR, { statusMs: 1800 });
    expect(run).toMatchObject({ code: 0, err: "" });
    expect(run.out).toBe(`Uploading change set for ${REPO}#1...\ndone in 1.8 s\n`);
    const stored = fake.state.changeSets.get(`cs:pr:${REPO}#1`);
    expect(stored).toMatchObject({
      owner: "maya",
      head_ref: "feat/slug-edit",
      base_branch: "main",
      title: "Allow underscores in slugs",
      head_sha: prHeadSha,
      pr: 1,
      ref: "#1",
    });
    expect(stored?.nodes.length).toBeGreaterThan(0);
    const begin = run.calls.find((c) => c.method === "POST");
    expect(begin?.headers["X-CodePlumb-Target"]).toBe("cs%3Apr%3Afixture%2Fpnpm-turbo%231");
  });

  it("reads the owner, branches, title and creation time from the environment", async () => {
    const { owner: _o, headRef: _h, baseBranch: _b, title: _t, ...bare } = PR;
    const run = await upload(bare, {
      env: {
        CODEPLUMB_PR_OWNER: "env-maya",
        CODEPLUMB_PR_HEAD_REF: "feat/from-env",
        CODEPLUMB_PR_BASE_BRANCH: "develop",
        CODEPLUMB_PR_TITLE: "From the environment",
        CODEPLUMB_PR_CREATED_AT: "2026-02-03T04:05:06.000Z",
      },
    });
    expect(run.code).toBe(0);
    expect(fake.state.changeSets.get(`cs:pr:${REPO}#1`)).toMatchObject({
      owner: "env-maya",
      head_ref: "feat/from-env",
      base_branch: "develop",
      title: "From the environment",
      created_at: "2026-02-03T04:05:06.000Z",
    });
  });

  it("omits the title when none is given", async () => {
    const { title: _t, ...noTitle } = PR;
    expect((await upload(noTitle)).code).toBe(0);
    expect(fake.state.changeSets.get(`cs:pr:${REPO}#1`)?.title).toBeUndefined();
  });

  it("uploads from any checkout, whatever branch or detached head it is on", async () => {
    fx.git(["checkout", "-q", "--detach"]);
    try {
      expect((await upload(PR)).code).toBe(0);
    } finally {
      fx.git(["checkout", "-q", "main"]);
    }
  });
});

describe("codeplumb upload --pr --collisions", () => {
  const PR_ID = `cs:pr:${REPO}#1`;
  const other = (n: number) => `cs:pr:${REPO}#${n}`;
  const collision = (n: number, over: Record<string, unknown> = {}) => ({
    a: PR_ID,
    b: other(n),
    tier: "direct",
    nodes: [`sym:${REPO}:packages/utils/src/slug.ts#slugify`],
    nodes_total: 1,
    ...over,
  });
  const two = [
    collision(2),
    collision(3, { tier: "potential", own: true, land_first: PR_ID, land_first_reason: "older" }),
  ];
  let counter = 0;
  const file = (body: unknown): string => {
    const path = join(data, `collisions-${counter++}.json`);
    writeFileSync(path, typeof body === "string" ? body : JSON.stringify(body));
    return path;
  };
  const withList = (list: unknown[], total = list.length) =>
    file({ collisions: list, collisions_total: total });
  const sentRecords = (run: Run) =>
    run.calls
      .filter((c) => c.method === "PUT" && c.raw !== undefined)
      .flatMap((c) => decodePart(c.raw as Uint8Array, undefined, "change_set"));
  const beginBody = (run: Run) =>
    JSON.parse(run.calls.find((c) => c.method === "POST" && c.url.endsWith("/uploads"))?.body ?? "{}") as {
      counts: Record<string, number>;
    };

  it("sends counts.collisions, collisions_total on the c record and one k record each, in the order of the file", async () => {
    const run = await upload({ ...PR, collisions: withList(two) });
    expect(run).toMatchObject({ code: 0, err: "" });
    expect(beginBody(run).counts).toMatchObject({ collisions: 2 });
    const records = sentRecords(run);
    expect(records[0]).toMatchObject({ t: "c", collisions_total: 2 });
    expect(records.filter((r) => r.t === "k").map(({ t: _t, ...k }) => k)).toEqual(two);
    expect(records.findIndex((r) => r.t === "k")).toBeGreaterThan(records.findLastIndex((r) => r.t === "r"));
    expect(fake.state.collisions.get(PR_ID)).toEqual({ records: two, total: 2 });
    expect(fake.state.changeSets.get(PR_ID)).toBeDefined();
    for (const r of records) assertNoSource(r);
  });

  it("(a) sends the three collisions of the fixture's pull request 138 (feat/slug-cache) as the committed list, with counts.collisions 3", async () => {
    const committed = JSON.parse(
      readFileSync(join(repoRoot, "action/fixtures/uploaded-collisions.json"), "utf8"),
    ) as { a: string; b: string; tier: string; own?: boolean }[];
    const expected = (
      JSON.parse(
        readFileSync(join(repoRoot, "fixtures/team-changesets/expected-collisions.json"), "utf8"),
      ) as typeof committed
    ).filter((c) => c.a.endsWith("#138") || c.b.endsWith("#138"));
    expect(committed).toEqual(expected);
    expect(committed.map((c) => [c.tier, c.own === true])).toEqual([
      ["direct", true],
      ["direct", false],
      ["potential", true],
    ]);
    const run = await upload({
      ...PR,
      pr: "138",
      owner: "ana",
      headRef: "feat/slug-cache",
      collisions: file({ collisions: committed, collisions_total: 3 }),
    });
    expect(run).toMatchObject({ code: 0, err: "" });
    expect(beginBody(run).counts).toMatchObject({ collisions: 3 });
    const ks = sentRecords(run).flatMap((r) => (r.t === "k" ? [(({ t: _t, ...k }) => k)(r)] : []));
    expect(ks).toEqual(committed);
    expect(fake.state.collisions.get(`cs:pr:${REPO}#138`)).toEqual({ records: committed, total: 3 });
  });

  it("sends counts.collisions 0 and no k record for an empty list", async () => {
    const run = await upload({ ...PR, collisions: withList([]) });
    expect(run.code).toBe(0);
    expect(beginBody(run).counts.collisions).toBe(0);
    expect(sentRecords(run).some((r) => r.t === "k")).toBe(false);
    expect(sentRecords(run)[0]).toMatchObject({ collisions_total: 0 });
    expect(fake.state.collisions.get(PR_ID)).toEqual({ records: [], total: 0 });
  });

  it("cuts a list of 60 to 50 records and keeps the total of 60", async () => {
    const sixty = Array.from({ length: 60 }, (_, i) => collision(100 + i));
    const run = await upload({ ...PR, collisions: withList(sixty) });
    expect(run.code).toBe(0);
    expect(beginBody(run).counts.collisions).toBe(50);
    expect(sentRecords(run).filter((r) => r.t === "k")).toHaveLength(50);
    expect(sentRecords(run)[0]).toMatchObject({ collisions_total: 60 });
    // the file's own total wins when it is higher than the list
    const run2 = await upload({ ...PR, collisions: withList(two, 70) });
    expect(sentRecords(run2)[0]).toMatchObject({ collisions_total: 70 });
    expect(beginBody(run2).counts.collisions).toBe(2);
  });

  it("without --collisions the begin request and the parts are what they were before collisions existed", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-01-02T03:04:05.000Z") });
    try {
      const plain = await upload(PR);
      expect(plain.code).toBe(0);
      const begin = beginBody(plain);
      expect(Object.keys(begin.counts).sort()).toEqual(["health_delta", "nodes", "radius"]);
      expect(plain.calls.find((c) => c.method === "POST")?.body).not.toContain("collisions");
      for (const r of sentRecords(plain)) expect(r.t).not.toBe("k");
      expect(printedBySentCalls(plain.calls)).not.toContain("collisions");
      // an unusable file changes nothing either: the same bytes as no flag
      const missing = await upload({ ...PR, collisions: join(data, "no-such-file.json") });
      expect(missing.code).toBe(0);
      expect(printedBySentCalls(missing.calls)).toBe(printedBySentCalls(plain.calls));
    } finally {
      vi.useRealTimers();
    }
  });

  it("sends none to a server on the earlier protocol version, and the upload succeeds as before", async () => {
    await fake.close();
    fake = await startFakeServer({ tokens: [CI_TOKEN], repo: REPO, protocolMax: 3 });
    const run = await upload({ ...PR, collisions: withList(two) });
    expect(run).toMatchObject({ code: 0, err: "" });
    expect(beginBody(run).counts).toEqual({ nodes: expect.any(Number), radius: expect.any(Number) });
    for (const r of sentRecords(run)) expect(r.t).not.toBe("k");
    expect(sentRecords(run)[0]).not.toHaveProperty("collisions_total");
    expect(fake.state.collisions.size).toBe(0);
    expect(fake.state.changeSets.get(PR_ID)).toBeDefined();
  });

  it("sends none when the server's version is not known (a server that never says)", async () => {
    const run = await upload(
      { ...PR, collisions: withList(two) },
      {
        intercept: (c) =>
          c.method === "GET" && c.url.endsWith("/v1/whoami")
            ? json(200, { kind: "ci", org: "acme", repo: REPO, repo_connected: true })
            : undefined,
      },
    );
    expect(run.code).toBe(0);
    expect(beginBody(run).counts.collisions).toBeUndefined();
    expect(sentRecords(run).some((r) => r.t === "k")).toBe(false);
  });

  it("begins again without collisions when the begin answer shows the server no longer takes them", async () => {
    // The server answered `whoami` as version 4 and then, at the begin request, as version 3 (a rolling deploy).
    let begins = 0;
    const run = await upload(
      { ...PR, collisions: withList(two) },
      {
        intercept: (c) => {
          if (c.method !== "POST" || !c.url.endsWith("/uploads") || ++begins > 1) return undefined;
          return new Response(
            JSON.stringify({
              upload_id: "0123456789abcdef01234567",
              part_max_records: 2000,
              part_max_bytes: 1048576,
              max_parts: 1000,
            }),
            { status: 202, headers: { "content-type": "application/json", "x-codeplumb-protocol-max": "3" } },
          );
        },
      },
    );
    expect(run).toMatchObject({ code: 0, err: "" });
    const posts = run.calls.filter((c) => c.method === "POST" && c.url.endsWith("/uploads"));
    expect(posts).toHaveLength(2);
    expect(JSON.parse(posts[0]?.body ?? "{}").counts.collisions).toBe(2);
    expect(JSON.parse(posts[1]?.body ?? "{}").counts).toEqual({
      nodes: expect.any(Number),
      radius: expect.any(Number),
    });
    for (const r of sentRecords(run)) expect(r.t).not.toBe("k");
    expect(sentRecords(run)[0]).not.toHaveProperty("collisions_total");
    expect(fake.state.collisions.size).toBe(0);
    expect(fake.state.changeSets.get(PR_ID)).toBeDefined();
  });

  it("begins again without collisions when a server that dropped to version 3 refuses the begin request", async () => {
    let begins = 0;
    const run = await upload(
      { ...PR, collisions: withList(two) },
      {
        intercept: (c) => {
          if (c.method !== "POST" || !c.url.endsWith("/uploads") || ++begins > 1) return undefined;
          return new Response(
            JSON.stringify({ error: "invalid", message: "counts: unrecognized key collisions" }),
            { status: 400, headers: { "content-type": "application/json", "x-codeplumb-protocol-max": "3" } },
          );
        },
      },
    );
    expect(run).toMatchObject({ code: 0, err: "" });
    expect(run.calls.filter((c) => c.method === "POST" && c.url.endsWith("/uploads"))).toHaveLength(2);
    for (const r of sentRecords(run)) expect(r.t).not.toBe("k");
    expect(fake.state.collisions.size).toBe(0);
  });

  it("does not begin again for a refusal that is not about the version", async () => {
    const run = await upload(
      { ...PR, collisions: withList(two) },
      {
        intercept: (c) =>
          c.method === "POST" && c.url.endsWith("/uploads")
            ? new Response(JSON.stringify({ error: "forbidden", message: "no" }), {
                status: 403,
                headers: {
                  "content-type": "application/json",
                  "x-codeplumb-protocol-max": String(PROTOCOL_VERSION),
                },
              })
            : undefined,
      },
    );
    expect(run.code).toBe(1);
    expect(run.calls.filter((c) => c.method === "POST" && c.url.endsWith("/uploads"))).toHaveLength(1);
  });

  const bad: [string, () => string, string][] = [
    ["a file that does not exist", () => join(data, "missing.json"), "the file does not exist"],
    ["a file that is not JSON", () => file("{"), "the file is not JSON"],
    ["a file with no list", () => file({ collisions_total: 1 }), "the file has no collisions list"],
    ["a file with no total", () => file({ collisions: [] }), "the file has no valid total"],
    [
      "a file with a negative total",
      () => file({ collisions: [], collisions_total: -1 }),
      "the file has no valid total",
    ],
    [
      "an entry that is not a collision",
      () => withList([collision(2, { tier: "own" })]),
      "an entry is not a collision",
    ],
    [
      "an entry with a key the schema does not know",
      () => withList([collision(2, { source: "x" })]),
      "an entry is not a collision",
    ],
    [
      "an entry with a at or after b",
      () => withList([collision(2, { a: other(2), b: PR_ID })]),
      "an entry does not have a before b",
    ],
    [
      "an entry with a equal to b",
      () => withList([collision(2, { b: PR_ID })]),
      "an entry does not have a before b",
    ],
    [
      "the same pair twice",
      () => withList([collision(2), collision(2, { tier: "potential" })]),
      "the same pair is listed twice",
    ],
    [
      "a land_first that is neither change set",
      () => withList([collision(2, { land_first: other(9), land_first_reason: "older" })]),
      "an entry's land_first is neither of its change sets",
    ],
    [
      "a change set of another repo",
      () => withList([collision(2, { b: "cs:pr:other/repo#2" })]),
      "an entry names a change set of another repo",
    ],
    [
      "a total of 1e20",
      () => file('{"collisions":[],"collisions_total":1e20}'),
      "the file has no valid total",
    ],
    [
      "a total above the safe integers",
      () => file('{"collisions":[],"collisions_total":9007199254740992}'),
      "the file has no valid total",
    ],
    [
      "a key the file does not know",
      () => file({ collisions: [], collisions_total: 0, extra: 1 }),
      "the file has a key that is not known",
    ],
    [
      "a collision of two other change sets",
      () => withList([collision(2, { a: other(5), b: other(6) })]),
      "an entry is not a collision of this pull request",
    ],
  ];
  for (const [name, make, reason] of bad) {
    it(`uploads without collisions and says so on one stderr line for ${name}`, async () => {
      const run = await upload({ ...PR, collisions: make() });
      expect(run.code).toBe(0);
      expect(run.err).toBe(`collisions not uploaded: ${reason}\n`);
      expect(beginBody(run).counts.collisions).toBeUndefined();
      expect(sentRecords(run).some((r) => r.t === "k")).toBe(false);
      expect(fake.state.collisions.size).toBe(0);
      expect(fake.state.changeSets.get(PR_ID)).toBeDefined();
    });
  }

  it("is a usage error without --pr and with --close, and sends nothing", async () => {
    const f = withList(two);
    const msg = "--collisions only applies to a --pr upload (not --close)\n";
    expect(await upload({ collisions: f })).toEqual({ code: 2, out: "", err: msg, calls: [] });
    expect(await upload({ pr: "1", head: "feat/slug-edit", close: true, collisions: f })).toEqual({
      code: 2,
      out: "",
      err: msg,
      calls: [],
    });
    expect((await upload({ branch: "feat/x", collisions: f })).code).toBe(2);
  });

  it("a dry run shows the collisions a current server would get, and makes no request", async () => {
    const dry = await upload({ ...PR, collisions: withList(two), dryRun: true }, { env: NO_TEAM });
    expect(dry.code).toBe(0);
    expect(dry.calls).toEqual([]);
    expect(dry.out).toContain('"collisions":2');
    expect(dry.out).toContain('"collisions_total":2');
    expect(dry.out.match(/\{"t":"k"/g)).toHaveLength(2);
    const summary = await upload(
      { ...PR, collisions: withList(two), dryRun: true, summary: true },
      { env: NO_TEAM },
    );
    expect(JSON.parse(summary.out).fields.collisions.count).toBe(2);
  });
});

describe("codeplumb upload --close", () => {
  const CLOSED_ID = `cs%3Apr%3Afixture%2Fpnpm-turbo%231`;

  it("closes a merged change set with the exact body and an encoded path", async () => {
    await upload(PR);
    const run = await upload({ pr: "1", head: "feat/slug-edit", close: true, merged: true });
    expect(run).toMatchObject({ code: 0, err: "", out: `Closed ${REPO}#1 (merged).\n` });
    const close = run.calls.find((c) => c.method === "POST" && c.url.endsWith("/close"));
    expect(close?.url).toBe(`${fake.url}/v1/repos/fixture%2Fpnpm-turbo/change-sets/${CLOSED_ID}/close`);
    expect(close?.body).toBe(`{"head_sha":"${prHeadSha}","merged":true}`);
    expect(fake.state.closed.at(-1)).toEqual({
      id: `cs:pr:${REPO}#1`,
      repo: REPO,
      merged: true,
      head_sha: prHeadSha,
    });
  });

  it("closes without --merged as not merged", async () => {
    await upload(PR);
    const run = await upload({ pr: "1", head: prHeadSha, close: true });
    expect(run.out).toBe(`Closed ${REPO}#1 (not merged).\n`);
    expect(run.calls.find((c) => c.url.endsWith("/close"))?.body).toBe(
      `{"head_sha":"${prHeadSha}","merged":false}`,
    );
  });

  it("says so when the server has nothing to close, and still exits 0", async () => {
    const run = await upload({ pr: "7", head: prHeadSha, close: true, merged: true });
    expect(run).toMatchObject({ code: 0, out: `Nothing to close for ${REPO}#7.\n` });
  });

  it("prints one JSON object with --json", async () => {
    await upload(PR);
    const run = await upload({ pr: "1", head: prHeadSha, close: true, json: true });
    expect(JSON.parse(run.out)).toEqual({ kind: "close", status: "closed", seconds: 0 });
    const main = await upload({ json: true }, { statusMs: 4100 });
    const body = JSON.parse(main.out) as Record<string, unknown>;
    expect(body).toMatchObject({ kind: "main", status: "done", seconds: 4.1 });
    expect(body.upload_id).toMatch(/^[0-9a-f]{24}$/);
    expect(main.out.trim().split("\n")).toHaveLength(1);
  });
});

describe("codeplumb upload --branch", () => {
  const BRANCH = "feat/slug-edit";
  const BRANCH_ID = `cs:branch:${REPO}:${BRANCH}`;
  const FIXTURE = join(repoRoot, "fixtures/team-changesets/branch-upload.json");
  const AT = Date.parse("2026-01-02T03:04:05.000Z");
  const asBranch: UploadOptions = { branch: BRANCH, baseBranch: "main" };
  const actor = (login = "maya"): Record<string, string> => ({ GITHUB_ACTOR: login });

  /** The begin request and the decoded records of every part, as the fake server received them. */
  const captured = (run: Run): { begin: unknown; parts: unknown[][] } => {
    const begin = run.calls.find((c) => c.method === "POST" && c.url.endsWith("/uploads"));
    const parts = run.calls
      .filter((c) => c.method === "PUT")
      .map((c) => decodePart(c.raw as Uint8Array, undefined, "change_set"));
    return { begin: JSON.parse(begin?.body ?? "null") as unknown, parts };
  };
  const rawBodies = (run: Run): string[] => [
    run.calls.find((c) => c.method === "POST" && c.url.endsWith("/uploads"))?.body ?? "",
    ...run.calls
      .filter((c) => c.method === "PUT")
      .map((c) => Buffer.from(c.raw as Uint8Array).toString("hex")),
  ];

  it("sends the branch as an in-progress change set, with the branch name for ref and head_ref", async () => {
    const run = await upload(asBranch, { env: actor(), clockStart: AT, statusMs: 1800 });
    expect(run).toMatchObject({ code: 0, err: "" });
    expect(run.out).toBe(`Uploading change set for ${REPO} branch ${BRANCH}...\ndone in 1.8 s\n`);
    const stored = fake.state.changeSets.get(BRANCH_ID);
    expect(stored).toMatchObject({
      id: BRANCH_ID,
      repo: REPO,
      source: "branch",
      state: "in_progress",
      ref: BRANCH,
      head_ref: BRANCH,
      base_branch: "main",
      owner: "maya",
      head_sha: prHeadSha,
      created_at: "2026-01-01T00:00:00.000Z",
      updated_at: "2026-01-02T03:04:05.000Z",
      estimated: false,
      links: [],
    });
    expect(stored?.nodes.length).toBeGreaterThan(0);
    const begin = run.calls.find((c) => c.method === "POST");
    expect(begin?.headers["X-CodePlumb-Target"]).toBe(encodeURIComponent(BRANCH_ID));
  });

  it("never carries a pr or a title", async () => {
    const run = await upload(asBranch, { env: actor() });
    expect(run.code).toBe(0);
    const stored = fake.state.changeSets.get(BRANCH_ID) as Record<string, unknown>;
    expect("pr" in stored).toBe(false);
    expect("title" in stored).toBe(false);
    const { parts } = captured(run);
    for (const record of parts.flat() as { t: string }[]) {
      expect("pr" in record).toBe(false);
      expect("title" in record).toBe(false);
    }
  });

  it("uses the default branch of origin/HEAD when no --base-branch is given", async () => {
    const run = await upload({ branch: BRANCH }, { env: actor() });
    expect(run.code).toBe(0);
    expect(fake.state.changeSets.get(BRANCH_ID)?.base_branch).toBe("main");
  });

  it("builds from the current branch when --branch has no name", async () => {
    fx.git(["checkout", "-q", BRANCH]);
    try {
      const run = await upload({ branch: true, baseBranch: "main" }, { env: actor() });
      expect(run).toMatchObject({ code: 0, err: "" });
      expect(fake.state.changeSets.has(BRANCH_ID)).toBe(true);
    } finally {
      fx.git(["checkout", "-q", "main"]);
    }
  });

  it("sends the begin request and the part records of the committed fixture, byte for byte, on two runs", async () => {
    const first = await upload(asBranch, { env: actor(), clockStart: AT });
    const second = await upload(asBranch, { env: actor(), clockStart: AT });
    expect([first.code, second.code]).toEqual([0, 0]);
    expect(rawBodies(second)).toEqual(rawBodies(first));
    const text = `${JSON.stringify(captured(first), null, 2)}\n`;
    expect(text).toBe(readFileSync(FIXTURE, "utf8"));
    expect(`${JSON.stringify(captured(second), null, 2)}\n`).toBe(readFileSync(FIXTURE, "utf8"));
  });

  it("passes the no-source guard on the begin request and every record, and has no signature, body or text key", async () => {
    const run = await upload(asBranch, { env: actor(), clockStart: AT });
    expect(run.code).toBe(0);
    const { begin, parts } = captured(run);
    assertNoSource(begin);
    const keys = new Set<string>();
    const walk = (value: unknown): void => {
      if (Array.isArray(value)) value.forEach(walk);
      else if (value !== null && typeof value === "object") {
        for (const [k, v] of Object.entries(value)) {
          keys.add(k);
          walk(v);
        }
      }
    };
    for (const record of parts.flat() as { t: string; source?: unknown }[]) {
      assertNoSource(record);
      walk(record);
      if (record.t !== "c") expect("source" in record).toBe(false);
    }
    for (const key of ["signature", "body", "text"]) expect(keys.has(key)).toBe(false);
    expect((parts.flat()[0] as { t: string; source: string }).source).toBe("branch");
  });

  it("takes the owner from the credentials file when GITHUB_ACTOR is not set", async () => {
    const file = join(data, "credentials.json");
    writeCredential(
      fake.url,
      { token: USER_TOKEN, user: "dev-user", expires_at: "2099-01-01T00:00:00Z" },
      { CODEPLUMB_CREDENTIALS_FILE: file },
    );
    const run = await upload(asBranch, { env: { CODEPLUMB_CREDENTIALS_FILE: file } });
    expect(run).toMatchObject({ code: 0, err: "" });
    expect(fake.state.changeSets.get(BRANCH_ID)?.owner).toBe("dev-user");
  });

  it("exits 2 with `no owner` when there is neither GITHUB_ACTOR nor a signed-in user, and sends nothing", async () => {
    const run = await upload(asBranch);
    expect(run).toMatchObject({
      code: 2,
      out: "",
      err: "no owner: run codeplumb team login or set GITHUB_ACTOR\n",
      calls: [],
    });
  });

  it("exits 2 on the default branch, which uploads as the snapshot, and sends nothing", async () => {
    for (const opts of [{ branch: "main", baseBranch: "main" }, { branch: "main" }]) {
      const run = await upload(opts, { env: actor() });
      expect(run).toMatchObject({
        code: 2,
        out: "",
        err: "the default branch uploads as the snapshot\n",
        calls: [],
      });
    }
  });

  it("exits 2 with the fetch-depth advice when there is no merge base, and sends nothing", async () => {
    fx.git(["checkout", "-q", "--orphan", "unrelated"]);
    try {
      fx.git(["commit", "-q", "-m", "unrelated history"]);
      fx.git(["checkout", "-q", "-f", "main"]);
      const run = await upload({ branch: "unrelated", baseBranch: "main" }, { env: actor() });
      expect(run).toMatchObject({
        code: 2,
        out: "",
        err: "no merge base with main: fetch more history (for example actions/checkout with fetch-depth: 0)\n",
        calls: [],
      });
    } finally {
      fx.git(["checkout", "-q", "-f", "main"]);
      fx.git(["branch", "-q", "-D", "unrelated"]);
    }
  });

  it("exits 2 for a branch that does not exist", async () => {
    const run = await upload({ branch: "feat/nope", baseBranch: "main" }, { env: actor() });
    expect(run).toMatchObject({ code: 2, out: "", calls: [] });
    expect(run.err).toMatch(/^unknown branch feat\/nope/);
  });

  it("exits 2 naming --base-branch when the default branch cannot be found", async () => {
    fx.git(["symbolic-ref", "--delete", "refs/remotes/origin/HEAD"]);
    try {
      const run = await upload({ branch: BRANCH }, { env: actor() });
      expect(run).toMatchObject({
        code: 2,
        err: "cannot find the default branch: pass --base-branch\n",
        calls: [],
      });
    } finally {
      fx.git(["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"]);
    }
  });

  it("is a usage error with --pr, --descriptions, --force-main or --merged", async () => {
    for (const opts of [
      { ...asBranch, pr: "1" },
      { ...asBranch, descriptions: true },
      { ...asBranch, forceMain: true },
    ]) {
      const run = await upload(opts, { env: actor() });
      expect(run).toMatchObject({
        code: 2,
        err: "--branch cannot be combined with --pr, --descriptions or --force-main\n",
        calls: [],
      });
    }
    const merged = await upload({ ...asBranch, close: true, merged: true }, { env: actor() });
    expect(merged).toMatchObject({ code: 2, err: "--merged does not apply to --branch\n", calls: [] });
  });

  describe("--close", () => {
    it("sends { merged: false } with no head_sha and closes the change set", async () => {
      await upload(asBranch, { env: actor() });
      expect(fake.state.changeSets.has(BRANCH_ID)).toBe(true);
      const run = await upload({ branch: BRANCH, close: true });
      expect(run).toMatchObject({ code: 0, err: "", out: `Closed ${REPO} branch ${BRANCH}.\n` });
      const close = run.calls.find((c) => c.method === "POST" && c.url.endsWith("/close"));
      expect(close?.url).toBe(
        `${fake.url}/v1/repos/fixture%2Fpnpm-turbo/change-sets/${encodeURIComponent(BRANCH_ID)}/close`,
      );
      expect(close?.body).toBe('{"merged":false}');
      expect(fake.state.closed.at(-1)).toEqual({ id: BRANCH_ID, repo: REPO, merged: false });
      expect(fake.state.changeSets.has(BRANCH_ID)).toBe(false);
    });

    it("needs no owner, no merge base and no local branch: the branch is deleted", async () => {
      await upload(asBranch, { env: actor() });
      fx.git(["branch", "-q", "-m", BRANCH, "feat/renamed"]);
      try {
        const run = await upload({ branch: BRANCH, close: true });
        expect(run).toMatchObject({ code: 0, err: "" });
        expect(fake.state.closed).toHaveLength(1);
      } finally {
        fx.git(["branch", "-q", "-m", "feat/renamed", BRANCH]);
      }
    });

    it("reads the repo from GITHUB_REPOSITORY when it is set, and refuses one that is not owner/name", async () => {
      await upload(asBranch, { env: actor() });
      const run = await upload({ branch: BRANCH, close: true }, { env: { GITHUB_REPOSITORY: REPO } });
      expect(run).toMatchObject({ code: 0, out: `Closed ${REPO} branch ${BRANCH}.\n` });
      const other = await upload(
        { branch: BRANCH, close: true },
        { env: { GITHUB_REPOSITORY: "acme/other" } },
      );
      expect(other.calls.find((c) => c.url.endsWith("/close"))?.url).toContain("/v1/repos/acme%2Fother/");
      const bad = await upload({ branch: BRANCH, close: true }, { env: { GITHUB_REPOSITORY: "not a repo" } });
      expect(bad).toMatchObject({
        code: 2,
        err: "GITHUB_REPOSITORY is not of the form owner/name\n",
        calls: [],
      });
    });

    it("says so when the server has nothing to close, and prints one object with --json", async () => {
      const run = await upload({ branch: "feat/gone", close: true });
      expect(run).toMatchObject({ code: 0, out: `Nothing to close for ${REPO} branch feat/gone.\n` });
      const json = await upload({ branch: "feat/gone", close: true, json: true });
      expect(JSON.parse(json.out)).toEqual({ kind: "close", status: "done", seconds: 0 });
    });
  });

  describe("--dry-run", () => {
    it("prints the begin request and the parts the real upload sends, and makes no request", async () => {
      const real = await upload(asBranch, { env: actor(), clockStart: AT });
      const dry = await upload(
        { ...asBranch, dryRun: true },
        { env: { GITHUB_ACTOR: "maya" }, clockStart: AT },
      );
      expect(dry).toMatchObject({ code: 0, err: "dry run: nothing was sent\n", calls: [] });
      const lines = dry.out.trimEnd().split("\n");
      expect(lines[0]).toBe(real.calls.find((c) => c.method === "POST")?.body);
      expect(lines.slice(2)).toEqual(
        real.calls
          .filter((c) => c.method === "PUT")
          .flatMap((c) =>
            gunzipSync(c.raw as Uint8Array)
              .toString("utf8")
              .trimEnd()
              .split("\n"),
          ),
      );
    });

    it("prints the close body for --close, and exits 2 with no owner", async () => {
      const close = await upload({ branch: BRANCH, close: true, dryRun: true });
      expect(close).toMatchObject({ code: 0, out: '{"merged":false}\n' });
      const noOwner = await upload({ ...asBranch, dryRun: true });
      expect(noOwner).toMatchObject({
        code: 2,
        err: "no owner: run codeplumb team login or set GITHUB_ACTOR\n",
        calls: [],
      });
    });
  });
});

describe("codeplumb upload: usage errors exit 2 and send nothing", () => {
  const cases: [string, UploadOptions, string][] = [
    [
      "--pr without --head-ref",
      { ...PR, headRef: undefined },
      "--pr needs --base, --head, --owner, --head-ref and --base-branch",
    ],
    [
      "--pr without --base-branch",
      { ...PR, baseBranch: undefined },
      "--pr needs --base, --head, --owner, --head-ref and --base-branch",
    ],
    [
      "--pr without --owner",
      { ...PR, owner: undefined },
      "--pr needs --base, --head, --owner, --head-ref and --base-branch",
    ],
    [
      "--pr with nothing else",
      { pr: "1" },
      "--pr needs --base, --head, --owner, --head-ref and --base-branch",
    ],
    ["--close without --pr", { head: "abc", close: true }, "--close needs --pr and --head"],
    ["--close without --head", { pr: "1", close: true }, "--close needs --pr and --head"],
    ["--merged without --close", { merged: true }, "--merged only applies to --close"],
    ["a bad --pr", { pr: "one" }, "--pr must be a pull request number"],
    ["a bad --timeout", { timeout: "0" }, "--timeout must be a number of seconds above 0"],
  ];
  for (const [name, opts, message] of cases) {
    it(name, async () => {
      const run = await upload(opts);
      expect(run).toEqual({ code: 2, out: "", err: `${message}\n`, calls: [] });
    });
  }

  it("an unknown --head to close is a usage error", async () => {
    const run = await upload({ pr: "1", head: "no-such-ref", close: true });
    expect(run.code).toBe(2);
    expect(run.err).toBe("--head no-such-ref is not a commit here; pass its full 40-character sha\n");
  });
});

describe("the token is never printed", () => {
  it("appears in no output of any path, and a server that echoes it is scrubbed", async () => {
    const echo: Intercept = (c) =>
      c.method === "PUT" ? json(409, { error: "conflict", message: `bad ${CI_TOKEN} here` }) : undefined;
    const runs = [
      await upload({}),
      await upload(PR),
      await upload({}, { intercept: echo }),
      await upload({ pr: "1", head: prHeadSha, close: true }),
      await upload({}, { env: { CODEPLUMB_TOKEN: "gct_wrong" } }),
      await upload({ json: true }),
    ];
    expect(runs[2]?.err).toBe("team_rejected: bad *** here\n");
    for (const text of [...printed, ...runs.map((r) => JSON.stringify(r.calls.map((c) => c.body)))]) {
      expect(text).not.toContain(CI_TOKEN);
    }
    expect(printed.join("\n")).not.toContain("gct_wrong");
  });
});

describe("serialiseBody", () => {
  it("is compact, with the keys sorted at every depth", () => {
    expect(serialiseBody("close", { merged: true, head_sha: prHeadSha })).toBe(
      `{"head_sha":"${prHeadSha}","merged":true}`,
    );
    expect(
      serialiseBody("main", {
        kind: "main",
        sha: headSha,
        counts: { symbols: 3, workspaces: 1, files: 2, edges: 4, adapter_nodes: 0 },
      }),
    ).toBe(
      `{"counts":{"adapter_nodes":0,"edges":4,"files":2,"symbols":3,"workspaces":1},"kind":"main","sha":"${headSha}"}`,
    );
    expect(serialiseBody("change_set", { kind: "change_set", counts: { radius: 2, nodes: 1 } })).toBe(
      `{"counts":{"nodes":1,"radius":2},"kind":"change_set"}`,
    );
  });

  it("refuses what the protocol refuses", () => {
    expect(() => serialiseBody("close", { merged: true })).toThrow();
    expect(() => serialiseBody("close", { merged: false, head_sha: prHeadSha, extra: 1 })).toThrow();
    expect(() => serialiseBody("main", { kind: "change_set", counts: { nodes: 0, radius: 0 } })).toThrow();
    expect(() => serialiseBody("descriptions", { repo: REPO, descriptions: [], extra: 1 })).toThrow();
    expect(serialiseBody("descriptions", { descriptions: [], repo: REPO })).toBe(
      `{"descriptions":[],"repo":"${REPO}"}`,
    );
  });
});

describe("buildUploadParts", () => {
  it("counts the records of the begin request and cuts the parts to the limits it is given", () => {
    const snapshot = buildMainSnapshot(store, paths);
    const records = snapshotRecords(snapshot);
    const { start, parts } = buildUploadParts(
      records,
      { part_max_records: 50, part_max_bytes: 1_048_576 },
      snapshot.sha,
    );
    expect(start).toEqual({
      kind: "main",
      sha: snapshot.sha,
      counts: {
        workspaces: snapshot.workspaces.length,
        files: snapshot.files.length,
        symbols: snapshot.symbols.length,
        edges: snapshot.edges.length,
        adapter_nodes: snapshot.adapter_nodes.length,
        endpoint_records: snapshot.endpoints?.length ?? 0,
      },
    });
    expect(parts).toHaveLength(Math.ceil(records.length / 50));
    expect(parts.flatMap((p) => decodePart(p))).toEqual(records);
    expect(() =>
      buildUploadParts(records, { part_max_records: 5, part_max_bytes: 10 }, snapshot.sha),
    ).toThrow(/record too large/);
    expect(() => buildUploadParts(records, { part_max_records: 5, part_max_bytes: 10 })).toThrow();
  });
});

/** What a real upload sent, as a dry run prints it: the begin body, then each part's marker line and its records. */
function printedBySentCalls(calls: Call[]): string {
  const begin = calls.find((c) => c.method === "POST" && c.url.endsWith("/uploads"));
  const parts = calls
    .filter((c) => c.method === "PUT" && c.raw !== undefined)
    .map((c) => ({
      n: Number(c.url.split("/").pop()),
      count: Number(c.headers["X-CodePlumb-Part-Count"]),
      raw: c.raw,
    }))
    .sort((a, b) => a.n - b.n);
  return `${begin?.body}\n${parts
    .map((p) => `{"of":${p.count},"part":${p.n}}\n${gunzipSync(p.raw as Uint8Array).toString("utf8")}`)
    .join("")}`;
}

const NO_TEAM = {
  CODEPLUMB_SERVER: undefined,
  CODEPLUMB_ORG: undefined,
  CODEPLUMB_TOKEN: undefined,
  CODEPLUMB_PR_OWNER: undefined,
} as const;

describe("codeplumb upload --dry-run", () => {
  const DRY_LINE = "dry run: nothing was sent\n";
  /** The health line a dry run of `main` of the fixture says on stderr, before the closing line. */
  const HEALTH_LINE = `health: 10 scopes (1 repo, 6 workspaces, 3 groups)\nendpoints: 2 records (2 serves, 0 calls, 0 with a base that was not read)\n`;

  it("a dirty working tree changes nothing in the main body: edits, untracked files and an untracked package", async () => {
    const clean = await upload({ dryRun: true, forceMain: true }, { env: NO_TEAM });
    expect(clean.code).toBe(0);
    const slug = join(fx.dir, "packages/utils/src/slug.ts");
    const original = readFileSync(slug, "utf8");
    const extra = [join(fx.dir, "packages/utils/src/untracked-only.ts"), join(fx.dir, "packages/ghost")];
    try {
      writeFileSync(slug, `${original}\nexport function uncommittedSecretName(): number {\n  return 1;\n}\n`);
      writeFileSync(extra[0] as string, "export const neverCommitted = 1;\n");
      mkdirSync(extra[1] as string);
      writeFileSync(join(extra[1] as string, "package.json"), '{ "name": "@acme/ghost" }\n');
      const dirty = await upload({ dryRun: true, forceMain: true }, { env: NO_TEAM });
      expect(dirty.code).toBe(0);
      expect(dirty.out).not.toMatch(/uncommittedSecretName|untracked-only|ghost/);
      expect(dirty.out).toBe(clean.out);
    } finally {
      writeFileSync(slug, original);
      for (const f of extra) rmSync(f, { recursive: true, force: true });
    }
  });

  it("a dirty working tree changes nothing in a pull request body: an untracked importer is not in the radius", async () => {
    const clean = await upload({ ...PR, dryRun: true }, { env: NO_TEAM });
    expect(clean.code).toBe(0);
    const extra = join(fx.dir, "packages/utils/src/untracked-only.ts");
    try {
      writeFileSync(
        extra,
        'import { slugify } from "./slug";\nexport function neverCommitted(): string {\n  return slugify("x");\n}\n',
      );
      const dirty = await upload({ ...PR, dryRun: true }, { env: NO_TEAM });
      expect(dirty.code).toBe(0);
      expect(dirty.out).not.toMatch(/neverCommitted|untracked-only/);
      // The clock is the only part of the body that differs between two runs.
      const stamp = (t: string): string => t.replace(/"(created|updated)_at":"[^"]*"/g, "");
      expect(stamp(dirty.out)).toBe(stamp(clean.out));
    } finally {
      rmSync(extra, { force: true });
    }
  });

  it("dry run prints the begin body and each part exactly as the fake server receives them from a real upload", async () => {
    const real = await upload({});
    expect(real.code).toBe(0);
    const dry = await upload({ dryRun: true }, { env: NO_TEAM });
    expect(dry).toMatchObject({ code: 0, err: `${HEALTH_LINE}${DRY_LINE}`, calls: [] });
    expect(dry.out).toBe(printedBySentCalls(real.calls));
    expect(dry.out.startsWith(`{"committed_at":`)).toBe(true);
    expect(dry.out).toContain(`{"of":1,"part":1}\n{"t":"w",`);
    // the same holds for a pull request's change set
    // a change set carries the time it was built (`updated_at`); a frozen clock makes two builds byte-equal
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-01-02T03:04:05.000Z") });
    try {
      const realPr = await upload(PR);
      expect(realPr.code).toBe(0);
      const dryPr = await upload({ ...PR, dryRun: true }, { env: NO_TEAM });
      expect(dryPr).toMatchObject({
        code: 0,
        err: expect.stringMatching(/^health_delta: .*\n.*dry run: nothing was sent\n$/s),
      });
      expect(dryPr.out).toBe(printedBySentCalls(realPr.calls));
    } finally {
      vi.useRealTimers();
    }
  });

  it("dry run of a change set differs between runs only in the updated_at value", async () => {
    // `created_at` is an input (`--created-at`); without it the command stamps the time too, so it is pinned here
    const pinned = { ...PR, createdAt: "2026-01-02T03:04:05.000Z", dryRun: true };
    const a = await upload(pinned, { env: NO_TEAM });
    await new Promise((resolve) => setTimeout(resolve, 5));
    const b = await upload(pinned, { env: NO_TEAM });
    expect(a.code + b.code).toBe(0);
    const blank = (text: string): string => text.replace(/"updated_at":"[^"]*"/g, '"updated_at":"-"');
    expect(a.out).toContain('"updated_at":"');
    expect(blank(a.out)).toBe(blank(b.out));
    expect(a.out).not.toBe(b.out);
  });

  it("dry run cuts the parts to the default limits: 2,000 records each", async () => {
    const records = snapshotRecords(buildMainSnapshot(store, paths, { health: true }));
    const dry = await upload({ dryRun: true }, { env: NO_TEAM });
    const markers = dry.out.split("\n").filter((l) => l.startsWith('{"of":'));
    expect(markers).toHaveLength(Math.ceil(records.length / 2000));
    expect(dry.out.split("\n").filter((l) => l.startsWith('{"t":'))).toHaveLength(records.length);
  });

  it("dry run gives identical stdout twice", async () => {
    const a = await upload({ dryRun: true }, { env: NO_TEAM });
    const b = await upload({ dryRun: true }, { env: NO_TEAM });
    expect(a.out).not.toBe("");
    expect(a.out).toBe(b.out);
  });

  it("dry run makes no request to a running server and opens no socket", async () => {
    const connect = vi.spyOn(net.Socket.prototype, "connect");
    const run = await upload(
      { dryRun: true },
      { env: { CODEPLUMB_SERVER: fake.url, CODEPLUMB_ORG: "acme", CODEPLUMB_TOKEN: CI_TOKEN } },
    );
    try {
      expect(run.code).toBe(0);
      expect(run.calls).toHaveLength(0);
      expect(connect).not.toHaveBeenCalled();
      expect(fake.state.uploads.size).toBe(0);
    } finally {
      connect.mockRestore();
    }
  });

  it("dry run exits 0 with no credentials, no team and a fetch that throws", async () => {
    const realFetch = globalThis.fetch;
    const connect = vi.spyOn(net.Socket.prototype, "connect");
    globalThis.fetch = (() => {
      throw new Error("a dry run must not call fetch");
    }) as typeof fetch;
    try {
      let out = "";
      let err = "";
      const code = await runUpload(
        {
          paths,
          env: { CODEPLUMB_CREDENTIALS_FILE: join(data, "no-credentials.json") },
          out: (t) => {
            out += t;
          },
          err: (t) => {
            err += t;
          },
          fetch: globalThis.fetch,
        },
        { dryRun: true },
      );
      expect(code).toBe(0);
      expect(err).toBe(`${HEALTH_LINE}${DRY_LINE}`);
      expect(out).not.toBe("");
      expect(connect).not.toHaveBeenCalled();
    } finally {
      globalThis.fetch = realFetch;
      connect.mockRestore();
    }
  });

  it("dry run on a non-default branch prints the body and exits 0", async () => {
    fx.git(["checkout", "-q", "-b", "elsewhere-dry"]);
    try {
      const run = await upload({ dryRun: true }, { env: NO_TEAM });
      expect(run).toMatchObject({ code: 0, err: `${HEALTH_LINE}${DRY_LINE}` });
      expect(run.out).toMatch(/^\{"committed_at":/);
    } finally {
      fx.git(["checkout", "-q", "main"]);
      fx.git(["branch", "-q", "-D", "elsewhere-dry"]);
    }
  });

  it("dry run --summary matches the committed snapshot and is byte-stable", async () => {
    const a = await upload({ dryRun: true, summary: true }, { env: NO_TEAM });
    const b = await upload({ dryRun: true, summary: true }, { env: NO_TEAM });
    expect(a).toMatchObject({ code: 0, err: `${HEALTH_LINE}${DRY_LINE}` });
    expect(a.out).toBe(b.out);
    const summary = JSON.parse(a.out) as { bytes: number; gzip_bytes: number; kind: string; parts: number };
    expect(summary).toMatchObject({ kind: "main", parts: 1 });
    expect(summary.gzip_bytes).toBeGreaterThan(0);
    // the sizes depend on the zlib build, so the snapshot holds everything else
    const { gzip_bytes: _gzip, ...stable } = summary;
    expect(JSON.stringify(stable)).toMatchSnapshot();
  });

  it("dry run --summary alone exits 2 and prints nothing else", async () => {
    const run = await upload({ summary: true }, { env: NO_TEAM });
    expect(run).toMatchObject({ code: 2, out: "", err: "--summary needs --dry-run\n", calls: [] });
  });

  it("dry run with --json is a usage error that prints nothing else", async () => {
    const run = await upload({ dryRun: true, json: true }, { env: NO_TEAM });
    expect(run).toMatchObject({
      code: 2,
      out: "",
      err: "--json can't be used with --dry-run; the dry run prints the payload\n",
      calls: [],
    });
  });

  it("dry run --pr --close --merged prints the close body, and --close alone says merged false", async () => {
    const merged = await upload(
      { pr: "1", head: prHeadSha, close: true, merged: true, dryRun: true },
      { env: NO_TEAM },
    );
    expect(merged).toMatchObject({
      code: 0,
      out: `{"head_sha":"${prHeadSha}","merged":true}\n`,
      err: DRY_LINE,
    });
    const open = await upload({ pr: "1", head: prHeadSha, close: true, dryRun: true }, { env: NO_TEAM });
    expect(open.out).toBe(`{"head_sha":"${prHeadSha}","merged":false}\n`);
    expect(open.calls).toEqual([]);
    await upload(PR);
    const sent = await upload({ pr: "1", head: prHeadSha, close: true, merged: true });
    expect(sent.code).toBe(0);
    expect(sent.calls.find((c) => c.url.endsWith("/close"))?.body).toBe(merged.out.trimEnd());
  });

  describe("--descriptions", () => {
    let dataDir: string;
    let descPaths: CodePlumbPaths;
    const keyOf = (i: number): string => `${i.toString(16).padStart(32, "0")}:p1`;
    const writeConfig = (descriptions: boolean): void => {
      mkdirSync(dirname(descPaths.configPath), { recursive: true });
      writeFileSync(
        descPaths.configPath,
        JSON.stringify({ team: { server: fake.url, org: "acme", upload: { descriptions } } }),
      );
    };

    beforeAll(() => {
      dataDir = mkdtempSync(join(tmpdir(), "codeplumb-upload-dry-desc-"));
      descPaths = resolvePaths(fx.dir, { HOME: join(dataDir, "home"), CLAUDE_PLUGIN_DATA: dataDir });
      const s = openStore(descPaths.dbPath);
      try {
        storeDescriptions(
          s,
          Array.from({ length: 1201 }, (_, i) => ({
            contentKey: keyOf(i),
            model: "haiku",
            description: { behavior: `Does thing ${i}.`, searchTerms: ["thing", `n${i}`], nameFits: true },
          })),
        );
      } finally {
        s.close();
      }
    }, 60_000);
    afterAll(() => {
      rmSync(dataDir, { recursive: true, force: true });
    });

    it("dry run --descriptions prints one body per batch of 500, equal to what the fake server receives", async () => {
      writeConfig(true);
      const real = await upload(
        { descriptions: true },
        { env: { CODEPLUMB_TOKEN: USER_TOKEN }, paths: descPaths },
      );
      expect(real.code).toBe(0);
      const sent = real.calls.filter((c) => c.url.includes("/v1/descriptions")).map((c) => c.body);
      expect(sent).toHaveLength(3);
      const dry = await upload({ descriptions: true, dryRun: true }, { env: NO_TEAM, paths: descPaths });
      expect(dry).toMatchObject({ code: 0, err: DRY_LINE, calls: [] });
      expect(dry.out).toBe(sent.map((b) => `${b}\n`).join(""));
      expect(dry.out.trimEnd().split("\n")).toHaveLength(3);
      const summary = JSON.parse(
        (
          await upload(
            { descriptions: true, dryRun: true, summary: true },
            { env: NO_TEAM, paths: descPaths },
          )
        ).out,
      ) as { fields: { descriptions: { count: number } }; kind: string; parts: number };
      expect(summary).toMatchObject({
        kind: "descriptions",
        parts: 3,
        fields: { descriptions: { count: 1201 } },
      });
    });

    it("dry run --descriptions says so when the switch is off", async () => {
      writeConfig(false);
      const run = await upload({ descriptions: true, dryRun: true }, { env: NO_TEAM, paths: descPaths });
      expect(run).toMatchObject({
        code: 0,
        out: "",
        err: `Description upload is switched off (team.upload.descriptions).\n${DRY_LINE}`,
        calls: [],
      });
    });
  });
});

describe("dry run summarisePayload", () => {
  it("counts and sizes the fields of a small literal payload", () => {
    const records = [
      { t: "w" as const, id: "w:a", name: "a", root: "a" },
      { t: "n" as const, id: "s:x" },
      { t: "n" as const, id: "s:y" },
    ] as unknown as Parameters<typeof splitIntoParts>[0];
    const parts = splitIntoParts(records, { part_max_records: 2, part_max_bytes: 1_048_576 });
    const summary = summarisePayload({ kind: "change_set", parts });
    const line = (r: unknown): string => JSON.stringify(r);
    expect(summary).toEqual({
      kind: "change_set",
      bytes: records.reduce((n, r) => n + Buffer.byteLength(line(r)) + 1, 0),
      gzip_bytes: parts.reduce((n, p) => n + p.length, 0),
      parts: 2,
      fields: {
        nodes: { count: 2, bytes: Buffer.byteLength(line(records[1])) + Buffer.byteLength(line(records[2])) },
        workspaces: { count: 1, bytes: Buffer.byteLength(line(records[0])) },
      },
    });
    expect(summarisePayload({ kind: "close", body: '{"head_sha":"abc","merged":false}' }).fields).toEqual({
      head_sha: { count: 1, bytes: 5 },
      merged: { count: 1, bytes: 5 },
    });
  });
});

// The built CLI, as a CI step runs it: environment variables only, no config file.
describe("codeplumb upload, built, against the fake server", () => {
  let bundleDir: string;
  let cli: string;
  let home: string;
  let pluginData: string;
  let e2e: UploadFixture;
  let e2eFake: FakeServer;

  beforeAll(async () => {
    bundleDir = mkdtempSync(join(tmpdir(), "codeplumb-upload-bundle-"));
    mkdirSync(join(bundleDir, ".claude-plugin"));
    copyFileSync(
      join(repoRoot, "plugin/.claude-plugin/plugin.json"),
      join(bundleDir, ".claude-plugin/plugin.json"),
    );
    symlinkSync(join(repoRoot, "node_modules"), join(bundleDir, "node_modules"), "dir");
    await build({
      entry: { cli: join(repoRoot, "packages/cli/src/main.ts") },
      outDir: join(bundleDir, "dist"),
      format: ["esm"],
      platform: "node",
      target: "node22",
      external: [
        "better-sqlite3",
        "sqlite-vec",
        "oxc-parser",
        "oxc-resolver",
        "@huggingface/transformers",
        "onnxruntime-node",
      ],
      esbuildOptions(o) {
        o.alias = {
          "@codeplumb/core": join(repoRoot, "packages/core/src/index.ts"),
          "@codeplumb/protocol": join(repoRoot, "packages/protocol/src/index.ts"),
        };
      },
      silent: true,
      dts: false,
      config: false,
    });
    cli = join(bundleDir, "dist/cli.js");
    e2e = await materializeUploadFixture("pnpm-turbo", {
      dirName: "pnpm-turbo",
      origin: "https://github.com/fixture/pnpm-turbo.git",
      branch: "feat/slug-edit",
      edit: {
        file: "packages/utils/src/slug.ts",
        from: 'dashed.replace(/[^a-z0-9-]/g, "")',
        to: 'dashed.replace(/[^a-z0-9_-]/g, "")',
      },
    });
    home = mkdtempSync(join(tmpdir(), "codeplumb-upload-home-"));
    pluginData = mkdtempSync(join(tmpdir(), "codeplumb-upload-plugin-"));
    e2eFake = await startFakeServer({ tokens: [CI_TOKEN], repo: REPO });
  }, 90_000);
  afterAll(async () => {
    await e2eFake?.close();
    await e2e?.cleanup();
    rmSync(bundleDir, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
    rmSync(pluginData, { recursive: true, force: true });
  });

  function codeplumb(
    args: string[],
    env: Record<string, string> = {},
  ): Promise<{ code: number | null; out: string; err: string }> {
    return new Promise((resolve) => {
      const child = spawn("node", [cli, ...args], {
        cwd: e2e.dir,
        env: {
          ...(process.env as Record<string, string>),
          HOME: home,
          CLAUDE_PLUGIN_DATA: pluginData,
          CODEPLUMB_CREDENTIALS_FILE: join(home, "credentials.json"),
          CODEPLUMB_SERVER: "",
          CODEPLUMB_ORG: "",
          CODEPLUMB_TOKEN: "",
          ...env,
        },
      });
      let out = "";
      let err = "";
      child.stdout.on("data", (d: Buffer) => {
        out += d.toString();
      });
      child.stderr.on("data", (d: Buffer) => {
        err += d.toString();
      });
      child.on("close", (code) => {
        printed.push(out, err);
        resolve({ code, out, err });
      });
    });
  }

  it("does nothing without a team, asks for a token, and rejects a bad command line", async () => {
    expect(await codeplumb(["upload", "--force-main"])).toMatchObject({
      code: 0,
      out: "No team configured; nothing uploaded.\n",
    });
    const server = "http://127.0.0.1:9";
    expect(
      await codeplumb(["upload", "--force-main"], { CODEPLUMB_SERVER: server, CODEPLUMB_ORG: "acme" }),
    ).toMatchObject({
      code: 1,
      err: "No token. Set CODEPLUMB_TOKEN, or run codeplumb team login.\n",
    });
    expect(
      await codeplumb(["upload", "--pr", "1"], {
        CODEPLUMB_SERVER: server,
        CODEPLUMB_ORG: "acme",
        CODEPLUMB_TOKEN: "x",
      }),
    ).toMatchObject({
      code: 2,
      err: "--pr needs --base, --head, --owner, --head-ref and --base-branch\n",
    });
    expect((await codeplumb(["upload", "--no-such-option"])).code).toBe(2);
  }, 60_000);

  it("uploads main, a pull request and its close from three environment variables, and writes no file", async () => {
    const env = { CODEPLUMB_SERVER: e2eFake.url, CODEPLUMB_ORG: "acme", CODEPLUMB_TOKEN: CI_TOKEN };
    const indexed = await codeplumb(["index", "--dump"], env);
    expect(indexed.code).toBe(0);
    const dump = JSON.parse(indexed.out) as ReturnType<typeof dumpGraph>;

    const main = await codeplumb(["upload", "--force-main"], env);
    expect(main.code).toBe(0);
    expect(main.out).toMatch(
      /^Uploading main snapshot for fixture\/pnpm-turbo \([0-9a-f]{7}\)\.\.\.\ndone in \d+\.\d s\n$/,
    );
    const stored = e2eFake.state.snapshots.get(REPO);
    expect(stored?.workspaces).toHaveLength(dump.workspaces.length);
    expect(stored?.files).toHaveLength(dump.files.length);
    expect(stored?.symbols).toHaveLength(dump.symbols.length);
    expect(stored?.edges).toHaveLength(dump.edges.length);

    const pr = await codeplumb(
      [
        "upload",
        "--pr",
        "1",
        "--base",
        "main",
        "--head",
        "feat/slug-edit",
        "--owner",
        "maya",
        "--head-ref",
        "feat/slug-edit",
        "--base-branch",
        "main",
      ],
      env,
    );
    expect(pr.code).toBe(0);
    expect(pr.out).toMatch(/^Uploading change set for fixture\/pnpm-turbo#1\.\.\.\ndone in \d+\.\d s\n$/);
    expect(e2eFake.state.changeSets.get(`cs:pr:${REPO}#1`)?.owner).toBe("maya");

    const sha = e2e.git(["rev-parse", "feat/slug-edit"]).trim();
    const close = await codeplumb(["upload", "--pr", "1", "--head", sha, "--close", "--merged"], env);
    expect(close).toMatchObject({ code: 0, out: `Closed ${REPO}#1 (merged).\n` });
    expect(e2eFake.state.closed.at(-1)).toMatchObject({ merged: true, head_sha: sha });

    expect(e2e.git(["status", "--short"])).toBe("");
    for (const text of printed) expect(text).not.toContain(CI_TOKEN);
  }, 120_000);
});
