import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { indexRepo } from "../indexer.js";
import { RegexRunner } from "./helpers/bounded-regex.js";
import { RECIPE_TEMPLATES } from "./templates.js";
import { makeRepo, pathsFor } from "./testkit.js";
import { readTimedOutRules } from "./timed-out.js";

// The skip is forced by answering every regex job with a timeout, never by loading the machine (#497).
const outOfTime = () =>
  vi
    .spyOn(RegexRunner.prototype, "run")
    .mockReturnValue({ ok: false, reason: "timeout", limit: "run", limitMs: 400 });

afterEach(() => vi.restoreAllMocks());

const axiosRules = RECIPE_TEMPLATES.find((t) => t.id === "axios")?.rules ?? [];
const goRule = {
  id: "go-client",
  language: "go",
  rule: { pattern: { context: "func _() { $C.Get($URL) }", selector: "call_expression" } },
  emit: {
    kind: "request",
    method: "=GET",
    path: "$URL",
    receiver: "$C",
    receiverDecl: ["\\b{prop}\\s+\\*?http\\.Client\\b"],
  },
  examples: { match: [], noMatch: [] },
};
const textRule = {
  id: "schema-table",
  language: "text",
  files: ["**/*.schema"],
  rule: { regex: "^model\\s+(\\w+)", flags: "gm" },
  emit: { kind: "table", name: "$1" },
  examples: { match: ["model Post {}"], noMatch: ["enum Post {}"] },
};

const files = {
  "package.json": '{ "name": "x", "private": true, "dependencies": { "axios": "^1.7.0" } }',
  "go.mod": "module example.com/m\n\ngo 1.22\n",
  ".codeplumb/recipe.json": JSON.stringify({
    version: 1,
    helpers: [],
    rules: [...axiosRules, goRule, textRule],
  }),
  "src/a.ts":
    'import axios from "axios";\nconst api = axios.create({ baseURL: "/api" });\nexport function f() { return api.get("/users"); }\n',
  "a.go": 'package main\n\nimport "net/http"\n\nvar c *http.Client\n\nfunc g() {\n\tc.Get("/users")\n}\n',
  "db.schema": "model Post {}\n",
};
const ids = (rules: readonly { rule: string }[] = []): string[] => [...new Set(rules.map((r) => r.rule))];

describe("rules skipped for lack of time", () => {
  it("are reported and stored until a run completes them", async () => {
    const repo = await makeRepo(files);
    const paths = pathsFor(repo.dir);
    const stored = () => readTimedOutRules(paths.dbPath, [paths.repo]);
    expect(stored()).toEqual([]);

    outOfTime();
    const skipped = await indexRepo(paths, { layer: "main" });
    const got = ids(skipped.timedOutRules);
    expect(got).toContain("go-client");
    expect(got).toContain("schema-table");
    expect(got.some((id) => axiosRules.some((r) => r.id === id))).toBe(true);
    expect(skipped.timedOutRules?.[0]).toMatchObject({
      repo: paths.repo,
      layer: "main",
      why: "regex exceeded 400 ms for the run",
    });
    expect(ids(stored())).toEqual(got);

    vi.restoreAllMocks();
    const done = await indexRepo(paths, { layer: "main" });
    expect(done.timedOutRules).toBeUndefined();
    expect(stored()).toEqual([]);
  }, 120_000);

  it("of a working-tree run are kept apart and clear on the next working run", async () => {
    const repo = await makeRepo(files);
    const paths = pathsFor(repo.dir);
    await indexRepo(paths, { layer: "main" });
    appendFileSync(join(repo.dir, "src/a.ts"), "export const x = 1;\n");

    outOfTime();
    await indexRepo(paths, { layer: "working", files: ["src/a.ts"] });
    const stored = readTimedOutRules(paths.dbPath, [paths.repo]);
    expect(stored.length).toBeGreaterThan(0);
    expect(stored.every((r) => r.layer === "working")).toBe(true);

    vi.restoreAllMocks();
    await indexRepo(paths, { layer: "working", files: ["src/a.ts"] });
    expect(readTimedOutRules(paths.dbPath, [paths.repo])).toEqual([]);
  }, 120_000);
});
