import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  type Group,
  indexRepo,
  openStore,
  readCatches,
  resolvePaths,
  saveGroup,
  summarize,
} from "@codeplumb/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { catchInput } from "./catchLog.js";
import { assertTempHome, runHookText as runHook } from "./testkit.js";

interface Fx {
  dir: string;
  cleanup(): Promise<void>;
}
const helperPath = "../../../core/test/helpers/fixture.js";
const { materializeFixture } = (await import(/* @vite-ignore */ helperPath)) as {
  materializeFixture: (name: string) => Promise<Fx>;
};
const EDIT = readFileSync(
  fileURLToPath(new URL("../../../../fixtures/overlay-groups/invoice.edited.txt", import.meta.url)),
  "utf8",
);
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

let fx: Fx;
let data: string;
let env: NodeJS.ProcessEnv;
beforeEach(() => {
  data = mkdtempSync(join(realpathSync(tmpdir()), "codeplumb-catchlog-"));
  env = { ...process.env, HOME: join(data, "home"), CLAUDE_PLUGIN_DATA: data };
  delete env.CODEX_HOME;
  assertTempHome(env.HOME);
});
afterEach(async () => {
  rmSync(data, { recursive: true, force: true });
  await fx?.cleanup();
});

const edit = (rel: string, text: string) => {
  writeFileSync(join(fx.dir, rel), text);
  return runHook(
    "post-tool-use",
    [],
    fx.dir,
    env,
    () => undefined,
    JSON.stringify({
      session_id: "s1",
      cwd: fx.dir,
      tool_name: "Write",
      tool_input: { file_path: join(fx.dir, rel) },
    }),
  );
};
const stop = () =>
  runHook("stop", [], fx.dir, env, () => undefined, JSON.stringify({ session_id: "s1", cwd: fx.dir }));

describe("catch log at Stop", () => {
  it("records a boundary catch, then fixed on a later Stop in the same session", async () => {
    fx = await materializeFixture("overlay-groups");
    const paths = resolvePaths(fx.dir, env);
    await indexRepo(paths, { layer: "main" });
    const store = openStore(paths.dbPath, { overlayPath: paths.overlayPath, repo: paths.repo });
    for (const g of [ORDERS, CATALOG]) saveGroup(store, g);
    store.close();
    const original = readFileSync(join(fx.dir, "src/orders/invoice.ts"), "utf8");

    await edit("src/orders/invoice.ts", EDIT);
    expect(await stop()).toContain('"decision":"block"');
    let log = readCatches(paths.logsDir);
    expect(log.map((e) => [e.check, e.event, e.reprompted, e.path])).toEqual([
      ["boundary", "caught", true, "src/orders/invoice.ts"],
    ]);

    await edit("src/orders/invoice.ts", original);
    await stop();
    log = readCatches(paths.logsDir);
    expect(log.map((e) => e.event)).toEqual(["caught", "fixed"]);
    expect(log[1]?.key).toBe(log[0]?.key);
    const s = summarize(log);
    expect(s.total).toMatchObject({ caught: 1, fixed: 1, fixRate: 100 });
  });

  it("logs an import catch with its file path and marks it fixed across two Stops", async () => {
    fx = await materializeFixture("pnpm-turbo");
    const paths = resolvePaths(fx.dir, env);
    await indexRepo(paths, { layer: "main" });
    const rel = "apps/web/src/lib/db.ts";

    await edit(rel, 'import { db } from "@acme/db";\nexport const handle = db;\n');
    expect(await stop()).toContain("@acme/db");
    let log = readCatches(paths.logsDir);
    expect(log.map((e) => [e.check, e.event, e.path])).toEqual([["import", "caught", rel]]);

    await edit(rel, "export const handle = 1;\n");
    await stop();
    log = readCatches(paths.logsDir);
    expect(log.map((e) => e.event)).toEqual(["caught", "fixed"]);
    expect(log[1]?.key).toBe(log[0]?.key);
    expect(summarize(log).total).toMatchObject({ caught: 1, fixed: 1 });
  });

  it("keys the same import in two files apart", () => {
    const f = (path: string) =>
      catchInput({ kind: "import", path, line: 1, action: "a", pkg: "@acme/db", manifests: [] });
    expect(f("a.ts").path).toBe("a.ts");
    expect(f("a.ts").identity).not.toBe(f("b.ts").identity);
  });

  it("keys a crossing on the group names, and keeps the rule-id key of v0.15.0 as its legacy identity", () => {
    const crossing = {
      kind: "crossing" as const,
      srcName: "a",
      srcPath: "src/a.ts",
      srcLine: 1,
      srcGroup: "Orders",
      srcGroupId: "orders",
      dstGroupId: "catalog",
      dstName: "b",
      dstPath: "src/b.ts",
      dstLine: 2,
      dstGroup: "Catalog",
    };
    expect(catchInput(crossing)).toMatchObject({
      identity: "Orders>Catalog:src/a.ts>src/b.ts",
      legacyIdentity: "orders>catalog:src/a.ts>src/b.ts",
    });
  });

  it("maps any finding kind to a log input", () => {
    expect(catchInput({ kind: "cycle", files: ["b.ts", "a.ts"] })).toMatchObject({
      check: "cycle",
      path: "a.ts",
      identity: "a.ts|b.ts",
      reprompted: true,
    });
    const odd = { kind: "rules", path: "x.ts", text: "no-eval", line: 3 } as never;
    expect(catchInput(odd)).toMatchObject({ check: "rules", path: "x.ts", reprompted: false });
    expect(catchInput({ ...(odd as object), line: 9 } as never).identity).toBe(catchInput(odd).identity);
  });

  it("logs a suppression finding by path and text, not line, and counts it as a re-prompt", () => {
    const f = (line: number) => ({ kind: "suppression" as const, path: "a.ts", line, what: "@ts-ignore" });
    expect(catchInput(f(3))).toMatchObject({ check: "suppression", path: "a.ts", reprompted: true });
    expect(catchInput(f(9)).identity).toBe(catchInput(f(3)).identity);
  });
});
