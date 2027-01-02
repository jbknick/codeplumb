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
    include?: string[];
    exclude?: string[];
    files?: string[];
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

    it("replaces a solution config (files: [], references) by an overlay of each referenced project", () => {
      const root = tree({
        "tsconfig.json":
          '{ "files": [], "include": [], "references": [{ "path": "./tsconfig.app.json" }, { "path": "./tsconfig.spec.json" }] }',
        "tsconfig.app.json":
          '{ "extends": "./tsconfig.json", "include": ["src/**/*.ts"], "exclude": ["src/**/*.spec.ts"] }',
        "tsconfig.spec.json": '{ "extends": "./tsconfig.json", "include": ["src/**/*.spec.ts"] }',
      });
      const c = ctx(root, ["src/a.ts", "src/a.spec.ts", "jest.preset.js"], []);
      const [main, rest] = planTypescript(c);
      const app = join(c.tmpDir, "main-r1", "tsconfig.json");
      const spec = join(c.tmpDir, "main-r2", "tsconfig.json");
      expect(main?.args).toEqual(["index", app, spec, "--output", c.out("main")]);
      expect(overlay(c, "main-r1").extends).toBe(join(root, "tsconfig.app.json"));
      expect(overlay(c, "main-r2").extends).toBe(join(root, "tsconfig.spec.json"));
      // The JavaScript file at the root is in no referenced program: it goes to the rest shard.
      expect(rest?.id).toBe("rest");
      const restCfg = JSON.parse(readFileSync(join(c.tmpDir, "rest", "tsconfig.json"), "utf8")) as {
        files: string[];
      };
      expect(restCfg.files).toEqual([`${root}/jest.preset.js`]);
    });

    it("puts the files outside the root program's include into a rest shard that lists them", () => {
      const root = tree({
        "tsconfig.json":
          '{ "include": ["src/**/*.ts"], "compilerOptions": { "paths": { "@/*": ["src/*"] } } }',
      });
      const c = ctx(root, ["src/a.ts", "scripts/b.mjs", "test/c.test.mjs"], []);
      const shards = planTypescript(c);
      expect(shards.map((s) => s.id)).toEqual(["main", "rest"]);
      expect(shards[0]?.files).toBe(1);
      const restCfg = JSON.parse(readFileSync(join(c.tmpDir, "rest", "tsconfig.json"), "utf8")) as {
        files: string[];
        compilerOptions: Record<string, unknown>;
      };
      expect(restCfg.files).toEqual([`${root}/scripts/b.mjs`, `${root}/test/c.test.mjs`]);
      expect(restCfg.compilerOptions).toMatchObject({ allowJs: true, paths: { "@/*": [`${root}/src/*`] } });
    });

    it("puts a file TypeScript drops for a sibling of higher priority (foo.js beside foo.ts) into the rest shard", () => {
      const root = tree({
        "tsconfig.json": '{ "compilerOptions": { "allowJs": true }, "include": ["src"] }',
        "src/a.ts": "",
        "src/a.js": "",
        "src/b.js": "",
        "src/b.d.ts": "",
        "src/c.js": "",
        "src/c.jsx": "",
        "src/d.mts": "",
        "src/d.mjs": "",
      });
      const files = [
        "src/a.ts",
        "src/a.js",
        "src/b.js",
        "src/b.d.ts",
        "src/c.js",
        "src/c.jsx",
        "src/d.mts",
        "src/d.mjs",
      ];
      const c = ctx(root, files, []);
      const [main, rest] = planTypescript(c);
      expect(main?.files).toBe(5);
      expect(rest?.id).toBe("rest");
      const restCfg = JSON.parse(readFileSync(join(c.tmpDir, "rest", "tsconfig.json"), "utf8")) as {
        files: string[];
      };
      // b.js stays: TypeScript keeps a .js beside its .d.ts.
      expect(restCfg.files).toEqual([`${root}/src/a.js`, `${root}/src/c.jsx`, `${root}/src/d.mjs`]);
    });

    it("plans no rest shard when the root program takes every file", () => {
      const root = tree({ "tsconfig.json": '{ "compilerOptions": { "allowJs": true } }' });
      const c = ctx(root, ["src/a.ts", "b.js"], []);
      expect(planTypescript(c).map((s) => s.id)).toEqual(["main"]);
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

    it("writes the inputs and options that use ${configDir} into the overlay, with the real config's folder", () => {
      // `${configDir}` is the folder of the config TypeScript is given; through the overlay it would be the overlay's.
      const root = tree({
        "tsconfig.json": '{ "files": [], "references": [{ "path": "./pkg/a" }] }',
        "tsconfig.base.json":
          '{ "compilerOptions": { "rootDir": "${configDir}/src", "paths": { "#/*": ["${configDir}/src/*"] } }, "include": ["${configDir}/src"], "exclude": ["${configDir}/src/**/*.test.ts"] }',
        "pkg/a/tsconfig.json": '{ "extends": "../../tsconfig.base.json" }',
      });
      const c = ctx(root, ["pkg/a/src/x.ts", "pkg/a/src/y.js", "pkg/a/src/x.test.ts"], []);
      const shards = planTypescript(c);
      const o = overlay(c, "main-r1") as {
        include?: string[];
        exclude?: string[];
        compilerOptions?: Record<string, unknown>;
      };
      expect(o.include).toEqual([`${root}/pkg/a/src`]);
      expect(o.exclude).toEqual([`${root}/pkg/a/src/**/*.test.ts`]);
      expect(o.compilerOptions).toMatchObject({
        rootDir: `${root}/pkg/a/src`,
        paths: { "#/*": [`${root}/pkg/a/src/*`] },
        allowJs: true,
      });
      // The planner reads `${configDir}` the same way: the program takes x.ts and y.js, so only the test is left over.
      expect(shards.map((s) => [s.id, s.files])).toEqual([
        ["main", 2],
        ["rest", 1],
      ]);
    });

    it("leaves out a config whose extends does not resolve: its files go to the rest shard", () => {
      // TS6053: scip-typescript indexes no file of a project whose `extends` is a package that is not installed.
      const root = tree({
        "tsconfig.json": '{ "files": [], "references": [{ "path": "./pkg/a" }, { "path": "./pkg/b" }] }',
        "pkg/a/tsconfig.json": '{ "include": ["src"] }',
        "pkg/b/tsconfig.json": '{ "extends": "@acme/tsconfig/strict.json", "include": ["src"] }',
      });
      const c = ctx(root, ["pkg/a/src/x.ts", "pkg/b/src/y.ts"], []);
      const [main, rest, more] = planTypescript(c);
      expect(main?.args).toEqual(["index", join(root, "pkg/a/tsconfig.json"), "--output", c.out("main")]);
      expect(rest?.id).toBe("rest");
      const restCfg = JSON.parse(readFileSync(join(c.tmpDir, "rest", "tsconfig.json"), "utf8")) as {
        files: string[];
      };
      expect(restCfg.files).toEqual([`${root}/pkg/b/src/y.ts`]);
      expect(more).toBeUndefined();
      // With no config left, every file goes to the rest shard.
      const lone = tree({ "tsconfig.json": '{ "extends": "@acme/tsconfig" }' });
      expect(planTypescript(ctx(lone, ["a.ts"], [])).map((s) => s.id)).toEqual(["rest"]);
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
    expect(g.include).toEqual([`${root}/packages/p3/**/*`]);
    expect(g.files?.sort()).toEqual([`${root}/scripts/x.js`, `${root}/top.ts`]);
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

  it("plans per package, however small the repo, when no root tsconfig exists and a package sets paths", () => {
    const files = {
      "server/tsconfig.json": JSON.stringify({ compilerOptions: { paths: { "src/*": ["./src/*"] } } }),
      "server/src/x.ts": "",
      "cli/tsconfig.json": "{}",
      "cli/y.ts": "",
    };
    const list = ["server/src/x.ts", "cli/y.ts"];
    const root = tree(files);
    const c = ctx(root, list, ["server", "cli"]);
    expect(planTypescript(c).map((s) => s.args)).toEqual([
      ["index", join(root, "cli/tsconfig.json"), join(root, "server/tsconfig.json"), "--output", c.out("p1")],
    ]);
    // A root tsconfig.json keeps the one shard.
    const rooted = tree({ ...files, "tsconfig.json": "{}" });
    expect(planTypescript(ctx(rooted, list, ["server", "cli"])).map((s) => s.id)).toEqual(["main"]);
  });

  it("never puts packages that map one alias to different folders into the same generated shard", () => {
    const app = JSON.stringify({
      extends: "@acme/config/base",
      compilerOptions: { paths: { "@/*": ["./src/*"] } },
    });
    const root = tree({
      "a/tsconfig.json": app,
      "a/src/x.ts": "",
      "b/tsconfig.json": app,
      "b/src/y.ts": "",
      "c/z.ts": "",
    });
    const c = ctx(root, ["a/src/x.ts", "b/src/y.ts", "c/z.ts"], ["a", "b", "c"]);
    expect(planTypescript(c).map((s) => [s.id, s.files])).toEqual([
      ["g1", 1],
      ["g2", 2],
    ]);
    expect(generated(c, "g1").compilerOptions.paths).toEqual({ "@/*": [`${root}/a/src/*`] });
    expect(generated(c, "g2").compilerOptions.paths).toEqual({ "@/*": [`${root}/b/src/*`] });
  });

  it("cuts a package over the limit into parts, each file once", () => {
    const list = ["a/1.ts", "a/2.ts", "a/3.ts", "a/4.ts", "a/5.ts"];
    const root = tree({});
    const c = ctx(root, list, ["a"]);
    const shards = planTypescript(c, 2);
    expect(shards.map((s) => s.files)).toEqual([2, 2, 1]);
    const configs = shards.map((s) => generated(c, s.id));
    // Listed in `files`: TypeScript makes one regular expression of `include`, too large for thousands of paths.
    expect(configs.every((g) => g.include === undefined)).toBe(true);
    const seen = configs.flatMap((g) => g.files ?? []);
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

  it("keeps a nested package that is in the same generated shard ('exclude' applies to every 'include')", () => {
    const root = tree({});
    const c = ctx(
      root,
      ["apps/a.ts", "apps/x/b.ts", "apps/y/c.ts", "lib/d.ts"],
      ["apps", "apps/x", "apps/y", "lib"],
    );
    const shards = planTypescript(c, 3);
    expect(shards.map((s) => s.id)).toEqual(["g1", "g2"]);
    const g1 = generated(c, "g1");
    expect(g1.include).toEqual([`${root}/apps/**/*`, `${root}/apps/x/**/*`, `${root}/apps/y/**/*`]);
    // Excluding apps/x and apps/y here would drop them from their own include too.
    expect(g1.exclude).toEqual([`${root}/**/node_modules`, `${root}/**/dist`]);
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
