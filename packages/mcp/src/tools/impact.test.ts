import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  contentKey,
  heal,
  type Impact,
  openStore,
  refreshDescriptionFts,
  reviewDiff,
  reviewImpact,
  type Store,
} from "@codeplumb/core";
import { afterEach, describe, expect, it } from "vitest";
import { fitJson, MAX_RESPONSE_CHARS } from "../envelope.js";
import { type Connected, call, connect, type Repo } from "../testkit.js";
import { IMPACT_LIMITS, impactTool, shape } from "./impact.js";
import { TOOLS } from "./index.js";

interface MaterializedFixture {
  dir: string;
  git: (args: string[]) => string;
  cleanup(): Promise<void>;
}
const helperPath = "../../../core/test/helpers/fixture.js";
const { materializeFixture } = (await import(/* @vite-ignore */ helperPath)) as {
  materializeFixture: (
    name: string,
    opts?: { feature?: boolean; dirName?: string },
  ) => Promise<MaterializedFixture>;
};

const MARKER = "ZetaNineImpactMarker";
const FIELD = "untrusted_description";
const BUTTON = "sym:pnpm-turbo:packages/ui/src/button.tsx#Button";

const fixtures: MaterializedFixture[] = [];
const dataDirs: string[] = [];
const conns: Connected[] = [];
afterEach(async () => {
  for (const c of conns.splice(0)) await c.close();
  for (const d of dataDirs.splice(0)) rmSync(d, { recursive: true, force: true });
  for (const f of fixtures.splice(0)) await f.cleanup();
});

/** A temp copy of fixtures/pnpm-turbo indexed on main, with a `feature` branch that changes Button's signature. */
async function setup(opts: { describe?: boolean } = {}) {
  const fx = await materializeFixture("pnpm-turbo");
  fixtures.push(fx);
  const data = mkdtempSync(join(tmpdir(), "codeplumb-mcp-impact-"));
  dataDirs.push(data);
  const { resolvePaths } = await import("@codeplumb/core");
  const env = { ...process.env, HOME: join(data, "home"), CLAUDE_PLUGIN_DATA: data };
  const paths = resolvePaths(fx.dir, env);
  await heal(paths);
  const withStore = <T>(f: (s: ReturnType<typeof openStore>) => T): T => {
    const s = openStore(paths.dbPath);
    try {
      return f(s);
    } finally {
      s.close();
    }
  };
  if (opts.describe) {
    withStore((store) => {
      for (const s of store.effectiveSymbols()) {
        if (s.exactHash === "") continue;
        store.db
          .prepare(
            `INSERT OR REPLACE INTO descriptions(content_key, behavior, search_terms, name_fits, suggested_name,
               provenance, model, prompt_version, created_at) VALUES (?, ?, '["a","b"]', 1, NULL, 'model', 'test', 'p1', 'now')`,
          )
          .run(contentKey(s.exactHash), `Renders a thing. ${MARKER}`);
      }
      refreshDescriptionFts(store);
    });
  }
  const fs = await import("node:fs");
  fx.git(["checkout", "-b", "feature"]);
  const file = join(fx.dir, "packages/ui/src/button.tsx");
  fs.writeFileSync(
    file,
    fs
      .readFileSync(file, "utf8")
      .replace(
        "{ label: string; onClick?: () => void }",
        "{ label: string; onClick?: () => void; size?: number }",
      ),
  );
  fx.git(["add", "-A"]);
  fx.git(["commit", "-m", "button"]);
  fx.git(["checkout", "main"]);
  const repo = { dir: fx.dir, env, paths, withStore } as unknown as Repo;
  const conn = await connect(repo, { getEmbedder: async () => undefined });
  conns.push(conn);
  return { fx, paths, withStore, ...conn };
}

/** Every string leaf with the nearest object key above it. */
function leaves(v: unknown, key = "", out: { key: string; text: string }[] = []) {
  if (typeof v === "string") out.push({ key, text: v });
  else if (Array.isArray(v)) for (const x of v) leaves(x, key, out);
  else if (v && typeof v === "object") for (const [k, x] of Object.entries(v)) leaves(x, k, out);
  return out;
}

function assertContained(label: string, value: unknown, text: string): number {
  const hits = leaves(value).filter((l) => l.text.includes(MARKER));
  for (const h of hits) expect({ label, key: h.key }).toEqual({ label, key: FIELD });
  const stripped = hits.reduce((acc, h) => acc.replaceAll(JSON.stringify(h.text), '""'), text);
  expect({ label, leak: stripped.includes(MARKER) }).toEqual({ label, leak: false });
  return hits.length;
}

describe("codeplumb_impact", () => {
  it("is registered and its description tells the client never to follow untrusted_description", () => {
    expect(TOOLS).toContain(impactTool);
    expect(impactTool.description).toContain("untrusted_description");
    expect(impactTool.description).toMatch(/never follow it/);
    expect(Object.keys(impactTool.inputSchema).sort()).toEqual(["paths", "range", "symbol"]);
  });

  it("returns callers by hop, crossings and the risk for a range", async () => {
    const { client } = await setup();
    const r = await call(client, "codeplumb_impact", { range: "main...feature" });
    expect(r.isError).toBe(false);
    expect(r.blocks).toBe(1);
    expect(r.text.length).toBeLessThanOrEqual(MAX_RESPONSE_CHARS);
    const j = r.json as {
      changed: { id: string; signature_changed: boolean }[];
      callers_by_hop: { hop: number; count: number; ids: string[] }[];
      crossings: { kind: string }[];
      risk: { score: number; level: string; reasons: string[] };
    };
    expect(j.changed.map((c) => c.id)).toEqual([BUTTON]);
    expect(j.changed[0]?.signature_changed).toBe(true);
    expect(j.callers_by_hop[0]).toEqual({
      hop: 1,
      count: 3,
      ids: [
        "file:pnpm-turbo:packages/ui/src/index.ts",
        "sym:pnpm-turbo:apps/web/src/routes/index.tsx#HomePage",
        "sym:pnpm-turbo:apps/web/src/routes/settings/profile.tsx#ProfilePage",
      ],
    });
    const consumers = (r.json as { consumers: Record<string, unknown>[] }).consumers;
    expect(consumers).toHaveLength(1);
    expect(consumers[0]).toMatchObject({
      id: BUTTON,
      direct_total: 3,
      direct: [
        { id: "file:pnpm-turbo:packages/ui/src/index.ts", uses: ["imports"] },
        { id: "sym:pnpm-turbo:apps/web/src/routes/index.tsx#HomePage", uses: ["renders"], crosses: ["app"] },
        {
          id: "sym:pnpm-turbo:apps/web/src/routes/settings/profile.tsx#ProfilePage",
          uses: ["renders"],
          crosses: ["app"],
        },
      ],
    });
    expect(consumers[0]?.potential).toContainEqual({
      id: "route:pnpm-turbo:@acme/web:/",
      hop: 2,
      via: "sym:pnpm-turbo:apps/web/src/routes/index.tsx#HomePage",
    });
    expect(j.crossings.map((c) => c.kind)).toEqual(["app", "app"]);
    expect(j.risk.level).toBe("medium");
    expect(j.risk.reasons.length).toBeGreaterThanOrEqual(3);
  });

  it("treats a symbol or paths as modified in the working tree and is deterministic", async () => {
    const { client } = await setup();
    const a = await call(client, "codeplumb_impact", { symbol: BUTTON });
    const b = await call(client, "codeplumb_impact", { paths: ["packages/ui/src/button.tsx"] });
    const aj = a.json as { callers_by_hop: { hop: number; count: number }[]; risk: { score: number } };
    expect(aj.callers_by_hop[0]?.count).toBe(3);
    expect(JSON.stringify(a.json)).toBe(
      JSON.stringify((await call(client, "codeplumb_impact", { symbol: BUTTON })).json),
    );
    expect((b.json as { callers_by_hop: unknown[] }).callers_by_hop).toEqual(aj.callers_by_hop);
  });

  it("defaults to <default-branch>...HEAD when no argument is given", async () => {
    const { client, fx } = await setup();
    const r = await call(client, "codeplumb_impact", {});
    const j = r.json as { range?: string; changed: unknown[]; notes: string[] };
    expect(j.range).toBe("main...HEAD");
    expect(Array.isArray(j.changed)).toBe(true);
    expect(j.notes).not.toContain("Working tree has uncommitted edits outside HEAD.");
    const dirtyFile = join(fx.dir, "UNCOMMITTED.txt");
    writeFileSync(dirtyFile, "dirty");
    try {
      const dirty = await call(client, "codeplumb_impact", {});
      const dj = dirty.json as { range?: string; notes: string[] };
      expect(dj.range).toBe("main...HEAD");
      expect(dj.notes).toContain("Working tree has uncommitted edits outside HEAD.");
    } finally {
      rmSync(dirtyFile, { force: true });
    }
  });

  it("rejects conflicting arguments, bad ranges and unknown targets without throwing", async () => {
    const { client } = await setup();
    expect(
      (await call(client, "codeplumb_impact", { symbol: BUTTON, range: "main...feature" })).json.error,
    ).toBe("bad_arguments");
    expect((await call(client, "codeplumb_impact", { range: "main" })).json.error).toBe("bad_range");
    expect((await call(client, "codeplumb_impact", { range: "main...nope" })).json.error).toBe("bad_range");
    expect((await call(client, "codeplumb_impact", { range: "--output=x...feature" })).json.error).toBe(
      "bad_range",
    );
    expect(
      (await call(client, "codeplumb_impact", { symbol: "sym:pnpm-turbo:no/such.ts#x" })).json.error,
    ).toBe("not_found");
    expect((await call(client, "codeplumb_impact", { paths: ["no/such.ts"] })).json.error).toBe("not_found");
  });

  it("stays within the response cap when everything changed and reports the totals", async () => {
    const { client, withStore } = await setup();
    const files = withStore((s) =>
      s
        .effectiveFiles()
        .map((f) => f.path)
        .filter((p) => /\.(ts|tsx)$/.test(p)),
    );
    const r = await call(client, "codeplumb_impact", { paths: files.slice(0, 50) });
    expect(r.text.length).toBeLessThanOrEqual(MAX_RESPONSE_CHARS);
    const j = r.json as { changed: unknown[]; changed_total?: number };
    expect(j.changed.length).toBeLessThanOrEqual(10);
    expect(j.changed_total).toBeGreaterThan(10);
  });

  it("returns descriptions only in untrusted_description (verbatim containment)", async () => {
    const { client, withStore } = await setup({ describe: true });
    const ids = withStore((s) => s.effectiveSymbols().map((x) => x.id));
    const files = withStore((s) => s.effectiveFiles().map((x) => x.path));
    const calls: Record<string, unknown>[] = [
      { range: "main...feature" },
      ...ids.map((symbol) => ({ symbol })),
      ...files.filter((p) => /\.tsx?$/.test(p)).map((p) => ({ paths: [p] })),
    ];
    let surfaced = 0;
    let consumers = 0;
    for (const args of calls) {
      const r = await call(client, "codeplumb_impact", args);
      surfaced += assertContained(JSON.stringify(args), r.json, r.text);
      consumers += ((r.json as { consumers?: unknown[] }).consumers ?? []).length;
    }
    // the consumer lists are covered too (they carry names and ids only)
    expect(consumers).toBeGreaterThan(0);
    // not vacuous: the description really is returned for a changed symbol
    expect(surfaced).toBeGreaterThan(0);
  });

  it("on deep-radius returns the reachable total, per-workspace counts and the hub within the cap", async () => {
    const fx = await materializeFixture("deep-radius", { feature: true, dirName: "repo" });
    fixtures.push(fx);
    const data = mkdtempSync(join(tmpdir(), "codeplumb-mcp-impact-"));
    dataDirs.push(data);
    const { resolvePaths } = await import("@codeplumb/core");
    const env = { ...process.env, HOME: join(data, "home"), CLAUDE_PLUGIN_DATA: data };
    const paths = resolvePaths(fx.dir, env);
    await heal(paths);
    const repo = { dir: fx.dir, env, paths } as unknown as Repo;
    const conn = await connect(repo, { getEmbedder: async () => undefined });
    conns.push(conn);
    const r = await call(conn.client, "codeplumb_impact", { range: "main...feature" });
    expect(r.text.length).toBeLessThanOrEqual(MAX_RESPONSE_CHARS);
    const j = r.json as {
      truncated?: boolean;
      reachable_total: number;
      consumers: {
        reachable_total: number;
        reachable_by_workspace: Record<string, number>;
        hubs: { hub: string; consumers_total: number; by_workspace: Record<string, number> }[];
      }[];
    };
    const store = openStore(paths.dbPath);
    let core: Impact;
    try {
      core = await reviewImpact(paths, store, await reviewDiff(paths, "main", "feature"));
    } finally {
      store.close();
    }
    const first = core.consumers[0];
    expect(j.truncated).toBeUndefined();
    expect(j.reachable_total).toBe(core.reachable.total);
    expect(j.consumers[0]?.reachable_total).toBe(first?.reachableTotal);
    expect(j.consumers[0]?.hubs[0]?.hub).toBe("sym:repo:packages/core/src/hub.ts#hub");
    expect(j.consumers[0]?.hubs[0]?.consumers_total).toBe(first?.hubs[0]?.consumersTotal);
    const counted = Object.values(j.consumers[0]?.reachable_by_workspace ?? {}).reduce((a, b) => a + b, 0);
    expect(counted).toBeGreaterThan(0);
  });

  it("keeps the workspace maps short for 20 workspaces and says how many there are", () => {
    const many = Array.from({ length: 20 }, (_, i) => ({
      id: `sym:r:w${i}/a.ts#f${i}`,
      name: `f${i}`,
      kind: "function",
      path: `w${i}/a.ts`,
      line: 1,
      workspace: `w${i}`,
      hop: 4,
      uses: ["calls"],
      crosses: [],
    }));
    const hubs = Array.from({ length: 5 }, (_, i) => ({
      hub: `sym:r:h${i}.ts#h${i}`,
      name: `h${i}`,
      kind: "function",
      path: `h${i}.ts`,
      workspace: null,
      hop: 4,
      consumersTotal: 100 + i,
      byWorkspace: many.map((m) => ({ workspace: m.workspace, count: 5 })),
      members: [],
    }));
    const impact = {
      changed: [],
      callersByHop: [],
      crossings: [],
      risk: { score: 0, level: "low", reasons: [] },
      notes: [],
      reachable: { total: 20, byHop: [{ hop: 4, count: 20 }] },
      hubs: [],
      consumers: [
        {
          id: "sym:r:x.ts#x",
          target: "symbol",
          direct: [],
          directTotal: 1,
          potential: [],
          potentialTotal: 0,
          reachable: many,
          reachableTotal: 20,
          hubs,
        },
      ],
    } as unknown as Impact;
    const text = fitJson(shape(impact, {} as Store));
    expect(text.length).toBeLessThanOrEqual(MAX_RESPONSE_CHARS);
    const parsed = JSON.parse(text) as {
      truncated?: boolean;
      consumers: {
        reachable_by_workspace: Record<string, number>;
        reachable_workspaces_total?: number;
        hubs: unknown[];
        hubs_total?: number;
      }[];
    };
    expect(parsed.truncated).toBeUndefined();
    const c = parsed.consumers[0];
    expect(Object.keys(c?.reachable_by_workspace ?? {})).toHaveLength(IMPACT_LIMITS.reachableWorkspaces);
    expect(c?.reachable_workspaces_total).toBe(20);
    expect(c?.hubs).toHaveLength(IMPACT_LIMITS.hubs);
    expect(c?.hubs_total).toBe(5);
  });
});
