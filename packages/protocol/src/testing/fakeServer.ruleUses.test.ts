import { afterEach, describe, expect, it } from "vitest";
import { encodeTarget } from "../ids.js";
import { mainSnapshotRecords, splitIntoParts } from "../parts.js";
import {
  buildPath,
  FIELD_SINCE,
  HEADER_PART_COUNT,
  HEADER_PROTOCOL,
  HEADER_TARGET,
  PROTOCOL_VERSION,
  ROUTES,
} from "../routes.js";
import type { PartRecord, RuleUse } from "../schemas.js";
import { type FakeServer, startFakeServer } from "./fakeServer.js";
import { REPO, snapshot } from "./samples.js";

/** One below the protocol version that introduced rule-use records (`FIELD_SINCE.rule_uses`): an older server. */
const BELOW = (FIELD_SINCE.rule_uses ?? 1) - 1;
const LIMITS = { part_max_records: 2000, part_max_bytes: 1_048_576 };
const CI = { authorization: "Bearer gct_fake" };
const uses: RuleUse[] = [
  { rule: "no-lodash", uses: 0, files: 0 },
  { rule: "no-moment", uses: 12, files: 5 },
];

let server: FakeServer;
afterEach(() => server.close());

async function upload(
  ruleUses: RuleUse[],
  o: { protocol?: number; countOf?: number; records?: PartRecord[] } = {},
): Promise<{ begin: number; status: string; error?: string }> {
  const protocol = o.protocol ?? PROTOCOL_VERSION;
  const headers = { ...CI, [HEADER_PROTOCOL]: String(protocol) };
  const snap = { ...snapshot(), rule_uses: ruleUses };
  const records = o.records ?? mainSnapshotRecords(snap);
  const counts = {
    workspaces: 1,
    files: 1,
    symbols: 1,
    edges: 1,
    adapter_nodes: 1,
    ...(protocol >= 8 ? { rule_uses: o.countOf ?? ruleUses.length } : {}),
  };
  const begun = await fetch(`${server.url}${buildPath(ROUTES.beginUpload, { repo: REPO })}`, {
    method: "POST",
    headers: { ...headers, "content-type": "application/json", [HEADER_TARGET]: encodeTarget("main") },
    body: JSON.stringify({ kind: "main", sha: snap.sha, counts }),
  });
  if (begun.status !== 202) return { begin: begun.status, status: "", error: await begun.text() };
  const id = ((await begun.json()) as { upload_id: string }).upload_id;
  const parts = splitIntoParts(records, LIMITS);
  for (const [i, part] of parts.entries()) {
    const res = await fetch(`${server.url}${buildPath(ROUTES.putPart, { id, n: i + 1 })}`, {
      method: "PUT",
      headers: {
        ...headers,
        "content-encoding": "gzip",
        "content-type": "application/x-ndjson",
        [HEADER_PART_COUNT]: String(parts.length),
      },
      body: part,
    });
    if (res.status !== 202) return { begin: 202, status: `part ${res.status}`, error: await res.text() };
  }
  const status = await fetch(`${server.url}${buildPath(ROUTES.uploadStatus, { id })}`, { headers });
  const body = (await status.json()) as { status: string; error?: string };
  return { begin: 202, status: body.status, ...(body.error === undefined ? {} : { error: body.error }) };
}

describe("fake server: rule-use records", () => {
  it("stores the l records of a main upload at the current version", async () => {
    server = await startFakeServer();
    expect(await upload(uses)).toMatchObject({ begin: 202, status: "done" });
    expect(server.state.snapshots.get(REPO)?.rule_uses).toEqual(uses);
  });

  it("stores no rule uses for an upload without any", async () => {
    server = await startFakeServer();
    expect(await upload([])).toMatchObject({ status: "done" });
    expect(server.state.snapshots.get(REPO)?.rule_uses).toBeUndefined();
  });

  it("fails an upload whose count differs from its records", async () => {
    server = await startFakeServer();
    expect(await upload(uses, { countOf: 1 })).toMatchObject({ status: "failed", error: "counts differ" });
  });

  it("fails an upload whose records are not sorted by rule id", async () => {
    server = await startFakeServer();
    const records = mainSnapshotRecords({ ...snapshot(), rule_uses: uses });
    const l = records.filter((r) => r.t === "l");
    const rest = records.filter((r) => r.t !== "l");
    const result = await upload(uses, { records: [...rest, ...l.reverse()] });
    expect(result.status).toBe("failed");
    expect(result.error).toMatch(/sorted by rule id/);
  });

  it("refuses the count below the version that introduced it", async () => {
    server = await startFakeServer({ protocolMax: BELOW });
    // a current client's header would be refused as too new; the count itself is what an older server must refuse
    const headers = { ...CI, [HEADER_PROTOCOL]: String(BELOW) };
    const begun = await fetch(`${server.url}${buildPath(ROUTES.beginUpload, { repo: REPO })}`, {
      method: "POST",
      headers: { ...headers, "content-type": "application/json", [HEADER_TARGET]: encodeTarget("main") },
      body: JSON.stringify({
        kind: "main",
        sha: snapshot().sha,
        counts: { workspaces: 1, files: 1, symbols: 1, edges: 1, adapter_nodes: 1, rule_uses: 2 },
      }),
    });
    expect(begun.status).toBe(400);
    expect(await begun.text()).toMatch(/unrecognized key rule_uses/);
  });

  it("refuses the tag below the version that introduced it", async () => {
    server = await startFakeServer({ protocolMax: BELOW });
    const result = await upload(uses, { protocol: BELOW });
    expect(result.status).toBe("part 400");
    expect(result.error).toMatch(/unrecognized record tag l/);
    expect(server.state.snapshots.get(REPO)).toBeUndefined();
  });

  it("takes the same upload without rule uses below that version", async () => {
    server = await startFakeServer({ protocolMax: BELOW });
    const records = mainSnapshotRecords(snapshot());
    expect(await upload([], { protocol: BELOW, records })).toMatchObject({ status: "done" });
  });
});
