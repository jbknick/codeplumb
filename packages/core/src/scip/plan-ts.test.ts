import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { extendsResolves, planTypescript } from "./plan-ts.js";
import type { PlanContext } from "./run.js";

const temps: string[] = [];
afterEach(() => {
  for (const d of temps.splice(0)) rmSync(d, { recursive: true, force: true });
});

function tree(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "codeplumb-plan-ts-"));
  temps.push(root);
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), text);
  }
  return root;
}

function ctx(root: string, files: string[], packages: string[]): PlanContext {
  const data = mkdtempSync(join(tmpdir(), "codeplumb-plan-data-"));
  temps.push(data);
  const tmpDir = join(data, ".ts.tmp");
  return {
    root,
    repo: "r",
    dataDir: data,
    files,
    packages,
    config: { timeoutMs: 1, concurrency: 1 },
    tmpDir,
    out: (id) => join(tmpDir, id, "ts.scip"),
  };
}

const generated = (c: PlanContext, id: string) =>
  JSON.parse(readFileSync(join(c.tmpDir, id, "tsconfig.json"), "utf8")) as {
    compilerOptions: Record<string, unknown>;
    include: string[];
    exclude: string[];
  };

describe("planTypescript", () => {
  it("covers a JavaScript-only repo: the generated tsconfig sets allowJs and includes the repo", () => {
    const root = tree({
      "a.js": "import { b } from './b.mjs'; b();",
      "b.mjs": "import c from './c.cjs'; export const b = () => c();",
      "c.cjs": "module.exports = () => 1;",
    });
    const c = ctx(root, ["a.js", "b.mjs", "c.cjs"], []);
    const shards = planTypescript(c);
    expect(shards).toHaveLength(1);
    expect(shards[0]?.args).toEqual(["index", join(c.tmpDir, "tsconfig.json"), "--output", c.out("main")]);
    const cfg = JSON.parse(readFileSync(join(c.tmpDir, "tsconfig.json"), "utf8")) as {
      compilerOptions: Record<string, unknown>;
      include: string[];
    };
    expect(cfg.compilerOptions.allowJs).toBe(true);
    expect(cfg.compilerOptions.checkJs).toBeUndefined();
    expect(cfg.include).toEqual([`${root}/**/*`]);
  });

  it("is one shard with today's arguments when the repo is small (pnpm-turbo layout)", () => {
    const root = tree({ "tsconfig.json": "{}", "apps/web/tsconfig.json": "{}" });
    const c = ctx(root, ["apps/web/a.ts", "b.ts"], ["apps/web"]);
    const shards = planTypescript(c);
    expect(shards).toHaveLength(1);
    expect(shards[0]).toMatchObject({ id: "main", cwd: root, args: ["index", "--output", c.out("main")] });
  });

  describe("allowJs overlay", () => {
    const overlay = (c: PlanContext, slot: string) =>
      JSON.parse(readFileSync(join(c.tmpDir, slot, "tsconfig.json"), "utf8")) as {
        extends: string;
        include?: string[];
        compilerOptions: Record<string, unknown>;
      };

    it("indexes a root tsconfig without allowJs through an overlay in tmpDir that extends it", () => {
      const root = tree({ "tsconfig.json": '{ "compilerOptions": { "strict": true } }' });
      const c = ctx(root, ["a.ts", "b.js"], []);
      const [shard] = planTypescript(c);
      const file = join(c.tmpDir, "main", "tsconfig.json");
      expect(shard?.args).toEqual(["index", file, "--output", c.out("main")]);
      const o = overlay(c, "main");
      expect(o.extends).toBe(join(root, "tsconfig.json"));
      expect(o.compilerOptions).toEqual({ allowJs: true, checkJs: false });
      // The real config has no include: the overlay keeps its folder as the program.
      expect(o.include).toEqual([`${root}/**/*`]);
      expect(readdirSync(root)).toEqual(["tsconfig.json"]);
    });

    it("overlays a config that sets allowJs to false", () => {
      const root = tree({ "tsconfig.json": '{ "compilerOptions": { "allowJs": false } }' });
      const c = ctx(root, ["a.js"], []);
      planTypescript(c);
      expect(overlay(c, "main").compilerOptions).toEqual({ allowJs: true, checkJs: false });
    });

    it("leaves the overlay's include out when the extends chain sets one", () => {
      const root = tree({
        "tsconfig.json": '{ "extends": "./base.json" }',
        "base.json": '{ "include": ["src"] }',
      });
      const c = ctx(root, ["src/a.js"], []);
      planTypescript(c);
      expect(overlay(c, "main").include).toBeUndefined();
    });

    it("is untouched when allowJs is set (own or inherited) or there is no JavaScript file", () => {
      const plain = ["index", "--output"];
      for (const cfg of [
        { "tsconfig.json": '{ "compilerOptions": { "allowJs": true } }' },
        {
          "tsconfig.json": '{ "extends": "./base.json" }',
          "base.json": '{ "compilerOptions": { "allowJs": true } }',
        },
      ] as Record<string, string>[]) {
        const root = tree(cfg);
        const c = ctx(root, ["a.ts", "b.js"], []);
        const [shard] = planTypescript(c);
        const expected = JSON.stringify(plain.concat(c.out("main")));
        expect(JSON.stringify(shard?.args)).toBe(expected);
        expect(existsSync(join(c.tmpDir, "main"))).toBe(false);
      }
      const root = tree({ "tsconfig.json": "{}" });
      const c = ctx(root, ["a.ts"], []);
      expect(planTypescript(c)[0]?.args).toEqual(["index", "--output", c.out("main")]);
      expect(existsSync(join(c.tmpDir, "main"))).toBe(false);
    });

    it("overlays only the package projects that have JavaScript files and no allowJs", () => {
      const files: Record<string, string> = {};
      const list: string[] = [];
      const packages: string[] = [];
      for (const [name, cfg, file] of [
        ["pa", "{}", "x.js"],
        ["pb", '{ "compilerOptions": { "allowJs": true } }', "x.js"],
        ["pc", "{}", "x.ts"],
      ] as const) {
        const dir = `packages/${name}`;
        packages.push(dir);
        files[`${dir}/tsconfig.json`] = cfg;
        files[`${dir}/${file}`] = "";
        files[`${dir}/y.ts`] = "";
        list.push(`${dir}/${file}`, `${dir}/y.ts`);
      }
      const root = tree(files);
      const c = ctx(root, list, packages);
      const shards = planTypescript(c, 4);
      expect(shards.map((s) => s.id)).toEqual(["p1", "p2"]);
      expect(shards[0]?.args).toEqual([
        "index",
        join(c.tmpDir, "p1-0", "tsconfig.json"),
        join(root, "packages/pb/tsconfig.json"),
        "--output",
        c.out("p1"),
      ]);
      expect(overlay(c, "p1-0").extends).toBe(join(root, "packages/pa/tsconfig.json"));
      expect(shards[1]?.args).toEqual([
        "index",
        join(root, "packages/pc/tsconfig.json"),
        "--output",
        c.out("p2"),
      ]);
    });
  });

  it("is one generated main shard for the pnpm-turbo fixture (no root tsconfig.json)", () => {
    const root = fileURLToPath(new URL("../../../../fixtures/pnpm-turbo", import.meta.url));
    const walk = (dir: string): string[] =>
      readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
        if (e.name === "node_modules" || e.name.startsWith(".")) return [];
        const p = join(dir, e.name);
        return e.isDirectory() ? walk(p) : e.name.endsWith(".ts") ? [relative(root, p)] : [];
      });
    const files = walk(root).sort();
    expect(files.length).toBeGreaterThan(0);
    const c = ctx(root, files, ["apps/web", "apps/api", "packages/ui", "packages/utils", "packages/db"]);
    const shards = planTypescript(c);
    const file = join(c.tmpDir, "tsconfig.json");
    expect(shards).toEqual([
      { id: "main", cwd: root, args: ["index", file, "--output", c.out("main")], files: files.length },
    ]);
    expect(JSON.parse(readFileSync(file, "utf8")).include).toEqual([`${root}/**/*`]);
  });

  it("shards a tree over the threshold: projects as arguments, the rest generated, every file once", () => {
    const files: Record<string, string> = { "base.json": "{}" };
    const list: string[] = [];
    const packages: string[] = [];
    for (let p = 0; p < 4; p++) {
      const dir = `packages/p${p}`;
      packages.push(dir);
      // p0..p2 extend a base on disk; p3 extends a workspace config package that is not installed.
      const ext = p < 3 ? "../../base.json" : "@acme/config/tsconfig.json";
      files[`${dir}/tsconfig.json`] = JSON.stringify({ extends: ext });
      for (let i = 0; i < 3; i++) {
        files[`${dir}/f${i}.ts`] = "";
        list.push(`${dir}/f${i}.ts`);
      }
    }
    list.push("top.ts", "scripts/x.js");
    const root = tree(files);
    const c = ctx(root, list, packages);
    const shards = planTypescript(c, 6);
    expect(shards.map((s) => s.id)).toEqual(["p1", "p2", "g1"]);
    expect(shards.map((s) => s.files)).toEqual([6, 3, 5]);
    expect(shards[0]?.args).toEqual([
      "index",
      join(root, "packages/p0/tsconfig.json"),
      join(root, "packages/p1/tsconfig.json"),
      "--output",
      c.out("p1"),
    ]);
    expect(shards[1]?.args).toEqual([
      "index",
      join(root, "packages/p2/tsconfig.json"),
      "--output",
      c.out("p2"),
    ]);
    // The generated shard holds the package whose extends does not resolve and the files outside every package.
    const g = generated(c, "g1");
    expect(shards[2]?.args).toEqual([
      "index",
      join(c.tmpDir, "g1", "tsconfig.json"),
      "--output",
      c.out("g1"),
    ]);
    expect(g.compilerOptions).toMatchObject({
      allowJs: true,
      jsx: "preserve",
      noEmit: true,
      skipLibCheck: true,
    });
    expect(g.include.sort()).toEqual([`${root}/packages/p3/**/*`, `${root}/scripts/x.js`, `${root}/top.ts`]);
    expect(shards.reduce((n, s) => n + (s.files ?? 0), 0)).toBe(list.length);
  });

  it("falls to a generated shard when extends does not resolve, and copies paths and baseUrl as absolute", () => {
    const root = tree({
      "packages/a/tsconfig.json": JSON.stringify({
        extends: "@acme/config/base",
        compilerOptions: { baseUrl: "src", paths: { "@/*": ["./*"] } },
      }),
      "packages/a/src/x.ts": "",
      "packages/a/src/y.ts": "",
    });
    const c = ctx(root, ["packages/a/src/x.ts", "packages/a/src/y.ts"], ["packages/a"]);
    const shards = planTypescript(c, 1);
    expect(shards.map((s) => s.id)).toEqual(["g1", "g2"].slice(0, shards.length));
    expect(shards.every((s) => s.id.startsWith("g"))).toBe(true);
    const g = generated(c, "g1");
    expect(g.compilerOptions.baseUrl).toBe(`${root}/packages/a/src`);
    expect(g.compilerOptions.paths).toEqual({ "@/*": [`${root}/packages/a/src/*`] });
  });

  it("cuts a package over the limit into parts, each file once", () => {
    const list = ["a/1.ts", "a/2.ts", "a/3.ts", "a/4.ts", "a/5.ts"];
    const root = tree({});
    const c = ctx(root, list, ["a"]);
    const shards = planTypescript(c, 2);
    expect(shards.map((s) => s.files)).toEqual([2, 2, 1]);
    const seen = shards.flatMap((s) => generated(c, s.id).include);
    expect(seen.sort()).toEqual(list.map((f) => `${root}/${f}`));
  });

  it("excludes a nested package that has its own shard", () => {
    const root = tree({
      "pkg/tsconfig.json": "{}",
      "pkg/inner/tsconfig.json": JSON.stringify({ extends: "nope" }),
    });
    const c = ctx(root, ["pkg/a.ts", "pkg/inner/b.ts", "pkg/inner/c.ts"], ["pkg", "pkg/inner"]);
    const shards = planTypescript(c, 2);
    expect(shards.map((s) => s.id)).toEqual(["p1", "g1"]);
    expect(generated(c, "g1").include).toEqual([`${root}/pkg/inner/**/*`]);
  });
});

describe("extendsResolves", () => {
  it("follows relative chains and node_modules, and fails on a missing or unparsable base", () => {
    const root = tree({
      "a.json": JSON.stringify({ extends: "./b" }),
      "b.json": "{ // comment\n}",
      "c.json": JSON.stringify({ extends: ["./b", "./missing"] }),
      "d.json": JSON.stringify({ extends: "pkg/tsconfig.json" }),
      "node_modules/pkg/tsconfig.json": "{}",
      "e.json": JSON.stringify({ extends: "./e.json" }),
      "bad.json": "not json",
    });
    expect(extendsResolves(join(root, "a.json"))).toBe(true);
    expect(extendsResolves(join(root, "c.json"))).toBe(false);
    expect(extendsResolves(join(root, "d.json"))).toBe(true);
    expect(extendsResolves(join(root, "e.json"))).toBe(true);
    expect(extendsResolves(join(root, "bad.json"))).toBe(false);
  });
});
