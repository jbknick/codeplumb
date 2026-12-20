import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  fileId,
  type Group,
  importRules,
  indexRepo,
  loadRules,
  openStore,
  resolvePaths,
  rulesBoundaryGroups,
  type Store,
  type SymbolRecord,
  saveGroup,
  writeRules,
} from "@codeplumb/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { crossingFindings } from "./boundaries.js";
import { type CrossingFinding, formatFinding } from "./findings.js";
import { settleBatch } from "./postToolUse.js";
import { runHookText as runHook } from "./testkit.js";

interface MaterializedFixture {
  dir: string;
  git: (args: string[]) => string;
  cleanup(): Promise<void>;
}
const helperPath = "../../../core/test/helpers/fixture.js";
const { materializeFixture, materializeFiles } = (await import(/* @vite-ignore */ helperPath)) as {
  materializeFixture: (name: string) => Promise<MaterializedFixture>;
  materializeFiles: (files: Record<string, string>, repo?: string) => Promise<MaterializedFixture>;
};

const EDIT = readFileSync(
  fileURLToPath(new URL("../../../../fixtures/overlay-groups/invoice.edited.txt", import.meta.url)),
  "utf8",
);
const LINE =
  "CodePlumb: totalDue (src/orders/invoice.ts:3) in group `Orders` (rule `orders`) uses formatPrice (src/catalog/price.ts:1) in group `Catalog`, which `Orders` does not list.";
const HEADER = (n: number) =>
  `CodePlumb turn-end check found ${n} issue(s). Fix them or say why they are intended:\n`;
/** The Stop output of a turn-end re-prompt (spec section 14): `n` issues, one per line unless told. */
const STOP = (text: string, n = text.split("\n").length) =>
  JSON.stringify({ decision: "block", reason: `${HEADER(n)}${text}` });
/** The findings text of a Stop output, whether a note or a re-prompt. */
const stopText = (out: string | undefined): string => {
  const j = JSON.parse(out ?? "{}") as {
    reason?: string;
    hookSpecificOutput?: { additionalContext: string };
  };
  return j.reason !== undefined
    ? j.reason.replace(
        /^CodePlumb turn-end check found \d+ issue\(s\)\. Fix them or say why they are intended:\n/,
        "",
      )
    : (j.hookSpecificOutput?.additionalContext as string);
};

const ORDERS: Group = {
  id: "orders",
  name: "Orders",
  selectors: [{ type: "glob", glob: "src/orders/**" }],
  mayUse: [],
};
const CATALOG: Group = {
  id: "catalog",
  name: "Catalog",
  selectors: [{ type: "glob", glob: "src/catalog/**" }],
  mayUse: ["orders"],
};

let fx: MaterializedFixture;
let data: string;
let env: NodeJS.ProcessEnv;
beforeEach(() => {
  data = mkdtempSync(join(tmpdir(), "codeplumb-boundaries-"));
  env = { ...process.env, HOME: join(data, "home"), CLAUDE_PLUGIN_DATA: data };
});
afterEach(async () => {
  rmSync(data, { recursive: true, force: true });
  await fx?.cleanup();
});

/** Indexes the repo (main layer) and saves the groups. */
async function setup(name: "overlay-groups" | "files", groups: Group[], files?: Record<string, string>) {
  fx = name === "files" ? await materializeFiles(files ?? {}) : await materializeFixture(name);
  const paths = resolvePaths(fx.dir, env);
  await indexRepo(paths, { layer: "main" });
  const store = openStore(paths.dbPath, { overlayPath: paths.overlayPath, repo: paths.repo });
  for (const g of groups) saveGroup(store, g);
  store.close();
  return paths;
}

const hash = (p: string) => createHash("sha256").update(readFileSync(p)).digest("hex");
const edit = async (rel: string, text: string, session = "s1") => {
  writeFileSync(join(fx.dir, rel), text);
  return runHook(
    "post-tool-use",
    [],
    fx.dir,
    env,
    () => undefined,
    JSON.stringify({
      session_id: session,
      cwd: fx.dir,
      tool_name: "Write",
      tool_input: { file_path: join(fx.dir, rel) },
    }),
  );
};
const stop = (session = "s1") =>
  runHook("stop", [], fx.dir, env, () => undefined, JSON.stringify({ session_id: session, cwd: fx.dir }));

describe("group boundary warnings", () => {
  it("warns at Stop once and at pre-commit, and no hook writes overlay.db", async () => {
    const paths = await setup("overlay-groups", [ORDERS, CATALOG]);
    const before = hash(paths.overlayPath);
    expect(await edit("src/orders/invoice.ts", EDIT)).toBeUndefined();
    expect(await stop()).toBe(STOP(LINE));
    expect(await stop()).toBeUndefined();

    fx.git(["add", "src/orders/invoice.ts"]);
    const err: string[] = [];
    await runHook("pre-commit", [], fx.dir, env, (s) => void err.push(s));
    expect(err.join("")).toBe(`${LINE}\n`);

    // Every other hook that heals or reads the store leaves the overlay alone too.
    for (const h of ["session-start", "post-checkout", "post-merge", "post-rewrite", "pre-push"]) {
      await runHook(h, [], fx.dir, env, () => undefined);
    }
    expect(hash(paths.overlayPath)).toBe(before);
  });

  const rulesJson = (groups: object[]) => {
    mkdirSync(join(fx.dir, ".codeplumb"), { recursive: true });
    writeFileSync(join(fx.dir, ".codeplumb", "rules.json"), JSON.stringify({ version: 1, groups }));
  };
  const asRule = (g: Group, extra: object) => ({ ...g, ...extra });

  it("warns from a rules.json group with no overlay groups", async () => {
    await setup("overlay-groups", []);
    rulesJson([asRule(ORDERS, { source: "manual" }), asRule(CATALOG, { source: "manual" })]);
    await edit("src/orders/invoice.ts", EDIT);
    expect(await stop()).toBe(STOP(LINE));
  });

  it("warns at pre-commit from a rules.json group with no overlay groups", async () => {
    await setup("overlay-groups", []);
    rulesJson([asRule(ORDERS, { source: "manual" }), asRule(CATALOG, { source: "manual" })]);
    writeFileSync(join(fx.dir, "src/orders/invoice.ts"), EDIT);
    fx.git(["add", "src/orders/invoice.ts"]);
    const err: string[] = [];
    await runHook("pre-commit", [], fx.dir, env, (s) => void err.push(s));
    expect(err.join("")).toBe(`${LINE}\n`);
  });

  it("an unapproved rules.json group under 0.8 confidence gives no finding", async () => {
    await setup("overlay-groups", []);
    rulesJson([
      asRule(ORDERS, { source: "inferred", confidence: 0.79 }),
      asRule(CATALOG, { source: "inferred", confidence: 0.79 }),
    ]);
    await edit("src/orders/invoice.ts", EDIT);
    expect(await stop()).toBeUndefined();
  });

  it("an overlay group wins an id clash with rules.json", async () => {
    await setup("overlay-groups", [{ ...ORDERS, mayUse: null }, CATALOG]);
    rulesJson([asRule(ORDERS, { source: "manual" })]);
    await edit("src/orders/invoice.ts", EDIT);
    expect(await stop()).toBeUndefined();
  });

  it("a group with mayUse null is not a boundary", async () => {
    await setup("overlay-groups", [{ ...ORDERS, mayUse: null }, CATALOG]);
    await edit("src/orders/invoice.ts", EDIT);
    expect(await stop()).toBeUndefined();
    fx.git(["add", "src/orders/invoice.ts"]);
    const err: string[] = [];
    await runHook("pre-commit", [], fx.dir, env, (s) => void err.push(s));
    expect(err.join("")).toBe("");
  });

  it("an allowed edge never prints", async () => {
    await setup("overlay-groups", [ORDERS, CATALOG]);
    const cart = `import { totalDue } from "../orders/invoice";

export function cartTotal(items: number[]): number {
  return totalDue(items);
}

export function cartTotalTwice(items: number[]): number {
  return totalDue(items) * 2;
}
`;
    await edit("src/catalog/cart.ts", cart);
    expect(await stop()).toBeUndefined();
  });

  it("an edge the main layer already had never prints", async () => {
    await setup("overlay-groups", [ORDERS, { ...CATALOG, mayUse: [] }]);
    // cart.ts already imports and calls totalDue in the indexed commit; a new function elsewhere in it changes nothing.
    const cart = readFileSync(join(fx.dir, "src/catalog/cart.ts"), "utf8");
    await edit("src/catalog/cart.ts", `${cart}\nexport const two = 2;\n`);
    expect(await stop()).toBeUndefined();
  });

  it("an import with no call prints the file-level line", async () => {
    await setup("overlay-groups", [ORDERS, CATALOG]);
    await edit(
      "src/orders/invoice.ts",
      `import { formatPrice } from "../catalog/price";

export const label = formatPrice;
${readFileSync(join(fx.dir, "src/orders/invoice.ts"), "utf8")}`,
    );
    const out = await stop();
    expect(out).toBe(
      STOP(
        "CodePlumb: src/orders/invoice.ts in group `Orders` (rule `orders`) imports src/catalog/price.ts in group `Catalog`, which `Orders` does not list.",
      ),
    );
  });

  it("the double-check drops a crossing whose import is gone from disk", async () => {
    await setup("overlay-groups", [ORDERS, CATALOG]);
    await edit("src/orders/invoice.ts", EDIT);
    // A shell command removes the import without a hook running.
    writeFileSync(
      join(fx.dir, "src/orders/invoice.ts"),
      "export function totalDue(items: number[]): string {\n  return String(items.length);\n}\n",
    );
    expect(await stop()).toBeUndefined();
  });

  it("30 boundary groups and a 20-file batch share the cap and the budget margin", async () => {
    const files: Record<string, string> = { "package.json": '{ "name": "@demo/many", "private": true }\n' };
    for (let i = 0; i <= 20; i++)
      files[`src/g${i}/f.ts`] = `export function v${i}(): number {\n  return ${i};\n}\n`;
    const groups: Group[] = Array.from({ length: 30 }, (_, i) => ({
      id: `g${i}`,
      name: `G${i}`,
      selectors: [{ type: "glob", glob: `src/g${i}/**` }],
      mayUse: [],
    }));
    await setup("files", groups, files);
    for (let i = 0; i < 20; i++) {
      await edit(
        `src/g${i}/f.ts`,
        `import { v${i + 1} } from "../g${i + 1}/f";\n\nexport function v${i}(): number {\n  return v${i + 1}();\n}\n`,
        "many",
      );
    }
    // No file is started after the deadline: only the note that 20 files were left is printed, the whole batch stays.
    expect(
      await settleBatch(resolvePaths(fx.dir, env), { sessionId: "many" }, { deadline: Date.now() - 1 }),
    ).toMatchObject({ kind: "context", text: expect.stringContaining("20 edited files were not checked") });
    const out = await stop("many");
    const text = stopText(out);
    expect(text).toBeDefined();
    expect((text ?? "").length).toBeLessThanOrEqual(600);
    const lines = (text ?? "").split("\n");
    expect(lines.length).toBeGreaterThan(1);
    expect(lines[0]).toBe(
      "CodePlumb: v0 (src/g0/f.ts:3) in group `G0` (rule `g0`) uses v1 (src/g1/f.ts:3) in group `G1`, which `G0` does not list.",
    );
    // Every line is a crossing, except the count of the crossings the cap left out and the note of the unchecked files.
    for (const l of lines) expect(l).toMatch(/^CodePlumb: (.* list\.|\d+ more finding\(s\) not shown\.)$/);
  });
});

describe("crossingFindings options", () => {
  /** The functions of `rel` as the hook sees them after the edit, with the store open for the callback. */
  async function withChanged<T>(rel: string, body: (store: Store, changed: SymbolRecord[]) => T): Promise<T> {
    const paths = resolvePaths(fx.dir, env);
    const store = openStore(paths.dbPath, { overlayPath: paths.overlayPath, repo: paths.repo });
    try {
      return body(store, store.effectiveSymbols({ fileId: fileId(store.repo(), rel) }));
    } finally {
      store.close();
    }
  }

  it("without options it reads the overlay and reports only edges the main layer lacks", async () => {
    await setup("overlay-groups", [ORDERS, CATALOG]);
    await edit("src/orders/invoice.ts", EDIT);
    const found = await withChanged("src/orders/invoice.ts", (store, changed) =>
      crossingFindings(store, changed, ["src/orders/invoice.ts"]),
    );
    expect(found).toEqual([
      {
        kind: "crossing",
        srcName: "totalDue",
        srcPath: "src/orders/invoice.ts",
        srcLine: 3,
        srcGroup: "Orders",
        srcGroupId: "orders",
        dstGroupId: "catalog",
        dstName: "formatPrice",
        dstPath: "src/catalog/price.ts",
        dstLine: 1,
        dstGroup: "Catalog",
      },
    ]);
    const same = await withChanged("src/orders/invoice.ts", (store, changed) =>
      crossingFindings(store, changed, ["src/orders/invoice.ts"], {}),
    );
    expect(same).toEqual(found);
  });

  it("imported nested Sonar components: a child edge the file allows is no crossing, a forbidden one is", async () => {
    const sonar = readFileSync(
      fileURLToPath(
        new URL("../../../core/src/rules/import/testdata/sonar/sonar-architecture.json", import.meta.url),
      ),
      "utf8",
    );
    await setup("files", [], {
      "sonar-architecture.json": sonar,
      "src/com/acme/core/impl/a.ts": 'import { m } from "../model/m";\nexport const a = m;\n',
      "src/com/acme/core/model/m.ts":
        'import { a } from "../impl/a";\nexport const m = 1;\nexport const b = a;\n',
    });
    const groups = importRules(fx.dir, { from: "sonar", dryRun: true }).rules.groups as Group[];
    const run = (rel: string) =>
      withChanged(rel, (store) => crossingFindings(store, [], [rel], { groups, allEdges: true }));
    expect(await run("src/com/acme/core/impl/a.ts")).toEqual([]);
    const bad = await run("src/com/acme/core/model/m.ts");
    expect(bad.map((f) => [f.srcGroup, f.dstGroup])).toEqual([["core/model", "core/impl"]]);
  });

  it("a group without mayUseMatch still needs every group of the target listed", async () => {
    await setup("overlay-groups", [ORDERS, CATALOG]);
    await edit("src/orders/invoice.ts", EDIT);
    const groups: Group[] = [
      { ...ORDERS, mayUse: ["catalog"] },
      CATALOG,
      // The target is in `catalog`, which `orders` lists, and in `price`, which it does not.
      {
        id: "price",
        name: "Price",
        selectors: [{ type: "glob", glob: "src/catalog/price.ts" }],
        mayUse: null,
      },
    ];
    const found = await withChanged("src/orders/invoice.ts", (store, changed) =>
      crossingFindings(store, changed, ["src/orders/invoice.ts"], { groups }),
    );
    expect(found.map((f) => [f.srcGroupId, f.dstGroupId])).toEqual([["orders", "price"]]);
  });

  it("opts.groups replaces the groups of the overlay", async () => {
    await setup("overlay-groups", [ORDERS, CATALOG]);
    await edit("src/orders/invoice.ts", EDIT);
    const none = await withChanged("src/orders/invoice.ts", (store, changed) =>
      crossingFindings(store, changed, ["src/orders/invoice.ts"], { groups: [] }),
    );
    expect(none).toEqual([]);
    const renamed = await withChanged("src/orders/invoice.ts", (store, changed) =>
      crossingFindings(store, changed, ["src/orders/invoice.ts"], {
        groups: [
          { ...ORDERS, name: "Orders (renamed)" },
          { ...CATALOG, name: "Catalog (renamed)" },
        ],
      }),
    );
    // The finding names the display names and carries the rule ids (source printed, destination for the old key).
    expect(renamed.map((f) => [f.srcGroup, f.dstGroup, f.srcGroupId, f.dstGroupId])).toEqual([
      ["Orders (renamed)", "Catalog (renamed)", "orders", "catalog"],
    ]);
  });

  it("opts.allEdges reports an edge the main layer already has", async () => {
    await setup("overlay-groups", [ORDERS, { ...CATALOG, mayUse: [] }]);
    const run = (opts?: { allEdges?: boolean }) =>
      withChanged("src/catalog/cart.ts", (store, changed) =>
        crossingFindings(store, changed, ["src/catalog/cart.ts"], opts),
      );
    expect(await run()).toEqual([]);
    expect(await run({ allEdges: false })).toEqual([]);
    const all = await run({ allEdges: true });
    expect(all.map((f) => `${f.srcName}>${f.dstName}`)).toEqual(["cartTotal>totalDue"]);
  });
});

describe("Nx tags on two dimensions", () => {
  const NX = fileURLToPath(new URL("../../../core/src/rules/import/testdata/nx", import.meta.url));
  /** The Nx importer's testdata (tags `scope:*` and `type:*`) as files, plus the sources the test adds. */
  function nxFiles(sources: Record<string, string>): Record<string, string> {
    const out: Record<string, string> = {};
    const walk = (rel: string): void => {
      for (const e of readdirSync(join(NX, rel), { withFileTypes: true })) {
        const r = rel === "" ? e.name : `${rel}/${e.name}`;
        if (e.isDirectory()) walk(r);
        else if (e.name !== "expected.rules.json") out[r] = readFileSync(join(NX, r), "utf8");
      }
    };
    walk("");
    return { ...out, ...sources };
  }
  const UTIL = "export function formatPrice(c: number): string {\n  return String(c);\n}\n";
  const CART = "export function cartTotal(n: number[]): number {\n  return n.length;\n}\n";
  const imp = (name: string, rel: string) => `import { ${name} } from "${rel}";\nexport const x = ${name};\n`;

  /** The testdata's `.eslintrc.json` with more `depConstraints`. */
  function withConstraints(extra: object[]): Record<string, string> {
    const j = JSON.parse(readFileSync(join(NX, ".eslintrc.json"), "utf8"));
    j.overrides[0].rules["@nx/enforce-module-boundaries"][1].depConstraints.push(...extra);
    return { ".eslintrc.json": JSON.stringify(j) };
  }

  async function run(files: Record<string, string>, rel: string) {
    await setup("files", [], nxFiles(files));
    const groups = importRules(fx.dir, { from: "nx", dryRun: true }).rules.groups as Group[];
    const paths = resolvePaths(fx.dir, env);
    const store = openStore(paths.dbPath, { overlayPath: paths.overlayPath, repo: paths.repo });
    try {
      return crossingFindings(store, [], [rel], { groups, allEdges: true }).map((f) => [
        f.srcGroupId,
        f.dstGroupId,
      ]);
    } finally {
      store.close();
    }
  }

  it("an import both dimensions allow gives no finding", async () => {
    const found = await run(
      {
        "libs/shared/util/src/index.ts": UTIL,
        "libs/cart/src/index.ts": CART,
        "apps/shop/src/main.ts": imp("formatPrice", "../../../libs/shared/util/src/index"),
      },
      "apps/shop/src/main.ts",
    );
    expect(found).toEqual([]);
  });

  it("an import inside one project, and into a lib of the same scope the type allows, gives no finding", async () => {
    const files = {
      "libs/shared/util/src/index.ts": UTIL,
      "libs/cart/src/index.ts": CART,
      "apps/shop/src/a.ts": "export const a = 1;\n",
      "apps/shop/src/main.ts": `${imp("cartTotal", "../../../libs/cart/src/index")}import { a } from "./a";\nexport const y = a;\n`,
    };
    expect(await run(files, "apps/shop/src/main.ts")).toEqual([]);
  });

  it("an import both dimensions forbid gives one finding per dimension and no cross-dimension noise", async () => {
    const found = await run(
      {
        "libs/shared/util/src/index.ts": imp("cartTotal", "../../../cart/src/index"),
        "libs/cart/src/index.ts": CART,
        "apps/shop/src/main.ts": "export const m = 1;\n",
      },
      "libs/shared/util/src/index.ts",
    );
    expect(found).toEqual([
      ["scope-shared", "scope-shop"],
      ["type-util", "type-lib"],
    ]);
  });

  it("an import one dimension forbids gives only that dimension's finding", async () => {
    // type:lib may use type:util, but scope:shared may not use scope:shop.
    const found = await run(
      {
        "libs/shared/util/src/index.ts": UTIL,
        "libs/cart/src/index.ts": CART,
        "apps/shop/src/main.ts": "export const m = 1;\n",
        "libs/extra/project.json": '{ "name": "extra", "tags": ["scope:shared", "type:lib"] }',
        "libs/extra/src/index.ts": imp("cartTotal", "../../cart/src/index"),
      },
      "libs/extra/src/index.ts",
    );
    expect(found).toEqual([["scope-shared", "scope-shop"]]);
  });

  it("notDependOnLibsWithTags is a deny list: a lib importing an app is one finding, even from several groups", async () => {
    const found = await run(
      {
        "libs/shared/util/src/index.ts": UTIL,
        "libs/cart/src/index.ts": imp("main", "../../../apps/shop/src/main"),
        "apps/shop/src/main.ts": "export const main = 1;\n",
      },
      "libs/cart/src/index.ts",
    );
    // scope:shop is shared with the app, so only the type dimension says no.
    expect(found).toEqual([["type-lib", "type-app"]]);
  });

  it("a deny list copied to every group of the source gives one finding for the denied group", async () => {
    const found = await run(
      {
        "libs/shared/util/src/index.ts": imp("main", "../../../../apps/shop/src/main"),
        "libs/cart/src/index.ts": CART,
        "apps/shop/src/main.ts": "export const main = 1;\n",
      },
      "libs/shared/util/src/index.ts",
    );
    expect(found).toEqual([["scope-shared", "type-app"]]);
  });

  it("a catch-all constraint (onlyDependOnLibsWithTags: *) constrains nothing, so a forbidden import is still found", async () => {
    const found = await run(
      {
        ...withConstraints([{ sourceTag: "*", onlyDependOnLibsWithTags: ["*"] }]),
        "libs/shared/util/src/index.ts": imp("cartTotal", "../../../cart/src/index"),
        "libs/cart/src/index.ts": CART,
        "apps/shop/src/main.ts": "export const m = 1;\n",
      },
      "libs/shared/util/src/index.ts",
    );
    expect(found).toEqual([
      ["scope-shared", "scope-shop"],
      ["type-util", "type-lib"],
    ]);
  });

  it("a deny on allSourceTags with several tags is not applied to a project with only one of them", async () => {
    const found = await run(
      {
        ...withConstraints([
          { allSourceTags: ["scope:shop", "type:app"], notDependOnLibsWithTags: ["type:util"] },
        ]),
        "libs/shared/util/src/index.ts": UTIL,
        "libs/cart/src/index.ts": imp("formatPrice", "../../shared/util/src/index"),
        "apps/shop/src/main.ts": "export const m = 1;\n",
      },
      "libs/cart/src/index.ts",
    );
    expect(found).toEqual([]);
  });
});

describe("forbid rules imported as denies", () => {
  const cruiser = JSON.stringify({
    forbidden: [
      { name: "ui-not-db", severity: "error", from: { path: "^src/ui" }, to: { path: "^src/db" } },
      { name: "db-not-ui", severity: "error", from: { path: "^src/db" }, to: { path: "^src/ui" } },
    ],
  });
  const imp = (name: string, rel: string) => `import { ${name} } from "${rel}";\nexport const x = ${name};\n`;
  const fn = (name: string) => `export function ${name}(): number {\n  return 1;\n}\n`;

  /** Imports the cruiser rules, adds `extra` to rules.json, and returns [source group, target group] findings of `rel`. */
  async function run(
    files: Record<string, string>,
    extra: Group[],
    rel: string,
    from: "dependency-cruiser" | "import-linter" = "dependency-cruiser",
  ) {
    await setup(
      "files",
      [],
      from === "dependency-cruiser" ? { ".dependency-cruiser.json": cruiser, ...files } : files,
    );
    importRules(fx.dir, { from });
    const { rules } = loadRules(fx.dir);
    writeRules(fx.dir, {
      ...rules,
      groups: [...rules.groups, ...extra.map((g) => ({ ...g, source: "manual" as const, approved: true }))],
    });
    const groups = rulesBoundaryGroups(loadRules(fx.dir).rules);
    const paths = resolvePaths(fx.dir, env);
    const store = openStore(paths.dbPath, { overlayPath: paths.overlayPath, repo: paths.repo });
    try {
      const changed = store.effectiveSymbols({ fileId: fileId(store.repo(), rel) });
      return crossingFindings(store, changed, [rel], { groups, allEdges: true }).map((f) => [
        f.srcGroupId,
        f.dstGroupId,
      ]);
    } finally {
      store.close();
    }
  }
  const LIB: Group = {
    id: "lib",
    name: "Lib",
    selectors: [{ type: "glob", glob: "src/lib/**" }],
    mayUse: null,
  };

  it("an import of a group added after the import is not reported (forbidden rules deny, they do not list)", async () => {
    const found = await run(
      {
        "src/ui/a.ts": imp("lib", "../lib/c"),
        "src/lib/c.ts": fn("lib"),
        "src/db/b.ts": fn("b"),
      },
      [LIB],
      "src/ui/a.ts",
    );
    expect(found).toEqual([]);
  });

  it("an import of a forbidden target is still reported, once, with a group added after the import around", async () => {
    const found = await run(
      {
        "src/ui/a.ts": imp("b", "../db/b"),
        "src/lib/c.ts": fn("lib"),
        "src/db/b.ts": fn("b"),
      },
      [LIB],
      "src/ui/a.ts",
    );
    expect(found).toEqual([["src-ui", "src-db"]]);
  });

  it("dependency-cruiser: a source that contains the forbidden path still may not import it, except inside it", async () => {
    const files = {
      ".dependency-cruiser.json": JSON.stringify({
        forbidden: [
          { name: "no-legacy", severity: "error", from: { path: "^src/" }, to: { path: "^src/legacy" } },
        ],
      }),
      "src/server/old.ts": imp("l", "../legacy/l"),
      "src/legacy/l.ts": fn("l"),
      "src/legacy/m.ts": imp("l", "./l"),
    };
    expect(await run(files, [], "src/server/old.ts")).toEqual([["src", "src-legacy"]]);
    // The source is in the denied group too, so the import stays inside it.
    expect(await run(files, [], "src/legacy/m.ts")).toEqual([]);
  });

  it("import-linter: forbidden foo from importing foo.legacy reports it from the rest of foo, not inside foo.legacy", async () => {
    const files = {
      ".importlinter": [
        "[importlinter]",
        "root_package = foo",
        "",
        "[importlinter:contract:c]",
        "name = C",
        "type = forbidden",
        "source_modules = foo",
        "forbidden_modules = foo.legacy",
      ].join("\n"),
      "pyproject.toml": '[project]\nname = "foo"\n',
      "foo/__init__.py": "",
      "foo/high/__init__.py": "",
      "foo/high/a.py": "from foo.legacy.l import g\n\n\ndef f():\n    return g()\n",
      "foo/legacy/__init__.py": "",
      "foo/legacy/l.py": "def g():\n    return 1\n",
      "foo/legacy/m.py": "from foo.legacy.l import g\n\n\ndef h():\n    return g()\n",
    };
    expect(await run(files, [], "foo/high/a.py", "import-linter")).toEqual([["foo", "foo-legacy"]]);
    expect(await run(files, [], "foo/legacy/m.py", "import-linter")).toEqual([]);
  });

  it("says the source group forbids the target, not that it does not list it", async () => {
    await setup("files", [], {
      ".dependency-cruiser.json": cruiser,
      "src/ui/a.ts": imp("b", "../db/b"),
      "src/db/b.ts": fn("b"),
    });
    importRules(fx.dir, { from: "dependency-cruiser" });
    const groups = rulesBoundaryGroups(loadRules(fx.dir).rules);
    const paths = resolvePaths(fx.dir, env);
    const store = openStore(paths.dbPath, { overlayPath: paths.overlayPath, repo: paths.repo });
    try {
      const [f] = crossingFindings(store, [], ["src/ui/a.ts"], { groups, allEdges: true });
      expect(f?.deny).toBe(true);
      expect(formatFinding(f as CrossingFinding)).toMatch(/which `[^`]*` forbids\.$/);
    } finally {
      store.close();
    }
  });
});
