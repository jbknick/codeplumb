import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { indexRepo } from "../indexer.js";
import { openStore } from "../store/index.js";
import { coveredSites, MAX_REQUEST_SITES_PER_FILE, type RecipeSite, shapeKeyOf } from "./probes.js";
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
    expect(by("src/calls.ts")).toEqual(["http-call@6", "http-call@7", "http-call@8", "http-request@10"]);
    expect(by("src/requests.ts")).toEqual([
      "http-call@9",
      "http-request@7",
      "http-request@8",
      "http-request@9",
      "http-request@10",
      "http-request@11",
      "http-request@12",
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
    expect(by("db/notes.def")).toEqual([]);
    expect(by("db/init.sql")).toEqual(["sql-text@1"]);
    expect(by("go/main.go")).toEqual([
      "access-call@16",
      "http-call@11",
      "http-call@12",
      "http-request@15",
      "sql-text@18",
    ]);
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
        'api.x(b + "/b");', // 6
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

describe("probe vocabulary", () => {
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
