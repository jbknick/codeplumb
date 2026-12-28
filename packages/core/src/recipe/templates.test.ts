import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { indexRepo } from "../indexer.js";
import { openStore } from "../store/index.js";
import { recipeStatus, recipeStatusText } from "./detect.js";
import { readTemplateSites } from "./draft.js";
import { adoptRecipe, promoteRecipe, rejectRule } from "./promote.js";
import { buildReviewSample, type ReviewInput, submitReview } from "./review-gate.js";
import { RecipeSchema } from "./schema.js";
import { proposedRecipeText, proposeFromTemplates, RECIPE_TEMPLATES } from "./templates.js";
import { endpointLabels, indexGraph, makeRepo, pathsFor } from "./testkit.js";
import { buildWorkSheet, claimRecipeWork, type ReviewSheet } from "./work.js";

const here = dirname(fileURLToPath(import.meta.url));
const fixtures = join(here, "../../../../fixtures");

function readTree(root: string, dir = root, out: Record<string, string> = {}): Record<string, string> {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) readTree(root, p, out);
    else out[relative(root, p).split("\\").join("/")] = readFileSync(p, "utf8");
  }
  return out;
}

const stripRecipe = (files: Record<string, string>): Record<string, string> =>
  Object.fromEntries(Object.entries(files).filter(([p]) => !p.startsWith(".codeplumb/recipe")));

async function indexed(files: Record<string, string>) {
  const repo = await makeRepo(files);
  const paths = pathsFor(repo.dir);
  await indexRepo(paths, { layer: "main" });
  const store = openStore(paths.dbPath, { overlayPath: paths.overlayPath, repo: paths.repo });
  return { repo, paths, store };
}

describe("recipe templates", () => {
  it("the hono and hono-openapi templates share one passthrough and list call-return, so both can be promoted into one recipe", () => {
    const shell = (id: string) =>
      RECIPE_TEMPLATES.find((t) => t.id === id)?.shell as Record<string, unknown[]>;
    // `promote` refuses two rules whose shells give a key different values; helpers are merged, passthrough is not.
    expect(shell("hono-openapi").passthrough).toEqual(shell("hono").passthrough);
    expect(shell("hono").helpers).toContain("call-return");
    expect(shell("hono-openapi").helpers).toContain("call-return");
  });

  it("every template is a valid recipe", () => {
    for (const t of RECIPE_TEMPLATES) {
      // `platform-fetch` is for a platform function: it names no dependency and is offered to every app workspace.
      if (t.id === "platform-fetch") expect(t.dependency).toEqual([]);
      else expect(t.dependency.length).toBeGreaterThan(0);
      expect(RecipeSchema.safeParse({ ...t.shell, rules: t.rules }).success, t.id).toBe(true);
      for (const rule of t.rules) {
        const deps = (rule.when as { dependency?: string[] } | undefined)?.dependency ?? [];
        expect(deps.every((d) => t.dependency.includes(d))).toBe(true);
      }
    }
  });

  it("no template rule comes from docs/recipes/", () => {
    const dir = join(here, "../../../../docs/recipes");
    const held = new Set<string>();
    for (const f of readdirSync(dir).filter((n) => n.endsWith(".json"))) {
      const j = JSON.parse(readFileSync(join(dir, f), "utf8")) as { rules?: unknown[] };
      for (const r of j.rules ?? []) held.add(JSON.stringify(r));
    }
    const sources = [
      "pnpm-turbo/.codeplumb/recipe.json",
      "adapters/.codeplumb/recipe.json",
      ...["chi", "gin", "nethttp", "sql"].map((n) => `go-recipes/${n}/.codeplumb/recipe.json`),
      ...["fetch", "axios", "ky"].map((n) => `requests-${n}/.codeplumb/recipe.json`),
      "openapi-routes/.codeplumb/recipe.json",
    ].flatMap((f) => (JSON.parse(readFileSync(join(fixtures, f), "utf8")) as { rules: unknown[] }).rules);
    const reference = new Set(sources.map((r) => JSON.stringify(r)));
    const heldOnly = new Set([...held].filter((r) => !reference.has(r)));
    for (const t of RECIPE_TEMPLATES) {
      for (const rule of t.rules) {
        expect(reference.has(JSON.stringify(rule)), `${t.id}/${String(rule.id)} is a fixture rule`).toBe(
          true,
        );
        // A rule the held-out recipes only share with a fixture reference recipe (it was copied from there) is allowed.
        expect(
          heldOnly.has(JSON.stringify(rule)),
          `${t.id}/${String(rule.id)} not only in docs/recipes`,
        ).toBe(false);
      }
    }
  });

  it("proposes rules on fixtures/adapters that give the reference graph once adopted", async () => {
    const files = readTree(join(fixtures, "adapters"));
    const reference = await indexGraph((await makeRepo(files)).dir);
    expect(reference.nodes.length).toBeGreaterThan(0);

    const { repo, paths, store } = await indexed(stripRecipe(files));
    try {
      const first = await proposeFromTemplates(store, paths);
      expect(Object.keys(first.proposed).sort()).toEqual([
        "drizzle",
        "hono",
        "platform-fetch",
        "tanstack-router",
      ]);
      const rows = store.db
        .prepare("SELECT state, origin FROM recipe_rules WHERE repo = ?")
        .all(store.repo()) as { state: string; origin: string }[];
      expect(rows.length).toBe(Object.values(first.proposed).flat().length);
      expect(rows.every((r) => r.state === "proposed" && r.origin === "template")).toBe(true);
      const work = store.db
        .prepare("SELECT task, status FROM recipe_work WHERE repo = ? AND target LIKE 'rule:%'")
        .all(store.repo()) as { task: string; status: string }[];
      expect(work.length).toBe(rows.length);
      expect(work.every((w) => w.task === "review" && w.status === "pending")).toBe(true);

      // A second run adds nothing.
      expect((await proposeFromTemplates(store, paths)).proposed).toEqual({});

      const text = proposedRecipeText(store);
      expect(text).not.toBeNull();
      mkdirSync(join(repo.dir, ".codeplumb"), { recursive: true });
      writeFileSync(join(repo.dir, ".codeplumb/recipe.json"), text as string);
      expect((await adoptRecipe(paths)).wrote).toBe(true);
      repo.git(["add", "-A"]);
      repo.git(["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-m", "recipe"]);
    } finally {
      store.close();
    }
    const got = await indexGraph(repo.dir);
    const key = (g: typeof reference) =>
      JSON.stringify({
        nodes: g.nodes.map((n) => n.id).sort(),
        edges: g.edges.map((e) => `${e.kind}|${e.src}|${e.dst}`).sort(),
      });
    const a = JSON.parse(key(got)) as { nodes: string[]; edges: string[] };
    const b = JSON.parse(key(reference)) as { nodes: string[]; edges: string[] };
    expect({
      nodesMissing: b.nodes.filter((x) => !a.nodes.includes(x)),
      nodesExtra: a.nodes.filter((x) => !b.nodes.includes(x)),
      edgesMissing: b.edges.filter((x) => !a.edges.includes(x)),
      edgesExtra: a.edges.filter((x) => !b.edges.includes(x)),
    }).toEqual({ nodesMissing: [], nodesExtra: [], edgesMissing: [], edgesExtra: [] });
  });

  it("proposes nothing for a repo with none of the dependencies", async () => {
    const { paths, store } = await indexed({
      "package.json": JSON.stringify({ name: "plain", dependencies: { lodash: "^4.0.0" } }),
      "src/a.ts": "export const a = 1;\n",
    });
    try {
      expect((await proposeFromTemplates(store, paths)).proposed).toEqual({});
      expect(store.db.prepare("SELECT COUNT(*) AS n FROM recipe_rules").get()).toEqual({ n: 0 });
    } finally {
      store.close();
    }
  });

  it("leaves a dependency alone when an approved rule already names it", async () => {
    const { paths, store } = await indexed(readTree(join(fixtures, "adapters")));
    try {
      // The framework and ORM templates are skipped; `platform-fetch` has no dependency to approve, so the repo's
      // `fetch` calls (the fixture's recipe has no request rule) are still offered.
      expect((await proposeFromTemplates(store, paths)).proposed).toEqual({
        "platform-fetch": ["fetch-get", "fetch-method"],
      });
    } finally {
      store.close();
    }
  });

  describe("twin rules of two templates", () => {
    const pkg = (name: string, deps: string[]) =>
      JSON.stringify({ name, dependencies: Object.fromEntries(deps.map((d) => [d, "^1.0.0"])) });
    const hono = [
      'import { Hono } from "hono";',
      "export const app = new Hono();",
      "const sub = new Hono();",
      'sub.get("/one", (c) => c.text("ok"));',
      'sub.get("/two", (c) => c.text("ok"));',
      'sub.get("/three", (c) => c.text("ok"));',
      'app.route("/a", sub);',
      "",
    ].join("\n");
    /** A file of `OpenAPIHono` routes: what both templates' plain route rules match. */
    const openapi = (paths: string[]) =>
      [
        'import { OpenAPIHono } from "@hono/zod-openapi";',
        "export const api = new OpenAPIHono();",
        ...paths.map((p) => `api.get("${p}", (c) => c.text("ok"));`),
        "",
      ].join("\n");
    const workspaces = {
      "package.json": JSON.stringify({ name: "root", private: true }),
      "pnpm-workspace.yaml": 'packages:\n  - "apps/*"\n',
      "apps/a/package.json": pkg("@t/a", ["hono", "@hono/zod-openapi"]),
      "apps/a/src/app.ts": hono,
    };

    const writeProposed = (dir: string, store: Parameters<typeof proposedRecipeText>[0]) => {
      mkdirSync(join(dir, ".codeplumb"), { recursive: true });
      writeFileSync(join(dir, ".codeplumb/recipe.json"), proposedRecipeText(store) as string);
    };

    it("adopt passes a rule whose calls an identical approved rule claims, and records the rest", async () => {
      const { repo, paths, store } = await indexed({
        ...workspaces,
        "apps/a/src/api.ts": openapi(["/x", "/y", "/z"]),
        "apps/b/package.json": pkg("@t/b", ["@hono/zod-openapi"]),
        "apps/b/src/app.ts": openapi(["/b"]),
      });
      try {
        await proposeFromTemplates(store, paths);
        writeProposed(repo.dir, store);
        const result = await adoptRecipe(paths);
        expect(result.report.rules.filter((r) => r.id === "openapi-route-plain")).toMatchObject([
          { passed: true },
        ]);
        expect(result.adopted).toContain("openapi-route-plain");
      } finally {
        store.close();
      }
      repo.git(["add", "-A"]);
      repo.git(["commit", "-qm", "recipe"]);
      const g = await indexGraph(repo.dir);
      expect(endpointLabels(g)).toEqual([
        "GET /a/one",
        "GET /a/three",
        "GET /a/two",
        "GET /b",
        "GET /x",
        "GET /y",
        "GET /z",
      ]);
    });

    it("does not propose a rejected rule again under another name", async () => {
      const { paths, store } = await indexed(workspaces);
      try {
        const first = await proposeFromTemplates(store, paths);
        expect(first.proposed.hono).toContain("hono-mount");
        rejectRule(paths, "hono-mount");
        const second = await proposeFromTemplates(store, paths);
        expect(Object.values(second.proposed).flat()).not.toContain("openapi-mount");
        expect(second.dropped).not.toContain("openapi-mount");
      } finally {
        store.close();
      }
    });
  });

  it("holds no sites for a rule the lock already names", async () => {
    const { repo, paths, store } = await indexed(stripRecipe(readTree(join(fixtures, "requests-ky"))));
    try {
      await proposeFromTemplates(store, paths);
      expect([...readTemplateSites(store).keys()]).toContain("ky-instance-read");
      mkdirSync(join(repo.dir, ".codeplumb"), { recursive: true });
      writeFileSync(join(repo.dir, ".codeplumb/recipe.json"), proposedRecipeText(store) as string);
      const { adopted } = await adoptRecipe(paths);
      expect(adopted).toContain("ky-instance-read");
      await proposeFromTemplates(store, paths);
      expect([...readTemplateSites(store).keys()].filter((id) => adopted.includes(id))).toEqual([]);
    } finally {
      store.close();
    }
  });

  describe("request templates", () => {
    const ids = (templateId: string): string[] =>
      (RECIPE_TEMPLATES.find((t) => t.id === templateId)?.rules ?? []).map((r) => String(r.id));

    /** Proposes from the templates, adopts what they proposed and compares the graph with the fixture's reference recipe. */
    async function adoptAndCompare(fixture: string) {
      const files = readTree(join(fixtures, fixture));
      const reference = await indexGraph((await makeRepo(files)).dir);
      const { repo, paths, store } = await indexed(stripRecipe(files));
      let proposed: Record<string, string[]>;
      let dropped: string[];
      try {
        ({ proposed, dropped } = await proposeFromTemplates(store, paths));
        const text = proposedRecipeText(store);
        mkdirSync(join(repo.dir, ".codeplumb"), { recursive: true });
        writeFileSync(join(repo.dir, ".codeplumb/recipe.json"), text as string);
        expect((await adoptRecipe(paths)).wrote).toBe(true);
        repo.git(["add", "-A"]);
        repo.git(["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-m", "recipe"]);
      } finally {
        store.close();
      }
      const got = await indexGraph(repo.dir);
      const key = (g: typeof reference) => ({
        nodes: g.nodes.map((n) => `${n.id}|${n.kind}|${n.label}|${String(n.data.reason ?? "")}`).sort(),
        edges: g.edges.map((e) => `${e.kind}|${e.src}|${e.dst}|${e.evidence.join(",")}`).sort(),
      });
      return { proposed, dropped, got: key(got), want: key(reference) };
    }

    it.each([
      ["requests-fetch", "platform-fetch"],
      ["requests-axios", "axios"],
      ["requests-ky", "ky"],
    ])(
      "%s: the %s template is proposed, every rule passes the gate and adopting gives the reference graph",
      async (fixture, id) => {
        const r = await adoptAndCompare(fixture);
        expect(r.proposed[id]).toEqual(ids(id));
        expect(r.dropped.filter((d) => ids(id).includes(d))).toEqual([]);
        expect(r.got).toEqual(r.want);
        // Only the template of the fixture's library is proposed next to the Hono rules of its server.
        expect(Object.keys(r.proposed).sort()).toEqual(["hono", id].sort());
      },
    );

    it("openapi-routes: the hono-openapi rules pass the gate (the Hono rules fail it: no Hono app) and adopting gives the reference graph", async () => {
      const r = await adoptAndCompare("openapi-routes");
      // `openapi-route-plain` stands for the `hono-route` rule on a repo whose apps are all `OpenAPIHono`.
      expect(r.proposed["hono-openapi"]).toEqual(ids("hono-openapi"));
      expect(r.dropped.filter((d) => ids("hono-openapi").includes(d))).toEqual([]);
      expect(r.got).toEqual(r.want);
    });

    const web = (calls: string, deps: Record<string, string> = { react: "^19.0.0" }, dir = "apps/web") => ({
      "package.json": JSON.stringify({ name: "root", private: true }),
      "pnpm-workspace.yaml": 'packages:\n  - "apps/*"\n  - "packages/*"\n',
      [`${dir}/package.json`]: JSON.stringify({ name: "@t/web", dependencies: deps }),
      [`${dir}/src/calls.ts`]: calls,
    });
    const library = [
      'import axios from "axios";',
      'import ky from "ky";',
      'export const a = () => fetch("/api/users");',
      'export const b = () => axios.get("https://api.example.com/users");',
      'export const c = () => ky.get("/api/users");',
      'const api = axios.create({ baseURL: "/api" });',
      'export const d = () => api.get("/users");',
      "",
    ].join("\n");

    it("a workspace with no dependency on axios or ky is offered only platform-fetch", async () => {
      // The calls are there; the dependencies are not.
      const { paths, store } = await indexed(web(library));
      try {
        const got = await proposeFromTemplates(store, paths);
        expect(got.proposed).toEqual({ "platform-fetch": ["fetch-get"] });
        expect(got.dropped.some((d) => d.startsWith("axios-") || d.startsWith("ky-"))).toBe(false);
      } finally {
        store.close();
      }
    });

    it("offers axios and ky when the workspace depends on them", async () => {
      const { paths, store } = await indexed(web(library, { axios: "^1.7.0", ky: "^1.7.0" }));
      try {
        const got = await proposeFromTemplates(store, paths);
        expect(Object.keys(got.proposed).sort()).toEqual(["axios", "ky", "platform-fetch"]);
        expect(got.proposed.axios).toEqual(["axios-instance-read", "axios-default-read"]);
        expect(got.proposed.ky).toEqual(["ky-default-read"]);
      } finally {
        store.close();
      }
    });

    it("a repo that never calls fetch gets no platform-fetch rule", async () => {
      const { paths, store } = await indexed(web('export const a = () => load("/api/users");\n'));
      try {
        const got = await proposeFromTemplates(store, paths);
        expect(got.proposed).toEqual({});
        expect(got.dropped).toEqual(["fetch-get", "fetch-method"]);
      } finally {
        store.close();
      }
    });

    it("offers platform-fetch to the one workspace of a single-package repo, not to a library package", async () => {
      const calls = 'export const a = () => fetch("/api/users");\n';
      const single = await indexed({
        "package.json": JSON.stringify({ name: "solo", dependencies: { react: "^19.0.0" } }),
        "src/calls.ts": calls,
      });
      try {
        expect((await proposeFromTemplates(single.store, single.paths)).proposed).toEqual({
          "platform-fetch": ["fetch-get"],
        });
      } finally {
        single.store.close();
      }
      const lib = await indexed(web(calls, { react: "^19.0.0" }, "packages/sdk"));
      try {
        expect(lib.store.listWorkspaces().some((w) => w.kind === "app")).toBe(false);
        expect((await proposeFromTemplates(lib.store, lib.paths)).proposed).toEqual({});
      } finally {
        lib.store.close();
      }
    });

    it("skips a template whose dependency an approved rule names, and still offers platform-fetch", async () => {
      // `requests-axios` is approved with `when.dependency: ["axios"]` rules; add a fetch call to it.
      const files = {
        ...readTree(join(fixtures, "requests-axios")),
        "apps/web/src/features/plain.ts": 'export const p = () => fetch("/api/users");\n',
      };
      const { paths, store } = await indexed(files);
      try {
        expect((await proposeFromTemplates(store, paths)).proposed).toEqual({
          "platform-fetch": ["fetch-get"],
        });
      } finally {
        store.close();
      }
    });
  });
});

describe("review of a template rule", () => {
  const solo = (calls: number) => ({
    "package.json": JSON.stringify({ name: "solo", dependencies: { react: "^19.0.0" } }),
    "src/calls.ts": Array.from(
      { length: calls },
      (_, i) => `export const a${i} = () => fetch("/api/users/${i}");\n`,
    ).join(""),
  });
  type Indexed = Awaited<ReturnType<typeof indexed>>;

  /** The queued review as versions up to 0.22.0 wrote it: no revision in the target. */
  const asOldItem = ({ store }: Indexed) =>
    store.db.prepare("UPDATE recipe_work SET target = 'rule:fetch-get' WHERE task = 'review'").run();
  const items = ({ store }: Indexed) =>
    store.db.prepare("SELECT target, status FROM recipe_work WHERE task = 'review'").all();
  const state = ({ store }: Indexed) =>
    store.db.prepare("SELECT state FROM recipe_rules WHERE rule_id = 'fetch-get'").get();

  /** Claims the queued review and answers every sampled site as correct. */
  async function review({ store, paths }: Indexed, decision: ReviewInput["decision"]) {
    const item = claimRecipeWork(store, { workerId: "reviewer", role: "reviewer" });
    if (!item) throw new Error("no review item");
    const sample = await buildReviewSample(store, paths, item);
    const sheet = buildWorkSheet(store, paths, item, { sample }) as ReviewSheet;
    expect(sheet.rule).toMatchObject({ id: "fetch-get" });
    expect(sheet.sample.length).toBeGreaterThan(0);
    return submitReview(
      store,
      paths,
      item.id,
      {
        decision,
        reason: decision === "approve" ? "none" : "false_positive",
        verdicts: sheet.sample.map((s) => ({ site: s.id as string, verdict: "correct" })),
      },
      { workerId: "reviewer" },
    );
  }

  for (const [decision, outcome] of [
    ["approve", "approved"],
    ["reject", "rejected"],
  ] as const) {
    it(`${decision}: from the queue to the stored rule`, async () => {
      const repo = await indexed(solo(2));
      try {
        await proposeFromTemplates(repo.store, repo.paths);
        expect(items(repo)).toEqual([{ target: "rule:fetch-get@1", status: "pending" }]);
        expect(await review(repo, decision)).toEqual({ state: outcome, rule_id: "fetch-get" });
        expect(state(repo)).toEqual({ state: outcome });
        expect(items(repo)).toMatchObject([{ status: "done" }]);
      } finally {
        repo.store.close();
      }
    });

    it(`${decision}: an item queued without a revision, after init runs twice more`, async () => {
      const repo = await indexed(solo(2));
      try {
        await proposeFromTemplates(repo.store, repo.paths);
        asOldItem(repo);
        await proposeFromTemplates(repo.store, repo.paths);
        await proposeFromTemplates(repo.store, repo.paths);
        expect(items(repo)).toEqual([{ target: "rule:fetch-get", status: "pending" }]);
        expect(await review(repo, decision)).toEqual({ state: outcome, rule_id: "fetch-get" });
        expect(state(repo)).toEqual({ state: outcome });
        expect(claimRecipeWork(repo.store, { workerId: "reviewer", role: "reviewer" })).toBeNull();
      } finally {
        repo.store.close();
      }
    });
  }

  it("approves a rule with one match, which is all a template rule needs", async () => {
    const repo = await indexed(solo(1));
    try {
      await proposeFromTemplates(repo.store, repo.paths);
      expect(await review(repo, "approve")).toEqual({ state: "approved", rule_id: "fetch-get" });
    } finally {
      repo.store.close();
    }
  });

  it("recipe reject closes the review, with or without a revision in its target", async () => {
    for (const old of [false, true]) {
      const repo = await indexed(solo(2));
      try {
        await proposeFromTemplates(repo.store, repo.paths);
        if (old) asOldItem(repo);
        rejectRule(repo.paths, "fetch-get");
        expect(items(repo)).toMatchObject([{ status: "done" }]);
      } finally {
        repo.store.close();
      }
    }
  });
});

describe("review of whole templates", () => {
  type Indexed = Awaited<ReturnType<typeof indexed>>;
  type Decision = ReviewInput["decision"];
  const STATE = { approve: "approved", revise: "proposed", reject: "rejected" } as const;

  const proposedFrom = async (fixture: string) => {
    const repo = await indexed(stripRecipe(readTree(join(fixtures, fixture))));
    const proposal = await proposeFromTemplates(repo.store, repo.paths);
    return { ...repo, ids: Object.values(proposal.proposed).flat() };
  };

  /** Claims every queued review, answers each sampled site as correct and decides what `decide` says. */
  async function reviewAll({ store, paths }: Indexed, decide: (ruleId: string) => Decision) {
    for (;;) {
      const item = claimRecipeWork(store, { workerId: "reviewer", role: "reviewer" });
      if (!item) return;
      const ruleId = item.target.replace(/^rule:|@\d+$/g, "");
      const decision = decide(ruleId);
      const sample = await buildReviewSample(store, paths, item);
      const result = await submitReview(
        store,
        paths,
        item.id,
        {
          decision,
          reason: decision === "approve" ? "none" : "too_broad",
          verdicts: sample.map((s) => ({
            site: s.id as string,
            verdict: s.group === "unmatched" ? "correctly_unmatched" : "correct",
          })),
        },
        { workerId: "reviewer" },
      );
      // The answer is what is stored.
      expect(result, ruleId).toMatchObject({ rule_id: ruleId, state: STATE[decision] });
    }
  }

  const states = ({ store }: Indexed) =>
    Object.fromEntries(
      (
        store.db.prepare("SELECT rule_id, state FROM recipe_rules ORDER BY rowid").all() as {
          rule_id: string;
          state: string;
        }[]
      ).map((r) => [r.rule_id, r.state]),
    );

  // Together: the chi, gin, drizzle, hono, hono-openapi, tanstack, platform-fetch, ky and axios templates.
  const FIXTURES = ["go-recipes", "adapters", "openapi-routes", "requests-ky", "requests-axios"];

  it.each(FIXTURES)(
    "%s: any mix of approve, revise and reject, in either order, stores what was answered",
    async (fixture) => {
      const mix: Decision[] = ["approve", "revise", "reject"];
      for (const shift of [0, 1, 2]) {
        const repo = await proposedFrom(fixture);
        try {
          // The queue is read by priority, then id: a priority by position reverses the order of the second run.
          if (shift === 1)
            repo.ids.forEach((id, i) => {
              repo.store.db
                .prepare("UPDATE recipe_work SET priority = ? WHERE target = ?")
                .run(i + 1, `rule:${id}@1`);
            });
          const decide = (id: string) => mix[(repo.ids.indexOf(id) + shift) % 3] as Decision;
          await reviewAll(repo, decide);
          expect(states(repo)).toEqual(Object.fromEntries(repo.ids.map((id) => [id, STATE[decide(id)]])));
          // A later init neither proposes a reviewed rule again nor queues it.
          expect((await proposeFromTemplates(repo.store, repo.paths)).proposed).toEqual({});
        } finally {
          repo.store.close();
        }
      }
    },
    600_000,
  );

  it("a rejected router does not stop the other rules of its template from being approved", async () => {
    const repo = await proposedFrom("go-recipes");
    try {
      const routers = ["chi-router", "gin-engine"];
      // The routers go first.
      for (const id of routers)
        repo.store.db.prepare("UPDATE recipe_work SET priority = 1 WHERE target = ?").run(`rule:${id}@1`);
      await reviewAll(repo, (id) => (routers.includes(id) ? "reject" : "approve"));
      expect(states(repo)).toEqual(
        Object.fromEntries(repo.ids.map((id) => [id, routers.includes(id) ? "rejected" : "approved"])),
      );
    } finally {
      repo.store.close();
    }
  }, 120_000);

  it("promote names a rejected router, and adding it as the warning says gives the rules their router", async () => {
    const repo = await proposedFrom("go-recipes");
    try {
      const routers = ["chi-router", "gin-engine"];
      await reviewAll(repo, (id) => (routers.includes(id) ? "reject" : "approve"));
      const promoted = promoteRecipe(repo.paths);
      expect(promoted.unrouted?.map((m) => m.router)).toEqual(routers);
      expect(promoted.unrouted?.[0]?.needed_by).toContain("chi-verb");
      expect(promoted.unrouted?.[1]?.needed_by).toContain("gin-verb");

      const file = join(repo.repo.dir, ".codeplumb/recipe.json");
      const recipe = JSON.parse(readFileSync(file, "utf8")) as { rules: unknown[] };
      const added = promoted.unrouted?.map((m) => m.rule) ?? [];
      writeFileSync(file, JSON.stringify({ ...recipe, rules: [...recipe.rules, ...added] }));
      expect((await adoptRecipe(repo.paths)).adopted.sort()).toEqual(routers);
    } finally {
      repo.store.close();
    }
  }, 120_000);

  it("status lists a flagged router with the rules that need it, and a rule that failed the gate", async () => {
    const repo = await proposedFrom("go-recipes");
    try {
      await reviewAll(repo, (id) => (id === "chi-router" ? "revise" : "approve"));
      repo.store.db
        .prepare(
          `UPDATE recipe_rules SET state = 'proposed', review = '{"outcome":"proposed","why":"gate_failed"}' WHERE rule_id = 'gin-use'`,
        )
        .run();
      const status = recipeStatus(repo.paths);
      expect(status.flagged).toMatchObject([
        { rule_id: "chi-router", why: "revise" },
        { rule_id: "gin-use", why: "gate_failed" },
      ]);
      expect(status.flagged?.[0]?.needed_by).toContain("chi-verb");
      const text = recipeStatusText(status);
      expect(text).toContain("make nothing without the router rule chi-router");
      expect(text).toContain("gin-use: the reviewer approved it, but the gate failed at review");
      expect(text).toContain("`shell` keys");
    } finally {
      repo.store.close();
    }
  }, 120_000);

  it("an approval over too many unsure sites is flagged as that, not as a revise", async () => {
    const repo = await proposedFrom("go-recipes");
    try {
      // `chi-verb` has more than one sampled site; with no verdict each counts as unsure.
      repo.store.db.prepare("UPDATE recipe_work SET priority = 1 WHERE target = 'rule:chi-verb@1'").run();
      const item = claimRecipeWork(repo.store, { workerId: "reviewer", role: "reviewer" });
      const input: ReviewInput = { decision: "approve", reason: "none", verdicts: [] };
      await submitReview(repo.store, repo.paths, item?.id as string, input, { workerId: "reviewer" });
      const [flag] = recipeStatus(repo.paths).flagged ?? [];
      expect(flag).toMatchObject({ rule_id: "chi-verb", why: "revise", over: ["unsure"] });
      expect(recipeStatusText(recipeStatus(repo.paths))).toContain(
        "chi-verb: the reviewer approved it, but too many sites were unsure",
      );
    } finally {
      repo.store.close();
    }
  }, 120_000);

  it("revise on a template rule keeps it proposed, lists it for a person and is not promoted", async () => {
    const repo = await proposedFrom("go-recipes");
    try {
      await reviewAll(repo, (id) => (id === "chi-use" ? "revise" : "approve"));
      expect(states(repo)["chi-use"]).toBe("proposed");
      expect(
        repo.store.db.prepare("SELECT COUNT(*) AS n FROM recipe_work WHERE status <> 'done'").get(),
      ).toEqual({ n: 0 });

      const status = recipeStatus(repo.paths);
      expect(status.flagged).toMatchObject([
        { rule_id: "chi-use", reasons: ["too_broad"], rule: { id: "chi-use" } },
      ]);
      const text = recipeStatusText(status);
      expect(text).toContain("chi-use: the reviewer asked for a revision (too_broad)");
      expect(text).toContain("codeplumb recipe reject");

      const promoted = promoteRecipe(repo.paths);
      expect(promoted.wrote).toBe(true);
      expect(promoted.added.sort()).toEqual(repo.ids.filter((id) => id !== "chi-use").sort());

      // A person who adds it to the recipe, beside the rules it needs, sees the reasons when adopting it.
      const file = join(repo.repo.dir, ".codeplumb/recipe.json");
      const recipe = JSON.parse(readFileSync(file, "utf8")) as { rules: unknown[] };
      writeFileSync(file, JSON.stringify({ ...recipe, rules: [...recipe.rules, status.flagged?.[0]?.rule] }));
      const adopted = await adoptRecipe(repo.paths);
      expect(adopted.adopted).toEqual(["chi-use"]);
      expect(adopted.flagged).toEqual([{ rule_id: "chi-use", why: "revise", reasons: ["too_broad"] }]);
      expect(recipeStatus(repo.paths).flagged).toBeUndefined();

      rejectRule(repo.paths, "chi-use");
      expect(states(repo)["chi-use"]).toBe("rejected");
    } finally {
      repo.store.close();
    }
  }, 120_000);
});

describe("the looser gate is for template rules only", () => {
  const calls = (n: number) => ({
    "package.json": JSON.stringify({ name: "solo", dependencies: { react: "^19.0.0" } }),
    "src/calls.ts": Array.from(
      { length: n },
      (_, i) => `export const a${i} = () => fetch("/api/users/${i}");\n`,
    ).join(""),
  });

  /** Approves the queued review of `ruleId` with every site correct, after `change` to the store. */
  async function approve(files: Record<string, string>, ruleId: string, change: string) {
    const { paths, store } = await indexed(files);
    try {
      await proposeFromTemplates(store, paths);
      store.db.exec(change);
      store.db.prepare("UPDATE recipe_work SET priority = 1 WHERE target = ?").run(`rule:${ruleId}@1`);
      const item = claimRecipeWork(store, { workerId: "reviewer", role: "reviewer" });
      const sample = await buildReviewSample(store, paths, item as NonNullable<typeof item>);
      return await submitReview(
        store,
        paths,
        item?.id as string,
        {
          decision: "approve",
          reason: "none",
          verdicts: sample.map((s) => ({
            site: s.id as string,
            verdict: s.group === "unmatched" ? "correctly_unmatched" : "correct",
          })),
        },
        { workerId: "reviewer" },
      );
    } finally {
      store.close();
    }
  }

  const gateFailed = { state: "proposed", why: "gate_failed" };
  const goRecipes = () => stripRecipe(readTree(join(fixtures, "go-recipes")));

  it("a model rule needs 2 matches", async () => {
    const asModel = "UPDATE recipe_rules SET origin = 'model' WHERE rule_id = 'fetch-get'";
    expect(await approve(calls(2), "fetch-get", asModel)).toMatchObject({ state: "approved" });
    expect(await approve(calls(1), "fetch-get", asModel)).toMatchObject(gateFailed);
  });

  it("a model rule's matches must be probe sites", async () => {
    // A router call is no probe site. It is given the 2 examples of each kind a model rule needs.
    const asModel = `UPDATE recipe_rules SET origin = 'model', body = json_set(body,
      '$.examples.match[#]', body ->> '$.examples.match[0]',
      '$.examples.noMatch[#]', body ->> '$.examples.noMatch[0]') WHERE rule_id = 'chi-router'`;
    expect(await approve(goRecipes(), "chi-router", asModel)).toMatchObject(gateFailed);
  }, 120_000);

  it("a model rule gets no siblings, whatever its worker is called", async () => {
    const asModel = "UPDATE recipe_rules SET origin = 'model' WHERE rule_id = 'chi-verb'";
    expect(await approve(goRecipes(), "chi-verb", asModel)).toMatchObject(gateFailed);
  }, 120_000);

  it("a model rule whose worker is called like a template is no sibling", async () => {
    const asModel = "UPDATE recipe_rules SET origin = 'model' WHERE rule_id = 'chi-router'";
    expect(await approve(goRecipes(), "chi-verb", asModel)).toMatchObject(gateFailed);
  }, 120_000);
});
