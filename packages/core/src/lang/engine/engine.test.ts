import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { dumpGraph, indexRepo } from "../../indexer.js";
import { type CodePlumbPaths, resolvePaths } from "../../paths/index.js";
import { openStore } from "../../store/index.js";
import { LANG_IDS, languageModule, languageOfPath, languages } from "../index.js";
import { PACKS } from "../packs/index.js";

const helperPath = "../../../test/helpers/fixture.js";
const { materializeFixture } = (await import(/* @vite-ignore */ helperPath)) as {
  materializeFixture: (name: string) => Promise<{ dir: string; cleanup(): Promise<void> }>;
};

const strings = z.array(z.string().min(1));
const regexp = z.instanceof(RegExp);
const field = z.string().min(1);
const declaration = z.object({
  kind: field,
  name: field,
  parameters: field,
  result: field,
  body: field.optional(),
  receiver: field.optional(),
  generics: field.optional(),
  nameSuffix: field.optional(),
});
const specGroup = { declarations: strings, specs: strings, groups: strings };
const from = z.enum(["start", "end"]);

const TypingSchema = z.strictObject({
  type: z.strictObject({
    names: strings,
    qualified: z
      .strictObject({ kind: field, qualifier: field, name: field, packages: z.literal(true).optional() })
      .optional(),
    builtin: strings.optional(),
    byParameterCount: z.literal(true).optional(),
    wrappers: strings,
    fielded: z.array(z.strictObject({ kind: field, field })).optional(),
    self: field.optional(),
    generic: z.strictObject({ kind: field, field: field.optional(), arguments: field.optional() }),
    parameters: z
      .strictObject({
        entry: field,
        names: strings,
        bare: strings.optional(),
        bounds: z
          .strictObject({
            name: field,
            field,
            ignore: strings,
            where: z.strictObject({ kind: field, predicate: field, name: field, bounds: field }).optional(),
          })
          .optional(),
      })
      .optional(),
    library: z
      .array(
        z.strictObject({
          package: field,
          types: strings,
          returns: z.record(z.string(), z.number().int().nonnegative()),
        }),
      )
      .optional(),
    sequences: z.array(z.strictObject({ kind: field, element: field })),
    maps: z.strictObject({ kind: field, key: field, value: field }).optional(),
    predeclared: strings,
    unread: strings,
    nullable: z
      .strictObject({
        generics: strings,
        forms: z.array(
          z.strictObject({
            kind: field,
            head: z.string(),
            arguments: z.strictObject({ kind: field.optional(), field: field.optional() }),
          }),
        ),
        union: z.strictObject({
          kind: field,
          operator: field,
          operators: strings,
          sides: z.tuple([field, field]),
          none: strings,
        }),
      })
      .optional(),
    quoted: z.strictObject({ kind: field, content: field, name: regexp }).optional(),
  }),
  package: z.strictObject({
    clause: strings.optional(),
    name: field.optional(),
    nested: z.literal(true).optional(),
    path: z.enum(["directory", "clause", "file"]),
    separate: field.optional(),
    roots: strings.optional(),
    index: field.optional(),
    entries: strings.optional(),
    reexports: z.number().int().positive().optional(),
    paths: z.strictObject({ root: field, self: field, parent: field }).optional(),
  }),
  decorators: z.strictObject({ wrapper: field, entry: field, overloads: strings }).optional(),
  construction: z.strictObject({ initializer: field, creators: strings, special: strings }).optional(),
  extensions: z.strictObject({ parameter: field, marker: field, type: field }).optional(),
  parent: z.strictObject({ call: field, arguments: field }).optional(),
  deferred: field.optional(),
  flow: z
    .strictObject({
      untyped: strings,
      self: field,
      attribute: z.strictObject({
        kind: field,
        target: field,
        value: field,
        type: field,
        access: z.strictObject({ kind: field, object: field, name: field }),
      }),
    })
    .optional(),
  unboundAliases: strings,
  results: z.strictObject({ list: field, name: field, nameKinds: strings, type: field }).optional(),
  members: z.strictObject({
    container: field,
    entries: strings,
    name: field,
    nameKinds: strings,
    type: field,
    declarator: field.optional(),
    holder: field.optional(),
    callable: z.boolean(),
  }),
  interfaces: z.strictObject({ embeds: strings, embedKinds: strings }),
  supertypes: z.array(
    z.strictObject({
      field: field.optional(),
      kind: field.optional(),
      edge: z.enum(["extends", "implements", "inferred"]),
      keywords: strings.optional(),
    }),
  ),
  implements: z.enum(["structural", "nominal"]),
  enclosing: z
    .strictObject({ self: strings, parent: strings, callableLocals: z.literal(true).optional() })
    .optional(),
  self: strings.optional(),
  arity: z
    .strictObject({
      arguments: field,
      parameters: strings,
      variadic: strings,
      rest: field.optional(),
      optional: field.optional(),
      overloads: z.enum(["low", "none"]),
    })
    .optional(),
  construct: z
    .strictObject({ kind: field, type: field, arguments: field, body: field.optional() })
    .optional(),
  generics: field,
  vars: z.strictObject({ declarations: strings, specs: strings, type: field, value: field }),
  unnamed: strings,
  callee: z.strictObject({
    names: strings,
    members: z.array(z.strictObject({ kind: field, operand: field, name: field })),
    operands: strings,
    paths: z.array(z.strictObject({ kind: field, path: field, name: field, segments: strings })).optional(),
    operandsAreValues: z.literal(true).optional(),
  }),
  conversion: z.strictObject({ kind: field, type: field }).optional(),
  builtins: z.strictObject({ arguments: field, typed: strings, first: strings }).optional(),
  expressions: z.strictObject({
    wrappers: strings,
    names: strings,
    index: z.strictObject({ kind: field, operand: field }),
    through: z.array(
      z.strictObject({
        kind: field,
        operand: field,
        operator: z.strictObject({ field, values: strings }).optional(),
      }),
    ),
    typed: z.array(z.strictObject({ kind: field, type: field })),
  }),
  locals: z.strictObject({
    nameKinds: strings,
    nameLists: strings.optional(),
    blocks: strings.optional(),
    items: z
      .strictObject({
        kinds: z.array(z.strictObject({ kind: field, name: field })),
        imports: z.literal(true).optional(),
      })
      .optional(),
    parameters: z.array(
      z.strictObject({ kind: field, name: z.string(), type: field, variadic: z.boolean(), from }),
    ),
    declarations: z.array(
      z.strictObject({
        kind: field,
        names: field,
        type: field.optional(),
        parentType: field.optional(),
        values: field.optional(),
        from,
      }),
    ),
    inferred: strings,
    valueLists: strings,
    ranges: z.array(z.strictObject({ kind: field, names: field, source: field, from })),
    untyped: z.array(z.strictObject({ kind: field, names: z.string(), from, scope: strings.optional() })),
  }),
  lookups: strings,
});

const PackSchema = z.strictObject({
  id: z.string().regex(/^[a-z][a-z0-9-]*$/),
  label: field,
  extensions: z.array(z.string().regex(/^\.[a-z0-9]+$/)).min(1),
  skipPaths: strings,
  testPatterns: strings,
  generatedPatterns: z.array(regexp),
  generatedPaths: z.array(z.string()),
  grammar: z.strictObject({ package: field, name: field }),
  nodes: z.strictObject({
    errorKind: field,
    macroItems: z
      .strictObject({
        invocation: field,
        statement: field,
        body: field,
        module: z.strictObject({ kind: field, body: field }),
        items: strings,
        defining: strings,
      })
      .optional(),
    function: z.array(declaration),
    method: z.array(declaration),
    receiver: z
      .strictObject({
        parameter: field,
        type: field,
        baseType: z.strictObject({
          names: strings,
          wrappers: strings,
          generic: z.strictObject({ kind: field, field }),
          unknown: field,
        }),
      })
      .optional(),
    types: z.strictObject({
      declarations: strings,
      specs: strings,
      groups: strings,
      aliases: strings,
      name: field,
      type: field,
      class: strings,
      interface: strings,
      interfaceMethods: z
        .strictObject({
          container: field,
          members: strings,
          rule: z.strictObject({ name: field, parameters: field, result: field }),
        })
        .optional(),
      bodied: z.array(
        z.strictObject({
          kind: field,
          as: z.enum(["class", "interface", "enum", "type"]),
          name: field,
          body: field,
          topLevelOnly: z.literal(true).optional(),
        }),
      ),
      partial: z.strictObject({ node: field, keyword: field }).optional(),
      bodies: strings,
      anonymous: z.strictObject({ kind: field, type: field, body: field, prefix: field }).optional(),
      constants: z.strictObject({ kind: field, name: field, body: field }).optional(),
      impls: z
        .strictObject({
          kind: field,
          type: field,
          interface: field,
          body: field,
          baseType: z.strictObject({
            names: strings,
            wrappers: strings,
            generic: z.strictObject({ kind: field, field }),
            unknown: field,
          }),
          generics: field,
          nested: z.literal(true).optional(),
        })
        .optional(),
      modules: z.strictObject({ kind: field, name: field, body: field }).optional(),
    }),
    values: z.strictObject({ ...specGroup, name: field, nameKinds: strings }),
    import: z.strictObject({
      ...specGroup,
      path: field.optional(),
      pathKinds: strings.optional(),
      alias: field.optional(),
      quotes: z.string(),
      separator: field,
      localName: z.strictObject({ skip: regexp }),
      named: z
        .strictObject({ onDemand: field.optional(), static: field, bare: z.enum(["name", "demand"]) })
        .optional(),
      modules: z
        .strictObject({
          plain: z.strictObject({
            kind: field,
            entries: field,
            aliased: field,
            path: field,
            alias: field,
            binds: z.enum(["first", "last"]),
          }),
          from: z.strictObject({
            kind: field,
            module: field,
            entries: field,
            aliased: field,
            path: field,
            alias: field,
            onDemand: field,
          }),
          relative: field,
          through: strings,
        })
        .optional(),
      trees: z
        .strictObject({
          declarations: strings,
          argument: field,
          scoped: z.strictObject({ kind: field, path: field, list: field }),
          list: field,
          aliased: z.strictObject({ kind: field, path: field, alias: field }),
          onDemand: field,
          self: field,
        })
        .optional(),
      submodules: z.strictObject({ kind: field, name: field, body: field, parent: field }).optional(),
    }),
    call: strings,
    callee: z.strictObject({
      field: field.nullable(),
      names: strings,
      member: z.strictObject({ kind: field, operand: field, name: field, operands: strings }),
    }),
    typing: TypingSchema.optional(),
    exported: z.discriminatedUnion("by", [
      z.strictObject({ by: z.literal("capital") }),
      z.strictObject({
        by: z.literal("modifier"),
        node: field,
        keywords: strings,
        implicit: strings,
        owners: strings.optional(),
      }),
      z.strictObject({ by: z.literal("underscore") }),
    ]),
    signature: z.strictObject({ empty: z.string(), maxLength: z.number().int().positive() }),
    measure: z.strictObject({
      branches: strings,
      binary: z.strictObject({ kind: field, operator: field, operators: strings }),
      statements: strings,
    }),
  }),
  workspace: z.strictObject({
    manifests: z
      .array(
        z.strictObject({
          files: strings.min(1),
          format: z.enum(["text", "xml", "toml", "ini"]),
          quotes: z.string(),
          comment: regexp,
          name: z
            .array(
              z.union([
                z.strictObject({ pattern: regexp, files: strings.optional() }),
                z.strictObject({ path: field }),
                z.strictObject({ directory: z.literal(true) }),
                z.strictObject({ fileName: z.literal(true) }),
              ]),
            )
            .min(1),
          deps: z.union([
            z.strictObject({ directive: field, tokens: z.number().int().positive() }),
            z.strictObject({ pattern: regexp, within: regexp.optional() }),
            z.strictObject({ path: field, entry: regexp.optional() }),
            z.strictObject({ keys: field, entry: regexp.optional() }),
          ]),
        }),
      )
      .min(1),
    skipDirs: strings,
    main: regexp,
    group: z.strictObject({ file: field, directive: field, tokens: z.number().int().positive() }).optional(),
    sameName: z.strictObject({ fold: regexp, as: z.string(), lower: z.boolean() }).optional(),
  }),
  tokens: z.strictObject({
    identifiers: strings,
    local: field,
    strings,
    numbers: strings,
    comments: strings,
    punctuation: strings,
    ownName: field,
    locals: z.strictObject({
      parameters: z.strictObject({ kinds: strings, field }),
      bindings: z.array(z.strictObject({ kind: field, field: z.string() })),
      specs: z.strictObject({ kinds: strings, field }),
      blank: field,
    }),
    embedding: z.strictObject({ strings, stringText: field, localPrefix: field }),
  }),
  kindLabels: z.strictObject({
    function: field,
    method: field,
    component: field,
    hook: field,
    class: field,
    type: field,
    interface: field,
    enum: field,
    const: field,
  }),
  factSheetHints: z.array(z.string()),
  thresholds: z.strictObject({
    exactMinStmts: z.number().int().positive(),
    nearMinStmts: z.number().int().positive(),
  }),
});

describe("language packs", () => {
  it.each(PACKS.map((p) => [p.id, p] as const))("the %s pack has the pack shape", (_id, pack) => {
    expect(PackSchema.parse(pack)).toBeTruthy();
  });

  it.each(PACKS.map((p) => [p.id, p] as const))(
    "the %s pack is claimed by its extensions and has a module",
    (_id, pack) => {
      expect(languageModule(pack.id).id).toBe(pack.id);
      expect(languages().map((m) => m.id)).toEqual(["typescript", ...PACKS.map((p) => p.id), "clojure"]);
      for (const ext of pack.extensions) expect(languageOfPath(`a/b${ext}`)?.id).toBe(pack.id);
    },
  );

  it("derives the language ids from the packs plus TypeScript and Clojure", () => {
    expect(LANG_IDS).toEqual(["typescript", ...PACKS.map((p) => p.id), "clojure"]);
    for (const p of PACKS) expect(languageModule(p.id).label).toBe(p.label);
  });
});

describe("engine", () => {
  it("names no language", () => {
    const dir = dirname(fileURLToPath(import.meta.url));
    const files = readdirSync(dir, { recursive: true, encoding: "utf8" }).filter(
      (f) => f.endsWith(".ts") && !f.endsWith(".test.ts"),
    );
    expect(files.length).toBeGreaterThan(0);
    expect(files).toContain(join("resolve", "calls.ts"));
    for (const f of files) {
      const text = readFileSync(join(dir, f), "utf8");
      for (const p of PACKS) {
        expect(text, `${f} names ${p.id}`).not.toMatch(new RegExp(`["'\`]${p.id}["'\`]|\\b${p.label}\\b`));
      }
    }
  });
});

const dataDirs: string[] = [];
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const d of dataDirs.splice(0)) rmSync(d, { recursive: true, force: true });
  for (const c of cleanups.splice(0)) await c();
});

describe.each([
  ["Go", "go-basic"],
  ["Java", "java-basic"],
  ["Python", "python-basic"],
  ["C#", "csharp-basic"],
  ["Rust", "rust-basic"],
] as const)("%s index determinism", (_label, name) => {
  it("dumps byte-equal output from two fresh data dirs", async () => {
    const fx = await materializeFixture(name);
    cleanups.push(fx.cleanup);
    const dumps: string[] = [];
    for (let i = 0; i < 2; i++) {
      const data = mkdtempSync(join(tmpdir(), "codeplumb-data-"));
      dataDirs.push(data);
      const paths: CodePlumbPaths = resolvePaths(fx.dir, {
        HOME: join(data, "home"),
        CLAUDE_PLUGIN_DATA: data,
      });
      await indexRepo(paths, { layer: "main" });
      const store = openStore(paths.dbPath);
      try {
        dumps.push(JSON.stringify(dumpGraph(store), null, 2));
      } finally {
        store.close();
      }
    }
    expect(dumps[0]).toBe(dumps[1]);
    expect(dumps[0]?.length).toBeGreaterThan(100);
  });
});
