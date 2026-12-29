import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parseProgram } from "../adapters/framework.js";
import { pathOfFileId } from "../ids.js";
import { indexRepo } from "../indexer.js";
import { openStore } from "../store/index.js";
import {
  coveredSites,
  MAX_REQUEST_SITES_PER_FILE,
  probeSourceFile,
  type RecipeSite,
  shapeKeyOf,
} from "./probes.js";
import { makeRepo, pathsFor } from "./testkit.js";

const here = dirname(fileURLToPath(import.meta.url));
const fixture = join(here, "../../../../fixtures/recipe-probes");

function readTree(dir: string, out: Record<string, string> = {}): Record<string, string> {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) readTree(p, out);
    else out[relative(fixture, p).split("\\").join("/")] = readFileSync(p, "utf8");
  }
  return out;
}

interface Row {
  file: string;
  probe: string;
  dependency: string;
  start: number;
  end: number;
}

async function sitesOf(files: Record<string, string>, layer: "main" | "working" = "main") {
  const repo = await makeRepo(files);
  const paths = pathsFor(repo.dir);
  await indexRepo(paths, { layer });
  const store = openStore(paths.dbPath);
  try {
    const rows = store.db
      .prepare(
        `SELECT file_id, probe, shape_key, dependency, start_line, end_line FROM recipe_sites
         WHERE layer = ? ORDER BY file_id, probe, start_line`,
      )
      .all(layer) as {
      file_id: string;
      probe: string;
      shape_key: string;
      dependency: string;
      start_line: number;
      end_line: number;
    }[];
    return {
      rows: rows.map(
        (r): Row => ({
          file: r.file_id.replace(/^file:[^:]*:/, ""),
          probe: r.probe,
          dependency: r.dependency,
          start: r.start_line,
          end: r.end_line,
        }),
      ),
      keys: rows.map((r) => r.shape_key),
    };
  } finally {
    store.close();
  }
}

describe("recipe probes on fixtures/recipe-probes", () => {
  it("lists the expected sites and none for the negatives", async () => {
    const { rows } = await sitesOf(readTree(fixture));
    const by = (file: string) => rows.filter((r) => r.file === file).map((r) => `${r.probe}@${r.start}`);
    expect(by("src/calls.ts")).toEqual(["http-call@6", "http-call@7", "http-call@8"]);
    expect(by("src/requests.ts")).toEqual([
      "http-call@9",
      "http-request@7",
      "http-request@8",
      "http-request@9",
      "http-request@10",
      "http-request@11",
    ]);
    expect(by("go/client.go")).toEqual(["http-request@6", "http-request@7", "http-request@9"]);
    expect(by("src/decorators.ts")).toEqual(["http-decorator@7", "http-decorator@10"]);
    expect(by("app/health/route.ts")).toEqual(["http-export@2", "http-export@3"]);
    expect(by("src/queries.ts")).toEqual(["sql-text@2", "sql-text@3"]);
    expect(
      rows.filter((r) => r.file === "src/access.ts").map((r) => `${r.probe}@${r.start}:${r.dependency}`),
    ).toEqual([
      "access-call@8:data-lib",
      "access-call@9:data-lib",
      "access-call@10:data-lib",
      "access-call@11:data-lib",
    ]);
    expect(by("db/models.def")).toEqual(["schema-block@1"]);
    expect(rows.find((r) => r.file === "db/models.def")?.end).toBe(9);
    expect(by("db/notes.def")).toEqual(["schema-block@1"]);
    expect(by("db/init.sql")).toEqual(["sql-text@1"]);
    expect(by("go/main.go")).toEqual(["access-call@16", "http-call@11", "http-call@12", "sql-text@18"]);
    // Nothing else produced a site.
    expect(
      rows
        .map((r) => r.file)
        .filter(
          (f) =>
            ![
              "src/calls.ts",
              "src/requests.ts",
              "go/client.go",
              "src/decorators.ts",
              "app/health/route.ts",
              "src/queries.ts",
              "src/access.ts",
              "db/models.def",
              "db/notes.def",
              "db/init.sql",
              "go/main.go",
            ].includes(f),
        ),
    ).toEqual([]);
  });

  it("replaces the sites of a changed file and drops those of a deleted file", async () => {
    const repo = await makeRepo({
      "package.json": JSON.stringify({ name: "p", dependencies: {} }),
      "a.ts": 'declare const app: any;\napp.get("/a", () => 1);\n',
      "b.ts": 'declare const app: any;\napp.post("/b", () => 1);\n',
    });
    const paths = pathsFor(repo.dir);
    await indexRepo(paths, { layer: "main" });
    const store = openStore(paths.dbPath);
    const lines = (): string[] =>
      (
        store.db
          .prepare("SELECT file_id, start_line FROM recipe_sites ORDER BY file_id, start_line")
          .all() as {
          file_id: string;
          start_line: number;
        }[]
      ).map((r) => `${r.file_id.split(":").pop()}@${r.start_line}`);
    try {
      expect(lines()).toEqual(["a.ts@2", "b.ts@2"]);
      const { writeFileSync, rmSync } = await import("node:fs");
      writeFileSync(join(repo.dir, "a.ts"), '\ndeclare const app: any;\napp.get("/a", () => 1);\n');
      rmSync(join(repo.dir, "b.ts"));
      repo.git(["add", "-A"]);
      repo.git(["commit", "-qm", "edit"]);
      await indexRepo(paths, { layer: "main" });
      expect(lines()).toEqual(["a.ts@3"]);
    } finally {
      store.close();
    }
  });

  it("gives a site the shape key of probe, language, workspace, dependency and method class", () => {
    const a = shapeKeyOf("http-call", "typescript", "ws:r:p", "local", "get");
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(shapeKeyOf("http-call", "typescript", "ws:r:p", "", "get")).toBe(a);
    expect(shapeKeyOf("http-call", "typescript", "ws:r:p", "local", "post")).not.toBe(a);
    expect(shapeKeyOf("http-call", "go", "ws:r:p", "local", "get")).not.toBe(a);
  });

  it("covers a site when a node or a reads/writes evidence line falls inside it", () => {
    const site = (start: number, end: number): RecipeSite => ({
      fileId: "file:r:a.ts",
      probe: "http-call",
      shapeKey: "k",
      dependency: "local",
      startLine: start,
      endLine: end,
    });
    const s = [site(2, 4), site(10, 10), site(20, 21)];
    const covered = coveredSites(
      s,
      [{ id: "ep:x", kind: "endpoint", ws: null, label: "x", fileId: "file:r:a.ts", data: { line: 3 } }],
      [
        {
          src: "a",
          dst: "b",
          kind: "reads",
          layer: "main",
          confidence: "high",
          count: 1,
          evidence: ["a.ts:21"],
          fileId: "file:r:a.ts",
        } as never,
      ],
    );
    expect([...covered].map((x) => x.startLine)).toEqual([2, 20]);
  });
});

describe("the http-request probe", () => {
  const sites = async (files: Record<string, string>) =>
    (await sitesOf({ "package.json": JSON.stringify({ name: "p" }), ...files })).rows.filter(
      (r) => r.probe === "http-request",
    );

  it("reads each shape by its form and skips route registrations, plain names and test files", async () => {
    const rows = await sites({
      "src/a.ts": [
        "declare const b: string;",
        "declare const api: any;",
        "declare const m: Map<string, number>;",
        "declare function h(): void;",
        "fetch(`${b}/a`);", // 5
        'api.request(b + "/b");', // 6
        'api.get("/c");', // 7
        'api.post("https://example.test/d", { a: 1 });', // 8
        'fetch("/e", init());', // 9
        'api.get("/route", h);', // 10: a route registration
        'api.get("/route2", () => 1);', // 11
        'm.get("k");',
        "api.get(b);",
        'api.options("/f");', // options is not a request method
        "fetch(`/${b}`);", // starts with text
        'fetch("a" + "/b");',
        'api.get("httpish");',
        "",
      ].join("\n"),
      "src/a.test.ts": "declare const b: string;\nfetch(`${b}/a`);\n",
    });
    expect(rows.map((r) => `${r.file}@${r.start}`)).toEqual([
      "src/a.ts@5",
      "src/a.ts@6",
      "src/a.ts@7",
      "src/a.ts@8",
      "src/a.ts@9",
    ]);
  });

  it("keys a site to its call line under CRLF, a byte order mark and multi-byte text", async () => {
    const source = `\uFEFFconst s = "\u00e9\u4e2d\ud83d\ude00";\r\nconst t = "\u00e9";\r\nfetch(\`\${s}/a\`);\r\nfetch(\r\n  \`\${s}/b\`,\r\n);\r\n`;
    const rows = await sites({ "src/a.ts": source });
    expect(rows.map((r) => [r.start, r.end])).toEqual([
      [3, 3],
      [4, 5],
    ]);
  });

  it("caps a file and stays linear on tens of thousands of candidate calls and a very long chain", async () => {
    const many = Array.from({ length: 30000 }, (_, i) => `fetch(\`\${b}/r\${${i}}\`);`).join("\n");
    const chain = `fetch(b${' + "/x"'.repeat(1)}${" + b".repeat(200)});`;
    const started = Date.now();
    const rows = await sites({
      "src/many.ts": `declare const b: string;\n${many}\n`,
      "src/chain.ts": `declare const b: string;\n${chain}\n`,
    });
    expect(Date.now() - started).toBeLessThan(20000);
    expect(rows.filter((r) => r.file === "src/many.ts")).toHaveLength(MAX_REQUEST_SITES_PER_FILE);
    expect(rows.filter((r) => r.file === "src/many.ts").map((r) => r.start)[0]).toBe(2);
    expect(rows.filter((r) => r.file === "src/chain.ts")).toHaveLength(1);
  });

  it("reads Go's two shapes on a selector call and skips the rest", async () => {
    const rows = await sites({
      "go.mod": "module example.test/p\n\ngo 1.22\n",
      "main.go": [
        "package main",
        "",
        'import "fmt"',
        "",
        "func f() {",
        '\tc.Do(base + "/a")', // 6
        '\tc.Do(fmt.Sprintf("%s/b/%d", base, 1))', // 7
        '\tc.Get("/c")', // 8
        '\tc.Get("https://example.test/d")', // 9
        '\tc.Get("/route", handler)', // 10: a route registration
        "\tc.Get(base)",
        '\tc.Do("a" + "/b")',
        '\tc.Do(fmt.Sprintf("x/%s", base))',
        '\tc.Do(fmt.Sprintf("/%s", base))',
        "}",
        "",
      ].join("\n"),
    });
    expect(rows.map((r) => r.start)).toEqual([6, 7, 8, 9]);
  });

  it("covers a site by a requests edge or any unread-free node, but not by a dynamic_url call", () => {
    const site = (start: number, end: number): RecipeSite => ({
      fileId: "file:r:a.ts",
      probe: "http-request",
      shapeKey: "k",
      dependency: "local",
      startLine: start,
      endLine: end,
    });
    const call = (reason: string, line: number, extra: Record<string, unknown> = {}) => ({
      id: `call:${reason}:${line}`,
      kind: "client_call",
      ws: null,
      label: "GET x",
      fileId: "file:r:a.ts",
      data: { reason, line, ...extra },
    });
    const edge = (kind: string, ev: string) =>
      ({
        src: "a",
        dst: "b",
        kind,
        layer: "main",
        confidence: "high",
        count: 1,
        evidence: [ev],
        fileId: "file:r:a.ts",
      }) as never;
    const s = [site(2, 2), site(4, 4), site(6, 6), site(8, 8), site(10, 10), site(12, 13), site(15, 15)];
    const covered = coveredSites(
      s,
      [
        call("dynamic_url", 2),
        call("no_endpoint", 4),
        call("external_url", 6),
        call("ambiguous", 8),
        call("dynamic_url", 12, { lines: [12, 15] }),
        call("no_endpoint", 20, { lines: [20, 15] }),
      ],
      [edge("requests", "a.ts:10"), edge("requests", "b.ts:2"), edge("imports", "a.ts:12")],
    );
    expect([...covered].map((x) => x.startLine)).toEqual([4, 6, 8, 10, 15]);
  });

  it("keeps the earlier probes' coverage as it was", () => {
    const site: RecipeSite = {
      fileId: "file:r:a.ts",
      probe: "http-call",
      shapeKey: "k",
      dependency: "local",
      startLine: 2,
      endLine: 2,
    };
    const dyn = {
      id: "c",
      kind: "client_call",
      ws: null,
      label: "x",
      fileId: "file:r:a.ts",
      data: { reason: "dynamic_url", line: 2 },
    };
    const req = {
      src: "a",
      dst: "b",
      kind: "requests",
      layer: "main",
      confidence: "high",
      count: 1,
      evidence: ["a.ts:2"],
      fileId: "file:r:a.ts",
    } as never;
    expect([...coveredSites([site], [dyn], [])]).toHaveLength(1);
    expect([...coveredSites([site], [], [req])]).toHaveLength(0);
  });
});

/** One file through the probes without a store: the `http-request` sites as `line` numbers. */
function requestLines(path: string, source: string): number[] {
  const ws = { id: "ws:r:app", name: "app", deps: [], root: "." } as never;
  const resolver = { resolveSpecifier: () => ({ kind: "external" }) } as never;
  return probeSourceFile({
    fileId: `file:r:${path}`,
    path,
    source,
    ws,
    parsed: undefined,
    resolver,
    program: path.endsWith(".go") ? null : parseProgram(path, source),
  } as never)
    .filter((r) => r.probe === "http-request")
    .map((r) => r.startLine);
}

describe("the http-request probe: what it reads and what it does not", () => {
  const lines = (...src: string[]) => requestLines("src/a.ts", `${src.join("\n")}\n`);

  it("reads a leading-base call only on a callee named like an HTTP method, fetch or request", () => {
    expect(
      lines(
        "fetch(`${b}/a`);", // 1
        "api.get(`${b}/a`);", // 2
        "http.Request(`${b}/a`);", // 3: `request` in the name
        "doFetchJson(b + '/a');", // 4: `fetch` in the name
        "x.startsWith(`${d}/`);",
        "set.has(`${dir}/${base}`);",
        "fs.readFile(`${dir}/x.json`);",
        "console.log(`${a}/b`);",
        "path.join(`${root}/a`);",
        "require(`${pkg}/package.json`);",
        "t(`${ns}/title`);",
        "list.push(`${rel}/index`);",
      ),
    ).toEqual([1, 2, 3, 4]);
  });

  it("does not read a path call on a data receiver: a Map, URLSearchParams, Headers or a name like params", () => {
    expect(
      lines(
        "const map = new Map<string, number>();",
        "const seen = new Set<string>();",
        "const qs = new URLSearchParams();",
        "class C { store = new Map(); run() { this.store.get('/k'); } }",
        'map.get("/k");',
        'seen.has("/k");',
        'qs.get("/x");',
        'cache.get("/users/1");',
        'params.get("/x");',
        'req.headers.get("/x");',
        "url.searchParams.get(`${a}/x`);",
        "this.store.get(`${a}/x`);",
        'api.get("/users/1");', // 13
      ),
    ).toEqual([13]);
  });

  it("reads each call with a path and arguments after it as a route registration or a request", () => {
    const preamble = [
      'import { listUsers, h, mw, makeHandler, buildBody } from "./h";',
      "declare const payload: object;",
      "declare const config: object;",
      "function local() {}",
      "const arrow = () => 1;",
      "declare const typed: () => void;",
    ];
    const table: [string, "route" | "request"][] = [
      ['app.get("/x", auth(), handler)', "request"], // the last name is neither imported nor declared
      ['router.post("/x", validate(schema), ctrl.create)', "request"], // likewise
      ['app.get("/x", [mw1, mw2], handler)', "request"], // likewise
      ['app.get("/x", auth(), (req, res) => 0)', "route"],
      ['app.get("/x", [mw], function (req, res) {})', "route"],
      ['app.get("/x", auth(), h)', "route"],
      ['app.get("/x", auth(), listUsers.handle)', "route"],
      ['app.get("/g", mw, h)', "route"],
      ['app.get("/x", mw, local)', "route"],
      ['app.put("/x", auth(), makeHandler({ a: 1 }))', "route"],
      ['app.put("/x", auth(), ctrl.make(1))', "request"], // a call of a name the file does not import
      ['api.put("/x", buildBody(), config)', "request"],
      ['api.post("/x", buildBody())', "request"], // two arguments: no handler factory rule
      ['api.post("/users", payload, { headers })', "request"],
      ['api.put("/users/1", payload, config)', "request"],
      ['api.post("/users", { a: 1 }, config)', "request"],
      ['api.post("/users", JSON.stringify(x), config)', "request"],
      ['api.post("/users", payload)', "request"],
      ['api.get("/users", config)', "request"],
      ['api.post("/users", opts.body)', "request"],
      ['app.get("/users", listUsers)', "route"],
      ['app.get("/users", local)', "route"],
      ['app.get("/users", arrow)', "route"],
      ['app.get("/users", typed)', "route"],
      ['app.get("/users", listUsers.handle)', "route"],
      ['app.get("/users", () => 1)', "route"],
      ['app.get("/users", function () {})', "route"],
      ['app.get("/users", handler)', "request"], // two arguments, a name the file neither imports nor declares
    ];
    const got = lines(...preamble, ...table.map(([code]) => `${code};`));
    const want = table.flatMap(([, kind], i) => (kind === "request" ? [preamble.length + i + 1] : []));
    expect(got).toEqual(want);
  });

  it("skips a route registration whose path starts with a variable, and keeps real requests", () => {
    expect(
      lines(
        'import { h, auth } from "./h";',
        "router.get(`${base}/users`, h);",
        "app.get(`${p}/x`, (c) => 0);",
        'app.post(API + "/x", auth, h);',
        'app.post(API + "/x", auth, (c) => 0);',
        "api.get(`${base}/users`);", // 6
        'fetch(`${base}/x`, { method: "POST" });', // 7
        "api.post(`${base}/users`, payload);", // 8
        "api.post(`${base}/users`, payload, { headers });", // 9
      ),
    ).toEqual([6, 7, 8, 9]);
  });

  it("reads Go's leading-base call on a method or request name and skips data receivers", () => {
    const go = [
      "package main",
      "",
      'import "fmt"',
      "",
      "func f() {",
      '\tc.Do(base + "/a")', // 6
      '\tc.Post(base + "/b", "text/plain", nil)', // 7
      '\thttp.NewRequest("GET", base+"/c", nil)',
      '\tc.NewRequestWithContext(ctx, base + "/d")',
      '\tstrings.HasPrefix(base + "/e")',
      '\tfmt.Println(base + "/f")',
      '\tfilepath.Join(base + "/g")',
      '\tcfg.Get("/x")',
      '\tr.URL.Query().Get("/x")',
      '\tr.Header.Get("/x")',
      '\tc.Get("/y")', // 16
      "}",
      "",
    ].join("\n");
    expect(requestLines("main.go", go)).toEqual([6, 7, 16]);
  });

  it("skips a Go route registration whose path starts with a variable, and keeps a call with a body", () => {
    const go = [
      "package main",
      "",
      "func f() {",
      '	r.Get(prefix+"/x", h)',
      '	router.GET(prefix+"/x", h)',
      '	router.GET(prefix+"/x", pkg.H)',
      '	router.GET(prefix+"/x", func(c *Ctx) {})',
      '	router.GET(prefix+"/x", auth, func(c *Ctx) {})',
      '	c.Get(prefix+"/x")', // 9
      '	c.Post(prefix+"/x", "text/plain", nil)', // 10
      '	http.Post(url+"/x", "application/json", buf)', // 11
      '	client.Post(base+"/x", contentType, body)', // 12
      '	client.Do(base+"/x", opts, nil)', // 13
      '	c.Get(base+"/x", opts)', // two arguments and a name second: read as a route
      "}",
      "",
    ].join("\n");
    expect(requestLines("main.go", go)).toEqual([9, 10, 11, 12, 13]);
  });

  it("keys a site by line: calls on one line are one site, and one node on it covers them", () => {
    const one = lines("fetch(`${a}/x`); fetch(`${b}/y`); fetch(`${c}/z`);");
    expect(one).toEqual([1]); // three calls on line 1 are one site ...
    const sites = probeSourceFile({
      fileId: "file:r:src/a.ts",
      path: "src/a.ts",
      source: "fetch(`${a}/x`); fetch(`${b}/y`);\n",
      ws: { id: "ws:r:app", name: "app", deps: [], root: "." } as never,
      parsed: undefined,
      resolver: { resolveSpecifier: () => ({ kind: "external" }) } as never,
      program: parseProgram("src/a.ts", "fetch(`${a}/x`); fetch(`${b}/y`);\n"),
    } as never).filter((r) => r.probe === "http-request");
    // ... that share one shape key and one line range, so a node on that line covers every one of them.
    expect(new Set(sites.map((r) => `${r.shapeKey}:${r.startLine}:${r.endLine}`)).size).toBe(1);
    const node = {
      id: "n",
      kind: "endpoint",
      ws: null,
      label: "x",
      fileId: "file:r:src/a.ts",
      data: { line: 1 },
    } as never;
    expect(coveredSites(sites, [node], []).size).toBe(sites.length);
    const minified = Array.from({ length: 200 }, (_, i) => `fetch(\`\${b}/r${i}\`);`).join("");
    expect(requestLines("src/min.ts", `declare const b: string;\n${minified}\n`)).toEqual([2]);
  });

  it("stays linear on 30000 calls on one line, 30000 calls in one file and a 200000-character template", () => {
    const started = Date.now();
    const oneLine = requestLines("src/a.ts", `${"fetch(`${b}/r`);".repeat(30000)}\n`);
    const manyLines = requestLines("src/b.ts", `${"x.get(`${b}/r`);\n".repeat(30000)}`);
    const hostile = requestLines("src/c.ts", `fetch(\`\${b}/${"x".repeat(200000)}\`);\n`);
    const nonRequests = requestLines("src/d.ts", `${"set.has(`${d}/x`);\n".repeat(30000)}`);
    expect(oneLine).toEqual([1]);
    expect(manyLines).toHaveLength(MAX_REQUEST_SITES_PER_FILE);
    expect(hostile).toEqual([1]);
    expect(nonRequests).toEqual([]);
    expect(Date.now() - started).toBeLessThan(20000);
  });

  it("lists no false site on this repository's own source", () => {
    const root = join(here, "../../..");
    const walk = (dir: string, out: string[] = []): string[] => {
      for (const name of readdirSync(dir)) {
        if (name === "node_modules" || name === "dist") continue;
        const p = join(dir, name);
        if (statSync(p).isDirectory()) walk(p, out);
        else if (/\.(?:ts|tsx)$/.test(name)) out.push(p);
      }
      return out;
    };
    const files = ["core/src", "cli/src", "explorer/server"].flatMap((d) => walk(join(root, d)));
    expect(files.length).toBeGreaterThan(300);
    const found: string[] = [];
    for (const f of files) {
      const src = readFileSync(f, "utf8");
      const text = src.split("\n");
      for (const line of requestLines(relative(root, f), src))
        found.push(`${relative(root, f)}:${line} ${text[line - 1]?.trim()}`);
    }
    // Every site is a real request shape: a call to `fetch`, a callee named like `request`, or an HTTP-method member
    // call whose argument is a built or absolute URL. A new client call is fine; a path join or a map key is the old bug.
    const isRequestText = (t: string): boolean =>
      /\bfetch\w*\s*\(|\w*request\w*\s*\(/i.test(t) ||
      /\.(?:get|post|put|patch|delete|head|options)\s*\(\s*(?:`\$\{|[\w.]+\s*\+|["'`]https?:\/\/)/i.test(t);
    expect(found.filter((l) => !isRequestText(l.slice(l.indexOf(" ") + 1)))).toEqual([]);
    // Lines that built a path, took a map key or joined a directory once counted as requests.
    const known = [
      "startsWith(`${",
      "const orig = q(`${origDir}/${name}`)",
      "used.has(`${dir}/${base}`)",
      "candidates.push(`${rel}/index${ext}`)",
      "isIndexable(`${rel}/index.ts`",
      "defs.get(`${u.to}/${u.name}`)",
      "listed.has(`${base}/${rel}`)",
      "ignored.has(`${d}/package.json`)",
    ];
    expect(found.filter((l) => known.some((k) => l.includes(k)))).toEqual([]);
  });
});

/** The coverage scan of the first version of `coveredSites` (one pass over the nodes and edges per site). */
function coveredSitesPerSite(
  sites: readonly RecipeSite[],
  nodes: readonly { fileId: string; data: Record<string, unknown> }[],
  edges: readonly { kind: string; evidence: string[]; fileId: string }[],
): Set<RecipeSite> {
  const covered = new Set<RecipeSite>();
  for (const s of sites) {
    const path = pathOfFileId(s.fileId);
    const inside = (line: unknown): boolean =>
      typeof line === "number" && line >= s.startLine && line <= s.endLine;
    const hit =
      nodes.some((n) => n.fileId === s.fileId && inside(n.data.line)) ||
      edges.some(
        (e) =>
          (e.kind === "reads" || e.kind === "writes") &&
          e.fileId.split(":")[1] === s.fileId.split(":")[1] &&
          e.evidence.some((ev) => {
            const i = ev.lastIndexOf(":");
            return i > 0 && ev.slice(0, i) === path && inside(Number(ev.slice(i + 1)));
          }),
      );
    if (hit) covered.add(s);
  }
  return covered;
}

describe("coveredSites against the per-site scan it replaced", () => {
  it("gives the same answer for every earlier probe on 4000 random inputs, repos that share paths included", () => {
    let seed = 20260101;
    const rnd = (n: number): number => {
      seed = (seed * 1664525 + 1013904223) % 4294967296;
      return Math.floor((seed / 4294967296) * n);
    };
    const probes = ["http-call", "http-decorator", "http-export", "sql-text", "access-call", "schema-block"];
    const paths = ["src/x.ts", "src/y.ts", "src/x.ts.bak", "lib/src/x.ts"];
    let compared = 0;
    for (let iter = 0; iter < 4000; iter++) {
      const repos = iter % 2 === 0 ? ["a", "b"] : ["a"];
      const fid = (): string => `file:${repos[rnd(repos.length)]}:${paths[rnd(paths.length)]}`;
      const sites: RecipeSite[] = Array.from({ length: rnd(20) }, () => {
        const a = 1 + rnd(30);
        return {
          fileId: fid(),
          probe: probes[rnd(probes.length)] as RecipeSite["probe"],
          shapeKey: "k",
          dependency: "d",
          startLine: a,
          endLine: a + rnd(4),
        };
      });
      const values: unknown[] = [1 + rnd(35), 0, -1, undefined, "5"];
      const nodes = Array.from({ length: rnd(15) }, () => ({
        id: "n",
        kind: ["endpoint", "client_call", "table"][rnd(3)] as string,
        ws: null,
        label: "l",
        fileId: fid(),
        data: {
          line: rnd(4) === 0 ? values[rnd(values.length)] : 1 + rnd(35),
          reason: rnd(2) ? "dynamic_url" : undefined,
        },
      }));
      const evidence = (): string[] =>
        Array.from(
          { length: rnd(3) },
          () => `${paths[rnd(paths.length)]}:${[String(1 + rnd(35)), "", "x", " 4"][rnd(4)]}`,
        );
      const edges = Array.from({ length: rnd(10) }, () => ({
        src: "s",
        dst: "d",
        kind: ["reads", "writes", "requests", "calls"][rnd(4)] as string,
        fileId: fid(),
        evidence: evidence(),
      }));
      const old = coveredSitesPerSite(sites, nodes, edges);
      const now = coveredSites(sites, nodes as never, edges as never);
      for (const site of sites) {
        expect(now.has(site)).toBe(old.has(site));
        compared++;
      }
    }
    expect(compared).toBeGreaterThan(15000);
  });

  it("does not let a node of one repo cover a site of another repo that shares its path and line", () => {
    const site: RecipeSite = {
      fileId: "file:a:src/server.ts",
      probe: "http-call",
      shapeKey: "k",
      dependency: "local",
      startLine: 10,
      endLine: 10,
    };
    const node = {
      id: "n",
      kind: "endpoint",
      ws: null,
      label: "x",
      fileId: "file:b:src/server.ts",
      data: { line: 10 },
    };
    expect(coveredSites([site], [node] as never, []).size).toBe(0);
    expect(coveredSites([{ ...site, probe: "http-request" }], [node] as never, []).size).toBe(0);
  });

  it("does not let an edge of one repo cover a site of another repo that shares its path and line", () => {
    const site: RecipeSite = {
      fileId: "file:a:src/server.ts",
      probe: "http-request",
      shapeKey: "k",
      dependency: "local",
      startLine: 10,
      endLine: 10,
    };
    const edge = (repo: string, kind: string) => ({
      src: `sym:${repo}:src/server.ts#f`,
      dst: "route:x",
      kind,
      evidence: ["src/server.ts:10"],
      fileId: `file:${repo}:src/server.ts`,
    });
    expect(coveredSites([site], [], [edge("b", "requests")] as never).size).toBe(0);
    expect(coveredSites([site], [], [edge("a", "requests")] as never).size).toBe(1);
    const read = { ...site, probe: "access-call" as const };
    expect(coveredSites([read], [], [edge("b", "reads")] as never).size).toBe(0);
    expect(coveredSites([read], [], [edge("a", "reads")] as never).size).toBe(1);
  });

  it("ignores a line that is not a finite integer", () => {
    const site: RecipeSite = {
      fileId: "file:a:src/s.ts",
      probe: "http-request",
      shapeKey: "k",
      dependency: "local",
      startLine: 1,
      endLine: 5,
    };
    const node = (line: unknown) => ({
      id: "n",
      kind: "endpoint",
      ws: null,
      label: "x",
      fileId: "file:a:src/s.ts",
      data: { line, lines: [line] },
    });
    const none = [Number.NaN, Number.POSITIVE_INFINITY, 2.5].map(node);
    expect(coveredSites([site], none as never, []).size).toBe(0);
    // a NaN does not break the sorted index for the real lines next to it
    expect(coveredSites([site], [node(Number.NaN), node(3)] as never, []).size).toBe(1);
    const edge = { kind: "requests", evidence: ["src/s.ts:NaN"], fileId: "file:a:src/s.ts" };
    expect(coveredSites([site], [], [edge] as never).size).toBe(0);
  });
});

describe("probe vocabulary", () => {
  it("detects schema-decl for table/model calls, decorators, and Go TableName/db tags", async () => {
    const repo = await makeRepo({
      "package.json": '{"name":"app"}',
      "src/schema.ts": [
        'import { defineTable } from "db-kit";',
        'export const users = defineTable("users", { id: 1 });',
        '@Entity("orders")',
        "export class Order {}",
        'export const route = createRoute({ path: "/health", handler: () => 1 });',
      ].join("\n"),
      "db.go": [
        "package db",
        'type Item struct { ID int `db:"id"` }',
        'func (Item) TableName() string { return "items" }',
      ].join("\n"),
    });
    const tsSites = probeSourceFile({
      fileId: "f:r:src/schema.ts",
      path: "src/schema.ts",
      source: readFileSync(join(repo.dir, "src/schema.ts"), "utf8"),
      ws: {
        id: "ws:r:.",
        dir: ".",
        name: "app",
        kind: "app",
        lang: "typescript",
        deps: ["db-kit"],
        frameworks: [],
        exportsMap: null,
      },
      parsed: undefined,
      resolver: { resolveSpecifier: () => ({ kind: "external", specifier: "db-kit" }) } as never,
      program: parseProgram("src/schema.ts", readFileSync(join(repo.dir, "src/schema.ts"), "utf8")),
    });
    expect(tsSites.filter((s) => s.probe === "schema-decl").map((s) => s.startLine)).toEqual([2, 3]);
    expect(tsSites.filter((s) => s.probe === "http-call").map((s) => s.startLine)).toEqual([5]);
  });

  it("names no framework, library or vendor from the evaluation stacks", () => {
    const repos = JSON.parse(readFileSync(join(here, "../../../../evals/oss/repos.json"), "utf8")) as {
      repos: { stack?: string[] }[];
    };
    // Language names are the probes' own language ids, not libraries.
    const languages = new Set(["go", "typescript", "typescript-library"]);
    const names = [...new Set(repos.repos.flatMap((r) => r.stack ?? []))].filter((n) => !languages.has(n));
    expect(names.length).toBeGreaterThan(10);
    const text = readFileSync(join(here, "probes.ts"), "utf8").toLowerCase();
    const found = names.filter((n) =>
      new RegExp(`(^|[^a-z0-9])${n.toLowerCase().replace(/[^a-z0-9]/g, "[^a-z0-9]?")}([^a-z0-9]|$)`).test(
        text,
      ),
    );
    expect(found).toEqual([]);
  });
});
