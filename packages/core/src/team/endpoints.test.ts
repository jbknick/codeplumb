import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EndpointRecordSchema, LIMITS } from "@codeplumb/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resolvePaths } from "../paths/index.js";
import { indexGraph, makeRepo } from "../recipe/testkit.js";
import type { AdapterNodeRecord, EdgeRecord } from "../types.js";
import {
  buildEndpointRecords,
  endpointMethod,
  looksLikeHost,
  pathSegments,
  totalEndpointDrops,
} from "./endpoints.js";
import { buildChangeSetOfHead, buildMainSnapshotOfHead } from "./upload.js";

vi.setConfig({ testTimeout: 60_000 });

const REPO = "repo";
const file = (p: string): string => `file:${REPO}:${p}`;
const sym = (p: string, name: string): string => `sym:${REPO}:${p}#${name}`;

const endpoint = (method: unknown, path: unknown, p = "api.ts", id = `ep:${REPO}:ws:${method} ${path}`) =>
  ({
    id,
    kind: "endpoint",
    ws: "ws",
    label: `${method} ${path}`,
    fileId: file(p),
    data: { method, path },
  }) as AdapterNodeRecord;
const gap = (label: string, reason: string, extra: Record<string, unknown> = {}, p = "web.ts") =>
  ({
    id: `call:${REPO}:ws:${label}`,
    kind: "client_call",
    ws: "ws",
    label,
    fileId: file(p),
    data: { reason, label, caller: sym(p, "f"), ...extra },
  }) as AdapterNodeRecord;
const requests = (calls: EdgeRecord["calls"], src = sym("web.ts", "f")): EdgeRecord => ({
  src,
  dst: `ep:${REPO}:ws:x`,
  kind: "requests",
  confidence: "high",
  count: 1,
  evidence: ["web.ts:1"],
  fileId: file("web.ts"),
  ...(calls ? { calls } : {}),
});
const build = (nodes: AdapterNodeRecord[], edges: EdgeRecord[] = []) =>
  buildEndpointRecords(nodes, edges, { name: "endpoint_records" });
const line = (r: { side: string; method: string; segs: string[]; base_unread?: true }): string =>
  `${r.side} ${r.method} /${r.segs.join("/")}${r.base_unread ? " (base unread)" : ""}`;

describe("pathSegments", () => {
  const segs = (path: string, serves = true) => {
    const r = pathSegments(path, serves);
    return "segs" in r ? r.segs.map((s) => `/${s.join("/")}`) : r.drop;
  };

  it("turns every parameter form into {} and keeps literals as written", () => {
    expect(segs("/users/:id")).toEqual(["/users/{}"]);
    expect(segs("/users/{id}")).toEqual(["/users/{}"]);
    expect(segs("/users/$id")).toEqual(["/users/{}"]);
    expect(segs("/users/[id]")).toEqual(["/users/{}"]);
    expect(segs("/files/[...path]")).toEqual(["/files/{}"]);
    expect(segs("/files/*")).toEqual(["/files/{}"]);
    expect(segs("/users/:id{[0-9]+}/Posts")).toEqual(["/users/{}/Posts"]);
    expect(segs("/users/:param/orders")).toEqual(["/users/{}/orders"]);
    expect(segs("/a//b/")).toEqual(["/a/b"]);
  });

  it("gives two records for an optional parameter, with it and without it", () => {
    expect(segs("/users/:id?")).toEqual(["/users", "/users/{}"]);
    expect(segs("/docs/[[...slug]]")).toEqual(["/docs", "/docs/{}"]);
    expect(segs("/docs/*rest?")).toEqual(["/docs", "/docs/{}"]);
    expect(segs("/a/:x?/b/:y?")).toEqual(["/a/b", "/a/b/{}", "/a/{}/b", "/a/{}/b/{}"]);
    expect(segs("/a/:b?/:c?/:d?/:e?")).toBe("invalid");
  });

  it("cuts a request path at the query and the fragment, and a route only at the fragment", () => {
    expect(segs("/users?page=2&token=abc", false)).toEqual(["/users"]);
    expect(segs("/users/1#top", false)).toEqual(["/users/1"]);
    expect(segs("/users/:id?", true)).toEqual(["/users", "/users/{}"]);
  });

  it("cuts a matrix parameter from a segment", () => {
    expect(segs("/users;jsessionid=abc/1", false)).toEqual(["/users/1"]);
    expect(segs("/users/:id;v=2")).toEqual(["/users/{}"]);
  });

  it("reads only :param as a parameter of a call, every other segment is a literal", () => {
    expect(segs("/api/$metadata", false)).toEqual(["/api/$metadata"]);
    expect(segs("/api/*/x", false)).toEqual(["/api/*/x"]);
    expect(segs("/files/(a)", false)).toEqual(["/files/(a)"]);
    expect(segs("/a/:param/b/x-:param.json", false)).toEqual(["/a/{}/b/{}"]);
    expect(segs("/a/[id]", false)).toEqual(["/a/[id]"]);
  });

  it("removes a route group, keeps a pattern parameter, and makes a mixed segment {}", () => {
    expect(segs("/(group)/admin")).toEqual(["/admin"]);
    expect(segs("/(auth)/login")).toEqual(["/login"]);
    expect(segs("/files/(a|b)")).toEqual(["/files/{}"]);
    expect(segs("/v1/(.*)")).toEqual(["/v1/{}"]);
    expect(segs("/(auth)/login/(x)")).toEqual(["/login"]);
    expect(segs("/(auth)/login/(x|y)")).toEqual(["/login/{}"]);
    expect(segs("/docs/report.(pdf|csv)")).toEqual(["/docs/{}"]);
    expect(segs("/docs/report.(pdf|csv)", false)).toEqual(["/docs/report.(pdf|csv)"]);
    expect(segs("/%2F%2Fhost/x", false)).toEqual(["/%2F%2Fhost/x"]);
    expect(segs("/users/:id(\\d+)")).toEqual(["/users/{}"]);
    expect(segs("/files/:id.json")).toEqual(["/files/{}"]);
    expect(segs("/u/@{id}")).toEqual(["/u/{}"]);
    expect(segs("/files/[id].json")).toEqual(["/files/{}"]);
    expect(segs("/posts/{-$id}")).toEqual(["/posts", "/posts/{}"]);
  });

  it("drops a protocol-relative path as a host, and a path with no leading slash as invalid", () => {
    for (const p of [
      "//backend/users",
      "//api.stripe.com",
      "//internal-svc/orders/:param",
      "/\\\\host/x",
      "\\\\host/x",
    ])
      for (const serves of [true, false]) expect(segs(p, serves), p).toBe("host_like");
    expect(segs("users", false)).toBe("invalid");
    expect(segs("", false)).toBe("invalid");
  });

  it("drops a path that starts like a scheme, user-info or a host name", () => {
    for (const p of [
      "https://api.example.com/users",
      "http:/x/y",
      "//cdn.example.com/lib.js",
      "/user:pass@db.internal/x",
      "/admin@host/x",
      "/api.example.com/users",
      "/localhost:3000/users",
      "/api.example.com:8443/x",
      "/10.0.0.5/users",
      "/10.0.0.5:8080/users",
      "/[::1]:3000/users",
    ])
      expect(segs(p), p).toBe("host_like");
  });

  it("keeps a path whose first segment only looks like a host", () => {
    expect(segs("/v1.2/users")).toEqual(["/v1.2/users"]);
    expect(segs("/api.v2/users")).toEqual(["/api.v2/users"]);
    expect(segs("/swagger.json")).toEqual(["/swagger.json"]);
    expect(segs("/robots.txt")).toEqual(["/robots.txt"]);
    expect(segs("/users/@me")).toEqual(["/users/@me"]);
    expect(segs("/@me/posts")).toEqual(["/@me/posts"]);
    expect(segs("/users/api.example.com")).toEqual(["/users/api.example.com"]);
    expect(looksLikeHost("files.zip", 2)).toBe(true); // what the rule wrongly drops
    expect(looksLikeHost("files.zip", 1)).toBe(false);
  });
});

describe("endpointMethod", () => {
  it("upper-cases, maps the any-method forms to * and refuses the rest", () => {
    expect(endpointMethod("get")).toBe("GET");
    expect(endpointMethod("Patch")).toBe("PATCH");
    expect(endpointMethod("ALL")).toBe("*");
    expect(endpointMethod("any")).toBe("*");
    expect(endpointMethod("*")).toBe("*");
    expect(endpointMethod("PURGE")).toBeNull();
    expect(endpointMethod("TRACE")).toBeNull();
    expect(endpointMethod("")).toBeNull();
  });
});

describe("buildEndpointRecords", () => {
  it("makes a serves record per endpoint with a method and a path, with the lowest handler as the symbol", () => {
    const nodes = [
      endpoint("GET", "/users/:id"),
      endpoint("ALL", "/health"),
      endpoint("POST", undefined), // an rpc has no path
      endpoint("GET", "/docs/:slug?"),
    ];
    const handles: EdgeRecord = {
      src: nodes[0]?.id as string,
      dst: sym("api.ts", "getUser"),
      kind: "handles",
      confidence: "high",
      count: 1,
      evidence: [],
      fileId: file("api.ts"),
    };
    const r = build(nodes, [handles]);
    expect(r.records.map(line)).toEqual([
      "serves * /health",
      "serves GET /docs/{}",
      "serves GET /docs",
      "serves GET /users/{}",
    ]);
    expect(r.records.find((x) => x.segs[0] === "users")?.symbol_id).toBe(sym("api.ts", "getUser"));
    expect(r.records.find((x) => x.segs[0] === "health")?.symbol_id).toBeNull();
    expect(r.records.every((x) => x.file_id === file("api.ts"))).toBe(true);
    expect(r.records.some((x) => "base_unread" in x)).toBe(false);
  });

  it("makes a calls record per call an edge keeps, with the path as the caller wrote it", () => {
    const r = build(
      [endpoint("GET", "/api/users/:id")],
      [
        requests([
          { method: "GET", path: "/users/7" },
          { method: "GET", path: "/users/:param?x=1#f" },
          { method: "POST", path: "/users" },
        ]),
        requests(undefined, file("web.ts")), // no calls kept (an rpc or server function)
      ],
    );
    expect(r.records.filter((x) => x.side === "calls").map(line)).toEqual([
      "calls GET /users/7",
      "calls GET /users/{}",
      "calls POST /users",
    ]);
    expect(r.records.find((x) => x.method === "POST")?.symbol_id).toBe(sym("web.ts", "f"));
  });

  it("sets base_unread on a calls record whose base was not read, never on serves", () => {
    const r = build(
      [
        endpoint("GET", "/api/users"),
        gap("GET /users", "ambiguous", { base: "unread" }),
        gap("GET /nothing", "no_endpoint", { base: "env" }),
        gap("GET /read", "no_endpoint"),
      ],
      [
        requests([
          { method: "GET", path: "/v1/users", base: "env" },
          { method: "GET", path: "/v1/read" },
        ]),
      ],
    );
    expect(r.records.map(line)).toEqual([
      "calls GET /nothing (base unread)",
      "calls GET /read",
      "calls GET /users (base unread)",
      "calls GET /v1/read",
      "calls GET /v1/users (base unread)",
      "serves GET /api/users",
    ]);
    for (const x of r.records) expect(EndpointRecordSchema.safeParse(x).success).toBe(true);
  });

  it("gives no record for a gap without a readable path", () => {
    const r = build([
      gap("GET <dynamic>", "dynamic_url"),
      gap("GET https://api.example.com/users", "external_url"),
      gap("rpc users.list", "no_endpoint"),
      gap("wrapper f", "wrapper_body"),
      gap("GET <default axios>", "ambiguous"),
    ]);
    expect(r.records).toEqual([]);
    expect(totalEndpointDrops(r.drops)).toBe(0);
  });

  it("counts what it leaves out, by reason, and never fails", () => {
    const r = build(
      [
        endpoint("GET", "/:id"),
        endpoint("GET", "/"),
        endpoint("PURGE", "/cache"),
        endpoint("GET", "/api.example.com/users"),
        endpoint("GET", `/${"x".repeat(101)}`),
        endpoint("GET", `/${Array.from({ length: 33 }, () => "a").join("/")}`),
        endpoint("GET", "/bad\u202eseg"),
        endpoint("GET", "/ok/path"),
      ],
      [],
    );
    expect(r.records.map(line)).toEqual(["serves GET /ok/path"]);
    expect(r.drops).toEqual({ no_literal: 2, host_like: 1, method: 1, invalid: 3 });
  });

  it("maps methods and drops the ones the protocol does not know", () => {
    const r = build([
      endpoint("get", "/a"),
      endpoint("ALL", "/b"),
      endpoint("OPTIONS", "/c"),
      endpoint("CONNECT", "/d"),
    ]);
    expect(r.records.map(line)).toEqual(["serves * /b", "serves GET /a", "serves OPTIONS /c"]);
    expect(r.drops.method).toBe(1);
  });

  it("sorts by side, method, segments, file and symbol, and sends a record once", () => {
    const a = endpoint("GET", "/x", "b.ts", "ep:1");
    const b = endpoint("GET", "/x", "a.ts", "ep:2");
    const c = endpoint("GET", "/x", "a.ts", "ep:3"); // the same record as ep:2
    const first = build([a, b, c]);
    expect(first.records.map((x) => x.file_id)).toEqual([file("a.ts"), file("b.ts")]);
    expect(JSON.stringify(build([c, b, a]).records)).toBe(JSON.stringify(first.records));
  });

  it("sends none and names the limit when there are too many", () => {
    const nodes = Array.from({ length: LIMITS.endpoint_records_change_set + 1 }, (_, i) =>
      endpoint("GET", `/r${i}`, "api.ts", `ep:${i}`),
    );
    const over = buildEndpointRecords(nodes, [], { name: "endpoint_records_change_set" });
    expect(over.records).toEqual([]);
    expect(over.warning).toBe(
      `endpoints: ${nodes.length} records is over the limit of ${LIMITS.endpoint_records_change_set} (LIMITS.endpoint_records_change_set); none sent`,
    );
    expect(build(nodes).records).toHaveLength(nodes.length);
    expect(build(nodes).warning).toBeUndefined();
  });
});

describe("the records of an index", () => {
  const SERVER = `
import { Hono } from "hono";
const app = new Hono();
app.get("/api/users", (c) => c.json([]));
app.get("/api/users/:id", (c) => c.json({}));
app.post("/api/users", (c) => c.json({}));
app.all("/api/ping", (c) => c.text("ok"));
export default app;
`;
  const CLIENT = `
const API = "/api";
export async function list() { return fetch(\`\${API}/users\`); }
export async function one(id: string) { return fetch(\`\${API}/users/\${id}\`); }
export async function create() { return fetch(\`\${API}/users?draft=1#x\`, { method: "POST" }); }
export async function viaEnv() { return fetch(\`\${process.env.UPSTREAM}/api/users\`); }
export async function noWhere() { return fetch(\`\${API}/missing\`); }
function getBase(): string { return "x"; }
export async function unread() { return fetch(\`\${getBase()}/reports\`); }
export async function external() { return fetch("https://example.com/api/users"); }
`;
  const FILES = {
    "package.json": JSON.stringify({ name: "app", dependencies: { hono: "^4" } }),
    "src/api.ts": SERVER,
    "src/web.ts": CLIENT,
  };

  it("gives the serves and calls records of a repository", async () => {
    const g = await indexGraph((await makeRepo(FILES)).dir);
    const r = buildEndpointRecords(g.nodes, g.edges, { name: "endpoint_records" });
    expect(r.records.map(line)).toEqual([
      "calls GET /api/missing",
      "calls GET /api/users/{}",
      "calls GET /api/users",
      "calls GET /api/users (base unread)",
      "calls GET /reports (base unread)",
      "calls POST /api/users",
      "serves * /api/ping",
      "serves GET /api/users/{}",
      "serves GET /api/users",
      "serves POST /api/users",
    ]);
    // the call through the environment is the one with the unread base, and the one through the constant is not
    const users = r.records.filter(
      (x) => x.side === "calls" && x.segs.join("/") === "api/users" && x.method === "GET",
    );
    expect(users.map((x) => x.base_unread === true).sort()).toEqual([false, true]);
    expect(r.drops).toEqual({ no_literal: 0, host_like: 0, method: 0, invalid: 0 });
    // no host name, query, fragment or variable name anywhere in a record
    const text = JSON.stringify(r.records);
    for (const secret of ["example.com", "UPSTREAM", "draft", "#x", "?"]) expect(text).not.toContain(secret);
  });
});

describe("a protocol-relative URL", () => {
  it("gives no record for a gap or an edge (unit)", () => {
    const r = build(
      [
        gap("GET //backend/users", "no_endpoint"),
        gap("GET //api.stripe.com", "ambiguous", { base: "unread" }),
        endpoint("GET", "//internal-svc/orders"),
      ],
      [requests([{ method: "GET", path: "//internal-svc/orders/:param" }])],
    );
    expect(r.records).toEqual([]);
    expect(r.drops.host_like).toBe(4);
  });

  it("gives no record through the real index, and the adapter files it as an external URL", async () => {
    const g = await indexGraph(
      (
        await makeRepo({
          "package.json": JSON.stringify({ name: "app", dependencies: { hono: "^4" } }),
          "src/web.ts": [
            'export const a = () => fetch("//backend/users");',
            'export const b = () => fetch("//api.stripe.com");',
            "export const c = (id: string) => fetch(`//internal-svc/orders/${id}`);",
            'export const d = () => fetch("/api/ok");',
          ].join("\n"),
        })
      ).dir,
    );
    const reasons = g.nodes.filter((n) => n.kind === "client_call").map((n) => n.data.reason);
    expect(reasons.filter((x) => x === "external_url")).toHaveLength(3);
    const r = build(g.nodes, g.edges);
    expect(r.records.map(line)).toEqual(["calls GET /api/ok"]);
    expect(JSON.stringify(r.records)).not.toMatch(/backend|stripe|internal-svc/);
  });
});

describe("the base marker across nodes and edges", () => {
  it("stays only when every call behind the record had an unread base", () => {
    const both = build(
      [gap("GET /users", "no_endpoint", { base: "env" })],
      [requests([{ method: "GET", path: "/users" }])],
    );
    expect(both.records.map(line)).toEqual(["calls GET /users"]);
    const unread = build(
      [gap("GET /users", "no_endpoint", { base: "env" })],
      [requests([{ method: "GET", path: "/users", base: "unread" }])],
    );
    expect(unread.records.map(line)).toEqual(["calls GET /users (base unread)"]);
    // another caller is another record, and keeps its own marker
    const other = build(
      [gap("GET /users", "no_endpoint", { base: "env" }, "other.ts")],
      [requests([{ method: "GET", path: "/users" }])],
    );
    expect(other.records.map(line)).toEqual(["calls GET /users (base unread)", "calls GET /users"]);
  });
});

describe("the records of a change set", () => {
  const cleanups: (() => void)[] = [];
  afterEach(() => {
    for (const c of cleanups.splice(0)) c();
  });

  const SERVER = `
import { Hono } from "hono";
const app = new Hono();
app.get("/api/users", (c) => c.json([]));
export default app;
`;
  const OTHER = `
import { Hono } from "hono";
const other = new Hono();
other.get("/api/other", (c) => c.json([]));
export default other;
`;
  const CLIENT = `export const list = () => fetch("/api/users");\n`;

  it("holds the records of the changed files only", async () => {
    const r = await makeRepo({
      "package.json": JSON.stringify({ name: "app", dependencies: { hono: "^4" } }),
      "src/api.ts": SERVER,
      "src/other.ts": OTHER,
      "src/web.ts": CLIENT,
    });
    r.git(["checkout", "-q", "-b", "feat"]);
    writeFileSync(join(r.dir, "src/api.ts"), `${SERVER}app.delete("/api/users/:id", (c) => c.body(null));\n`);
    writeFileSync(
      join(r.dir, "src/web.ts"),
      `${CLIENT}export const make = () => fetch("/api/users", { method: "POST" });\n`,
    );
    r.git(["add", "-A"]);
    r.git(["commit", "-q", "-m", "change"]);
    r.git(["remote", "add", "origin", "https://github.com/acme/app.git"]);
    const data = mkdtempSync(join(tmpdir(), "codeplumb-endpoints-"));
    cleanups.push(() => rmSync(data, { recursive: true, force: true }));
    const paths = resolvePaths(r.dir, { HOME: join(data, "home"), CLAUDE_PLUGIN_DATA: data });
    const built = await buildChangeSetOfHead(paths, {
      source: "branch",
      ref: "feat",
      base_branch: "main",
      owner: "dev",
      now: "2026-01-02T03:04:05.000Z",
    });
    const records = built.changeSet.endpoints ?? [];
    expect(records.map(line)).toEqual([
      "calls GET /api/users",
      "calls POST /api/users",
      "serves DELETE /api/users/{}",
      "serves GET /api/users",
    ]);
    expect(records.every((x) => x.file_id.endsWith("src/api.ts") || x.file_id.endsWith("src/web.ts"))).toBe(
      true,
    );
    expect(built.endpointDrops.no_literal).toBe(0);
    // a main snapshot of the same checkout holds the untouched file's endpoint too
    const main = (await buildMainSnapshotOfHead(paths)).snapshot.endpoints ?? [];
    expect(main.map(line)).toContain("serves GET /api/other");
  });
});
