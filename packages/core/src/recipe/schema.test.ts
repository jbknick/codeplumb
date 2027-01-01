import { describe, expect, it } from "vitest";
import { parseRecipe } from "./load.js";
import { MAX_PATTERN_LENGTH, RecipeSchema, RuleSchema } from "./schema.js";

const rule = {
  id: "hono-route",
  language: "typescript",
  when: { dependency: ["hono"] },
  rule: { pattern: "$APP.get($P, $$$H)" },
  constraints: { P: { kind: "string" } },
  emit: {
    kind: "endpoint",
    receiver: "$APP",
    method: "=GET",
    path: "$P",
    handler: "$$$H",
    data: { adapter: "hono" },
  },
  examples: { match: ["app.get('/a', h)"], noMatch: ["app.use('/a', h)"] },
};
const recipe = (over: Record<string, unknown> = {}) => ({
  version: 1,
  helpers: ["resolve-names", "mount-graph"],
  rules: [rule],
  ...over,
});

describe("RecipeSchema", () => {
  it("accepts a complete recipe", () => {
    expect(RecipeSchema.safeParse(recipe()).success).toBe(true);
  });

  it("accepts every emit kind", () => {
    const emits = [
      { kind: "router", base: "$B" },
      { kind: "mount", parent: "$P", prefix: "$X", child: "$$$C", childIsScope: true },
      { kind: "endpoint", receiver: "$R", method: "$M", handler: "$H", pathFromChain: true },
      { kind: "middleware", receiver: "$R", path: "$P", handler: "$$$H" },
      { kind: "route", id: "$ID", options: "$O", root: false },
      { kind: "fileRoute", convention: "tanstack-router", id: "$ID", options: "$O" },
      { kind: "fileEndpoint", convention: "next-app-router", method: "$M" },
      { kind: "fileEndpoint", convention: "next-pages-api" },
    ];
    for (const emit of emits) expect(RuleSchema.safeParse({ ...rule, emit }).success).toBe(true);
  });

  it("accepts the data-access emits, the helpers' recipe fields and a text rule", () => {
    const emits = [
      {
        kind: "table",
        name: "$N",
        model: "@class",
        binding: true,
        data: { adapter: "x", columns: { keysOf: "$$$A" } },
      },
      { kind: "table", name: ["$N", "@class"] },
      { kind: "read", table: "$T" },
      { kind: "write", model: "$$$M", method: "$M" },
      { kind: "read", receiver: "$R", receiverDecl: ["\\bx\\s*:\\s*Repo<(\\w+)>"], method: "$M" },
    ];
    for (const emit of emits) expect(RuleSchema.safeParse({ ...rule, emit }).success).toBe(true);
    expect(
      RecipeSchema.safeParse(
        recipe({
          helpers: ["sql-text", "text-rules", "model-naming", "method-classes"],
          models: { explicit: { User: "users" }, snakeCase: true, plural: true },
          methods: { read: ["find"], write: ["save"] },
          tablePassthrough: ["alias"],
          sql: { tags: ["sql"], files: ["src/**"], exclude: ["test/**"], sqlFiles: ["db/**/*.sql"] },
        }),
      ).success,
    ).toBe(true);
    const text = {
      id: "model",
      language: "text",
      files: ["**/*.schema"],
      rule: { regex: "^model\\s+(\\w+)", flags: "gm" },
      emit: { kind: "table", name: "$1", model: "$1" },
      examples: { match: ["model A"], noMatch: [] },
    };
    expect(RuleSchema.safeParse(text).success).toBe(true);
    expect(RuleSchema.safeParse({ ...text, files: [] }).success).toBe(false);
    expect(RuleSchema.safeParse({ ...text, emit: { kind: "read", table: "$1" } }).success).toBe(false);
    expect(RuleSchema.safeParse({ ...text, emit: { ...text.emit, name: "$N" } }).success).toBe(false);
  });

  it("rejects a read or write that names no table source, and a text rule with no files", () => {
    expect(RuleSchema.safeParse({ ...rule, emit: { kind: "read", method: "$M" } }).success).toBe(false);
    expect(RuleSchema.safeParse({ ...rule, emit: { kind: "write", receiver: "$R" } }).success).toBe(false);
    expect(RuleSchema.safeParse({ ...rule, emit: { kind: "table", name: "plain" } }).success).toBe(false);
  });

  it("rejects an unknown key at the top, in a rule and in an emit", () => {
    expect(RecipeSchema.safeParse(recipe({ extra: 1 })).success).toBe(false);
    expect(RecipeSchema.safeParse(recipe({ dependencies: [] })).success).toBe(false);
    expect(RuleSchema.safeParse({ ...rule, extra: 1 }).success).toBe(false);
    expect(RuleSchema.safeParse({ ...rule, emit: { ...rule.emit, extra: 1 } }).success).toBe(false);
  });

  it("rejects an unknown emit kind, helper and convention", () => {
    expect(RuleSchema.safeParse({ ...rule, emit: { kind: "exec", run: "rm -rf /" } }).success).toBe(false);
    expect(RecipeSchema.safeParse(recipe({ helpers: ["eval"] })).success).toBe(false);
    expect(
      RuleSchema.safeParse({ ...rule, emit: { kind: "fileRoute", convention: "next-app" } }).success,
    ).toBe(false);
  });

  it("rejects a fileRoute or fileEndpoint with the other kind's convention", () => {
    expect(
      RuleSchema.safeParse({ ...rule, emit: { kind: "fileRoute", convention: "next-app-router" } }).success,
    ).toBe(false);
    expect(
      RuleSchema.safeParse({
        ...rule,
        emit: { kind: "fileEndpoint", convention: "tanstack-router", method: "$M" },
      }).success,
    ).toBe(false);
  });

  it("needs a method for an app-router endpoint", () => {
    const emit = { kind: "fileEndpoint", convention: "next-app-router" };
    expect(RuleSchema.safeParse({ ...rule, emit }).success).toBe(false);
  });

  it("checks an ast-grep rule's own shape: a non-string pattern and unknown keys fail", () => {
    expect(RuleSchema.safeParse({ ...rule, rule: { pattern: 42 } }).success).toBe(false);
    expect(RuleSchema.safeParse({ ...rule, rule: { script: "x" } }).success).toBe(false);
    expect(RuleSchema.safeParse({ ...rule, rule: {} }).success).toBe(false);
    expect(
      RuleSchema.safeParse({
        ...rule,
        rule: { pattern: "f($A)", inside: { kind: "function_declaration", stopBy: "end" } },
      }).success,
    ).toBe(true);
  });

  it("a rule with a code-like string is still only data", () => {
    const g = globalThis as { __ran?: boolean };
    const sneaky = {
      ...rule,
      id: "sneaky",
      rule: { pattern: "(() => { globalThis.__ran = true })()" },
      emit: { ...rule.emit, path: "$P" },
      examples: { match: ["require('child_process').execSync('touch /tmp/x')"], noMatch: [] },
    };
    const r = parseRecipe(JSON.stringify(recipe({ rules: [sneaky] })));
    expect(r.errors).toEqual([]);
    expect(r.recipe?.rules[0]?.rule).toEqual({ pattern: "(() => { globalThis.__ran = true })()" });
    expect(g.__ran).toBeUndefined();
  });

  it("requires examples, a known language and a recognizable capture", () => {
    const { examples: _e, ...noExamples } = rule;
    expect(RuleSchema.safeParse(noExamples).success).toBe(false);
    expect(RuleSchema.safeParse({ ...rule, language: "python" }).success).toBe(false);
    expect(RuleSchema.safeParse({ ...rule, emit: { ...rule.emit, receiver: "APP" } }).success).toBe(false);
  });
});

describe("Go rules", () => {
  const goRule = {
    id: "mux-handle-func",
    language: "go",
    rule: { pattern: "$R.HandleFunc($P, $H)" },
    emit: { kind: "endpoint", receiver: "$R", methodInPath: true, path: "$P", handler: "$H" },
    examples: { match: ['mux.HandleFunc("GET /a", h)'], noMatch: [] },
  };

  it("accepts the emits a Go rule can make", () => {
    const emits = [
      { kind: "router", base: "$B" },
      { kind: "mount", parent: "$P", prefix: "$X" },
      { kind: "mount", parent: "$P", prefix: "$X", child: "$C", childIsScope: true },
      { kind: "endpoint", receiver: "$R", method: "$M", path: "$P", handler: "$$$H" },
      { kind: "endpoint", receiver: "$R", method: "=ALL", methodInPath: true, path: "$P", handler: "$H" },
      { kind: "middleware", receiver: "$R", handler: "$$$H" },
      { kind: "table", name: ["$N", "$M"], model: "$M", data: { file: "@file", line: "@line" } },
      { kind: "read", model: "$V", method: "$M" },
      { kind: "write", table: "$T" },
    ];
    for (const emit of emits) expect(RuleSchema.safeParse({ ...goRule, emit }).success).toBe(true);
  });

  it("rejects what a Go rule cannot say", () => {
    const bad = [
      { kind: "route", id: "$ID" },
      { kind: "fileRoute", convention: "tanstack-router" },
      { kind: "fileEndpoint", convention: "next-app-router", method: "$M" },
      // an endpoint needs a method, or a method read from its path
      { kind: "endpoint", receiver: "$R", path: "$P", handler: "$H" },
      { kind: "endpoint", receiver: "$R", method: "$M", path: "$P", handler: "$H", pathFromChain: true },
      { kind: "table", name: "$N", binding: true },
      { kind: "table", name: "@class" },
      { kind: "read", receiver: "$R", receiverDecl: ["x"] },
      { kind: "read", method: "$M" },
    ];
    for (const emit of bad) expect(RuleSchema.safeParse({ ...goRule, emit }).success).toBe(false);
  });

  it("is dropped with an error naming the rule when it is invalid, and the rest of the recipe runs", () => {
    const r = parseRecipe(
      JSON.stringify(
        recipe({
          rules: [rule, { ...goRule, id: "bad-go", emit: { kind: "route", id: "$X" } }, goRule],
        }),
      ),
    );
    expect(r.recipe?.rules.map((x) => x.id)).toEqual(["hono-route", "mux-handle-func"]);
    expect(r.errors).toHaveLength(1);
    expect(r.errors[0]).toContain("recipe rule bad-go skipped");
  });

  it("accepts a text rule that attributes a query to a Go function", () => {
    const text = {
      id: "queries",
      language: "text",
      files: ["db/query/*.sql"],
      rule: { regex: "-- name: (\\w+) :\\w+\\n([^;]*;)" },
      emit: { kind: "query", fn: "$1", sql: "$2", files: ["db/gen/*.go"] },
      examples: { match: [], noMatch: [] },
    };
    expect(RuleSchema.safeParse(text).success).toBe(true);
    expect(RuleSchema.safeParse({ ...text, emit: { kind: "query", fn: "$1" } }).success).toBe(false);
    expect(RuleSchema.safeParse({ ...text, emit: { ...text.emit, fn: "name" } }).success).toBe(false);
  });
});

describe("the request emit", () => {
  const request = {
    id: "plain-request",
    language: "typescript",
    rule: { pattern: "fetch($URL, $$$REST)" },
    emit: { kind: "request", method: "=GET", path: "$URL" },
    examples: { match: ["fetch('/a')"], noMatch: ["load('/a')"] },
  };
  const withEmit = (emit: Record<string, unknown>) => ({ ...request, emit });

  it("parses, with and without a receiver", () => {
    expect(RuleSchema.safeParse(request).success).toBe(true);
    const instance = withEmit({
      kind: "request",
      method: "=GET",
      path: "$PATH",
      receiver: "$API",
      receiverDecl: ["\\.create\\(\\{[^}]*baseURL:\\s*[\"']([^\"']*)"],
      data: { adapter: "x" },
    });
    expect(RuleSchema.safeParse(instance).success).toBe(true);
    expect(
      RuleSchema.safeParse(withEmit({ kind: "request", method: "$M", path: "$P", receiver: "$R" })).success,
    ).toBe(true);
  });

  it("refuses receiverDecl without receiver", () => {
    const r = RuleSchema.safeParse(
      withEmit({ kind: "request", method: "=GET", path: "$P", receiverDecl: ["x"] }),
    );
    expect(r.success).toBe(false);
  });

  it("refuses a missing method or path, an unknown field and a pattern over the cap", () => {
    expect(RuleSchema.safeParse(withEmit({ kind: "request", path: "$P" })).success).toBe(false);
    expect(RuleSchema.safeParse(withEmit({ kind: "request", method: "=GET" })).success).toBe(false);
    expect(
      RuleSchema.safeParse(withEmit({ kind: "request", method: "=GET", path: "$P", handler: "$H" })).success,
    ).toBe(false);
    expect(
      RuleSchema.safeParse(
        withEmit({
          kind: "request",
          method: "=GET",
          path: "$P",
          receiver: "$R",
          receiverDecl: ["a".repeat(MAX_PATTERN_LENGTH + 1)],
        }),
      ).success,
    ).toBe(false);
  });

  it("is an emit of TypeScript and Go rules, never of a text rule, and `leading-base` is a helper a recipe may list", () => {
    const go = { ...request, language: "go", rule: { pattern: "get($URL)" } };
    expect(RuleSchema.safeParse(go).success).toBe(true);
    const goReceiver = {
      ...go,
      emit: {
        kind: "request",
        method: "$M",
        path: "$P",
        receiver: "$C",
        receiverDecl: ["{prop}\\s+\\*?http\\.Client"],
      },
    };
    expect(RuleSchema.safeParse(goReceiver).success).toBe(true);
    // The Go emit has the TypeScript fields and no others; `receiverDecl` needs `receiver`.
    expect(RuleSchema.safeParse({ ...go, emit: { ...go.emit, handler: "$H" } }).success).toBe(false);
    expect(RuleSchema.safeParse({ ...go, emit: { ...go.emit, receiverDecl: ["x"] } }).success).toBe(false);
    expect(RuleSchema.safeParse({ ...go, emit: { kind: "request", path: "$P" } }).success).toBe(false);
    const text = { ...request, language: "text", files: ["**/*.sql"], rule: { regex: "x" } };
    expect(RuleSchema.safeParse(text).success).toBe(false);
    expect(RecipeSchema.safeParse(recipe({ helpers: ["leading-base"], rules: [request] })).success).toBe(
      true,
    );
  });

  it("loads, as a recipe that has only request rules", () => {
    const r = parseRecipe(JSON.stringify(recipe({ helpers: [], rules: [request] })));
    expect(r.errors).toEqual([]);
    expect(r.recipe?.rules).toHaveLength(1);
  });
});
