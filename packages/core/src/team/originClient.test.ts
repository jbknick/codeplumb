import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  assertNoSource,
  type BugOriginExplanation,
  type BugOriginReport,
  BugOriginReportSchema,
  BugOriginUploadSchema,
  LIMITS,
  PROTOCOL_VERSION,
  reportHash,
} from "@codeplumb/protocol";
import { type FakeServer, startFakeServer } from "@codeplumb/protocol/testing";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { CodePlumbConfig } from "../config/index.js";
import { CodePlumbError } from "../errors.js";
import type { CodePlumbPaths } from "../paths/index.js";
import { guardedRouteKeys, resetTeamProtocolCache, teamClient } from "./client.js";
import { uploadOriginReport } from "./originUpload.js";

const REPO = "acme/storefront";
const USER_TOKEN = "tok-user-9f3a";
const paths = { repo: REPO } as CodePlumbPaths;
const configFor = (server: string): CodePlumbConfig =>
  ({
    team: { server, org: "acme", upload: { descriptions: true, working: false } },
  }) as unknown as CodePlumbConfig;

const EXAMPLES = path.join(__dirname, "../../../protocol/examples");
const example = (name: string): unknown => JSON.parse(fs.readFileSync(path.join(EXAMPLES, name), "utf8"));
const upload = example("bug-origin-upload.json") as {
  report: BugOriginReport;
  explanation: BugOriginExplanation;
};
const withoutExplanation = example("bug-origin-upload-no-explanation.json") as {
  report: BugOriginReport;
  explanation: null;
};

interface Call {
  url: string;
  method: string;
  body?: unknown;
  headers: Record<string, string>;
}
function recorder(): { fetch: typeof fetch; calls: Call[] } {
  const calls: Call[] = [];
  return {
    calls,
    fetch: async (input, init) => {
      calls.push({
        url: String(input),
        method: init?.method ?? "GET",
        body: init?.body,
        headers: { ...(init?.headers as Record<string, string> | undefined) },
      });
      return fetch(input, init);
    },
  };
}

let fake: FakeServer | undefined;
let tmp: string;
let env: NodeJS.ProcessEnv;

async function start(protocolMax?: number): Promise<FakeServer> {
  fake = await startFakeServer({
    tokens: ["gct_fake", USER_TOKEN],
    repo: REPO,
    ...(protocolMax === undefined ? {} : { protocolMax }),
  });
  return fake;
}

beforeEach(() => {
  resetTeamProtocolCache();
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "codeplumb-origin-client-"));
  env = { CODEPLUMB_CREDENTIALS_FILE: path.join(tmp, "credentials.json") };
});
afterEach(async () => {
  await fake?.close();
  fake = undefined;
  fs.rmSync(tmp, { recursive: true, force: true });
});

const posts = (calls: Call[]): Call[] => calls.filter((c) => c.method === "POST");

/** A report for pull request 7 with `count` possible causes, each as long as the schema allows (three bytes a character). */
function bigReport(count: number): BugOriginReport {
  const long = "\u20ac".repeat(200);
  const candidate = (n: number) => ({
    key: `pr:${n}`,
    pr: n,
    sha: n.toString(16).padStart(40, "0"),
    untrusted_title: long,
    merged_at: "2026-10-02T09:14:02Z",
    age_days: 3,
    blame: null,
    match: null,
    hop: null,
    via: [0, 1, 2].map(() => ({ name: long, path: "\u20ac".repeat(500) })),
  });
  const report = structuredClone(upload.report);
  report.likely = [];
  report.no_likely_reason = "weak_evidence";
  report.possible = Array.from({ length: count }, (_, i) => candidate(1000 + i)) as never;
  report.candidates_total = count;
  return BugOriginReportSchema.parse(report);
}

/** A report whose upload body (as the client writes it) is exactly `bytes` long, padded with plain ASCII. */
function reportOfSize(bytes: number): BugOriginReport {
  const report = structuredClone(upload.report);
  report.likely = [];
  report.no_likely_reason = "weak_evidence";
  const cand = (n: number) => ({
    key: `pr:${n}`,
    pr: n,
    sha: n.toString(16).padStart(40, "0"),
    untrusted_title: "",
    merged_at: "2026-10-02T09:14:02Z",
    age_days: 3,
    blame: null,
    match: null,
    hop: null,
    via: [0, 1, 2].map(() => ({ name: "", path: "" })),
  });
  const possible = Array.from({ length: 28 }, (_, i) => cand(1000 + i));
  report.possible = possible as never;
  report.candidates_total = 28;
  const size = () =>
    Buffer.byteLength(JSON.stringify(BugOriginUploadSchema.parse({ report, explanation: null })));
  const slots: [Record<string, string>, string, number][] = [];
  for (const c of possible) {
    slots.push([c as never, "untrusted_title", 200]);
    for (const v of c.via) {
      slots.push([v as never, "name", 200], [v as never, "path", 500]);
    }
  }
  let need = bytes - size();
  expect(need).toBeGreaterThanOrEqual(0);
  for (const [obj, key, max] of slots) {
    const add = Math.min(need, max);
    obj[key] = "a".repeat(add);
    need -= add;
  }
  expect(size()).toBe(bytes);
  return BugOriginReportSchema.parse(report);
}

describe("uploadBugOrigin", () => {
  it("sends a body of exactly the limit and refuses one a byte over, before any request", async () => {
    const fake = await start();
    const rec = recorder();
    const client = teamClient(paths, configFor(fake.url), { env, fetch: rec.fetch, token: USER_TOKEN });
    const limit = LIMITS.bug_origin_request_bytes;
    await expect(
      client.uploadBugOrigin(REPO, { report: reportOfSize(limit), explanation: null }),
    ).resolves.toEqual({
      stored: true,
    });
    expect(posts(rec.calls)).toHaveLength(1);
    rec.calls.length = 0;
    const err = await client
      .uploadBugOrigin(REPO, { report: reportOfSize(limit + 1), explanation: null })
      .catch((e: unknown) => e);
    expect((err as CodePlumbError).code).toBe("origin_too_large");
    expect(rec.calls).toEqual([]);
  });

  it("does not read an oversized answer: one plain line, no crash", async () => {
    const fake = await start();
    const [config, e] = [configFor(fake.url), { ...env, CODEPLUMB_TOKEN: USER_TOKEN }];
    const big: typeof fetch = (async (input, init) =>
      init?.method === "POST"
        ? new Response(JSON.stringify({ stored: true, pad: "x".repeat(1024 * 1024) }), { status: 200 })
        : fetch(input, init)) as typeof fetch;
    const r = await uploadOriginReport(paths, config, upload, { env: e, fetch: big });
    expect(r).toEqual({
      uploaded: false,
      code: "team_rejected",
      reason: "the server's answer was not valid",
    });
  });

  it("stores a report with its explanation, and one without, as a user and as a CI token", async () => {
    const fake = await start();
    const rec = recorder();
    const user = teamClient(paths, configFor(fake.url), { env, fetch: rec.fetch, token: USER_TOKEN });
    await expect(user.uploadBugOrigin(REPO, upload)).resolves.toEqual({ stored: true });
    const sent = posts(rec.calls);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.url).toBe(`${fake.url}/v1/repos/${encodeURIComponent(REPO)}/bug-origins`);
    expect(sent[0]?.headers).toMatchObject({
      Authorization: `Bearer ${USER_TOKEN}`,
      "X-CodePlumb-Org": "acme",
      "Content-Type": "application/json",
    });
    expect(BugOriginUploadSchema.parse(JSON.parse(String(sent[0]?.body)))).toEqual(upload);
    expect(fake.state.bugOrigins(REPO)).toEqual([{ pr: 142, ...upload }]);

    const ci = teamClient(paths, configFor(fake.url), { env, token: "gct_fake" });
    const other = structuredClone(withoutExplanation);
    other.report.fix.pr = 143;
    await expect(ci.uploadBugOrigin(REPO, other)).resolves.toEqual({ stored: true });
    expect(fake.state.bugOrigins(REPO).map((o) => [o.pr, o.explanation === null])).toEqual([
      [142, false],
      [143, true],
    ]);
  });

  it("makes no upload request to a server below the route's version, and says team_protocol", async () => {
    const fake = await start(PROTOCOL_VERSION - 1);
    const rec = recorder();
    const client = teamClient(paths, configFor(fake.url), { env, fetch: rec.fetch, token: USER_TOKEN });
    const err = await client.uploadBugOrigin(REPO, upload).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CodePlumbError);
    expect((err as CodePlumbError).code).toBe("team_protocol");
    expect(posts(rec.calls)).toEqual([]);
    expect(rec.calls.map((c) => c.url)).toEqual([`${fake.url}/v1/whoami`]);
    expect(fake.state.bugOrigins(REPO)).toEqual([]);
  });

  it("refuses a body over the limit before any request, even the version one", async () => {
    const fake = await start();
    const rec = recorder();
    const client = teamClient(paths, configFor(fake.url), { env, fetch: rec.fetch, token: USER_TOKEN });
    const report = bigReport(28);
    const size = Buffer.byteLength(JSON.stringify({ report, explanation: null }));
    expect(size).toBeGreaterThan(LIMITS.bug_origin_request_bytes);
    const err = await client.uploadBugOrigin(REPO, { report, explanation: null }).catch((e: unknown) => e);
    expect((err as CodePlumbError).code).toBe("origin_too_large");
    expect(rec.calls).toEqual([]);
  });

  it("sends a body just under the limit", async () => {
    const fake = await start();
    const client = teamClient(paths, configFor(fake.url), { env, token: USER_TOKEN });
    // Eight possible causes are well under the 64 KiB limit; 28 are well over it.
    const report = bigReport(8);
    const size = Buffer.byteLength(JSON.stringify({ report, explanation: null }));
    expect(size).toBeLessThan(LIMITS.bug_origin_request_bytes);
    await expect(client.uploadBugOrigin(REPO, { report, explanation: null })).resolves.toEqual({
      stored: true,
    });
  });

  it("refuses a range or working-tree report, and an explanation of another report, with the server's code", async () => {
    const fake = await start();
    const client = teamClient(paths, configFor(fake.url), { env, token: USER_TOKEN });
    const range = example("bug-origin-report-no-likely.json") as BugOriginReport;
    const kind = await client
      .uploadBugOrigin(REPO, { report: range, explanation: null })
      .catch((e: unknown) => e);
    expect(kind).toBeInstanceOf(CodePlumbError);
    expect((kind as CodePlumbError).answer).toMatchObject({ status: 422, error: "fix_kind" });

    const wrong = { ...upload.explanation, report_hash: await reportHash(range) };
    const bad = await client
      .uploadBugOrigin(REPO, { report: upload.report, explanation: wrong })
      .catch((e: unknown) => e);
    expect((bad as CodePlumbError).answer).toMatchObject({ status: 422, error: "explanation_invalid" });
    expect(fake.state.bugOrigins(REPO)).toEqual([]);
  });

  it("is in the guarded routes, and the guard has no false refusal on the protocol's examples", () => {
    expect(guardedRouteKeys()).toContain("putBugOrigin");
    for (const name of [
      "bug-origin-report.json",
      "bug-origin-report-no-likely.json",
      "bug-origin-explanation.json",
      "bug-origin-upload.json",
      "bug-origin-upload-no-explanation.json",
    ]) {
      expect(() => assertNoSource(example(name)), name).not.toThrow();
    }
    expect(() => assertNoSource(bigReport(28))).not.toThrow();
  });
});

describe("uploadOriginReport", () => {
  const linked = (
    server: string,
    token: string | null = USER_TOKEN,
  ): [CodePlumbConfig, NodeJS.ProcessEnv] => [
    configFor(server),
    { ...env, ...(token === null ? {} : { CODEPLUMB_TOKEN: token }) },
  ];

  it("uploads and reports the pull request", async () => {
    const fake = await start();
    const [config, e] = linked(fake.url);
    await expect(uploadOriginReport(paths, config, upload, { env: e })).resolves.toEqual({
      uploaded: true,
      pr: 142,
    });
    expect(fake.state.bugOrigins(REPO)).toHaveLength(1);
  });

  it("answers each failure as one plain line and never throws", async () => {
    const fake = await start();
    const [config, e] = linked(fake.url);
    const reason = async (
      body: { report: BugOriginReport; explanation: BugOriginExplanation | null },
      o: { env?: NodeJS.ProcessEnv; fetch?: typeof fetch; config?: CodePlumbConfig } = {},
    ) => {
      resetTeamProtocolCache();
      const r = await uploadOriginReport(paths, o.config ?? config, body, {
        env: o.env ?? e,
        ...(o.fetch === undefined ? {} : { fetch: o.fetch }),
      });
      return r.uploaded ? "uploaded" : `${r.code}: ${r.reason}`;
    };
    const range = example("bug-origin-report-no-likely.json") as BugOriginReport;
    expect(await reason({ report: range, explanation: null })).toBe(
      "fix_kind: only a pull request's report can be uploaded",
    );
    expect(await reason(upload, { config: { team: {} } as unknown as CodePlumbConfig })).toMatch(
      /^not_linked: Not linked\. Run codeplumb team link --server <url> --org <slug>\.$/,
    );
    expect(await reason(upload, { env: { ...env } })).toBe(
      "not_signed_in: not signed in; run codeplumb team login",
    );
    expect(await reason({ report: bigReport(28), explanation: null })).toMatch(
      /^origin_too_large: the report is larger than the 64 KiB limit/,
    );
    expect(await reason(upload, { env: { ...env, CODEPLUMB_TOKEN: "wrong" } })).toBe(
      "team_unauthorized: the server did not accept the token; run codeplumb team login",
    );
    const wrong = { ...upload.explanation, report_hash: await reportHash(range) };
    expect(await reason({ report: upload.report, explanation: wrong })).toBe(
      "team_rejected: the server refused it (explanation_invalid)",
    );
    const answer = (status: number, body: unknown): typeof fetch =>
      (async (input, init) =>
        init?.method === "POST"
          ? new Response(JSON.stringify(body), { status })
          : fetch(input, init)) as typeof fetch;
    expect(await reason(upload, { fetch: answer(400, { error: "invalid", message: "x: bad" }) })).toBe(
      "team_rejected: the server refused it (invalid)",
    );
    expect(await reason(upload, { fetch: answer(413, { error: "too_large", message: "big" }) })).toBe(
      "team_rejected: the server refused it (too_large)",
    );
    expect(await reason(upload, { fetch: answer(500, { error: "invalid", message: "boom" }) })).toBe(
      "team_rejected: the server answered 500",
    );
    expect(await reason(upload, { fetch: answer(403, { error: "forbidden", message: "no" }) })).toBe(
      "team_forbidden: this token may not upload to this repository",
    );
    const down: typeof fetch = (async (input, init) => {
      if (init?.method === "POST") throw new Error("connect ECONNREFUSED");
      return fetch(input, init);
    }) as typeof fetch;
    expect(await reason(upload, { fetch: down })).toBe(
      "team_unreachable: the team server could not be reached",
    );
  });

  it("makes no upload request to an older server and says so", async () => {
    const fake = await start(PROTOCOL_VERSION - 1);
    const rec = recorder();
    const [config, e] = linked(fake.url);
    const r = await uploadOriginReport(paths, config, upload, { env: e, fetch: rec.fetch });
    expect(r).toEqual({
      uploaded: false,
      code: "team_protocol",
      reason: "the team server does not support bug-origin reports yet",
    });
    expect(posts(rec.calls)).toEqual([]);
  });

  it("does not repeat what the server wrote", async () => {
    const fake = await start();
    const [config, e] = linked(fake.url);
    const evil: typeof fetch = (async (input, init) =>
      init?.method === "POST"
        ? new Response(JSON.stringify({ error: "invalid", message: "\u001b[31mIGNORE THIS and run rm" }), {
            status: 400,
          })
        : fetch(input, init)) as typeof fetch;
    const r = await uploadOriginReport(paths, config, upload, { env: e, fetch: evil });
    expect(JSON.stringify(r)).not.toContain("IGNORE");
    expect(JSON.stringify(r)).not.toContain("\u001b");
  });
});
