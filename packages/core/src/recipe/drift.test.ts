import { mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { heal } from "../heal/index.js";
import { indexRepo } from "../indexer.js";
import { openStore, type Store } from "../store/index.js";
import { type DriftEntry, recipeDrift, recipeDriftBetween, staleRuleIds, syncDriftWork } from "./drift.js";
import { parseRecipe } from "./load.js";
import {
  parseRecipeLock,
  RECIPE_ENGINE_VERSION,
  type RecipeLock,
  ruleHash,
  serializeLock,
  shellHash,
} from "./lock.js";
import { adoptRecipe } from "./promote.js";
import { makeRepo, pathsFor, type TestRepo } from "./testkit.js";

const here = dirname(fileURLToPath(import.meta.url));
const fixture = join(here, "../../../../fixtures/recipe-drift");

function readTree(dir: string, out: Record<string, string> = {}): Record<string, string> {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) readTree(p, out);
    else out[relative(fixture, p).split("\\").join("/")] = readFileSync(p, "utf8");
  }
  return out;
}

interface Env {
  repo: TestRepo;
  paths: ReturnType<typeof pathsFor>;
  files: Record<string, string>;
}

const text = (env: Env, path: string): string => env.files[path] ?? "";
const json = (env: Env, path: string) => JSON.parse(text(env, path));
const pretty = (v: unknown): string => `${JSON.stringify(v, null, 2)}\n`;

/** The fixture as a committed repo, healed once so its index and the drift bookkeeping exist. */
async function setup(): Promise<Env> {
  const files = readTree(fixture);
  const repo = await makeRepo(files);
  const paths = pathsFor(repo.dir);
  await heal(paths);
  return { repo, paths, files };
}

/** Applies `edits` (null deletes), commits them and heals. */
async function commit(env: Env, edits: Record<string, string | null>): Promise<void> {
  for (const [p, body] of Object.entries(edits)) {
    const abs = join(env.repo.dir, p);
    if (body === null) rmSync(abs, { force: true });
    else {
      mkdirSync(dirname(abs), { recursive: true });
      writeFileSync(abs, body);
    }
  }
  env.repo.git(["add", "-A", "-f"]);
  env.repo.git(["commit", "-q", "-m", "edit"]);
  await heal(env.paths);
}

function withStore<T>(env: Env, fn: (store: Store) => T): T {
  const store = openStore(env.paths.dbPath, { overlayPath: env.paths.overlayPath, repo: env.paths.repo });
  try {
    return fn(store);
  } finally {
    store.close();
  }
}

const drift = (env: Env): DriftEntry[] => withStore(env, (s) => recipeDrift(s, env.paths, "main"));
const pairs = (d: DriftEntry[]): string[] => d.map((e) => `${e.rule_id || "-"}:${e.reason}`);

/** Rewrites one rule of the recipe and brings the lock's hashes along, so the rule is approved but changed. */
function reapprove(env: Env, edit: (recipe: ReturnType<typeof json>) => void): Record<string, string> {
  const recipe = json(env, ".codeplumb/recipe.json");
  edit(recipe);
  const body = pretty(recipe);
  const parsed = parseRecipe(body).recipe;
  const lock = parseRecipeLock(text(env, ".codeplumb/recipe.lock.json")).lock;
  if (!parsed || !lock) throw new Error("fixture");
  for (const rule of parsed.rules) {
    lock.rules[rule.id] = { ...(lock.rules[rule.id] as RecipeLock["rules"][string]), hash: ruleHash(rule) };
  }
  lock.shell.hash = shellHash(parsed);
  return { ".codeplumb/recipe.json": body, ".codeplumb/recipe.lock.json": serializeLock(lock) };
}

describe("recipe drift: the scripted-edit table over fixtures/recipe-drift", () => {
  it("has no drift on the fixture as committed", async () => {
    const env = await setup();
    expect(drift(env)).toEqual([]);
  });

  it("a new endpoint in the existing style: none", async () => {
    const env = await setup();
    await commit(env, {
      "src/app.ts": `${text(env, "src/app.ts")}app.get("/health", listUsers);\napp.put("/users/:id", saveUser);\n`,
    });
    expect(drift(env)).toEqual([]);
  });

  it("a new endpoint through another call shape: uncovered_sites (a draft candidate, no rule)", async () => {
    const env = await setup();
    await commit(env, {
      "src/app.ts": `${text(env, "src/app.ts")}app.head("/a", listUsers);\napp.head("/b", listUsers);\napp.head("/c", listUsers);\n`,
    });
    const d = drift(env);
    expect(pairs(d)).toEqual(["-:uncovered_sites"]);
    expect(d[0]?.sites).toBe(3);
    expect(d[0]?.examples).toEqual(["src/app.ts:10", "src/app.ts:11", "src/app.ts:12"]);
  });

  it("a rule approved while test files hold most of its matches: none (the index never reads them)", async () => {
    const env = await setup();
    const calls = Array.from({ length: 20 }, (_, i) => `app.get("/t${i}", h);\n`).join("");
    await commit(env, {
      "src/app.test.ts": `import { Hono } from "hono";\nconst app = new Hono();\nconst h = () => null;\n${calls}`,
      ".codeplumb/recipe.lock.json": null,
    });
    const adopted = await adoptRecipe(env.paths);
    expect(adopted.adopted.length).toBeGreaterThan(0);
    await commit(env, { "src/extra.ts": "export const extra = 1;\n" });
    expect(drift(env).filter((d) => d.reason === "match_drop")).toEqual([]);
  });

  it("counts a clean working tree left behind: none", async () => {
    const env = await setup();
    withStore(env, (store) =>
      store.replaceRuleStats("working", store.repo(), [
        { ruleId: "hono-middleware", matches: 0, nodes: 0, unreadable: 0 },
      ]),
    );
    expect(withStore(env, (store) => recipeDrift(store, env.paths, "working"))).toEqual([]);
  });

  it("every site of one rule deleted: match_drop", async () => {
    const env = await setup();
    await commit(env, { "src/admin.ts": text(env, "src/admin.ts").replace(/admin\.use.*\n/g, "") });
    expect(pairs(drift(env))).toEqual(["hono-middleware:match_drop"]);
  });

  it("the wrapper function renamed: dangling_ref with the new id as the fix", async () => {
    const env = await setup();
    await commit(env, {
      "src/client.ts": text(env, "src/client.ts").replace("function api", "function request"),
      "src/pages.ts": text(env, "src/pages.ts").replaceAll("api", "request"),
    });
    const d = drift(env);
    expect(pairs(d)).toEqual(["*:dangling_ref"]);
    expect(d[0]).toMatchObject({
      untrusted_ref: "sym:repo:src/client.ts#api",
      fix: "sym:repo:src/client.ts#request",
    });
  });

  it("the wrapper renamed after a plain index (the init path): dangling_ref still carries the fix", async () => {
    const files = readTree(fixture);
    const repo = await makeRepo(files);
    const paths = pathsFor(repo.dir);
    await indexRepo(paths, { layer: "main" }); // what `codeplumb init` does: sets head_sha, records no anchors
    const env: Env = { repo, paths, files };
    await commit(env, {
      "src/client.ts": text(env, "src/client.ts").replace("function api", "function request"),
      "src/pages.ts": text(env, "src/pages.ts").replaceAll("api", "request"),
    });
    const d = drift(env).filter((e) => e.reason === "dangling_ref");
    expect(d).toHaveLength(1);
    expect(d[0]).toMatchObject({
      untrusted_ref: "sym:repo:src/client.ts#api",
      fix: "sym:repo:src/client.ts#request",
    });
  });

  it("the framework dependency removed from the manifest: dangling_ref", async () => {
    const env = await setup();
    await commit(env, {
      "package.json": JSON.stringify({
        name: "recipe-drift",
        version: "1.0.0",
        private: true,
        type: "module",
      }),
    });
    const d = drift(env);
    expect(pairs(d).filter((p) => p.endsWith("dangling_ref"))).toEqual([
      "hono-app:dangling_ref",
      "hono-middleware:dangling_ref",
      "hono-route:dangling_ref",
    ]);
    expect(d.find((e) => e.reason === "dangling_ref")?.untrusted_ref).toBe("hono");
  });

  it("a rule body edited by hand: rule_changed, not stale, with a review item", async () => {
    const env = await setup();
    const recipe = json(env, ".codeplumb/recipe.json");
    recipe.rules[1].constraints.M.regex = "^(get|post)$";
    await commit(env, { ".codeplumb/recipe.json": pretty(recipe) });
    const d = drift(env);
    expect(pairs(d)).toEqual(["hono-route:rule_changed"]);
    expect(staleRuleIds(d)).toEqual([]);
    const review = withStore(env, (s) =>
      s.db.prepare("SELECT task, target, status FROM recipe_work WHERE task = 'review'").all(),
    );
    expect(review).toEqual([{ task: "review", target: "drift:hono-route", status: "pending" }]);
  });

  it("formatting, a renamed local variable and a moved file: none", async () => {
    const env = await setup();
    await commit(env, {
      "src/app.ts": text(env, "src/app.ts").replaceAll("app", "server").replace(/\n\n/g, "\n\n\n"),
    });
    expect(drift(env)).toEqual([]);
    await commit(env, { "src/admin.ts": null, "src/routes/admin.ts": text(env, "src/admin.ts") });
    expect(drift(env)).toEqual([]);
  });
});

describe("recipe drift: the other signals", () => {
  it("engine_changed: every approved rule is stale, and a low-priority review item is queued", async () => {
    const env = await setup();
    const lock = parseRecipeLock(text(env, ".codeplumb/recipe.lock.json")).lock as RecipeLock;
    lock.engine = RECIPE_ENGINE_VERSION + 1;
    await commit(env, { ".codeplumb/recipe.lock.json": serializeLock(lock) });
    const d = drift(env);
    expect(pairs(d)).toEqual([
      "hono-app:engine_changed",
      "hono-middleware:engine_changed",
      "hono-route:engine_changed",
    ]);
    expect(staleRuleIds(d)).toEqual(["hono-app", "hono-middleware", "hono-route"]);
    const items = withStore(env, (s) =>
      s.db.prepare("SELECT priority FROM recipe_work WHERE task = 'review'").all(),
    );
    expect(items).toEqual([{ priority: 0 }, { priority: 0 }, { priority: 0 }]);
  });

  it("example_failed: an approved rule whose example no longer matches", async () => {
    const env = await setup();
    await commit(
      env,
      reapprove(env, (r) => {
        r.rules[2].examples.match = ['app.get("/api", h);'];
      }),
    );
    expect(pairs(drift(env))).toEqual(["hono-middleware:example_failed"]);
  });

  it("a changed shell is one rule_changed entry for the whole recipe", async () => {
    const env = await setup();
    const recipe = json(env, ".codeplumb/recipe.json");
    recipe.helpers = [...recipe.helpers, "param-flow"];
    await commit(env, { ".codeplumb/recipe.json": pretty(recipe) });
    expect(pairs(drift(env))).toEqual(["*:rule_changed"]);
  });

  it("unreadable_growth: more than 20% of a rule's nodes carry a reason", async () => {
    const env = await setup();
    withStore(env, (s) => {
      const set = s.db.prepare(
        "UPDATE recipe_rule_stats SET nodes = 10, unreadable = ? WHERE rule_id = 'hono-route' AND layer = 'main'",
      );
      set.run(3);
      expect(pairs(recipeDrift(s, env.paths, "main"))).toEqual(["hono-route:unreadable_growth"]);
      set.run(2);
      expect(recipeDrift(s, env.paths, "main")).toEqual([]);
    });
  });

  it("dangling_ref: a files glob that matches nothing and a models.explicit key nobody declares", async () => {
    const env = await setup();
    await commit(
      env,
      reapprove(env, (r) => {
        r.rules[2].files = ["nowhere/**/*.ts"];
        r.models = { explicit: { Ghost: "ghosts" } };
      }),
    );
    const d = drift(env).filter((e) => e.reason === "dangling_ref");
    expect(d.map((e) => [e.rule_id, e.untrusted_ref])).toEqual([
      ["*", "Ghost"],
      ["hono-middleware", "nowhere/**/*.ts"],
    ]);
  });
});

describe("recipe drift: the work queue", () => {
  const heads = (f: string): string =>
    `${f}app.head("/a", listUsers);\napp.head("/b", listUsers);\napp.head("/c", listUsers);\n`;
  const items = (env: Env): { task: string; target: string; status: string }[] =>
    withStore(
      env,
      (s) =>
        s.db
          .prepare(
            "SELECT task, target, status FROM recipe_work WHERE target LIKE 'shape:%' OR target LIKE 'rule:%' OR target LIKE 'drift:%' ORDER BY id",
          )
          .all() as { task: string; target: string; status: string }[],
    );
  const count = (env: Env): unknown =>
    withStore(env, (s) => s.db.prepare("SELECT COUNT(*) AS n FROM recipe_work").get());

  it("a draft item for an unowned candidate, closed when the sites go; a heal that changes nothing adds none", async () => {
    const env = await setup();
    expect(items(env)).toEqual([]);
    const before = count(env);
    await heal(env.paths);
    expect(count(env)).toEqual(before);

    await commit(env, { "src/app.ts": heads(text(env, "src/app.ts")) });
    expect(items(env).map((i) => [i.task, i.status])).toEqual([["draft", "pending"]]);
    await commit(env, { "src/app.ts": text(env, "src/app.ts") });
    expect(items(env).map((i) => [i.task, i.status])).toEqual([["draft", "done"]]);
  });

  it("a candidate that belongs to an approved rule's candidate is an update item for that rule, not a draft", async () => {
    const env = await setup();
    await commit(env, { "src/app.ts": heads(text(env, "src/app.ts")) });
    const key = withStore(env, (s) => recipeDrift(s, env.paths, "main")[0]?.shape_key);
    expect(key).toMatch(/^[0-9a-f]{64}$/);
    withStore(env, (s) => {
      s.db
        .prepare(
          "INSERT INTO recipe_rules(repo, rule_id, revision, rule_hash, body, state, origin, candidate) VALUES (?, 'hono-route', 1, 'x', '{}', 'approved', 'human', ?)",
        )
        .run(s.repo(), `shape:${key}`);
      const sync = syncDriftWork(s, env.paths, "main");
      expect(pairs(sync.drift)).toEqual(["hono-route:uncovered_sites"]);
      expect(staleRuleIds(sync.drift)).toEqual(["hono-route"]);
      expect(syncDriftWork(s, env.paths, "main").added).toBe(0);
    });
    const all = items(env);
    expect(all.filter((i) => i.status === "pending").map((i) => [i.task, i.target])).toEqual([
      ["update", "rule:hono-route"],
    ]);
    expect(all.find((i) => i.task === "draft")?.status).toBe("done");
  });

  it("drift between two refs indexes nothing and reports what the head introduces and resolves", async () => {
    const env = await setup();
    const base = env.repo.git(["rev-parse", "HEAD"]).trim();
    const recipe = json(env, ".codeplumb/recipe.json");
    recipe.rules[1].constraints.M.regex = "^(get|post)$";
    await commit(env, { ".codeplumb/recipe.json": pretty(recipe) });
    const head = env.repo.git(["rev-parse", "HEAD"]).trim();
    const r = withStore(env, (s) => recipeDriftBetween(s, env.paths, base, head));
    expect(pairs(r.base)).toEqual([]);
    expect(pairs(r.introduced)).toEqual(["hono-route:rule_changed"]);
    expect(r.resolved).toEqual([]);
    const back = withStore(env, (s) => recipeDriftBetween(s, env.paths, head, base));
    expect(pairs(back.resolved)).toEqual(["hono-route:rule_changed"]);
  });
});
