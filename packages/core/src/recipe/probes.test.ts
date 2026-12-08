import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { indexRepo } from "../indexer.js";
import { openStore } from "../store/index.js";
import { coveredSites, type RecipeSite, shapeKeyOf } from "./probes.js";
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
    expect(by("go/main.go")).toEqual(["access-call@16", "http-call@11", "http-call@12", "sql-text@18"]);
    // Nothing else produced a site.
    expect(
      rows
        .map((r) => r.file)
        .filter(
          (f) =>
            ![
              "src/calls.ts",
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
