import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parseRecipe } from "./load.js";
import {
  canonicalJson,
  loadRecipeLock,
  parseRecipeLock,
  RECIPE_ENGINE_VERSION,
  RECIPE_LOCK_PATH,
  type RecipeLock,
  ruleHash,
  ruleStates,
  serializeLock,
  shellHash,
} from "./lock.js";
import { makeRepo } from "./testkit.js";

const rule = (id: string, pattern = "new Hono($$$A)") => ({
  id,
  language: "typescript",
  rule: { pattern },
  emit: { kind: "router" },
  examples: { match: ["new Hono()"], noMatch: [] },
});
const recipeText = (rules: unknown[], extra: Record<string, unknown> = {}) =>
  JSON.stringify({ version: 1, helpers: [], rules, ...extra });
const recipe = (rules: unknown[], extra: Record<string, unknown> = {}) => {
  const r = parseRecipe(recipeText(rules, extra)).recipe;
  if (!r) throw new Error("bad recipe");
  return r;
};

const SHA = "a".repeat(40);
const lockFor = (r: ReturnType<typeof recipe>): RecipeLock => ({
  version: 1,
  engine: RECIPE_ENGINE_VERSION,
  shell: { hash: shellHash(r), revision: 1 },
  rules: Object.fromEntries(
    r.rules.map((x) => [
      x.id,
      {
        hash: ruleHash(x),
        revision: 1,
        origin: "model" as const,
        drafted: { model: "sonnet" as const },
        review: {
          by: "model" as const,
          model: "sonnet" as const,
          independent: false,
          sampled: 3,
          correct: 3,
        },
        evidence: { sha: SHA, matches: 2, nodes: { router: 2 } },
      },
    ]),
  ),
  dismissed: [],
});

describe("hashing", () => {
  it("is stable under key order and whitespace, and changes with any value", () => {
    const a = recipe([rule("r")]).rules[0];
    const reordered = JSON.parse(
      `{ "examples": {"noMatch": [], "match": ["new Hono()"]}, "emit": {"kind":"router"},
         "rule": {"pattern": "new Hono($$$A)"}, "language": "typescript", "id": "r" }`,
    );
    expect(ruleHash(reordered)).toBe(ruleHash(a as never));
    expect(canonicalJson({ b: 1, a: [{ d: 1, c: 2 }] })).toBe('{"a":[{"c":2,"d":1}],"b":1}');
    expect(ruleHash(recipe([rule("r", "new Hono()")]).rules[0] as never)).not.toBe(ruleHash(a as never));
    expect(ruleHash(recipe([rule("s")]).rules[0] as never)).not.toBe(ruleHash(a as never));
  });

  it("shell hash ignores rules and covers every other key", () => {
    const base = shellHash(recipe([rule("r")]));
    expect(shellHash(recipe([rule("r"), rule("s")]))).toBe(base);
    expect(shellHash(recipe([rule("r")], { passthrough: ["With"] }))).not.toBe(base);
    expect(shellHash(recipe([rule("r")], { helpers: ["mount-graph"] }))).not.toBe(base);
  });
});

describe("parseRecipeLock / loadRecipeLock", () => {
  it("an invalid lock gives null and one error", () => {
    for (const text of [
      "{ nope",
      JSON.stringify({ version: 2 }),
      JSON.stringify({ ...lockFor(recipe([rule("r")])), extra: 1 }),
    ]) {
      const r = parseRecipeLock(text);
      expect(r.lock).toBeNull();
      expect(r.errors).toHaveLength(1);
    }
  });

  it("reads from HEAD, a ref and disk; absent is null with no error", async () => {
    const r = recipe([rule("r")]);
    const repo = await makeRepo({ "a.txt": "x\n", [RECIPE_LOCK_PATH]: serializeLock(lockFor(r)) });
    expect(loadRecipeLock(repo.dir, { layer: "main" }).lock?.rules.r?.revision).toBe(1);
    expect(loadRecipeLock(repo.dir, { ref: "HEAD" }).lock).not.toBeNull();
    expect(loadRecipeLock(repo.dir, { layer: "working" }).lock).not.toBeNull();
    const none = await makeRepo({ "a.txt": "x\n" }, "none");
    expect(loadRecipeLock(none.dir, { layer: "main" })).toEqual({ lock: null, errors: [] });
    expect(loadRecipeLock(none.dir, { layer: "working" })).toEqual({ lock: null, errors: [] });
    mkdirSync(join(none.dir, ".codeplumb"), { recursive: true });
    writeFileSync(join(none.dir, RECIPE_LOCK_PATH), "{ bad");
    const bad = loadRecipeLock(none.dir, { layer: "working" });
    expect(bad.lock).toBeNull();
    expect(bad.errors).toHaveLength(1);
  });
});

describe("ruleStates", () => {
  it("approves rules whose hash matches", () => {
    const r = recipe([rule("a"), rule("b")]);
    expect([...ruleStates(r, lockFor(r))]).toEqual([
      ["a", "approved"],
      ["b", "approved"],
    ]);
  });

  it("a changed rule, a new rule, or no lock is unapproved", () => {
    const r = recipe([rule("a"), rule("b")]);
    const lock = lockFor(r);
    const changed = recipe([rule("a", "new Hono()"), rule("b"), rule("c")]);
    const s = ruleStates(changed, lock);
    expect(s.get("a")).toBe("unapproved");
    expect(s.get("b")).toBe("approved");
    expect(s.get("c")).toBe("unapproved");
    expect(ruleStates(r, null).get("a")).toBe("unapproved");
  });

  it("a shell hash mismatch makes every rule unapproved", () => {
    const r = recipe([rule("a")]);
    const s = ruleStates(recipe([rule("a")], { passthrough: ["With"] }), lockFor(r));
    expect(s.get("a")).toBe("unapproved");
  });
});

describe("serializeLock", () => {
  it("is byte-stable through parse and has sorted keys and a trailing newline", () => {
    const lock = lockFor(recipe([rule("b"), rule("a")]));
    const text = serializeLock(lock);
    expect(text.endsWith("}\n")).toBe(true);
    const back = parseRecipeLock(text).lock;
    expect(back).not.toBeNull();
    expect(serializeLock(back as RecipeLock)).toBe(text);
    expect(text.indexOf('"a"')).toBeLessThan(text.indexOf('"b"'));
    expect(text.indexOf('"dismissed"')).toBeLessThan(text.indexOf('"version"'));
  });
});

describe("approved recipes stay approved", () => {
  it.each(["pnpm-turbo", "adapters"])(
    "fixtures/%s: every rule is approved at this engine version",
    (name) => {
      const dir = join(import.meta.dirname, "../../../../fixtures", name, ".codeplumb");
      const loaded = parseRecipe(readFileSync(join(dir, "recipe.json"), "utf8"));
      expect(loaded.errors).toEqual([]);
      const lock = parseRecipeLock(readFileSync(join(dir, "recipe.lock.json"), "utf8")).lock;
      expect(lock).not.toBeNull();
      expect(lock?.engine).toBe(RECIPE_ENGINE_VERSION);
      if (!loaded.recipe) throw new Error("no recipe");
      const states = ruleStates(loaded.recipe, lock);
      expect(states.size).toBeGreaterThan(0);
      expect([...states.values()].every((v) => v === "approved")).toBe(true);
    },
  );
});
