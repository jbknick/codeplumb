import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { conns, type Json, registerCleanup, repos, setupFixture } from "../recipeTestkit.js";
import { call } from "../testkit.js";
import { TOOLS } from "./index.js";

registerCleanup();

const FIXTURE = join(dirname(fileURLToPath(import.meta.url)), "../../../../fixtures/adapters");
const readFixture = (p: string): string => readFileSync(join(FIXTURE, p), "utf8");

interface Convention {
  rule_id: string;
  kind: string;
  untrusted_workspace: string;
  sites: number;
  example: { path: string; line: number } | null;
  state: string;
}

describe("codeplumb_conventions", () => {
  it("is registered with the untrusted notice", () => {
    const t = TOOLS.find((x) => x.name === "codeplumb_conventions");
    expect(t?.description).toContain("untrusted_workspace");
  });

  it("returns the Hono endpoint rule with an example line that exists", async () => {
    const { client, repo } = await setupFixture();
    const r = await call(client, "codeplumb_conventions", {
      kind: "endpoint",
      path: "apps/server/src/app.ts",
    });
    expect(r.text.length).toBeLessThanOrEqual(4000);
    const rules = r.json.conventions as Convention[];
    const hono = rules.find((c) => c.rule_id === "hono-route");
    expect(hono).toBeDefined();
    expect(hono?.kind).toBe("endpoint");
    expect(hono?.state).toBe("approved");
    expect(hono?.sites).toBeGreaterThan(0);
    expect(hono?.untrusted_workspace).toBe("@demo/server");
    expect(rules.every((c) => c.kind === "endpoint")).toBe(true);
    const ex = hono?.example as { path: string; line: number };
    const lines = readFileSync(join(repo.paths.root, ex.path), "utf8").split("\n");
    expect(ex.line).toBeGreaterThanOrEqual(1);
    expect(ex.line).toBeLessThanOrEqual(lines.length);
    expect(lines[ex.line - 1]).toMatch(/\.(get|post|put|patch|delete)\(/);
    // The example is the first match in path order of the workspace of `path`.
    expect(ex.path.startsWith("apps/server/")).toBe(true);
  });

  it("limits to the workspace of the path", async () => {
    const { client } = await setupFixture();
    const all = await call(client, "codeplumb_conventions", {});
    const other = await call(client, "codeplumb_conventions", { path: "apps/web/src/main.tsx" });
    const names = (r: Json) => (r.conventions as Convention[]).map((c) => c.untrusted_workspace);
    expect(new Set(names(all.json)).size).toBeGreaterThan(1);
    expect(names(other.json).every((w) => w === names(other.json)[0])).toBe(true);
    expect(names(other.json)).not.toContain("@demo/server");
  });

  it("never lists a rule the lock does not approve", async () => {
    const recipe = JSON.parse(readFixture(".codeplumb/recipe.json")) as { rules: Json[] };
    const rules = recipe.rules.map((r) =>
      r.id === "hono-route"
        ? { ...r, examples: { ...(r.examples as Json), noMatch: ['cache.has("k");', "x.y();"] } }
        : r,
    );
    const { client } = await setupFixture({ ".codeplumb/recipe.json": JSON.stringify({ ...recipe, rules }) });
    const r = await call(client, "codeplumb_conventions", { kind: "endpoint" });
    const ids = (r.json.conventions as Convention[]).map((c) => c.rule_id);
    expect(ids).not.toContain("hono-route");
    expect(ids).toContain("hono-route-chained");
  });

  it("lists a drifted rule as stale and notes the gap in impact and trace", async () => {
    const lock = JSON.parse(readFixture(".codeplumb/recipe.lock.json")) as {
      rules: Record<string, { evidence: { matches: number } }>;
    };
    (lock.rules["hono-route"] as { evidence: { matches: number } }).evidence.matches = 50;
    const { client } = await setupFixture({ ".codeplumb/recipe.lock.json": JSON.stringify(lock) });
    const r = await call(client, "codeplumb_conventions", { kind: "endpoint" });
    const hono = (r.json.conventions as Convention[]).find((c) => c.rule_id === "hono-route");
    expect(hono?.state).toBe("stale");

    const impact = await call(client, "codeplumb_impact", { paths: ["apps/server/src/app.ts"] });
    const notes = impact.json.notes as string[];
    expect(
      notes.filter((n) => n.includes("the radius through routes and tables may be incomplete there")),
    ).toHaveLength(1);
    expect(notes[0]).toMatch(/^\d+ uncovered recipe site group/);

    const trace = await call(client, "codeplumb_trace", { target: "apps/server/src/app.ts" });
    expect(trace.json.note).toMatch(/the radius through routes and tables may be incomplete there/);
    expect(trace.text.length).toBeLessThanOrEqual(4000);
  });

  it("adds no note when nothing is stale or uncovered", async () => {
    const { client } = await setupFixture();
    const impact = await call(client, "codeplumb_impact", { paths: ["apps/server/src/app.ts"] });
    expect((impact.json.notes as string[]).join("\n")).not.toContain("incomplete there");
    const trace = await call(client, "codeplumb_trace", { target: "apps/server/src/app.ts" });
    expect(trace.json.note).toBeUndefined();
  });

  it("lists nothing without a lock", async () => {
    const { client } = await setupFixture({ ".codeplumb/recipe.lock.json": "" });
    const r = await call(client, "codeplumb_conventions", {});
    expect(r.json.conventions).toEqual([]);
    expect(repos.length).toBeGreaterThan(0);
    expect(conns.length).toBeGreaterThan(0);
  });
});
