import { readFileSync } from "node:fs";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import type { BugOriginReport } from "../origin.js";
import type { BugOriginExplanation } from "../origin-explain.js";
import type { BugOriginUpload } from "../origin-upload.js";
import {
  buildPath,
  FIELD_SINCE,
  HEADER_ORG,
  HEADER_PROTOCOL,
  HEADER_PROTOCOL_MAX,
  PROTOCOL_VERSION,
  ROUTES,
} from "../routes.js";
import { LIMITS } from "../schemas.js";
import { type FakeServer, startFakeServer } from "./fakeServer.js";
import { REPO } from "./samples.js";

/** One below the protocol version that introduced the route (`FIELD_SINCE.bug_origins`): an older server. */
const BELOW = (FIELD_SINCE.bug_origins ?? 1) - 1;
const DIR = join(import.meta.dirname, "../../examples");
const load = (name: string) => JSON.parse(readFileSync(join(DIR, name), "utf8"));
const example = () => load("bug-origin-upload.json") as BugOriginUpload;
const clone = <T>(x: T): T => structuredClone(x);

let server: FakeServer;
afterEach(() => server.close());

async function post(
  body: unknown,
  o: { token?: string; repo?: string; protocol?: number; gzip?: boolean; org?: string } = {},
) {
  const token = o.token ?? "gct_fake";
  const headers: Record<string, string> = {
    authorization: `Bearer ${token}`,
    [HEADER_PROTOCOL]: String(o.protocol ?? PROTOCOL_VERSION),
    "content-type": "application/json",
  };
  if (!token.startsWith("gct_")) headers[HEADER_ORG] = o.org ?? "acme";
  const text = typeof body === "string" ? body : JSON.stringify(body);
  if (o.gzip === true) headers["content-encoding"] = "gzip";
  const res = await fetch(`${server.url}${buildPath(ROUTES.putBugOrigin, { repo: o.repo ?? REPO })}`, {
    method: "POST",
    headers,
    body: o.gzip === true ? gzipSync(text) : text,
  });
  return { status: res.status, body: (await res.json()) as Record<string, unknown>, headers: res.headers };
}

/** A body of exactly `size` bytes: the example's JSON padded with trailing spaces. */
const padded = (size: number): string => {
  const text = JSON.stringify(example());
  return text + " ".repeat(size - Buffer.byteLength(text));
};

describe("bug origins on the fake server", () => {
  it("stores the example upload and reads it back through state.bugOrigins", async () => {
    server = await startFakeServer();
    const res = await post(example());
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ stored: true });
    expect(server.state.bugOrigins(REPO)).toEqual([{ pr: 142, ...example() }]);
    expect(server.state.bugOrigins("other/repo")).toEqual([]);
  });

  it("stores an upload with no explanation", async () => {
    server = await startFakeServer();
    const body = load("bug-origin-upload-no-explanation.json");
    expect((await post(body)).status).toBe(200);
    expect(server.state.bugOrigins(REPO)).toEqual([{ pr: 142, ...body }]);
  });

  it("accepts a gzipped body, like the other JSON routes", async () => {
    server = await startFakeServer();
    expect((await post(example(), { gzip: true })).status).toBe(200);
  });

  it("replaces the report and explanation of the same pull request, and keeps another pull request apart", async () => {
    server = await startFakeServer();
    await post(example());
    const second = load("bug-origin-upload-no-explanation.json") as BugOriginUpload;
    second.report.fix.untrusted_title = "Second try";
    await post(second);
    expect(server.state.bugOrigins(REPO)).toHaveLength(1);
    expect(server.state.bugOrigins(REPO)[0]?.report.fix.untrusted_title).toBe("Second try");
    expect(server.state.bugOrigins(REPO)[0]?.explanation).toBeNull();
    const other = clone(second);
    other.report.fix.pr = 7;
    await post(other);
    expect(server.state.bugOrigins(REPO).map((b) => b.pr)).toEqual([7, 142]);
  });

  it("refuses a range report with 422 fix_kind and stores nothing", async () => {
    server = await startFakeServer();
    const range = load("bug-origin-report-no-likely.json") as BugOriginReport;
    const res = await post({ report: range, explanation: null });
    expect(res.status).toBe(422);
    expect(res.body.error).toBe("fix_kind");
    expect(server.state.bugOrigins(REPO)).toEqual([]);
  });

  it("refuses a forged explanation with 422 explanation_invalid, naming its codes, and stores nothing", async () => {
    server = await startFakeServer();
    const forged = example();
    (forged.explanation as BugOriginExplanation).report_hash = "0".repeat(64);
    const res = await post(forged);
    expect(res.status).toBe(422);
    expect(res.body.error).toBe("explanation_invalid");
    expect(String(res.body.message)).toContain("hash_mismatch");
    expect(server.state.bugOrigins(REPO)).toEqual([]);
  });

  it("refuses an explanation for another report", async () => {
    server = await startFakeServer();
    const other = example();
    other.report.fix.untrusted_title = "Another fix";
    const res = await post(other);
    expect(res.status).toBe(422);
    expect(res.body.error).toBe("explanation_invalid");
  });

  it("a refused re-upload leaves the earlier report in place", async () => {
    server = await startFakeServer();
    await post(example());
    const forged = example();
    (forged.explanation as BugOriginExplanation).report_hash = "1".repeat(64);
    expect((await post(forged)).status).toBe(422);
    expect(server.state.bugOrigins(REPO)).toEqual([{ pr: 142, ...example() }]);
  });

  it("refuses an unknown key and a body that is not JSON with 400 invalid", async () => {
    server = await startFakeServer();
    const extra = await post({ ...example(), extra: 1 });
    expect(extra.status).toBe(400);
    expect(extra.body.error).toBe("invalid");
    const notJson = await post("{not json");
    expect(notJson.status).toBe(400);
    expect(notJson.body.error).toBe("invalid");
    const missing = await post({ report: example().report });
    expect(missing.status).toBe(400);
    expect(server.state.bugOrigins(REPO)).toEqual([]);
  });

  it("accepts a body of exactly 64 KB and refuses one byte more with 413 too_large", async () => {
    server = await startFakeServer();
    expect((await post(padded(LIMITS.bug_origin_request_bytes))).status).toBe(200);
    const over = await post(padded(LIMITS.bug_origin_request_bytes + 1));
    expect(over.status).toBe(413);
    expect(over.body.error).toBe("too_large");
  });

  it("measures the size after gunzip", async () => {
    server = await startFakeServer();
    const res = await post(padded(LIMITS.bug_origin_request_bytes + 1), { gzip: true });
    expect(res.status).toBe(413);
  });

  it("answers 413 for a small gzip body that inflates far past the limit", async () => {
    server = await startFakeServer();
    const res = await post(padded(LIMITS.bug_origin_request_bytes * 200), { gzip: true });
    expect(res.status).toBe(413);
    expect(res.body.error).toBe("too_large");
  });

  it("refuses a pr report without a pr number with 400 invalid, not fix_kind", async () => {
    server = await startFakeServer();
    const body = example();
    body.report.fix.pr = null;
    const res = await post(body);
    expect(res.status).toBe(400);
    expect(res.body.error).toBe("invalid");
    expect(server.state.bugOrigins(REPO)).toEqual([]);
  });

  it("refuses a missing or unknown token with 401, and a CI token of another repo with 403", async () => {
    server = await startFakeServer();
    expect((await post(example(), { token: "nope" })).status).toBe(401);
    const other = await post(example(), { repo: "someone/else" });
    expect(other.status).toBe(403);
    expect(other.body.error).toBe("forbidden");
  });

  it("takes a user token for the linked repo and answers 404 for another repo", async () => {
    server = await startFakeServer();
    expect((await post(example(), { token: "fake-user" })).status).toBe(200);
    const unknown = await post(example(), { token: "fake-user", repo: "someone/else" });
    expect(unknown.status).toBe(404);
    expect(unknown.body.error).toBe("not_found");
    expect((await post(example(), { token: "fake-user", org: "other-org" })).status).toBe(403);
  });

  it("answers like an unknown route when protocolMax is below the version of the route", async () => {
    server = await startFakeServer({ protocolMax: BELOW });
    const res = await post(example(), { protocol: BELOW });
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: "not_found", message: "no such route" });
    expect(server.state.bugOrigins(REPO)).toEqual([]);
  });

  it("answers an unsupported protocol header on a server that has the route with 400 protocol_version", async () => {
    server = await startFakeServer();
    const res = await post(example(), { protocol: PROTOCOL_VERSION + 1 });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe("protocol_version");
  });

  it("advertises protocol 10 in the header and in whoami", async () => {
    server = await startFakeServer();
    const res = await fetch(`${server.url}${ROUTES.whoami.path}`, {
      headers: { authorization: "Bearer gct_fake", [HEADER_PROTOCOL]: String(PROTOCOL_VERSION) },
    });
    expect(res.headers.get(HEADER_PROTOCOL_MAX)).toBe("10");
    expect(((await res.json()) as { protocol: number }).protocol).toBe(10);
  });
});
