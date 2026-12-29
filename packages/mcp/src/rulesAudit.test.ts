import { chmodSync, existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { grantLintConsent, resolvePaths } from "@codeplumb/core";
import { afterEach, describe, expect, it } from "vitest";
import { type Connected, call, connect, indexAndSync, makeRepo, type Repo } from "./testkit.js";
import { assessLintRules } from "./tools/rulesAuditLint.js";

const repos: Repo[] = [];
const conns: Connected[] = [];
afterEach(async () => {
  for (const c of conns.splice(0)) await c.close();
  for (const r of repos.splice(0)) r.cleanup();
});

async function setup(files: Record<string, string>) {
  const repo = makeRepo(files);
  repos.push(repo);
  await indexAndSync(repo);
  const conn = await connect(repo);
  conns.push(conn);
  return { repo, client: conn.client };
}

const GROUPS = {
  version: 1,
  groups: [{ id: "ui", name: "UI", selectors: [{ type: "glob", glob: "src/**" }], mayUse: [] }],
  checks: { cycles: "off", duplicates: "warn", suppressions: "warn", forbid: "warn" },
};

describe("rules audit tools", () => {
  it("pages 100 candidates under 4,000 characters and lists stale references", async () => {
    const lines = Array.from(
      { length: 100 },
      (_, i) => `- Rule number ${i} says to keep module ${i} tidy and small.`,
    );
    const { client } = await setup({ "CLAUDE.md": `# R\n\n${lines.join("\n")}\n- See \`docs/GONE.md\`.\n` });
    const top = await call(client, "codeplumb_rules_audit_status", {});
    expect(top.text.length).toBeLessThan(4000);
    expect(top.json).toMatchObject({ files: [{ path: "CLAUDE.md", rules: 101, stale: 1 }] });
    const seen: string[] = [];
    let offset = 0;
    let staleRefs = 0;
    for (let guard = 0; guard < 50; guard++) {
      const page = await call(client, "codeplumb_rules_audit_status", {
        file: "CLAUDE.md",
        offset,
        limit: 50,
      });
      expect(page.text.length).toBeLessThan(4000);
      const j = page.json as {
        untrusted_rules: { id: string }[];
        stale: unknown[];
        next_offset?: number;
        truncated?: boolean;
      };
      expect(j.truncated).toBeUndefined();
      seen.push(...j.untrusted_rules.map((r) => r.id));
      staleRefs += j.stale.length;
      if (j.next_offset === undefined) break;
      offset = j.next_offset;
    }
    expect(new Set(seen).size).toBe(101);
    expect(staleRefs).toBe(1);
  });

  it("previews without writing, rejects an unknown id, and applies keeping groups and checks", async () => {
    const { repo, client } = await setup({
      "CLAUDE.md": "- Never use console.log in src.\n- Keep functions small.\n",
    });
    repo.write(".codeplumb/rules.json", JSON.stringify(GROUPS));
    repo.write("src/noisy.ts", "export const a = 1;\nconsole.log(a);\n");
    repo.git("add", "-A");
    repo.commit("noisy");
    const page = (await call(client, "codeplumb_rules_audit_status", { file: "CLAUDE.md" })).json as {
      untrusted_rules: { id: string; untrusted_text: string }[];
    };
    const [logRule, smallRule] = page.untrusted_rules;
    const before = readFileSync(join(repo.dir, ".codeplumb/rules.json"), "utf8");
    const proposals = [
      {
        rule_id: logRule?.id,
        class: "forbid",
        forbid: {
          id: "no-console",
          files: ["src/**/*.ts"],
          regex: "console\\.log\\(",
          message: "Use the logger",
        },
      },
      {
        rule_id: smallRule?.id,
        class: "judgment",
        judgment: { id: "small-fns", files: ["src/**"], text: "Keep functions small." },
      },
      { rule_id: "deadbeef0000", class: "keep" },
    ];
    const preview = (await call(client, "codeplumb_rules_audit_submit", { proposals })).json as {
      applied: boolean;
      backtests: { rule_id: string; commitsWithHits: number; hits_total: number; samples: string[] }[];
      rejected: { index: number; reason: string }[];
    };
    expect(preview.applied).toBe(false);
    expect(preview.backtests[0]).toMatchObject({ rule_id: logRule?.id, commitsWithHits: 1, hits_total: 1 });
    expect(preview.backtests[0]?.samples.length).toBeLessThanOrEqual(5);
    expect(preview.rejected).toEqual([
      { index: 2, rule_id: "deadbeef0000", reason: expect.stringContaining("unknown") },
    ]);
    expect(readFileSync(join(repo.dir, ".codeplumb/rules.json"), "utf8")).toBe(before);

    const applied = (await call(client, "codeplumb_rules_audit_submit", { proposals, apply: true })).json as {
      ok: boolean;
      written: { forbid: string[]; judgment: string[] };
    };
    expect(applied).toMatchObject({ ok: true, written: { forbid: ["no-console"], judgment: ["small-fns"] } });
    const written = JSON.parse(readFileSync(join(repo.dir, ".codeplumb/rules.json"), "utf8"));
    expect(written.groups).toHaveLength(1);
    expect(written.checks.cycles).toBe("off");
    expect(written.forbid[0]).toMatchObject({ id: "no-console", source: "CLAUDE.md:1" });
    expect(written.judgment[0]).toMatchObject({ id: "small-fns", source: "CLAUDE.md:2" });

    const after = (await call(client, "codeplumb_rules_audit_status", {})).json as {
      current: { forbid: string[]; judgment: string[] };
    };
    expect(after.current).toMatchObject({ forbid: ["no-console"], judgment: ["small-fns"] });
  });

  it("answers ok:false and writes nothing when rules.json is invalid", async () => {
    const { repo, client } = await setup({ "CLAUDE.md": "- Never use console.log in src.\n" });
    repo.write(".codeplumb/rules.json", "{ nope");
    const page = (await call(client, "codeplumb_rules_audit_status", { file: "CLAUDE.md" })).json as {
      untrusted_rules: { id: string }[];
    };
    const r = (
      await call(client, "codeplumb_rules_audit_submit", {
        apply: true,
        proposals: [
          {
            rule_id: page.untrusted_rules[0]?.id,
            class: "judgment",
            judgment: { id: "j", files: ["src/**"], text: "x" },
          },
        ],
      })
    ).json as { ok: boolean };
    expect(r.ok).toBe(false);
    expect(readFileSync(join(repo.dir, ".codeplumb/rules.json"), "utf8")).toBe("{ nope");
  });

  it("rejects an id that a lint rule already has and keeps the lint rules", async () => {
    const { repo, client } = await setup({ "CLAUDE.md": "- Never use console.log in src.\n" });
    const lint = [{ id: "j", tool: "eslint", rule: "no-console", files: ["src/**"], message: "m" }];
    repo.write(".codeplumb/rules.json", JSON.stringify({ version: 2, lint }));
    const page = (await call(client, "codeplumb_rules_audit_status", { file: "CLAUDE.md" })).json as {
      untrusted_rules: { id: string }[];
    };
    const propose = async (id: string) =>
      (
        await call(client, "codeplumb_rules_audit_submit", {
          apply: true,
          proposals: [
            {
              rule_id: page.untrusted_rules[0]?.id,
              class: "judgment",
              judgment: { id, files: ["src/**"], text: "x" },
            },
          ],
        })
      ).json as { rejected: { reason: string }[] };
    expect((await propose("j")).rejected[0]?.reason).toContain("already used");
    expect((await propose("k")).rejected).toEqual([]);
    expect(JSON.parse(readFileSync(join(repo.dir, ".codeplumb/rules.json"), "utf8")).lint).toEqual(lint);
  });
});

/** A linter that only logs its arguments and runs `body`. No linter of this machine is on the PATH of the server. */
function fakeLinter(repo: Repo, tool: string, body: string): () => string[] {
  const log = join(dirname(repo.dir), `${tool}.log`);
  repo.write(
    `node_modules/.bin/${tool}`,
    `#!${process.execPath}\nconst fs = require("node:fs");\nconst path = require("node:path");\nconst args = process.argv.slice(2);\nfs.appendFileSync(${JSON.stringify(log)}, args.join(" ") + "\\n");\n${body}\n`,
  );
  chmodSync(join(repo.dir, `node_modules/.bin/${tool}`), 0o755);
  return () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : []);
}

/** Reports `debugger` as `no-debugger`; `severity` is what `--print-config` says about the rule. */
const eslintBody = (severity: number): string => `
if (args[0] === "--print-config") {
  console.log(JSON.stringify({ rules: { "no-debugger": [${severity}] } }));
  process.exit(0);
}
const report = (filePath, text) => ({
  filePath,
  messages: text.includes("debugger") ? [{ ruleId: "no-debugger", message: "Unexpected debugger", line: 1 }] : [],
});
const out = args.includes("--stdin")
  ? [report(path.resolve(args.at(-1)), fs.readFileSync(0, "utf8"))]
  : args.filter((a) => a.startsWith("./")).map((f) => report(path.resolve(f), fs.readFileSync(f, "utf8")));
console.log(JSON.stringify(out));
process.exit(out.some((f) => f.messages.length > 0) ? 1 : 0);`;

/** Biome's report of a clean run over the files given, or over one fewer. */
const biomeBody = (short: number): string => `
const files = args.filter((a) => a.startsWith("./"));
console.log(JSON.stringify({ summary: { changed: 0, unchanged: files.length - ${short}, diagnosticsNotPrinted: 0 }, diagnostics: [] }));`;

const LINT = {
  id: "no-debug",
  tool: "eslint",
  rule: "no-debugger",
  files: ["src/**"],
  message: "No debugger",
  examples: { path: "src/x.js", bad: "debugger;", good: "run();" },
};

interface Lint {
  verify: string;
  config?: string;
  hits_now?: number;
  hits_unavailable?: string;
  warning?: string;
  reason?: string;
  samples?: { at: string; untrusted_linter_message: string }[];
}
interface Answer {
  applied: boolean;
  counts: Record<string, number>;
  lints?: Lint[];
  backtests?: { rule_id: string; hits_total: number; examples_error?: string }[];
  written?: { forbid: string[]; lint: string[] };
  unverified?: string[];
  unverified_warning?: string;
  rejected: { index: number; reason: string; verify?: string; config?: string }[];
}

/** A repository with one instruction line, a source file that uses `debugger`, and no linter yet. */
async function lintSetup(files: Record<string, string> = {}) {
  const made = await setup({
    "CLAUDE.md": "- Never leave a debugger statement in src.\n",
    ".gitignore": "node_modules/\n",
    "eslint.config.js": "export default [];\n",
    "src/bad.js": "debugger;\n",
    ...files,
  });
  made.repo.env.PATH = "/usr/bin:/bin";
  const page = (await call(made.client, "codeplumb_rules_audit_status", { file: "CLAUDE.md" })).json as {
    untrusted_rules: { id: string }[];
  };
  const id = page.untrusted_rules[0]?.id as string;
  const submit = async (lint: object, args: { apply?: boolean; run_linters?: boolean } = {}) =>
    (
      await call(made.client, "codeplumb_rules_audit_submit", {
        proposals: [{ rule_id: id, class: "lint", lint }],
        ...args,
      })
    ).json as unknown as Answer;
  const rules = () =>
    existsSync(join(made.repo.dir, ".codeplumb/rules.json"))
      ? JSON.parse(readFileSync(join(made.repo.dir, ".codeplumb/rules.json"), "utf8"))
      : undefined;
  return { ...made, id, submit, rules };
}

describe("rules audit: lint proposals", () => {
  it("starts a linter only with run_linters and the user's yes, then previews and writes the rule", async () => {
    const { repo, submit, rules } = await lintSetup();
    const ran = fakeLinter(repo, "eslint", eslintBody(2));

    const dry = await submit(LINT);
    expect(dry.lints).toEqual([expect.objectContaining({ verify: "not_run" })]);
    const refused = await submit(LINT, { apply: true });
    expect(refused.rejected[0]?.reason).toContain("run_linters: true");
    expect(rules()).toBeUndefined();
    expect(ran()).toEqual([]);

    const unasked = await submit(LINT, { run_linters: true });
    expect(unasked.lints?.[0]).toMatchObject({ verify: "no_consent" });
    expect(unasked.lints?.[0]?.reason).toContain("codeplumb rules lint --allow");
    expect((await submit(LINT, { run_linters: true, apply: true })).rejected[0]?.verify).toBe("no_consent");
    expect(ran()).toEqual([]);

    grantLintConsent(repo.dir, repo.env);
    const preview = await submit(LINT, { run_linters: true });
    expect(preview.lints?.[0]).toMatchObject({
      verify: "verified",
      hits_now: 1,
      samples: [{ at: "src/bad.js:1", untrusted_linter_message: "Unexpected debugger" }],
    });
    expect(rules()).toBeUndefined();

    const applied = await submit(LINT, { run_linters: true, apply: true });
    expect(applied).toMatchObject({ written: { lint: ["no-debug"] }, rejected: [], counts: { lint: 1 } });
    expect(rules()).toMatchObject({ version: 2, lint: [{ ...LINT, source: "CLAUDE.md:1" }] });
  });

  it("does not write a not_enabled rule, and names the config file to change", async () => {
    const { repo, submit, rules } = await lintSetup();
    fakeLinter(repo, "eslint", eslintBody(0));
    grantLintConsent(repo.dir, repo.env);
    expect((await submit(LINT, { run_linters: true })).lints?.[0]).toMatchObject({
      verify: "not_enabled",
      config: "eslint.config.js",
    });
    const applied = await submit(LINT, { run_linters: true, apply: true });
    expect(applied.written?.lint).toEqual([]);
    expect(applied.rejected[0]).toMatchObject({ verify: "not_enabled", config: "eslint.config.js" });
    expect(applied.rejected[0]?.reason).toContain("Turn it on in eslint.config.js");
    expect(rules()).toBeUndefined();
  });

  it("writes an unsupported rule only after a clean run, and warns that it may be off", async () => {
    const { repo, submit, rules } = await lintSetup({ "biome.json": "{}\n" });
    const ran = fakeLinter(repo, "biome", biomeBody(1));
    const lint = { ...LINT, tool: "biome", rule: "suspicious/noDebugger" };

    // Verifying starts nothing for Biome; counting the findings would, and needs the yes all the same.
    const unasked = await submit(lint, { run_linters: true, apply: true });
    expect(unasked.rejected[0]?.reason).toContain("codeplumb rules lint --allow");
    expect(ran()).toEqual([]);
    grantLintConsent(repo.dir, repo.env);

    const short = await submit(lint, { run_linters: true });
    expect(short.lints?.[0]).toMatchObject({ verify: "unsupported" });
    expect(short.lints?.[0]?.hits_now).toBeUndefined();
    expect(short.lints?.[0]?.hits_unavailable).toContain("not linted");
    const refused = await submit(lint, { run_linters: true, apply: true });
    expect(refused.written?.lint).toEqual([]);
    expect(rules()).toBeUndefined();

    fakeLinter(repo, "biome", biomeBody(0));
    const preview = await submit(lint, { run_linters: true });
    expect(preview.lints?.[0]).toMatchObject({ verify: "unsupported", hits_now: 0 });
    expect(preview.lints?.[0]?.warning).toContain("does not prove that biome has this rule on");
    const applied = await submit(lint, { run_linters: true, apply: true });
    expect(applied.written?.lint).toEqual(["no-debug"]);
    expect(applied.unverified).toEqual(["no-debug"]);
    expect(applied.unverified_warning).toContain("does not prove");
  });

  it("starts no linter once the time limit of a call has passed", async () => {
    const { repo } = await lintSetup();
    const ran = fakeLinter(repo, "eslint", eslintBody(2));
    grantLintConsent(repo.dir, repo.env);
    const paths = resolvePaths(repo.dir, repo.env);
    const late = await assessLintRules(paths, repo.env, [LINT as never], true, true, 0);
    expect(late.get("no-debug")).toMatchObject({ verify: "cannot_run" });
    expect(late.get("no-debug")?.reason).toContain("time limit of this call");
    expect(ran()).toEqual([]);
  });

  it("rejects a tool the repository does not have, naming those it has", async () => {
    const { repo, submit, rules } = await lintSetup();
    fakeLinter(repo, "eslint", eslintBody(2));
    const r = await submit({ ...LINT, tool: "ruff" }, { apply: true });
    expect(r.rejected[0]?.reason).toBe("the repository has no linter named that; it has: eslint");
    expect(rules()).toBeUndefined();
  });

  it("takes imports and pattern rules with use, and rejects a pattern whose example fails", async () => {
    const { client, id, rules } = await lintSetup();
    const pattern = {
      lang: "ts",
      rule: { kind: "debugger_statement" },
      examples: { bad: ["debugger;"], good: ["// debugger"] },
    };
    const submit = async (forbid: object, apply = false) =>
      (
        await call(client, "codeplumb_rules_audit_submit", {
          proposals: [{ rule_id: id, class: "forbid", forbid }],
          apply,
        })
      ).json as unknown as Answer;
    const base = { files: ["src/**"], message: "No debugger" };

    const failing = await submit(
      { ...base, id: "p", pattern: { ...pattern, examples: { bad: ["run();"], good: ["run();"] } } },
      true,
    );
    expect(failing.rejected[0]?.reason).toBe(
      "pattern example fails: bad example 1 does not match the pattern",
    );
    expect(failing.written?.forbid).toEqual([]);
    expect(rules()).toBeUndefined();

    const never = { ...pattern, rule: { kind: "no_such_kind" } };
    const invalid = await submit({ ...base, id: "p", pattern: never }, true);
    expect(invalid.rejected[0]?.reason).toBe("pattern is invalid: ast-grep cannot run it");
    expect(invalid.written?.forbid).toEqual([]);
    expect(rules()).toBeUndefined();

    expect((await submit({ ...base, id: "p", pattern })).backtests?.[0]).toMatchObject({ hits_total: 1 });
    await submit({ ...base, id: "p", pattern, use: "the logger" }, true);
    expect(rules().forbid[0]).toMatchObject({ id: "p", use: "the logger", pattern });
    await submit({ ...base, id: "i", imports: ["moment"] }, true);
    expect(rules().forbid[1]).toMatchObject({ id: "i", imports: ["moment"] });
    const both = await submit({ ...base, id: "b", imports: ["moment"], regex: "x" });
    expect(both.rejected[0]?.reason).toContain("exactly one of regex, imports or pattern");
  });

  it("keeps the status and submit answers under 4,000 characters with 10 linters and 40 rules", async () => {
    const lintRules = Array.from({ length: 40 }, (_, i) => ({
      ...LINT,
      id: `rule-${String(i).padStart(2, "0")}-${"x".repeat(56)}`,
      message: "m".repeat(200),
    }));
    const forbid = lintRules.map((r, i) => ({
      id: `f${i}-${r.id.slice(8)}`,
      files: ["src/**"],
      regex: "x",
      message: "m",
    }));
    const deep = (name: string) => `packages/${"a".repeat(60)}/${name}`;
    const { repo, client, id } = await lintSetup({
      ".codeplumb/rules.json": JSON.stringify({ version: 2, lint: lintRules, forbid }),
      [deep("eslint.config.js")]: "export default [];\n",
      [deep("biome.json")]: "{}\n",
      [deep(".oxlintrc.json")]: "{}\n",
      [deep("ruff.toml")]: "\n",
      [deep(".golangci.yml")]: "\n",
      [deep("clippy.toml")]: "\n",
      [deep(".clj-kondo/config.edn")]: "{}\n",
      [deep("checkstyle.xml")]: "<x/>\n",
      [deep("pmd.xml")]: "<x/>\n",
      "App.csproj":
        "<Project><PropertyGroup><AnalysisLevel>latest</AnalysisLevel></PropertyGroup></Project>\n",
    });
    fakeLinter(repo, "eslint", eslintBody(2));
    const status = await call(client, "codeplumb_rules_audit_status", {});
    expect(status.text.length).toBeLessThan(4000);
    const j = status.json as {
      truncated?: boolean;
      files: unknown[];
      current: { lint: string[]; lint_total: number; forbid_total: number };
      linters: { tool: string; runnable: boolean }[];
      languages: { lang: string }[];
    };
    expect(j.truncated).toBeUndefined();
    expect(j.files).toHaveLength(1);
    expect(j.current).toMatchObject({ lint_total: 40, forbid_total: 40 });
    expect(j.current.lint.length).toBeGreaterThan(0);
    expect(j.linters).toHaveLength(10);
    expect(j.linters.find((l) => l.tool === "eslint")?.runnable).toBe(true);
    expect(status.text).not.toContain(repo.dir);
    expect(j.languages).toContainEqual(expect.objectContaining({ lang: "typescript" }));

    const proposals = lintRules.map((lint, i) => ({
      rule_id: i === 0 ? id : i.toString(16).padStart(12, "0"),
      class: "lint",
      lint,
    }));
    for (const apply of [false, true]) {
      const r = await call(client, "codeplumb_rules_audit_submit", { proposals, apply });
      expect(r.text.length).toBeLessThan(4000);
      expect(r.json).toMatchObject({ ok: true, rejected_total: apply ? 40 : 39 });
      expect((r.json as { truncated?: boolean }).truncated).toBeUndefined();
    }
  });
});
