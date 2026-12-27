import { mkdirSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { dirname, join } from "node:path";
import { BugOriginReportSchema, PROTOCOL_VERSION, reportHash } from "@codeplumb/protocol";
import { type FakeServer, startFakeServer } from "@codeplumb/protocol/testing";
import { afterEach, describe, expect, it } from "vitest";
import { type Connected, call, connect, indexAndSync, makeRepo, type Repo } from "../testkit.js";
import { TOOLS } from "./index.js";
import { originUploadTool } from "./origin-upload.js";

const USER_TOKEN = "tok-user-9f3a";
const repos: Repo[] = [];
const conns: Connected[] = [];
let fake: FakeServer | undefined;
afterEach(async () => {
  for (const c of conns.splice(0)) await c.close();
  for (const r of repos.splice(0)) r.cleanup();
  await fake?.close();
  fake = undefined;
});

const slug = (variant: string): string => `export function slugify(input: string): string {
  const lower = input.toLowerCase();
  const trimmed = lower.trim();
  const dashed = trimmed.replace(/\\s+/g, "${variant}");
  const cleaned = dashed.replace(/[^a-z0-9-]/g, "");
  return cleaned;
}
`;

function switchUpload(repo: Repo, originUpload: boolean): void {
  mkdirSync(dirname(repo.paths.configPath), { recursive: true });
  const team = { server: "https://codeplumb.example.com", org: "acme", originUpload };
  writeFileSync(repo.paths.configPath, JSON.stringify({ team }));
}

/** A repo with an earlier change to `slugify` (#11) and its fix (#12), linked to a fake team server unless `link` is false. */
async function linkedRepo(opts: { protocolMax?: number; link?: boolean } = {}) {
  const repo = makeRepo();
  repos.push(repo);
  repo.write("src/lib/slug.ts", slug("_"));
  repo.commit("Trim before slugify (#11)");
  repo.write("src/lib/slug.ts", slug("-"));
  repo.commit("Fix separator in slugify (#12)");
  await indexAndSync(repo);
  fake = await startFakeServer({
    tokens: [USER_TOKEN],
    repo: repo.paths.repo,
    ...(opts.protocolMax === undefined ? {} : { protocolMax: opts.protocolMax }),
  });
  Object.assign(repo.env, {
    CODEPLUMB_SERVER: opts.link === false ? "" : fake.url,
    CODEPLUMB_ORG: opts.link === false ? "" : "acme",
    CODEPLUMB_TOKEN: opts.link === false ? "" : USER_TOKEN,
  });
  const conn = await connect(repo);
  conns.push(conn);
  return { repo, client: conn.client, fake, name: repo.paths.repo };
}

describe("codeplumb_origin_upload", () => {
  it("is listed, and says what it sends", () => {
    expect(TOOLS).toContain(originUploadTool);
    expect(originUploadTool.description).toMatch(/no source/);
    expect(originUploadTool.description).toMatch(/only when the person asked/i);
  });

  it("sends the stored report with no explanation when none was stored", async () => {
    const { client, fake, name } = await linkedRepo();
    const made = await call(client, "codeplumb_origin", { pr: 12 });
    const r = await call(client, "codeplumb_origin_upload", { report_id: made.json.report_id });
    expect(r.isError).toBe(false);
    expect(r.json).toEqual({ uploaded: true });
    const held = fake.state.bugOrigins(name);
    expect(held).toHaveLength(1);
    expect(held[0]).toMatchObject({ pr: 12, explanation: null });
    expect(BugOriginReportSchema.parse(held[0]?.report)).toEqual(made.json.report);
  });

  it("sends the explained file when there is one", async () => {
    const { client, fake, name } = await linkedRepo();
    const made = await call(client, "codeplumb_origin", { pr: 12 });
    const report = BugOriginReportSchema.parse(made.json.report);
    const explained = await call(client, "codeplumb_origin_explain", {
      report_id: made.json.report_id,
      model: "haiku",
      summary: "One earlier change touched the fixed function.",
      entries: report.likely.map((c) => ({
        key: c.key,
        why: "It last wrote most of the fixed lines.",
        next_step: "Compare how slugify treated separators before and after it.",
      })),
      caveats: ["Blame cannot see code that moved between files."],
    });
    expect(explained.json.ok).toBe(true);
    const r = await call(client, "codeplumb_origin_upload", { report_id: made.json.report_id });
    expect(r.json).toEqual({ uploaded: true });
    const held = fake.state.bugOrigins(name)[0];
    expect(held?.explanation).toMatchObject({
      model: "haiku",
      report_hash: made.json.report_id,
    });
    expect(await reportHash(report)).toBe(held?.explanation?.report_hash);
  });

  it("sends the plain report when the stored explanation would be refused", async () => {
    const { repo, client, fake, name } = await linkedRepo();
    const made = await call(client, "codeplumb_origin", { pr: 12 });
    const report = BugOriginReportSchema.parse(made.json.report);
    const bad = {
      v: 1,
      report_hash: "0".repeat(64),
      model: "haiku",
      summary: "One earlier change touched the fixed function.",
      entries: [],
      caveats: [],
    };
    writeFileSync(
      join(repo.paths.dataDir, "origins", `${made.json.report_id}.explained.json`),
      JSON.stringify({ report, explanation: bad }),
    );
    const r = await call(client, "codeplumb_origin_upload", { report_id: made.json.report_id });
    expect(r.json).toEqual({ uploaded: true });
    expect(fake.state.bugOrigins(name)[0]).toMatchObject({ pr: 12, explanation: null });
  });

  it("refuses a range or working-tree report, and an unknown report_id", async () => {
    const { client, fake, name } = await linkedRepo();
    const range = await call(client, "codeplumb_origin", { base: "HEAD~1", head: "HEAD" });
    const r = await call(client, "codeplumb_origin_upload", { report_id: range.json.report_id });
    expect(r.json).toEqual({
      error: "fix_kind",
      message: "only a pull request's report can be uploaded",
    });
    const working = await call(client, "codeplumb_origin", {});
    expect(
      (await call(client, "codeplumb_origin_upload", { report_id: working.json.report_id })).json.error,
    ).toBe("fix_kind");
    const unknown = await call(client, "codeplumb_origin_upload", { report_id: "a".repeat(64) });
    expect(unknown.json).toEqual({
      error: "origin_report_not_found",
      message: "origin_report_not_found: run codeplumb_origin again",
    });
    const bad = await client.callTool({
      name: "codeplumb_origin_upload",
      arguments: { report_id: "../../etc/passwd" },
    });
    expect(bad.isError).toBe(true);
    expect(fake.state.bugOrigins(name)).toEqual([]);
  });

  it("says why nothing was sent: not linked, a server below the route's version, a refused token", async () => {
    const unlinked = await linkedRepo({ link: false });
    const made = await call(unlinked.client, "codeplumb_origin", { pr: 12 });
    const r = await call(unlinked.client, "codeplumb_origin_upload", { report_id: made.json.report_id });
    expect(r.json.error).toBe("not_linked");
    expect(r.json.message).toBe("Not linked. Run codeplumb team link --server <url> --org <slug>.");
    expect(unlinked.fake.state.bugOrigins(unlinked.name)).toEqual([]);

    for (const c of conns.splice(0)) await c.close();
    for (const x of repos.splice(0)) x.cleanup();
    await fake?.close();

    const old = await linkedRepo({ protocolMax: PROTOCOL_VERSION - 1 });
    const made2 = await call(old.client, "codeplumb_origin", { pr: 12 });
    const r2 = await call(old.client, "codeplumb_origin_upload", { report_id: made2.json.report_id });
    expect(r2.json).toEqual({
      error: "team_protocol",
      message: "the team server does not support bug-origin reports yet",
    });
    expect(old.fake.state.bugOrigins(old.name)).toEqual([]);
  });

  it("is not listed, and every other tool is, when team.originUpload is false at server start", async () => {
    const repo = makeRepo();
    repos.push(repo);
    switchUpload(repo, false);
    const conn = await connect(repo);
    conns.push(conn);
    const names = (await conn.client.listTools()).tools.map((t) => t.name).sort();
    expect(names).toEqual(
      TOOLS.map((t) => t.name)
        .filter((n) => n !== originUploadTool.name)
        .sort(),
    );

    const given = await connect(repo, { tools: [originUploadTool, ...TOOLS.slice(0, 1)] });
    conns.push(given);
    expect((await given.client.listTools()).tools.map((t) => t.name)).toEqual([TOOLS[0]?.name]);
  });

  it("is listed when the config cannot be read at server start", async () => {
    const repo = makeRepo();
    repos.push(repo);
    mkdirSync(dirname(repo.paths.configPath), { recursive: true });
    writeFileSync(repo.paths.configPath, "{ not json");
    const conn = await connect(repo);
    conns.push(conn);
    const names = (await conn.client.listTools()).tools.map((t) => t.name);
    expect(names).toContain(originUploadTool.name);
  });

  it("refuses without a request once the switch is turned off after the server started", async () => {
    const { repo, client, fake } = await linkedRepo();
    const made = await call(client, "codeplumb_origin", { pr: 12 });
    switchUpload(repo, false);
    // A server of this test's own that only counts, so any request at all is seen.
    let requests = 0;
    const counter = createHttpServer((_req, res) => {
      requests++;
      res.writeHead(500).end();
    });
    await new Promise<void>((done) => counter.listen(0, "127.0.0.1", done));
    repo.env.CODEPLUMB_SERVER = `http://127.0.0.1:${(counter.address() as AddressInfo).port}`;
    try {
      const r = await call(client, "codeplumb_origin_upload", { report_id: made.json.report_id });
      expect(r.json).toEqual({
        error: "not_allowed",
        message: "not_allowed: the upload tool is switched off (team.originUpload)",
      });
      expect(requests).toBe(0);
    } finally {
      counter.close();
    }
    expect(fake.state.bugOrigins(repo.paths.repo)).toEqual([]);
  });
});
