import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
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

const MB = 1_000_000;
const JAVA = "src/test/java/ArchTest.java";

function timed<T>(fn: () => T): { value: T; ms: number } {
  const t = performance.now();
  const value = fn();
  return { value, ms: performance.now() - t };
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
      ".importlinter": `[importlinter:contract:1]\nname = Big\ntype = independence\nmodules =\n${mods}\n`,
    });
    const r = importRules(root, { from: "import-linter" });
    expect(r.warnings.some((w) => w.includes("module pairs, not imported"))).toBe(true);
  });

  it("reads 1 MB of pathological input in under 200 ms", () => {
    const shapes = [
      `[importlinter:contract:1]\nlayers =\n${"    a | b : c\n".repeat(MB / 14)}`,
      `[importlinter:contract:1]\ntype = forbidden\nsource_modules = ${"a,".repeat(MB / 2)}`,
      `[[tool.importlinter.contracts]]\nlayers = ${"[".repeat(MB)}`,
      `[[tool.importlinter.contracts]]\nlayers = [\n${'  "a" # x\n'.repeat(MB / 10)}`,
      `[[tool.importlinter.contracts]]\nname = ${'"'.repeat(MB)}`,
      `[importlinter:contract:1]\n${"=".repeat(MB)}`,
    ];
    for (const text of shapes) {
      for (const f of [".importlinter", "pyproject.toml"]) {
        const root = repoWith({ [f]: `[tool.importlinter]\n${text}` });
        const { ms } = timed(() => importRules(root, { from: "import-linter" }));
        expect(ms).toBeLessThan(200);
      }
    }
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

  it("reads 1 MB of pathological Java in under 200 ms", () => {
    const shapes = [
      `layeredArchitecture()${'.layer("A").definedBy("a..")'.repeat(MB / 27)}`,
      "layeredArchitecture(".repeat(MB / 20),
      `layeredArchitecture()${".whereLayer(".repeat(MB / 12)}`,
      `class T { ${'"'.repeat(MB)}`,
      `layeredArchitecture() ${"'".repeat(MB)}`,
      `/* ${"layeredArchitecture() ".repeat(MB / 22)}`,
      `noClasses() ${"classes()".repeat(MB / 9)}`,
    ];
    for (const text of shapes) {
      const root = repoWith({ [JAVA]: text });
      const { ms } = timed(() => importRules(root, { from: "archunit" }));
      expect(ms).toBeLessThan(200);
    }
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

  it("reads 1 MB of pathological JSON in under 200 ms", () => {
    const shapes = [
      "[".repeat(MB),
      `{"perspectives":[{"groups":[${'{"label":"a","patterns":["x.**"]},'.repeat(MB / 30)}{}]}]}`,
      `{"perspectives":[{"constraints":[${'{"from":"a","to":"b"},'.repeat(MB / 22)}{}]}]}`,
      `{"perspectives":[{"groups":[{"label":"a","patterns":["${"*".repeat(MB)}"]}]}]}`,
      `{"a":"${'\\"'.repeat(MB / 2)}`,
    ];
    for (const text of shapes) {
      const root = repoWith({ "sonar-architecture.json": text });
      const { ms } = timed(() => importRules(root, { from: "sonar" }));
      expect(ms).toBeLessThan(200);
    }
  });
});
