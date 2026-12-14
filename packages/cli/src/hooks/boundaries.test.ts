import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  fileId,
  type Group,
  importRules,
  indexRepo,
  openStore,
  resolvePaths,
  type Store,
  type SymbolRecord,
  saveGroup,
} from "@codeplumb/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { crossingFindings } from "./boundaries.js";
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
