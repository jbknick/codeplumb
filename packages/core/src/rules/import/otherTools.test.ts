import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { expectProportional } from "../../testing/ratio.js";
import { packageGlob, tokenize } from "./archUnit.js";
import { moduleGlobs } from "./importLinter.js";
import { importRules } from "./index.js";
import { signatureGlobs } from "./sonarArchitecture.js";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

/** A temp repo holding the given files (repo-relative path to text). */
function repoWith(files: Record<string, string>): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "codeplumb-import2-"));
  dirs.push(d);
  for (const [rel, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(d, rel)), { recursive: true });
    fs.writeFileSync(path.join(d, rel), text);
  }
  return d;
}

/** The importers skip a config over 1,000,000 bytes, so the big input stays just under it. */
const BIG = 900_000;
const JAVA = "src/test/java/ArchTest.java";

/** An input this many times the small one must cost about this many times as long. */
const SIZE_FACTOR = 8;

/**
 * Reads a pathological input of `BIG / 8` bytes and one of `BIG` bytes, the best of three runs each, taken in turns
 * after one warm-up of each, and fails when the big one costs more than a linear path would, with room for a busy
 * machine (a quadratic path costs 64 times as much). A hang is caught by the test timeout.
 */
function expectLinear(
  from: string,
  filesOf: (text: string) => Record<string, string>,
  shape: (bytes: number) => string,
): void {
  const roots = [BIG / SIZE_FACTOR, BIG].map((bytes) => {
    const files = filesOf(shape(bytes));
    // The importers skip a config over the cap without reading it, which would make the test pass for nothing.
    for (const text of Object.values(files)) expect(Buffer.byteLength(text)).toBeLessThan(1_000_000);
    return repoWith(files);
  });
  const [smallRoot, bigRoot] = roots as [string, string];
  const call = (root: string) => () => importRules(root, { from });
  expectProportional(call(smallRoot), call(bigRoot), SIZE_FACTOR);
}

describe("import-linter", () => {
  it("strips the parentheses of an optional layer", () => {
    const root = repoWith({
      ".importlinter": [
        "[importlinter]",
        "root_package = app",
        "[importlinter:contract:1]",
        "name = Layers",
        "type = layers",
        "layers =",
        "    app.web",
        "    (app.opt)",
        "    app.db",
        "",
      ].join("\n"),
    });
    const r = importRules(root, { from: "import-linter" });
    const opt = r.rules.groups.find((g) => g.id === "app-opt");
    expect(opt?.selectors).toEqual([
      { type: "glob", glob: "app/opt/**" },
      { type: "glob", glob: "app/opt.py" },
    ]);
    expect(r.rules.groups.some((g) => g.name.includes("("))).toBe(false);
  });

  it("warns on contracts it cannot read and lists them", () => {
    const root = repoWith({
      ".importlinter": fs.readFileSync(
        new URL("./testdata/import-linter/.importlinter", import.meta.url),
        "utf8",
      ),
    });
    const r = importRules(root, { from: "import-linter" });
    expect(r.warnings).toContain(".importlinter: contract Legacy: type protected not imported");
  });

  it("reads setup.cfg and pyproject.toml to the same groups", () => {
    const cfg = repoWith({
      "setup.cfg": [
        "[metadata]",
        "name = x",
        "[importlinter]",
        "root_package = app",
        "[importlinter:contract:1]",
        "name = Independent",
        "type = independence",
        "modules =",
        "    app.a",
        "    app.b",
        "",
      ].join("\n"),
    });
    const toml = repoWith({
      "pyproject.toml": [
        "[tool.importlinter]",
        'root_package = "app"',
        "",
        "[[tool.importlinter.contracts]]",
        'name = "Independent"',
        'type = "independence"',
        "modules = [",
        '    "app.a",  # first',
        "    'app.b',",
        "]",
        "",
      ].join("\n"),
    });
    const a = importRules(cfg, { from: "import-linter" });
    const b = importRules(toml, { from: "import-linter" });
    expect(a.rules.groups).toEqual(b.rules.groups);
    expect(a.rules.groups.map((g) => [g.id, g.mayUse, g.mayNotUse])).toEqual([
      ["app-a", null, ["app-b"]],
      ["app-b", null, ["app-a"]],
    ]);
  });

  it("reads a layers contract with containers and the src layout", () => {
    const root = repoWith({
      "src/pkg/__init__.py": "",
      "pyproject.toml": [
        "[[tool.importlinter.contracts]]",
        'name = "L"',
        'type = "layers"',
        'layers = ["high", "low"]',
        'containers = ["pkg"]',
      ].join("\n"),
    });
    const r = importRules(root, { from: "import-linter" });
    expect(r.rules.groups.map((g) => [g.id, g.mayUse, g.mayNotUse, g.selectors[0]])).toEqual([
      ["pkg-high", null, undefined, { type: "glob", glob: "src/pkg/high/**" }],
      ["pkg-low", null, ["pkg-high"], { type: "glob", glob: "src/pkg/low/**" }],
    ]);
  });

  const INI_OPTS = [
    "[importlinter]",
    "root_package = shop",
    "",
    "[importlinter:contract:f]",
    "name = F",
    "type = forbidden",
    "source_modules = shop.a",
    "forbidden_modules = shop.b",
    "ignored_imports =",
    "    shop.a.x -> shop.b.y",
    "allowed_imports =",
    "    shop.a.z -> shop.b.api",
    "allow_indirect_imports = True",
    "",
    "[importlinter:contract:l]",
    "name = L",
    "type = layers",
    "layers =",
    "    high",
    "    low",
    "containers = shop",
    "exhaustive = true",
    "ignore_imports = shop.low.q -> shop.high.r",
  ].join("\n");

  it("warns, with the way it differs, for every contract option it does not read", () => {
    const r = importRules(repoWith({ ".importlinter": INI_OPTS }), { from: "import-linter", dryRun: true });
    const w = r.warnings.join("\n");
    expect(w).toMatch(/contract F: ignored_imports is not imported, so CodePlumb also reports the imports/);
    expect(w).toMatch(/contract F: allowed_imports is not imported, so CodePlumb also reports the imports/);
    expect(w).toMatch(/contract F: allow_indirect_imports is not read; CodePlumb checks direct imports only/);
    expect(w).toMatch(
      /contract L: exhaustive is not checked, so a module outside the layers is not reported/,
    );
    expect(w).toMatch(/contract L: ignore_imports is not imported/);
  });

  it("warns for the same options in pyproject.toml (booleans included) and importlinter.toml", () => {
    const body = [
      'name = "F"',
      'type = "forbidden"',
      'source_modules = ["shop.a"]',
      'forbidden_modules = ["shop.b"]',
      'ignored_imports = ["shop.a.x -> shop.b.y"]',
      "allow_indirect_imports = false",
      "exhaustive = true",
    ];
    const py = importRules(
      repoWith({
        "pyproject.toml": ["[[tool.importlinter.contracts]]", ...body].join("\n"),
      }),
      { from: "import-linter", dryRun: true },
    );
    const tl = importRules(
      repoWith({ "importlinter.toml": ['root_package = "shop"', "", "[[contracts]]", ...body].join("\n") }),
      { from: "import-linter", dryRun: true },
    );
    for (const r of [py, tl]) {
      const w = r.warnings.join("\n");
      expect(w).toMatch(/ignored_imports is not imported/);
      expect(w).toMatch(/allow_indirect_imports is not read; CodePlumb checks direct imports only/);
      expect(w).toMatch(/exhaustive is not checked/);
      expect(r.rules.groups.map((g) => g.id)).toEqual(["shop-a", "shop-b"]);
    }
    expect(tl.files.map((f) => f.file)).toEqual(["importlinter.toml"]);
  });

  it("does not warn for a contract with none of those options", () => {
    const r = importRules(
      repoWith({
        ".importlinter": INI_OPTS.split("\n\n[importlinter:contract:l]")[0]?.split(
          "ignored_imports",
        )[0] as string,
      }),
      {
        from: "import-linter",
        dryRun: true,
      },
    );
    expect(r.warnings).toEqual([]);
  });

  it("as_packages = false covers the listed modules only, not their descendants", () => {
    const body = (extra: string) =>
      [
        "[importlinter]",
        "root_package = shop",
        "",
        "[importlinter:contract:f]",
        "type = forbidden",
        "source_modules = shop.a",
        "forbidden_modules = shop.b",
        extra,
      ].join("\n");
    const r = importRules(repoWith({ ".importlinter": body("as_packages = False") }), {
      from: "import-linter",
      dryRun: true,
    });
    expect(r.warnings).toEqual([]);
    const byId = Object.fromEntries(r.rules.groups.map((g) => [g.id, g]));
    expect(Object.keys(byId)).toEqual(["shop-a-module-only", "shop-b-module-only"]);
    expect(byId["shop-a-module-only"]?.selectors).toEqual([
      { type: "glob", glob: "shop/a/__init__.py" },
      { type: "glob", glob: "shop/a.py" },
    ]);
    expect(byId["shop-a-module-only"]).toMatchObject({ mayUse: null, mayNotUse: ["shop-b-module-only"] });
    // The default is packages: descendants included.
    const pkg = importRules(repoWith({ ".importlinter": body("") }), { from: "import-linter", dryRun: true });
    expect(pkg.rules.groups.map((g) => g.id)).toEqual(["shop-a", "shop-b"]);
    expect(pkg.rules.groups[0]?.selectors[0]).toEqual({ type: "glob", glob: "shop/a/**" });
  });

  it("as_packages = false in TOML is read from the boolean", () => {
    const r = importRules(
      repoWith({
        "pyproject.toml": [
          "[[tool.importlinter.contracts]]",
          'type = "forbidden"',
          'source_modules = ["shop.a"]',
          'forbidden_modules = ["shop.b"]',
          "as_packages = false",
        ].join("\n"),
      }),
      { from: "import-linter", dryRun: true },
    );
    expect(r.rules.groups.map((g) => g.id)).toEqual(["shop-a-module-only", "shop-b-module-only"]);
  });

  it("uses only the first config file that holds configuration, in import-linter's order", () => {
    const ini = (m: string) =>
      `[importlinter]\nroot_package = x\n\n[importlinter:contract:c]\ntype = independence\nmodules =\n    x.${m}1\n    x.${m}2\n`;
    const toml = (m: string) =>
      `[tool.importlinter]\nroot_package = "x"\n\n[[tool.importlinter.contracts]]\ntype = "independence"\nmodules = ["x.${m}1", "x.${m}2"]\n`;
    const ids = (files: Record<string, string>) => {
      const r = importRules(repoWith(files), { from: "import-linter", dryRun: true });
      return [r.files.map((f) => f.file), r.rules.groups.map((g) => g.id)];
    };
    // setup.cfg without an importlinter section holds none; `.importlinter` is next.
    expect(ids({ "setup.cfg": "[flake8]\nmax-line-length = 99\n", ".importlinter": ini("b") })).toEqual([
      [".importlinter"],
      ["x-b1", "x-b2"],
    ]);
    // Everything present: setup.cfg wins, and the others are not read.
    expect(
      ids({
        "importlinter.toml":
          'root_package = "x"\n[[contracts]]\ntype = "independence"\nmodules = ["x.d1", "x.d2"]\n',
        "pyproject.toml": toml("c"),
        ".importlinter": ini("b"),
        "setup.cfg": ini("a"),
      }),
    ).toEqual([["setup.cfg"], ["x-a1", "x-a2"]]);
    // pyproject.toml beats importlinter.toml; a pyproject.toml without the table is skipped.
    expect(
      ids({
        "importlinter.toml":
          'root_package = "x"\n[[contracts]]\ntype = "independence"\nmodules = ["x.d1", "x.d2"]\n',
        "pyproject.toml": toml("c"),
      }),
    ).toEqual([["pyproject.toml"], ["x-c1", "x-c2"]]);
    expect(
      ids({
        "importlinter.toml":
          'root_package = "x"\n[[contracts]]\ntype = "independence"\nmodules = ["x.d1", "x.d2"]\n',
        "pyproject.toml": "[tool.black]\nline-length = 99\n",
      }),
    ).toEqual([["importlinter.toml"], ["x-d1", "x-d2"]]);
  });

  it("counts an INI file only when it has an [importlinter] section, as import-linter does", () => {
    const stale = "[importlinter:contract:stale]\ntype = independence\nmodules =\n    x.s1\n    x.s2\n";
    const real =
      "[importlinter]\nroot_package = x\n\n[importlinter:contract:c]\ntype = independence\nmodules =\n    x.r1\n    x.r2\n";
    const r = importRules(repoWith({ "setup.cfg": stale, ".importlinter": real }), {
      from: "import-linter",
      dryRun: true,
    });
    expect(r.files.map((f) => f.file)).toEqual([".importlinter"]);
    expect(r.rules.groups.map((g) => g.id)).toEqual(["x-r1", "x-r2"]);
  });

  it("reads importlinter.toml written with the [tool.importlinter] tables", () => {
    const r = importRules(
      repoWith({
        "importlinter.toml": [
          "[tool.importlinter]",
          'root_package = "x"',
          "",
          "[[tool.importlinter.contracts]]",
          'type = "independence"',
          'modules = ["x.t1", "x.t2"]',
        ].join("\n"),
      }),
      { from: "import-linter", dryRun: true },
    );
    expect(r.rules.groups.map((g) => g.id)).toEqual(["x-t1", "x-t2"]);
    expect(r.warnings).toEqual([]);
  });

  it("ignores an importlinter.toml with contracts but no root_package, as import-linter does", () => {
    const toml = '[[contracts]]\ntype = "independence"\nmodules = ["x.a", "x.b"]\n';
    const r = importRules(repoWith({ "importlinter.toml": toml }), { from: "import-linter", dryRun: true });
    expect(r.files).toEqual([]);
    expect(r.rules.groups).toEqual([]);
  });

  it("maps modules to globs, escaping metacharacters and rejecting odd names", () => {
    expect(moduleGlobs("a.b", "")).toEqual(["a/b/**", "a/b.py"]);
    expect(moduleGlobs("a.*.c", "")).toEqual(["a/*/c/**", "a/*/c.py"]);
    expect(moduleGlobs("a.[x]", "")).toEqual(["a/\\[x\\]/**", "a/\\[x\\].py"]);
    expect(moduleGlobs("a\\b", "")).toBeNull();
    expect(moduleGlobs("a..b", "")).toBeNull();
  });

  it("never crashes on garbled or truncated config", () => {
    const inputs = [
      "[importlinter:contract:1\ntype = layers",
      "[importlinter:contract:1]\ntype\n= \n:::\nlayers =\n   |\n   :",
      "[importlinter:contract:1]\ntype = layers\nlayers = a | | b : : c",
      '[[tool.importlinter.contracts]]\nlayers = [ "a", \n',
      '[[tool.importlinter.contracts]]\ntype = "forbidden"\nsource_modules = ["a\n',
      "[[tool.importlinter.contracts]]\n[[[[\n]]]]\n=\n",
    ];
    for (const text of inputs) {
      for (const f of [".importlinter", "pyproject.toml"]) {
        const root = repoWith({ [f]: `[tool.importlinter]\n[importlinter]\n${text}` });
        expect(() => importRules(root, { from: "import-linter" })).not.toThrow();
      }
    }
  });

  it("skips a contract over the pair cap with a warning", () => {
    const mods = Array.from({ length: 120 }, (_, i) => `    app.m${i}`).join("\n");
    const root = repoWith({
      ".importlinter": `[importlinter]\nroot_package = app\n\n[importlinter:contract:1]\nname = Big\ntype = independence\nmodules =\n${mods}\n`,
    });
    const r = importRules(root, { from: "import-linter" });
    expect(r.warnings.some((w) => w.includes("module pairs, not imported"))).toBe(true);
  });

  it("reads pathological input in time in proportion to its size", { timeout: 120_000, retry: 2 }, () => {
    const shapes = [
      (n: number) => `[importlinter:contract:1]\nlayers =\n${"    a | b : c\n".repeat(n / 14)}`,
      (n: number) => `[importlinter:contract:1]\ntype = forbidden\nsource_modules = ${"a,".repeat(n / 2)}`,
      (n: number) => `[[tool.importlinter.contracts]]\nlayers = ${"[".repeat(n)}`,
      (n: number) => `[[tool.importlinter.contracts]]\nlayers = [\n${'  "a" # x\n'.repeat(n / 10)}`,
      (n: number) => `[[tool.importlinter.contracts]]\nname = ${'"'.repeat(n)}`,
      (n: number) => `[importlinter:contract:1]\n${"=".repeat(n)}`,
    ];
    for (const shape of shapes)
      for (const f of [".importlinter", "pyproject.toml"])
        expectLinear("import-linter", (text) => ({ [f]: `[tool.importlinter]\n${text}` }), shape);
  });
});

describe("archunit", () => {
  it("treats optionalLayer as a layer and ends a layer at any other call", () => {
    const root = repoWith({
      [JAVA]: `class T { void t() {
        layeredArchitecture()
          .layer("web").definedBy("web..")
          .optionalLayer("opt")
          .definedBy("opt..")
          .whereLayer("web").mayNotBeAccessedByAnyLayer()
          .definedBy("stray..");
      } }`,
    });
    const r = importRules(root, { from: "archunit" });
    const globs = (id: string) => r.rules.groups.find((g) => g.id === id)?.selectors;
    expect(globs("web")).toEqual([{ type: "glob", glob: "**/web/**" }]);
    expect(globs("opt")).toEqual([{ type: "glob", glob: "**/opt/**" }]);
    expect(r.warnings).toContain(`not imported: ${JAVA}:7`);
  });

  it("warns on rules called through their class name", () => {
    const root = repoWith({
      [JAVA]: `class T {
        ArchRule a = ArchRuleDefinition.noClasses().should().x();
        ArchRule b = Architectures.onionArchitecture().domainModels("d..");
        ArchRule c = SlicesRuleDefinition.slices().matching("a.(*)..").should().beFreeOfCycles();
        ArchRule d = foo.classes();
      }`,
    });
    const r = importRules(root, { from: "archunit" });
    expect(r.warnings).toEqual([
      `not imported: ${JAVA}:2`,
      `not imported: ${JAVA}:3`,
      `not imported: ${JAVA}:4`,
    ]);
  });

  it("does not end a text block at an escaped triple quote", () => {
    const toks = tokenize('x = """\n a \\""" b\n """; layeredArchitecture()');
    expect(toks.filter((t) => t.t === "x")).toHaveLength(1);
    expect(toks.map((t) => t.v)).toContain("layeredArchitecture");
    expect(toks.some((t) => t.t === "id" && t.v === "b")).toBe(false);
  });

  it("warns on custom rules with file and line", () => {
    const root = repoWith({
      [JAVA]: fs.readFileSync(
        new URL("./testdata/archunit/src/test/java/com/acme/ArchitectureTest.java", import.meta.url),
        "utf8",
      ),
    });
    const r = importRules(root, { from: "archunit" });
    expect(r.warnings).toEqual([`not imported: ${JAVA}:21`]);
  });

  it("maps packages to globs", () => {
    expect(packageGlob("com.acme.web..")).toBe("**/com/acme/web/**");
    expect(packageGlob("..web..")).toBe("**/web/**");
    expect(packageGlob("com.acme.web")).toBe("**/com/acme/web/*");
    expect(packageGlob("com..svc")).toBe("**/com/**/svc/*");
    expect(packageGlob("com.ac[me]..")).toBe("**/com/ac\\[me\\]/**");
    expect(packageGlob("")).toBeNull();
  });

  it("applies mayOnlyAccessLayers and warns on constructs it cannot read", () => {
    const root = repoWith({
      [JAVA]: `class T { void t() {
        layeredArchitecture()
          .layer("A").definedBy("a..")
          .layer("B").definedBy("b..")
          .layer("C").definedBy(resideInAPackage("c.."))
          .whereLayer("A").mayOnlyAccessLayers("B")
          .ignoreDependency(X.class, Y.class)
          .check(classes);
      } }`,
    });
    const r = importRules(root, { from: "archunit" });
    expect(r.rules.groups.map((g) => [g.id, g.mayUse])).toEqual([
      ["a", ["b"]],
      ["b", null],
    ]);
    expect(r.warnings).toContain(`not imported: ${JAVA}:5`);
    expect(r.warnings).toContain(`not imported: ${JAVA}:7`);
  });

  it("ignores layeredArchitecture inside comments and strings", () => {
    const root = repoWith({
      [JAVA]: `// layeredArchitecture().layer("A").definedBy("a..")\nString s = "layeredArchitecture()"; /* ArchRule */ class T {}`,
    });
    const r = importRules(root, { from: "archunit" });
    expect(r.rules.groups).toEqual([]);
    expect(r.warnings.length).toBeGreaterThan(0);
  });

  it("only scans src/test and survives garbled Java", () => {
    const root = repoWith({
      "src/main/java/A.java": `layeredArchitecture().layer("X").definedBy("x..")`,
      [JAVA]: 'layeredArchitecture().layer("A".definedBy( ,, "b" ((( .whereLayer(',
    });
    const r = importRules(root, { from: "archunit" });
    expect(r.files.map((f) => f.file)).toEqual([JAVA]);
    expect(() => tokenize("\"unterminated\n'x /* open")).not.toThrow();
  });

  it("reads pathological Java in time in proportion to its size", { timeout: 120_000, retry: 2 }, () => {
    const shapes = [
      (n: number) => `layeredArchitecture()${'.layer("A").definedBy("a..")'.repeat(n / 27)}`,
      (n: number) => "layeredArchitecture(".repeat(n / 20),
      (n: number) => `layeredArchitecture()${".whereLayer(".repeat(n / 12)}`,
      (n: number) => `class T { ${'"'.repeat(n)}`,
      (n: number) => `layeredArchitecture() ${"'".repeat(n)}`,
      (n: number) => `/* ${"layeredArchitecture() ".repeat(n / 22)}`,
      (n: number) => `noClasses() ${"classes()".repeat(n / 9)}`,
    ];
    for (const shape of shapes) expectLinear("archunit", (text) => ({ [JAVA]: text }), shape);
  });
});

describe("sonar-architecture.json", () => {
  it("lists what it cannot represent as a warning", () => {
    const root = repoWith({
      "sonar-architecture.json": fs.readFileSync(
        new URL("./testdata/sonar/sonar-architecture.json", import.meta.url),
        "utf8",
      ),
    });
    const r = importRules(root, { from: "sonar" });
    expect(r.warnings).toEqual([
      "sonar-architecture.json: not imported (no rule form for it): perspective interfaces",
    ]);
  });

  it("maps code signatures", () => {
    expect(signatureGlobs("com.acme.api.**", true)).toEqual(["**/com/acme/api/**"]);
    expect(signatureGlobs("com.acme.api.*", true)).toEqual(["**/com/acme/api/*"]);
    expect(signatureGlobs("com.acme.api*", true)).toEqual(["**/com/acme/api*"]);
    expect(signatureGlobs("com.acme.Order", true)).toEqual(["**/com/acme/Order.*", "**/com/acme/Order/*"]);
    expect(signatureGlobs("payments-service:com.acme.**", true)).toEqual(["**/com/acme/**"]);
    expect(signatureGlobs("src/api/**", false)).toEqual(["src/api/**"]);
    expect(signatureGlobs("src/[id]/**", false)).toEqual(["src/\\[id\\]/**"]);
    expect(signatureGlobs("**", false)).toEqual(["**"]);
    expect(signatureGlobs("a.*.b", true)).toBeNull();
    expect(signatureGlobs("", true)).toBeNull();
  });

  it("prefixes ids with the language when there are several perspectives, and reads group constraints", () => {
    const root = repoWith({
      "sonar-architecture.json": JSON.stringify({
        perspectives: [
          {
            language: "ts",
            qualifiers: "file",
            groups: [
              {
                label: "ui",
                patterns: ["src/ui/**"],
                groups: [
                  { label: "a", patterns: ["src/ui/a/**"] },
                  { label: "b", patterns: ["src/ui/b/**"] },
                ],
                constraints: [{ from: "a", to: "b" }],
              },
              { label: "lib", patterns: ["src/lib/**"] },
            ],
            constraints: [{ from: "ui", to: "nowhere" }],
          },
          { language: "java", groups: [{ label: "x", patterns: ["a.b.**"] }] },
        ],
      }),
    });
    const r = importRules(root, { from: "sonar" });
    expect(r.rules.groups.map((g) => [g.id, g.mayUse])).toEqual([
      ["java-x", []],
      ["ts-lib", []],
      ["ts-ui", ["ts-ui-a", "ts-ui-b"]],
      ["ts-ui-a", ["ts-ui-b"]],
      ["ts-ui-b", []],
    ]);
    expect(r.warnings.some((w) => w.includes("unknown component"))).toBe(true);
  });

  it("warns on YAML and on garbled JSON without crashing", () => {
    const yaml = repoWith({ "sonar-architecture.yml": "perspectives: []" });
    expect(importRules(yaml, { from: "sonar" }).warnings[0]).toContain("YAML is not read");
    for (const text of [
      "{",
      "[[[[",
      '{"perspectives": 3}',
      '{"perspectives": [null, 1, {"groups": "x"}]}',
      "",
    ]) {
      const root = repoWith({ "sonar-architecture.json": text });
      const r = importRules(root, { from: "sonar" });
      expect(r.rules.groups).toEqual([]);
    }
  });

  it("caps nesting and group count", () => {
    let deep: unknown = { label: "x", patterns: ["a.**"] };
    for (let i = 0; i < 50; i++) deep = { label: `n${i}`, patterns: [`a.n${i}.**`], groups: [deep] };
    const wide = Array.from({ length: 1500 }, (_, i) => ({ label: `g${i}`, patterns: [`a.g${i}.**`] }));
    for (const groups of [[deep], wide]) {
      const root = repoWith({
        "sonar-architecture.json": JSON.stringify({ perspectives: [{ language: "java", groups }] }),
      });
      const r = importRules(root, { from: "sonar" });
      expect(r.rules.groups.length).toBeLessThanOrEqual(200);
    }
  });

  it("reads pathological JSON in time in proportion to its size", { timeout: 120_000, retry: 2 }, () => {
    const shapes = [
      (n: number) => "[".repeat(n),
      (n: number) =>
        `{"perspectives":[{"groups":[${'{"label":"a","patterns":["x.**"]},'.repeat(n / 35)}{}]}]}`,
      (n: number) => `{"perspectives":[{"constraints":[${'{"from":"a","to":"b"},'.repeat(n / 22)}{}]}]}`,
      (n: number) => `{"perspectives":[{"groups":[{"label":"a","patterns":["${"*".repeat(n)}"]}]}]}`,
      (n: number) => `{"a":"${'\\"'.repeat(n / 2)}`,
    ];
    for (const shape of shapes) expectLinear("sonar", (text) => ({ "sonar-architecture.json": text }), shape);
  });
});
